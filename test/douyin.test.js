import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';
import {
    parseInput, jsonBlocks, parseSearchStream, sessionProblem, checkResponse, loadSession, DouyinSessionError,
    searchVideos, fetchDetail, cachedSearch, pickStream, captionSources, parseCaption, findCaptions, maskSecrets,
} from '../src/crawlers/douyin.js';
import {downloadStream, fetchVideo, LinksExpired, parseProbe, checkProbe, verifyDownload} from '../src/douyinFetch.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'douyin');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-'));

// ---------- T-1 parseInput (AC-1, AC-2) ----------
test('link search Douyin giải mã ra đúng từ khóa 免手洗拖把', () => {
    const r = parseInput('https://www.douyin.com/search/%E5%85%8D%E6%89%8B%E6%B4%97%E6%8B%96%E6%8A%8A');
    assert.equal(r.keyword, '免手洗拖把');
    assert.equal(r.url, 'https://www.douyin.com/search/%E5%85%8D%E6%89%8B%E6%B4%97%E6%8B%96%E6%8A%8A');
});

test('từ khóa thường được mã hóa thành link search', () => {
    assert.deepEqual(parseInput(' 免手洗拖把 '), {keyword: '免手洗拖把', url: 'https://www.douyin.com/search/%E5%85%8D%E6%89%8B%E6%B4%97%E6%8B%96%E6%8A%8A'});
    assert.equal(parseInput('a b/c').url, 'https://www.douyin.com/search/a%20b%2Fc');
});

test('link video, modal_id và v.douyin.com nhận ra video', () => {
    assert.deepEqual(parseInput('https://www.douyin.com/video/7312345678901234567'), {awemeId: '7312345678901234567'});
    assert.deepEqual(parseInput('https://www.douyin.com/jingxuan?modal_id=7300000000000000001'), {awemeId: '7300000000000000001'});
    assert.deepEqual(parseInput('https://v.douyin.com/iAbCdEf/'), {shortUrl: 'https://v.douyin.com/iAbCdEf/'});
});

test('link nguồn khác và chuỗi rỗng bị từ chối', () => {
    assert.throws(() => parseInput('https://www.youtube.com/video/123'), /Chưa hỗ trợ/);
    assert.throws(() => parseInput('https://www.douyin.com/discover'), /Chưa hỗ trợ/);
    assert.throws(() => parseInput('  '), /Nhập link/);
});

// ---------- T-2 parseSearchStream (AC-3) ----------
test('parse search/stream: tiền tố hex, nhiều khối, thẻ lồng, bỏ live/user/không video, không trùng, đúng thứ tự', () => {
    const {videos, hasMore, blocks} = parseSearchStream(fs.readFileSync(path.join(FIXTURES, 'search_stream_handmade.txt'), 'utf8'));
    assert.equal(blocks.length, 2); // khối cuối bị cắt giữa chừng → bỏ
    assert.deepEqual(videos.map(v => v.aweme_id), ['111', '222', '333']);
    assert.equal(videos[0].desc, '免手洗拖把 A'); // giữ bản xuất hiện đầu tiên
    assert.equal(hasMore, false);
    const urls = JSON.stringify(videos);
    assert.ok(!urls.includes('\\u0026'));
    assert.equal(videos[1].video.play_addr.url_list[0], 'https://v3.douyinvod.com/b.mp4?k=1&t=2');
    assert.equal(videos[0].video.bit_rate[0].play_addr.url_list[0], 'https://v26.douyinvod.com/a.mp4?x=1&y=2');
});

test('jsonBlocks bỏ khối hỏng, giữ khối sau; chuỗi có ngoặc không làm lệch', () => {
    const blocks = jsonBlocks('1f\r\n{"a":{"x":"}{"}}\r\n{bad json}\r\n{"b":2}');
    assert.deepEqual(blocks, [{a: {x: '}{'}}, {b: 2}]);
    assert.deepEqual(jsonBlocks(''), []);
});

test('has_more=1 ở khối cuối thì còn trang sau', () => {
    assert.equal(parseSearchStream('{"has_more":1,"data":[]}').hasMore, true);
});

// ---------- T-3 phiên (AC-5) ----------
test('nhận ra phiên hỏng: 403, rỗng, status_code≠0, captcha, hết giờ; hợp lệ thì null', () => {
    assert.equal(sessionProblem({status: 403, text: '{}', json: {}}), 'HTTP 403');
    assert.equal(sessionProblem({status: 200, text: '', json: null}), 'phản hồi rỗng');
    assert.equal(sessionProblem({status: 200, text: '{"status_code":8}', json: {status_code: 8}}), 'status_code=8');
    assert.equal(sessionProblem({status: 200, text: 'x', json: {status_code: 0, search_nil_info: {search_nil_type: 'verify_check'}}}), 'captcha/xác minh');
    assert.equal(sessionProblem({status: 200, text: 'x', headers: {'x-vc-bdturing-parameters': '{}'}, json: {status_code: 0}}), 'captcha/xác minh');
    assert.equal(sessionProblem({timeout: true}), '60 giây không có phản hồi'); // FEAT-046 TC-6
    assert.equal(sessionProblem({status: 200, text: '{"status_code":0}', json: {status_code: 0}}), null);
});

test('checkResponse ghi session.json: valid có last_valid_at, expired giữ last_valid_at cũ và ném lỗi', () => {
    const dir = tmp();
    checkResponse({status: 200, text: '{"status_code":0}', json: {status_code: 0}}, dir);
    const ok = loadSession(dir);
    assert.equal(ok.status, 'valid');
    assert.ok(ok.last_valid_at);
    assert.throws(() => checkResponse({status: 403, text: '', json: null}, dir), e => e instanceof DouyinSessionError && e.code === 'SESSION_EXPIRED');
    const bad = loadSession(dir);
    assert.equal(bad.status, 'expired');
    assert.equal(bad.last_valid_at, ok.last_valid_at);
    assert.equal(bad.reason, 'HTTP 403');
});

test('maskSecrets che cookie/token trong body thô', () => {
    const s = maskSecrets('https://x/?msToken=abc123&a_bogus=zz&keyword=k "sessionid":"s3cr3t"');
    assert.ok(!/abc123|zz&|s3cr3t/.test(s), s);
    assert.ok(s.includes('keyword=k'));
});

// ---------- T-4 searchVideos (Playwright giả) (AC-4, AC-5) ----------
function fakeCtx(pagesOfBodies) {
    const handlers = [];
    let i = 0, closed = false, goto = 0;
    const emit = () => {
        const body = pagesOfBodies[i++];
        if (body === undefined) return;
        const r = {url: () => `https://www.douyin.com/aweme/v1/web/general/search/stream/?keyword=k&offset=${i}&count=10`,
            text: async () => body, status: () => 200, headers: () => ({})};
        handlers.forEach(h => h(r));
    };
    const page = {
        on: (ev, h) => ev === 'response' && handlers.push(h),
        goto: async () => { goto++; emit(); },
        mouse: {wheel: async () => emit()},
        close: async () => { closed = true; },
    };
    return {ctx: {newPage: async () => page, newCDPSession: async () => { throw new Error('no cdp'); }}, state: () => ({closed, goto})};
}
const block = (ids, more) => `af02\r\n${JSON.stringify({status_code: 0, has_more: more,
    data: ids.map(id => ({type: 1, aweme_info: {aweme_id: id, video: {play_addr: {url_list: [`https://v/${id}`]}}}}))})}\r\n`;

test('searchVideos cuộn tới khi has_more=0 và trả tối đa N video', async () => {
    const {ctx, state} = fakeCtx([block(['1', '2'], 1), block(['3', '4'], 0), block(['5'], 0)]);
    const dir = tmp();
    const vids = await searchVideos(ctx, {keyword: 'k', url: 'https://www.douyin.com/search/k'}, 10, {dataDir: dir, waitMs: 50});
    assert.deepEqual(vids.map(v => v.aweme_id), ['1', '2', '3', '4']);
    assert.equal(state().closed, true);
    assert.ok(fs.existsSync(path.join(dir, 'douyin', 'raw', 'search_1.txt')));
    const few = await searchVideos(fakeCtx([block(['1', '2', '3'], 1)]).ctx, {keyword: 'k'}, 2, {dataDir: dir, waitMs: 50});
    assert.deepEqual(few.map(v => v.aweme_id), ['1', '2']);
});

test('searchVideos dừng khi 2 lần cuộn liền không có video mới', async () => {
    const {ctx} = fakeCtx([block(['1'], 1), block(['1'], 1), block(['1'], 1), block(['9'], 1)]);
    const vids = await searchVideos(ctx, {keyword: 'k'}, 10, {dataDir: tmp(), waitMs: 50});
    assert.deepEqual(vids.map(v => v.aweme_id), ['1']);
});

test('searchVideos không có phản hồi hoặc bị 403 thì báo lỗi phiên, không thử lại', async () => {
    const dir = tmp();
    await assert.rejects(searchVideos(fakeCtx([]).ctx, {keyword: 'k'}, 5, {dataDir: dir, waitMs: 50}), DouyinSessionError);
    assert.equal(loadSession(dir).status, 'expired');
    await assert.rejects(searchVideos(fakeCtx(['{"status_code":2483}']).ctx, {keyword: 'k'}, 5, {dataDir: dir, waitMs: 50}),
        e => e instanceof DouyinSessionError && e.reason === 'status_code=2483');
});

// ---------- FEAT-046 thời gian chờ mặc định 60 giây (đồng hồ giả) ----------
// Phản hồi về sau delay ms kể từ lúc mở trang; delay = null → không bao giờ về
function lateCtx(url, body, delay) {
    const handlers = [];
    const r = {url: () => url, text: async () => body, status: () => 200, headers: () => ({})};
    const page = {
        on: (ev, h) => ev === 'response' && handlers.push(h),
        waitForResponse: match => new Promise(resolve => handlers.push(x => match(x) && resolve(x))),
        goto: async () => { if (delay !== null) setTimeout(() => handlers.forEach(h => h(r)), delay); },
        close: async () => {},
    };
    return {newPage: async () => page, newCDPSession: async () => { throw new Error('no cdp'); }};
}
const advance = async (t, ms) => {
    for (let i = 0; i <= ms; i += 100) {
        if (i) t.mock.timers.tick(100);
        await new Promise(r => setImmediate(r));
    }
};
const LATE_FLOWS = {
    'tìm từ khoá': async delay => (await searchVideos(lateCtx('https://www.douyin.com/aweme/v1/web/general/search/stream/?keyword=k',
        block(['1', '2'], 0), delay), {keyword: 'k'}, 5, {dataDir: tmp()})).map(v => v.aweme_id),
    'mở video': async delay => [(await fetchDetail(lateCtx('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1',
        '{"status_code":0,"aweme_detail":{"aweme_id":"1"}}', delay), {awemeId: '1'}, {dataDir: tmp()})).aweme_id],
};
for (const [name, start] of Object.entries(LATE_FLOWS)) {
    const run = delay => {
        const out = {};
        start(delay).then(ids => { out.ids = ids; }, e => { out.error = e; });
        return out;
    };
    const expected = name === 'mở video' ? ['1'] : ['1', '2'];

    test(`FEAT-046 TC-1/TC-3/TC-4 ${name}: phản hồi ở giây 20 vẫn lấy được, ở giây 2 thì xong ngay`, async t => {
        t.mock.timers.enable({apis: ['setTimeout', 'Date']});
        const slow = run(20_000);
        await advance(t, 19_000);
        assert.deepEqual(slow, {});
        await advance(t, 1_500);
        assert.deepEqual(slow, {ids: expected});
        const fast = run(2_000);
        await advance(t, 2_500);
        assert.deepEqual(fast, {ids: expected});
    });

    test(`FEAT-046 TC-5/TC-6 ${name}: giây 59 còn chờ, sau giây 60 báo lỗi phiên`, async t => {
        t.mock.timers.enable({apis: ['setTimeout', 'Date']});
        const none = run(null);
        await advance(t, 59_000);
        assert.deepEqual(none, {});
        await advance(t, 1_500);
        assert.ok(none.error instanceof DouyinSessionError);
        assert.equal(none.error.reason, '60 giây không có phản hồi');
    });
}

// ---------- T-5 cachedSearch (AC-4) ----------
test('cachedSearch dùng lại kết quả cùng từ khóa trong 10 phút, quá hạn thì tìm lại', async () => {
    const dir = tmp();
    let calls = 0, t = Date.parse('2026-12-11T00:00:00Z');
    const search = async (_, target, max) => (calls++, Array.from({length: Math.min(max, 3)}, (_, i) => ({aweme_id: `${i}`})));
    const opts = {dataDir: dir, now: () => t, search};
    assert.equal((await cachedSearch(null, {keyword: 'k'}, 2, opts)).length, 2);
    t += 9 * 60_000;
    assert.equal((await cachedSearch(null, {keyword: 'k'}, 2, opts)).length, 2);
    assert.equal(calls, 1);
    assert.equal((await cachedSearch(null, {keyword: 'k'}, 5, opts)).length, 3); // cần nhiều hơn → tìm lại
    assert.equal(calls, 2);
    assert.equal((await cachedSearch(null, {keyword: 'k'}, 4, opts)).length, 3); // lần trước đã xin 5, chỉ có 3
    assert.equal(calls, 2);
    t += 11 * 60_000;
    await cachedSearch(null, {keyword: 'k'}, 2, opts);
    assert.equal(calls, 3);
});

// ---------- T-7 pickStream (AC-6) ----------
const br = (gear, url, extra = {}) => ({gear_name: gear, bit_rate: 1, play_addr: {url_list: [url, `${url}-1`, `${url}-2`, `${url}-3`]}, ...extra});

test('pickStream chọn đúng chất lượng, ưu tiên H.264, tối đa 3 link', () => {
    const aweme = {video: {bit_rate: [
        br('normal_1080_0', 'h264-1080'), br('normal_720_0', 'h265-720', {is_h265: 1}), br('low_720_0', 'h264-720'), br('normal_540_0', 'h264-540'),
    ], download_addr: {url_list: ['watermark']}}};
    const r = pickStream(aweme, '720');
    assert.deepEqual(r.urls, ['h264-720', 'h264-720-1', 'h264-720-2']);
    assert.equal(r.h265, false);
    assert.equal(r.report.chosen, 'low_720_0');
    assert.equal(r.report.available.length, 4);
    assert.equal(pickStream(aweme, 'best').urls[0], 'h264-1080');
    assert.equal(pickStream(aweme, '540').urls[0], 'h264-540');
});

test('pickStream chỉ có H.265 thì vẫn chọn và báo h265 (nhận qua bytevc1)', () => {
    const r = pickStream({video: {bit_rate: [br('normal_720_0', 'https://x/bytevc1/v.mp4')]}}, '720');
    assert.equal(r.h265, true);
    assert.equal(r.urls[0], 'https://x/bytevc1/v.mp4');
});

test('pickStream thiếu bit_rate dùng play_addr, url_list ít hơn 3 link; không bao giờ dùng download_addr', () => {
    const r = pickStream({video: {play_addr: {url_list: ['p0', 'p1']}, download_addr: {url_list: ['wm']}}}, '1080');
    assert.deepEqual(r.urls, ['p0', 'p1']);
    assert.equal(r.report.chosen, 'play_addr');
    assert.throws(() => pickStream({video: {download_addr: {url_list: ['wm']}}}, '720'), /không có luồng tải/);
});

test('pickStream không có đúng chất lượng thì lấy luồng thấp hơn gần nhất', () => {
    const r = pickStream({video: {bit_rate: [br('normal_1080_0', 'a'), br('normal_540_0', 'b')]}}, '720');
    assert.equal(r.urls[0], 'b');
});

// ---------- T-8 downloadStream (AC-7) ----------
const resp = (status, body = '', headers = {}) => new Response(status === 204 ? null : body, {status, headers});

test('downloadStream: link [0], [1] trả 403 thì tải từ link [2], gửi Referer/Cookie', async () => {
    const file = path.join(tmp(), 'v.mp4');
    const seen = [];
    const fetchImpl = async (url, opt) => (seen.push([url, opt.headers]), url === 'u2' ? resp(200, 'VIDEO', {'content-length': '5'}) : resp(403));
    await downloadStream(['u0', 'u1', 'u2'], file, {headers: {Referer: 'https://www.douyin.com/', Cookie: 'c=1'}, fetchImpl});
    assert.equal(fs.readFileSync(file, 'utf8'), 'VIDEO');
    assert.deepEqual(seen.map(s => s[0]), ['u0', 'u1', 'u2']);
    assert.equal(seen[2][1].Referer, 'https://www.douyin.com/');
    assert.equal(seen[2][1].Cookie, 'c=1');
    assert.ok(!fs.existsSync(`${file}.part`));
});

test('downloadStream: cả 3 link lỗi thì ném LinksExpired', async () => {
    const file = path.join(tmp(), 'v.mp4');
    await assert.rejects(downloadStream(['a', 'b', 'c', 'd'], file, {fetchImpl: async () => resp(410)}),
        e => e instanceof LinksExpired && e.reasons.length === 3);
});

test('downloadStream: đứt giữa chừng thì link sau tải tiếp bằng Range', async () => {
    const file = path.join(tmp(), 'v.mp4');
    const ranges = [];
    const fetchImpl = async (url, opt) => {
        ranges.push(opt.headers.Range);
        if (url === 'a') return resp(200, 'ABC', {'content-length': '6'}); // máy chủ đóng sớm: 3/6 byte
        return resp(206, 'DEF', {'content-range': 'bytes 3-5/6', 'content-length': '3'});
    };
    await downloadStream(['a', 'b'], file, {fetchImpl});
    assert.deepEqual(ranges, [undefined, 'bytes=3-']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'ABCDEF');
});

test('downloadStream: chậm dưới ngưỡng thì đổi link', async () => {
    const file = path.join(tmp(), 'v.mp4');
    // giống fetch thật: abort signal làm luồng body lỗi
    const slow = signal => new ReadableStream({
        async pull(c) {
            await new Promise(r => setTimeout(r, 40));
            if (signal.aborted) c.error(new Error('aborted'));
            else c.enqueue(new Uint8Array([1]));
        },
    });
    const fetchImpl = async (url, opt) => url === 'slow'
        ? new Response(slow(opt.signal), {status: 200, headers: {'content-length': '1000000'}})
        : resp(200, 'OK', {'content-length': '2'});
    const logs = [];
    await downloadStream(['slow', 'fast'], file, {fetchImpl, slowMs: 100, minBps: 1000, onLog: l => logs.push(l)});
    assert.equal(fs.readFileSync(file, 'utf8'), 'OK');
    assert.match(logs[0], /chậm/);
});

test('downloadStream: không phản hồi quá thời gian chờ thì đổi link', async () => {
    const file = path.join(tmp(), 'v.mp4');
    const fetchImpl = (url, opt) => url === 'hang'
        ? new Promise((_, reject) => opt.signal.addEventListener('abort', () => reject(new Error('aborted'))))
        : Promise.resolve(resp(200, 'OK'));
    const logs = [];
    await downloadStream(['hang', 'ok'], file, {fetchImpl, timeoutMs: 50, onLog: l => logs.push(l)});
    assert.equal(fs.readFileSync(file, 'utf8'), 'OK');
    assert.match(logs[0], /không phản hồi/);
});

// ---------- T-9 fetchVideo (AC-7) ----------
const aweme = (id, url) => ({aweme_id: id, video: {play_addr: {url_list: [url]}}});

test('fetchVideo: cả 3 link lỗi thì lấy link mới rồi tải được, ghi stream_report', async () => {
    const dir = tmp();
    let refreshes = 0;
    const download = async (urls, file) => {
        if (urls[0] === 'old') throw new LinksExpired(['403']);
        fs.writeFileSync(file, 'x');
    };
    const r = await fetchVideo(null, aweme('7', 'old'), dir, {refresh: async () => (refreshes++, aweme('7', 'new')), download});
    assert.equal(refreshes, 1);
    assert.equal(path.basename(r.file), 'douyin_7.mp4');
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'douyin_7.stream_report.json'), 'utf8'));
    assert.equal(report.rounds.length, 2);
});

test('fetchVideo: vẫn lỗi sau 2 vòng lấy link mới thì báo lỗi, không thử vô hạn', async () => {
    let downloads = 0, refreshes = 0;
    const download = async () => { downloads++; throw new LinksExpired(['410']); };
    await assert.rejects(fetchVideo(null, aweme('8', 'x'), tmp(), {refresh: async () => (refreshes++, aweme('8', 'y')), download}),
        /sau 2 lần lấy link mới/);
    assert.equal(downloads, 3);
    assert.equal(refreshes, 2);
});

// ---------- T-10 verifyDownload (AC-8) ----------
const PROBE_OK = `Input #0, mov,mp4, from 'v.mp4':
  Duration: 00:00:15.03, start: 0.000000, bitrate: 1200 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 720x1280, 1000 kb/s, 30 fps, 30 tbr
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s`;

test('parseProbe đọc codec, độ phân giải, fps, thời lượng, các stream', () => {
    assert.deepEqual(parseProbe(PROBE_OK), {codec: 'h264', width: 720, height: 1280, fps: 30, duration: 15.03, streams: ['Video:h264', 'Audio:aac']});
});

test('file thiếu stream video hoặc lệch thời lượng > 1 giây thì báo lỗi; lệch ≤ 1 giây thì đạt', () => {
    const audioOnly = parseProbe('  Duration: 00:00:15.00, start: 0\n  Stream #0:0: Audio: aac, 44100 Hz');
    assert.throws(() => checkProbe(audioOnly, 15000), /thiếu stream video/);
    assert.throws(() => checkProbe(parseProbe(PROBE_OK), 17000), /dài 15.0s, Douyin báo 17.0s/);
    assert.equal(checkProbe(parseProbe(PROBE_OK), 16000).codec, 'h264');
});

test('verifyDownload ghi meta.json khi file hợp lệ', async () => {
    const file = path.join(tmp(), 'douyin_1.mp4');
    const meta = await verifyDownload('ffmpeg', file, 15000, {probe: async () => PROBE_OK});
    assert.equal(meta.duration, 15.03);
    assert.ok(fs.existsSync(file.replace('.mp4', '.meta.json')));
});

// ---------- T-11 caption Douyin (AC-10) ----------
test('captionSources tìm url trong khóa caption/subtitle lồng nhau, tiếng Trung trước', () => {
    const a = {caption: 'mô tả video', video: {cla_info: {caption_infos: [
        {lang: 'eng-US', url: 'https://cap/en.vtt'}, {lang: 'cmn-Hans-CN', url: 'https://cap/zh.vtt?a=1\\u0026b=2'},
    ]}}, music: {play_url: {url_list: ['https://m.mp3']}}};
    assert.deepEqual(captionSources(a).map(s => s.url), ['https://cap/zh.vtt?a=1&b=2', 'https://cap/en.vtt']);
    assert.deepEqual(captionSources({video: {}}), []);
});

test('parseCaption đọc WebVTT và JSON (ms), bỏ dòng rỗng', () => {
    const vtt = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\n<c>你好</c>\n\n00:03.000 --> 00:04.000\n世界\n\n00:05.000 --> 00:06.000\n\n';
    assert.deepEqual(parseCaption(vtt), [{start: 1, end: 2.5, text: '你好'}, {start: 3, end: 4, text: '世界'}]);
    const json = JSON.stringify({utterances: [{text: '二', start_time: 3000, end_time: 4000}, {text: '一', start_time: 1000, end_time: 2000}]});
    assert.deepEqual(parseCaption(json), [{start: 1, end: 2, text: '一'}, {start: 3, end: 4, text: '二'}]);
    assert.deepEqual(parseCaption('{bad'), []);
});

test('findCaptions ghi captions.json cạnh video; lỗi tải thì bỏ qua trả null', async () => {
    const file = path.join(tmp(), 'douyin_5.mp4');
    const a = {video: {cla_info: {caption_infos: [{lang: 'zh', url: 'https://cap/zh.vtt'}]}}};
    let headers;
    const out = await findCaptions(a, file, {headers: {Cookie: 'c'}, fetchImpl: async (u, o) => (headers = o.headers, resp(200, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n你好\n'))});
    assert.equal(out, file.replace('.mp4', '.captions.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), [{start: 1, end: 2, text: '你好'}]);
    assert.equal(headers.Cookie, 'c');
    assert.equal(await findCaptions(a, file, {fetchImpl: async () => resp(403)}), null);
    assert.equal(await findCaptions({video: {}}, file), null);
});
