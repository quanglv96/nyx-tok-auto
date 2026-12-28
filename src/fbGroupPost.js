// Đăng 1 bài (text + ảnh) vào các group Facebook theo khung giờ hằng ngày (FEAT-021).
// Thao tác Facebook port từ fb-crawler src/core/social/facebook/FacebookPostGroup.js (switchToPage, post).
// Không chạy cùng lúc việc khác: mỗi lượt xin lượt hàng đợi chung (src/jobQueue.js, FEAT-029 BR-7).
import fs from 'fs';
import path from 'path';
import {bus, log, logOk, logWarn, logError} from './logger.js';
import {fmtTime, nextMidnight} from './pipeline.js';
import {humanSession} from './human.js';
import {runJob} from './jobQueue.js';
import {noteAuth} from './authAlerts.js';
import {getDayPlan, saveDayPlan, skipPast, dayPlanVersion, onDayPlanChange} from './dayPlan.js';

const TAG = 'FBGROUP';
const AUTH_KEY = 'group:Facebook';
const MAX_GROUPS = 10;
const GAP_MIN_MS = 60_000;
const GAP_MAX_MS = 3 * 60_000;
const PLAN_TEXT = 'Đăng group Facebook';
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;
const SWITCH_BTN = 'span:has-text("Chuyển ngay"), span:has-text("Switch Now")';
const POST_BOX = 'span:has-text("Bạn viết gì đi..."), span:has-text("Write something"), span:has-text("What\'s on your mind")';
const TEXTBOX = 'div[role="dialog"] div[role="textbox"][contenteditable="true"]';
const FILE_INPUTS = [
    'div[role="dialog"] input[type="file"][accept*="image"]',
    'div[role="dialog"] input[type="file"]',
    'input[type="file"][accept*="image"]',
    'input[type="file"]',
];
const POST_BUTTONS = [
    'div[role="dialog"] div[aria-label="Đăng"]',
    'div[role="dialog"] div[aria-label="Post"]',
    'div[role="dialog"] div[role="button"]:has-text("Đăng")',
    'div[role="dialog"] div[role="button"]:has-text("Post")',
];

// Lượt "Đăng thử 1 lượt" đang chạy (Dừng tab group ngắt được)
export const groupRun = {testing: false};

export const sleepMs = ms => new Promise(r => setTimeout(r, ms));

// Danh sách group: mỗi dòng / dấu cách / , ; một URL, giữ thứ tự, bỏ trùng
export const parseGroups = text => [...new Set(String(text ?? '').split(/[\s,;]+/).filter(s => /^https?:\/\//.test(s)))];

// BR-1, BR-2: nội dung từ file text, ảnh là mọi jpg/jpeg/png/webp trong thư mục (sắp theo tên)
export function loadPost(textFile, imageDir) {
    if (!textFile) throw new Error('Chưa chọn file nội dung bài');
    let content;
    try {
        content = fs.readFileSync(textFile, 'utf8').trim();
    } catch {
        throw new Error(`Không đọc được file nội dung bài: ${textFile}`);
    }
    if (!content) throw new Error(`Nội dung trống: file ${textFile} không có chữ`);
    let names;
    try {
        names = fs.readdirSync(imageDir || '');
    } catch {
        throw new Error(`Không mở được thư mục ảnh: ${imageDir || '(chưa chọn)'}`);
    }
    const images = names.filter(n => IMAGE_EXT.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, {numeric: true}))
        .map(n => path.join(imageDir, n));
    if (!images.length) throw new Error(`Thư mục ảnh không có ảnh jpg/jpeg/png/webp: ${imageDir}`);
    return {content, images};
}

// BR-2, BR-4, BR-6: kiểm cấu hình lúc Bắt đầu, báo đủ mọi mục còn thiếu. Giờ đăng chọn ở "Lịch tổng trong ngày" (FEAT-029)
export function checkGroupConfig(cfg) {
    const missing = [
        !parseGroups(cfg.fbGroupUrls).length && 'danh sách group',
        !String(cfg.fbGroupPageUrl ?? '').trim() && 'link quản trị Page',
    ].filter(Boolean);
    if (missing.length) throw new Error(`Đăng group: chưa có ${missing.join(', ')}`);
    loadPost(cfg.fbGroupTextFile, cfg.fbGroupImageDir);
}

// BR-4: mở link quản trị Page, bấm "Chuyển ngay". Không thấy nút = đang dùng Page rồi (như fb-crawler)
export async function switchToPage(page, pageUrl) {
    if (!String(pageUrl ?? '').trim()) throw new Error('Chưa nhập link quản trị Page');
    log(TAG, `🔁 Chuyển sang Page: ${pageUrl}`);
    await page.goto(pageUrl.trim(), {waitUntil: 'domcontentloaded'});
    await page.waitForTimeout(3000);
    const btn = await page.$(SWITCH_BTN);
    if (!btn) return logWarn(TAG, 'Không thấy nút "Chuyển ngay" — coi như đang dùng Page, đăng tiếp');
    await Promise.all([page.waitForNavigation({waitUntil: 'domcontentloaded'}).catch(() => {}), btn.click()]);
    await page.waitForTimeout(3000);
    logOk(TAG, 'Đã chuyển sang Page');
}

async function firstElement(page, selectors) {
    for (const sel of selectors) {
        const el = await page.$(sel);
        if (el) return el;
    }
    return null;
}

// Nút Đăng bị khoá trong lúc ảnh đang tải lên → thử lại tới ~60 giây
async function enabledPostButton(page) {
    for (let i = 0; i < 30; i++) {
        for (const sel of POST_BUTTONS) {
            const btn = await page.$(sel);
            if (btn && await btn.getAttribute('aria-disabled') !== 'true') return btn;
        }
        await page.waitForTimeout(2000);
    }
    return null;
}

export async function postToGroup(page, url, {content, images}) {
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await page.waitForTimeout(3000);
    const box = await page.waitForSelector(POST_BOX, {timeout: 15_000}).catch(() => null);
    if (!box) throw new Error('Không thấy ô viết bài (chưa vào group hoặc group không cho đăng)');
    await box.click();
    const textbox = await page.waitForSelector(TEXTBOX, {timeout: 10_000}).catch(() => null);
    if (!textbox) throw new Error('Không mở được hộp soạn bài');
    await textbox.click();
    await page.keyboard.type(content, {delay: 40});
    const input = await firstElement(page, FILE_INPUTS);
    if (!input) throw new Error('Không thấy ô tải ảnh trong hộp soạn bài');
    await input.setInputFiles(images);
    await page.waitForTimeout(3000 + 1500 * images.length);
    const btn = await enabledPostButton(page);
    if (!btn) throw new Error('Nút Đăng không bấm được');
    await btn.click();
    const closed = await page.waitForSelector(TEXTBOX, {state: 'hidden', timeout: 60_000}).then(() => true, () => false);
    if (!closed) throw new Error('Đã bấm Đăng nhưng hộp soạn bài không đóng');
}

// BUG-006 BR-1: nghỉ giữa 2 group = 1 phiên lướt Facebook ngẫu nhiên 1–3 phút,
// không theo thời lượng lướt tab video (humanMinutes) để lượt group không chiếm giờ task khác
export function groupGap(cfg, rand = Math.random) {
    return {ms: Math.round(GAP_MIN_MS + rand() * (GAP_MAX_MS - GAP_MIN_MS)), browse: true};
}

// Lướt Facebook bằng Page tới hết khoảng nghỉ; lướt lỗi/về sớm thì chờ nốt (BR-14), Dừng thì thôi chờ (BR-10)
async function restBetween(ctx, cfg, {isRunning, sleep, rand, browse, now}) {
    const gap = groupGap(cfg, rand);
    const until = now() + gap.ms;
    if (gap.browse) {
        try {
            await browse(ctx, 'facebook', until, isRunning, Number(cfg.humanLikeRate) || 0);
        } catch (err) {
            logWarn(TAG, `Lướt Facebook lỗi: ${err.message} → chờ nốt thời gian nghỉ`);
        }
    } else {
        log(TAG, `⏳ Chờ ${(gap.ms / 60_000).toFixed(1)} phút rồi đăng group tiếp`);
    }
    const left = until - now();
    if (left > 0 && isRunning()) await sleep(left);
}

// Một lượt (BR-3, BR-5, BR-9, BR-10, BR-14): cùng bài vào tối đa 10 group đầu, lướt Facebook giữa 2 group
export async function runRound(ctx, cfg, {isRunning = () => true, notify = async () => {}, sleep = sleepMs, rand = Math.random,
    browse = humanSession, now = Date.now} = {}) {
    const groups = parseGroups(cfg.fbGroupUrls).slice(0, MAX_GROUPS);
    let post, page;
    try {
        if (!groups.length) throw new Error('Danh sách group trống');
        post = loadPost(cfg.fbGroupTextFile, cfg.fbGroupImageDir);
        page = ctx.pages()[0] ?? await ctx.newPage();
        await switchToPage(page, cfg.fbGroupPageUrl);
        if (/login|checkpoint/.test(page.url())) {
            throw Object.assign(new Error('Chrome profile đăng group chưa đăng nhập Facebook — bấm "Mở Chrome đăng nhập" ở tab Đăng group'), {login: true});
        }
        noteAuth(AUTH_KEY);
    } catch (err) {
        noteAuth(AUTH_KEY, err);
        logError(TAG, `Bỏ lượt: ${err.message}`);
        await notify(`❌ Đăng group: bỏ lượt\n${err.message}`);
        return {ok: 0, fail: 0, skipped: err.message};
    }
    log(TAG, `▶️ Đăng vào ${groups.length} group (${post.images.length} ảnh)`);
    let ok = 0;
    const failed = [];
    for (let i = 0; i < groups.length && isRunning(); i++) {
        if (i) {
            await restBetween(ctx, cfg, {isRunning, sleep, rand, browse, now});
            if (!isRunning()) break;
        }
        log(TAG, `📝 [${i + 1}/${groups.length}] ${groups[i]}`);
        try {
            await postToGroup(page, groups[i], post);
            ok++;
            logOk(TAG, `Đã đăng ${groups[i]}`);
        } catch (err) {
            failed.push(`${groups[i]}: ${err.message}`);
            logError(TAG, `${groups[i]}: ${err.message}`);
        }
    }
    const stopped = isRunning() ? '' : ' (đã dừng giữa lượt)';
    logOk(TAG, `Xong lượt: ${ok} thành công, ${failed.length} lỗi${stopped}`);
    await notify([`👥 Đăng group: ${ok} thành công, ${failed.length} lỗi${stopped}`, ...failed].join('\n'));
    return {ok, fail: failed.length};
}

// T-35: một lượt trong hàng đợi chung (FEAT-029 BR-7); tới lượt mà đã qua deadline (00:00 sau ngày hẹn) → {expired: true}.
// Chrome profile group mở lúc chạy, đóng sau lượt cho nhẹ RAM
export async function exclusiveRound(cfg, deps) {
    const {openCtx, isRunning = () => true, notify = async () => {}, deadline = Infinity, now, valid} = deps;
    return runJob('Đăng group', async () => {
        if (!isRunning()) return null;
        let ctx = null;
        try {
            ctx = await openCtx();
            return await runRound(ctx, cfg, deps);
        } catch (err) {
            logError(TAG, err.message);
            await notify(`❌ Đăng group lỗi\n${err.message}`);
            return null;
        } finally {
            await ctx?.close().catch(() => {});
        }
    }, {deadline, now, valid});
}

// "Đăng thử 1 lượt" (AC-11): xếp hàng chung với việc khác, không chạy chồng; Dừng (stopTestRound) ngắt trong ≤ 1 giây (BR-10)
export async function testRound(cfg, deps = {}) {
    if (groupRun.testing) throw new Error('Đang có lượt đăng thử group chạy — thử lại sau');
    groupRun.testing = true;
    const base = deps.sleep ?? sleepMs;
    const sleep = async ms => {
        for (let left = ms; left > 0 && groupRun.testing; left -= 1000) await base(Math.min(left, 1000));
    };
    try {
        return await exclusiveRound(cfg, {...deps, isRunning: () => groupRun.testing, sleep});
    } finally {
        groupRun.testing = false;
    }
}

// Nút Dừng tab group (T-33): dừng lượt đăng thử đang chạy → true; không có lượt thử → false
export function stopTestRound() {
    if (!groupRun.testing) return false;
    log(TAG, '⏹️ Đang dừng đăng thử...');
    groupRun.testing = false;
    return true;
}

// Lịch hằng ngày: giờ "Đăng group" trên "Lịch tổng trong ngày", mỗi giờ 1 lượt vào phút ngẫu nhiên (FEAT-029 BR-9)
export class GroupScheduler {
    running = false;
    plan = []; // mục 'group' hôm nay của lịch ngày chung, cho "Lịch đã lên"
    #wakers = new Set();
    #idle = false; // đang ngủ chờ giờ hẹn (không phải nghỉ giữa 2 group) → đổi bảng tổng mới được đánh thức

    constructor(cfg, deps = {}) {
        checkGroupConfig(cfg);
        this.cfg = cfg;
        this.deps = deps;
        this.now = deps.now ?? Date.now;
        this.rand = deps.rand ?? Math.random;
    }

    // T-34: lượt đăng group chưa chạy của hôm nay, theo giờ hẹn
    nextPlan() {
        this.plan = getDayPlan(this.cfg, this.now(), this.rand).filter(e => e.kind === 'group');
        return this.plan.filter(e => e.status === 'pending');
    }

    async start() {
        this.running = true;
        log(TAG, '▶️ Bắt đầu lịch đăng group');
        const off = onDayPlanChange(() => { // đổi bảng tổng → hiện lịch mới ngay kể cả đang đăng (BUG-007); đang ngủ thì lên lại ngay (AC-2)
            this.nextPlan();
            this.#emitPlan();
            if (this.#idle) [...this.#wakers].forEach(wake => wake());
        });
        try {
            skipPast(this.cfg, ['group'], this.now(), this.rand);
            while (this.running) {
                const now = this.now();
                const plan = this.nextPlan();
                this.#emitPlan();
                if (!plan.length) { // BR-5
                    log(TAG, '🌙 Hôm nay hết khung giờ đăng group — chờ tới 00:00 để lên lịch ngày mới');
                    await this.#sleepUntil(nextMidnight(now));
                    continue;
                }
                const s = plan[0];
                log(TAG, `🗓️ Hẹn đăng group lúc ${fmtTime(s.at)} (${plan.length} lượt còn lại hôm nay)`);
                await this.#sleepUntil(s.at);
                if (!this.running) break;
                if (this.now() < s.at || !this.nextPlan().includes(s)) continue; // bảng tổng vừa đổi → lên lại
                log(TAG, `▶️ Tới lượt đăng group (hẹn ${fmtTime(s.at)})`);
                const res = await exclusiveRound(this.cfg, {...this.deps, isRunning: () => this.running, sleep: ms => this.#sleep(ms),
                    rand: this.rand, now: this.now, deadline: nextMidnight(s.start), valid: () => this.nextPlan().includes(s)});
                if (res?.dropped) continue; // bị bỏ khỏi lịch lúc đang xếp hàng → lên lại
                // Dừng khi chưa thử group nào (còn chờ hàng đợi / đang mở Chrome) → giữ "chưa chạy" để Bắt đầu lại thì đăng
                if (!this.running && !res?.expired && !res?.ok && !res?.fail) break;
                if (res?.expired) logWarn(TAG, `Bỏ lượt đăng group hẹn ${fmtTime(s.at)}: đã qua ngày`); // BR-8
                s.status = res?.expired ? 'skip' : 'done';
                saveDayPlan();
                this.#emitPlan();
            }
        } catch (err) {
            logError(TAG, err.message);
        } finally {
            off();
            this.running = false;
            this.plan = this.plan.filter(e => e.status !== 'pending');
            this.#emitPlan();
            log(TAG, '⏹️ Đã dừng lịch đăng group');
        }
    }

    // BUG-01 (BR-16, D-6): lượt group cho mục "Lịch đã lên", kênh riêng để không đụng lịch của Pipeline
    #emitPlan() {
        bus.emit('groupPlan', this.plan.map(e => ({at: e.at, status: e.status, text: PLAN_TEXT})));
    }

    stop() {
        if (!this.running) return;
        log(TAG, '⏹️ Đang dừng đăng group (group đang đăng dở sẽ làm xong)...');
        this.running = false;
        [...this.#wakers].forEach(wake => wake());
    }

    // Ngủ huỷ được khi Dừng
    #sleep(ms) {
        return new Promise(resolve => {
            const wake = () => {
                clearTimeout(timer);
                this.#wakers.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, ms);
            this.#wakers.add(wake);
        });
    }

    // Ngủ từng đoạn ≤ 1 phút để máy ngủ/thức dậy không làm lệch giờ hẹn; lịch ngày đổi thì thôi chờ (AC-2)
    async #sleepUntil(at) {
        const v = dayPlanVersion();
        this.#idle = true;
        while (this.running && this.now() < at && dayPlanVersion() === v) await this.#sleep(Math.min(at - this.now(), 60_000));
        this.#idle = false;
    }
}
