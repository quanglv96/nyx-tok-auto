import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {scrollToBottom, ensurePostButtonInView} from '../src/tiktok.js';
import {followUsers, blockedReason, loadFollowed, saveFollowed} from '../src/tiktokFollow.js';
import {followTurns, followWindow, getDayPlan, pickFollowHours, saveDayPlan, setDayConfig, skipPast} from '../src/dayPlan.js';
import {TiktokScheduler} from '../src/tiktokSchedule.js';
import {parseCount} from '../src/fbComment.js';
import {runJob} from '../src/jobQueue.js';
import {bus, log} from '../src/logger.js';
import {sendTelegram} from '../src/telegram.js';

const VW = 1520;
const VH = 800;

// Phần tử cuộn giả: scrollTop bị kẹp trong [0, scrollHeight - clientHeight] như trình duyệt
function scroller({scrollHeight = VH, clientHeight = VH, overflowY = 'visible', parentElement = null} = {}) {
    let top = 0;
    return {
        scrollHeight, clientHeight, parentElement, style: {overflowY},
        get scrollTop() { return top; },
        set scrollTop(v) { top = Math.max(0, Math.min(v, scrollHeight - clientHeight)); },
    };
}

// Trang giả: chạy thật hàm của page.evaluate trên DOM giả gắn vào globalThis.
// btnY = vị trí nút trong nội dung; vị trí trên màn hình = btnY - tổng scrollTop của container và cửa sổ.
function fakePage({container = null, win = scroller(), btnY, btnH = 40, coverRounds = 0, alwaysCovered = false}) {
    const body = {parentElement: null};
    const overlay = {};
    const btnEl = {parentElement: container ?? body, contains: el => el === btnEl};
    if (container) container.parentElement = body;
    const state = {scrolls: 0, hits: 0, clicks: 0};
    globalThis.document = {
        body,
        scrollingElement: win,
        querySelector: () => btnEl,
        elementFromPoint: () => {
            state.hits++;
            return alwaysCovered || state.hits <= coverRounds ? overlay : btnEl;
        },
    };
    globalThis.getComputedStyle = el => el.style;
    globalThis.innerWidth = VW;
    globalThis.innerHeight = VH;
    const btn = {
        boundingBox: async () => ({x: 100, y: btnY - (container?.scrollTop ?? 0) - win.scrollTop, width: 120, height: btnH}),
        scrollIntoViewIfNeeded: async () => { state.scrolls++; },
    };
    const page = {
        evaluate: async (fn, arg) => fn(arg),
        locator: () => btn,
        mouse: {click: async () => { state.clicks++; }},
    };
    return {page, btn, state};
}

afterEach(() => {
    for (const k of ['document', 'getComputedStyle', 'innerWidth', 'innerHeight']) delete globalThis[k];
});

test('TC-1: nút dưới màn hình trong div cuộn được cuộn vào màn hình và trả đúng toạ độ nút', async () => {
    const container = scroller({scrollHeight: 2000, clientHeight: VH, overflowY: 'auto'});
    const {page, btn} = fakePage({container, btnY: 1900});
    const box = await ensurePostButtonInView(page, btn);
    assert.equal(container.scrollTop, 1200);
    assert.deepEqual(box, {x: 100, y: 700, width: 120, height: 40});
    assert.ok(box.y + box.height <= VH);
});

test('TC-2: nút thấy rõ từ đầu thì trả toạ độ ngay ở lượt 1', async () => {
    const {page, btn, state} = fakePage({btnY: 300});
    const box = await ensurePostButtonInView(page, btn);
    assert.equal(box.y, 300);
    assert.equal(state.scrolls, 1);
    assert.equal(state.hits, 1);
});

test('TC-3: lượt 1 điểm bấm bị phủ, lượt 2 trúng nút thì trả toạ độ ở lượt 2', async () => {
    const {page, btn, state} = fakePage({btnY: 300, coverRounds: 1});
    const box = await ensurePostButtonInView(page, btn);
    assert.equal(box.y, 300);
    assert.equal(state.scrolls, 2);
});

test('TC-4: nút luôn bị phủ thì ném lỗi "bị che" kèm toạ độ sau 3 lượt, không bấm', async () => {
    const {page, btn, state} = fakePage({btnY: 300, alwaysCovered: true});
    await assert.rejects(ensurePostButtonInView(page, btn), /Nút Đăng bị che\/ngoài màn hình \(100,300,120,40\)/);
    assert.equal(state.scrolls, 3);
    assert.equal(state.clicks, 0);
});

test('TC-5: nút vượt mép dưới đúng 1px bị coi là ngoài màn hình và cuộn đủ 3 lượt rồi báo lỗi', async () => {
    const {page, btn, state} = fakePage({btnY: VH - 40 + 1});
    await assert.rejects(ensurePostButtonInView(page, btn), /bị che\/ngoài màn hình/);
    assert.equal(state.scrolls, 3);
});

test('TC-5: nút có toạ độ y âm bị coi là ngoài màn hình', async () => {
    const {page, btn} = fakePage({btnY: -1});
    await assert.rejects(ensurePostButtonInView(page, btn), /bị che\/ngoài màn hình/);
});

test('TC-5: nút chạm đúng mép dưới vẫn được coi là trong màn hình', async () => {
    const {page, btn} = fakePage({btnY: VH - 40});
    const box = await ensurePostButtonInView(page, btn);
    assert.equal(box.y + box.height, VH);
});

test('TC-6: không có khung cuộn bên trong thì cuộn cửa sổ vẫn tới được nút', async () => {
    const win = scroller({scrollHeight: 2000, clientHeight: VH});
    const {page, btn} = fakePage({win, btnY: 1900});
    const box = await ensurePostButtonInView(page, btn);
    assert.equal(win.scrollTop, 1200);
    assert.equal(box.y, 700);
});

test('scrollToBottom bỏ qua tổ tiên không cuộn được (overflow visible) dù nội dung dài', async () => {
    const container = scroller({scrollHeight: 2000, clientHeight: VH, overflowY: 'visible'});
    const {page} = fakePage({container, btnY: 1900});
    await scrollToBottom(page);
    assert.equal(container.scrollTop, 0);
});

// ================= FEAT-030: Follow TikTok =================
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-follow-'));
const at = (h, m = 0, d = 17) => new Date(2026, 11, d, h, m).getTime();
const hourOf = e => new Date(e.start).getHours();
const tick = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
afterEach(() => { setDayConfig(null); });

// Trang tìm người dùng giả. people: [[tên, chữ trên nút]]; shown = số thẻ có sẵn, mỗi lần cuộn thêm bấy nhiêu;
// onClick(card, web): việc xảy ra khi bấm nút (mặc định nút đổi thành "Đang Follow"); landing = trang thật khi mở URL
// FEAT-038: steps = thao tác tìm kiếm theo thứ tự; onStep(bước, web) chạy sau mỗi thao tác; missing = bước không bao giờ hiện;
// tabs = chữ các tab; tabDelay = số lần kiểm mà tab chưa hiện; stuck = bấm tab mà trang không đổi
// load = chờ trang tải xong; typed(chữ, lần gõ) = chữ thật sự có trong ô sau khi gõ
// opensAt = bấm Tìm kiếm lần thứ mấy thì ô nhập mới hiện; appear = việc xảy ra trong lúc chờ ô hiện
// inputSel = loại ô nhập trong khung tìm kiếm; bấm Tìm kiếm khi khung đang mở (chưa Escape) → trang tự tìm từ khoá gợi ý
function fakeTiktok(people, {shown = 99, onClick = card => { card.text = 'Đang Follow'; }, landing, captcha = false,
    onStep = () => {}, missing, tabs = ['Video', 'Người dùng'], tabDelay = 0, stuck = false,
    load = async () => {}, typed = text => text, opensAt = 1, appear = async () => {},
    inputSel = 'input[type="search"]'} = {}) {
    const cards = people.map(([user, text]) => ({user, text}));
    const web = {url: '', visible: 0, clicks: [], scrolls: 0, opened: [], closed: false, captcha, notes: [], steps: [], input: 'chữ cũ'};
    const did = step => { web.steps.push(step); onStep(step, web); };
    let typings = 0, tabChecks = 0;
    const type = async text => { web.input += typed(text, ++typings); did(`gõ ${web.input}`); };
    const nav = (step, ready) => {
        const count = async () => (step !== missing && ready() ? 1 : 0);
        const need = async () => { if (!await count()) throw new Error('Timeout 5000ms exceeded'); };
        return {
            step, count,
            click: async () => { await need(); clickNav(step); },
            waitFor: async opts => { await appear(opts); await need(); },
        };
    };
    const clickNav = step => {
        if (step.startsWith('tab') && !stuck) Object.assign(web, {url: 'https://www.tiktok.com/search/user?q=x', visible: shown});
        if (step === 'nút Tìm kiếm') {
            if (web.panel) web.url = SUGGESTED;
            web.panel = true;
        }
        did(step);
    };
    const page = {
        keyboard: {press: async key => { if (key === 'Escape') web.panel = false; did(key); }},
        waitForLoadState: async (...args) => { await load(...args); did('tải xong'); },
        goto: async u => { web.opened.push(u); web.url = landing ?? u; web.visible = shown; },
        url: () => web.url,
        $$eval: async (_, fn) => (web.url.includes('/search/user') ? fn(cards.slice(0, web.visible).map(c => ({
            getAttribute: () => `/@${c.user}`,
            querySelector: () => (c.text === null ? null : {textContent: ` ${c.text} `}),
        }))) : []),
        evaluate: async () => web.captcha,
        mouse: {wheel: async () => { web.scrolls++; web.visible += shown; }},
        locator: sel => {
            if (sel.includes('nav-search-icon')) return {first: () => nav('nút Tìm kiếm', () => true)};
            if (sel.includes('input[type="search"]')) return {first: () => ({
                ...nav('ô nhập từ khoá', () => web.url === SUGGESTED || (searchClicks(web) >= opensAt && sel.includes(inputSel))),
                fill: async text => { web.input = text; }, pressSequentially: type,
                inputValue: async () => web.input, press: async key => did(key),
            })};
            if (sel.includes('tux-tabbar-item')) return {filter: ({hasText}) => ({first: () => {
                const tab = tabs.find(text => hasText.test(text));
                return nav(`tab ${tab}`, () => tab && web.steps.includes('Enter') && ++tabChecks > tabDelay);
            }})};
            return {first: () => ({
                card: cards.find(c => sel.startsWith(`a[href="/@${c.user}"]`)), count: async () => 1, scrollIntoViewIfNeeded: async () => {},
            })};
        },
        close: async () => { web.closed = true; },
    };
    const run = (cfg = {}, opts = {}) => followUsers({newPage: async () => page}, {dataDir: web.dir ??= tmp(), ...cfg}, {
        notify: async text => { web.notes.push(text); }, wait: async () => {}, stepMs: 0,
        click: async (_, btn) => {
            if (btn.step) clickNav(btn.step);
            else { web.clicks.push(btn.card.user); onClick(btn.card, web); }
            return true;
        }, ...opts,
    });
    return {web, page, run};
}
const SUGGESTED = 'https://www.tiktok.com/search?q=goi-y';
const searchClicks = web => web.steps.filter(s => s === 'nút Tìm kiếm').length;
const strangers = n => Array.from({length: n}, (_, i) => [`user.${i}`, 'Follow']);
const doneNote = (count, need) => `✅ Xong lượt Follow TikTok\nĐã follow: ${count}/${need} người`;

test('FEAT-030 TC-1 khoảng 3-5 → follow đúng 3 đến 5 người khác nhau, ghi lịch sử, mở đúng trang tìm kiếm', async () => {
    for (const [rand, n] of [[0, 3], [0.5, 4], [0.999, 5]]) {
        const {web, run} = fakeTiktok(strangers(8));
        assert.deepEqual(await run({tiktokFollowCount: '3-5', tiktokFollowKeyword: '1000 flow'}, {rand: () => rand}), {count: n, reason: null});
        assert.equal(new Set(web.clicks).size, n);
        assert.equal(web.clicks.length, n);
        assert.deepEqual(Object.keys(loadFollowed(web.dir)), web.clicks);
        assert.deepEqual(web.opened, ['https://www.tiktok.com/']);
        assert.equal(web.closed, true);
    }
});

test('FEAT-030 TC-2 cần 5, cuộn hết chỉ có 2 → follow 2, cuộn có giới hạn, không lỗi', async () => {
    const {web, run} = fakeTiktok(strangers(2), {shown: 1});
    assert.deepEqual(await run({tiktokFollowCount: '5'}), {count: 2, reason: null});
    assert.equal(web.scrolls, 15);
    assert.deepEqual(web.notes, [doneNote(2, 5)]);
});

test('FEAT-030 TC-3 không có kết quả → 0 người, log cảnh báo', async () => {
    const logs = [];
    const on = e => logs.push(e.msg);
    bus.on('log', on);
    try {
        assert.deepEqual(await fakeTiktok([]).run(), {count: 0, reason: null});
    } finally {
        bus.off('log', on);
    }
    assert.ok(logs.some(m => /Không thấy người nào chưa follow/.test(m)));
});

test('FEAT-030 TC-4 bấm Follow làm trang chuyển sang hồ sơ → mở lại danh sách, cuộn tìm lại, không bấm lại người đó', async () => {
    const {web, run} = fakeTiktok(strangers(3), {shown: 1, onClick: (card, w) => {
        card.text = 'Đang Follow';
        w.url = `https://www.tiktok.com/@${card.user}`;
    }});
    assert.equal((await run({tiktokFollowCount: '3'})).count, 3);
    assert.deepEqual(web.clicks.toSorted(), ['user.0', 'user.1', 'user.2']);
    assert.equal(web.opened.length, 4);
});

test('FEAT-030 TC-5 chỉ bấm nút "Follow", "Follow lại", "Follow back"; bỏ người đang follow, bạn bè và người có trong lịch sử', async () => {
    const {web, run} = fakeTiktok([['a', 'Đang Follow'], ['b', 'Bạn bè'], ['c', 'Follow lại'], ['old', 'Follow'], ['d', 'Follow back'],
        ['e', 'Following'], ['f', 'Follow'], ['g', null]]);
    web.dir = tmp();
    saveFollowed(web.dir, {old: '2026-12-01T00:00:00.000Z'});
    assert.equal((await run({tiktokFollowCount: '5'})).count, 3);
    assert.deepEqual(web.clicks.toSorted(), ['c', 'd', 'f']);
    assert.deepEqual(Object.keys(loadFollowed(web.dir)), ['old', ...web.clicks]);
});

test('FEAT-030 lịch sử hỏng → coi như rỗng, vẫn follow', async () => {
    const {web, run} = fakeTiktok(strangers(1));
    web.dir = tmp();
    fs.writeFileSync(path.join(web.dir, 'followed_users.json'), '{hỏng');
    assert.equal((await run()).count, 1);
});

test('FEAT-030 TC-9 trang chuyển tới /login (lúc mở hoặc sau khi bấm) → dừng, đúng 1 Telegram', async () => {
    const login = 'https://www.tiktok.com/login?redirect_url=x';
    const closed = fakeTiktok(strangers(3), {landing: login});
    assert.match((await closed.run()).reason, /chưa đăng nhập/);
    assert.deepEqual([closed.web.clicks.length, closed.web.notes.length], [0, 1]);
    const later = fakeTiktok(strangers(3), {onClick: (_, w) => { w.url = login; }});
    assert.match((await later.run()).reason, /chưa đăng nhập/);
    assert.deepEqual([later.web.clicks.length, later.web.notes.length], [1, 1]);
});

test('FEAT-030 TC-10 nút không đổi trạng thái 2 người liên tiếp → dừng, đúng 1 Telegram', async () => {
    const {web, run} = fakeTiktok(strangers(6), {onClick: () => {}});
    const r = await run({tiktokFollowCount: '5'});
    assert.equal(r.count, 0);
    assert.match(r.reason, /không đổi 2 người liên tiếp/);
    assert.deepEqual([web.clicks.length, web.notes.length], [2, 1]);
    assert.deepEqual(loadFollowed(web.dir), {});
});

test('FEAT-030 TC-26 người 1 không đổi, người 2 đổi, người 3 không đổi → không dừng, không lấy người khác bù (FEAT-035 BR-4)', async () => {
    const {web, run} = fakeTiktok(strangers(8), {onClick: (card, w) => {
        if (w.clicks.length === 2) card.text = 'Đang Follow';
    }});
    assert.deepEqual(await run({tiktokFollowCount: '3'}), {count: 1, reason: null});
    assert.equal(web.clicks.length, 3);
    assert.deepEqual(web.notes, [doneNote(1, 3)]);
});

test('FEAT-030 TC-12 Dừng sau người thứ 1 → không bấm người thứ 2', async () => {
    let running = true;
    const {web, run} = fakeTiktok(strangers(5), {onClick: card => { card.text = 'Đang Follow'; running = false; }});
    assert.deepEqual(await run({tiktokFollowCount: '3'}, {isRunning: () => running}), {count: 1, reason: null});
    assert.equal(web.clicks.length, 1);

    running = true;
    const late = fakeTiktok(strangers(5));
    const locator = late.page.locator;
    late.page.locator = sel => (!sel.startsWith('a[') ? locator(sel)
        : {first: () => ({...locator(sel).first(), scrollIntoViewIfNeeded: async () => { running = false; }})});
    assert.equal((await late.run({}, {isRunning: () => running})).count, 0);
    assert.deepEqual(late.web.clicks, []); // Dừng lúc đang cuộn tới nút
});

test('FEAT-030 TC-23 blockedReason: khung captcha đang hiển thị → có lý do; khung ẩn hoặc trang thường → null', async () => {
    const page = {url: () => 'https://www.tiktok.com/search/user?q=login', evaluate: async (fn, arg) => fn(arg)};
    const frame = (size, visibility) => ({getBoundingClientRect: () => ({width: size, height: size}), visibility});
    globalThis.getComputedStyle = el => el;
    for (const [els, expected] of [[[], null], [[frame(0, 'visible'), frame(300, 'hidden')], null], [[frame(300, 'visible')], 'TikTok hiện captcha']]) {
        globalThis.document = {querySelectorAll: () => els};
        assert.equal(await blockedReason(page), expected);
    }
});

// ---------- FEAT-034: tin báo cuối lượt và tiêu đề Telegram ----------
test('FEAT-034 TC-1 follow đủ người → đúng 1 tin ghi số đã follow trên số cần', async () => {
    const {web, run} = fakeTiktok(strangers(8));
    await run({tiktokFollowCount: '4'});
    assert.deepEqual(web.notes, ['✅ Xong lượt Follow TikTok\nĐã follow: 4/4 người']);
});

test('FEAT-034 TC-2 không có ai để follow → 1 tin ghi 0 người', async () => {
    const {web, run} = fakeTiktok([]);
    await run({tiktokFollowCount: '4'});
    assert.deepEqual(web.notes, [doneNote(0, 4)]);
});

test('FEAT-034 TC-3 bấm Dừng sau 2 người → 1 tin ghi 2 người', async () => {
    const {web, run} = fakeTiktok(strangers(8));
    await run({tiktokFollowCount: '4'}, {isRunning: () => web.clicks.length < 2});
    assert.deepEqual(web.notes, [doneNote(2, 4)]);
});

test('FEAT-034 TC-4 captcha sau khi follow 1 người → chỉ 1 tin "Dừng lượt" có số người, không có tin "Xong"', async () => {
    const {web, run} = fakeTiktok(strangers(8), {onClick: (card, w) => {
        if (w.clicks.length === 1) card.text = 'Đang Follow';
        else w.captcha = true;
    }});
    assert.equal((await run({tiktokFollowCount: '4'})).count, 1);
    assert.deepEqual(web.notes, ['⛔ Dừng lượt Follow TikTok\nLý do: TikTok hiện captcha\nĐã follow: 1 người']);
});

test('FEAT-034 góp ý PMO #8: mặc định mỗi lượt follow 5-20 người, khoảng tự nhập vẫn được giữ', async () => {
    for (const [count, rand, n] of [['', 0, 5], ['', 0.999, 20], ['5-20', 0.999, 20], ['3-5', 0.999, 5]]) {
        const {web, run} = fakeTiktok(strangers(30), {shown: 10});
        assert.deepEqual(await run({tiktokFollowCount: count}, {rand: () => rand}), {count: n, reason: null});
        assert.equal(new Set(web.clicks).size, n);
        assert.deepEqual(web.notes, [doneNote(n, n)]);
    }
    assert.match(src('config.js'), /tiktokFollowCount: '5-20'/);
    assert.ok(src('index.html').includes('id="tiktokFollowCount" placeholder="5-20"'));
});

test('FEAT-034 TC-5 TC-6 tin Telegram mở đầu bằng [NTT Auto]; thiếu token hoặc admin → false, không gọi mạng', async t => {
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, {body}) => {
        sent.push(JSON.parse(body));
        return {json: async () => ({ok: true, result: {}})};
    });
    assert.equal(await sendTelegram({telegramToken: '', telegramAdmin: '1'}, 'x'), false);
    assert.equal(await sendTelegram({telegramToken: 'gia', telegramAdmin: ' '}, 'x'), false);
    assert.equal(sent.length, 0);
    assert.equal(await sendTelegram({telegramToken: 'gia', telegramAdmin: '1'}, 'Nội dung'), true);
    assert.deepEqual(sent, [{chat_id: '1', text: '[NTT Auto]\nNội dung'}]);
});

// ---------- FEAT-035: gom dư rồi chọn ngẫu nhiên ----------
const captureLogs = t => {
    const logs = [];
    const on = e => logs.push(e.msg);
    bus.on('log', on);
    t.after(() => bus.off('log', on));
    return logs;
};

test('FEAT-035 TC-1 cần 12, trang có 20 → gom 15, follow 12 người khác nhau trong nhóm, không theo thứ tự trang', async t => {
    const logs = captureLogs(t);
    const {web, run} = fakeTiktok(strangers(20), {shown: 5});
    assert.deepEqual(await run({tiktokFollowCount: '12'}, {rand: () => 0}), {count: 12, reason: null});
    const pool = strangers(15).map(([user]) => user);
    assert.equal(new Set(web.clicks).size, 12);
    assert.ok(web.clicks.every(u => pool.includes(u)));
    assert.notDeepEqual(web.clicks, pool.slice(0, 12));
    assert.ok(logs.some(m => m.includes('Đã gom 15 người chưa follow, chọn ngẫu nhiên 12 người')));
});

test('FEAT-035 TC-2 TC-3 ngưỡng gom 1→4, 5→8, 12→15, 13→17, 20→25: thiếu 1 người thì cuộn tiếp, đủ thì thôi', async () => {
    for (const [need, pool] of [[1, 4], [5, 8], [12, 15], [13, 17], [20, 25]]) {
        for (const shown of [pool, pool - 1, need]) {
            const {web, run} = fakeTiktok(strangers(60), {shown});
            await run({tiktokFollowCount: String(need)});
            assert.equal(web.scrolls, Math.ceil(pool / shown) - 1, `cần ${need}, có sẵn ${shown}`);
            assert.equal(web.clicks.length, need);
        }
    }
});

test('FEAT-035 TC-4 TC-5 trang không thêm người → cuộn đúng 15 lần; có 13 follow 12, có 9 follow 9', async () => {
    for (const [have, count] of [[13, 12], [9, 9]]) {
        const {web, run} = fakeTiktok(strangers(have));
        assert.deepEqual(await run({tiktokFollowCount: '12'}), {count, reason: null});
        assert.equal(web.scrolls, 15);
        assert.deepEqual(web.notes, [doneNote(count, 12)]);
    }
});

test('FEAT-035 TC-6 người đã follow trước đây không được tính vào ngưỡng', async () => {
    const {web, run} = fakeTiktok(strangers(30), {shown: 15});
    web.dir = tmp();
    saveFollowed(web.dir, {'user.0': '2026-12-01T00:00:00.000Z'});
    await run({tiktokFollowCount: '12'});
    assert.equal(web.scrolls, 1);
    assert.ok(!web.clicks.includes('user.0'));
});

test('FEAT-035 TC-7 1 trong 12 người follow lỗi → bấm đúng 12 người, tin cuối lượt 11/12', async () => {
    const {web, run} = fakeTiktok(strangers(20), {onClick: (card, w) => { if (w.clicks.length !== 4) card.text = 'Đang Follow'; }});
    assert.deepEqual(await run({tiktokFollowCount: '12'}), {count: 11, reason: null});
    assert.equal(web.clicks.length, 12);
    assert.deepEqual(web.notes, [doneNote(11, 12)]);
});

// ---------- FEAT-038: tìm người dùng bằng thao tác tìm kiếm ----------
const searchSteps = (keyword, tab = 'Người dùng') =>
    ['tải xong', 'Escape', 'nút Tìm kiếm', 'ô nhập từ khoá', `gõ ${keyword}`, 'Enter', `tab ${tab}`];
const stopNote = reason => `⛔ Dừng lượt Follow TikTok\nLý do: ${reason}\nĐã follow: 0 người`;

test('FEAT-038 TC-1 TC-2 TC-3 TC-4 đi đúng thứ tự từ trang chủ, gõ đúng từ khoá thay chữ cũ; ô trống → 1000 flows', async () => {
    for (const [keyword, typed] of [['', '1000 flows'], ['   ', '1000 flows'], [undefined, '1000 flows'], ['mèo cute', 'mèo cute']]) {
        const {web, run} = fakeTiktok(strangers(5));
        assert.deepEqual(await run({tiktokFollowCount: '2', tiktokFollowKeyword: keyword}), {count: 2, reason: null});
        assert.deepEqual(web.opened, ['https://www.tiktok.com/']);
        assert.deepEqual(web.steps, searchSteps(typed));
    }
    assert.match(src('config.js'), /tiktokFollowKeyword: '1000 flows'/);
    assert.ok(src('index.html').includes('id="tiktokFollowKeyword" placeholder="1000 flows"'));
});

test('FEAT-038 TC-5 tab "Users" bấm được; chỉ có tab gần giống thì không bấm', async () => {
    const en = fakeTiktok(strangers(5), {tabs: ['Videos', 'Users']});
    assert.equal((await en.run({tiktokFollowCount: '1'})).count, 1);
    assert.deepEqual(en.web.steps, searchSteps('1000 flows', 'Users'));
    const none = fakeTiktok(strangers(5), {tabs: ['Video', 'Người dùng khác']});
    assert.match((await none.run()).reason, /không thấy tab Người dùng/);
    assert.equal(none.web.steps.at(-1), 'Enter');
});

test('FEAT-038 TC-7 trang chuyển sang hồ sơ sau khi bấm → mở lại danh sách bằng địa chỉ có từ khoá, không tìm kiếm lại', async () => {
    const {web, run} = fakeTiktok(strangers(5), {onClick: (card, w) => {
        card.text = 'Đang Follow';
        w.url = `https://www.tiktok.com/@${card.user}`;
    }});
    assert.equal((await run({tiktokFollowCount: '2', tiktokFollowKeyword: 'mèo cute'})).count, 2);
    const list = 'https://www.tiktok.com/search/user?q=m%C3%A8o%20cute';
    assert.deepEqual(web.opened, ['https://www.tiktok.com/', list, list]);
    assert.deepEqual(web.steps, searchSteps('mèo cute'));
});

test('FEAT-038 TC-8 TC-9 thiếu nút, ô nhập, tab hoặc trang danh sách → không follow ai, đúng 1 tin nêu bước lỗi', async () => {
    for (const [opts, reason] of [
        [{missing: 'nút Tìm kiếm'}, 'không bấm được nút Tìm kiếm'],
        [{missing: 'ô nhập từ khoá'}, 'bấm Tìm kiếm 3 lần mà ô nhập từ khoá không hiện'],
        [{missing: 'tab Người dùng'}, 'không thấy tab Người dùng sau 30 giây'],
        [{stuck: true}, 'bấm tab Người dùng mà không thấy trang danh sách sau 30 giây'],
    ]) {
        const {web, run} = fakeTiktok(strangers(5), opts);
        assert.deepEqual(await run(), {count: 0, reason});
        assert.deepEqual([web.clicks, web.notes, web.closed], [[], [stopNote(reason)], true]);
    }
});

test('FEAT-038 TC-10 tab hiện ở lần kiểm cuối → vẫn chạy; muộn hơn một lần → dừng', async () => {
    assert.equal((await fakeTiktok(strangers(5), {tabDelay: 29}).run({tiktokFollowCount: '1'})).count, 1);
    assert.match((await fakeTiktok(strangers(5), {tabDelay: 30}).run()).reason, /không thấy tab Người dùng/);
});

test('FEAT-038 TC-11 captcha hoặc trang đăng nhập hiện giữa lúc tìm kiếm → đúng lý do, 1 tin, không bấm tiếp', async () => {
    for (const [at, change, reason] of [
        ['Enter', {captcha: true}, 'TikTok hiện captcha'],
        ['tab Người dùng', {captcha: true}, 'TikTok hiện captcha'],
        ['nút Tìm kiếm', {url: 'https://www.tiktok.com/login'}, 'Chrome tab Đăng TikTok chưa đăng nhập TikTok'],
    ]) {
        const {web, run} = fakeTiktok(strangers(5), {onStep: (step, w) => { if (step === at) Object.assign(w, change); }});
        assert.deepEqual(await run(), {count: 0, reason});
        assert.deepEqual([web.steps.at(-1), web.clicks, web.notes], [at, [], [stopNote(reason)]]);
    }
});

test('FEAT-038 TC-12 TC-17 bấm Dừng sau một bước tìm kiếm → không làm bước tiếp theo, không follow ai', async () => {
    for (const at of ['tải xong', 'nút Tìm kiếm', 'ô nhập từ khoá', 'gõ 1000 flows', 'Enter', 'tab Người dùng']) {
        let running = true;
        const {web, run} = fakeTiktok(strangers(5), {onStep: step => { if (step === at) running = false; }});
        assert.deepEqual(await run({}, {isRunning: () => running}), {count: 0, reason: null});
        assert.deepEqual([web.steps.at(-1), web.clicks], [at, []]);
    }
});

test('FEAT-038 trang đang chuyển sau Enter làm lần kiểm captcha lỗi → thử lại, không hỏng lượt', async () => {
    let broken = false;
    const {page, run} = fakeTiktok(strangers(5), {onStep: step => { if (step === 'Enter') broken = true; }});
    page.evaluate = async () => {
        if (!broken) return false;
        broken = false;
        throw new Error('Execution context was destroyed');
    };
    assert.equal((await run({tiktokFollowCount: '1'})).count, 1);
});

test('FEAT-038 BUG-01 TC-13 trang chưa tải xong → chưa thao tác gì; tải xong mới bấm Tìm kiếm', async () => {
    let loaded, waited;
    const {web, run} = fakeTiktok(strangers(5), {load: (...args) => { waited = args; return new Promise(r => { loaded = r; }); }});
    const done = run({tiktokFollowCount: '1'});
    await tick();
    assert.deepEqual([web.steps, waited], [[], ['load', {timeout: 30_000}]]);
    loaded();
    assert.equal((await done).count, 1);
    assert.deepEqual(web.steps, searchSteps('1000 flows'));
});

test('FEAT-038 BUG-01 TC-14 TC-17 quá 30 giây chưa tải xong → dừng, 1 tin đúng lý do; đã bấm Dừng thì không báo', async () => {
    const load = async () => { throw new Error('Timeout 30000ms exceeded'); };
    for (const [landing, reason] of [
        [undefined, 'TikTok chưa tải xong sau 30 giây'],
        ['https://www.tiktok.com/login', 'Chrome tab Đăng TikTok chưa đăng nhập TikTok'],
    ]) {
        const {web, run} = fakeTiktok(strangers(5), {load, landing});
        assert.deepEqual(await run(), {count: 0, reason});
        assert.deepEqual([web.steps, web.clicks, web.notes], [[], [], [stopNote(reason)]]);
    }
    let running = true;
    const stopped = fakeTiktok(strangers(5), {load: async () => { running = false; return load(); }});
    assert.deepEqual(await stopped.run({}, {isRunning: () => running}), {count: 0, reason: null});
    assert.deepEqual(stopped.web.steps, []);
});

test('FEAT-038 BUG-01 TC-15 TC-16 chữ không vào ô → không Enter, bấm ô và gõ lại; đúng ở lần 2 hoặc 3 thì Enter 1 lần', async () => {
    for (const good of [2, 3]) {
        const entered = [];
        const {web, run} = fakeTiktok(strangers(5), {
            typed: (text, n) => (n < good ? '' : text),
            onStep: (step, w) => { if (step === 'Enter') entered.push(w.input); },
        });
        assert.equal((await run({tiktokFollowCount: '1'})).count, 1);
        assert.deepEqual(entered, ['1000 flows']);
        assert.equal(web.steps.filter(s => s === 'ô nhập từ khoá').length, good);
    }
});

test('FEAT-038 BUG-01 TC-16 sai chữ hoặc lỗi thao tác ô cả 3 lần → không Enter, 0 người, 1 tin', async () => {
    const reason = 'không nhập được từ khoá vào ô tìm kiếm';
    for (const typed of [text => text.slice(1), () => { throw new Error('Element is not attached'); }]) {
        const {web, run} = fakeTiktok(strangers(5), {typed});
        assert.deepEqual(await run(), {count: 0, reason});
        assert.equal(web.steps.filter(s => s === 'ô nhập từ khoá').length, 3);
        assert.equal(web.steps.includes('Enter'), false);
        assert.deepEqual([web.clicks, web.notes], [[], [stopNote(reason)]]);
    }
});

const followLines = t => {
    const logs = captureLogs(t);
    return () => logs.splice(0).map(l => (l.msg ?? l).replace(/^.*?\[FOLLOW\] /, ''));
};

test('FEAT-038 TC-18 log một dòng cho mỗi bước tìm kiếm xong; dừng ở ô nhập thì không có dòng nhập từ khoá và Enter', async t => {
    const lines = followLines(t);
    const {web, run} = fakeTiktok(strangers(5));
    await run({tiktokFollowCount: '1'});
    const opened = ['🌐 Mở TikTok, tìm "1000 flows" — cần follow 1 người', '✔️ TikTok đã tải xong', '✔️ Đã mở tìm kiếm'];
    assert.deepEqual(lines(), [
        ...opened, '✔️ Đã bấm ô tìm kiếm', '✔️ Đã nhập từ khoá "1000 flows"', '✔️ Đã nhấn Enter', '✔️ Đã mở tab Người dùng',
        '👥 Đã gom 5 người chưa follow, chọn ngẫu nhiên 1 người', `➕ Đã follow @${web.clicks[0]} (1/1)`, '✅ Xong lượt follow: 1/1 người',
    ]);
    await fakeTiktok(strangers(5), {typed: () => ''}).run({tiktokFollowCount: '1'});
    assert.deepEqual(lines(), [...opened, ...Array(3).fill('✔️ Đã bấm ô tìm kiếm'),
        '⚠️ ⛔ Dừng lượt follow: không nhập được từ khoá vào ô tìm kiếm (đã follow 0 người)']);
});

test('FEAT-038 BUG-02 TC-19 bấm Tìm kiếm mà ô nhập chưa hiện → chưa báo đã mở, bấm lại rồi chạy tiếp', async t => {
    const lines = followLines(t);
    const {web, run} = fakeTiktok(strangers(5), {opensAt: 2});
    assert.equal((await run({tiktokFollowCount: '1'})).count, 1);
    assert.equal(searchClicks(web), 2);
    assert.deepEqual(lines().slice(1, 5), [
        '✔️ TikTok đã tải xong', '⚠️ Bấm Tìm kiếm lần 1/3 mà ô nhập từ khoá chưa hiện', '✔️ Đã mở tìm kiếm', '✔️ Đã bấm ô tìm kiếm',
    ]);
});

test('FEAT-038 BUG-02 TC-20 ô nhập hiện ở lần bấm 3 → chạy tiếp; không hiện sau 3 lần → không gõ, không Enter, 1 tin', async () => {
    const last = fakeTiktok(strangers(5), {opensAt: 3});
    assert.equal((await last.run({tiktokFollowCount: '1'})).count, 1);
    assert.equal(searchClicks(last.web), 3);
    const reason = 'bấm Tìm kiếm 3 lần mà ô nhập từ khoá không hiện';
    const {web, run} = fakeTiktok(strangers(5), {opensAt: 4});
    assert.deepEqual(await run(), {count: 0, reason});
    assert.deepEqual(web.steps, ['tải xong', ...Array(3).fill(['Escape', 'nút Tìm kiếm']).flat()]);
    assert.deepEqual([web.clicks, web.notes], [[], [stopNote(reason)]]);
});

test('FEAT-038 BUG-02 TC-25 ô nhập không phải type="search" → nhận ra ngay lần bấm đầu, không bấm lại làm TikTok tìm từ khoá gợi ý', async () => {
    for (const inputSel of ['input[type="text"]', 'input:not([type])']) {
        const {web, run} = fakeTiktok(strangers(5), {inputSel});
        assert.equal((await run({tiktokFollowCount: '1'})).count, 1);
        assert.deepEqual(web.steps, searchSteps('1000 flows'));
    }
});

test('FEAT-038 BUG-02 TC-26 phải bấm lại Tìm kiếm → đóng khung đang mở trước, TikTok không tìm từ khoá gợi ý', async () => {
    const urls = [];
    const {web, run} = fakeTiktok(strangers(5), {opensAt: 2, onStep: (_, w) => urls.push(w.url)});
    assert.equal((await run({tiktokFollowCount: '1'})).count, 1);
    assert.ok(!urls.includes(SUGGESTED));
    assert.deepEqual(web.steps.slice(1, 6), ['Escape', 'nút Tìm kiếm', 'Escape', 'nút Tìm kiếm', 'ô nhập từ khoá']);
});

test('FEAT-038 BUG-02 TC-27 TikTok vẫn tự tìm từ khoá gợi ý → không báo đã mở tìm kiếm, không gõ, dừng lượt, 1 tin', async t => {
    const lines = followLines(t);
    const reason = 'TikTok tự tìm từ khoá gợi ý khi chưa nhập từ khoá';
    const {web, run} = fakeTiktok(strangers(5), {onStep: (step, w) => { if (step === 'nút Tìm kiếm') w.url = SUGGESTED; }});
    assert.deepEqual(await run(), {count: 0, reason});
    assert.deepEqual(web.steps, ['tải xong', 'Escape', 'nút Tìm kiếm']);
    assert.deepEqual([web.clicks, web.notes], [[], [stopNote(reason)]]);
    assert.ok(!lines().includes('✔️ Đã mở tìm kiếm'));
});

test('FEAT-038 BUG-02 TC-21 ô nhập hiện chậm trong lúc chờ → không bấm Tìm kiếm lần nữa', async () => {
    let show, waited;
    const {web, run} = fakeTiktok(strangers(5), {appear: opts => { waited = opts; return new Promise(r => { show = r; }); }});
    const done = run({tiktokFollowCount: '1'});
    for (let i = 0; i < 1000 && !show; i++) await tick();
    assert.deepEqual([web.steps.at(-1), waited], ['nút Tìm kiếm', {timeout: 5000}]);
    show();
    assert.equal((await done).count, 1);
    assert.deepEqual(web.steps, searchSteps('1000 flows'));
});

test('FEAT-038 BUG-02 TC-22 nghỉ 2 giây sau mở tìm kiếm, bấm ô, gõ chữ; nghỉ 4 giây sau Enter', async t => {
    const {web, run} = fakeTiktok(strangers(5));
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => { web.steps.push(`nghỉ ${ms}`); setImmediate(fn); });
    await run({tiktokFollowCount: '1'}, {stepMs: 4000});
    assert.deepEqual(web.steps.slice(0, web.steps.indexOf('tab Người dùng') + 1), [
        'tải xong', 'nghỉ 4000', 'Escape', 'nút Tìm kiếm', 'nghỉ 2000', 'ô nhập từ khoá', 'nghỉ 2000',
        'gõ 1000 flows', 'nghỉ 2000', 'Enter', 'nghỉ 4000', 'tab Người dùng',
    ]);
});

test('FEAT-038 BUG-02 TC-23 bấm Dừng lúc đang nghỉ sau từng bước → không làm bước kế, không báo lỗi', async t => {
    let web, at, running;
    t.mock.method(globalThis, 'setTimeout', fn => { if (web.steps.at(-1) === at) running = false; setImmediate(fn); });
    for (at of ['nút Tìm kiếm', 'ô nhập từ khoá', 'gõ 1000 flows', 'Enter']) {
        running = true;
        const fake = fakeTiktok(strangers(5));
        web = fake.web;
        assert.deepEqual(await fake.run({}, {isRunning: () => running}), {count: 0, reason: null});
        assert.deepEqual([web.steps.at(-1), web.clicks, web.notes.filter(n => n.includes('⛔'))], [at, [], []]);
    }
});

test('FEAT-038 BUG-02 TC-23 bấm Dừng lúc đang chờ ô nhập hiện → không bấm lại, không gõ, không báo lỗi', async () => {
    for (const opensAt of [1, 4]) {
        let running = true;
        const {web, run} = fakeTiktok(strangers(5), {opensAt, appear: async () => { running = false; }});
        assert.deepEqual(await run({}, {isRunning: () => running}), {count: 0, reason: null});
        assert.deepEqual(web.steps, ['tải xong', 'Escape', 'nút Tìm kiếm']);
        assert.deepEqual(web.notes.filter(n => n.includes('⛔')), []);
    }
});

test('FEAT-038 BUG-02 TC-28 bấm Dừng lúc chờ ô nhập, đúng khi TikTok tự tìm từ khoá gợi ý → không gõ, không báo lỗi', async () => {
    let running = true;
    const {web, run} = fakeTiktok(strangers(5), {appear: async () => { running = false; web.url = SUGGESTED; }});
    assert.deepEqual(await run({}, {isRunning: () => running}), {count: 0, reason: null});
    assert.deepEqual(web.steps, ['tải xong', 'Escape', 'nút Tìm kiếm']);
    assert.deepEqual(web.notes.filter(n => n.includes('⛔')), []);
});

test('FEAT-038 BUG-02 TC-24 captcha hiện khi đang bấm lại Tìm kiếm → báo captcha, không báo ô nhập không hiện', async () => {
    for (const at of [1, 2, 3]) {
        const {web, run} = fakeTiktok(strangers(5), {opensAt: 4, onStep: (_, w) => { w.captcha = searchClicks(w) >= at; }});
        assert.deepEqual(await run(), {count: 0, reason: 'TikTok hiện captcha'});
        assert.equal(searchClicks(web), at);
        assert.deepEqual(web.notes, [stopNote('TikTok hiện captcha')]);
    }
});

// ---------- FEAT-035: canh kẹt khi xử lý video ----------
const MIN = 60_000;
const hang = () => new Promise(() => {});
// Lịch thật, đồng hồ giả; localize(id, opts, lần thứ mấy) thay localizeOne
function watched(t, localize, {kind, videos = 6, io = {}} = {}) {
    t.mock.timers.enable({apis: ['setTimeout']});
    const w = {logs: captureLogs(t), killed: [], notes: [], posts: [], seen: []};
    const p = w.p = new TiktokScheduler({dataDir: tmp(), douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k1,k2'},
        {openCtx: async () => 'dctx', getEnv: async () => ({}), kill: c => { w.killed.push(c); w.onKill?.(c); }, rand: () => 0, kind});
    Object.assign(p.io, {
        cachedSearch: async () => Array.from({length: videos}, (_, i) => ({aweme_id: `100${i}`, create_time: 1, video: {}})),
        douyinHeaders: async () => ({}),
        localizeOne: (ctx, env, {aweme_id: id}, opts) => { w.seen.push(id); return localize(id, opts, w.seen.length); },
        uploadToTiktok: async (_, file) => { w.posts.push(file); },
        sendTelegram: async (_, text) => { w.notes.push(text); },
        ...io,
    });
    w.pass = async ms => { t.mock.timers.tick(ms); await tick(); };
    w.slot = async () => {
        p.running = true;
        w.run = p.runSlot({start: at(21)}, 1);
        await tick();
    };
    return w;
}
const stall = (id, o) => {
    o.onChild(`p${id}`);
    o.onProgress('OCR 45%');
    return hang();
};
const output = async id => ({output: path.join(os.tmpdir(), `ntt-none-${id}.mp4`)});

test('FEAT-035 TC-10 TC-15 kẹt 30 phút → kill, làm lại với video khác; kẹt lần 2 → bỏ khung, đúng 1 tin nêu bước kẹt', async t => {
    const w = watched(t, stall);
    await w.slot();
    await w.pass(30 * MIN - 1);
    assert.deepEqual([w.seen.length, w.killed.length], [1, 0]);
    await w.pass(1);
    assert.deepEqual([w.seen.length, w.notes.length], [2, 0]);
    assert.ok(w.logs.some(m => /Kẹt 30 phút.*OCR 45%/.test(m)));
    await w.pass(30 * MIN);
    assert.equal(await w.run, false);
    assert.equal(new Set(w.seen).size, 2);
    assert.deepEqual(w.killed, w.seen.map(id => `p${id}`));
    assert.equal(w.notes.length, 1);
    assert.match(w.notes[0], /Bỏ khung[\s\S]*Kẹt 30 phút.*OCR 45%/);
    assert.equal(w.posts.length, 0);
});

test('FEAT-035 TC-11 kẹt lúc lấy thông tin video (không có tiến trình con) → vẫn chuyển video khác; về muộn thì không xử lý video cũ', async t => {
    const late = [];
    const w = watched(t, output, {io: {
        cachedSearch: async () => [{aweme_id: '1', create_time: 1}, {aweme_id: '2', create_time: 1}],
        fetchDetail: (_, {awemeId}) => (awemeId === '1' ? new Promise(r => late.push(r)) : Promise.resolve({video: {}})),
    }});
    await w.slot();
    await w.pass(30 * MIN);
    assert.equal(await w.run, true);
    late[0]({video: {}});
    await tick();
    assert.deepEqual([w.seen, w.killed, w.posts.length], [['2'], [], 1]);
});

test('FEAT-035 TC-12 TC-14 tiến độ lặp y hệt hoặc log của việc khác không tính là tiến độ; log SUB thì có', async t => {
    let opts;
    const w = watched(t, (id, o) => { opts = o; return stall(id, o); });
    await w.slot();
    await w.pass(20 * MIN);
    log('SUB', 'dịch xong');
    await w.pass(20 * MIN);
    assert.equal(w.seen.length, 1);
    log('FOLLOW', 'Đã follow @a');
    opts.onProgress('OCR 45%');
    await w.pass(10 * MIN);
    assert.equal(w.seen.length, 2);
    assert.ok(w.logs.some(m => /Kẹt 30 phút.*dịch xong/.test(m)));
    w.p.stop();
    await w.pass(30 * MIN); // bước treo cả khi đã Dừng → bộ canh vẫn thoát, không để sót bộ nghe log sang ca sau
    assert.equal(await w.run, false);
    assert.deepEqual([w.seen.length, w.notes.length], [2, 0]);
});

test('FEAT-035 TC-13 TC-22 tiến độ đổi ngay trước hạn → không bị dừng; xong thì không sót hẹn giờ hay bộ nghe log', async t => {
    let opts, finish;
    const w = watched(t, (id, o) => { opts = o; return new Promise(r => { finish = () => r(output(id)); }); });
    const before = bus.listenerCount('log');
    await w.slot();
    for (let i = 1; i <= 6; i++) {
        await w.pass(30 * MIN - 1);
        opts.onProgress(`OCR ${i}%`);
    }
    assert.equal(bus.listenerCount('log'), before + 1);
    finish();
    assert.equal(await w.run, true);
    assert.equal(bus.listenerCount('log'), before);
    w.p.child = 'việc sau';
    await w.pass(60 * MIN);
    assert.deepEqual([w.killed, w.seen.length, w.posts.length], [[], 1, 1]);
});

test('FEAT-035 TC-16 TC-18 kẹt 1 lần rồi đăng được → xong khung, không có tin bỏ khung; lượt cũ về muộn không đụng lượt mới', async t => {
    const turns = [];
    const w = watched(t, (id, o) => new Promise(resolve => { turns.push({id, o, resolve}); o.onChild(`p${id}`); }));
    await w.slot();
    await w.pass(30 * MIN);
    const [old, next] = turns;
    assert.equal(old.o.isRunning(), false);
    assert.equal(next.o.isRunning(), true);
    old.o.onChild('mở muộn');
    old.o.onChild(null);
    old.o.onProgress('Render 10%');
    old.resolve(await output(old.id));
    await tick();
    assert.deepEqual(w.killed, [`p${old.id}`, 'mở muộn']);
    assert.equal(w.p.child, `p${next.id}`);
    assert.equal(w.posts.length, 0);
    next.resolve(await output(next.id));
    assert.equal(await w.run, true);
    assert.equal(w.posts.length, 1);
    assert.ok(w.posts[0].includes(next.id));
    assert.equal(w.notes.length, 1);
    assert.match(w.notes[0], /Đăng TikTok thành công/);
});

test('FEAT-035 TC-17 kẹt, lỗi thường, kẹt → bỏ khung ở lần kẹt thứ hai', async t => {
    const w = watched(t, (id, o, n) => (n === 2 ? Promise.reject(new Error('lỗi thường')) : stall(id, o)));
    await w.slot();
    await w.pass(30 * MIN);
    assert.equal(w.seen.length, 3);
    await w.pass(30 * MIN);
    assert.equal(await w.run, false);
    assert.deepEqual([w.seen.length, w.notes.length], [3, 1]);
    assert.match(w.notes[0], /Kẹt 30 phút/);
});

test('FEAT-035 TC-19 Test 1 luồng kẹt 2 lần → lỗi nêu bước kẹt, đúng 1 tin; kẹt 1 lần rồi hết video → không có tin', async t => {
    const w = watched(t, stall, {kind: 'product'});
    const run = assert.rejects(w.p.runOnce('product'), /Kẹt 30 phút.*OCR 45%/);
    await tick();
    await w.pass(30 * MIN);
    await w.pass(30 * MIN);
    await run;
    assert.deepEqual([w.seen.length, w.notes.length], [2, 1]);
    assert.match(w.notes[0], /Test 1 luồng[\s\S]*OCR 45%/);

    t.mock.timers.reset();
    const one = watched(t, stall, {kind: 'product', videos: 1});
    const last = assert.rejects(one.p.runOnce('product'), /Kẹt 30 phút/);
    await tick();
    await one.pass(30 * MIN);
    await last;
    assert.deepEqual([one.seen.length, one.notes.length], [1, 0]);
});

test('FEAT-035 TC-20 bước đăng lâu hơn hạn canh → không bị dừng, chỉ gọi đăng 1 lần', async t => {
    let uploads = 0, finish;
    const w = watched(t, output, {io: {uploadToTiktok: () => { uploads++; return new Promise(r => { finish = r; }); }}});
    await w.slot();
    await w.pass(90 * MIN);
    assert.deepEqual([uploads, w.killed.length, w.seen.length], [1, 0, 1]);
    finish();
    assert.equal(await w.run, true);
    assert.equal(uploads, 1);
});

test('FEAT-035 TC-21 bấm Dừng lúc đang xử lý hoặc ngay lúc kẹt lần 1 → không chọn video mới, không có tin bỏ khung', async t => {
    let fail;
    const w = watched(t, (id, o) => { o.onChild('p'); return new Promise((_, reject) => { fail = reject; }); });
    w.onKill = () => fail(new Error('bị kill'));
    await w.slot();
    w.p.stop();
    assert.equal(await w.run, false);
    assert.deepEqual([w.killed, w.seen.length, w.notes.length], [['p'], 1, 0]);

    t.mock.timers.reset();
    const s = watched(t, stall);
    s.onKill = () => s.p.stop();
    await s.slot();
    await s.pass(30 * MIN);
    assert.equal(await s.run, false);
    assert.deepEqual([s.seen.length, s.notes.length], [1, 0]);
});

test('FEAT-035 TC-9 TC-23 log tiến độ: mỗi bước có dòng riêng, OCR 0→100% chỉ 5 dòng, đếm giây cài môi trường chỉ 1 dòng', async t => {
    const w = watched(t, (id, o) => {
        for (let s = 1; s <= 30; s++) o.onProgress(`Đang cài môi trường… ${s}s`);
        for (const step of ['OCR', 'Dịch']) for (let i = 0; i <= 100; i++) o.onProgress(`${step} ${i}%`);
        return output(id);
    });
    await w.slot();
    assert.equal(await w.run, true);
    const lines = re => w.logs.filter(m => re.test(m)).map(m => m.replace(/^.*⏳ /, ''));
    assert.deepEqual(lines(/⏳ OCR/), ['OCR 0%', 'OCR 25%', 'OCR 50%', 'OCR 75%', 'OCR 100%']);
    assert.equal(lines(/⏳ Dịch/).length, 5);
    assert.deepEqual(lines(/⏳ Đang cài/), ['Đang cài môi trường… 1s']);
});

// ---------- Lịch ngày ----------
const dayCfg = (extra = {}) => ({dataDir: tmp(), dayHours: '', tiktokFollowEnabled: true, tiktokFollowTurns: '2',
    tiktokFollowHours: '08:00-23:00', ...extra});
const follows = plan => plan.filter(e => e.kind === 'follow');

test('FEAT-030 TC-6 khoảng "1-2" → chỉ ra 1 hoặc 2 lượt', () => {
    const got = new Set();
    for (let r = 0; r < 1; r += 0.01) got.add(followTurns({tiktokFollowTurns: '1-2'}, 'd', null, () => r).turns);
    assert.deepEqual([...got], [1, 2]);
});

test('FEAT-030 TC-15 số người, số lượt, khoảng giờ sai hoặc trống → dùng mặc định', () => {
    const hours = Array.from({length: 15}, (_, i) => i + 8); // 8…22
    for (const bad of ['', undefined, 'abc', '08:00-', '25:00-26:00', '8h-9h']) {
        assert.deepEqual(followWindow({tiktokFollowEnabled: true, tiktokFollowHours: bad}), hours, String(bad));
    }
    assert.deepEqual(followWindow({tiktokFollowEnabled: true, tiktokFollowHours: '09:00-11:00'}), [9, 10]);
    assert.equal(followWindow({tiktokFollowHours: '09:00-11:00'}), null);
    for (const bad of ['', 'x', '0']) {
        assert.deepEqual(parseCount(bad, [3, 5]), [3, 5]);
        assert.deepEqual(parseCount(bad), [2, 5]); // comment link aff giữ mặc định cũ
        assert.equal(followTurns({tiktokFollowTurns: bad}, 'd', null, () => 0.99).turns, 2);
    }
});

test('FEAT-030 TC-18 mọi giá trị ngẫu nhiên → lượt chỉ ở giờ Trống trong khoảng, không trùng giờ, phiên lướt giữ các giờ còn lại', () => {
    for (let r = 0; r < 1; r += 0.05) {
        const plan = getDayPlan(dayCfg({dayHours: '9=post,12=tiktok', tiktokFollowHours: '09:00-14:00', humanEnabled: true, humanFacebook: true}),
            at(7), () => r);
        const hours = follows(plan).map(hourOf);
        assert.equal(new Set(hours).size, 2);
        assert.ok(hours.every(h => [10, 11, 13].includes(h)), String(hours));
        assert.ok(follows(plan).every(e => e.at >= e.start && e.at < e.end));
        assert.equal(plan.length, 17); // 7…23, mỗi giờ đúng 1 mục
    }
});

test('FEAT-030 TC-17 chỉ còn 1 giờ Trống mà cần 2 lượt → 1 lượt; không còn giờ nào → 0 lượt', () => {
    assert.equal(follows(getDayPlan(dayCfg({dayHours: '9=post', tiktokFollowHours: '09:00-11:00'}), at(7))).length, 1);
    assert.equal(follows(getDayPlan(dayCfg({tiktokFollowHours: '09:00-11:00'}), at(15))).length, 0);
    const done = [{kind: 'human-fb', start: at(10), status: 'done'}];
    assert.deepEqual(pickFollowHours(Array(24).fill(''), [10], done, 1, at(10)), []);
});

test('FEAT-030 TC-7 mở lại app, đổi bảng tổng, tắt/bật ô tích hai lần, sửa số lượt → tổng lượt trong ngày không tăng', () => {
    const cfg = dayCfg();
    const first = follows(getDayPlan(cfg, at(8))).map(e => e.at);
    assert.equal(first.length, 2);
    getDayPlan({dataDir: tmp(), dayHours: ''}, at(8)); // bộ nhớ chuyển sang lịch khác như vừa mở app
    assert.deepEqual(follows(getDayPlan(cfg, at(8, 1))).map(e => e.at), first);
    for (let i = 0; i < 2; i++) {
        assert.equal(follows(getDayPlan({...cfg, tiktokFollowEnabled: false}, at(8, 2))).length, 0);
        assert.equal(follows(getDayPlan(cfg, at(8, 3))).length, 2);
    }
    follows(getDayPlan(cfg, at(8, 4)))[0].status = 'done';
    saveDayPlan();
    getDayPlan({...cfg, tiktokFollowEnabled: false}, at(8, 5));
    getDayPlan({dataDir: tmp(), dayHours: ''}, at(8, 5)); // tắt app lúc đang bỏ tích
    const plan = follows(getDayPlan({...cfg, tiktokFollowTurns: '9'}, at(8, 6)));
    assert.deepEqual(plan.map(e => e.status).sort(), ['done', 'pending']);
});

test('FEAT-030 TC-19 đặt Đăng video vào giờ follow đã bốc → chuyển sang giờ Trống khác, tổng không tăng', () => {
    const cfg = dayCfg({tiktokFollowTurns: '1'});
    const [old] = follows(getDayPlan(cfg, at(8)));
    const plan = getDayPlan({...cfg, dayHours: `${hourOf(old)}=post`}, at(8, 1));
    assert.equal(follows(plan).length, 1);
    assert.notEqual(hourOf(follows(plan)[0]), hourOf(old));
    assert.equal(plan.find(e => hourOf(e) === hourOf(old)).kind, 'post');
});

test('FEAT-030 TC-21 qua 00:00 → bốc lại số lượt và giờ cho ngày mới', () => {
    const cfg = dayCfg({tiktokFollowTurns: '1-2'});
    const today = follows(getDayPlan(cfg, at(8), () => 0));
    today[0].status = 'done';
    const next = follows(getDayPlan(cfg, at(0, 1, 18), () => 0.99));
    assert.equal(today.length, 1);
    assert.equal(next.length, 2);
    assert.ok(next.every(e => new Date(e.at).getDate() === 18 && e.status === 'pending'));
});

test('FEAT-030 TC-24 ô tích tắt → lịch ngày và dayplan.json giống hệt khi không có khoá follow', () => {
    const plan = extra => {
        const cfg = {dataDir: tmp(), dayHours: '9=post', humanEnabled: true, humanFacebook: true, douyinHumanEnabled: true, ...extra};
        let n = 0;
        getDayPlan(cfg, at(7), () => (n++ % 10) / 10);
        return fs.readFileSync(path.join(cfg.dataDir, 'dayplan.json'), 'utf8');
    };
    assert.equal(plan({tiktokFollowEnabled: false, tiktokFollowTurns: '2', tiktokFollowHours: '08:00-23:00'}), plan({}));
});

// ---------- Bộ lịch Đăng TikTok ----------
function makeScheduler(clock, cfg = {}, follow = async () => ({count: 3, reason: null})) {
    const p = new TiktokScheduler(dayCfg({douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k1', tiktokFollowTurns: '1',
        tiktokFollowHours: '09:00-10:00', ...cfg}), {openCtx: async () => 'dctx', getEnv: async () => ({}), now: () => clock.t, rand: () => 0});
    p.calls = {follow: [], telegram: [], posts: 0};
    Object.assign(p.io, {
        fetchUserPosts: async () => [],
        sendTelegram: async (_, text) => { p.calls.telegram.push(text); },
        followUsers: async (ctx, c, o) => { p.calls.follow.push(ctx); return follow(ctx, c, o); },
    });
    p.runSlot = async () => { p.calls.posts++; return true; };
    return p;
}

// Chạy lịch với đồng hồ giả: mỗi lần phát lịch thì nhảy tới mục chờ kế tiếp, hết mục chờ thì Dừng
async function runDay(p, clock) {
    const emits = [];
    const on = list => {
        emits.push(list);
        if (!p.running) return;
        const next = list.find(e => e.status === 'pending');
        if (next) clock.t = Math.max(clock.t, next.at);
        else p.stop();
    };
    bus.on('douyinPlan', on);
    try {
        await p.start();
    } finally {
        bus.off('douyinPlan', on);
    }
    return emits;
}

test('FEAT-030 TC-13 tới giờ thì follow 1 lượt bằng Chrome tab Đăng TikTok; lịch gửi ra giao diện có mục "Follow TikTok"', async () => {
    const clock = {t: at(8)};
    const p = makeScheduler(clock);
    const emits = await runDay(p, clock);
    assert.deepEqual(p.calls.follow, ['dctx']);
    assert.deepEqual(emits[0].map(e => [e.text, e.status, new Date(e.at).getHours()]), [['Follow TikTok', 'pending', 9]]);
    assert.deepEqual(emits.at(-1).map(e => [e.text, e.status]), [['Follow TikTok', 'done']]);
});

test('FEAT-030 TC-23 captcha → đúng 1 Telegram, lượt bị bỏ, lượt đăng TikTok kế tiếp vẫn chạy; lỗi khác cũng vậy', async () => {
    const web = fakeTiktok(strangers(3), {captcha: true});
    const blocked = (_, cfg, o) => followUsers({newPage: async () => web.page}, cfg, {...o, stepMs: 0});
    for (const [follow, text] of [[blocked, /captcha/], [async () => { throw new Error('mất mạng'); }, /mất mạng/]]) {
        const clock = {t: at(8)};
        const p = makeScheduler(clock, {dayHours: '11=tiktok', jobTiktok: true}, follow);
        const emits = await runDay(p, clock);
        assert.deepEqual(emits.at(-1).map(e => e.status), ['skip', 'done']);
        assert.equal(p.calls.posts, 1);
        assert.equal(p.calls.telegram.length, 1);
        assert.match(p.calls.telegram[0], text);
    }
});

test('FEAT-030 TC-8 Chạy lịch sau giờ hẹn → bỏ lượt, không chạy bù, không bốc thêm', async () => {
    const clock = {t: at(8)};
    const p = makeScheduler(clock, {tiktokFollowHours: '09:00-23:00'});
    assert.deepEqual(follows(getDayPlan(p.cfg, at(8), () => 0)).map(hourOf), [9]);
    clock.t = at(12);
    await runDay(p, clock);
    assert.equal(p.calls.follow.length, 0);
    assert.deepEqual(follows(getDayPlan(p.cfg, at(12))).map(e => e.status), ['skip']);
    skipPast(p.cfg, ['follow'], at(13));
    assert.equal(follows(getDayPlan(p.cfg, at(13))).length, 1);
});

test('FEAT-030 TC-11 bỏ tích lúc đang ngủ chờ → tới giờ không chạy', async () => {
    const clock = {t: at(8)};
    const p = makeScheduler(clock);
    const run = p.start();
    await tick();
    assert.deepEqual(p.plan.map(e => [e.kind, e.status]), [['follow', 'pending']]);
    setDayConfig({...p.cfg, tiktokFollowEnabled: false});
    clock.t = at(9, 59);
    await tick();
    assert.deepEqual(p.plan, []);
    p.stop();
    await run;
    assert.equal(p.calls.follow.length, 0);
});

// Giữ hàng đợi bằng việc khác tới khi gọi release()
function holdQueue() {
    let release;
    const busy = runJob('Đăng video', () => new Promise(r => { release = r; }));
    return async () => { release(); await busy; await tick(); };
}

test('FEAT-030 TC-11 bỏ tích lúc đang xếp hàng → không chạy; TC-22 chỉ trễ vì việc khác, còn trong ngày → vẫn chạy', async () => {
    for (const untick of [true, false]) {
        setDayConfig(null);
        const clock = {t: at(9)};
        const p = makeScheduler(clock);
        const release = holdQueue();
        const run = p.start();
        await tick();
        assert.equal(p.calls.follow.length, 0);
        if (untick) setDayConfig({...p.cfg, tiktokFollowEnabled: false});
        clock.t = at(11);
        await release();
        p.stop();
        await run;
        assert.equal(p.calls.follow.length, untick ? 0 : 1);
    }
});

test('FEAT-030 BR-7 bị việc khác giữ tới qua 00:00 → bỏ lượt', async () => {
    const clock = {t: at(23)};
    const p = makeScheduler(clock, {tiktokFollowHours: '23:00-24:00'});
    const release = holdQueue();
    const run = p.start();
    await tick();
    const [slot] = p.plan;
    clock.t = at(0, 10, 18);
    await release();
    p.stop();
    await run;
    assert.equal(slot.status, 'skip');
    assert.equal(p.calls.follow.length, 0);
});

test('FEAT-030 TC-20 tắt rồi bật ô tích lúc lượt đang chạy → lượt đó vẫn tính là đã dùng, không bốc thêm', async () => {
    const clock = {t: at(8)};
    const p = makeScheduler(clock, {tiktokFollowHours: '09:00-23:00'}, async () => {
        setDayConfig({...p.cfg, tiktokFollowEnabled: false});
        getDayPlan(p.cfg, clock.t);
        setDayConfig(p.cfg);
        return {count: 3, reason: null};
    });
    const emits = await runDay(p, clock);
    assert.equal(p.calls.follow.length, 1);
    assert.deepEqual(emits.at(-1).map(e => e.status), ['done']);
});

test('BUG-007 TC-9, TC-11, AC-3 lịch TikTok: đang đăng dở mà đổi giờ sau → phát lịch mới ngay; đã Dừng → không phát nữa', async () => {
    setDayConfig(null);
    const p = makeScheduler({t: at(9)}, {dayHours: '9=tiktok,16=tiktok', tiktokFollowEnabled: false});
    let release;
    p.runSlot = () => new Promise(r => { release = r; });
    const emits = [];
    const on = list => emits.push(list.map(e => [new Date(e.at).getHours(), e.status]));
    bus.on('douyinPlan', on);
    const run = p.start();
    try {
        await tick();
        assert.ok(release, 'đang đăng dở');
        setDayConfig({...p.cfg, dayHours: '9=tiktok,16=group,18=tiktok'});
        assert.deepEqual(emits.at(-1), [[9, 'pending'], [18, 'pending']]);
        assert.equal(p.running, true);
        p.stop();
        release(false);
        await run;
        const count = emits.length;
        setDayConfig({...p.cfg, dayHours: '20=tiktok'});
        assert.equal(emits.length, count);
    } finally {
        p.stop();
        release?.(false);
        await run;
        bus.off('douyinPlan', on);
        setDayConfig(null);
    }
});

// ---------- Giao diện và nút chạy thử ----------
const between = (text, from, to) => {
    const start = text.indexOf(from), end = text.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `không thấy đoạn ${from} … ${to}`);
    return text.slice(start, end);
};

test('FEAT-030 TC-14 mọi khoá follow có trong defaults, FIELDS và có ô nhập đúng chỗ; nút chạy thử ở tab Đăng TikTok', () => {
    const html = src('index.html');
    const fields = between(src('renderer.js'), 'const FIELDS', '];');
    const common = between(html, 'id="dlgCommon"', '</dialog>');
    const dialog = between(html, 'id="dlgTiktok"', '</dialog>');
    for (const key of ['tiktokFollowEnabled', 'tiktokFollowKeyword', 'tiktokFollowCount', 'tiktokFollowTurns', 'tiktokFollowHours']) {
        assert.match(src('config.js'), new RegExp(`\\b${key}:`));
        assert.ok(fields.includes(`'${key}'`), key);
        assert.ok((key === 'tiktokFollowEnabled' ? common : dialog).includes(`id="${key}"`), key);
        assert.equal(html.split(`id="${key}"`).length, 2, key);
    }
    assert.ok(between(html, 'id="featTiktok"', 'id="dlgTiktok"').includes('data-test="tiktok-follow"'));
});

test('FEAT-030 TC-16 chạy thử: trả số người đã follow; đang có test khác → báo bận, không chạy chồng', async () => {
    const main = src('main.js');
    const code = between(main, 'async function runTest', '// Crawl tới video') + between(main, "ipcMain.handle('test-tiktok-follow'", '// FEAT-023 LOGIC-01');
    let handler, finish, runs = 0;
    new Function('ipcMain', 'log', 'logOk', 'toolChrome', 'douyinChrome', 'loadConfig', 'runJob', 'followUsers', 'sendTelegram',
        `let testRunning = false;\n${code}`)({handle: (_, fn) => { handler = fn; }}, () => {}, () => {}, null, async () => 'dctx', () => ({}), runJob,
        (ctx, cfg) => { runs++; return new Promise(r => { finish = () => r({count: 4, reason: null, ctx, keyword: cfg.tiktokFollowKeyword}); }); }, async () => {});
    const first = handler(null, {tiktokFollowKeyword: 'k'});
    await tick();
    await assert.rejects(handler(null, {}), /Đang chạy 1 test khác/);
    finish();
    assert.deepEqual(await first, {count: 4, reason: null, ctx: 'dctx', keyword: 'k'});
    assert.equal(runs, 1);
});
