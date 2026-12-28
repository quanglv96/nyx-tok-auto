// FEAT-029 BUG-01: bảng tổng (dayHours), lịch ngày chung (src/dayPlan.js), hàng đợi việc chung (src/jobQueue.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import dayOverview from '../src/dayOverview.cjs';
import {planToday, getDayPlan, saveDayPlan, setDayConfig, skipPast} from '../src/dayPlan.js';
import {runJob, jobState} from '../src/jobQueue.js';

const {parseDayHours, formatDayHours, dayCells, allowedHours, jobAllowed, idleHours, DAY_JOBS, JOB_KEYS} = dayOverview;
export const at = (h, m = 0, d = 17) => new Date(2026, 11, d, h, m).getTime();
const hoursOf = map => Object.assign(Array(24).fill(''), map);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-day-'));
const tick = () => new Promise(r => setImmediate(r));

// ---------- dayHours (T-19, T-20) ----------
test('TC-1, TC-3 bảng tổng: chọn 08 = Đăng video, 23 có việc → lưu đúng giờ, dòng 00 trống', () => {
    const hours = parseDayHours({dayHours: '8=post'});
    assert.equal(hours[8], 'post');
    hours[23] = 'tiktok';
    assert.equal(formatDayHours(hours), '8=post,23=tiktok');
    const back = parseDayHours({dayHours: formatDayHours(hours)});
    assert.equal(back[23], 'tiktok');
    assert.equal(back[0], '');
    assert.equal(back.length, 24);
});

test('TC-5 đổi 09 từ Đăng TikTok sang Đăng group → lịch TikTok không còn 09, group có 09', () => {
    const hours = parseDayHours({dayHours: '9=tiktok'});
    hours[9] = 'group';
    const saved = parseDayHours({dayHours: formatDayHours(hours)});
    assert.equal(saved[9], 'group');
    assert.ok(!saved.includes('tiktok'));
});

test('dayHours sai định dạng (giờ ≥ 24, việc lạ) bị bỏ qua', () => {
    const hours = parseDayHours({dayHours: '25=post, 3=foo, 7 = comment'});
    assert.deepEqual(hours.map((k, h) => k && h).filter(x => x !== ''), [7]);
    assert.equal(hours[7], 'comment');
});

test('TC-23 cấu hình cũ trùng giờ → giữ theo video > group > TikTok > comment', () => {
    const hours = parseDayHours({scheduleTimes: '08:00-09:00', douyinTimes: '08:00-09:00, 10:00-11:00',
        fbGroupTimes: '14:00-15:00', fbCommentTimes: '14:00-15:00, 07:30-09:00'});
    assert.equal(hours[8], 'post');
    assert.equal(hours[10], 'tiktok');
    assert.equal(hours[14], 'group');
    assert.equal(hours[7], ''); // 07:30-09:00 chỉ phủ trọn giờ 08
    assert.equal(formatDayHours(hours), '8=post,10=tiktok,14=group');
});

test('TC-24 đã có dayHours → bỏ qua khoá giờ cũ; khoá cũ rỗng → không giờ nào', () => {
    const hours = parseDayHours({dayHours: '9=comment', scheduleTimes: '08:00-09:00'});
    assert.equal(hours[8], '');
    assert.equal(hours[9], 'comment');
    assert.equal(formatDayHours(parseDayHours({dayHours: '', scheduleTimes: '', fbGroupTimes: ''})), '');
});

// ---------- planToday (T-24, T-25) ----------
test('TC-6 lúc 10:30 với 08, 12, 20 → đúng 2 mục hôm nay (12, 20)', () => {
    const plan = planToday(hoursOf({8: 'post', 12: 'post', 20: 'group'}), [], at(10, 30), () => 0.5);
    assert.deepEqual(plan.map(e => [e.kind, new Date(e.start).getHours()]), [['post', 12], ['group', 20]]);
    assert.ok(plan.every(e => new Date(e.at).getDate() === 17 && e.status === 'pending'));
});

test('TC-7 lúc 12:30, giờ 12 đã chọn → hẹn trong 12:30–12:59', () => {
    for (const r of [0, 0.5, 0.9999]) {
        const [e] = planToday(hoursOf({12: 'tiktok'}), [], at(12, 30), () => r);
        assert.ok(e.at >= at(12, 30) && e.at <= at(12, 59), String(r));
    }
});

test('TC-8 lúc 22:00, giờ cuối 21 → không có mục nào', () => {
    assert.deepEqual(planToday(hoursOf({21: 'post'}), [], at(22, 0)), []);
});

test('TC-16 việc trước 08:50 → việc giờ 09 trong 09:20–09:59', () => {
    const first = 3_000_000.5 / 3_540_000; // 08:00 + 50 phút
    for (const r of [0, 0.5, 0.9999]) {
        const rands = [first, r];
        const plan = planToday(hoursOf({8: 'post', 9: 'group'}), [], at(7, 0), () => rands.shift());
        assert.equal(plan[0].at, at(8, 50));
        assert.ok(plan[1].at >= at(9, 20) && plan[1].at <= at(9, 59), String(r));
    }
});

test('TC-17 việc trước 08:00 → việc giờ 09 được hẹn từ 09:00', () => {
    const plan = planToday(hoursOf({8: 'post', 9: 'comment'}), [], at(7, 0), () => 0);
    assert.deepEqual(plan.map(e => e.at), [at(8, 0), at(9, 0)]);
});

test('TC-18 việc trước 08:59, rand = 1 → việc giờ 09 không vượt 09:59', () => {
    const plan = planToday(hoursOf({8: 'post', 9: 'tiktok'}), [], at(7, 0), () => 1);
    assert.equal(plan[0].at, at(8, 59));
    assert.equal(plan[1].at, at(9, 59));
});

test('TC-19, AC-10 giờ Trống có đúng 1 phiên lướt, loại theo rand; giờ có việc ưu tiên không có lướt', () => {
    const kinds = ['human-fb', 'human-tiktok'];
    const a = planToday(hoursOf({12: 'post'}), kinds, at(10, 0), () => 0);
    const b = planToday(hoursOf({12: 'post'}), kinds, at(10, 0), () => 0.9);
    for (const plan of [a, b]) {
        for (const h of [10, 11]) assert.equal(plan.filter(e => new Date(e.start).getHours() === h).length, 1);
        assert.deepEqual(plan.filter(e => new Date(e.start).getHours() === 12).map(e => e.kind), ['post']);
    }
    assert.equal(a[0].kind, 'human-fb');
    assert.equal(b[0].kind, 'human-tiktok');
});

test('TC-20 tắt hết lướt → giờ Trống không có mục', () => {
    assert.deepEqual(planToday(hoursOf({15: 'post'}), [], at(10, 0)).map(e => e.kind), ['post']);
});

test('TC-21 lúc 10:40, giờ 10 Trống → phiên lướt trong 10:40–10:59', () => {
    for (const r of [0, 0.9999]) {
        const [e] = planToday(hoursOf({}), ['human-fb'], at(10, 40), () => r);
        assert.ok(e.at >= at(10, 40) && e.at <= at(10, 59));
    }
});

// ---------- getDayPlan (T-26) ----------
test('mở lại app trong ngày → giữ nguyên giờ đã hẹn và trạng thái (đọc dayplan.json)', () => {
    const cfg = {dataDir: tmp(), dayHours: '12=post,15=group'};
    const first = getDayPlan(cfg, at(9, 0));
    first[0].status = 'done';
    saveDayPlan();
    getDayPlan({dataDir: tmp(), dayHours: ''}, at(9, 0)); // bộ nhớ chuyển sang lịch khác như vừa mở app
    const again = getDayPlan(cfg, at(10, 0));
    assert.deepEqual(again.map(e => [e.kind, e.at, e.status]), first.map(e => [e.kind, e.at, e.status]));
    assert.equal(again[0].status, 'done');
});

test('TC-9, AC-5 qua 00:00 → lịch ngày mới có cả việc ưu tiên và lướt', () => {
    const cfg = {dataDir: tmp(), dayHours: '8=post,9=group', humanEnabled: true, humanFacebook: true};
    const late = getDayPlan(cfg, at(22, 0));
    assert.deepEqual(late.map(e => e.kind), ['human-fb', 'human-fb']);
    const next = getDayPlan(cfg, at(0, 1, 18));
    assert.ok(next.every(e => new Date(e.at).getDate() === 18));
    assert.ok(next.some(e => e.kind === 'post') && next.some(e => e.kind === 'group') && next.some(e => e.kind === 'human-fb'));
    assert.equal(next.length, 24);
});

test('TC-10, AC-6 dayplan.json còn mục hôm qua → bỏ; mục 00:00 hôm nay đã chạy thì giữ', () => {
    const dataDir = tmp();
    fs.writeFileSync(path.join(dataDir, 'dayplan.json'), JSON.stringify({key: 'hôm qua', entries: [
        {kind: 'post', start: at(23, 0, 16), end: at(0, 0, 17), at: at(23, 30, 16), status: 'pending'},
        {kind: 'comment', start: at(0, 0), end: at(1, 0), at: at(0, 0), status: 'done'},
    ]}));
    const plan = getDayPlan({dataDir, dayHours: '0=comment,12=post'}, at(10, 0));
    assert.deepEqual(plan.map(e => [e.kind, e.at, e.status]), [['comment', at(0, 0), 'done'], ['post', plan[1].at, 'pending']]);
    assert.ok(plan.every(e => e.at >= at(0, 0)));
});

test('đổi bảng tổng trong ngày → giữ mục đã chạy và mục còn đúng, chỉ lên lại giờ vừa đổi', () => {
    const dataDir = tmp();
    const before = getDayPlan({dataDir, dayHours: '9=post,12=post,15=tiktok'}, at(8, 0));
    before[0].status = 'done';
    const kept12 = before[1];
    const after = getDayPlan({dataDir, dayHours: '9=post,12=post,15=group'}, at(10, 0));
    assert.equal(after[0], before[0]);
    assert.equal(after[1], kept12); // cùng object → bộ lịch đang chờ mục này vẫn đúng
    assert.deepEqual(after.map(e => e.kind), ['post', 'post', 'group']);
});

test('TC-36 skipPast: chỉ bỏ lượt chưa chạy của giờ đã hết, đúng loại việc; giữ giờ hiện tại và việc của bộ lịch khác', () => {
    const cfg = {dataDir: tmp(), dayHours: '7=post,8=post,9=group,10=post,12=post'};
    getDayPlan(cfg, at(7, 0), () => 0)[0].status = 'done';
    skipPast(cfg, ['post'], at(10, 30));
    assert.deepEqual(getDayPlan(cfg, at(10, 30)).map(e => e.status), ['done', 'skip', 'pending', 'pending', 'pending']);
    const saved = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'dayplan.json'), 'utf8'));
    assert.equal(saved.entries[1].status, 'skip');
});

// ---------- BUG-007: đổi việc của giờ hiện tại sau khi giờ đó đã chạy một việc ----------
const inHour = (plan, h) => plan.filter(e => new Date(e.start).getHours() === h);
const states = (plan, h) => inHour(plan, h).map(e => [e.kind, e.status]);
// Lịch dựng lúc 14:00 với giờ 14 = kind (trống = lướt), mục giờ 14 đã chạy xong với trạng thái status
function ranAt14(kind, status, extra = {}) {
    const cfg = {dataDir: tmp(), dayHours: kind && `14=${kind}`, humanEnabled: true, humanFacebook: true, ...extra};
    inHour(getDayPlan(cfg, at(14), () => 0), 14)[0].status = status;
    saveDayPlan();
    return cfg;
}

test('BUG-007 TC-1, TC-2, AC-1 14:10 đổi giờ 14 sang việc khác → việc mới được hẹn trong 14:10–14:59, việc đã chạy giữ nguyên', () => {
    for (const [ran, status, next] of [['', 'done', 'group'], ['post', 'skip', 'tiktok']]) {
        const plan = getDayPlan({...ranAt14(ran, status), dayHours: `14=${next}`}, at(14, 10));
        assert.deepEqual(states(plan, 14), [[ran || 'human-fb', status], [next, 'pending']]);
        const added = inHour(plan, 14)[1];
        assert.ok(added.at >= at(14, 10) && added.at <= at(14, 59));
    }
});

test('BUG-007 TC-3, TC-4 việc vừa đổi cách việc trước 30 phút nếu còn chỗ, không thì muộn nhất 14:59', () => {
    const done = m => [{kind: 'post', start: at(14), end: at(15), at: at(14, m), status: 'done'}];
    for (const r of [0, 0.5, 0.9999]) {
        const late = planToday(hoursOf({14: 'group'}), [], at(14, 50), () => r, done(45))[1];
        assert.ok(late.at >= at(14, 50) && late.at <= at(14, 59), String(r));
        const spaced = planToday(hoursOf({14: 'group'}), [], at(14, 10), () => r, done(5))[1];
        assert.ok(spaced.at >= at(14, 35) && spaced.at <= at(14, 59), String(r));
    }
});

test('BUG-007 TC-5, AC-2 video đã đăng → TikTok → Đăng video: không hẹn đăng video lần hai', () => {
    const cfg = ranAt14('post', 'done');
    assert.deepEqual(states(getDayPlan({...cfg, dayHours: '14=tiktok'}, at(14, 10)), 14), [['post', 'done'], ['tiktok', 'pending']]);
    assert.deepEqual(states(getDayPlan(cfg, at(14, 11)), 14), [['post', 'done']]);
});

test('BUG-007 TC-6 video đã đăng → Trống khi đang bật lướt: không thêm phiên lướt trong giờ', () => {
    assert.deepEqual(states(getDayPlan({...ranAt14('post', 'done'), dayHours: ''}, at(14, 10)), 14), [['post', 'done']]);
});

test('BUG-007 TC-7 lưu lại không đổi lịch, hoặc đổi giờ khác → mục giờ 14 giữ nguyên, không trùng', () => {
    const cfg = {...ranAt14('post', 'done'), dayHours: '14=group'};
    const before = [...getDayPlan(cfg, at(14, 10))];
    assert.deepEqual(getDayPlan({...cfg}, at(14, 11)), before);
    const after = getDayPlan({...cfg, dayHours: '14=group,20=tiktok'}, at(14, 12));
    assert.deepEqual(inHour(after, 14), inHour(before, 14));
    assert.deepEqual(states(after, 20), [['tiktok', 'pending']]);
});

test('BUG-007 TC-16, AC-6 14:10 đổi việc của giờ 9 → không hẹn chạy bù', () => {
    const cfg = {dataDir: tmp(), dayHours: '9=post,16=post'};
    getDayPlan(cfg, at(8), () => 0)[0].status = 'done';
    const plan = getDayPlan({...cfg, dayHours: '9=group,16=post'}, at(14, 10));
    assert.deepEqual(plan.map(e => [e.kind, e.status]), [['post', 'done'], ['post', 'pending']]);
});

test('BUG-007 AC-2 việc đang chạy dở bị đổi đi rồi đổi lại → vẫn là mục cũ, chạy xong thì không đăng lần hai', () => {
    const cfg = {dataDir: tmp(), dayHours: '14=post'};
    const [running] = getDayPlan(cfg, at(14), () => 0);
    getDayPlan({...cfg, dayHours: '14=group'}, at(14, 5));
    assert.deepEqual(getDayPlan(cfg, at(14, 6)), [running]);
    getDayPlan({...cfg, dayHours: '14=group'}, at(14, 7));
    running.status = 'done'; // chạy xong lúc giờ 14 đang là việc khác
    assert.deepEqual(states(getDayPlan(cfg, at(14, 8)), 14), [['post', 'done']]);
});

// ---------- Tab "Lịch tổng trong ngày" (BUG-02, T-40…T-47) ----------
const readSrc = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const between = (text, from, to) => {
    const start = text.indexOf(from);
    const end = text.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `không thấy đoạn ${from} … ${to}`);
    return text.slice(start, end);
};

// Chạy đúng đoạn code lịch của renderer.js trên DOM giả tối thiểu (repo không có jsdom)
export function calendar({hours = {}, plans = {plan: [], groupPlan: [], douyinPlan: []}, now}) {
    const element = tag => ({
        tag, children: [], className: '', textContent: '', checked: false,
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
        addEventListener(type, fn) { this[`on${type}`] = fn; },
    });
    const byId = {};
    const $ = id => (byId[id] ??= element('div'));
    const clock = {now};
    const saved = [];
    const dayHours = hoursOf(hours);
    const forms = []; // cả cấu hình mỗi lần lưu
    const toggles = [...Object.values(JOB_KEYS), 'autoRun', 'fbGroupAutoRun', 'douyinAutoRun'];
    Object.values(JOB_KEYS).forEach(id => { $(id).checked = true; });
    const readForm = () => ({dayHours: formatDayHours(dayHours), ...Object.fromEntries(toggles.map(id => [id, $(id).checked]))});
    const code = between(readSrc('renderer.js'), 'const pad = h =>', "$('btnSave').onclick");
    const quick = ['6-10', '11-13', '18-22', '0-23'].map(range => ({dataset: {hours: range}})); // nút chọn nhanh (FEAT-042)
    const release = []; // nhả chuột
    const document = {createElement: element, addEventListener: (_, fn) => release.push(fn), querySelectorAll: () => quick};
    const api = new Function('$', 'document', 'dayHours', 'plans', 'dayCells', 'idleHours', 'DAY_JOBS', 'JOB_KEYS', 'jobAllowed', 'allowedHours',
        'fmtHour', 'autoSave', 'readForm', 'Date', 'setInterval',
        `${code}\nreturn {renderDayOverview, paintCalendar, setLanes: v => { lanes = v; paintCalendar(); }};`)(
        $, document, dayHours, plans, dayCells, idleHours, DAY_JOBS, JOB_KEYS, jobAllowed, allowedHours,
        ts => new Date(ts).toTimeString().slice(0, 5),
        () => { saved.push(['save-config', readForm().dayHours]); forms.push(readForm()); }, readForm,
        {now: () => clock.now}, () => {});
    api.renderDayOverview();
    const drag = (from, to) => { // kéo trên nhãn giờ, lướt qua từng ô
        boxes()[from].children[0].onmousedown({preventDefault() {}});
        for (let h = from; h !== to; h += Math.sign(to - from)) boxes()[h + Math.sign(to - from)].onmouseenter();
        release.forEach(fn => fn());
    };
    const assign = kind => {
        $('calBulkJob').value = kind;
        $('calBulkJob').onchange();
    };
    const boxes = () => $('dayOverview').children;
    const cell = h => {
        const box = boxes()[h];
        const [hour, select, status] = box.children;
        return {box, hour: hour.textContent, select, status: status.textContent, options: select.children.map(o => o.textContent)};
    };
    const toggle = (id, checked) => {
        $(id).checked = checked;
        $(id).onchange();
    };
    const choose = (h, kind) => {
        const {select} = cell(h);
        select.value = kind;
        select.onchange();
    };
    return {...api, $, clock, plans, saved, forms, boxes, cell, toggle, choose, drag, assign, quick, legend: () => $('calLegend').children.map(s => s.textContent)};
}

test('TC-1…TC-5 24 ô chọn việc, đổi là lưu ngay; giờ Trống ghi lướt ngẫu nhiên khi bật lướt', () => {
    const cal = calendar({hours: {8: 'post'}, now: at(7)});
    const labels = h => cal.cell(h).select.children.map(o => o.textContent);
    const choose = (h, kind) => {
        const {select} = cal.cell(h);
        select.value = kind;
        select.onchange();
    };
    assert.equal(cal.boxes().length, 24);
    assert.equal(cal.cell(8).select.value, 'post'); // TC-1
    assert.match(cal.cell(0).box.className, /job-free/); // TC-3
    assert.deepEqual(labels(0), ['Trống', 'Đăng video', 'Đăng group', 'Đăng TikTok', 'Gắn link aff']);
    choose(9, 'tiktok'); // TC-4: không cần nút Lưu
    choose(9, 'group'); // TC-5
    assert.deepEqual(cal.saved, [['save-config', '8=post,9=tiktok'], ['save-config', '8=post,9=group']]);
    cal.$('humanFacebook').checked = true; // chọn trang nhưng chưa bật lướt
    cal.renderDayOverview();
    assert.equal(labels(10)[0], 'Trống');
    cal.$('douyinHumanEnabled').checked = true;
    cal.renderDayOverview();
    assert.equal(labels(10)[0], 'Trống · Lướt');
});

test('TC-41, TC-42 lịch tổng nằm ở tab riêng, mặc định ẩn; cột trái chỉ còn "Lịch đã lên"', () => {
    const html = readSrc('index.html');
    const nav = between(html, 'id="featNav"', '</nav>');
    assert.match(nav, /data-view="featCalendar"/);
    assert.match(nav, /data-view="featVideo" class="active"/);
    assert.equal(html.match(/id="dayOverview"/g).length, 1);
    const view = between(html, '<div class="view feat" id="featCalendar" hidden>', '<div class="logbar">');
    assert.match(view, /id="dayOverview"/);
    const aside = between(html, '<aside>', '</aside>');
    assert.match(aside, /id="plan"/);
    assert.doesNotMatch(aside, /dayOverview|Lịch tổng/);
    assert.doesNotMatch(html, /màn hình chính|hour-grid/); // T-47, T-42
});

test('TC-43 24 ô giờ liền nhau 00→23, không tiêu đề buổi', () => {
    const boxes = calendar({now: at(10)}).boxes();
    assert.deepEqual(boxes.map(b => b.children[0].textContent), Array.from({length: 24}, (_, h) => `${String(h).padStart(2, '0')}:00`));
    assert.ok(boxes.every(b => b.tag === 'div'));
    assert.doesNotMatch(between(readSrc('renderer.js'), 'const pad = h =>', "$('btnSave').onclick"), /Đêm|Sáng|Chiều|Tối|'h3'/);
});

// ---------- BUG-03 (T-48…T-63): điều khiển lịch ở tab lịch, ô tích việc được phép chạy ----------
test('TC-51, TC-53, TC-55, TC-66 vị trí nút "Cập nhật lịch", 3 ô tự chạy và 4 ô việc được phép chạy', () => {
    const html = readSrc('index.html');
    const blocks = {
        calendar: between(html, 'id="featCalendar"', '<div class="logbar">'),
        common: between(html, 'id="dlgCommon"', '</dialog>'),
        comment: between(html, 'id="cfgComment"', 'id="btnSave"'),
    };
    const isOnlyIn = (id, name) => {
        assert.equal(html.split(`id="${id}"`).length, 2, `${id} chỉ có 1`);
        assert.ok(blocks[name].includes(`id="${id}"`), `${id} nằm trong ${name}`);
    };
    for (const id of ['btnReplan', 'autoRun', 'fbGroupAutoRun', 'douyinAutoRun']) isOnlyIn(id, 'calendar');
    for (const id of ['autoStart', ...Object.values(JOB_KEYS)]) isOnlyIn(id, 'common');
    for (const id of ['fbProfileUrl', 'fbCommentCount']) isOnlyIn(id, 'comment');
    assert.match(blocks.comment, /Cấu hình chung/); // AC-25
    for (const key of ['jobPost', 'jobGroup', 'jobTiktok']) {
        assert.match(between(readSrc('renderer.js'), 'const FIELDS', '];'), new RegExp(`'${key}'`));
    }
});

// Bấm "Cập nhật lịch" lúc hour giờ, chạy đúng handler của main.js
function pressReplan(pipeline, groupScheduler, tiktokScheduler, cfg = {}, hour = 0) {
    const code = between(readSrc('main.js'), "ipcMain.handle('replan'", '// Chrome dùng cho');
    const logs = [], warns = [];
    let handler;
    new Function('ipcMain', 'pipeline', 'groupScheduler', 'tiktokScheduler', 'loadConfig', 'log', 'logWarn', 'dayOverview', 'Date', code)(
        {handle: (_, fn) => { handler = fn; }}, pipeline, groupScheduler, tiktokScheduler, () => cfg, (_, msg) => logs.push(msg),
        (_, msg) => warns.push(msg), dayOverview, class { getHours() { return hour; } });
    handler();
    return {logs, warns};
}

test('BUG-007 TC-14, AC-5 "Cập nhật lịch": việc thuộc tab chưa chạy → cảnh báo tên việc, giờ và tab; cả 3 tab chạy → không', () => {
    const video = {running: true, replan: () => {}}, on = {running: true};
    const cfg = {dayHours: '15=post,16=tiktok,17=comment,18=tiktok,20=group'};
    assert.deepEqual(pressReplan(video, null, null, cfg, 14).warns, [
        '⚠️ Đăng group (20h) sẽ không chạy: tab Đăng group Facebook chưa chạy',
        '⚠️ Đăng TikTok (16h, 18h) sẽ không chạy: tab Đăng TikTok chưa chạy',
    ]);
    assert.deepEqual(pressReplan(null, on, on, cfg, 14).warns, [
        '⚠️ Đăng video (15h) sẽ không chạy: tab Video FB & TikTok chưa chạy',
        '⚠️ Gắn link aff (17h) sẽ không chạy: tab Video FB & TikTok chưa chạy',
    ]);
    assert.deepEqual(pressReplan(video, on, on, cfg, 14).warns, []);
});

test('BUG-007 TC-15 việc ở giờ đã qua hoặc đã bỏ tích → không cảnh báo; giờ hiện tại thì có', () => {
    const video = {running: true, replan: () => {}};
    assert.deepEqual(pressReplan(video, null, null, {dayHours: '9=tiktok'}, 14).warns, []);
    assert.deepEqual(pressReplan(video, null, null, {dayHours: '16=tiktok', jobTiktok: false}, 14).warns, []);
    assert.equal(pressReplan(video, null, null, {dayHours: '14=tiktok'}, 14).warns.length, 1);
});

test('TC-52 "Cập nhật lịch": chỉ lịch group / TikTok chạy → không báo "Chưa chạy"; không gì chạy → báo', () => {
    const press = (...tabs) => pressReplan(...tabs).logs.join('\n');
    assert.match(press(null, {running: true}, null), /Đã cập nhật lịch/);
    assert.match(press(null, null, {}), /Đã cập nhật lịch/);
    assert.match(press(null, {running: false}, null), /Chưa chạy/);
    let replanned = 0;
    assert.equal(press({running: true, replan: () => { replanned++; }}, {running: true}, null), '');
    assert.equal(replanned, 1);
});

test('TC-54 đổi từng ô tự chạy → lưu cấu hình ngay với giá trị mới', () => {
    const cal = calendar({now: at(7)});
    for (const id of ['autoRun', 'fbGroupAutoRun', 'douyinAutoRun']) {
        cal.toggle(id, true);
        assert.equal(cal.saved.at(-1)[0], 'save-config');
        assert.equal(cal.forms.at(-1)[id], true);
    }
    assert.equal(cal.forms.length, 3);
});

test('TC-55, TC-56 bỏ tích group → lưu ngay, ô chọn và chú thích không còn "Đăng group"; bỏ cả 4 → chỉ còn Trống', () => {
    const cal = calendar({hours: {8: 'post', 9: 'group'}, now: at(7)});
    cal.toggle('jobGroup', false);
    assert.equal(cal.forms.at(-1).jobGroup, false);
    for (let h = 0; h < 24; h++) assert.deepEqual(cal.cell(h).options, ['Trống', 'Đăng video', 'Đăng TikTok', 'Gắn link aff']);
    assert.deepEqual(cal.legend(), ['Đăng video 1 giờ', 'Đăng TikTok 0 giờ', 'Gắn link aff 0 giờ', 'Trống 23 giờ']);
    Object.values(JOB_KEYS).forEach(id => cal.toggle(id, false));
    for (let h = 0; h < 24; h++) assert.deepEqual(cal.cell(h).options, ['Trống']);
    assert.deepEqual(cal.legend(), ['Trống 24 giờ']);

    const off = {dataDir: tmp(), dayHours: '12=post,13=group,14=tiktok,15=comment', jobPost: false, jobGroup: false, jobTiktok: false, fbCommentEnabled: false};
    assert.deepEqual(getDayPlan(off, at(12)), []);
    const browsing = getDayPlan({...off, dataDir: tmp(), humanEnabled: true, humanFacebook: true}, at(12));
    assert.deepEqual([...new Set(browsing.map(e => e.kind))], ['human-fb']);
    assert.equal(browsing.length, 12);
});

test('AC-20 (PMO #77) comment không tích: mọi tổ hợp 3 việc đăng → mỗi giờ chỉ có Trống và đúng các việc đang tích', () => {
    const jobs = [['jobPost', 'Đăng video'], ['jobGroup', 'Đăng group'], ['jobTiktok', 'Đăng TikTok']];
    const cal = calendar({now: at(7)});
    cal.toggle('fbCommentEnabled', false);
    for (let mask = 0; mask < 8; mask++) {
        jobs.forEach(([id], i) => cal.toggle(id, !!(mask & (1 << i))));
        const expected = ['Trống', ...jobs.filter((_, i) => mask & (1 << i)).map(([, name]) => name)];
        for (let h = 0; h < 24; h++) assert.deepEqual(cal.cell(h).options, expected);
    }
});

test('TC-57, TC-58 bỏ tích TikTok: ô 09 hiện Trống nhưng vẫn nhớ; tích lại thì trở về, trừ giờ đã chọn việc khác', () => {
    const cal = calendar({hours: {9: 'tiktok', 11: 'tiktok'}, now: at(7)});
    cal.toggle('jobTiktok', false);
    assert.equal(cal.cell(9).select.value, '');
    assert.match(cal.cell(9).box.className, /job-free/);
    cal.choose(10, 'group');
    cal.choose(11, 'post');
    assert.equal(cal.saved.at(-1)[1], '9=tiktok,10=group,11=post');
    cal.toggle('jobTiktok', true);
    assert.deepEqual([9, 10, 11].map(h => cal.cell(h).select.value), ['tiktok', 'group', 'post']);
    assert.match(cal.cell(9).box.className, /job-tiktok/);
});

test('TC-59, TC-65 bỏ tích việc đang chờ 15:xx → mục biến mất, giờ 15 có phiên lướt; tích lại → hẹn lại giờ 15', () => {
    for (const [kind, key] of Object.entries(JOB_KEYS)) {
        const cfg = {dataDir: tmp(), dayHours: `15=${kind}`, humanEnabled: true, humanFacebook: true};
        const at15 = (c, now) => getDayPlan(c, now).filter(e => new Date(e.start).getHours() === 15).map(e => e.kind);
        assert.deepEqual(at15(cfg, at(9)), [kind]);
        assert.deepEqual(at15({...cfg, [key]: false}, at(10)), ['human-fb'], key);
        assert.deepEqual(at15({...cfg, [key]: true}, at(11)), [kind]);
    }
});

test('TC-59, TC-65 setDayConfig: bỏ tích / tích lại một việc có giờ → đánh thức bộ lịch', () => {
    const cfg = {dayHours: '15=tiktok'};
    try {
        setDayConfig(cfg);
        assert.equal(setDayConfig({...cfg, jobTiktok: false}), true);
        assert.equal(setDayConfig({...cfg, jobTiktok: false, jobGroup: false}), false); // group không có giờ nào
        assert.equal(setDayConfig({...cfg, jobTiktok: true}), true);
    } finally {
        setDayConfig(null);
    }
});

test('TC-60 bỏ tích 07:00, tích lại 10:30, việc ở 08 và 12 → chỉ hẹn 12, không chạy bù 08', () => {
    const cfg = {dataDir: tmp(), dayHours: '8=tiktok,12=tiktok'};
    assert.equal(getDayPlan(cfg, at(6)).length, 2);
    assert.deepEqual(getDayPlan({...cfg, jobTiktok: false}, at(7)), []);
    assert.deepEqual(getDayPlan(cfg, at(10, 30)).map(e => new Date(e.at).getHours()), [12]);
});

test('TC-63, AC-23 (PMO #86) chưa có khoá mới → chỉ Đăng video được tích, giờ việc khác vẫn nhớ; đã lưu thì theo file cấu hình', () => {
    const dir = tmp();
    const code = between(readSrc('config.js'), 'const envFile', 'export function loadConfig');
    const load = new Function('app', 'fs', 'path', `${code}\nreturn dir => ({...defaults(), ...readEnv(dir, Object.keys(defaults()))});`)(
        {getPath: () => dir}, fs, path);
    const env = lines => fs.writeFileSync(path.join(dir, '.env'), ['DAY_HOURS="8=post,9=group,11=tiktok"', ...lines].join('\n'));
    env([]);
    assert.equal(formatDayHours(allowedHours(load(dir))), '8=post');
    assert.equal(formatDayHours(parseDayHours(load(dir))), '8=post,9=group,11=tiktok');
    env(['JOB_POST=false', 'JOB_GROUP=true', 'JOB_TIKTOK=true']);
    assert.equal(formatDayHours(allowedHours(load(dir))), '9=group,11=tiktok');
});

test('TC-64 comment đang tắt → giờ comment là Trống, dayHours không đổi', () => {
    const old = {dayHours: '8=post,9=group,10=comment,11=tiktok', fbCommentEnabled: true};
    assert.deepEqual(allowedHours(old), parseDayHours(old));
    const off = {...old, fbCommentEnabled: false};
    assert.equal(formatDayHours(allowedHours(off)), '8=post,9=group,11=tiktok');
    assert.equal(formatDayHours(parseDayHours(off)), old.dayHours);
});

test('TC-44 5 loại ô có 5 màu khác nhau; đổi 09 từ TikTok sang group → ô và chú thích đổi ngay', () => {
    const colors = [...readSrc('index.html').matchAll(/\.job-(\w+) \{ --job: (#\w+); \}/g)];
    assert.deepEqual(colors.map(m => m[1]).sort(), [...Object.keys(DAY_JOBS), 'free'].sort());
    assert.equal(new Set(colors.map(m => m[2])).size, 5);

    const cal = calendar({hours: {8: 'post', 9: 'tiktok'}, now: at(7)});
    assert.match(cal.cell(9).box.className, /job-tiktok/);
    assert.match(cal.cell(10).box.className, /job-free/);
    assert.deepEqual(cal.legend(), ['Đăng video 1 giờ', 'Đăng group 0 giờ', 'Đăng TikTok 1 giờ', 'Gắn link aff 0 giờ', 'Trống 22 giờ']);
    const {select} = cal.cell(9);
    select.value = 'group';
    select.onchange();
    assert.match(cal.cell(9).box.className, /job-group/);
    assert.deepEqual(cal.legend().slice(1, 3), ['Đăng group 1 giờ', 'Đăng TikTok 0 giờ']);
    assert.deepEqual(cal.saved, [['save-config', '8=post,9=group']]);
});

test('TC-45, TC-46 mục vào đúng ô theo giờ hẹn với ✅ ⬜ ⏭️; mục hôm qua không hiện', () => {
    const cal = calendar({hours: {8: 'post', 12: 'group'}, now: at(12, 30), plans: {
        plan: [{at: at(8, 12), status: 'done', text: 'Đăng Facebook'}, {at: at(9, 5, 16), status: 'done', text: 'Hôm qua'}],
        groupPlan: [{at: at(12, 40), status: 'pending', text: 'Đăng group'}],
        douyinPlan: [{at: at(13, 5), status: 'skip', text: 'Đăng TikTok'}],
    }});
    assert.equal(cal.cell(8).status, '✅ 08:12 Đăng Facebook');
    assert.equal(cal.cell(12).status, '⬜ 12:40 Đăng group');
    assert.equal(cal.cell(13).status, '⏭️ 13:05 Đăng TikTok');
    assert.equal(cal.cell(9).status, '');
});

test('TC-47 lịch chưa chạy → ô chỉ hiện việc đã chọn, không có giờ hẹn', () => {
    const cal = calendar({hours: {8: 'post'}, now: at(7)});
    assert.equal(cal.cell(8).select.value, 'post');
    for (let h = 0; h < 24; h++) assert.equal(cal.cell(h).status, '');
});

test('TC-48 09:59 → 10:00 đổi ô hiện tại; 00:00 không ô nào đã qua', () => {
    const flags = now => {
        const cells = dayCells(hoursOf({}), [], now);
        return [cells.findIndex(c => c.current), cells.filter(c => c.past).length, cells.filter(c => c.current).length];
    };
    assert.deepEqual(flags(at(9, 59)), [9, 9, 1]);
    assert.deepEqual(flags(at(10, 0)), [10, 10, 1]);
    assert.deepEqual(flags(at(0, 0)), [0, 0, 1]);
});

test('TC-49 sự kiện lịch hoặc sang giờ mới → select vẫn là phần tử cũ, giữ giá trị; ô đổi trạng thái', () => {
    const cal = calendar({hours: {9: 'post', 10: 'group'}, now: at(9, 59)});
    const before = Array.from({length: 24}, (_, h) => cal.cell(h).select);
    cal.plans.plan = [{at: at(9, 20), status: 'done', text: 'Đăng Facebook'}];
    cal.clock.now = at(10, 0);
    cal.paintCalendar();
    before.forEach((select, h) => assert.equal(cal.cell(h).select, select));
    assert.equal(cal.cell(10).select.value, 'group');
    assert.match(cal.cell(9).box.className, / past$/);
    assert.match(cal.cell(10).box.className, / now$/);
    assert.equal(cal.cell(9).status, '✅ 09:20 Đăng Facebook');
    // T-45: nối đúng sự kiện lịch và hẹn giờ mỗi phút
    const renderer = readSrc('renderer.js');
    assert.match(renderer, /plans\[ch\] = list;\s+renderPlan\(\);\s+paintCalendar\(\);/);
    assert.match(renderer, /setInterval\(paintCalendar, 60_000\)/);
});

test('TC-50 đổi ô ở giờ đã qua → vẫn lưu cấu hình', () => {
    const cal = calendar({now: at(15)});
    const {box, select} = cal.cell(8);
    assert.match(box.className, /past/);
    select.value = 'comment';
    select.onchange();
    assert.deepEqual(cal.saved, [['save-config', '8=comment']]);
});

// ---------- runJob (T-27, T-28) ----------
test('TC-11, TC-14 việc B tới giờ khi A đang chạy → chờ A xong mới chạy, không chạy song song', async () => {
    const events = [];
    let release;
    const a = runJob('Đăng TikTok', () => new Promise(r => {
        events.push('A');
        release = r;
    }));
    const b = runJob('Đăng video', async () => events.push(`B busy=${jobState.label}`));
    await tick();
    assert.deepEqual(events, ['A']);
    assert.equal(jobState.busy, true);
    release();
    await a;
    await b;
    assert.deepEqual(events, ['A', 'B busy=Đăng video']);
    assert.equal(jobState.busy, false);
});

test('TC-12 việc A lỗi giữa chừng → nhả lượt, B vẫn chạy', async () => {
    const a = runJob('A', async () => { throw new Error('hỏng'); });
    const b = runJob('B', async () => 'ok');
    await assert.rejects(a, /hỏng/);
    assert.equal(await b, 'ok');
});

test('TC-13 ba việc xin lượt khi đang bận → chạy đúng thứ tự xin lượt (giờ hẹn)', async () => {
    const order = [];
    let release;
    const busy = runJob('busy', () => new Promise(r => { release = r; }));
    const jobs = ['09:10', '09:20', '09:30'].map(t => runJob(t, async () => order.push(t)));
    await tick();
    assert.deepEqual(order, []);
    release();
    await Promise.all([busy, ...jobs]);
    assert.deepEqual(order, ['09:10', '09:20', '09:30']);
});

test('TC-15 tới lượt đã qua 00:00 của ngày hẹn → {expired}, không chạy việc', async () => {
    let ran = false;
    const deadline = at(0, 0, 18);
    assert.deepEqual(await runJob('Đăng group', async () => { ran = true; }, {deadline, now: () => at(0, 10, 18)}), {expired: true});
    assert.equal(ran, false);
    assert.equal(await runJob('Đăng group', async () => 'chạy', {deadline, now: () => at(23, 59)}), 'chạy');
});
