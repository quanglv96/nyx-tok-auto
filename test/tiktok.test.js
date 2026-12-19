import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {scrollToBottom, ensurePostButtonInView} from '../src/tiktok.js';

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
