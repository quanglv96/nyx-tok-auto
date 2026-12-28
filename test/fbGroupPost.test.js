import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {register} from 'node:module';
import {keepWaiting, Pipeline} from '../src/pipeline.js';
import {bus} from '../src/logger.js';
import {groupRun, loadPost, checkGroupConfig, groupGap, runRound, exclusiveRound, testRound, stopTestRound, GroupScheduler} from '../src/fbGroupPost.js';
import {runJob} from '../src/jobQueue.js';
import {setDayConfig} from '../src/dayPlan.js';

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
// Việc khác đang giữ hàng đợi chung (FEAT-029 BR-7) cho tới khi gọi release()
const holdQueue = () => {
    let release;
    const done = runJob('Đăng video', () => new Promise(r => { release = r; }));
    return {done, release: () => release()};
};

const PAGE_URL = 'https://www.facebook.com/profile.php?id=1';
const groupsOf = n => Array.from({length: n}, (_, i) => `https://www.facebook.com/groups/g${i + 1}`);

function postDir({text = 'Xin chào\nBài test', images = ['b.jpg', 'a.png']} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbgroup-'));
    const imgDir = path.join(dir, 'img');
    fs.mkdirSync(imgDir);
    for (const name of images) fs.writeFileSync(path.join(imgDir, name), 'x');
    fs.writeFileSync(path.join(dir, 'post.txt'), text);
    return {textFile: path.join(dir, 'post.txt'), imageDir: imgDir};
}

const cfgOf = (n, extra = {}) => {
    const {textFile, imageDir} = postDir();
    return {fbGroupUrls: groupsOf(n).join('\n'), fbGroupPageUrl: PAGE_URL, fbGroupTextFile: textFile, fbGroupImageDir: imageDir,
        fbGroupTimes: '08:00-09:00, 20:00-21:00', dataDir: path.dirname(textFile), ...extra};
};

// Page Playwright giả: ghi lại URL đã mở; group trong failOn không có ô viết bài; failGoto ném lỗi khi mở URL đó
function fakePage({failOn = [], failGoto = ''} = {}) {
    let url = '';
    const calls = {goto: [], typed: [], files: []};
    const el = {click: async () => {}, getAttribute: async () => null, setInputFiles: async f => calls.files.push(f)};
    return {
        calls,
        goto: async u => {
            if (u === failGoto) throw new Error('net::ERR_FAILED');
            url = u;
            calls.goto.push(u);
        },
        url: () => url,
        waitForTimeout: async () => {},
        waitForNavigation: async () => {},
        $: async sel => (sel.includes('Chuyển ngay') ? null : el),
        waitForSelector: async sel => (failOn.includes(url) && sel.includes('Bạn viết') ? Promise.reject(new Error('timeout')) : el),
        keyboard: {type: async t => calls.typed.push(t)},
    };
}
const fakeCtx = page => ({closed: false, pages: () => [page], newPage: async () => page, async close() { this.closed = true; }});
const groupGotos = page => page.calls.goto.filter(u => u !== PAGE_URL);

test('loadPost: lấy nội dung và đúng các ảnh, bỏ file không phải ảnh (TC-2)', () => {
    const {textFile, imageDir} = postDir({images: ['2.jpg', '10.webp', 'ghi-chu.txt', '1.PNG']});
    const post = loadPost(textFile, imageDir);
    assert.equal(post.content, 'Xin chào\nBài test');
    assert.deepEqual(post.images.map(f => path.basename(f)), ['1.PNG', '2.jpg', '10.webp']);
});

test('loadPost: file text rỗng / chỉ khoảng trắng → lỗi nội dung trống (TC-3)', () => {
    for (const text of ['', '  \n\t ']) {
        const {textFile, imageDir} = postDir({text});
        assert.throws(() => loadPost(textFile, imageDir), /Nội dung trống/);
    }
    assert.throws(() => loadPost('', postDir().imageDir), /Chưa chọn file/);
});

test('loadPost: thư mục ảnh không tồn tại hoặc không có ảnh → lỗi (TC-4)', () => {
    const {textFile} = postDir();
    assert.throws(() => loadPost(textFile, path.join(os.tmpdir(), 'khong-co-thu-muc-nay-021')), /Không mở được thư mục ảnh/);
    const empty = postDir({images: ['a.txt']});
    assert.throws(() => loadPost(empty.textFile, empty.imageDir), /không có ảnh/);
});

test('checkGroupConfig: thiếu group / link Page → báo đủ mục thiếu (TC-5); FEAT-029: giờ đăng ở bảng tổng, không kiểm khung giờ', () => {
    assert.doesNotThrow(() => checkGroupConfig(cfgOf(2, {fbGroupTimes: ''})));
    assert.throws(() => checkGroupConfig(cfgOf(2, {fbGroupUrls: '  '})), /chưa có danh sách group$/);
    assert.throws(() => checkGroupConfig(cfgOf(2, {fbGroupPageUrl: ''})), /chưa có link quản trị Page$/);
    assert.throws(() => checkGroupConfig(cfgOf(2, {fbGroupTimes: '', fbGroupUrls: '', fbGroupPageUrl: ''})),
        /chưa có danh sách group, link quản trị Page$/);
    assert.throws(() => checkGroupConfig(cfgOf(2, {fbGroupTextFile: ''})), /Chưa chọn file/);
});

test('runRound: 12 group → chỉ 10 group đầu đúng thứ tự, mỗi group gõ bài và gắn mọi ảnh (TC-6)', async () => {
    const page = fakePage();
    const cfg = cfgOf(12);
    const res = await runRound(fakeCtx(page), cfg, {sleep: async () => {}, browse: async () => {}});
    assert.deepEqual(groupGotos(page), groupsOf(10));
    assert.equal(page.calls.goto[0], PAGE_URL); // chuyển Page trước khi đăng
    assert.equal(page.calls.typed.length, 10);
    assert.ok(page.calls.files.every(f => f.length === 2));
    assert.deepEqual(res, {ok: 10, fail: 0});
});

// Đồng hồ giả: sleep tua giờ; browse ghi phiên lướt rồi (mặc định) lướt đủ tới until
function fakeClock(page, browseImpl) {
    const clock = {t: 0, sleeps: [], sessions: []};
    clock.deps = {
        now: () => clock.t,
        sleep: async ms => { clock.sleeps.push(ms); clock.t += ms; },
        browse: async (ctx, site, until, isRunning, likeRate) => {
            clock.sessions.push({site, ms: until - clock.t, likeRate, posted: groupGotos(page).length});
            if (browseImpl) return browseImpl(until);
            clock.t = until;
        },
    };
    return clock;
}

test('runRound: 3 group → đúng 2 phiên lướt facebook bằng tab đăng, không lướt sau group cuối (TC-7)', async () => {
    const page = fakePage();
    const c = fakeClock(page);
    const res = await runRound(fakeCtx(page), cfgOf(3, {humanMinutes: '3-12', humanLikeRate: 20}), {...c.deps, rand: () => 0.5});
    assert.deepEqual(res, {ok: 3, fail: 0});
    assert.deepEqual(c.sessions.map(s => [s.site, s.posted, s.likeRate, s.ms]),
        [['facebook', 1, 20, 2 * 60_000], ['facebook', 2, 20, 2 * 60_000]]);
    assert.deepEqual(c.sleeps, []); // lướt đủ giờ → không chờ thêm
});

test('runRound: 1 group → đăng 1 lần, không lướt, không chờ (TC-8)', async () => {
    const page = fakePage();
    const c = fakeClock(page);
    await runRound(fakeCtx(page), cfgOf(1, {humanMinutes: '3-12'}), c.deps);
    assert.equal(groupGotos(page).length, 1);
    assert.deepEqual(c.sessions, []);
    assert.deepEqual(c.sleeps, []);
});

// BUG-006: nghỉ giữa 2 group luôn lướt 1–3 phút, không lấy thời lượng lướt tab video (humanMinutes)
const inGap = ms => ms >= 60_000 && ms <= 3 * 60_000;

test('groupGap: tab video lướt "3-12" → nghỉ giữa 2 group 1–3 phút, có lướt (BUG-006 TC-1, TC-2)', () => {
    assert.deepEqual(groupGap({humanMinutes: '3-12'}, () => 0), {ms: 60_000, browse: true});
    for (const r of [0.5, 0.99, 0.9999]) {
        const gap = groupGap({humanMinutes: '3-12'}, () => r);
        assert.equal(gap.browse, true);
        assert.ok(inGap(gap.ms), `${gap.ms}`);
    }
});

test('groupGap: thời lượng lướt tab video trống/sai dạng → vẫn lướt 1–3 phút, không lỗi (BUG-006 TC-3)', () => {
    for (const humanMinutes of ['', 'abc', '12-3', '30', undefined]) {
        for (const r of [0, 0.9999]) {
            const gap = groupGap({humanMinutes}, () => r);
            assert.equal(gap.browse, true);
            assert.ok(inGap(gap.ms), `${humanMinutes}: ${gap.ms}`);
        }
    }
});

test('runRound: 3 group, tab video lướt "3-12" → 2 phiên lướt, mỗi phiên kết thúc trong 1–3 phút (BUG-006 TC-4)', async () => {
    for (const r of [0, 0.99]) {
        const page = fakePage();
        const c = fakeClock(page);
        const res = await runRound(fakeCtx(page), cfgOf(3, {humanMinutes: '3-12'}), {...c.deps, rand: () => r});
        assert.deepEqual(res, {ok: 3, fail: 0});
        assert.equal(c.sessions.length, 2);
        assert.ok(c.sessions.every(s => inGap(s.ms)), `${c.sessions.map(s => s.ms)}`);
    }
});

test('runRound: phiên lướt ném lỗi hoặc về sớm → chờ nốt thời lượng rồi mới đăng group kế, không tính lỗi (TC-25, BUG-006 TC-5)', async () => {
    const cfg = cfgOf(2, {humanMinutes: '10'});
    const page1 = fakePage();
    const c1 = fakeClock(page1, async () => { throw new Error('newPage lỗi'); });
    assert.deepEqual(await runRound(fakeCtx(page1), cfg, {...c1.deps, rand: () => 0.5}), {ok: 2, fail: 0});
    assert.deepEqual(c1.sleeps, [2 * 60_000]);
    const page2 = fakePage();
    const c2 = fakeClock(page2, async until => { c2.t = until - 60_000; });
    assert.deepEqual(await runRound(fakeCtx(page2), cfg, {...c2.deps, rand: () => 0.5}), {ok: 2, fail: 0});
    assert.deepEqual(c2.sleeps, [60_000]);
});

test('runRound: Dừng giữa phiên lướt → ngắt ngay, không chờ nốt, không đăng group kế (TC-26)', async () => {
    const page = fakePage();
    let running = true;
    const c = fakeClock(page, async () => { running = false; });
    await runRound(fakeCtx(page), cfgOf(3, {humanMinutes: '3-12'}), {...c.deps, isRunning: () => running});
    assert.deepEqual(groupGotos(page), groupsOf(1));
    assert.equal(c.sessions.length, 1);
    assert.deepEqual(c.sleeps, []);
});

test('runRound: group 2 lỗi → group 3 vẫn đăng, Telegram "2 thành công, 1 lỗi" (TC-9)', async () => {
    const page = fakePage({failOn: [groupsOf(3)[1]]});
    const msgs = [];
    const res = await runRound(fakeCtx(page), cfgOf(3), {sleep: async () => {}, browse: async () => {}, notify: async t => msgs.push(t)});
    assert.deepEqual(groupGotos(page), groupsOf(3));
    assert.equal(page.calls.typed.length, 2);
    assert.deepEqual(res, {ok: 2, fail: 1});
    assert.equal(msgs.length, 1);
    assert.match(msgs[0], /2 thành công, 1 lỗi/);
    assert.match(msgs[0], /g2: Không thấy ô viết bài/);
});

test('runRound: chuyển Page lỗi hoặc thiếu link → không đăng group nào, Telegram báo bỏ lượt (TC-10)', async () => {
    for (const [cfg, page] of [[cfgOf(3), fakePage({failGoto: PAGE_URL})], [cfgOf(3, {fbGroupPageUrl: ''}), fakePage()]]) {
        const msgs = [];
        const res = await runRound(fakeCtx(page), cfg, {sleep: async () => {}, notify: async t => msgs.push(t)});
        assert.deepEqual(groupGotos(page), []);
        assert.ok(res.skipped);
        assert.match(msgs[0], /bỏ lượt/);
    }
});

test('runRound: Dừng sau group 1 → không mở group 2 (TC-16)', async () => {
    const page = fakePage();
    let running = true;
    await runRound(fakeCtx(page), cfgOf(3), {isRunning: () => running, browse: async () => {}, sleep: async () => { running = false; }});
    assert.deepEqual(groupGotos(page), groupsOf(1));
});

test('GroupScheduler: mở app sau khung 1 → chỉ hẹn khung 2, giờ hẹn nằm trong khung (TC-11, TC-12)', () => {
    const at = (h, m) => new Date(2026, 11, 16, h, m).getTime();
    const late = new GroupScheduler(cfgOf(2), {now: () => at(10, 0), rand: () => 0.5});
    assert.deepEqual(late.nextPlan().map(s => s.start), [at(20, 0)]);
    for (const r of [0, 0.5, 0.9999]) {
        const plan = new GroupScheduler(cfgOf(2), {now: () => at(7, 0), rand: () => r}).nextPlan();
        assert.equal(plan.length, 2);
        assert.ok(plan.every(s => s.at >= s.start && s.at <= s.end));
    }
});

test('GroupScheduler: cấu hình thiếu → không tạo được lịch (AC-5)', () => {
    assert.throws(() => new GroupScheduler(cfgOf(2, {fbGroupUrls: ''})), /danh sách group/);
});

test('GroupScheduler: Dừng lúc đang chờ lượt → thoát ngay, không chạy lượt nào (AC-10)', async () => {
    let opened = 0;
    const s = new GroupScheduler(cfgOf(2, {fbGroupTimes: '23:59'}), {now: () => new Date(2026, 11, 16, 0, 0).getTime(),
        openCtx: async () => { opened++; return fakeCtx(fakePage()); }});
    const done = s.start();
    await new Promise(r => setTimeout(r, 20));
    s.stop();
    await done;
    assert.equal(s.running, false);
    assert.equal(opened, 0);
});

// BUG-01: chạy lịch group với đồng hồ giả; onPlan(list, i, s) gọi mỗi lần phát groupPlan (đổi giờ / Dừng ngay trong đó)
async function runGroupPlan(cfg, t0, onPlan, preset = []) {
    groupRun.busy = false;
    let t = t0;
    const s = new GroupScheduler(cfg, {now: () => t, rand: () => 0.5, openCtx: async () => { throw new Error('không mở được Chrome'); }});
    s.plan = preset;
    const emits = [];
    const listener = list => {
        emits.push(list);
        const next = onPlan(list, emits.length - 1, s);
        if (next) t = next;
    };
    bus.on('groupPlan', listener);
    try {
        await s.start();
    } finally {
        bus.off('groupPlan', listener);
    }
    return emits;
}
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

test('GroupScheduler: Bắt đầu 2 khung → phát lịch 2 lượt pending đúng giờ hẹn; Dừng → bỏ lượt chưa chạy (TC-36, TC-38)', async () => {
    const cfg = cfgOf(2);
    const expected = new GroupScheduler(cfg, {now: () => at(16, 7), rand: () => 0.5}).nextPlan().map(p => p.at);
    const emits = await runGroupPlan(cfg, at(16, 7), (_, i, s) => i === 0 && s.stop());
    assert.deepEqual(emits[0].map(e => [e.at, e.status, e.text]), expected.map(a => [a, 'pending', 'Đăng group Facebook']));
    assert.deepEqual(emits.at(-1), []);
});

test('GroupScheduler: lượt 1 chạy xong (kể cả lỗi) → mục 1 done, mục 2 pending; Dừng → còn mục done (TC-37, TC-38)', async () => {
    const emits = await runGroupPlan(cfgOf(2), at(16, 7), (list, i, s) => {
        if (i === 0) return list[0].at;
        s.stop();
    });
    assert.deepEqual(emits[1].map(e => e.status), ['done', 'pending']);
    assert.deepEqual(emits.at(-1).map(e => e.status), ['done']);
    assert.equal(emits.at(-1)[0].at, emits[0][0].at);
});

test('GroupScheduler: hết giờ hôm nay → không lỗi, chờ 00:00 rồi lên ngày mới; chỉ giữ mục hôm nay (FEAT-029 TC-8, TC-9)', async () => {
    const emits = await runGroupPlan(cfgOf(1, {fbGroupTimes: '08:00-09:00'}), at(16, 7), (list, i, s) => {
        if (i === 0) return list.at(-1).at; // tới lượt 08:xx
        if (i === 2) return at(17, 0); // hết giờ hôm nay → đồng hồ qua 00:00
        if (i === 3) s.stop();
    });
    assert.deepEqual(emits[0].map(e => e.status), ['pending']);
    assert.deepEqual(emits[2].map(e => e.status), ['done']); // hết giờ: không có mục ngày mai
    assert.equal(emits[3].length, 1); // sang ngày mới: bỏ mục hôm qua, lên giờ 08 hôm nay
    assert.ok(emits[3][0].at >= at(17, 8) && emits[3][0].at < at(17, 9));
    assert.equal(emits[3][0].status, 'pending');
});

test('GroupScheduler: lượt bị việc khác giữ hàng đợi tới qua 00:00 → bỏ, không đăng (FEAT-029 TC-15, AC-8)', async () => {
    let t = at(16, 23);
    let opened = 0;
    const s = new GroupScheduler(cfgOf(1, {fbGroupTimes: '23:00'}), {now: () => t, rand: () => 0,
        openCtx: async () => { opened++; throw new Error('không mở được Chrome'); }});
    const emits = [];
    const listener = list => {
        emits.push(list.map(e => e.status));
        if (list.some(e => e.status === 'skip')) s.stop();
    };
    const busy = holdQueue();
    bus.on('groupPlan', listener);
    const run = s.start();
    try {
        await flush();
        assert.equal(opened, 0);
        t = at(17, 0, 10);
    } finally {
        busy.release();
    }
    await busy.done;
    await run;
    bus.off('groupPlan', listener);
    assert.ok(emits.some(list => list[0] === 'skip'));
    assert.equal(opened, 0);
});

test('exclusiveRound: tới lượt đã qua ngày → không mở Chrome (FEAT-029 TC-15); chưa qua ngày → đăng', async () => {
    let opened = 0;
    const openCtx = async () => { opened++; throw new Error('không mở được Chrome'); };
    assert.deepEqual(await exclusiveRound(cfgOf(1), {openCtx, deadline: at(17, 0), now: () => at(17, 0, 10)}), {expired: true});
    assert.equal(opened, 0);
    await exclusiveRound(cfgOf(1), {openCtx, deadline: at(17, 0), now: () => at(16, 23, 50)});
    assert.equal(opened, 1);
});

test('exclusiveRound: việc khác đang giữ hàng đợi chung → chưa đăng group; việc đó xong → đăng ngay (FEAT-029 TC-11)', async () => {
    let opened = 0;
    const busy = holdQueue();
    const round = exclusiveRound(cfgOf(1), {openCtx: async () => { opened++; throw new Error('x'); }});
    try {
        await flush();
        assert.equal(opened, 0);
    } finally {
        busy.release();
    }
    await Promise.all([busy.done, round]);
    assert.equal(opened, 1);
});

test('BUG-007 TC-8, TC-11, AC-3 lịch group: đang đăng dở mà đổi giờ sau → phát lịch mới ngay; đã Dừng → không phát nữa', async () => {
    const cfg = cfgOf(1, {dayHours: '9=group,16=group'});
    let fail;
    const s = new GroupScheduler(cfg, {now: () => at(16, 9), rand: () => 0, openCtx: () => new Promise((_, reject) => { fail = reject; })});
    const emits = [];
    const listener = list => emits.push(list.map(e => [new Date(e.at).getHours(), e.status]));
    bus.on('groupPlan', listener);
    const run = s.start();
    try {
        await flush();
        assert.ok(fail, 'đang đăng dở');
        setDayConfig({...cfg, dayHours: '9=group,16=tiktok,18=group'});
        assert.deepEqual(emits.at(-1), [[9, 'pending'], [18, 'pending']]);
        assert.equal(s.running, true);
        s.stop();
        fail(new Error('dừng test'));
        await run;
        const count = emits.length;
        setDayConfig({...cfg, dayHours: '20=group'});
        assert.equal(emits.length, count);
    } finally {
        s.stop();
        fail?.(new Error('dừng test'));
        await run;
        bus.off('groupPlan', listener);
        setDayConfig(null);
    }
});

test('keepWaiting: tới mốc / Dừng / đổi lịch thì thôi chờ; FEAT-029: không còn chờ cờ group riêng', () => {
    const p = {running: true, replanned: false};
    assert.equal(keepWaiting(p, 1000, 5000), false);
    assert.equal(keepWaiting({...p, running: false}, 9000, 5000), false);
    assert.equal(keepWaiting(p, 9000, 5000), true);
    assert.equal(keepWaiting({...p, replanned: true}, 9000, 5000), false);
});

test('Pipeline FEAT-029 T-33: không còn cờ chờ group riêng (waitGroup / waiting), xếp lượt qua hàng đợi chung', async () => {
    const p = new Pipeline({tiktokEnabled: true, delayMinutes: 0}, {});
    assert.equal(p.scheduled, false);
    assert.equal(p.waitGroup, undefined);
    assert.ok(!('waiting' in p));
});

// config.js import electron: thay bằng stub có app.getPath trỏ vào thư mục tạm
const electronStub = 'export const app = {getPath: n => globalThis.__electronPaths[n]};';
const hooks = `export async function resolve(s, c, next) {
    return s === 'electron' ? {shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(electronStub)})} : next(s, c);
}`;

test('loadConfig: .env cũ chưa có khoá group → khoá group mặc định rỗng, khoá cũ giữ; lưu thêm 5 khoá (TC-1)', async () => {
    register('data:text/javascript,' + encodeURIComponent(hooks));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbgroup-cfg-'));
    globalThis.__electronPaths = {userData: path.join(tmp, 'user'), documents: tmp};
    fs.mkdirSync(path.join(tmp, 'user'));
    const dataDir = path.join(tmp, 'NTT Auto');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, '.env'), 'TELEGRAM_ADMIN="admin1"\nDELAY_MINUTES=7\n');
    const {loadConfig, saveConfig} = await import('../src/config.js');
    const cfg = loadConfig();
    assert.equal(cfg.telegramAdmin, 'admin1');
    assert.equal(cfg.delayMinutes, 7);
    for (const k of ['fbGroupTimes', 'fbGroupUrls', 'fbGroupPageUrl', 'fbGroupTextFile', 'fbGroupImageDir']) assert.equal(cfg[k], '', k);
    saveConfig({fbGroupUrls: groupsOf(2).join('\n')});
    const env = fs.readFileSync(path.join(dataDir, '.env'), 'utf8');
    assert.match(env, /^TELEGRAM_ADMIN="admin1"$/m);
    for (const k of ['FB_GROUP_TIMES', 'FB_GROUP_URLS', 'FB_GROUP_PAGE_URL', 'FB_GROUP_TEXT_FILE', 'FB_GROUP_IMAGE_DIR']) assert.match(env, new RegExp(`^${k}=`, 'm'));
    assert.equal(loadConfig().fbGroupUrls, groupsOf(2).join('\n'));
});

test('autoRunTabs: chỉ tab được bật tự chạy, thứ tự video → group (TC-27, TC-28)', async () => {
    register('data:text/javascript,' + encodeURIComponent(hooks));
    const {autoRunTabs} = await import('../src/config.js');
    assert.deepEqual(autoRunTabs({autoRun: false, fbGroupAutoRun: true}), ['fbgroup']);
    assert.deepEqual(autoRunTabs({autoRun: true, fbGroupAutoRun: true}), ['video', 'fbgroup']);
    assert.deepEqual(autoRunTabs({autoRun: false, fbGroupAutoRun: false}), []);
});

test('autoRunTabs: .env cũ có AUTO_RUN=true, chưa có khoá mới → chỉ tab video như trước (TC-29)', async () => {
    register('data:text/javascript,' + encodeURIComponent(hooks));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbgroup-auto-'));
    globalThis.__electronPaths = {userData: path.join(tmp, 'user'), documents: tmp};
    fs.mkdirSync(path.join(tmp, 'user'));
    fs.mkdirSync(path.join(tmp, 'NTT Auto'));
    fs.writeFileSync(path.join(tmp, 'NTT Auto', '.env'), 'AUTO_RUN=true\n');
    const {loadConfig, autoRunTabs} = await import('../src/config.js');
    const cfg = loadConfig();
    assert.equal(cfg.fbGroupAutoRun, false);
    assert.deepEqual(autoRunTabs(cfg), ['video']);
});

test('FEAT-024 TC-42 autoRunTabs: tick tự chạy TikTok → có tab tiktok sau video, group; bỏ tick → không', async () => {
    register('data:text/javascript,' + encodeURIComponent(hooks));
    const {autoRunTabs} = await import('../src/config.js');
    assert.deepEqual(autoRunTabs({douyinAutoRun: true}), ['tiktok']);
    assert.deepEqual(autoRunTabs({autoRun: true, fbGroupAutoRun: true, douyinAutoRun: true}), ['video', 'fbgroup', 'tiktok']);
    assert.deepEqual(autoRunTabs({autoRun: true, douyinAutoRun: false}), ['video']);
});

test('FEAT-024 TC-23 .env cũ có kênh, từ khoá và DOUYIN_ENABLED → giữ kênh, từ khoá; khoá bỏ không gây lỗi', async () => {
    register('data:text/javascript,' + encodeURIComponent(hooks));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-cfg-'));
    globalThis.__electronPaths = {userData: path.join(tmp, 'user'), documents: tmp};
    fs.mkdirSync(path.join(tmp, 'user'));
    const envFile = path.join(tmp, 'NTT Auto', '.env');
    fs.mkdirSync(path.dirname(envFile));
    fs.writeFileSync(envFile, 'DOUYIN_ENABLED=true\nDOUYIN_CHANNELS="https://www.douyin.com/user/A\\nhttps://www.douyin.com/user/B"\nDOUYIN_KEYWORDS="k1\\nk2"\n');
    const {loadConfig, saveConfig} = await import('../src/config.js');
    saveConfig({douyinTimes: '08:00-09:00'});
    const cfg = loadConfig();
    assert.equal(cfg.douyinChannels, 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/B');
    assert.equal(cfg.douyinKeywords, 'k1\nk2');
    assert.equal(cfg.douyinTimes, '08:00-09:00');
    assert.equal(cfg.douyinCaption, '');
    assert.ok(!('douyinEnabled' in cfg));
    assert.doesNotMatch(fs.readFileSync(envFile, 'utf8'), /DOUYIN_ENABLED/);
});

test('exclusiveRound: xong lượt (kể cả lỗi mở Chrome) thì nhả cờ và đóng Chrome group', async () => {
    groupRun.busy = false;
    const ctx = fakeCtx(fakePage());
    const res = await exclusiveRound(cfgOf(1), {openCtx: async () => ctx, sleep: async () => {}});
    assert.deepEqual(res, {ok: 1, fail: 0});
    assert.equal(ctx.closed, true);
    assert.equal(groupRun.busy, false);
    const msgs = [];
    assert.equal(await exclusiveRound(cfgOf(1), {openCtx: async () => { throw new Error('Chrome lỗi'); }, notify: async t => msgs.push(t)}), null);
    assert.equal(groupRun.busy, false);
    assert.match(msgs[0], /Chrome lỗi/);
});

test('testRound: đang có lượt thử chạy → báo đang chạy, không chạy chồng; việc khác giữ hàng đợi → chờ xong mới đăng (TC-17, FEAT-029 D-6)', async () => {
    let opened = 0;
    const deps = {openCtx: async () => { opened++; return fakeCtx(fakePage()); }, sleep: async () => {}};
    const busy = holdQueue();
    const first = testRound(cfgOf(1), deps);
    try {
        await assert.rejects(testRound(cfgOf(1), deps), /Đang có lượt đăng thử group chạy/);
        await flush();
        assert.equal(opened, 0);
    } finally {
        busy.release();
    }
    await busy.done;
    assert.deepEqual(await first, {ok: 1, fail: 0});
    assert.equal(opened, 1);
    assert.equal(groupRun.testing, false);
});

test('testRound: group 1 lỗi, Dừng lúc nghỉ trước group 2 → thoát trong ~1 giây, không đăng group 2 (TC-32)', async () => {
    groupRun.busy = groupRun.testing = false;
    assert.equal(stopTestRound(), false); // không có lượt thử
    const page = fakePage({failOn: [groupsOf(3)[0]]});
    const t = Date.now();
    // lướt giả về ngay → nghỉ thật nốt 1–3 phút
    const done = testRound(cfgOf(3, {humanMinutes: ''}), {openCtx: async () => fakeCtx(page), browse: async () => {}});
    await new Promise(r => setTimeout(r, 50));
    assert.equal(stopTestRound(), true);
    assert.deepEqual(await done, {ok: 0, fail: 1});
    assert.ok(Date.now() - t < 1500, `${Date.now() - t}ms`);
    assert.deepEqual(groupGotos(page), groupsOf(1));
    assert.equal(groupRun.testing, false);
    assert.equal(groupRun.busy, false);
});

test('testRound: lượt thử trước lỗi/bỏ lượt → đăng thử lần 2 chạy được (TC-33)', async () => {
    groupRun.busy = groupRun.testing = false;
    const deps = page => ({openCtx: async () => fakeCtx(page), sleep: async () => {}});
    assert.ok((await testRound(cfgOf(2, {fbGroupPageUrl: ''}), deps(fakePage()))).skipped);
    assert.deepEqual(await testRound(cfgOf(1), deps(fakePage({failOn: groupsOf(1)}))), {ok: 0, fail: 1});
    assert.deepEqual(await testRound(cfgOf(1), deps(fakePage())), {ok: 1, fail: 0});
    assert.equal(groupRun.testing, false);
});

test('testRound: việc khác đang giữ hàng đợi, Dừng lúc chờ lượt → tới lượt thì thoát, không đăng group nào (TC-34)', async () => {
    groupRun.testing = false;
    let opened = 0;
    const busy = holdQueue();
    const done = testRound(cfgOf(2), {openCtx: async () => { opened++; return fakeCtx(fakePage()); }});
    try {
        await flush();
        assert.equal(stopTestRound(), true);
    } finally {
        busy.release();
    }
    await busy.done;
    assert.equal(await done, null);
    assert.equal(opened, 0);
    assert.equal(groupRun.testing, false);
});
