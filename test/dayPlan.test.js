// FEAT-029 BUG-01: bảng tổng (dayHours), lịch ngày chung (src/dayPlan.js), hàng đợi việc chung (src/jobQueue.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import dayOverview from '../src/dayOverview.cjs';
import {planToday, getDayPlan, saveDayPlan, skipPast} from '../src/dayPlan.js';
import {runJob, jobState} from '../src/jobQueue.js';

const {parseDayHours, formatDayHours} = dayOverview;
const at = (h, m = 0, d = 17) => new Date(2026, 11, d, h, m).getTime();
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
