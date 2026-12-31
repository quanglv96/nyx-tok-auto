// FEAT-022: Douyin kênh (vlog) + từ khoá (sản phẩm) đăng xen kẽ, chỉ đăng TikTok
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {parseInput, parseVideo, fetchUserPosts, DouyinSessionError} from '../src/crawlers/douyin.js';
import {ChannelStore, pickNew, pickBackfill, parseChannel, loadQueue, saveQueue, enqueueNew, claimBackfill, sessionError}
    from '../src/douyin-channels.js';
import {localizeOne} from '../src/douyin-localize.js';
import {IdStore, Pipeline} from '../src/pipeline.js';
import {TiktokScheduler, checkTiktokConfig} from '../src/tiktokSchedule.js';
import {fetchVideo} from '../src/douyinFetch.js';
import {bus} from '../src/logger.js';
import {runJob} from '../src/jobQueue.js';
import {getDayPlan, setDayConfig} from '../src/dayPlan.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-ch-'));
const aw = (id, t) => ({aweme_id: id, create_time: t, video: {play_addr: {url_list: [`https://v/${id}`]}}});
const V = {v1: aw('1001', 100), v2: aw('1002', 200), v3: aw('1003', 300), v4: aw('1004', 400)};
const storeWith = (secUid, ...vs) => {
    const s = new ChannelStore(path.join(tmp(), 'channels.txt'));
    vs.forEach(v => s.add(secUid, v, 'posted'));
    return s;
};

// ---------- TC-1 form cấu hình ----------
const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

test('TC-1, LOGIC-02 TC-22 khoá Douyin có trong defaults, FIELDS và ô nhập nằm trong dlgTiktok; dlgVideo không còn ô Douyin', () => {
    const fields = /const FIELDS = \[([\s\S]*?)\];/.exec(src('renderer.js'))[1];
    const html = src('index.html');
    const dialog = id => html.slice(html.indexOf(`id="${id}"`), html.indexOf('</dialog>', html.indexOf(`id="${id}"`)));
    for (const k of ['douyinChannels', 'douyinKeywords', 'douyinCaption', 'douyinAutoRun']) {
        assert.ok(fields.includes(`'${k}'`), `${k} thiếu trong FIELDS`);
        // FEAT-029 BUG-03: ô tự chạy nằm ở tab "Lịch tổng trong ngày"
        const block = k === 'douyinAutoRun' ? html.slice(html.indexOf('id="featCalendar"'), html.indexOf('<div class="logbar">')) : dialog('dlgTiktok');
        assert.ok(block.includes(`id="${k}"`), `${k} thiếu ô nhập`);
        assert.match(src('config.js'), new RegExp(`\\b${k}:`));
    }
    assert.doesNotMatch(dialog('dlgVideo'), /id="douyin/);
    for (const f of ['config.js', 'renderer.js', 'index.html']) assert.ok(!src(f).includes('douyinEnabled'), f);
    // FEAT-029 BUG-01: giờ đăng TikTok chọn ở "Lịch tổng trong ngày", không còn lưới giờ riêng
    for (const id of ['tiktokHourGrid', 'tiktokHourCount', 'douyinTimes']) assert.ok(!html.includes(`id="${id}"`), id);
    for (const id of ['btnTiktokStart', 'btnTiktokStop', 'tiktokChip']) {
        assert.ok(html.includes(`id="${id}"`), id);
    }
});

// ---------- FEAT-031 AC-1 loại video ----------
test('FEAT-031 AC-1 postDouyin báo vlog/product và localizeOne chuyển tiếp xuống vietSub', async () => {
    const styles = [];
    const io = {fetchVideo: async (ctx, aweme) => ({file: 'v.mp4', aweme}), verifyDownload: async () => {},
        findCaptions: async () => null, vietSub: async (ff, input, dir, opts) => { styles.push(opts.style); return {output: null}; }};
    const dataDir = tmp();
    const p = new TiktokScheduler({dataDir, douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k'});
    Object.assign(p, {env: {ffmpeg: 'ff'}, running: true,
        io: {douyinHeaders: async () => ({}), localizeOne: (ctx, env, aweme, opts) => localizeOne(ctx, env, aweme, {...opts, io})}});
    for (const kind of ['vlog', 'product']) {
        assert.equal(await p.postDouyin({}, {secUid: 's', aweme: aw('1', 1)}, kind), false);
    }
    assert.deepEqual(styles, ['vlog', 'product']);
});

// ---------- TC-2 parseInput link kênh ----------
test('TC-2 link kênh trả secUid (bỏ query), /user/ rỗng báo lỗi, link video giữ nguyên', () => {
    assert.deepEqual(parseInput('https://www.douyin.com/user/MS4wLjABAAAAx-y_z?from=x'), {secUid: 'MS4wLjABAAAAx-y_z'});
    assert.throws(() => parseInput('https://www.douyin.com/user/'), /thiếu mã kênh/);
    assert.deepEqual(parseInput('https://www.douyin.com/video/7312345678901234567'), {awemeId: '7312345678901234567'});
});

// ---------- fetchUserPosts (Playwright giả) ----------
function fakeCtx(bodies) {
    const handlers = [];
    let i = 0, wheels = 0, closed = false, url = null;
    const emit = () => {
        const body = bodies[i++];
        if (body === undefined) return;
        const r = {url: () => `https://www.douyin.com/aweme/v1/web/aweme/post/?sec_user_id=s&max_cursor=${i}`,
            text: async () => body, status: () => 200, headers: () => ({})};
        handlers.forEach(h => h(r));
    };
    const page = {
        on: (ev, h) => ev === 'response' && handlers.push(h),
        goto: async u => { url = u; emit(); },
        mouse: {wheel: async () => { wheels++; emit(); }},
        close: async () => { closed = true; },
    };
    return {ctx: {newPage: async () => page, newCDPSession: async () => { throw new Error('no cdp'); }},
        state: () => ({wheels, closed, url})};
}
const posts = (vs, more) => JSON.stringify({status_code: 0, has_more: more, aweme_list: vs});

test('fetchUserPosts không có untilId chỉ lấy trang đầu, sắp mới → cũ (video ghim cũ không đứng đầu)', async () => {
    const {ctx, state} = fakeCtx([posts([V.v1, V.v3, V.v2], 1), posts([aw('999', 50)], 0)]);
    const list = await fetchUserPosts(ctx, {secUid: 's'}, {dataDir: tmp(), waitMs: 50});
    assert.deepEqual(list.map(a => a.aweme_id), ['1003', '1002', '1001']);
    assert.equal(state().wheels, 0);
    assert.equal(state().closed, true);
    assert.equal(state().url, 'https://www.douyin.com/user/s');
});

test('TC-9 có untilId ngoài trang đầu → cuộn tới khi gặp, dừng ở maxScrolls', async () => {
    const pages = [posts([V.v4, V.v3], 1), posts([V.v2], 1), posts([V.v1], 1), posts([aw('999', 50)], 1)];
    let f = fakeCtx(pages);
    let list = await fetchUserPosts(f.ctx, {secUid: 's'}, {dataDir: tmp(), waitMs: 50, untilId: '1002'});
    assert.deepEqual(list.map(a => a.aweme_id), ['1004', '1003', '1002']);
    assert.equal(f.state().wheels, 1);
    f = fakeCtx(pages);
    list = await fetchUserPosts(f.ctx, {secUid: 's'}, {dataDir: tmp(), waitMs: 50, untilId: 'none', maxScrolls: 2});
    assert.equal(f.state().wheels, 2);
    assert.equal(list.length, 4);
});

test('TC-17 trang kênh không phản hồi hoặc status_code lỗi → DouyinSessionError', async () => {
    await assert.rejects(fetchUserPosts(fakeCtx([]).ctx, {secUid: 's'}, {dataDir: tmp(), waitMs: 50}), DouyinSessionError);
    await assert.rejects(fetchUserPosts(fakeCtx(['{"status_code":8}']).ctx, {secUid: 's'}, {dataDir: tmp(), waitMs: 50}),
        e => e instanceof DouyinSessionError && e.reason === 'status_code=8');
});

test('FEAT-046 TC-2/TC-4/TC-5/TC-6 đọc kênh chờ mặc định 60 giây, có phản hồi thì xong ngay', async t => {
    t.mock.timers.enable({apis: ['setTimeout', 'Date']});
    const advance = async ms => {
        for (let i = 0; i <= ms; i += 100) {
            if (i) t.mock.timers.tick(100);
            await new Promise(r => setImmediate(r));
        }
    };
    const run = (bodies, delay) => {
        const {ctx} = fakeCtx(bodies);
        const out = {};
        const newPage = async () => {
            const page = await ctx.newPage();
            return {...page, goto: async u => { setTimeout(() => page.goto(u), delay); }};
        };
        fetchUserPosts({...ctx, newPage}, {secUid: 's'}, {dataDir: tmp()})
            .then(list => { out.ids = list.map(a => a.aweme_id); }, e => { out.error = e; });
        return out;
    };
    const slow = run([posts([V.v1, V.v2], 0)], 20_000);
    await advance(19_000);
    assert.deepEqual(slow, {});
    await advance(1_500);
    assert.deepEqual(slow, {ids: ['1002', '1001']});

    const fast = run([posts([V.v1], 0)], 2_000);
    await advance(2_500);
    assert.deepEqual(fast, {ids: ['1001']});

    const none = run([], 0);
    await advance(59_000);
    assert.deepEqual(none, {});
    await advance(1_500);
    assert.ok(none.error instanceof DouyinSessionError);
    assert.equal(none.error.reason, '60 giây không có phản hồi');
});

// ---------- ChannelStore + chọn video ----------
test('TC-3/TC-4/TC-5 pickNew: chỉ video mới nhất nếu chưa đăng', () => {
    assert.equal(pickNew([V.v3, V.v2, V.v1], storeWith('s')).aweme_id, '1003');
    assert.equal(pickNew([V.v3, V.v2, V.v1], storeWith('s', V.v3)), null);
    assert.equal(pickNew([V.v4, V.v3, V.v2], storeWith('s', V.v3)).aweme_id, '1004');
    assert.equal(pickNew([], storeWith('s')), null);
});

test('TC-7/TC-8 pickBackfill: video ngay trước video cũ nhất đã đăng; hết thì null', () => {
    const list = [V.v3, V.v2, V.v1];
    assert.equal(pickBackfill(list, storeWith('s', V.v3, V.v2), 's').aweme_id, '1001');
    assert.equal(pickBackfill(list, storeWith('s'), 's').aweme_id, '1003');
    assert.equal(pickBackfill(list, storeWith('s', V.v3, V.v2, V.v1), 's'), null);
    // video kênh khác không ảnh hưởng mốc cũ nhất của kênh này
    const s = storeWith('s', V.v3);
    s.add('other', V.v1, 'posted');
    assert.equal(pickBackfill(list, s, 's').aweme_id, '1002');
});

test('TC-15/TC-16 ChannelStore đọc lại sau khởi động, lấy trạng thái cuối, bỏ dòng hỏng', () => {
    const file = path.join(tmp(), 'channels.txt');
    const a = new ChannelStore(file);
    a.add('s', V.v1, 'processing');
    a.add('s', V.v1, 'failed');
    fs.appendFileSync(file, 'rác\n\ts\t\t\ns\t1002\n');
    const b = new ChannelStore(file);
    assert.ok(b.has('1001'));
    assert.equal(b.items.get('1001').status, 'failed');
    assert.ok(!b.has('1002'));
    assert.equal(b.items.size, 1);
});

// ---------- localizeOne (TC-11, TC-13) ----------
function localizeIo(output) {
    const calls = {vietSub: 0, music: []};
    const io = {
        fetchVideo: async (ctx, aweme) => ({file: '/v/a.mp4', aweme}),
        verifyDownload: async () => {},
        findCaptions: async () => null,
        vietSub: async () => (calls.vietSub++, {output}),
        ensureMusic: async () => '/m.mp4',
        transformVideo: async (ff, file) => (calls.music.push(file), {output: `${file}.music.mp4`}),
    };
    return {io, calls};
}

// FEAT-042 BR-1 thay quy tắc cũ "vlog không sub vẫn đăng kèm nhạc"
test('TC-13 vlog không có sub → không trả file để đăng, không chèn nhạc, nêu lý do', async () => {
    const {io, calls} = localizeIo(null);
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, style: 'vlog', io});
    assert.equal(r.output, null);
    assert.equal(r.dubbed, false);
    assert.deepEqual(calls.music, []);
    assert.equal(r.error, 'Video không có sub');
});

test('TC-11 sản phẩm không có sub → không render, trả lỗi "không có sub"; có sub thì chèn nhạc vào bản Việt hoá', async () => {
    let {io, calls} = localizeIo(null);
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io});
    assert.equal(r.output, null);
    assert.match(r.error, /không có sub/);
    assert.equal(calls.music.length, 0);
    ({io, calls} = localizeIo('/v/a_vi.mp4'));
    assert.equal((await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io})).output, '/v/a_vi.mp4.music.mp4');
});

// ---------- Pipeline (tab Facebook) với cấu hình còn kênh + từ khoá Douyin ----------
function makePipeline(cfg = {}) {
    const dir = tmp();
    const p = new Pipeline({tiktokEnabled: true, fbEnabled: true, dataDir: dir, douyinEnabled: true,
        douyinChannels: 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/B', douyinKeywords: 'k1', ...cfg},
    {ffmpeg: 'ff'});
    return Object.assign(p, {running: true, ids: new IdStore(path.join(dir, 'ids.txt'))});
}

// ---------- TiktokScheduler ----------
// opts: dir, now, rand, kill, channels {secUid: list | Error}, search (list | {từ khoá: list | Error}), localizeFail [id],
// kind (bản tạm Test 1 luồng), openCtx, human(until, isRunning) chạy thay phiên lướt
function makeScheduler(cfg = {}, opts = {}) {
    const dir = opts.dir ?? tmp();
    const p = new TiktokScheduler({dataDir: dir, caption: '#chung', douyinTimes: '08:00-09:00',
        douyinChannels: 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/B', douyinKeywords: 'k1', ...cfg},
    {openCtx: opts.openCtx ?? (async () => 'dctx'), getEnv: async () => ({ffmpeg: 'ff'}), now: opts.now, rand: opts.rand, kill: opts.kill, kind: opts.kind});
    p.running = true;
    p.calls = {tiktok: [], captions: [], localize: [], fetch: [], search: [], telegram: [], human: []};
    const channels = opts.channels ?? {A: [V.v3, V.v2, V.v1], B: []};
    p.io = {
        ...p.io,
        fetchUserPosts: async (ctx, {secUid}, o) => {
            p.calls.fetch.push({secUid, untilId: o.untilId});
            if (channels[secUid] instanceof Error) throw channels[secUid];
            return channels[secUid] ?? [];
        },
        fetchDetail: async (ctx, {awemeId}) => ({...(Object.values(V).find(v => v.aweme_id === awemeId) ?? aw(awemeId, 1))}),
        cachedSearch: async (ctx, {keyword}) => {
            p.calls.search.push(keyword);
            const found = Array.isArray(opts.search) ? opts.search : opts.search?.[keyword] ?? [];
            if (found instanceof Error) throw found;
            return found;
        },
        douyinHeaders: async () => ({}),
        localizeOne: async (ctx, env, aweme, o) => {
            p.calls.localize.push({id: aweme.aweme_id, style: o.style});
            if (opts.localizeFail?.includes(aweme.aweme_id)) throw new Error('tải lỗi');
            const output = path.join(dir, `${aweme.aweme_id}.mp4`);
            fs.writeFileSync(output, 'x');
            return {file: output, output, dubbed: true};
        },
        uploadToTiktok: async (ctx, file, caption) => { p.calls.tiktok.push(file); p.calls.captions.push(caption); },
        sendTelegram: async (c, text) => { p.calls.telegram.push(text); return true; },
        humanSession: async (ctx, site, until, isRunning, likeRate) => {
            p.calls.human.push({ctx, site, until, likeRate});
            await opts.human?.(until, isRunning);
        },
    };
    return p;
}
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // tháng 12/2026, giờ máy
const slotAt = (d, h) => ({start: at(d, h), end: at(d, h + 1), at: at(d, h, 30)});
const queueOf = p => JSON.parse(fs.readFileSync(p.queueFile, 'utf8')).map(q => q.awemeId);

test('TC-3/TC-6/AC-9 checkChannels: video mới vào hàng chờ không trùng; link sai chỉ cảnh báo, kênh lỗi không chặn kênh khác', async () => {
    const p = makeScheduler({douyinChannels: 'https://www.douyin.com/user/A\nhttps://x.com/user/bad\nhttps://www.douyin.com/user/E\n'
        + 'https://www.douyin.com/user/B'}, {channels: {A: [V.v3, V.v2], E: new DouyinSessionError('HTTP 403'), B: [V.v4]}});
    await p.checkChannels();
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['A', 'E', 'B']);
    assert.deepEqual(queueOf(p), ['1003', '1004']);
    await p.checkChannels(); // giờ sau: không thêm trùng
    assert.deepEqual(queueOf(p), ['1003', '1004']);
});

test('TC-4 checkChannels: video mới nhất đã đăng → không thêm vào hàng chờ', async () => {
    const p = makeScheduler();
    p.store.add('A', V.v3, 'posted');
    await p.checkChannels();
    assert.ok(!fs.existsSync(p.queueFile));
});

test('LOGIC-02 TC-24 thiếu kênh, từ khoá → lỗi nêu đủ mục; mọi link kênh sai = thiếu kênh; FEAT-029: không còn kiểm khung giờ', () => {
    assert.throws(() => checkTiktokConfig({}), /chưa có link kênh Douyin hợp lệ, từ khoá sản phẩm$/);
    const ok = {douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k1'};
    assert.throws(() => checkTiktokConfig({...ok, douyinChannels: 'https://x.com/user/a\nhttps://www.douyin.com/video/7312345678901234567'}),
        /chưa có link kênh Douyin hợp lệ$/);
    assert.throws(() => checkTiktokConfig({...ok, douyinKeywords: ' \n'}), /chưa có từ khoá sản phẩm$/);
    assert.deepEqual(checkTiktokConfig({...ok, douyinChannels: `${ok.douyinChannels}\nhttps://x.com/bad`}),
        {channels: ['A'], keywords: ['k1']});
});

test('AC-2/AC-5/TC-12 vlog từ hàng chờ: đăng TikTok, ghi posted', async () => {
    const p = makeScheduler();
    await p.checkChannels();
    const pick = await p.nextVlog('dctx');
    assert.deepEqual(pick.aweme.aweme_id, '1003');
    assert.equal(await p.postDouyin('dctx', pick, 'vlog'), true);
    assert.equal(p.calls.tiktok.length, 1);
    assert.deepEqual(p.calls.captions, ['#chung']); // D-11: chưa nhập douyinCaption → caption chung
    assert.equal(p.calls.localize[0].style, 'vlog');
    const again = new ChannelStore(p.store.file);
    assert.deepEqual(again.items.get('1003'), {secUid: 'A', awemeId: '1003', createTime: 300, status: 'posted'});
    assert.ok(!fs.existsSync(path.join(p.cfg.dataDir, '1003.mp4')));
});

test('TC-7/TC-8 hàng chờ trống → video cũ hơn video cũ nhất đã đăng; mọi kênh hết → null', async () => {
    const p = makeScheduler();
    p.store.add('A', V.v3, 'posted');
    p.store.add('A', V.v2, 'posted');
    p.rand = () => 0.99; // shuffle giữ thứ tự A, B
    const pick = await p.nextVlog('dctx');
    assert.equal(pick.aweme.aweme_id, '1001');
    assert.deepEqual(p.calls.fetch.find(c => c.secUid === 'A').untilId, '1002');
    p.store.add('A', V.v1, 'posted');
    assert.equal(await p.nextVlog('dctx'), null);
});

test('TC-15 đăng lỗi → ghi failed, khởi động lại không chọn lại video đó', async () => {
    const p = makeScheduler({}, {localizeFail: ['1003']});
    assert.equal(await p.postDouyin('dctx', {secUid: 'A', aweme: V.v3}, 'vlog'), false);
    const again = new ChannelStore(p.store.file);
    assert.equal(again.items.get('1003').status, 'failed');
    assert.equal(pickNew([V.v3], again), null);
});

test('AC-4/TC-10 sản phẩm theo từ khoá: bỏ video đã crawl; toàn video đã crawl → null', async () => {
    const p = makeScheduler({}, {search: [V.v1, V.v2]});
    p.ids.add('1001', 'Douyin');
    assert.equal((await p.nextProduct('dctx')).aweme.aweme_id, '1002');
    p.ids.add('1002', 'Douyin');
    assert.equal(await p.nextProduct('dctx'), null);
});

// FEAT-025 BR-2: từ khoá của video lỗi bị loại → video kế lấy từ từ khoá khác (rand 0.2 xáo [k1, k2] thành [k2, k1])
test('TC-11 sản phẩm lỗi/không sub → thử video kế trong cùng khung', async () => {
    const p = makeScheduler({douyinCaption: '#rieng', douyinKeywords: 'k1\nk2'},
        {search: {k2: [V.v1], k1: [V.v2]}, localizeFail: ['1001'], rand: () => 0.2});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002']);
    assert.equal(p.calls.localize[0].style, 'product');
    assert.deepEqual(p.calls.captions, ['#rieng']);
});

// ================= FEAT-033: chấm điểm video, FLAG/SKIP =================
// results: {mã video: 'FLAG' | 'SKIP' | 'ERR'}; mã khác → đạt. onSeen(số video đã xem) chạy trước mỗi video
function judgedScheduler(results, {onSeen, ...opts} = {}, cfg = {}) {
    const p = makeScheduler(cfg, {rand: () => 0.2, ...opts});
    const pass = p.io.localizeOne;
    p.seen = [];
    p.io.localizeOne = async (ctx, env, aweme, o) => {
        const id = aweme.aweme_id;
        p.seen.push(id);
        onSeen?.(p);
        if (results[id] === 'ERR') throw new Error('tải lỗi');
        if (!results[id]) return pass(ctx, env, aweme, o);
        const verdict = {result: results[id], score: 5, reasons: ['nhiều chữ']};
        return {file: path.join(p.cfg.dataDir, `${id}.mp4`), output: null, verdict, error: `${results[id]} (5.0 điểm): nhiều chữ`};
    };
    return p;
}
const many = n => Array.from({length: n}, (_, i) => aw(String(2001 + i), 500 - i));
const allAs = (list, result) => Object.fromEntries(list.map(v => [v.aweme_id, result]));

test('FEAT-033 AC-13/TC-14 localizeOne: vlog bị FLAG → không chèn nhạc, trả verdict và lý do', async () => {
    const {io, calls} = localizeIo(null);
    let sent;
    io.vietSub = async (ff, file, dir, o) => (sent = o.precheck, {output: null, verdict: {result: 'FLAG', score: 5.5, reasons: ['a', 'b']}});
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, style: 'vlog', io});
    assert.equal(sent, true);
    assert.equal(r.output, null);
    assert.equal(r.file, '/v/a.mp4');
    assert.equal(r.verdict.result, 'FLAG');
    assert.equal(r.error, 'FLAG (5.5 điểm): a; b');
    assert.equal(calls.music.length, 0);
    io.vietSub = async () => ({output: null, verdict: {result: 'SKIP', score: null, reasons: ['dài 14.0 giây']}});
    assert.equal((await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io})).error, 'SKIP: dài 14.0 giây');
});

// PMO trả về #24: video bị SKIP mà log vẫn ghi "✅ Xong", lý do lặp lại hai lần
test('FEAT-033 log: SKIP → nói rõ bỏ video và không có file, không ghi "Xong"; có file → "Xong"', async () => {
    const lines = [];
    const onLog = e => lines.push(e.msg.replace(/^\[[^\]]+\] /, ''));
    bus.on('log', onLog);
    try {
        const {io} = localizeIo(null);
        io.vietSub = async () => ({output: null, verdict: {result: 'SKIP', score: null, reasons: ['dài 166.8 giây', 'khung ngang']}});
        await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io});
    } finally {
        bus.off('log', onLog);
    }
    assert.equal(lines.at(-1), '[DOUYIN] ⚠️ Bỏ video 1001 (SKIP): không dịch, không lồng tiếng, không đăng');

    // chạy runTest thật cắt từ main.js với logger giả
    const code = between(src('main.js'), 'async function runTest(', '// Crawl tới video đầu tiên');
    const out = [];
    const put = kind => (tag, msg) => out.push(`${kind} ${msg}`);
    const runTest = new Function('log', 'logOk', 'logWarn', 'toolChrome', `let testRunning = false;\n${code}\nreturn runTest;`)(
        put('log'), put('ok'), put('warn'), async () => null);
    await runTest('A', async () => ({output: null, error: 'SKIP: dài 166.8 giây; khung ngang'}));
    await runTest('B', async () => ({output: 'b.mp4', error: null}));
    await runTest('C', async () => undefined);
    assert.deepEqual(out, ['log ▶️ A', 'warn Không có file lồng tiếng: A → SKIP: dài 166.8 giây; khung ngang',
        'log ▶️ B', 'ok Xong: B', 'log ▶️ C', 'ok Xong: C']);
});

test('FEAT-033 AC-10/TC-15/TC-16 FLAG → 1 Telegram có link, lý do; SKIP không gửi; Telegram lỗi vẫn lấy video khác', async () => {
    for (const broken of [false, true]) {
        const p = judgedScheduler({1001: 'FLAG', 1002: 'SKIP'}, {search: [V.v1, V.v2, V.v3]});
        const sent = [];
        p.io.sendTelegram = async (c, text) => { sent.push(text); if (broken) throw new Error('mất mạng'); };
        assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
        assert.deepEqual(p.seen, ['1001', '1002', '1003']); // cùng từ khoá k1 (TC-19)
        assert.equal(p.calls.tiktok.length, 1);
        assert.equal(sent.length, 2); // FLAG + đăng thành công
        assert.match(sent[0], /https:\/\/www\.douyin\.com\/video\/1001\n[\s\S]*FLAG[\s\S]*nhiều chữ/);
        assert.equal(p.store.items.get('1001').status, 'failed'); // D-6: không lấy lại
    }
});

// PMO trả về #12: cần ô dán link video Douyin để test, không phải crawl từ kênh trước
test('FEAT-033 parseVideo: link video, modal_id, link rút gọn trong đoạn chia sẻ → video; link khác → lỗi', () => {
    const id = '7312345678901234567';
    for (const s of [`https://www.douyin.com/video/${id}?a=1`, ` https://www.douyin.com/video/${id} `,
        `https://www.douyin.com/user/MS4wLjABAAAAx?modal_id=${id}`, `https://www.douyin.com/search/abc?modal_id=${id}`]) {
        assert.deepEqual(parseVideo(s), {awemeId: id}, s);
    }
    assert.deepEqual(parseVideo('7.43 复制打开抖音，看看 https://v.douyin.com/iAb-C_1/ 复制此链接'), {shortUrl: 'https://v.douyin.com/iAb-C_1/'});
    for (const bad of ['', undefined, 'cây lau nhà', 'https://', 'https://www.douyin.com/user/MS4wLjABAAAAx', 'https://www.douyin.com/video/abc',
        'https://www.douyin.com/search/a?modal_id=../x', `https://evil.com/video/${id}`, `https://evildouyin.com/video/${id}`]) {
        assert.throws(() => parseVideo(bad), /Nhập link video Douyin/, String(bad));
    }
});

test('FEAT-033 nút lồng tiếng: có link → chạy trên link đó; trống → video vừa tìm; link sai → báo trước khi mở Chrome', async () => {
    const tab = between(src('index.html'), 'id="featTiktok"', 'id="dlgTiktok"');
    assert.ok(tab.includes('id="tDyVideo"'));
    assert.match(src('renderer.js'), /testDouyinChannel\('douyin-test-dub', \$\('tDouyinQuality'\)\.value, \$\('tDyVideo'\)\.value\)/);
    assert.match(src('renderer.js'), /ipcRenderer\.invoke\(channel, \.\.\.args\)/);

    // chạy handler thật cắt từ main.js với phụ thuộc giả
    const code = between(src('main.js'), "ipcMain.handle('douyin-test-dub'", '// BUG-01: Test 1 luồng');
    const make = last => {
        const seen = {targets: [], runs: 0};
        let handler;
        const deps = {
            ipcMain: {handle: (ch, h) => { handler = h; }}, lastDouyinTest: last, parseVideo,
            runTest: async (name, fn) => (seen.runs++, fn('ctx')), loadConfig: () => ({dataDir: 'd'}), checkEnv: async () => ({}),
            fetchDetail: async (ctx, target) => (seen.targets.push(target), {aweme_id: target.awemeId ?? '555'}),
            localizeOne: async (ctx, env, aweme) => ({file: `${aweme.aweme_id}.mp4`, reused: false, output: null, error: 'SKIP'}),
            douyinHeaders: async () => ({}), send() {}, sessionError: e => e, DouyinSessionError, douyinChrome() {}, testRunning: true, testChild: null,
        };
        new Function(...Object.keys(deps), code)(...Object.values(deps));
        return {seen, run: async link => handler(null, '720', link)};
    };
    const found = make({secUid: 'S', aweme: V.v1});
    assert.equal((await found.run('https://www.douyin.com/video/999')).awemeId, '999');
    assert.equal((await found.run('https://v.douyin.com/abc/')).awemeId, '555');
    assert.equal((await found.run('  ')).awemeId, '1001');
    assert.deepEqual(found.seen.targets, [{awemeId: '999'}, {shortUrl: 'https://v.douyin.com/abc/'}, {awemeId: '1001'}]);

    const empty = make(null);
    assert.equal((await empty.run('https://www.douyin.com/video/999')).file, '999.mp4');
    await assert.rejects(empty.run(''), /Chưa có video/);
    await assert.rejects(empty.run('https://evil.com/video/1'), /Nhập link video Douyin/);
    assert.equal(empty.seen.runs, 1); // hai ca lỗi không mở Chrome
});

test('FEAT-033 AC-11 4 video SKIP rồi video thứ 5 đạt → đăng video thứ 5', async () => {
    const list = many(5);
    const p = judgedScheduler(allAs(list.slice(0, 4), 'SKIP'), {search: list});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
    assert.equal(p.seen.length, 5);
    assert.match(p.calls.tiktok[0], /2005\.mp4$/);
});

test('FEAT-033 TC-17 3 video lỗi xen 2 video SKIP → dừng sau lỗi thứ 3', async () => {
    const [a, b, c, d, e, f] = many(6);
    const p = judgedScheduler({...allAs([a, c, e], 'ERR'), ...allAs([b, d], 'SKIP')},
        {search: {k1: [a, f], k2: [b, c, f], k3: [d, e, f], k4: [f]}, rand: () => 0.99}, {douyinKeywords: 'k1\nk2\nk3\nk4'});
    assert.equal(await p.tryPost('dctx', 'product'), null);
    assert.deepEqual(p.seen, [a, b, c, d, e].map(v => v.aweme_id));
    assert.match(p.lastError, /tải lỗi/);
});

test('FEAT-033 AC-12 10 video SKIP liên tiếp → bỏ khung, Telegram nêu đã xem 10 video, không xem video thứ 11', async () => {
    const list = many(11);
    const p = judgedScheduler(allAs(list, 'SKIP'), {search: list});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), false);
    assert.equal(p.seen.length, 10);
    assert.equal(p.calls.telegram.length, 1);
    assert.match(p.calls.telegram[0], /Bỏ khung[\s\S]*đã xem 10 video/);
});

test('FEAT-033 TC-18 bấm Dừng khi đang xem video thứ 4 → dừng, không báo bỏ khung', async () => {
    const list = many(11);
    const p = judgedScheduler(allAs(list, 'SKIP'), {search: list, onSeen: s => { if (s.seen.length === 4) s.running = false; }});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), false);
    assert.equal(p.seen.length, 4);
    assert.equal(p.calls.telegram.length, 0);
});

// ================= FEAT-051: video Douyin nào cũng phải có giọng Việt =================
const undub = (p, id) => {
    const localize = p.io.localizeOne;
    p.io.localizeOne = async (ctx, env, aweme, o) => ({...await localize(ctx, env, aweme, o), dubbed: aweme.aweme_id !== id});
    return p;
};

test('FEAT-051 AC-8 sản phẩm không có giọng Việt → không đăng, log lý do, lấy video khác (lịch và Test 1 luồng)', async () => {
    const runs = [[{}, p => p.runSlot(slotAt(17, 8), 1)], [{kind: 'product'}, p => p.runOnce('product')]];
    for (const [opts, run] of runs) {
        const p = undub(makeScheduler({}, {search: [V.v1, V.v2], rand: () => 0.2, ...opts}), '1001');
        const {result, lines} = await logsOf(() => run(p));
        assert.ok(result);
        assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002']);
        assert.deepEqual(p.calls.tiktok.map(f => path.basename(f)), ['1002.mp4']);
        assert.ok(lines.some(l => /Bỏ video 1001: Không có lồng tiếng/.test(l)), JSON.stringify(lines));
    }
});

test('FEAT-051 AC-8 Duyệt & Đăng sản phẩm không có giọng Việt → không đăng, video ở lại hàng chờ kèm lý do', async () => {
    const p = undub(makeScheduler({}, {kind: 'flag'}), '1001');
    saveQueue(p.flagFile, [{secUid: 'S', awemeId: '1001', createTime: 100, kind: 'product', desc: ''}]);
    await assert.rejects(p.approve('1001'), /Không có lồng tiếng/);
    assert.equal(p.calls.tiktok.length, 0);
    assert.match(loadQueue(p.flagFile)[0].error, /Không có lồng tiếng/);
});

test('FEAT-051 AC-11 có giọng Việt (không có gì để che) → vẫn đăng cả hai loại', async () => {
    for (const kind of ['product', 'vlog']) {
        const p = makeScheduler();
        assert.equal(await p.postDouyin('dctx', {secUid: 'A', aweme: V.v1}, kind), true);
        assert.equal(p.calls.tiktok.length, 1);
    }
});

test('FEAT-051 AC-9 tắt lồng tiếng → Test 1 luồng video sản phẩm báo cần bật, không chạy', () => {
    assert.throws(() => makeScheduler({dubEnabled: false}, {kind: 'product'}), /cần bật "Lồng tiếng Việt"/);
    makeScheduler({dubEnabled: true}, {kind: 'product'});
});

test('FEAT-051 AC-14 lồng tiếng lỗi hết RAM → không đăng, log đúng lý do', async () => {
    const p = makeScheduler();
    p.io.localizeOne = async () => { throw new Error('subswap lỗi (exit 1): RuntimeError: bad allocation'); };
    const {result, lines} = await logsOf(() => p.postDouyin('dctx', {secUid: 'A', aweme: V.v1}, 'product'));
    assert.equal(result, false);
    assert.equal(p.calls.tiktok.length, 0);
    assert.ok(lines.some(l => /1001: subswap lỗi \(exit 1\): RuntimeError: bad allocation/.test(l)), JSON.stringify(lines));
});

// ================= FEAT-025: key ngẫu nhiên, loại key lỗi trong lượt, câu follow =================
const K3 = {douyinKeywords: 'k1\nk2\nk3'};
const queueAt = (p, ...items) => saveQueue(p.queueFile, items.map(([secUid, v]) => ({secUid, awemeId: v.aweme_id, createTime: v.create_time})));

test('FEAT-025 TC-1 rand khác nhau → thứ tự từ khoá gọi tìm kiếm khác nhau', async () => {
    const p = makeScheduler(K3, {search: {}, rand: () => 0.99});
    assert.equal(await p.nextProduct('dctx'), null);
    p.rand = () => 0;
    await p.nextProduct('dctx');
    assert.deepEqual(p.calls.search, ['k1', 'k2', 'k3', 'k2', 'k3', 'k1']);
});

test('FEAT-025 TC-2/TC-3 từ khoá tìm lỗi hoặc video đăng lỗi → các lần thử sau của lượt không dùng lại', async () => {
    const p = makeScheduler(K3, {search: {k1: new Error('HTTP 500'), k2: [V.v1, V.v3], k3: [V.v2]}, localizeFail: ['1001'],
        rand: () => 0.99});
    assert.equal((await p.tryPost('dctx', 'product')).aweme_id, '1002');
    assert.deepEqual(p.calls.search, ['k1', 'k2', 'k3']); // không gọi lại k1; k2 không cho video 1003
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002']);
});

test('FEAT-025 TC-4/TC-7 vlog kênh A đăng lỗi → bỏ video hàng chờ của A, lấy video cũ của kênh khác, không gọi A', async () => {
    const p = makeScheduler({}, {channels: {A: [V.v4], B: [V.v2]}, localizeFail: ['1003'], rand: () => 0});
    queueAt(p, ['A', V.v3], ['A', V.v1]);
    assert.equal((await p.tryPost('dctx', 'vlog')).aweme_id, '1002');
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1003', '1002']);
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['B']);
});

test('FEAT-025 TC-4 kênh lỗi lấy video cũ → không lấy lại kênh đó trong lượt', async () => {
    const p = makeScheduler({}, {channels: {A: new Error('HTTP 500'), B: [V.v2, V.v1]}, localizeFail: ['1001', '1002'],
        rand: () => 0.99});
    assert.equal(await p.tryPost('dctx', 'vlog'), null);
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['A', 'B']); // lần thử 2: A lỗi, B đăng lỗi → hết kênh
});

test('FEAT-025 TC-5 lượt sau dùng lại từ khoá đã lỗi ở lượt trước', async () => {
    const p = makeScheduler({douyinKeywords: 'k1\nk2'}, {search: {k1: new Error('HTTP 500'), k2: []}, rand: () => 0.99});
    assert.equal(await p.tryPost('dctx', 'product'), null);
    assert.equal(await p.tryPost('dctx', 'product'), null);
    assert.deepEqual(p.calls.search, ['k1', 'k2', 'k1', 'k2']);
});

test('FEAT-025 TC-6 hàng chờ 3 video, rand 0.5 → chọn video giữa, key là kênh', async () => {
    const p = makeScheduler({}, {rand: () => 0.5});
    queueAt(p, ['A', V.v1], ['B', V.v2], ['A', V.v3]);
    const pick = await p.nextVlog('dctx');
    assert.equal(pick.aweme.aweme_id, '1002');
    assert.equal(pick.key, 'B');
    assert.equal(p.calls.fetch.length, 0);
});

test('FEAT-025 TC-8/AC-5 1 từ khoá lỗi → null, lastCause là lỗi đó, chỉ tìm 1 lần', async () => {
    const err = new Error('HTTP 500');
    const p = makeScheduler({}, {search: {k1: err}});
    assert.equal(await p.tryPost('dctx', 'product'), null);
    assert.equal(p.lastCause, err);
    assert.deepEqual(p.calls.search, ['k1']);
});

test('FEAT-025 AC-5 mọi từ khoá đăng lỗi → dừng sau khi hết từ khoá, không thử lại từ khoá đã loại', async () => {
    const p = makeScheduler({douyinKeywords: 'k1\nk2'}, {search: {k1: [V.v1, V.v3], k2: [V.v2, V.v4]},
        localizeFail: ['1001', '1002'], rand: () => 0.99});
    assert.equal(await p.tryPost('dctx', 'product'), null);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002']);
    assert.match(p.lastError, /^1002: tải lỗi/);
});

test('FEAT-025 AC-6 postDouyin truyền câu follow trong cấu hình sang localizeOne', async () => {
    const p = makeScheduler({douyinFollowText: 'Follow nhé'});
    const seen = [];
    const localize = p.io.localizeOne;
    p.io.localizeOne = (ctx, env, aweme, o) => (seen.push(o.followText), localize(ctx, env, aweme, o));
    assert.equal(await p.postDouyin('dctx', {secUid: 'A', aweme: V.v3}, 'vlog'), true);
    assert.deepEqual(seen, ['Follow nhé']);
});

function followIo(output) {
    const calls = {dub: [], music: []};
    const io = {...localizeIo(output).io,
        vietSub: async (ff, file, dir, o) => (calls.dub.push(o.dub), {output}),
        transformVideo: async (ff, file) => (calls.music.push(file), {output: `${file}.music.mp4`})};
    return {io, calls};
}

test('FEAT-025 AC-6/TC-14 câu follow gửi sang subswap trong dub.follow_text; trống/khoảng trắng → không gửi', async () => {
    const {io, calls} = followIo('/v/a_vi.mp4');
    const cfg = {dubEnabled: true};
    await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg, followText: '  Follow nhé ', io});
    await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg, followText: ' \n', io});
    await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg, io});
    assert.equal(calls.dub[0].follow_text, 'Follow nhé');
    assert.equal(calls.dub[0].vieneu_voice, 'Mai Anh'); // giữ nguyên cấu hình lồng tiếng
    assert.ok(!('follow_text' in calls.dub[1]));
    assert.ok(!('follow_text' in calls.dub[2]));
});

test('FEAT-025 TC-17 vlog không sub có câu follow → vẫn không trả file để đăng (FEAT-042 BR-1)', async () => {
    const {io, calls} = followIo(null);
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, style: 'vlog', followText: 'Follow nhé', io});
    assert.equal(r.output, null);
    assert.equal(r.dubbed, false);
    assert.deepEqual(calls.music, []);
});

test('FEAT-025 TC-18 khoá douyinFollowText có trong defaults, FIELDS và ô cùng id trong dlgTiktok', () => {
    const fields = /const FIELDS = \[([\s\S]*?)\];/.exec(src('renderer.js'))[1];
    const html = src('index.html');
    const start = html.indexOf('id="dlgTiktok"');
    assert.ok(fields.includes("'douyinFollowText'"));
    assert.ok(html.slice(start, html.indexOf('</dialog>', start)).includes('id="douyinFollowText"'));
    assert.match(src('config.js'), /\bdouyinFollowText: '',/);
});

test('TC-14 rand 0.2 → sản phẩm, 0.8 → vlog', async () => {
    let p = makeScheduler({}, {search: [V.v4], rand: () => 0.2});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1004']);

    p = makeScheduler({}, {search: [V.v4], rand: () => 0.8});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1003']); // kênh A chưa đăng gì → video mới nhất
});

// ---------- BR-2 hẹn giờ kiểm kênh, TC-17 Telegram, TC-18 ----------
test('BR-2/AC-2 kiểm kênh ngay lúc bắt đầu, lặp mỗi 60 phút, dừng thì không kiểm nữa', t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const p = makeScheduler();
    let n = 0;
    p.checkChannels = () => { n++; };
    p.startChannelCheck();
    assert.equal(n, 1);
    t.mock.timers.tick(60 * 60_000 - 1);
    assert.equal(n, 1);
    t.mock.timers.tick(1);
    assert.equal(n, 2);
    t.mock.timers.tick(60 * 60_000);
    assert.equal(n, 3);
    p.stop();
    t.mock.timers.tick(3 * 60 * 60_000);
    assert.equal(n, 3);
});

test('TC-17 một kênh lỗi phiên → gửi Telegram kênh đó, các kênh khác vẫn kiểm', async () => {
    const p = makeScheduler({douyinChannels: 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/E\nhttps://www.douyin.com/user/B'},
        {channels: {A: [V.v3], E: new DouyinSessionError('HTTP 403'), B: [V.v4]}});
    const sent = [];
    p.io.sendTelegram = async (cfg, text) => { sent.push(text); return true; };
    await p.checkChannels();
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['A', 'E', 'B']);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Douyin lỗi kiểm kênh\nE\n[\s\S]*HTTP 403/);
    assert.deepEqual(queueOf(p), ['1003', '1004']);
});

// ================= FEAT-024 LOGIC-02: lịch đăng TikTok =================
const TIMES3 = '08:00-09:00, 12:00-13:00, 20:00-21:00';

// Chạy lịch với đồng hồ giả: mỗi lần phát douyinPlan thì nhảy tới mục pending kế (wake đổi được giờ thức dậy);
// đủ `limit` mục đã xử lý (mặc định = hết ngày đầu) thì Dừng. clock.t phải là nguồn giờ của p
// until(list) → true thì Dừng (thay cho limit). FEAT-029: hết mục chờ (hôm nay hết khung) → đồng hồ nhảy qua 00:00
async function runSchedule(p, clock, {limit, wake = e => e.at, until} = {}) {
    const emits = [];
    const on = list => {
        emits.push(list);
        if (!p.running || (list.length && list.every(e => e.human))) return; // mới hẹn lướt, chưa lên lượt đăng
        const done = list.filter(e => e.status !== 'pending').length;
        if (until ? until(list) : done >= (limit ?? emits[0].length)) return p.stop();
        const next = list.filter(e => e.status === 'pending').sort((a, b) => a.at - b.at)[0];
        clock.t = next ? Math.max(clock.t, wake(next)) : new Date(clock.t).setHours(24, 0, 0, 0);
    };
    bus.on('douyinPlan', on);
    try {
        await p.start();
    } finally {
        bus.off('douyinPlan', on);
    }
    return emits;
}
const statuses = list => list.map(e => e.status);

test('LOGIC-02 TC-25 5 khung chạy từ 00:00 → 5 mục pending, mỗi mốc nằm trong khung của nó; Dừng → bỏ khỏi lịch', async () => {
    const clock = {t: at(17, 0)};
    const hours = [6, 9, 12, 18, 21];
    const p = makeScheduler({douyinTimes: hours.map(h => `${h}:00-${h + 1}:00`).join(', ')}, {now: () => clock.t});
    const emits = await runSchedule(p, clock, {limit: 0});
    assert.deepEqual(statuses(emits[0]), Array(5).fill('pending'));
    emits[0].forEach((e, i) => assert.ok(e.at >= at(17, hours[i]) && e.at < at(17, hours[i] + 1), String(i)));
    assert.deepEqual(emits.at(-1), []);
    assert.equal(p.calls.tiktok.length, 0);
});

test('LOGIC-02 TC-26 "Lịch đã lên" gộp lịch video, group và TikTok, xếp theo giờ', () => {
    const r = src('renderer.js');
    const code = r.slice(r.indexOf('const fmtTime = ts'), r.indexOf("ipcRenderer.on('state'"));
    const handlers = {};
    let rows = [];
    new Function('$', 'document', 'ipcRenderer', 'STATUS_ICONS', 'paintCalendar', code)(
        () => ({replaceChildren: (...els) => { rows = els; }}), {createElement: () => ({})}, {on: (ch, h) => { handlers[ch] = h; }},
        {done: '✅', skip: '⏭️', pending: '⬜'}, () => {}); // tab lịch (paintCalendar) có test riêng ở dayPlan.test.js
    handlers.plan(null, [{at: 300, status: 'pending', text: 'video'}]);
    handlers.groupPlan(null, [{at: 100, status: 'done', text: 'group'}]);
    handlers.douyinPlan(null, [{at: 200, status: 'skip', text: 'tiktok'}]);
    assert.deepEqual(rows.map(e => e.textContent.split(' ').pop()), ['group', 'tiktok', 'video']);
    assert.match(src('main.js'), /'groupPlan', 'douyinPlan'\]\) bus\.on/);
});

test('LOGIC-02 TC-27 rand luôn ra video crawl, 3 khung → khung 1, 2 crawl, khung 3 bắt buộc sản phẩm', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({douyinTimes: TIMES3}, {now: () => clock.t, rand: () => 0.9, search: [V.v4]});
    const emits = await runSchedule(p, clock);
    assert.deepEqual(p.calls.localize, [{id: '1003', style: 'vlog'}, {id: '1002', style: 'vlog'}, {id: '1004', style: 'product'}]);
    assert.deepEqual(statuses(emits.at(-1)), ['done', 'done', 'done']);
    assert.equal(p.state.productDay, '2026-12-17');
});

test('LOGIC-02 TC-28 khung 1 đã đăng sản phẩm, rand ra crawl → khung cuối là crawl', async () => {
    const p = makeScheduler({}, {rand: () => 0.2, search: [V.v4]});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), true);
    p.rand = () => 0.9;
    assert.equal(await p.runSlot(slotAt(17, 20), 0), true);
    assert.deepEqual(p.calls.localize.map(c => c.style), ['product', 'vlog']);
});

test('LOGIC-02 TC-29 chỉ tick 1 khung → luôn là sản phẩm', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({}, {now: () => clock.t, rand: () => 0.9, search: [V.v4, V.v2]});
    const emits = await runSchedule(p, clock, {until: () => p.calls.localize.length === 2}); // 2 ngày liên tiếp
    assert.deepEqual(p.calls.localize.map(c => c.style), ['product', 'product']);
    assert.deepEqual(emits.at(-1).map(e => new Date(e.at).getDate()), [18]); // FEAT-029 BR-6: sang ngày mới bỏ mục hôm qua
});

test('FEAT-029 TC-9 Bắt đầu sau khung cuối → không lỗi, không hẹn mục nào; qua 00:00 lên đủ khung ngày mới', async () => {
    const clock = {t: at(17, 22)};
    const p = makeScheduler({douyinTimes: TIMES3}, {now: () => clock.t});
    const emits = await runSchedule(p, clock, {until: list => list.length > 0});
    assert.deepEqual(emits[0], []);
    assert.deepEqual(emits[1].map(e => [new Date(e.at).getDate(), e.status]), [[18, 'pending'], [18, 'pending'], [18, 'pending']]);
    assert.equal(p.calls.telegram.length, 0); // không báo "dừng do lỗi"
});

test('LOGIC-02 TC-30 sản phẩm đăng lỗi → chưa tính có sản phẩm, khung cuối vẫn bị ép', async () => {
    const p = makeScheduler({}, {rand: () => 0.2, search: [V.v4], localizeFail: ['1004']});
    assert.equal(await p.runSlot(slotAt(17, 8), 1), false);
    p.rand = () => 0.9;
    assert.equal(p.state.productDay, '');
    assert.equal(p.pickKind(slotAt(17, 20), 0), 'product');
});

test('LOGIC-02 TC-31 khung 23:00 đăng xong sau 0 giờ tính cho ngày của khung; ngày mới tính lại', async () => {
    const p = makeScheduler({}, {now: () => at(18, 0, 30), rand: () => 0.9, search: [V.v4]});
    assert.equal(await p.runSlot(slotAt(17, 23), 0), true);
    assert.equal(p.state.productDay, '2026-12-17');
    assert.equal(p.pickKind(slotAt(17, 23), 0), 'vlog');
    assert.equal(p.pickKind(slotAt(18, 8), 0), 'product');
});

test('LOGIC-02 TC-32 từ khoá A hết video hoặc lỗi, B còn → lấy video của B, thứ tự từ khoá nào cũng vậy', async () => {
    for (const a of [[V.v1], new Error('HTTP 500')]) for (const r of [0, 0.99]) {
        const p = makeScheduler({douyinKeywords: 'A\nB'}, {rand: () => r, search: {A: a, B: [V.v2]}});
        p.ids.add('1001', 'Douyin');
        assert.equal((await p.nextProduct('dctx')).aweme.aweme_id, '1002');
    }
});

test('LOGIC-02 TC-33 mọi từ khoá hết video → bỏ khung, 1 Telegram mỗi khung, không lấy video crawl, khung sau vẫn chạy', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({douyinTimes: TIMES3, douyinKeywords: 'A\nB'}, {now: () => clock.t, rand: () => 0.2});
    p.nextVlog = async () => assert.fail('không được lấy video crawl');
    const emits = await runSchedule(p, clock);
    assert.deepEqual(statuses(emits.at(-1)), ['skip', 'skip', 'skip']);
    assert.equal(p.calls.search.length, 6);
    assert.equal(p.calls.telegram.length, 3);
    assert.match(p.calls.telegram[0], /Bỏ khung[\s\S]*video sản phẩm[\s\S]*không còn video/);
    assert.equal(p.calls.tiktok.length, 0);
});

test('LOGIC-02 TC-34 đăng lỗi 3 video liên tiếp → dừng thử, 1 Telegram kèm lý do, không đổi loại', async () => {
    // FEAT-025 BR-2: mỗi video lỗi loại từ khoá của nó → cần 4 từ khoá để vẫn chạm trần 3 lần thử (BR-5)
    const p = makeScheduler({douyinKeywords: 'k1\nk2\nk3\nk4'},
        {rand: () => 0.2, search: [V.v1, V.v2, V.v3, V.v4], localizeFail: ['1001', '1002', '1003', '1004']});
    p.nextVlog = async () => assert.fail('không được đổi loại');
    assert.equal(await p.runSlot(slotAt(17, 8), 1), false);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002', '1003']);
    assert.equal(p.calls.telegram.length, 1);
    assert.match(p.calls.telegram[0], /1003: tải lỗi/);
});

test('LOGIC-02 TC-35 hết video crawl → bỏ khung, báo Telegram, không thay bằng sản phẩm; khung sau vẫn chạy', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({douyinTimes: TIMES3}, {now: () => clock.t, rand: () => 0.9, channels: {A: [], B: []}, search: [V.v4]});
    const emits = await runSchedule(p, clock);
    assert.deepEqual(statuses(emits.at(-1)), ['skip', 'skip', 'done']);
    assert.equal(p.calls.search.length, 1); // chỉ khung cuối (bắt buộc sản phẩm) tìm từ khoá
    assert.equal(p.calls.telegram.filter(t => /Bỏ khung[\s\S]*video crawl/.test(t)).length, 2);
});

test('LOGIC-02 TC-36 tab Facebook còn cấu hình Douyin → chỉ crawl URL Pinterest, không có luồng hay Chrome Douyin', async () => {
    const p = makePipeline({pinterestEnabled: true, searchUrls: 'https://www.pinterest.com/search/videos/?q=a'});
    let touched = 0;
    p.ctx = new Proxy({}, {get: () => { touched++; p.running = false; throw new Error('dừng test'); }});
    await p.loop();
    assert.ok(touched >= 1);
    assert.doesNotMatch(src('pipeline.js'), /douyin/i);
    const main = src('main.js');
    assert.doesNotMatch(main.slice(main.indexOf('async function startPipeline'), main.indexOf("ipcMain.handle('start'")), /douyin/i);
});

test('LOGIC-02 TC-37 không có URL Pinterest/Xiaohongshu → báo chưa có nguồn crawl dù đã nhập kênh Douyin', async () => {
    await assert.rejects(makePipeline().loop(), /Chưa bật nguồn crawl nào \(Pinterest \/ Xiaohongshu\)/);
});

test('LOGIC-02 TC-38 tạo lại lịch sau khi khung 08:00 đã chạy → không hẹn lại, vẫn nhớ hôm nay đã có sản phẩm', async () => {
    const dir = tmp();
    const clock = {t: at(17, 7)};
    const cfg = {douyinTimes: '08:00-09:00, 20:00-21:00'};
    await runSchedule(makeScheduler(cfg, {dir, now: () => clock.t, rand: () => 0.2, search: [V.v4]}), clock, {limit: 1});
    assert.ok(clock.t < at(17, 9));
    const p = makeScheduler(cfg, {dir, now: () => clock.t, rand: () => 0.9});
    assert.equal(p.pickKind(slotAt(17, 20), 0), 'vlog');
    const emits = await runSchedule(p, clock, {limit: 0});
    // FEAT-029 D-3: lịch ngày chung giữ lượt 08:00 đã chạy (BR-6), chỉ còn 20:00 chờ
    assert.deepEqual(emits[0].map(e => [new Date(e.at).getHours(), e.status]), [[8, 'done'], [20, 'pending']]);
});

test('LOGIC-02 TC-39 file trạng thái thiếu hoặc hỏng → coi như chưa chạy gì', () => {
    const dir = tmp();
    assert.deepEqual(makeScheduler({}, {dir}).state, {after: 0, productDay: ''});
    for (const bad of ['{hỏng', 'null', '{"after":"x"}']) {
        fs.writeFileSync(path.join(dir, 'douyin', 'schedule.json'), bad);
        assert.deepEqual(makeScheduler({}, {dir}).state, {after: 0, productDay: ''}, bad);
    }
});

test('LOGIC-02 TC-40 Dừng lúc chờ → thoát ngay; Dừng lúc lồng tiếng → kill tiến trình, không đăng TikTok', async () => {
    const waiting = makeScheduler({}, {now: () => at(17, 0)});
    const t = Date.now();
    const done = waiting.start();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(statuses(waiting.plan)[0], 'pending');
    waiting.stop();
    await done;
    assert.ok(Date.now() - t < 1500);
    assert.deepEqual(waiting.plan, []);

    const killed = [];
    const p = makeScheduler({}, {rand: () => 0.2, search: [V.v4], kill: c => killed.push(c.pid)});
    p.io.localizeOne = async (ctx, env, aweme, o) => {
        o.onChild({pid: 7});
        p.stop();
        return {file: null, output: path.join(p.cfg.dataDir, 'x.mp4')};
    };
    assert.equal(await p.runSlot(slotAt(17, 8), 0), false);
    assert.deepEqual(killed, [7]);
    assert.equal(p.calls.tiktok.length, 0);
    assert.equal(p.calls.telegram.length, 0);
});

// FEAT-029 BR-7 thay luật bỏ khung quá giờ của LOGIC-02 TC-41
test('FEAT-029 TC-14 tới lượt khi khung đã quá giờ kết thúc nhưng còn trong ngày → vẫn đăng, không báo bỏ', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({douyinTimes: TIMES3}, {now: () => clock.t, rand: () => 0.2, search: [V.v4, V.v2, V.v1]});
    const emits = await runSchedule(p, clock, {wake: e => (e.at < at(17, 9) ? at(17, 9, 40) : e.at)});
    assert.deepEqual(statuses(emits.at(-1)), ['done', 'done', 'done']);
    assert.equal(p.calls.localize.length, 3);
    assert.equal(p.calls.telegram.filter(t => /Bỏ khung/.test(t)).length, 0);
});

test('FEAT-029 TC-15 lượt TikTok 23:xx bị việc khác giữ hàng đợi tới 00:10 → bỏ, Telegram lý do "đã qua ngày"', async () => {
    const clock = {t: at(17, 23)};
    const p = makeScheduler({dayHours: '23=tiktok'}, {now: () => clock.t, search: [V.v4]});
    let release;
    const busy = runJob('Đăng video', () => new Promise(r => { release = r; }));
    const run = runSchedule(p, clock, {until: list => list.some(e => e.status === 'skip')});
    try {
        for (let i = 0; i < 30; i++) await tick();
        assert.equal(p.calls.localize.length, 0); // đang chờ lượt, chưa đăng
        clock.t = at(18, 0, 10);
    } finally {
        release();
    }
    await busy;
    const emits = await run;
    assert.deepEqual(statuses(emits.at(-1)), ['skip']);
    assert.equal(p.calls.localize.length, 0);
    assert.match(p.calls.telegram.find(t => /đã qua ngày/.test(t)), /Bỏ khung đăng TikTok[\s\S]*Lý do: đã qua ngày/);
});

test('FEAT-029 TC-14 việc Facebook và TikTok tới cùng lúc → chỉ một chạy, TikTok chờ xong mới đăng', async () => {
    const clock = {t: at(17, 8)};
    const p = makeScheduler({dayHours: '8=tiktok'}, {now: () => clock.t, rand: () => 0, search: [V.v4]});
    let release;
    const busy = runJob('Đăng group', () => new Promise(r => { release = r; }));
    const run = runSchedule(p, clock);
    try {
        for (let i = 0; i < 30; i++) await tick();
        assert.equal(p.calls.tiktok.length, 0);
    } finally {
        release();
    }
    await busy;
    const emits = await run;
    assert.deepEqual(statuses(emits.at(-1)), ['done']);
    assert.equal(p.calls.tiktok.length, 1);
});

test('FEAT-029 TC-69, AC-21 lượt TikTok đang xếp hàng thì bị bỏ tích → tới lượt không đăng, không báo bỏ khung', async () => {
    const p = makeScheduler({dayHours: '8=tiktok'}, {now: () => at(17, 8), rand: () => 0, search: [V.v4]});
    let release;
    const busy = runJob('Đăng group', () => new Promise(r => { release = r; }));
    const run = p.start();
    try {
        for (let i = 0; i < 30; i++) await tick();
        assert.deepEqual(statuses(p.plan), ['pending']);
        setDayConfig({...p.cfg, jobTiktok: false});
        release();
        await busy;
        for (let i = 0; i < 30; i++) await tick();
        assert.equal(p.calls.tiktok.length, 0);
        assert.equal(p.calls.telegram.length, 0);
        assert.deepEqual(p.plan, []);
        assert.equal(p.running, true);
    } finally {
        p.stop();
        await run;
        setDayConfig(null);
    }
});

// FEAT-029 verify #24: lịch TikTok đang ngủ thì đổi bảng tổng (before → after) → lên lại ngay; đồng hồ nhảy tới lượt sớm nhất,
// đăng xong 1 lượt thì Dừng
async function tiktokChange(now, before, after) {
    const clock = {t: now};
    const p = makeScheduler({dayHours: before}, {now: () => clock.t, rand: () => 0, search: [V.v4]});
    const emits = [];
    const on = list => {
        emits.push(list);
        if (!p.running) return;
        if (emits.length === 1) return void setImmediate(() => setDayConfig({...p.cfg, dayHours: after})); // lúc đang ngủ
        if (list.some(e => e.status === 'done')) return p.stop();
        const next = list.find(e => e.status === 'pending');
        if (next) clock.t = Math.max(clock.t, next.at);
    };
    bus.on('douyinPlan', on);
    try {
        await p.start();
    } finally {
        bus.off('douyinPlan', on);
        setDayConfig(null);
    }
    return {p, emits};
}

test('FEAT-029 TC-27 lịch TikTok đang chờ 00:00, 08:00 đổi dòng 09 sang Đăng TikTok → hẹn 09:00 ngay, tới giờ thì đăng', async () => {
    const {p, emits} = await tiktokChange(at(17, 8), '20=post', '9=tiktok,20=post');
    assert.deepEqual(emits[0], []);
    assert.deepEqual(emits[1].map(e => [e.at, e.status]), [[at(17, 9), 'pending']]);
    assert.deepEqual(emits.at(-1).map(e => [e.at, e.status]), [[at(17, 9), 'done']]);
    assert.equal(p.calls.tiktok.length, 1);
});

test('FEAT-029 TC-28 lịch TikTok đang chờ lượt 15:00, 09:30 thêm giờ 10 → đăng lượt 10 trước, lượt 15 vẫn chờ', async () => {
    const {p, emits} = await tiktokChange(at(17, 9, 30), '15=tiktok', '10=tiktok,15=tiktok');
    assert.deepEqual(emits[0].map(e => e.at), [at(17, 15)]);
    const posted = emits.find(list => list.some(e => e.status === 'done')); // emit cuối (sau Dừng) đã bỏ mục pending
    assert.deepEqual(posted.map(e => [e.at, e.status]), [[at(17, 10), 'done'], [at(17, 15), 'pending']]);
    assert.equal(p.calls.tiktok.length, 1);
});

// ================= FEAT-024: 3 nút test Douyin theo kênh =================
const env24 = (...posted) => {
    const dir = tmp();
    const store = new ChannelStore(path.join(dir, 'channels.txt'));
    posted.forEach(v => store.add('S', v, 'posted'));
    return {store, ids: new IdStore(path.join(dir, 'crawled_ids.txt')), queueFile: path.join(dir, 'douyin', 'queue.json'), secUid: 'S'};
};
const vn = s => Math.floor(Date.parse(`${s}+07:00`) / 1000); // giờ VN → create_time (giây)
const MOC = aw('2000', vn('2026-12-16T16:30:00'));
const T1600 = aw('2001', vn('2026-12-16T16:00:00')), T1500 = aw('2002', vn('2026-12-16T15:00:00'));

test('FEAT-024 TC-1 video mới nhất theo create_time vào hàng chờ, 1 mục mới', () => {
    const e = env24();
    assert.equal(enqueueNew([V.v1, V.v3, V.v2], e), V.v3);
    assert.deepEqual(loadQueue(e.queueFile), [{secUid: 'S', awemeId: '1003', createTime: 300}]);
});

test('FEAT-024 TC-2 video ghim cũ ở đầu danh sách → chọn video mới nhất, không chọn video ghim', () => {
    const e = env24();
    assert.equal(enqueueNew([aw('900', 50), V.v2, V.v3], e).aweme_id, '1003');
});

test('FEAT-024 TC-3 video mới nhất đã có trong lịch sử kênh → null, không tạo hàng chờ', () => {
    const e = env24(V.v3);
    assert.equal(enqueueNew([V.v3, V.v2], e), null);
    assert.equal(fs.existsSync(e.queueFile), false);
});

test('FEAT-024 TC-4 video mới nhất đã crawl → không thêm', () => {
    const e = env24();
    e.ids.add('1003', 'Douyin');
    assert.equal(enqueueNew([V.v3], e), null);
    assert.deepEqual(loadQueue(e.queueFile), []);
});

test('FEAT-024 TC-5 video mới nhất đã ở hàng chờ → không thêm trùng', () => {
    const e = env24();
    enqueueNew([V.v3], e);
    assert.equal(enqueueNew([V.v3], e), null);
    assert.equal(loadQueue(e.queueFile).length, 1);
});

test('FEAT-024 hàng chờ: file thiếu/hỏng → [], ghi xong không còn file .tmp', () => {
    const e = env24();
    assert.deepEqual(loadQueue(e.queueFile), []);
    saveQueue(e.queueFile, [{awemeId: '1'}, {x: 1}]);
    assert.equal(fs.existsSync(`${e.queueFile}.tmp`), false);
    assert.deepEqual(loadQueue(e.queueFile), [{awemeId: '1'}]);
    fs.writeFileSync(e.queueFile, '{hỏng');
    assert.deepEqual(loadQueue(e.queueFile), []);
});

test('FEAT-024 TC-6 ô trống / link video / từ khoá → lỗi nhập kênh; link kênh hoặc secUid → secUid', () => {
    for (const bad of ['', '  ', 'https://www.douyin.com/video/7312345678901234567', 'cây lau nhà', 'https://www.douyin.com/user/']) {
        assert.throws(() => parseChannel(bad), /Nhập link kênh Douyin/, bad);
    }
    assert.equal(parseChannel('https://www.douyin.com/user/MS4wLjABAAAAx-y_z?from=x'), 'MS4wLjABAAAAx-y_z');
    assert.equal(parseChannel(' MS4wLjABAAAAx-y_z '), 'MS4wLjABAAAAx-y_z');
});

test('FEAT-024 TC-7 mốc 16:30, video 16:00 và 15:00 → chọn 16:00, ghi lịch sử crawled, thành video cũ nhất', () => {
    const e = env24(MOC);
    assert.equal(claimBackfill([MOC, T1500, T1600], e), T1600);
    assert.equal(e.store.oldest('S').awemeId, '2001');
    const reread = new ChannelStore(e.store.file);
    assert.deepEqual(reread.items.get('2001'), {secUid: 'S', awemeId: '2001', createTime: T1600.create_time, status: 'crawled'});
});

test('FEAT-024 TC-8 video đăng đúng bằng mốc → không chọn', () => {
    const e = env24(MOC);
    assert.equal(claimBackfill([aw('2003', MOC.create_time), T1500], e), T1500);
    assert.equal(claimBackfill([aw('2004', MOC.create_time)], env24(MOC)), null);
});

test('FEAT-024 TC-9 video cũ hơn mốc nhưng đã crawl → bỏ, chọn video kế tiếp', () => {
    const e = env24(MOC);
    e.ids.add('2001', 'Douyin');
    assert.equal(claimBackfill([T1600, T1500], e), T1500);
});

test('FEAT-024 TC-10 gọi 2 lần liên tiếp → lần 2 cũ hơn lần 1', () => {
    const e = env24(MOC);
    const list = [MOC, T1600, T1500];
    assert.equal(claimBackfill(list, e), T1600);
    assert.equal(claimBackfill(list, e), T1500);
});

test('FEAT-024 TC-11 kênh chưa có lịch sử → video mới nhất, ghi lịch sử', () => {
    const e = env24();
    assert.equal(claimBackfill([T1500, T1600], e), T1600);
    assert.equal(e.store.has('2001'), true);
});

test('FEAT-024 TC-12 mọi video mới hơn hoặc bằng mốc → null, lịch sử không đổi', () => {
    const e = env24(T1500);
    const before = fs.readFileSync(e.store.file, 'utf8');
    assert.equal(claimBackfill([MOC, T1600, aw('2005', T1500.create_time)], e), null);
    assert.equal(fs.readFileSync(e.store.file, 'utf8'), before);
});

test('FEAT-024 TC-13/14 nút lồng tiếng: chưa có video thì báo lỗi trước khi mở Chrome, không gọi đăng TikTok', () => {
    const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const main = src('main.js');
    const dub = main.slice(main.indexOf("'douyin-test-dub'"), main.indexOf('// Nghe thử giọng'));
    assert.ok(dub.indexOf('Chưa có video: bấm Crawl video mới hoặc Lấy video cũ hơn trước') < dub.indexOf('runTest('));
    assert.ok(dub.includes('localizeOne('));
    assert.doesNotMatch(dub, /postDouyin|uploadToTiktok/);
    for (const t of ['douyin-new', 'douyin-backfill', 'douyin-dub']) assert.ok(src('index.html').includes(`data-test="${t}"`));
});

test('FEAT-024 TC-15 lỗi phiên Douyin → SESSION_EXPIRED, lỗi khác giữ nguyên', () => {
    const seen = [];
    const err = sessionError(new DouyinSessionError('cookie hết hạn'), e => seen.push(e.reason));
    assert.match(err.message, /^SESSION_EXPIRED /);
    assert.deepEqual(seen, ['cookie hết hạn']);
    const other = new Error('HTTP 500');
    assert.equal(sessionError(other, () => seen.push('x')), other);
    assert.equal(seen.length, 1);
});

test('FEAT-024 TC-15 lỗi phiên ở 3 nút: chưa ghi hàng chờ/lịch sử, renderer hiện lý do; banner lấy từ trạng thái chung (FEAT-042)', async () => {
    const e = env24();
    const fail = async () => { throw new DouyinSessionError('hết hạn'); };
    for (const pick of [enqueueNew, claimBackfill]) {
        await assert.rejects(async () => pick(await fail(), e), DouyinSessionError);
    }
    assert.equal(fs.existsSync(e.queueFile), false);
    assert.equal(fs.existsSync(e.store.file), false);
    const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const main = src('main.js');
    for (const [from, to] of [["'douyin-test-new'", "'douyin-test-backfill'"], ["'douyin-test-backfill'", "'douyin-test-dub'"],
        ["'douyin-test-dub'", '// Nghe thử giọng']]) {
        assert.match(main.slice(main.indexOf(from), main.indexOf(to)), /throw sessionError\(e\)/, from);
    }
    const r = src('renderer.js');
    const fn = r.slice(r.indexOf('async function testDouyinChannel'), r.indexOf('// FEAT-023 LOGIC-01'));
    assert.match(main, /loadSession\(cfg\.dataDir\)\.status === 'expired' \? \['tiktok:Douyin'\]/);
    assert.match(fn, /replace\(\/\^SESSION_EXPIRED \/, ''\)/);
});

// PMO trả về #12: test Douyin theo kênh thuộc tab Đăng TikTok, không để chung tab Test của Đăng video Facebook
test('FEAT-024 nút test Douyin theo kênh nằm trong tab Đăng TikTok, không nằm trong tab Test Facebook', () => {
    const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
    const block = (from, to) => html.slice(html.indexOf(from), html.indexOf(to));
    const fbTest = block('id="testView"', 'id="featTiktok"');
    const tiktok = block('id="featTiktok"', 'id="dlgTiktok"');
    for (const id of ['id="tDyChannel"', 'data-test="douyin-new"', 'data-test="douyin-backfill"', 'data-test="douyin-dub"',
        'id="tDyResult"']) {
        assert.ok(tiktok.includes(id), `${id} phải ở tab Đăng TikTok`);
        assert.ok(!fbTest.includes(id), `${id} không được ở tab Test Facebook`);
    }
});

// ================= FEAT-024 LOGIC-01: nút 3 báo rõ file gốc, tải mới/dùng lại, log từng bước =================
const logsOf = async run => {
    const lines = [];
    const on = e => lines.push(e.msg.replace(/^\[[^\]]+\] /, ''));
    bus.on('log', on);
    try {
        return {result: await run(), lines};
    } finally {
        bus.off('log', on);
    }
};
const indexOfLine = (lines, re) => lines.findIndex(l => re.test(l));

test('LOGIC-01 TC-17 file chưa có → tải mới, trả đường dẫn gốc, reused=false', async () => {
    const dir = tmp();
    const downloads = [];
    const r = await fetchVideo(null, V.v1, dir, {download: async (urls, file) => (downloads.push(file), fs.writeFileSync(file, 'x'))});
    assert.equal(r.file, path.join(dir, 'douyin_1001.mp4'));
    assert.equal(r.reused, false);
    assert.deepEqual(downloads, [r.file]);
});

test('LOGIC-01 TC-18 file douyin_<id>.mp4 đã có → không tải, reused=true, vẫn trả đường dẫn gốc', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'douyin_1001.mp4'), 'cũ');
    let called = 0;
    const r = await fetchVideo(null, V.v1, dir, {download: async () => { called++; }});
    assert.equal(called, 0);
    assert.equal(r.reused, true);
    assert.equal(r.file, path.join(dir, 'douyin_1001.mp4'));
});

test('LOGIC-01 TC-19 không sub → localizeOne trả file gốc, output null, lý do; IPC trả object, UI hiện cả hai', async () => {
    const {io} = localizeIo(null);
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io});
    assert.deepEqual({file: r.file, reused: r.reused, output: r.output, error: r.error},
        {file: '/v/a.mp4', reused: false, output: null, error: 'Video không có sub'});
    const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const main = src('main.js');
    const dub = main.slice(main.indexOf("'douyin-test-dub'"), main.indexOf('// Nghe thử giọng'));
    assert.doesNotMatch(dub, /throw new Error\(res\.error\)/);
    assert.match(dub, /return \{awemeId: String\(awemeId\), file, reused, output, error\}/);
    const renderer = src('renderer.js');
    const fnSrc = renderer.slice(renderer.indexOf('function dubResultText'), renderer.indexOf('// FEAT-023 LOGIC-01'));
    const dubResultText = new Function(`${fnSrc}; return dubResultText;`)();
    assert.equal(dubResultText({file: '/v/a.mp4', reused: true, output: null, error: 'Video không có sub'}),
        '⚠️ File gốc: /v/a.mp4 (dùng lại file đã có) · Không có file lồng tiếng: Video không có sub');
    assert.equal(dubResultText({file: '/v/a.mp4', reused: false, output: '/o.mp4', error: null}),
        '✅ File gốc: /v/a.mp4 (tải mới) · File lồng tiếng: /o.mp4');
});

test('LOGIC-01 TC-20 localizeOne log lần lượt: dùng lại + đường dẫn, sub, lồng tiếng + đường dẫn, chèn nhạc + đường dẫn', async () => {
    const {io} = localizeIo('/v/a_vi.mp4');
    io.fetchVideo = async (ctx, aweme) => ({file: '/v/a.mp4', aweme, reused: true});
    io.findCaptions = async () => [{text: '你好'}];
    const {result, lines} = await logsOf(() => localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io}));
    assert.equal(result.reused, true);
    const steps = [/Dùng lại file đã có: \/v\/a\.mp4$/, /Có caption Douyin/, /Lồng tiếng xong: \/v\/a_vi\.mp4$/,
        /Chèn nhạc xong: \/v\/a_vi\.mp4\.music\.mp4$/].map(re => indexOfLine(lines, re));
    assert.ok(steps.every(i => i >= 0), JSON.stringify(lines));
    assert.deepEqual([...steps].sort((a, b) => a - b), steps);
    // tải mới → log "Tải xong", không log "Dùng lại"
    const fresh = await logsOf(() => localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, io: localizeIo('/o.mp4').io}));
    assert.ok(indexOfLine(fresh.lines, /Tải xong: \/v\/a\.mp4$/) >= 0);
    assert.equal(indexOfLine(fresh.lines, /Dùng lại file/), -1);
    assert.ok(indexOfLine(fresh.lines, /Không có caption Douyin/) >= 0);
});

test('LOGIC-01 TC-21 vlog không sub → log lý do kèm file gốc, không log chèn nhạc hay lồng tiếng (FEAT-042 BR-1)', async () => {
    const {io} = localizeIo(null);
    const {result, lines} = await logsOf(() => localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, style: 'vlog', io}));
    assert.equal(result.output, null);
    assert.ok(indexOfLine(lines, /video không có sub — không render \(file gốc: \/v\/a\.mp4\)$/) >= 0, JSON.stringify(lines));
    assert.equal(indexOfLine(lines, /Chèn nhạc xong/), -1);
    assert.equal(indexOfLine(lines, /Lồng tiếng xong/), -1);
});

// ================= FEAT-024 BUG-01: bỏ "Việt hóa Douyin", thêm nút Test 1 luồng =================
const between = (text, from, to) => {
    const start = text.indexOf(from), end = text.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `không thấy đoạn ${from} … ${to}`);
    return text.slice(start, end);
};
const tick = () => new Promise(r => setTimeout(r, 5));

test('BUG-01 TC-43 không còn ô, nút, lệnh "Việt hóa Douyin"', () => {
    const html = src('index.html');
    for (const s of ['id="tDouyinInput"', 'id="tDouyinCount"', 'data-test="douyin"', 'Việt hóa video']) assert.ok(!html.includes(s), s);
    for (const f of ['renderer.js', 'main.js']) assert.ok(!src(f).includes('test-douyin'), f);
    assert.doesNotMatch(src('renderer.js'), /testDouyin\b|douyinResults/);
});

test('BUG-01 TC-44 ô chất lượng, nút Dừng, nút test nằm trong featTiktok; mọi data-test có trong TESTS', () => {
    const html = src('index.html');
    const tab = between(html, 'id="featTiktok"', 'id="dlgTiktok"');
    for (const s of ['id="tDouyinQuality"', 'id="btnDouyinStop"', 'id="douyinStatus"', 'id="tDyKind"',
        'data-test="douyin-flow"', 'data-test="douyin-new"', 'data-test="douyin-backfill"', 'data-test="douyin-dub"',
        'value="product"', 'value="vlog"']) assert.ok(tab.includes(s), s);
    const tests = between(src('renderer.js'), 'const TESTS = {', '\n};');
    for (const [, key] of html.matchAll(/data-test="([\w-]+)"/g)) assert.match(tests, new RegExp(`^    '?${key}'?:`, 'm'));
});

test('BUG-01 TC-45 loại sản phẩm: video chưa crawl → đăng đúng 1 lần, ghi posted, không kiểm kênh', async () => {
    const p = makeScheduler({}, {kind: 'product', search: [V.v1, V.v4]});
    p.ids.add('1001', 'Douyin');
    assert.equal((await p.runOnce('product')).aweme_id, '1004');
    assert.equal(p.calls.tiktok.length, 1);
    assert.equal(p.calls.fetch.length, 0);
    assert.equal(new ChannelStore(p.store.file).items.get('1004').status, 'posted');
    assert.equal(p.running, false);
});

test('BUG-01 TC-46 video sản phẩm đầu không sub → đăng video sau, tổng 1 lần đăng', async () => {
    // FEAT-025 BR-2: từ khoá của video không sub bị loại → video sau lấy từ từ khoá còn lại
    const p = makeScheduler({douyinKeywords: 'k1\nk2'}, {kind: 'product', search: [V.v1, V.v2]});
    const localize = p.io.localizeOne;
    p.io.localizeOne = async (ctx, env, aweme, o) => {
        const r = await localize(ctx, env, aweme, o);
        return aweme.aweme_id === '1001' ? {...r, output: null, error: 'Video không có sub'} : r;
    };
    assert.equal((await p.runOnce('product')).aweme_id, '1002');
    assert.equal(p.calls.tiktok.length, 1);
});

test('BUG-01 TC-47 test xong schedule.json không đổi, không phát lịch; khung cuối ngày vẫn bị ép là sản phẩm', async () => {
    const dir = tmp();
    const file = path.join(dir, 'douyin', 'schedule.json');
    fs.mkdirSync(path.dirname(file));
    const before = JSON.stringify({after: at(17, 8), productDay: '2026-12-16'});
    fs.writeFileSync(file, before);
    let emitted = 0;
    const on = () => { emitted++; };
    bus.on('douyinPlan', on);
    try {
        await makeScheduler({}, {dir, kind: 'product', search: [V.v4], now: () => at(17, 10)}).runOnce('product');
    } finally {
        bus.off('douyinPlan', on);
    }
    assert.equal(emitted, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(makeScheduler({}, {dir, rand: () => 0.9}).pickKind(slotAt(17, 20), 0), 'product');
});

test('BUG-01 TC-48 loại kênh có video mới → kiểm kênh, vào hàng chờ rồi đăng chính video đó, trả cả mô tả', async () => {
    const p = makeScheduler({}, {kind: 'vlog'});
    p.io.fetchDetail = async () => ({...V.v3, desc: 'mô tả'});
    const video = await p.runOnce('vlog');
    assert.deepEqual(queueOf(p), ['1003']);
    assert.deepEqual([video.aweme_id, video.create_time, video.desc], ['1003', 300, 'mô tả']);
    assert.equal(p.calls.tiktok.length, 1);
    assert.equal(p.calls.search.length, 0);
});

test('BUG-01 TC-49 kênh không có video mới, hàng chờ trống → đăng video cũ hơn', async () => {
    const p = makeScheduler({}, {kind: 'vlog'});
    p.store.add('A', V.v3, 'posted');
    assert.equal((await p.runOnce('vlog')).aweme_id, '1002');
    assert.equal(p.calls.tiktok.length, 1);
});

test('BUG-01 TC-50 chỉ kiểm mục của loại cần test; thiếu khung giờ hoặc mục loại kia vẫn chạy', () => {
    assert.throws(() => makeScheduler({douyinKeywords: ''}, {kind: 'product'}), /chưa có từ khoá sản phẩm$/);
    assert.throws(() => makeScheduler({douyinChannels: 'https://x.com/user/a'}, {kind: 'vlog'}), /chưa có link kênh Douyin hợp lệ$/);
    makeScheduler({douyinTimes: '', douyinChannels: ''}, {kind: 'product'});
    makeScheduler({douyinTimes: '', douyinKeywords: ''}, {kind: 'vlog'});
});

test('BUG-01 TC-51 hết video hoặc 3 video đều lỗi → ném lỗi kèm lý do, không đổi loại', async () => {
    const empty = makeScheduler({}, {kind: 'product'});
    empty.nextVlog = async () => assert.fail('không được đổi loại');
    await assert.rejects(empty.runOnce('product'), /Không còn video chưa đăng/);
    const bad = makeScheduler({douyinKeywords: 'k1\nk2\nk3\nk4'},
        {kind: 'product', search: [V.v1, V.v2, V.v3, V.v4], localizeFail: ['1001', '1002', '1003', '1004']});
    bad.nextVlog = empty.nextVlog;
    await assert.rejects(bad.runOnce('product'), /tải lỗi/);
    assert.equal(bad.calls.localize.length, 3);
    assert.equal(bad.calls.tiktok.length, 0);
});

test('BUG-01 TC-52 lỗi phiên khi tìm từ khoá hoặc lấy video kênh → vẫn là DouyinSessionError', async () => {
    const expired = new DouyinSessionError('HTTP 403');
    await assert.rejects(makeScheduler({}, {kind: 'product', search: {k1: expired}}).runOnce('product'), DouyinSessionError);
    await assert.rejects(makeScheduler({}, {kind: 'vlog', channels: {A: expired, B: expired}}).runOnce('vlog'), DouyinSessionError);
});

// Chạy đúng đoạn code lịch / test 1 luồng của main.js với Electron và TiktokScheduler giả
function mainHarness({openChrome = async () => 'dctx', runOnce}) {
    const main = src('main.js');
    const code = ['let testRunning = false, testChild = null;',
        between(main, 'async function runTest(', '// Crawl tới video'),
        between(main, 'let tiktokScheduler = null', "ipcMain.handle('tiktok-stop'"),
        between(main, 'const sessionError = e', '// BR-1: kiểm ô nhập'),
        between(main, '// BUG-01: Test 1 luồng', '// Nghe thử giọng'),
        between(main, "ipcMain.handle('test-stop'", "ipcMain.handle('test-telegram'")].join('\n');
    const handlers = {}, made = [];
    class FakeScheduler {
        constructor(cfg, deps) { this.kind = deps.kind; made.push(this); }
        runOnce(kind) { return runOnce(this, kind); }
        start() { return new Promise(r => { this.end = r; }); }
        stop() { this.stopped = true; this.end?.(); }
    }
    const noop = () => {};
    const env = {ipcMain: {handle: (ch, fn) => { handlers[ch] = fn; }}, TiktokScheduler: FakeScheduler, loadConfig: () => ({}), send: noop,
        log: noop, logOk: noop, logError: noop, checkEnv: noop, killTree: noop, toolChrome: noop, douyinChrome: openChrome, toSessionError: sessionError};
    new Function(...Object.keys(env), code)(...Object.values(env));
    return {made, call: async (ch, ...args) => handlers[ch](null, ...args)};
}

test('BUG-01 TC-53 lịch đang chạy → nút test bị từ chối, lịch không bị dừng; đang test → Chạy lịch bị từ chối, xong thì chạy được', async () => {
    let finish;
    const h = mainHarness({runOnce: () => new Promise(r => { finish = r; })});
    await h.call('tiktok-start');
    await assert.rejects(h.call('douyin-test-flow', 'product'), /Lịch đăng TikTok đang chạy/);
    assert.equal(h.made.length, 1);
    assert.ok(!h.made[0].stopped);
    h.made[0].stop();
    await tick();

    const flow = h.call('douyin-test-flow', 'vlog');
    await tick();
    assert.equal(h.made[1].kind, 'vlog');
    await assert.rejects(h.call('tiktok-start'), /Đang test 1 luồng/);
    assert.ok(!h.made[1].stopped);
    finish({aweme_id: '1003', create_time: 300, desc: 'd'});
    assert.deepEqual(await flow, {awemeId: '1003', desc: 'd', createTime: 300, posted: true});
    await h.call('tiktok-start');
    assert.equal(h.made.length, 3);
});

test('BUG-01 TC-52 nút Test 1 luồng: phiên Douyin hỏng → SESSION_EXPIRED; lần test sau vẫn chạy được', async () => {
    const h = mainHarness({runOnce: async () => { throw new DouyinSessionError('HTTP 403'); }});
    for (let i = 0; i < 2; i++) await assert.rejects(h.call('douyin-test-flow', 'product'), /^Error: SESSION_EXPIRED /);
});

test('BUG-01 TC-54 Dừng lúc đang lồng tiếng → kill tiến trình, không đăng, báo "Đã dừng"', async () => {
    const killed = [];
    const p = makeScheduler({}, {kind: 'product', search: [V.v4, V.v2], kill: c => killed.push(c.pid)});
    p.io.localizeOne = async (ctx, env, aweme, o) => {
        o.onChild({pid: 7});
        p.stop();
        throw new Error('tiến trình bị kill');
    };
    await assert.rejects(p.runOnce('product'), /^Error: Đã dừng$/);
    assert.deepEqual(killed, [7]);
    assert.equal(p.calls.tiktok.length, 0);

    let fail;
    const h = mainHarness({runOnce: () => new Promise((_, r) => { fail = r; })});
    const flow = assert.rejects(h.call('douyin-test-flow', 'product'), /Đã dừng/);
    await tick();
    await h.call('test-stop');
    assert.equal(h.made[0].stopped, true);
    fail(new Error('Đã dừng'));
    await flow;
});

test('BUG-01 TC-55 Dừng lúc Chrome đang mở → không chạy luồng', async () => {
    let opened, ran = 0;
    const h = mainHarness({openChrome: () => new Promise(r => { opened = r; }), runOnce: async () => { ran++; }});
    const flow = assert.rejects(h.call('douyin-test-flow', 'product'), /Đã dừng/);
    await tick();
    await h.call('test-stop');
    opened('dctx');
    await flow;
    assert.equal(ran, 0);
});

test('BUG-01 TC-56 Huỷ xác nhận → không gọi gì; đồng ý → lưu cấu hình rồi test đúng loại; lưu lỗi → không test', async () => {
    const code = between(src('renderer.js'), "    'douyin-flow':", "    'douyin-new':");
    const run = async (ok, saved) => {
        const calls = [];
        const tests = new Function('confirm', 'call', 'readForm', 'testDouyinChannel', '$', `return {${code}};`)(
            () => ok, async ch => { calls.push(ch); return saved; }, () => ({}), (ch, kind) => calls.push(`${ch}:${kind}`), () => ({value: 'vlog'}));
        await tests['douyin-flow']();
        return calls;
    };
    assert.deepEqual(await run(false), []);
    assert.deepEqual(await run(true), ['save-config', 'douyin-test-flow:vlog']);
    assert.deepEqual(await run(true, false), ['save-config']);
    assert.match(src('renderer.js'), /r\.posted \? 'Đã đăng TikTok · ' : ''/);
});

// ================= FEAT-024 PMO #31: lướt TikTok lúc chờ =================
// FEAT-029 BUG-01: giờ lướt = giờ Trống trên "Lịch tổng trong ngày"; khoá douyinHumanTimes thôi dùng
const HUMAN = {douyinHumanEnabled: true, douyinHumanMinutes: '12', douyinHumanLikeRate: 25};

test('#31 TC-57 3 khoá lướt có trong defaults, FIELDS, dlgTiktok; không còn lưới giờ lướt, không còn humanTiktok', () => {
    const dialog = between(src('index.html'), 'id="dlgTiktok"', '</dialog>');
    const fields = between(src('renderer.js'), 'const FIELDS = [', '];');
    for (const k of Object.keys(HUMAN)) {
        assert.match(src('config.js'), new RegExp(`^    ${k}:`, 'm'));
        assert.ok(fields.includes(`'${k}'`), k);
        assert.ok(dialog.includes(`id="${k}"`), k);
    }
    assert.match(src('config.js'), /douyinHumanEnabled: false/);
    for (const id of ['tiktokHumanHourGrid', 'tiktokHumanHourCount', 'douyinHumanTimes']) assert.ok(!dialog.includes(`id="${id}"`), id);
    for (const f of ['config.js', 'renderer.js', 'index.html', 'pipeline.js']) assert.ok(!src(f).includes('humanTiktok'), f);
});

test('#31 TC-58, AC-10 bật lướt → mỗi giờ Trống còn lại có 1 mục "Lướt TikTok", giờ đăng không có; Dừng thì bỏ', async () => {
    const clock = {t: at(17, 21)};
    const p = makeScheduler({...HUMAN, dayHours: '23=tiktok'}, {now: () => clock.t});
    const emits = await runSchedule(p, clock, {limit: 0});
    const full = emits.find(list => list.some(e => !e.human));
    assert.equal(full.length, 3);
    const human = full.filter(e => e.text === 'Lướt TikTok');
    assert.deepEqual(statuses(human), ['pending', 'pending']);
    human.forEach((e, i) => assert.ok(e.at >= at(17, [21, 22][i]) && e.at < at(17, [22, 23][i])));
    assert.deepEqual(emits.at(-1), []);
});

test('#31 TC-59 tới mốc lướt lúc đang chờ → lướt 1 lần bằng Chrome Douyin, đúng tỷ lệ like, rồi vẫn đăng', async () => {
    const clock = {t: at(17, 7)};
    const p = makeScheduler(HUMAN, {now: () => clock.t, search: [V.v4]});
    const emits = await runSchedule(p, clock, {limit: 2});
    assert.deepEqual(p.calls.human.map(({ctx, site, likeRate}) => ({ctx, site, likeRate})), [{ctx: 'dctx', site: 'tiktok', likeRate: 25}]);
    assert.equal(emits.at(-1).find(e => e.human).status, 'done');
    assert.equal(p.calls.tiktok.length, 1);
});

// Đã tới mốc lướt 10:00 (giờ 10 Trống, rand 0 → hẹn ngay đầu giờ)
function dueHuman(opts = {}) {
    const clock = {t: at(17, 10)};
    const p = makeScheduler(HUMAN, {now: () => clock.t, rand: () => 0, ...opts});
    p.planHuman();
    assert.equal(p.humanSlot.at, clock.t);
    return {p, clock};
}

test('#31 TC-60 FEAT-029 Q-9 phiên lướt dài đủ "phút/phiên", không cắt theo giờ việc kế', async () => {
    const {p} = dueHuman();
    await p.humanTurn();
    assert.deepEqual(p.calls.human.map(c => c.until), [at(17, 10, 12)]);
    assert.equal(p.plan.find(e => e.kind === 'human-tiktok').status, 'done');
});

test('#31 TC-22, AC-11 đang lướt thì việc ưu tiên tới giờ phải chờ lướt xong', async () => {
    let finish;
    const order = [];
    const {p} = dueHuman({human: async () => {
        order.push('lướt');
        await new Promise(r => { finish = r; });
        order.push('lướt xong');
    }});
    const turn = p.humanTurn();
    for (let i = 0; i < 10; i++) await tick();
    const post = runJob('Đăng video', async () => order.push('đăng video'));
    for (let i = 0; i < 10; i++) await tick();
    assert.deepEqual(order, ['lướt']);
    finish();
    await Promise.all([turn, post]);
    assert.deepEqual(order, ['lướt', 'lướt xong', 'đăng video']);
});

test('#31 TC-25, AC-13 phiên lướt quá giờ hẹn vì đang bận → vẫn lướt khi rảnh; chờ qua 00:00 thì bỏ (BR-8)', async () => {
    const {p, clock} = dueHuman();
    const slot = p.humanSlot;
    clock.t = at(17, 11, 30); // trước FEAT-029: hết khung → bỏ
    await p.humanTurn();
    assert.equal(p.calls.human.length, 1);
    assert.equal(slot.status, 'done');

    const late = dueHuman();
    const lateSlot = late.p.humanSlot;
    let release;
    const busy = runJob('Đăng group', () => new Promise(r => { release = r; }));
    const turn = late.p.humanTurn();
    for (let i = 0; i < 10; i++) await tick(); // runJob gọi fn ở microtask sau → mới có release
    assert.equal(late.p.calls.human.length, 0); // đang chờ lượt
    late.clock.t = at(18, 0, 10);
    release();
    await Promise.all([busy, turn]);
    assert.equal(late.p.calls.human.length, 0);
    assert.equal(lateSlot.status, 'skip');
});

// Lịch TikTok có lướt; onPost chạy lúc đang đăng (đổi giờ / đổi bảng tổng). Đồng hồ chỉ nhảy tới mục chờ kế tiếp
// (không tự nhảy qua 00:00 như runSchedule). Dừng khi đã lướt 1 phiên hoặc đăng quá 1 lượt
async function postThenHuman(now, dayHours, onPost) {
    const clock = {t: now};
    const p = makeScheduler({...HUMAN, dayHours}, {now: () => clock.t, rand: () => 0, search: [V.v4]});
    const upload = p.io.uploadToTiktok;
    p.io.uploadToTiktok = async (...args) => { onPost(clock, p); return upload(...args); };
    const emits = [];
    const on = list => {
        emits.push(list);
        if (!p.running) return;
        if (p.calls.human.length > 0 || p.calls.tiktok.length > 1) return p.stop();
        const next = list.find(e => e.status === 'pending');
        if (next) clock.t = Math.max(clock.t, next.at);
    };
    bus.on('douyinPlan', on);
    try {
        await p.start();
        return {p, emits, clock};
    } finally {
        bus.off('douyinPlan', on);
        setDayConfig(null);
    }
}

test('FEAT-029 TC-29 lượt TikTok giờ 23 đăng xong lúc 00:10 → ngày mới vẫn hẹn và chạy phiên lướt đầu tiên', async () => {
    const {p, clock} = await postThenHuman(at(17, 23), '23=tiktok', c => { c.t = at(18, 0, 10); });
    assert.equal(p.calls.tiktok.length, 1);
    assert.equal(p.calls.human.length, 1);
    assert.ok(clock.t >= at(18, 0, 10) && clock.t < at(18, 2));
});

test('FEAT-029 TC-30 đang đăng TikTok thì đổi giờ 23 sang Trống → đăng xong vẫn lướt trong giờ 23 hôm nay', async () => {
    const {p, emits} = await postThenHuman(at(17, 22), '22=tiktok,23=post',
        (c, s) => setDayConfig({...s.cfg, dayHours: '22=tiktok'}));
    assert.equal(p.calls.tiktok.length, 1);
    assert.equal(p.calls.human.length, 1);
    const human = emits.at(-1).find(e => e.human);
    assert.equal(human.status, 'done');
    assert.equal(human.at, at(17, 23));
});

// Lịch TikTok có lướt, ghi thứ tự lướt/đăng; onPost chạy lúc đang đăng
function orderedScheduler(clock, dayHours, onPost = () => {}) {
    const order = [];
    const p = makeScheduler({...HUMAN, dayHours}, {now: () => clock.t, rand: () => 0, search: [V.v4, V.v2],
        human: async () => { order.push('lướt'); }});
    const upload = p.io.uploadToTiktok;
    p.io.uploadToTiktok = async (...args) => { order.push('đăng'); onPost(); return upload(...args); };
    return {p, order};
}

test('FEAT-029 TC-33, AC-7 việc khác giữ hàng đợi tới 11:10, lướt hẹn 10:00 và đăng TikTok hẹn 11:00 đều trễ → lướt trước, đăng sau', async () => {
    const clock = {t: at(17, 10)};
    const {p, order} = orderedScheduler(clock, '11=tiktok');
    let release;
    const busy = runJob('Đăng group', () => new Promise(r => { release = r; }));
    const run = runSchedule(p, clock, {until: () => order.includes('đăng')});
    try {
        for (let i = 0; i < 30; i++) await tick();
        assert.deepEqual(order, []);
        clock.t = at(17, 11, 10);
    } finally {
        release();
    }
    await Promise.all([busy, run]);
    assert.deepEqual(order, ['lướt', 'đăng']);
});

test('FEAT-029 TC-33, AC-7 lượt TikTok 09:00 đăng tới 11:10 → lướt hẹn 10:00 vẫn chạy bù, trước lượt đăng 11:00', async () => {
    const clock = {t: at(17, 9)};
    const {p, order} = orderedScheduler(clock, '9=tiktok,11=tiktok', () => { clock.t = Math.max(clock.t, at(17, 11, 10)); });
    await runSchedule(p, clock, {until: () => order.length >= 3});
    assert.deepEqual(order, ['đăng', 'lướt', 'đăng']);
});

// FEAT-029 verify #41 (Lỗi 6): lịch ngày đã dựng từ trước lúc Bắt đầu
test('FEAT-029 TC-36, TC-38 lịch dựng lúc 07:00, 10:30 mới Bắt đầu lịch TikTok → giờ 07–09 bị bỏ, giờ 10 vẫn lướt, 12 vẫn đăng', async () => {
    const clock = {t: at(17, 7)};
    const {p, order} = orderedScheduler(clock, '8=tiktok,12=tiktok,20=tiktok');
    getDayPlan(p.cfg, clock.t, () => 0); // tab khác chạy trước
    clock.t = at(17, 10, 30);
    const emits = await runSchedule(p, clock, {until: () => order.includes('đăng')});
    const hoursBy = status => emits[0].filter(e => e.status === status).map(e => new Date(e.at).getHours());
    assert.deepEqual(hoursBy('skip'), [7, 8, 9]);
    assert.equal(hoursBy('pending')[0], 10);
    assert.deepEqual(order, ['lướt', 'lướt', 'đăng']); // 10, 11, 12
    assert.equal(clock.t, at(17, 12));
});

test('FEAT-029 TC-37 dayplan.json còn lượt TikTok 21:00 chưa chạy, mở lại app Bắt đầu lúc 22:00 → không đăng bù, log hết khung giờ', async () => {
    const clock = {t: at(17, 21)};
    const p = makeScheduler({dayHours: '21=tiktok'}, {now: () => clock.t, rand: () => 0, search: [V.v4]});
    getDayPlan(p.cfg, clock.t, () => 0);
    getDayPlan({dataDir: tmp(), dayHours: ''}, clock.t); // bộ nhớ sang lịch khác như vừa mở app
    clock.t = at(17, 22);
    const logs = [];
    const onLog = e => logs.push(e.msg);
    bus.on('log', onLog);
    try {
        const emits = await runSchedule(p, clock);
        assert.deepEqual(statuses(emits[0]), ['skip']);
    } finally {
        bus.off('log', onLog);
    }
    assert.equal(p.calls.tiktok.length, 0);
    assert.ok(logs.some(m => /Hôm nay hết khung giờ đăng TikTok/.test(m)));
});

test('#31 TC-63 đang kiểm kênh khi tới giờ lướt → chờ xong mới lướt, giờ kết thúc tính lại', async () => {
    const {p, clock} = dueHuman();
    let release;
    const gate = new Promise(r => { release = r; });
    p.io.fetchUserPosts = async () => { await gate; return []; };
    const check = p.checkChannels();
    const turn = p.humanTurn(at(17, 10, 30));
    await tick();
    assert.equal(p.calls.human.length, 0);
    clock.t = at(17, 10, 5);
    release();
    await Promise.all([check, turn]);
    assert.deepEqual(p.calls.human.map(c => c.until), [at(17, 10, 17)]);
});

test('#31 TC-64 không bật lướt → không lướt, lịch chỉ có lượt đăng', async () => {
    const clock = {t: at(17, 0)};
    const p = makeScheduler({...HUMAN, douyinHumanEnabled: false}, {now: () => clock.t, search: [V.v4]});
    const emits = await runSchedule(p, clock);
    assert.deepEqual(statuses(emits.at(-1)), ['done']);
    assert.ok(emits.flat().every(e => !e.human));
    assert.equal(p.calls.human.length, 0);
});

test('#31 TC-65/TC-66 bật lướt mà sai thời lượng → lịch báo lỗi; tắt lướt hoặc Test 1 luồng thì bỏ qua; FEAT-029: không cần khung giờ lướt', () => {
    const badMinutes = {...HUMAN, douyinHumanMinutes: 'abc'};
    assert.equal(makeScheduler(HUMAN).humanOn, true);
    assert.throws(() => makeScheduler(badMinutes), /Thời lượng phiên lướt không hợp lệ: "abc"/);
    assert.equal(makeScheduler({...badMinutes, douyinHumanEnabled: false}).humanOn, false);
    assert.equal(makeScheduler(badMinutes, {kind: 'product'}).humanOn, false);
});

test('#31 TC-67/TC-68 tab Facebook chỉ lướt Facebook, Xiaohongshu dù cấu hình cũ còn humanTiktok; không tick trang nào → báo lỗi', () => {
    const human = {humanEnabled: true, humanTimes: '08:00-09:00', humanMinutes: '3-12', humanTiktok: true};
    assert.deepEqual(makePipeline({...human, humanFacebook: true, humanXhs: true}).humanSites, ['facebook', 'xiaohongshu']);
    assert.throws(() => makePipeline(human), /chưa tích Lướt Facebook \/ Xiaohongshu$/);
});

test('#31 TC-69 mở Chrome hoặc phiên lướt lỗi → bỏ phiên, lịch vẫn đăng lượt sau', async () => {
    let opens = 0;
    for (const opts of [{human: async () => { throw new Error('newPage lỗi'); }},
        {openCtx: async () => { if (++opens === 2) throw new Error('Chrome lỗi'); return 'dctx'; }}]) { // lần 1 = kiểm kênh, lần 2 = lướt
        const clock = {t: at(17, 7)}; // giờ 07 Trống → lướt, giờ 08 đăng
        const p = makeScheduler(HUMAN, {now: () => clock.t, search: [V.v4], ...opts});
        const emits = await runSchedule(p, clock, {limit: 2});
        assert.equal(emits.at(-1).find(e => e.human).status, 'skip');
        assert.equal(emits.at(-1).find(e => !e.human).status, 'done');
        assert.equal(p.calls.tiktok.length, 1);
    }
});

test('#31 TC-70 Dừng lịch khi đang lướt → phiên lướt kết thúc, không đăng thêm, bỏ mục chưa chạy', async () => {
    const clock = {t: at(17, 0)};
    const seen = [];
    const p = makeScheduler({...HUMAN, douyinHumanTimes: '06:00-07:00'}, {now: () => clock.t, search: [V.v4],
        human: async (until, isRunning) => { seen.push(isRunning()); p.stop(); seen.push(isRunning()); }});
    const emits = await runSchedule(p, clock, {limit: 9});
    assert.deepEqual(seen, [true, false]);
    assert.equal(p.calls.tiktok.length, 0);
    assert.deepEqual(emits.at(-1), []);
});

test('#31 TC-71 nút Human TikTok ở tab Đăng TikTok, không ở Test chung; chạy trên Chrome Douyin, trang khác trên Chrome tab Facebook', () => {
    const html = src('index.html');
    const tab = between(html, 'id="featTiktok"', 'id="dlgTiktok"'), common = between(html, 'id="testFeat"', 'id="testTf"');
    for (const s of ['data-test="human-tiktok"', 'id="tDyHumanMin"']) {
        assert.ok(tab.includes(s), s);
        assert.ok(!common.includes(s), s);
    }
    for (const s of ['data-test="human-facebook"', 'data-test="human-xhs"', 'id="tHumanMin"']) assert.ok(common.includes(s), s);
    assert.match(between(src('main.js'), "ipcMain.handle('test-human'", '// Gắn link aff'), /site === 'tiktok' \? douyinChrome : toolChrome/);
    const code = between(src('renderer.js'), "    'human-tiktok':", "    'human-facebook':");
    const values = {tDyHumanMin: '7', douyinHumanLikeRate: '25'};
    const calls = [];
    new Function('call', 'readForm', '$', `return {${code}};`)((...a) => calls.push(a), () => ({humanLikeRate: 90}), id => ({value: values[id]}))['human-tiktok']();
    assert.deepEqual(calls, [['test-human', 'tiktok', '7', {humanLikeRate: '25'}]]);
});

test('#31 TC-72 tạo lại lịch sau khi phiên lướt đã chạy → không hẹn lại; file trạng thái cũ chưa có mốc lướt → không lỗi', async () => {
    const dir = tmp();
    const clock = {t: at(17, 7)};
    await runSchedule(makeScheduler(HUMAN, {dir, now: () => clock.t, search: [V.v4], rand: () => 0.2}), clock, {limit: 1});
    clock.t = at(17, 7, 50); // vẫn trong giờ 07 đã lướt
    const again = makeScheduler(HUMAN, {dir, now: () => clock.t});
    again.planHuman();
    assert.equal(again.plan.find(e => e.start === at(17, 7)).status, 'done');
    assert.equal(again.humanSlot.start, at(17, 9)); // giờ 08 là giờ đăng

    fs.writeFileSync(again.stateFile, JSON.stringify({after: at(17, 8), productDay: '2026-12-17'}));
    const old = makeScheduler(HUMAN, {dir, now: () => clock.t});
    assert.deepEqual(old.state, {after: at(17, 8), productDay: '2026-12-17'});
    old.planHuman();
    assert.equal(old.humanSlot.start, at(17, 9));
});
