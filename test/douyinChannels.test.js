// FEAT-022: Douyin kênh (vlog) + từ khoá (sản phẩm) đăng xen kẽ, chỉ đăng TikTok
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {parseInput, fetchUserPosts, DouyinSessionError} from '../src/crawlers/douyin.js';
import {ChannelStore, pickNew, pickBackfill} from '../src/douyin-channels.js';
import {localizeOne} from '../src/douyin-localize.js';
import {IdStore, Pipeline} from '../src/pipeline.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-ch-'));
const aw = (id, t) => ({aweme_id: id, create_time: t, video: {play_addr: {url_list: [`https://v/${id}`]}}});
const V = {v1: aw('1001', 100), v2: aw('1002', 200), v3: aw('1003', 300), v4: aw('1004', 400)};
const storeWith = (secUid, ...vs) => {
    const s = new ChannelStore(path.join(tmp(), 'channels.txt'));
    vs.forEach(v => s.add(secUid, v, 'posted'));
    return s;
};

// ---------- TC-1 form cấu hình ----------
test('TC-1 khoá cấu hình Douyin có trong FIELDS và có ô nhập cùng id', () => {
    const src = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const fields = /const FIELDS = \[([\s\S]*?)\];/.exec(src('renderer.js'))[1];
    const html = src('index.html');
    for (const k of ['douyinEnabled', 'douyinChannels', 'douyinKeywords']) {
        assert.ok(fields.includes(`'${k}'`), `${k} thiếu trong FIELDS`);
        assert.ok(html.includes(`id="${k}"`), `${k} thiếu ô nhập`);
        assert.match(src('config.js'), new RegExp(`\\b${k}:`));
    }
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

test('TC-13 vlog không có sub → chèn nhạc vào file gốc và vẫn trả file để đăng', async () => {
    const {io, calls} = localizeIo(null);
    const r = await localizeOne(null, {ffmpeg: 'ff'}, V.v1, {dataDir: tmp(), cfg: {}, allowNoSub: true, io});
    assert.equal(r.output, '/v/a.mp4.music.mp4');
    assert.deepEqual(calls.music, ['/v/a.mp4']);
    assert.equal(r.error, null);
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

// ---------- Pipeline ----------
function makePipeline(cfg = {}, opts = {}) {
    const dir = tmp();
    const p = new Pipeline({tiktokEnabled: true, fbEnabled: true, dataDir: dir, douyinEnabled: true,
        douyinChannels: 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/B', douyinKeywords: 'k1', ...cfg},
    {ffmpeg: 'ff'}, {getDouyinCtx: async () => 'dctx'});
    Object.assign(p, {running: true, ids: new IdStore(path.join(dir, 'ids.txt')),
        dyStore: new ChannelStore(path.join(dir, 'douyin', 'channels.txt')), queueFile: path.join(dir, 'douyin', 'queue.json')});
    p.calls = {tiktok: [], facebook: [], localize: [], fetch: []};
    const channels = opts.channels ?? {A: [V.v3, V.v2, V.v1], B: []};
    p.io = {
        ...p.io,
        fetchUserPosts: async (ctx, {secUid}, o) => {
            p.calls.fetch.push({secUid, untilId: o.untilId});
            if (channels[secUid] instanceof Error) throw channels[secUid];
            return channels[secUid] ?? [];
        },
        fetchDetail: async (ctx, {awemeId}) => ({...(Object.values(V).find(v => v.aweme_id === awemeId) ?? aw(awemeId, 1))}),
        cachedSearch: async () => opts.search ?? [],
        douyinHeaders: async () => ({}),
        localizeOne: async (ctx, env, aweme, o) => {
            p.calls.localize.push({id: aweme.aweme_id, allowNoSub: o.allowNoSub});
            if (opts.localizeFail?.includes(aweme.aweme_id)) throw new Error('tải lỗi');
            const output = path.join(dir, `${aweme.aweme_id}.mp4`);
            fs.writeFileSync(output, 'x');
            return {file: output, output};
        },
        uploadToTiktok: async (ctx, file) => { p.calls.tiktok.push(file); },
        uploadToFacebook: async (ctx, file) => { p.calls.facebook.push(file); },
    };
    return p;
}
const queueOf = p => JSON.parse(fs.readFileSync(p.queueFile, 'utf8')).map(q => q.awemeId);

test('TC-3/TC-6/AC-9 checkChannels: video mới vào hàng chờ không trùng; link sai chỉ cảnh báo, kênh lỗi không chặn kênh khác', async () => {
    const p = makePipeline({douyinChannels: 'https://www.douyin.com/user/A\nhttps://x.com/user/bad\nhttps://www.douyin.com/user/E\n'
        + 'https://www.douyin.com/user/B'}, {channels: {A: [V.v3, V.v2], E: new DouyinSessionError('HTTP 403'), B: [V.v4]}});
    await p.checkChannels();
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['A', 'E', 'B']);
    assert.deepEqual(queueOf(p), ['1003', '1004']);
    await p.checkChannels(); // giờ sau: không thêm trùng
    assert.deepEqual(queueOf(p), ['1003', '1004']);
});

test('TC-4 checkChannels: video mới nhất đã đăng → không thêm vào hàng chờ', async () => {
    const p = makePipeline();
    p.dyStore.add('A', V.v3, 'posted');
    await p.checkChannels();
    assert.ok(!fs.existsSync(p.queueFile));
});

test('TC-18 Douyin tắt / kênh trống → không bật Douyin; chỉ có từ khoá vẫn bật Douyin', () => {
    assert.equal(makePipeline({douyinEnabled: false}).douyinOn, false);
    assert.equal(makePipeline({douyinChannels: '', douyinKeywords: ''}).douyinOn, false);
    assert.equal(makePipeline({douyinChannels: ''}).douyinOn, true);
    assert.equal(makePipeline({tiktokEnabled: false}).douyinOn, false); // Douyin chỉ đăng TikTok
});

test('AC-2/AC-5/TC-12 vlog từ hàng chờ: chỉ đăng TikTok dù Facebook bật, ghi posted', async () => {
    const p = makePipeline();
    await p.checkChannels();
    const pick = await p.nextVlog('dctx');
    assert.deepEqual(pick.aweme.aweme_id, '1003');
    assert.equal(await p.postDouyin('dctx', pick, 'vlog'), true);
    assert.equal(p.calls.tiktok.length, 1);
    assert.equal(p.calls.facebook.length, 0);
    assert.equal(p.calls.localize[0].allowNoSub, true);
    const again = new ChannelStore(p.dyStore.file);
    assert.deepEqual(again.items.get('1003'), {secUid: 'A', awemeId: '1003', createTime: 300, status: 'posted'});
    assert.ok(!fs.existsSync(path.join(p.cfg.dataDir, '1003.mp4')));
});

test('TC-7/TC-8 hàng chờ trống → video cũ hơn video cũ nhất đã đăng; mọi kênh hết → null', async () => {
    const p = makePipeline();
    p.dyStore.add('A', V.v3, 'posted');
    p.dyStore.add('A', V.v2, 'posted');
    p.rand = () => 0.99; // shuffle giữ thứ tự A, B
    const pick = await p.nextVlog('dctx');
    assert.equal(pick.aweme.aweme_id, '1001');
    assert.deepEqual(p.calls.fetch.find(c => c.secUid === 'A').untilId, '1002');
    p.dyStore.add('A', V.v1, 'posted');
    assert.equal(await p.nextVlog('dctx'), null);
});

test('TC-15 đăng lỗi → ghi failed, khởi động lại không chọn lại video đó', async () => {
    const p = makePipeline({}, {localizeFail: ['1003']});
    assert.equal(await p.postDouyin('dctx', {secUid: 'A', aweme: V.v3}, 'vlog'), false);
    const again = new ChannelStore(p.dyStore.file);
    assert.equal(again.items.get('1003').status, 'failed');
    assert.equal(pickNew([V.v3], again), null);
});

test('AC-4/TC-10 sản phẩm theo từ khoá: bỏ video đã crawl; toàn video đã crawl → null', async () => {
    const p = makePipeline({}, {search: [V.v1, V.v2]});
    p.ids.add('1001', 'Douyin');
    assert.equal((await p.nextProduct('dctx')).aweme.aweme_id, '1002');
    p.ids.add('1002', 'Douyin');
    assert.equal(await p.nextProduct('dctx'), null);
});

test('TC-11 sản phẩm lỗi/không sub → thử video kế trong cùng khung', async () => {
    const p = makePipeline({douyinChannels: ''}, {search: [V.v1, V.v2], localizeFail: ['1001']});
    p.rand = () => 0.2;
    assert.equal(await p.postRound([]), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1001', '1002']);
    assert.equal(p.calls.localize[0].allowNoSub, false);
});

test('TC-14 rand 0.2 → sản phẩm, 0.8 → vlog; vlog trống → sản phẩm cùng khung', async () => {
    let p = makePipeline({}, {search: [V.v4]});
    p.rand = () => 0.2;
    assert.equal(await p.postRound([]), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1004']);

    p = makePipeline({}, {search: [V.v4]});
    p.rand = () => 0.8;
    assert.equal(await p.postRound([]), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1003']); // kênh A chưa đăng gì → video mới nhất

    p = makePipeline({}, {search: [V.v4], channels: {A: [], B: []}});
    p.rand = () => 0.8;
    assert.equal(await p.postRound([]), true);
    assert.deepEqual(p.calls.localize.map(c => c.id), ['1004']);
});

// ---------- BR-2 hẹn giờ kiểm kênh, TC-17 Telegram, TC-18 ----------
test('BR-2/AC-2 kiểm kênh ngay lúc bắt đầu, lặp mỗi 60 phút, dừng thì không kiểm nữa', t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const p = makePipeline();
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

test('TC-18 chỉ có từ khoá, không có kênh → không hẹn giờ kiểm kênh', t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const p = makePipeline({douyinChannels: ''});
    let n = 0;
    p.checkChannels = () => { n++; };
    p.startChannelCheck();
    t.mock.timers.tick(2 * 60 * 60_000);
    assert.equal(n, 0);
    assert.equal(p.channelTimer, undefined);
});

test('TC-18 chỉ bật Douyin, không có URL Pinterest/XHS → vào lượt xen kẽ, không báo "danh sách URL trống"', async () => {
    const p = makePipeline();
    const rounds = [];
    p.postRound = async urls => { rounds.push(urls); p.running = false; return true; };
    await p.loop();
    assert.deepEqual(rounds, [[]]);
    const off = makePipeline({douyinEnabled: false});
    await assert.rejects(off.loop(), /danh sách URL trống/);
});

test('TC-17 một kênh lỗi phiên → gửi Telegram kênh đó, các kênh khác vẫn kiểm', async () => {
    const p = makePipeline({douyinChannels: 'https://www.douyin.com/user/A\nhttps://www.douyin.com/user/E\nhttps://www.douyin.com/user/B'},
        {channels: {A: [V.v3], E: new DouyinSessionError('HTTP 403'), B: [V.v4]}});
    const sent = [];
    p.io.sendTelegram = async (cfg, text) => { sent.push(text); return true; };
    await p.checkChannels();
    assert.deepEqual(p.calls.fetch.map(c => c.secUid), ['A', 'E', 'B']);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Douyin lỗi kiểm kênh\nE\n[\s\S]*HTTP 403/);
    assert.deepEqual(queueOf(p), ['1003', '1004']);
});
