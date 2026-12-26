// FEAT-030: follow chéo trên TikTok — tìm người dùng theo từ khoá từ trang chủ, bấm Follow vài người mỗi lượt.
// Class TikTok là động → tìm nút theo data-e2e trong thẻ link hồ sơ /@<tên>, kết hợp chữ trên nút (D-1).
import fs from 'fs';
import path from 'path';
import {log, logOk, logWarn} from './logger.js';
import {parseCount} from './fbComment.js';
import {humanClick} from './human.js';
import {shuffle} from './pipeline.js';

const TAG = 'FOLLOW';
const HISTORY_FILE = 'followed_users.json';
const HOME_URL = 'https://www.tiktok.com/';
const SEARCH_BUTTON = '[data-e2e="nav-search-icon"]:visible';
const SEARCH_INPUT = 'input[type="search"]:visible, input[type="text"]:visible, input:not([type]):visible';
const TAB = '[class*="tux-tabbar-item"]:visible';
const USERS_TAB = /^\s*(Người dùng|Users)\s*$/;
const READY_CHECKS = 30; // FEAT-038 BR-3: mỗi bước tìm kiếm chờ tối đa 30 lần × stepMs/4 = 30 giây
const OPEN_TRIES = 3; // FEAT-038 BR-9: số lần bấm Tìm kiếm
const TYPE_TRIES = 3; // FEAT-038 BR-8: số lần gõ từ khoá
const DEFAULT_KEYWORD = '1000 flows';
const DEFAULT_COUNT = [5, 20];
const LABELS = ['Follow', 'Follow lại', 'Follow back']; // BR-4: chỉ bấm nút có đúng chữ này
const MAX_SCROLLS = 15;
const MAX_FAILS = 2;    // BR-6: số người liên tiếp bấm mà nút không đổi
const LABEL_CHECKS = 5; // số lần đọc lại chữ trên nút sau khi bấm
const STEP_DELAY_MS = 4000;
const CAPTCHA = '[id*="captcha" i], [class*="captcha" i], iframe[src*="captcha" i]';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const historyFile = dataDir => path.join(dataDir, HISTORY_FILE);

// {"<tên>": "<thời điểm ISO>"}; thiếu / hỏng → rỗng
export function loadFollowed(dataDir) {
    const file = historyFile(dataDir);
    if (!fs.existsSync(file)) return {};
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch { /* báo ở dưới */ }
    logWarn(TAG, `${HISTORY_FILE} hỏng — coi như chưa follow ai`);
    return {};
}

export function saveFollowed(dataDir, history) {
    const file = historyFile(dataDir);
    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(history, null, 2));
    fs.renameSync(`${file}.tmp`, file);
}

// Thẻ người dùng đang có trên trang → [{user, text}]; text = chữ trên nút, null khi thẻ không có nút
async function readCards(page) {
    const cards = await page.$$eval('a[href^="/@"]', as => as.map(a => ({
        href: a.getAttribute('href'),
        text: a.querySelector('button')?.textContent.trim() ?? null,
    })));
    return cards.map(({href, text}) => ({user: /^\/@([\w.-]+)(?:[?#]|$)/.exec(href)?.[1], text})).filter(c => c.user && c.text !== null);
}

const scrollMore = async (page, stepMs) => {
    await page.mouse.wheel(0, 3000);
    await sleep(stepMs);
};

// Tên người chưa follow (BR-4), không trùng; thiếu thì cuộn tối đa MAX_SCROLLS lần (BR-2)
export async function collectUsers(page, need, history, {isRunning = () => true, stepMs = STEP_DELAY_MS} = {}) {
    const users = new Set();
    for (let i = 0; ; i++) {
        for (const {user, text} of await readCards(page)) {
            if (LABELS.includes(text) && !Object.hasOwn(history, user)) users.add(user);
        }
        if (users.size >= need || i >= MAX_SCROLLS || !isRunning()) return [...users];
        await scrollMore(page, stepMs);
    }
}

// BR-6: lý do phải dừng lượt, hoặc null
export async function blockedReason(page) {
    if (/tiktok\.com\/login/.test(page.url())) return 'Chrome tab Đăng TikTok chưa đăng nhập TikTok';
    const captcha = await page.evaluate(sel => [...document.querySelectorAll(sel)].some(el => {
        const r = el.getBoundingClientRect();
        return r.width > 100 && r.height > 100 && getComputedStyle(el).visibility !== 'hidden';
    }), CAPTCHA);
    return captcha ? 'TikTok hiện captcha' : null;
}

// Chờ phần tử hiện rồi bấm → null; quá hạn hoặc TikTok chặn → lý do. Bấm Dừng thì thôi chờ, không bấm (null)
async function clickWhenReady(page, loc, name, {isRunning, click, stepMs}) {
    for (let i = 0; i < READY_CHECKS && isRunning(); i++) {
        const reason = await blockedReason(page).catch(() => null); // trang đang chuyển → thử lại ở vòng sau
        if (reason) return reason;
        if (await loc.count() && isRunning() && await click(page, loc)) return null;
        await sleep(stepMs / 4);
    }
    return isRunning() ? `không thấy ${name} sau 30 giây` : null;
}

// FEAT-038 BR-9: bấm Tìm kiếm tới khi ô nhập hiện thật. null = ô đã hiện hoặc vừa Dừng
async function openSearch(page, button, input, isRunning) {
    let clicked = false;
    for (let i = 1; i <= OPEN_TRIES && isRunning(); i++) {
        // đóng popup che nút, và khung tìm kiếm nếu đã mở: bấm nút lúc khung đang mở thì TikTok tìm luôn từ khoá gợi ý
        await page.keyboard.press('Escape');
        if (await button.click({timeout: 5000}).then(() => true, () => false)) clicked = true;
        const shown = await input.waitFor({timeout: 5000}).then(() => true, () => false);
        if (!isRunning()) return null;
        const reason = await blockedReason(page).catch(() => null);
        if (reason) return reason;
        if (/[?&]q=/.test(page.url())) return 'TikTok tự tìm từ khoá gợi ý khi chưa nhập từ khoá';
        if (shown) return null;
        logWarn(TAG, `Bấm Tìm kiếm lần ${i}/${OPEN_TRIES} mà ô nhập từ khoá chưa hiện`);
    }
    if (!isRunning()) return null;
    return clicked ? `bấm Tìm kiếm ${OPEN_TRIES} lần mà ô nhập từ khoá không hiện` : 'không bấm được nút Tìm kiếm';
}

// FEAT-038 BR-8, BR-10: bấm ô, gõ, Enter là ba bước có nghỉ ở giữa; chỉ Enter khi ô có đúng từ khoá. null = đã Enter hoặc vừa Dừng
async function typeKeyword(page, input, keyword, {isRunning, stepMs}) {
    for (let i = 0; i < TYPE_TRIES && isRunning(); i++) {
        const reason = await blockedReason(page).catch(() => null);
        if (reason) return reason;
        try {
            await input.click({timeout: 5000});
            log(TAG, '✔️ Đã bấm ô tìm kiếm');
            await sleep(stepMs / 2);
            if (!isRunning()) return null;
            await input.fill('', {timeout: 10_000});
            await input.pressSequentially(keyword, {delay: 120});
            await sleep(stepMs / 2);
            if (!isRunning()) return null;
            if (await input.inputValue() === keyword) {
                log(TAG, `✔️ Đã nhập từ khoá "${keyword}"`);
                await input.press('Enter');
                log(TAG, '✔️ Đã nhấn Enter');
                return null;
            }
        } catch { /* ô vừa bị vẽ lại → tính là một lần sai */ }
        await sleep(stepMs / 4);
    }
    if (!isRunning()) return null;
    return await blockedReason(page).catch(() => null) || 'không nhập được từ khoá vào ô tìm kiếm';
}

// FEAT-038 BR-1: từ trang chủ bấm Tìm kiếm → gõ từ khoá → Enter → tab Người dùng. null = tới danh sách hoặc vừa Dừng
async function searchUsers(page, keyword, opts) {
    const {isRunning, stepMs} = opts;
    const late = await page.waitForLoadState('load', {timeout: 30_000}).then(() => null, () => 'TikTok chưa tải xong sau 30 giây');
    await sleep(stepMs);
    if (!isRunning()) return null;
    let reason = await blockedReason(page) || late;
    if (reason) return reason;
    log(TAG, '✔️ TikTok đã tải xong');
    const input = page.locator(SEARCH_INPUT).first();
    reason = await openSearch(page, page.locator(SEARCH_BUTTON).first(), input, isRunning);
    if (reason || !isRunning()) return reason;
    log(TAG, '✔️ Đã mở tìm kiếm');
    await sleep(stepMs / 2);
    reason = await typeKeyword(page, input, keyword, opts);
    if (reason || !isRunning()) return reason;
    await sleep(stepMs);
    reason = await clickWhenReady(page, page.locator(TAB).filter({hasText: USERS_TAB}).first(), 'tab Người dùng', opts);
    if (reason) return reason;
    for (let i = 0; i < READY_CHECKS && isRunning(); i++) {
        reason = await blockedReason(page).catch(() => null);
        if (reason) return reason;
        if (page.url().includes('/search/user')) {
            log(TAG, '✔️ Đã mở tab Người dùng');
            await sleep(stepMs);
            return null;
        }
        await sleep(stepMs / 4);
    }
    return isRunning() ? 'bấm tab Người dùng mà không thấy trang danh sách sau 30 giây' : null;
}

// Chữ trên nút của một người; trang vừa mở lại chưa có người đó thì cuộn tìm. Không thấy → null
async function findLabel(page, user, stepMs) {
    for (let i = 0; ; i++) {
        const card = (await readCards(page)).find(c => c.user === user);
        if (card || i >= MAX_SCROLLS) return card?.text ?? null;
        await scrollMore(page, stepMs);
    }
}

const isFollowed = text => !!text && !LABELS.includes(text);

// true = nút đã đổi trạng thái; false = đã bấm mà nút không đổi; null = không bấm (không thấy nút, nút đã đổi từ trước, vừa Dừng)
export async function followOne(page, user, url, {isRunning = () => true, click = humanClick, stepMs = STEP_DELAY_MS} = {}) {
    if (!LABELS.includes(await findLabel(page, user, stepMs))) return null;
    const btn = page.locator(`a[href="/@${user}"] button[data-e2e="follow-back"], a[href^="/@${user}?"] button[data-e2e="follow-back"]`).first();
    if (!await btn.count()) return null;
    await btn.scrollIntoViewIfNeeded({timeout: 10_000}).catch(() => {});
    if (!isRunning() || !await click(page, btn)) return null; // BR-7: Dừng lúc đang cuộn tới nút thì không bấm
    if (!page.url().includes('/search/user')) { // nút nằm trong link hồ sơ → bấm có thể làm trang chuyển đi
        if (await blockedReason(page)) return false; // giữ nguyên trang để nơi gọi đọc được lý do
        log(TAG, `↩️ Trang chuyển đi sau khi bấm @${user} — mở lại danh sách`);
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 60_000});
        await sleep(stepMs);
        return isFollowed(await findLabel(page, user, stepMs));
    }
    for (let i = 0; i < LABEL_CHECKS; i++) {
        if (isFollowed((await readCards(page)).find(c => c.user === user)?.text)) return true;
        await sleep(stepMs / 4);
    }
    return false;
}

// BR-5: nghỉ 5–15 giây giữa hai người, bấm Dừng thì thôi chờ
async function betweenUsers(isRunning) {
    const end = Date.now() + 5000 + Math.random() * 10_000;
    while (isRunning() && Date.now() < end) await sleep(500);
}

// Một lượt follow → {count, reason}; reason khác null = TikTok chặn. Mỗi lượt gửi đúng 1 tin qua notify: dừng hoặc xong
export async function followUsers(ctx, cfg, {
    notify = async () => {}, isRunning = () => true, rand = Math.random,
    click = humanClick, wait = betweenUsers, stepMs = STEP_DELAY_MS,
} = {}) {
    const [min, max] = parseCount(cfg.tiktokFollowCount, DEFAULT_COUNT);
    const need = min + Math.floor(rand() * (max - min + 1));
    const keyword = String(cfg.tiktokFollowKeyword ?? '').trim() || DEFAULT_KEYWORD;
    const url = `https://www.tiktok.com/search/user?q=${encodeURIComponent(keyword)}`; // chỉ để mở lại danh sách giữa lượt
    const opts = {isRunning, click, stepMs};
    let count = 0;
    const page = await ctx.newPage();
    const stop = async reason => {
        logWarn(TAG, `⛔ Dừng lượt follow: ${reason} (đã follow ${count} người)`);
        await notify(`⛔ Dừng lượt Follow TikTok\nLý do: ${reason}\nĐã follow: ${count} người`);
        return {count, reason};
    };
    try {
        log(TAG, `🌐 Mở TikTok, tìm "${keyword}" — cần follow ${need} người`);
        await page.goto(HOME_URL, {waitUntil: 'domcontentloaded', timeout: 60_000});
        let reason = await searchUsers(page, keyword, opts);
        if (reason) return await stop(reason);
        const history = loadFollowed(cfg.dataDir);
        // FEAT-035 BR-1, BR-3: gom dư rồi chọn ngẫu nhiên đủ số cần; người lỗi không được bù (BR-4)
        const found = await collectUsers(page, Math.max(Math.ceil(need * 1.25), need + 3), history, opts);
        const users = shuffle(found, rand).slice(0, need);
        reason = await blockedReason(page); // captcha có thể hiện lúc cuộn
        if (reason) return await stop(reason);
        if (users.length) log(TAG, `👥 Đã gom ${found.length} người chưa follow, chọn ngẫu nhiên ${users.length} người`);
        else logWarn(TAG, 'Không thấy người nào chưa follow trên trang tìm kiếm');
        let fails = 0;
        for (const [i, user] of users.entries()) {
            if (i) await wait(isRunning);
            if (!isRunning()) break;
            const ok = await followOne(page, user, url, opts);
            if (ok) {
                history[user] = new Date().toISOString();
                saveFollowed(cfg.dataDir, history);
                fails = 0;
                log(TAG, `➕ Đã follow @${user} (${++count}/${need})`);
                continue;
            }
            logWarn(TAG, `Chưa follow được @${user}`);
            if (ok === false) fails++;
            reason = await blockedReason(page);
            if (!reason && fails >= MAX_FAILS) reason = `bấm Follow mà nút không đổi ${MAX_FAILS} người liên tiếp`;
            if (reason) return await stop(reason);
        }
        logOk(TAG, `Xong lượt follow: ${count}/${need} người`);
        await notify(`✅ Xong lượt Follow TikTok\nĐã follow: ${count}/${need} người`);
        return {count, reason: null};
    } finally {
        await page.close().catch(() => {});
    }
}
