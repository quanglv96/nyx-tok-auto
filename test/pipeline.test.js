import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {IdStore, Pipeline, parseSchedule, pickSlot, planDay, shuffle} from '../src/pipeline.js';
import {parseBeacons, needRefresh, refreshLinks, loadLinks} from '../src/affLinks.js';
import {parseCount, collectReels, pickReels, pickProduct, buildComment, loadHistory, saveHistory, commentReels} from '../src/fbComment.js';
import {extractVideos} from '../src/crawlers/pinterest.js';
import {crawlerFor} from '../src/crawlers/index.js';
import {extractVideoUrl} from '../src/crawlers/xiaohongshu.js';
import {pickHumanSession, parseMinutes} from '../src/human.js';
import {bus} from '../src/logger.js';
import {getDayPlan, setDayConfig} from '../src/dayPlan.js';
import {GroupScheduler} from '../src/fbGroupPost.js';
import {runJob} from '../src/jobQueue.js';
import './dayPlan.test.js'; // FEAT-029 BUG-01: chạy cùng lệnh npm test (không sửa package.json)
import './feat042.test.js';

test('extractVideos lấy id + videoUrl, bỏ event không có video', () => {
    const json = {resource: {options: {events: [
        {object_id_str: '111', event_data: {videoUrl: 'https://v1.pinimg.com/videos/a.m3u8'}},
        {object_id_str: '222', event_data: {}},
        {event_data: {videoUrl: 'https://x/no-id.mp4'}},
    ]}}};
    assert.deepEqual(extractVideos(json), [{id: '111', url: 'https://v1.pinimg.com/videos/a.m3u8'}]);
    assert.deepEqual(extractVideos({resource_response: {error: {}}}), []);
    // body form "data=" là chuỗi JSON, event_data cũng là chuỗi, id dạng số
    const data = JSON.stringify({options: {events: [{object_id: 333, event_data: JSON.stringify({videoUrl: 'https://v/b.mp4'})}]}});
    assert.deepEqual(extractVideos(new URLSearchParams(`data=${encodeURIComponent(data)}`).get('data')),
        [{id: '333', url: 'https://v/b.mp4'}]);
});

test('IdStore lưu id bền vững, không trùng', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-')), 'ids.txt');
    fs.writeFileSync(file, 'old\n'); // dòng cũ chỉ có id
    const a = new IdStore(file);
    a.add('1', 'Pinterest'); a.add('1', 'Pinterest'); a.add('2', 'Xiaohongshu');
    const b = new IdStore(file);
    assert.ok(b.has('old') && b.has('1') && b.has('2'));
    assert.equal(b.size, 3);
    assert.equal(fs.readFileSync(file, 'utf8'), 'Pinterest\told\nPinterest\t1\nXiaohongshu\t2\n'); // dòng cũ được migrate
});

test('parseSchedule đọc khung giờ, giờ đơn, khung qua nửa đêm, báo lỗi sai định dạng', () => {
    assert.deepEqual(parseSchedule('20:00-21:30, 08:00-09:00; 12:15'),
        [{start: 480, end: 540}, {start: 735, end: 735}, {start: 1200, end: 1290}]);
    assert.deepEqual(parseSchedule('23:30-00:30'), [{start: 1410, end: 1470}]);
    assert.throws(() => parseSchedule('25:00-26:00'));
});

test('pickSlot chọn phút random trong khung, mỗi khung 1 lần, hết khung hôm nay → null (FEAT-029 BR-4)', () => {
    const slots = parseSchedule('08:00-09:00, 20:00-21:00');
    const at = (h, m, d = 14) => new Date(2026, 9, d, h, m).getTime();

    // 07:00 → khung 08-09, rand=0.5 → 08:30
    let s = pickSlot(slots, at(7, 0), 0, () => 0.5);
    assert.equal(s.start, at(8, 0));
    assert.equal(s.at, at(8, 30));

    // 08:40 đang trong khung → random trong phần còn lại [08:40, 09:00)
    s = pickSlot(slots, at(8, 40), 0, () => 0.5);
    assert.equal(s.at, at(8, 50));

    // khung 08-09 đã dùng → nhảy sang 20-21
    s = pickSlot(slots, at(8, 45), at(8, 0), () => 0);
    assert.equal(s.start, at(20, 0));

    // 21:30 hết khung hôm nay → không lấy khung ngày mai
    assert.equal(pickSlot(slots, at(21, 30), at(20, 0), () => 0), null);

    // khoảng cách tối thiểu đẩy mốc sớm nhất tới 20:30 → random từ 20:30 trong khung 20-21
    s = pickSlot(slots, at(20, 30), at(8, 0), () => 0);
    assert.equal(s.at, at(20, 30));

    // random luôn nằm trong khung
    for (let i = 0; i < 200; i++) {
        const r = pickSlot(slots, at(7, 0));
        assert.ok(r.at >= at(8, 0) && r.at < at(9, 0));
    }
});

test('planDay lên lịch hết ngày, tăng dần, bỏ khung đã dùng', () => {
    const slots = parseSchedule('08:00-09:00, 20:00-21:00');
    const at = (h, m, d = 14) => new Date(2026, 9, d, h, m).getTime();
    const p = planDay(slots, at(8, 30), 0, () => 0);
    assert.deepEqual(p.map(s => s.at), [at(8, 30), at(20, 0)]);
    assert.deepEqual(planDay(slots, at(8, 30), at(8, 0), () => 0).map(s => s.start), [at(20, 0)]);
    // hết khung hôm nay → [] (FEAT-029 BR-5: chờ 00:00 rồi lên ngày mới)
    assert.deepEqual(planDay(slots, at(21, 30), at(20, 0), () => 0), []);
});

test('FEAT-029 TC-5…TC-8, TC-10 chỉ lên khung còn lại của hôm nay', () => {
    const slots = parseSchedule('08:00-09:00, 12:00-13:00, 20:00-21:00');
    const at = (h, m, d = 14) => new Date(2026, 9, d, h, m).getTime();
    assert.equal(pickSlot(slots, at(10, 30), 0, () => 0).at, at(12, 0)); // TC-5
    const day = planDay(slots, at(10, 30), 0, () => 0.5); // TC-6
    assert.deepEqual(day.map(s => s.start), [at(12, 0), at(20, 0)]);
    assert.ok(day.every(s => new Date(s.at).getDate() === 14));
    const s = pickSlot(slots, at(12, 30), 0, () => 0.5); // TC-7: đang trong khung → hẹn trong phần còn lại
    assert.ok(s.at >= at(12, 30) && s.at < at(13, 0));
    assert.deepEqual(planDay(slots, at(22, 0), 0), []); // TC-8
    // TC-10: khung tự gõ qua nửa đêm, lúc 00:30 → không lấy khung của hôm qua; khung hôm nay chỉ tới 00:00
    const late = pickSlot(parseSchedule('23:00-01:00'), at(0, 30, 15), 0, () => 0.9999);
    assert.equal(late.start, at(23, 0, 15));
    assert.ok(late.at < at(0, 0, 16));
});

// ---------- FEAT-029: Pipeline.loop với đồng hồ giả (Date + setTimeout) ----------
const day = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
async function withPipeline(t, now, cfg, fn, init = () => {}, begin = p => p.loop()) {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-plan-'));
    const full = {fbEnabled: true, scheduleEnabled: true, pinterestEnabled: true,
        searchUrls: 'https://www.pinterest.com/search/videos/?q=a', dataDir: dir, ...cfg};
    getDayPlan(full, now, () => 0); // lịch ngày cố định: mỗi việc ở phút sớm nhất được phép
    const p = new Pipeline(full, {});
    Object.assign(p, {running: true, ids: new IdStore(path.join(dir, 'ids.txt'))});
    p.io = {...p.io, sendTelegram: async () => false};
    init(p);
    const plans = [], logs = [];
    const onPlan = list => plans.push(list), onLog = e => logs.push(e.msg);
    bus.on('plan', onPlan);
    bus.on('log', onLog);
    // #waitUntil ngủ từng 1s rồi xem lại đồng hồ → nhảy 1 lần là đủ, sau đó cho vòng lặp chạy tiếp vài nhịp
    const advance = async ms => {
        t.mock.timers.tick(ms);
        for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    };
    const run = begin(p);
    try {
        await advance(0); // vòng chờ đặt xong hẹn giờ 1s rồi mới cho test tua đồng hồ
        await fn({p, plans, logs, advance});
    } finally {
        p.running = false;
        await advance(1000);
        await run;
        bus.off('plan', onPlan);
        bus.off('log', onLog);
    }
}
const has = (logs, re) => logs.some(m => re.test(m));

test('FEAT-029 TC-8, TC-9 Pipeline: Bắt đầu sau giờ cuối → log hết khung, không lỗi; qua 00:00 lên đăng và comment ngày mới', async t => {
    await withPipeline(t, day(17, 22), {dayHours: '7=comment,8=post', fbCommentEnabled: true}, async ({p, plans, logs, advance}) => {
        assert.ok(has(logs, /Hôm nay hết khung giờ đăng/));
        assert.deepEqual(plans.at(-1), []);
        await advance(2 * 3600_000 + 2000);
        assert.equal(p.running, true);
        const last = plans.at(-1);
        assert.deepEqual(last.map(e => e.text), ['Gắn link aff', 'Đăng Facebook']);
        assert.ok(last.every(e => new Date(e.at).getDate() === 18 && e.status === 'pending'));
    });
});

test('FEAT-030 TC-25 tab Đăng video, Đăng group chạy một mình → lượt follow tới giờ không tự chạy, không hiện trong lịch của tab đó', async t => {
    const cfg = {dayHours: '12=comment', fbCommentEnabled: true, tiktokFollowEnabled: true, tiktokFollowTurns: '1', tiktokFollowHours: '10:00-11:00'};
    await withPipeline(t, day(17, 9), cfg, async ({p, plans, logs, advance}) => {
        await advance(2 * 3600_000);
        assert.ok(plans.flat().every(e => e.text === 'Gắn link aff'));
        assert.ok(!has(logs, /follow/i));
        const follow = getDayPlan(p.cfg).filter(e => e.kind === 'follow');
        assert.deepEqual(follow.map(e => e.status), ['pending']);
        const group = {cfg: p.cfg, now: Date.now, rand: Math.random};
        assert.deepEqual(GroupScheduler.prototype.nextPlan.call(group), []);
    });
});

test('FEAT-029 TC-26, AC-13 Pipeline: comment bị chờ quá hết giờ hẹn vì việc khác chạy lâu → vẫn chạy khi rảnh, không bỏ', async t => {
    let release;
    await withPipeline(t, day(17, 10), {dayHours: '10=comment', fbCommentEnabled: true}, async ({plans, logs, advance}) => {
        await advance(90 * 60_000); // việc khác chạy tới 11:30, quá giờ 10 của lượt comment
        assert.deepEqual(plans.at(-1).map(e => e.status), ['pending']);
        release();
        await advance(1000);
        assert.deepEqual(plans.at(-1).map(e => [e.text, e.status]), [['Gắn link aff', 'done']]);
        assert.ok(!has(logs, /Bỏ lượt comment/));
    }, () => { runJob('Đăng TikTok', () => new Promise(r => { release = r; })); });
});

test('FEAT-029 TC-11, AC-7 Pipeline: tới giờ đăng video khi việc khác đang chạy → chờ, chạy ngay khi việc đó xong', async t => {
    let release;
    await withPipeline(t, day(17, 9), {dayHours: '9=post', delayMinutes: 5}, async ({logs, advance}) => {
        await advance(40 * 60_000);
        assert.ok(!has(logs, /pinterest\.com/), 'chưa crawl khi việc khác giữ lượt');
        release();
        await advance(0);
        assert.ok(has(logs, /pinterest\.com/), 'crawl ngay sau khi việc trước xong');
        assert.ok(!has(logs, /Bỏ lượt/));
    }, () => { runJob('Đăng TikTok', () => new Promise(r => { release = r; })); });
});

test('FEAT-029 TC-15, AC-8 Pipeline: lượt đăng hẹn 23:00 bị việc khác giữ lượt tới 00:10 → bỏ, log "đã qua ngày"', async t => {
    let release;
    await withPipeline(t, day(17, 23), {dayHours: '23=post'}, async ({p, logs, advance}) => {
        await advance(70 * 60_000);
        release();
        await advance(0);
        assert.ok(has(logs, /Bỏ lượt đăng hẹn .*: đã qua ngày/));
        assert.equal(p.running, true);
    }, () => { runJob('Đăng group', () => new Promise(r => { release = r; })); });
});

test('FEAT-029 R-1 Pipeline: giờ hẹn đã qua vì "Chờ (phút)" sau video trước → hẹn đăng ngay khi được, không bỏ', async t => {
    await withPipeline(t, day(17, 9, 25), {dayHours: '9=post', delayMinutes: 10}, async ({plans, logs}) => {
        assert.deepEqual(plans.at(-1).map(e => [e.at, e.status]), [[day(17, 9, 30), 'pending']]);
        assert.ok(!has(logs, /Bỏ lượt/));
    }, p => { p.lastPostAt = day(17, 9, 20); });
});

test('FEAT-029 TC-15 Pipeline: lượt 23:00 bị "Chờ (phút)" đẩy tới 00:05 → bỏ, log "đã qua ngày", lên lịch ngày mới', async t => {
    await withPipeline(t, day(17, 22), {dayHours: '23=post', delayMinutes: 5}, async ({p, plans, logs, advance}) => {
        await advance(2 * 3600_000 + 10 * 60_000);
        assert.ok(has(logs, /Bỏ lượt đăng hẹn .*: đã qua ngày/));
        assert.equal(p.running, true);
        assert.ok(plans.at(-1).every(e => new Date(e.at).getDate() === 18));
    }, p => { p.lastPostAt = day(18, 0, 0); });
});

test('FEAT-029 TC-4 lưu cấu hình ghi dayHours và xoá trắng 6 khoá giờ cũ', () => {
    const r = fs.readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8');
    assert.match(r, /OLD_HOUR_KEYS\.forEach\(k => cfg\[k\] = ''\);\r?\n {4}cfg\.dayHours = formatDayHours\(dayHours\);/);
});

test('FEAT-029 TC-2 6 lưới giờ cũ đã gỡ khỏi các tab', () => {
    const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
    for (const id of ['hourGrid', 'humanHourGrid', 'commentHourGrid', 'groupHourGrid', 'tiktokHourGrid', 'tiktokHumanHourGrid',
        'scheduleTimes', 'humanTimes', 'fbCommentTimes', 'fbGroupTimes', 'douyinTimes', 'douyinHumanTimes']) {
        assert.ok(!html.includes(`id="${id}"`), id);
    }
});

// FEAT-029 verify #24: đổi bảng tổng lúc bộ lịch đang ngủ → lên lại ngay, lượt mới chạy đúng giờ
test('FEAT-029 TC-27 Pipeline: đang chờ 00:00 vì chưa có giờ đăng, 08:00 thêm giờ 09 → hẹn 09:xx hôm nay, tới giờ thì crawl', async t => {
    await withPipeline(t, day(17, 8), {dayHours: '20=group', delayMinutes: 5}, async ({p, plans, logs, advance}) => {
        assert.ok(has(logs, /Hôm nay hết khung giờ đăng/));
        try {
            setDayConfig({...p.cfg, dayHours: '9=post,20=group'});
            await advance(1000);
            const [e] = plans.at(-1);
            assert.ok(e.text === 'Đăng Facebook' && e.status === 'pending' && e.at >= day(17, 9) && e.at < day(17, 10));
            assert.ok(!has(logs, /pinterest\.com/));
            await advance(2 * 3600_000);
            assert.ok(has(logs, /pinterest\.com/), 'crawl ở lượt 09 hôm nay');
        } finally {
            setDayConfig(null);
        }
    });
});

test('FEAT-029 TC-28 Pipeline: đang chờ lượt 15:xx, 09:30 thêm giờ 10 → lượt 10 chạy trước, lượt 15 vẫn chờ', async t => {
    await withPipeline(t, day(17, 9, 30), {dayHours: '15=post', delayMinutes: 5}, async ({p, plans, logs, advance}) => {
        try {
            setDayConfig({...p.cfg, dayHours: '10=post,15=post'});
            await advance(1000);
            assert.deepEqual(plans.at(-1).map(e => new Date(e.at).getHours()), [10, 15]);
            await advance(2 * 3600_000); // 11:30
            assert.ok(has(logs, /pinterest\.com/), 'crawl ở lượt 10');
            assert.equal(plans.at(-1).find(e => new Date(e.at).getHours() === 15).status, 'pending');
        } finally {
            setDayConfig(null);
        }
    });
});

// Pinterest giả: mỗi lần mở trang tìm kiếm có 1 video mới; trang khác (lướt) thì lỗi → phiên lướt kết thúc ngay
function fakeVideos(p) {
    let n = 0, onRequest;
    const uploads = [];
    const page = {
        goto: async url => {
            if (!url.includes('pinterest')) throw new Error('trang giả');
            const data = JSON.stringify({object_id_str: `v${++n}`, videoUrl: `https://v/${n}`});
            onRequest({url: () => 'https://www.pinterest.com/resource/ApiCResource/create/', postData: () => `data=${encodeURIComponent(data)}`});
        },
        close: async () => {},
    };
    p.ctx = {newPage: async () => page, on: (ev, h) => { onRequest = h; }, off: () => {}};
    p.subDir = path.join(p.cfg.dataDir, 'subswap');
    Object.assign(p.io, {downloadVideo: async (env, url, dir, name) => path.join(p.cfg.dataDir, name), ensureMusic: async () => null,
        transformVideo: async (ff, file) => ({output: file}), uploadToFacebook: async () => { uploads.push(Date.now()); }});
    return uploads;
}

test('FEAT-029 TC-31, AC-13 Pipeline: tắt lịch đăng, video đăng đều → comment, lướt FB và việc group chạy trong lúc "Chờ (phút)"', async t => {
    let uploads;
    const cfg = {scheduleEnabled: false, delayMinutes: 20, videosPerUrl: 2, dayHours: '10=comment', fbCommentEnabled: true,
        humanEnabled: true, humanFacebook: true, humanMinutes: '3'};
    await withPipeline(t, day(17, 9, 50), cfg, async ({plans, advance}) => {
        await advance(0);
        assert.equal(uploads.length, 1);
        assert.deepEqual(plans.at(-1).slice(0, 2).map(e => [e.text, e.status]), [['Lướt Facebook', 'done'], ['Gắn link aff', 'pending']]);
        let group = false;
        runJob('Đăng group', async () => { group = true; });
        await advance(0);
        assert.ok(group, 'group có lượt ngay trong lúc chờ');
        await advance(11 * 60_000); // 10:01
        assert.equal(plans.at(-1)[1].status, 'done');
        assert.equal(uploads.length, 1, 'vẫn chờ đủ 20 phút');
        await advance(10 * 60_000); // 10:11
        assert.equal(uploads.length, 2);
    }, p => { uploads = fakeVideos(p); });
});

test('FEAT-029 TC-32, AC-7 Pipeline: rảnh lúc 11:10, comment hẹn 10:00 và video hẹn 11:00 đều trễ → comment trước, video sau', async t => {
    const cfg = {dayHours: '10=comment,11=post', fbCommentEnabled: true, delayMinutes: 5};
    let uploads;
    const doneAt = [];
    const on = list => { if (list[0]?.status === 'done') doneAt.push(uploads.length); };
    bus.on('plan', on);
    try {
        await withPipeline(t, day(17, 10), cfg, async ({plans, advance}) => {
            await advance(1000);
            assert.deepEqual(plans.at(-1).map(e => [e.text, e.status]), [['Gắn link aff', 'done'], ['Đăng Facebook', 'done']]);
            assert.equal(doneAt[0], 0, 'comment xong khi chưa đăng video nào');
        }, p => {
            uploads = fakeVideos(p);
            t.mock.timers.tick(70 * 60_000); // 11:10
        });
    } finally {
        bus.off('plan', on);
    }
});

function groupCfg(dayHours) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-group-'));
    fs.writeFileSync(path.join(dir, 'post.txt'), 'Nội dung');
    fs.writeFileSync(path.join(dir, 'a.jpg'), '');
    return {dataDir: dir, dayHours, fbGroupUrls: 'https://facebook.com/groups/1', fbGroupPageUrl: 'https://facebook.com/p',
        fbGroupTextFile: path.join(dir, 'post.txt'), fbGroupImageDir: dir};
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
const savedStatus = cfg => JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'dayplan.json'), 'utf8')).entries.map(e => e.status);
// Chrome giả cho lượt group: chuyển Page được, vào group nào cũng lỗi; onGroup(url) gọi mỗi lần vào group
function groupCtx(onGroup) {
    const page = {
        goto: async url => {
            if (!url.includes('/groups/')) return;
            onGroup(url);
            throw new Error('group giả');
        },
        url: () => 'https://facebook.com/p',
        waitForTimeout: async () => {},
        $: async () => null,
    };
    return {pages: () => [page], close: async () => {}};
}

test('FEAT-029 TC-34 lịch group: Dừng khi đang chờ hàng đợi → vẫn "chưa chạy", Bắt đầu lại thì đăng; Dừng khi đăng dở → không đăng lại', async t => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: day(17, 9)});
    const cfg = groupCfg('9=group');
    const visited = [];
    let s;
    const make = () => new GroupScheduler(cfg, {rand: () => 0, notify: async () => {},
        openCtx: async () => groupCtx(url => { visited.push(url); s.stop(); })}); // Dừng ngay khi đang đăng dở
    let release;
    const busy = runJob('Đăng video', () => new Promise(r => { release = r; }));
    s = make();
    let run = s.start();
    await settle();
    s.stop();
    release();
    await Promise.all([busy, run]);
    assert.deepEqual(visited, []);
    assert.deepEqual(savedStatus(cfg), ['pending']);

    s = make();
    run = s.start();
    await settle();
    await run;
    assert.equal(visited.length, 1);
    assert.deepEqual(savedStatus(cfg), ['done']);

    s = make();
    run = s.start();
    await settle();
    s.stop();
    await run;
    assert.equal(visited.length, 1, 'không đăng lại lượt đã đăng dở');
});

test('FEAT-029 TC-35 lịch group: đổi bảng tổng khi đang nghỉ giữa 2 group → vẫn nghỉ đủ 1 phút rồi mới đăng group sau', async t => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: day(17, 9)});
    const cfg = {...groupCfg('9=group'), fbGroupUrls: 'https://facebook.com/groups/1 https://facebook.com/groups/2'};
    const visited = [];
    const s = new GroupScheduler(cfg, {rand: () => 0, notify: async () => {}, browse: async () => {},
        openCtx: async () => groupCtx(url => visited.push(url))});
    const run = s.start();
    try {
        await settle();
        assert.equal(visited.length, 1);
        setDayConfig({...cfg, dayHours: '9=group,15=group'});
        await settle();
        assert.equal(visited.length, 1, 'chưa hết khoảng nghỉ');
        t.mock.timers.tick(60_000);
        await settle();
        assert.equal(visited.length, 2);
    } finally {
        s.stop();
        await run;
        setDayConfig(null);
    }
});

// FEAT-029 verify #41 (Lỗi 6): lịch ngày đã dựng từ trước lúc Bắt đầu → giờ đã hết không chạy bù
test('FEAT-029 TC-36, TC-38 Pipeline: lịch dựng 07:00, Bắt đầu 10:30 → bỏ lướt 07, video 08, comment 09; lướt 10 và video 12 vẫn chạy', async t => {
    const cfg = {dayHours: '8=post,9=comment,12=post,20=post', fbCommentEnabled: true, delayMinutes: 5,
        humanEnabled: true, humanFacebook: true, humanMinutes: '3'};
    let uploads;
    await withPipeline(t, day(17, 7), cfg, async ({plans, advance}) => {
        await advance(0);
        const statusAt = () => Object.fromEntries(plans.at(-1).map(e => [new Date(e.at).getHours(), e.status]));
        const s = statusAt();
        assert.deepEqual([7, 8, 9, 10, 11, 12, 20].map(h => s[h]), ['skip', 'skip', 'skip', 'done', 'pending', 'pending', 'pending']);
        assert.equal(uploads.length, 0);
        await advance(90 * 60_000); // 12:00
        await advance(0);
        assert.equal(uploads.length, 1);
        assert.equal(statusAt()[12], 'done');
        assert.equal(statusAt()[20], 'pending');
    }, p => {
        uploads = fakeVideos(p);
        const {ctx} = p;
        p.io.openChrome = async () => ({...ctx, close: async () => {}});
        t.mock.timers.tick(3.5 * 3600_000); // 10:30
    }, p => p.start());
});

test('FEAT-029 TC-37 Pipeline: dayplan.json còn video 21:00 chưa chạy, mở lại app Bắt đầu lúc 22:00 → không đăng bù, log hết khung giờ', async t => {
    let uploads;
    await withPipeline(t, day(17, 21), {dayHours: '21=post', delayMinutes: 5}, async ({plans, logs}) => {
        assert.deepEqual(plans.at(-1).map(e => e.status), ['skip']);
        assert.equal(uploads.length, 0);
        assert.ok(has(logs, /Hôm nay hết khung giờ đăng/));
    }, p => {
        uploads = fakeVideos(p);
        const {ctx} = p;
        p.io.openChrome = async () => ({...ctx, close: async () => {}});
        getDayPlan({dataDir: p.cfg.dataDir + '-khac', dayHours: ''}, Date.now()); // bộ nhớ sang lịch khác như vừa mở app
        t.mock.timers.tick(3600_000); // 22:00
    }, p => p.start());
});

// FEAT-029 verify #44 (Lỗi 7): bật thêm loại việc rồi "Cập nhật lịch" → giờ đã qua của loại đó không chạy bù
test('FEAT-029 TC-39 Pipeline: chạy từ 07:00, 10:30 bật Comment + "Cập nhật lịch" → bỏ comment 08, chạy comment 12', async t => {
    await withPipeline(t, day(17, 7), {dayHours: '8=comment,12=comment,20=post', delayMinutes: 5}, async ({p, plans, advance}) => {
        const statuses = () => plans.at(-1).map(e => e.status);
        await advance(3.5 * 3600_000); // 10:30
        p.replan({...p.cfg, fbCommentEnabled: true});
        await advance(1000);
        assert.deepEqual(statuses(), ['skip', 'pending', 'pending']);
        await advance(90 * 60_000); // 12:00
        await advance(0);
        assert.deepEqual(statuses(), ['skip', 'done', 'pending']);
    });
});

test('FEAT-029 TC-39 Pipeline: 10:30 bật "Chỉ đăng vào các giờ" + "Cập nhật lịch" → bỏ video 08, đăng video 12', async t => {
    let uploads;
    await withPipeline(t, day(17, 7), {scheduleEnabled: false, dayHours: '8=post,12=post', delayMinutes: 300}, async ({p, plans, advance}) => {
        await advance(3.5 * 3600_000); // 10:30
        assert.equal(uploads.length, 1);
        p.replan({...p.cfg, scheduleEnabled: true, delayMinutes: 5});
        assert.deepEqual(plans.at(-1).map(e => e.status), ['skip', 'pending']);
        await advance(90 * 60_000); // 12:00
        await advance(1000);
        assert.deepEqual(plans.at(-1).map(e => e.status), ['skip', 'done']);
        assert.equal(uploads.length, 2);
    }, p => { uploads = fakeVideos(p); });
});

test('FEAT-029 TC-61, AC-22 Pipeline: tắt "Chỉ đăng vào các giờ" và bỏ tích Đăng video → không đăng video, lướt và comment vẫn chạy', async t => {
    let uploads;
    const cfg = {scheduleEnabled: false, jobPost: false, dayHours: '9=post,10=comment', fbCommentEnabled: true, delayMinutes: 5,
        humanEnabled: true, humanFacebook: true, humanMinutes: '3'};
    await withPipeline(t, day(17, 9), cfg, async ({plans, logs, advance}) => {
        await advance(61 * 60_000); // 10:01
        await advance(1000);
        assert.deepEqual(plans.at(-1).slice(0, 2).map(e => [e.text, e.status]), [['Lướt Facebook', 'done'], ['Gắn link aff', 'done']]);
        assert.equal(uploads.length, 0);
        assert.ok(!has(logs, /pinterest\.com/), 'không crawl');
    }, p => { uploads = fakeVideos(p); });
});

test('FEAT-029 TC-62, AC-22 Pipeline: đang đăng liên tục, bỏ tích Đăng video + "Cập nhật lịch" → không đăng thêm video nào của lô', async t => {
    let uploads;
    await withPipeline(t, day(17, 9), {scheduleEnabled: false, videosPerUrl: 5, delayMinutes: 20}, async ({p, advance}) => {
        await advance(0);
        assert.equal(uploads.length, 1);
        p.replan({...p.cfg, jobPost: false});
        for (let i = 0; i < 4; i++) await advance(30 * 60_000);
        assert.equal(uploads.length, 1);
        assert.equal(p.running, true);
    }, p => { uploads = fakeVideos(p); });
});

// Vòng lặp không có await sẽ treo cả bộ test → đọc p.running quá nhiều lần thì coi như Dừng, test đỏ thay vì treo
function limitSpin(p) {
    let running = p.running, reads = 0;
    Object.defineProperty(p, 'running', {get: () => (++reads > 100_000 ? false : running), set: v => { running = v; }});
}
for (const [name, off, on] of [
    ['tích rồi bỏ tích Đăng video', {scheduleEnabled: false, jobPost: false}, {scheduleEnabled: false, jobPost: true}],
    ['tắt rồi bật lại "Chỉ đăng vào các giờ"', {scheduleEnabled: true}, {scheduleEnabled: false}],
]) {
    test(`FEAT-029 TC-67, AC-22 Pipeline: ${name} kèm "Cập nhật lịch" → thôi đăng, không treo, comment vẫn chạy`, async t => {
        let uploads;
        const cfg = {...off, dayHours: '10=comment', fbCommentEnabled: true, delayMinutes: 20};
        await withPipeline(t, day(17, 9), cfg, async ({p, plans, advance}) => {
            assert.equal(uploads.length, 0);
            p.replan({...p.cfg, ...on});
            await advance(1000);
            assert.equal(uploads.length, 1);
            p.replan({...p.cfg, ...off});
            await advance(30 * 60_000); // 09:30, hết "Chờ (phút)"
            await advance(31 * 60_000); // 10:01
            await advance(1000);
            assert.equal(p.running, true, 'vòng lặp quay không nghỉ');
            assert.equal(uploads.length, 1);
            assert.deepEqual(plans.at(-1).map(e => [e.text, e.status]), [['Gắn link aff', 'done']]);
        }, p => {
            uploads = fakeVideos(p);
            limitSpin(p);
        });
    });
}

test('FEAT-029 TC-68, AC-22 Pipeline: lượt 09 đang chờ thử lại, bỏ tích Đăng video → không crawl lại', async t => {
    await withPipeline(t, day(17, 9), {dayHours: '9=post', delayMinutes: 20}, async ({p, plans, logs, advance}) => {
        const crawls = () => logs.filter(m => /pinterest\.com/.test(m)).length; // không có Chrome giả → crawl nào cũng lỗi
        const first = crawls();
        assert.ok(first > 0);
        await advance(21 * 60_000);
        const retried = crawls();
        assert.ok(retried > first, 'còn tích thì vẫn thử lại');
        try {
            setDayConfig({...p.cfg, jobPost: false});
            for (let i = 0; i < 3; i++) await advance(21 * 60_000);
            assert.equal(crawls(), retried);
            assert.deepEqual(plans.at(-1), []);
            assert.equal(p.running, true);
        } finally {
            setDayConfig(null);
        }
    });
});

for (const [label, cfg, untick] of [
    ['Đăng video', {dayHours: '9=post'}, p => setDayConfig({...p.cfg, jobPost: false})],
    ['Gắn link aff', {dayHours: '9=comment', fbCommentEnabled: true}, p => setDayConfig({...p.cfg, fbCommentEnabled: false})],
    ['Đăng video', {scheduleEnabled: false}, p => p.replan({...p.cfg, jobPost: false})], // đăng liên tục
]) {
    test(`FEAT-029 TC-69 Pipeline: ${label} (${JSON.stringify(cfg)}) đang xếp hàng thì bị bỏ tích → tới lượt không chạy`, async t => {
        let release;
        await withPipeline(t, day(17, 9), {delayMinutes: 5, ...cfg}, async ({p, plans, logs, advance}) => {
            await advance(10 * 60_000);
            try {
                untick(p);
                release();
                await advance(0);
                await advance(1000);
                assert.ok(has(logs, new RegExp(`${label}: không còn trong lịch`)));
                assert.ok(!has(logs, /pinterest\.com|gắn link aff lỗi/));
                assert.deepEqual(plans.at(-1), []);
                assert.equal(p.running, true);
            } finally {
                setDayConfig(null);
            }
        }, () => { runJob('Đăng TikTok', () => new Promise(r => { release = r; })); });
    });
}

test('FEAT-029 TC-69, AC-21 lịch group: đang xếp hàng thì bị bỏ tích → tới lượt không đăng, lịch vẫn chạy tiếp', async t => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: day(17, 9)});
    const cfg = groupCfg('9=group');
    const visited = [];
    let release;
    const busy = runJob('Đăng video', () => new Promise(r => { release = r; }));
    const s = new GroupScheduler(cfg, {rand: () => 0, notify: async () => {}, openCtx: async () => groupCtx(url => visited.push(url))});
    const run = s.start();
    try {
        await settle();
        setDayConfig({...cfg, jobGroup: false});
        release();
        await busy;
        await settle();
        assert.deepEqual(visited, []);
        assert.deepEqual(savedStatus(cfg), []);
        assert.equal(s.running, true);
    } finally {
        s.stop();
        await run;
        setDayConfig(null);
    }
});

test('FEAT-029 TC-40, AC-13 Pipeline: comment 10 đã bật từ đầu đang trễ vì việc khác, 11:10 "Cập nhật lịch" → vẫn chạy khi rảnh', async t => {
    let release, uploads;
    const cfg = {dayHours: '9=post,10=comment', fbCommentEnabled: true, delayMinutes: 5};
    await withPipeline(t, day(17, 9), cfg, async ({p, plans, advance}) => {
        await advance(130 * 60_000); // 11:10, lượt video 09 còn chờ hàng đợi nên comment 10 chưa xin lượt
        p.replan({...p.cfg});
        assert.deepEqual(plans.at(-1).map(e => e.status), ['pending', 'pending']);
        release();
        await advance(0);
        await advance(1000);
        assert.deepEqual(plans.at(-1).map(e => [e.text, e.status]), [['Đăng Facebook', 'done'], ['Gắn link aff', 'done']]);
        assert.equal(uploads.length, 1);
    }, p => {
        uploads = fakeVideos(p);
        runJob('Đăng TikTok', () => new Promise(r => { release = r; }));
    });
});

test('FEAT-029 TC-36, TC-37 lịch group: lịch dựng 07:00, Bắt đầu 10:30 → bỏ 08, đăng 12; Bắt đầu lại 22:00 → không đăng bù 20', async t => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: day(17, 7)});
    const cfg = groupCfg('8=group,12=group,20=group');
    getDayPlan(cfg, Date.now(), () => 0);
    const visited = [], logs = [];
    const make = () => new GroupScheduler(cfg, {rand: () => 0, notify: async () => {}, browse: async () => {},
        openCtx: async () => groupCtx(() => visited.push(new Date().getHours()))});
    const onLog = e => logs.push(e.msg);
    bus.on('log', onLog);
    let s = make(), run;
    try {
        t.mock.timers.tick(3.5 * 3600_000); // 10:30
        run = s.start();
        await settle();
        assert.deepEqual(visited, []);
        assert.deepEqual(savedStatus(cfg), ['skip', 'pending', 'pending']);
        t.mock.timers.tick(90 * 60_000); // 12:00
        await settle();
        assert.deepEqual(visited, [12]);
        s.stop();
        await run;

        t.mock.timers.tick(10 * 3600_000); // 22:00
        s = make();
        run = s.start();
        await settle();
        assert.deepEqual(visited, [12]);
        assert.deepEqual(savedStatus(cfg), ['skip', 'done', 'skip']);
        assert.ok(has(logs, /Hôm nay hết khung giờ đăng group/));
    } finally {
        s.stop();
        await run;
        bus.off('log', onLog);
    }
});

// Chạy GroupScheduler với đồng hồ giả, đổi bảng tổng (before → after) lúc đang ngủ; trả "Lịch đã lên" trước/sau và giờ mở Chrome
async function groupChange(t, now, before, after) {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now});
    const cfg = groupCfg(before);
    const opened = [], plans = [];
    const s = new GroupScheduler(cfg, {openCtx: async () => { opened.push(Date.now()); throw new Error('dừng test'); },
        notify: async () => {}, rand: () => 0});
    const on = list => plans.push(list);
    const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
    bus.on('groupPlan', on);
    const run = s.start();
    try {
        await flush();
        const first = plans.at(-1);
        setDayConfig({...cfg, dayHours: after});
        await flush();
        const changed = plans.at(-1);
        for (let i = 0; i < 24 * 60 && !opened.length; i++) {
            t.mock.timers.tick(60_000);
            await flush();
        }
        return {first, changed, opened};
    } finally {
        s.stop();
        await flush();
        await run;
        bus.off('groupPlan', on);
        setDayConfig(null);
    }
}

test('FEAT-029 TC-27 lịch group: đang chờ 00:00, 08:00 đổi dòng 09 sang Đăng group → "Lịch đã lên" có 09:00 ngay, 09:00 thì đăng', async t => {
    const {first, changed, opened} = await groupChange(t, day(17, 8), '20=post', '9=group,20=post');
    assert.deepEqual(first, []);
    assert.deepEqual(changed.map(e => [e.at, e.status]), [[day(17, 9), 'pending']]);
    assert.equal(opened.length, 1);
    assert.ok(opened[0] >= day(17, 9) && opened[0] < day(17, 9, 2));
});

test('FEAT-029 TC-28 lịch group: đang chờ lượt 15:00, 09:30 thêm giờ 10 → lượt 10 chạy trong giờ 10, trước lượt 15', async t => {
    const {first, changed, opened} = await groupChange(t, day(17, 9, 30), '15=group', '10=group,15=group');
    assert.deepEqual(first.map(e => e.at), [day(17, 15)]);
    assert.deepEqual(changed.map(e => e.at), [day(17, 10), day(17, 15)]);
    assert.ok(opened[0] >= day(17, 10) && opened[0] < day(17, 11));
});



test('BUG-007 TC-10…TC-13, AC-3, AC-4 Pipeline: đổi giờ lúc đang đăng → phát lịch ngay; Dừng → bỏ việc chưa chạy; Bắt đầu lại → hiện lại đúng giờ', async t => {
    let release;
    await withPipeline(t, day(17, 9), {dayHours: '9=post,16=post', delayMinutes: 5}, async ({p, plans, advance}) => {
        const shown = () => plans.at(-1).map(e => [new Date(e.at).getHours(), e.status]);
        try {
            await advance(1000);
            assert.ok(release, 'đang đăng dở');
            setDayConfig({...p.cfg, dayHours: '9=post,16=tiktok,18=post'});
            assert.deepEqual(shown(), [[9, 'pending'], [18, 'pending']]); // TC-10
            assert.equal(p.running, true);
            release();
            await advance(1000);
            assert.deepEqual(shown(), [[9, 'done'], [18, 'pending']], 'lượt đang đăng không bị ngắt');
            const planned = plans.at(-1)[1].at;

            p.stop();
            await advance(1000);
            assert.deepEqual(shown(), [[9, 'done']]); // TC-12
            const count = plans.length;
            setDayConfig({...p.cfg, dayHours: '9=post,18=post'});
            assert.equal(plans.length, count); // TC-11

            const again = p.start();
            await advance(0);
            assert.deepEqual(shown(), [[9, 'done'], [18, 'pending']]); // TC-13
            assert.equal(plans.at(-1)[1].at, planned);
            p.stop();
            await advance(1000);
            await again;
        } finally {
            setDayConfig(null);
        }
    }, p => {
        fakeVideos(p);
        const {ctx} = p;
        p.io.openChrome = async () => ({...ctx, close: async () => {}});
        p.io.uploadToFacebook = () => new Promise(r => { release = r; });
    }, p => p.start());
});

test('version: newer + sameShell', async () => {
    const {newer, sameShell} = await import('../src/version.js');
    assert.ok(newer('1.0.10', '1.0.9'));
    assert.ok(!newer('1.0.0', '1.0.0'));
    assert.ok(!newer('0.9.9', '1.0.0'));
    const a = {dependencies: {playwright: '^1'}, devDependencies: {electron: '^41'}};
    assert.ok(sameShell(a, {dependencies: {playwright: '^1'}}, '41.10.7'));
    assert.ok(!sameShell(a, {dependencies: {playwright: '^1'}}, '42.0.0'));
    assert.ok(!sameShell(a, {dependencies: {playwright: '^2'}}, '41.10.7'));
});

test('transform: tuỳ chọn kết hợp + zoom che hết viền đen khi xoay', async () => {
    const {buildArgs, minZoom, tfEnabled, tfTag} = await import('../src/transform.js');
    const main = {audio: true, duration: 10};
    const all = {tfRotate: true, tfColor: true, tfFps: true, tfAudio: true};
    for (const r of [0, 0.5, 0.999]) {
        const g = buildArgs({input: 'a.mp4', output: 'o.mp4', main, opts: all, rand: () => r}).join(' ');
        const rad = Math.abs(Number(/rotate=(-?[\d.]+)/.exec(g)[1]));
        assert.ok(rad >= Math.PI / 180 - 1e-4 && rad <= 2 * Math.PI / 180 + 1e-4);
        const [, w, h] = /\[base\]scale=(\d+):(\d+)/.exec(g).map(Number);
        assert.ok(w / 1080 >= minZoom(rad) && h / 1920 >= minZoom(rad));
        assert.match(g, /eq=contrast=.*setpts=PTS\/[\d.]+,fps=2[45],setsar=1\[v\]/);
        assert.match(g, /asetrate=\d+,aresample=44100\[a\]/);
    }
    // PiP có tiếng + pitch + xoay: trộn 2 tiếng, -t bù theo tốc độ, ép fps=30, PiP đè lên sau khi xoay
    const s = buildArgs({input: 'a.mp4', output: 'o.mp4', main, pip: {file: 'p.mp4', audio: true},
        opts: {tfAudio: true, tfRotate: true, tfPip: true}, rand: () => 0}).join(' ');
    assert.match(s, /-stream_loop -1 -i p\.mp4/);
    assert.match(s, /\[base\]scale=\d+:\d+,rotate=.*fps=30.*\[m\];\[1:v\]scale=\d+:-2.*\[m\]\[pip\]overlay=W-w-40:160:shortest=1\[v\]/);
    assert.match(s, /\[0:a\]\[1:a\]amix=inputs=2.*asetrate=/);
    assert.match(s, /-t 10\.204 /); // 10s / 0.98
    // chỉ PiP, video gốc không tiếng, PiP không tiếng → -an
    const p = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: false, duration: 5}, pip: {file: 'p.mp4', audio: false},
        opts: {tfPip: true}}).join(' ');
    assert.match(p, /\[1:v\]scale=.*overlay=W-w-40:160/);
    assert.match(p, / -an .*-c:v libx264 -preset fast -crf 20/);
    assert.ok(!tfEnabled({}) && tfEnabled({tfColor: true}) && tfEnabled({tfPip: true}));
    assert.equal(tfTag({tfRotate: true, tfAudio: true, tfPip: true}), 'xoay-pitch-pip');
});

test('nhạc nền: 15% khi có tiếng, trộn không làm nhỏ tiếng gốc (TC-1)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const s = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 60}, opts: {tfColor: true},
        music: 'm.mp4', rand: () => 0}).join(' ');
    assert.match(s, /\[0:a\]aresample=44100\[orig\];\[1:a\].*volume=0\.15,/);
    assert.match(s, /\[orig\]\[bgm\]amix=inputs=2:duration=first:dropout_transition=0:normalize=0\[a\]/);
    assert.match(s, /-map \[a\] -c:a aac/);
});

test('nhạc nền: video câm thì nhạc 80% là audio duy nhất; reaction có tiếng thì 15% (TC-2, TC-3)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const a = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: false, duration: 10}, opts: {tfColor: true},
        music: 'm.mp4', rand: () => 0});
    const s = a.join(' ');
    assert.match(s, /;\[1:a\]aresample=44100,atrim=[^;]*volume=0\.8,[^;]*\[a\]/);
    assert.ok(!s.includes('[orig]') && !a.includes('-an'));
    assert.match(s, /-map \[a\]/);
    const p = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: false, duration: 10},
        pip: {file: 'p.mp4', audio: true}, opts: {tfPip: true}, music: 'm.mp4', rand: () => 0}).join(' ');
    assert.match(p, /\[2:a\].*volume=0\.15/);
});

test('nhạc nền: lặp vô hạn, đúng chỉ số input (TC-4)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const a = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 10}, opts: {tfColor: true},
        music: 'm.mp4', rand: () => 0}).join(' ');
    assert.match(a, /-i a\.mp4 -stream_loop -1 -i m\.mp4 /);
    assert.match(a, /\[1:a\]aresample=44100,atrim/);
    const p = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 10},
        pip: {file: 'p.mp4', audio: false}, opts: {tfPip: true}, music: 'm.mp4', rand: () => 0}).join(' ');
    assert.match(p, /-i a\.mp4 -stream_loop -1 -i p\.mp4 -stream_loop -1 -i m\.mp4 /);
    assert.match(p, /\[2:a\]aresample=44100,atrim/);
});

test('nhạc nền: đổi tốc độ thì nhạc cắt theo độ dài đầu ra, không qua asetrate (TC-5)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const s = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 60}, opts: {tfAudio: true},
        music: 'm.mp4', rand: () => 0}).join(' '); // rand=0 → speed 0.98
    const outDur = (60 / 0.98).toFixed(3);
    assert.match(s, /\[0:a\]aresample=44100,asetrate=\d+,aresample=44100\[orig\]/);
    const bgm = /\[1:a\][^;]*\[bgm\]/.exec(s)[0];
    assert.ok(bgm.includes(`atrim=0:${outDur}`) && !bgm.includes('asetrate'), bgm);
    assert.match(s, new RegExp(`-t ${outDur} `));
});

test('nhạc nền: fade 1,5s, video ngắn thì mỗi fade bằng nửa độ dài (TC-6, TC-7)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const g = d => buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: d}, opts: {tfColor: true},
        music: 'm.mp4', rand: () => 0}).join(' ');
    assert.match(g(60), /afade=t=in:d=1\.5,afade=t=out:st=58\.5:d=1\.5\[bgm\]/);
    assert.match(g(2), /afade=t=in:d=1,afade=t=out:st=1:d=1\[bgm\]/);
});

test('nhạc nền: không có nhạc thì args như cũ; không hiệu ứng thì copy hình (TC-8, D-2)', async () => {
    const {buildArgs} = await import('../src/transform.js');
    const old = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 10}, opts: {tfColor: true},
        rand: () => 0});
    assert.deepEqual(buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 10}, opts: {tfColor: true},
        music: null, rand: () => 0}), old);
    assert.ok(!old.includes('-t') && !old.join(' ').includes('m.mp4'));
    assert.match(old.join(' '), /-filter_complex \[0:v\]split.*\[a\] -map \[v\] -map \[a\] .*-c:v libx264/);
    const c = buildArgs({input: 'a.mp4', output: 'o.mp4', main: {audio: true, duration: 10}, opts: {}, music: 'm.mp4'});
    const s = c.join(' ');
    assert.ok(!s.includes('split') && !s.includes('libx264'), s);
    assert.match(s, /-filter_complex \[0:a\]aresample=44100\[orig\];.*\[a\] -map 0:v -map \[a\] .*-c:v copy /);
});

test('nhạc nền: file không có audio hoặc không tồn tại → bỏ nhạc, log cảnh báo (TC-12)', async () => {
    const {probeMusic} = await import('../src/transform.js');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-')), 'm.mp4');
    fs.writeFileSync(file, '');
    const logs = [];
    assert.equal(await probeMusic('ff', file, l => logs.push(l), async () => ({audio: false, duration: 5})), null);
    assert.equal(await probeMusic('ff', file + '.x', l => logs.push(l), async () => ({audio: true, duration: 5})), null);
    assert.equal(logs.length, 2);
    assert.ok(logs.every(l => l.startsWith('⚠️')));
    assert.equal(await probeMusic('ff', file, null, async () => ({audio: true, duration: 5})), file);
    assert.equal(await probeMusic('ff', null), null);
});

test('ensureMusic: có cache thì không tải; chưa có tải đúng 1 lần; lỗi thì lần sau tải lại (TC-9, TC-10)', async () => {
    const {ensureMusic} = await import('../src/pipeline.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-'));
    const calls = [];
    let ok = false;
    const download = async (env, url, d, name) => {
        calls.push(url);
        if (!ok) return null;
        fs.writeFileSync(path.join(d, name), 'x');
        return path.join(d, name);
    };
    assert.equal(await ensureMusic({}, dir, {download}), null);
    ok = true;
    const f = await ensureMusic({}, dir, {download});
    assert.equal(f, path.join(dir, 'bgm_NstTz8iyl-c.mp4'));
    assert.equal(await ensureMusic({}, dir, {download}), f);
    assert.deepEqual(calls, Array(2).fill('https://www.youtube.com/watch?v=NstTz8iyl-c'));
});

test('B4 luôn gọi transformVideo kèm nhạc kể cả không hiệu ứng; không có nhạc và không hiệu ứng thì giữ file (TC-11, TC-10)',
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-'));
        const make = (music, cfg = {}) => {
            const p = new Pipeline({tiktokEnabled: true, dataDir: dir, ...cfg}, {ffmpeg: 'ff'});
            Object.assign(p, {running: true, videoDir: dir, subDir: path.join(dir, 'sub')});
            p.calls = [];
            p.io = {
                ensureMusic: async () => music,
                transformVideo: async (ff, input, opts) => {
                    p.calls.push(opts);
                    const output = input.replace(/\.mp4$/, '_tf.mp4');
                    fs.writeFileSync(output, 'x');
                    return {output};
                },
            };
            return p;
        };
        const input = () => {
            const f = path.join(dir, 'v1.mp4');
            fs.writeFileSync(f, 'x');
            return f;
        };
        let p = make('/m.mp4');
        assert.equal(await p.transform(input(), {id: 'v1'}), path.join(dir, 'v1_tf.mp4'));
        assert.equal(p.calls.length, 1);
        assert.equal(p.calls[0].musicPath, '/m.mp4');

        p = make(null);
        assert.equal(await p.transform(input(), {id: 'v1'}), path.join(dir, 'v1.mp4'));
        assert.equal(p.calls.length, 0);

        p = make(null, {tfColor: true});
        await p.transform(input(), {id: 'v1'});
        assert.equal(p.calls.length, 1);
        assert.equal(p.calls[0].musicPath, null);
    });

test('randomOpts: chọn ≥1 hiệu ứng trong các ô đã tick', async () => {
    const {randomOpts, tfTag} = await import('../src/transform.js');
    const off = {tfRotate: false, tfColor: true, tfFps: false, tfAudio: true};
    assert.equal(randomOpts(off), off); // tắt random → giữ nguyên
    const o = {...off, tfRandom: true};
    for (const r of [0, 0.3, 0.7, 0.999]) {
        const x = randomOpts(o, () => r);
        const tags = tfTag(x).split('-');
        assert.ok(tags.length >= 1 && tags.every(t => ['mau', 'pitch'].includes(t)), tfTag(x));
    }
    assert.equal(tfTag(randomOpts(o, () => 0)), 'mau-pitch'); // rand < 0.5 → lấy hết
    // không tick ô nào → random trong tất cả
    assert.equal(tfTag(randomOpts({tfRandom: true, reactionPath: 'package.json'}, () => 0)), 'xoay-mau-fps-pitch-pip');
    // không có reaction → không bao giờ chọn PiP
    assert.equal(tfTag(randomOpts({tfRandom: true}, () => 0)), 'xoay-mau-fps-pitch');
    assert.equal(tfTag(randomOpts({tfRandom: true, tfPip: true}, () => 0)), 'xoay-mau-fps-pitch');
});

test('shuffle: giữ đủ phần tử, đổi thứ tự theo rand, không sửa mảng gốc', () => {
    const src = ['a', 'b', 'c', 'd'];
    const out = shuffle(src, () => 0);
    assert.deepEqual(out, ['b', 'c', 'd', 'a']);
    assert.deepEqual([...out].sort(), src);
    assert.deepEqual(src, ['a', 'b', 'c', 'd']);
});

test('pickHumanSession: lo–hi phút, chừa 2 phút trước giờ đăng', () => {
    const M = 60_000, day = new Date(2026, 0, 1, 10, 0).getTime();
    assert.equal(pickHumanSession(day, day + 3 * M), null);
    assert.equal(pickHumanSession(day, day + 120 * M, [3, 12], () => 0), day + 3 * M);
    assert.equal(pickHumanSession(day, day + 120 * M, [3, 12], () => 1), day + 12 * M);
    assert.equal(pickHumanSession(day, day + 8 * M, [3, 12], () => 1), day + 6 * M);
    assert.equal(pickHumanSession(day, day + 120 * M, [5, 5], () => 0.7), day + 5 * M);
});

test('parseMinutes đọc "3-12" / "5", báo lỗi khi sai', () => {
    assert.deepEqual(parseMinutes('3-12'), [3, 12]);
    assert.deepEqual(parseMinutes(' 5 '), [5, 5]);
    for (const bad of ['', '12-3', 'abc', '0-5']) assert.throws(() => parseMinutes(bad));
});

test('crawlerFor chọn crawler theo host, nguồn lạ thì báo lỗi', () => {
    assert.equal(crawlerFor('https://www.pinterest.com/search/videos/?q=a').name, 'Pinterest');
    assert.equal(crawlerFor('https://vn.pinterest.com/pin/1/').name, 'Pinterest');
    assert.equal(crawlerFor('https://www.rednote.com/search_result?keyword=a').name, 'Xiaohongshu');
    assert.equal(crawlerFor('https://www.xiaohongshu.com/explore').name, 'Xiaohongshu');
    assert.throws(() => crawlerFor('https://www.youtube.com/watch?v=1'), /Chưa hỗ trợ/);
});

test('extractVideoUrl lấy data.items[0].note_card.video.media.stream.h264[0].master_url', () => {
    assert.equal(extractVideoUrl({data: {items: [{note_card: {video: {media: {stream: {h265: [{master_url: 'https://x/h5.mp4'}], h264: [{master_url: 'https://x/v.mp4'}]}}}}}]}}), 'https://x/v.mp4');
    assert.equal(extractVideoUrl({data: {items: [{note_card: {video: {media: {stream: {h264: [{master_url: 'https://x/h.mp4'}]}}}}}]}}), 'https://x/h.mp4');
    assert.equal(extractVideoUrl({data: {items: []}}), null);
});

// ---------- FEAT-003: comment link aff ----------
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-aff-'));
const btn = (href, title, name) => `<a class="MuiButtonBase-root MuiButton-root MuiButton-contained" tabindex="0"${href ? ` href="${href}"` : ''} aria-label="${title}">`
    + `<div class="mr-2"><img alt="link" src="x.webp"></div><div class="w-full"><div class="text-lg-normal">${title}</div>`
    + `${name ? `<div class="text-sm-normal">${name}</div>` : ''}</div><span class="MuiTouchRipple-root"></span></a>`;

test('TC-1 parseBeacons: mỗi nút → {link, name}', () => {
    const html = `<html><body><a href="https://beacons.ai/">logo</a>${btn('https://s.shopee.vn/9pfaSCmmvv', 'Súp Thưởng', 'Súp Thưởng Cho Mèo S2PET 15g')}`
        + `${btn('https://s.shopee.vn/a', 'Cát', 'Cát vệ sinh &amp; khử mùi')}${btn('https://s.shopee.vn/b', 'Pate', 'Pate mèo')}</body></html>`;
    assert.deepEqual(parseBeacons(html), [
        {link: 'https://s.shopee.vn/9pfaSCmmvv', name: 'Súp Thưởng Cho Mèo S2PET 15g'},
        {link: 'https://s.shopee.vn/a', name: 'Cát vệ sinh & khử mùi'},
        {link: 'https://s.shopee.vn/b', name: 'Pate mèo'},
    ]);
});

test('TC-2 parseBeacons: bỏ nút thiếu name/href, bỏ trùng link', () => {
    const html = btn('https://s.shopee.vn/a', 'A', '') + btn('', 'B', 'Tên B') + btn('https://s.shopee.vn/c', 'C', 'Tên C')
        + btn('https://s.shopee.vn/c', 'C2', 'Tên C lặp');
    assert.deepEqual(parseBeacons(html), [{link: 'https://s.shopee.vn/c', name: 'Tên C'}]);
    assert.deepEqual(parseBeacons(''), []);
});

test('TC-3/TC-5 needRefresh: <24h false, >24h / không có file / file hỏng true', async () => {
    const file = path.join(tmpDir(), 'link.update');
    const now = Date.now(), H = 3_600_000;
    assert.equal(needRefresh(file, now), true);
    const write = (ago, items = [{link: 'L', name: 'N'}]) => fs.writeFileSync(file, JSON.stringify({updatedAt: new Date(now - ago).toISOString(), items}));
    write(23 * H);
    assert.equal(needRefresh(file, now), false);
    write(25 * H);
    assert.equal(needRefresh(file, now), true);
    write(H, []);
    assert.equal(needRefresh(file, now), true);
    fs.writeFileSync(file, '{hỏng');
    assert.equal(needRefresh(file, now), true);
    assert.deepEqual(await loadLinks({dataDir: path.dirname(file)}), []);
});

test('TC-4 refreshLinks: lỗi hoặc 0 link → giữ file cũ; có link → ghi file', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'link.update');
    const old = JSON.stringify({updatedAt: '2020-01-01T00:00:00.000Z', items: [{link: 'old', name: 'cũ'}]});
    fs.writeFileSync(file, old);
    const ctx = (content, gotoErr) => ({newPage: async () => ({
        goto: async () => { if (gotoErr) throw new Error(gotoErr); },
        waitForSelector: async () => {}, content: async () => content, close: async () => {},
    })});
    assert.equal(await refreshLinks(ctx('', 'timeout'), dir), null);
    assert.equal(await refreshLinks(ctx('<html>trống</html>'), dir), null);
    assert.equal(fs.readFileSync(file, 'utf8'), old);
    const items = await refreshLinks(ctx(btn('https://s.shopee.vn/x', 'X', 'Tên X')), dir);
    assert.deepEqual(items, [{link: 'https://s.shopee.vn/x', name: 'Tên X'}]);
    assert.deepEqual(await loadLinks({dataDir: dir}), items);
    assert.equal(needRefresh(file), false);
});

const ids = n => Array.from({length: n}, (_, i) => `r${i + 1}`);
const P = (...links) => links.map(l => ({link: l, name: `SP ${l}`}));

test('TC-6 pickReels: 30 reel, N=5 → ~70% từ 10 reel đầu, không trùng', () => {
    for (const r of [0, 0.5, 0.99]) {
        const out = pickReels(ids(30), 5, {}, P('A'), 0.7, 10, () => r);
        assert.equal(new Set(out).size, 5);
        const fresh = out.filter(id => ids(10).includes(id)).length;
        assert.ok(fresh >= 3 && fresh <= 4, `mới ${fresh}`);
    }
});

test('TC-7 pickReels: nhóm thiếu thì bù từ nhóm kia', () => {
    const out = pickReels(ids(12), 10, {}, P('A'));
    assert.equal(new Set(out).size, 10);
    assert.ok(out.includes('r11') && out.includes('r12'));
    // nhóm mới chỉ còn r1 khả dụng → bù từ nhóm cũ
    const history = Object.fromEntries(ids(10).slice(1).map(id => [id, ['A']]));
    const out2 = pickReels(ids(30), 5, history, P('A'));
    assert.equal(out2.length, 5);
    assert.ok(out2.includes('r1') && out2.filter(id => !ids(10).includes(id)).length === 4);
});

test('TC-8 pickReels: N lớn hơn số reel khả dụng → chỉ chọn số khả dụng; 0 reel → rỗng', () => {
    assert.deepEqual(pickReels(['a', 'b'], 5, {}, P('A')).sort(), ['a', 'b']);
    assert.deepEqual(pickReels([], 5, {}, P('A')), []);
    assert.deepEqual(pickReels(['a'], 5, {}, []), []);
});

test('TC-9 parseCount: sai → 2-5, đảo khoảng, số đơn', () => {
    assert.deepEqual(parseCount('abc'), [2, 5]);
    assert.deepEqual(parseCount(''), [2, 5]);
    assert.deepEqual(parseCount('0-3'), [2, 5]);
    assert.deepEqual(parseCount('5-2'), [2, 5]);
    assert.deepEqual(parseCount(' 3 '), [3, 3]);
    assert.deepEqual(parseCount('2-5'), [2, 5]);
});

test('TC-10 collectReels: cuộn tối đa 3 lần, đủ reel thì dừng sớm, bỏ trùng', async () => {
    const fake = () => {
        const page = {scrolls: 0, mouse: {wheel: async () => { page.scrolls++; }}};
        page.$$eval = async () => [...Array.from({length: (page.scrolls + 1) * 2}, (_, i) => `/reel/${i + 1}/?s=tab`), '/reel/1', '/photo/9'];
        return page;
    };
    const p1 = fake();
    assert.deepEqual(await collectReels(p1, 100, 3, 0), ['1', '2', '3', '4', '5', '6', '7', '8']);
    assert.equal(p1.scrolls, 3);
    const p2 = fake();
    assert.equal((await collectReels(p2, 4, 3, 0)).length, 4);
    assert.equal(p2.scrolls, 1);
});

test('TC-11/TC-12 pickProduct + reel khả dụng theo lịch sử reel–SP', () => {
    assert.deepEqual(pickProduct('X', P('A', 'B'), {X: ['A']}), P('B')[0]);
    assert.equal(pickProduct('X', P('A', 'B'), {X: ['A', 'B']}), null);
    assert.deepEqual(pickReels(['X', 'Y'], 2, {X: ['A', 'B']}, P('A', 'B')), ['Y']);
});

test('TC-13 pickProduct: cùng lượt ưu tiên SP khác nhau', () => {
    const used = new Set();
    const got = ['r1', 'r2', 'r3'].map(id => {
        const p = pickProduct(id, P('A', 'B', 'C'), {}, used, () => 0);
        used.add(p.link);
        return p.link;
    });
    assert.deepEqual(got, ['A', 'B', 'C']);
});

test('TC-14 buildComment: mẫu {name} 👉 {link}, thiếu {link} thì nối cuối', () => {
    const item = {link: 'https://s.shopee.vn/x', name: 'Súp $& mèo'};
    assert.equal(buildComment('{name} 👉 {link}', item), 'Súp $& mèo 👉 https://s.shopee.vn/x');
    assert.equal(buildComment('', item), 'Súp $& mèo 👉 https://s.shopee.vn/x');
    assert.equal(buildComment('Mua {name}', item), 'Mua Súp $& mèo https://s.shopee.vn/x');
});

const fakeCtx = () => {
    const ctx = {opened: 0, newPage: async () => {
        ctx.opened++;
        return {goto: async () => {}, url: () => 'https://www.facebook.com/x', close: async () => {}, keyboard: {press: async () => {}}};
    }};
    return ctx;
};
const runCfg = dataDir => ({dataDir, fbProfileUrl: 'https://www.facebook.com/x', fbCommentCount: '4', fbCommentTemplate: '{name} 👉 {link}'});

test('TC-15 lịch sử: file hỏng → rỗng; comment OK → ghi {reelId: [link]}', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'commented_reels.json'), '[hỏng');
    assert.deepEqual(loadHistory(dir), {});
    const texts = [];
    await commentReels(fakeCtx(), {...runCfg(dir), fbCommentCount: '1'}, P('A'), {
        collect: async () => ['111'], comment: async (_, id, text) => texts.push(text), wait: async () => {}, stepMs: 0,
    });
    assert.deepEqual(texts, ['SP A 👉 A']);
    assert.deepEqual(loadHistory(dir), {111: ['A']});
    saveHistory(dir, {1: ['x']});
    assert.deepEqual(loadHistory(dir), {1: ['x']});
});

test('TC-16 reel lỗi → bỏ qua, các reel sau vẫn chạy, 1 tin Telegram nêu reel lỗi', async () => {
    const dir = tmpDir(), called = [], msgs = [];
    const res = await commentReels(fakeCtx(), runCfg(dir), P('A', 'B', 'C', 'D'), {
        collect: async () => ['1', '2', '3', '4'],
        comment: async (_, id) => { called.push(id); if (id === '2') throw new Error('không thấy ô bình luận'); },
        notify: async t => msgs.push(t), wait: async () => {}, stepMs: 0,
    });
    assert.deepEqual(called.sort(), ['1', '2', '3', '4']);
    assert.deepEqual(res.done.sort(), ['1', '3', '4']);
    assert.ok(!('2' in loadHistory(dir)));
    assert.equal(msgs.length, 1);
    assert.match(msgs[0], /Reel 2: không thấy ô bình luận/);
});

test('TC-17 không lỗi → không gửi Telegram', async () => {
    const msgs = [];
    const res = await commentReels(fakeCtx(), runCfg(tmpDir()), P('A', 'B'), {
        collect: async () => ['1', '2'], comment: async () => {}, notify: async t => msgs.push(t), wait: async () => {}, stepMs: 0,
    });
    assert.equal(res.done.length, 2);
    assert.equal(msgs.length, 0);
});

test('TC-18 link.update rỗng → không mở trang / reel nào', async () => {
    const ctx = fakeCtx();
    let commented = 0;
    const res = await commentReels(ctx, runCfg(tmpDir()), [], {comment: async () => commented++, stepMs: 0});
    assert.deepEqual(res, {done: [], failed: []});
    assert.equal(ctx.opened, 0);
    assert.equal(commented, 0);
});

// FEAT-029 BUG-01: giờ comment chọn ở "Lịch tổng trong ngày" → bật comment không còn đòi khung giờ riêng
test('TC-19 lịch comment: tắt → không lên lượt comment; bật mà chưa có giờ comment → không lỗi', () => {
    const base = {scheduleEnabled: false, humanEnabled: false, fbEnabled: true, fbCommentTimes: ''};
    assert.equal(new Pipeline({...base, fbCommentEnabled: false}, {}).commentOn, false);
    assert.equal(new Pipeline({...base, fbCommentEnabled: true}, {}).commentOn, true);
});
