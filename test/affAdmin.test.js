// FEAT-019: lấy link aff từ admin-service (stub HTTP thật trên cổng ngẫu nhiên)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {loadLinks, linksFile, refreshOnStartup, loadLinksInBackground, affApiChanged, testAdminApi, fetchAdminLinks, setAdminFetch} from '../src/affLinks.js';
import {bus} from '../src/logger.js';

// FEAT-021 (PMO trả về #86): giao diện thiếu ô link admin + API key → khoá cấu hình phải có trong FIELDS và có ô nhập
const readSrc = f => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const defaultKeys = () => [.../const defaults = \(\) => \(\{([\s\S]*?)\n\}\);/.exec(readSrc('config.js'))[1].matchAll(/^\s+(\w+):/gm)]
    .map(m => m[1]);
const formFields = () => [.../const FIELDS = \[([\s\S]*?)\];/.exec(readSrc('renderer.js'))[1].matchAll(/'(\w+)'/g)].map(m => m[1]);
const htmlIds = () => new Set([...readSrc('index.html').matchAll(/\bid="([\w-]+)"/g)].map(m => m[1]));

test('form cấu hình có ô link API admin, API key, loại nội dung, sàn để lấy SP affiliate', () => {
    const fields = formFields();
    const ids = htmlIds();
    for (const k of ['affApiUrl', 'affApiKey', 'affCategory', 'affMarketplace']) {
        assert.ok(fields.includes(k), `${k} thiếu trong FIELDS`);
        assert.ok(ids.has(k), `${k} thiếu ô nhập`);
    }
});

test('mọi khoá cấu hình mặc định đều được form đọc/lưu và có ô nhập cùng id', () => {
    const fields = formFields();
    const ids = htmlIds();
    // FEAT-029 D-5: dayHours đọc/ghi qua bảng "Lịch tổng"; 6 khoá giờ cũ chỉ để chuyển đổi, form ghi rỗng
    const renderer = readSrc('renderer.js');
    const hourKeys = /const OLD_HOUR_KEYS = \[([\s\S]*?)\];/.exec(renderer)[1].match(/\w+/g);
    assert.match(renderer, /cfg\.dayHours = formatDayHours\(dayHours\)/);
    assert.ok(ids.has('dayOverview'));
    assert.deepEqual(defaultKeys().filter(k => !fields.includes(k) && k !== 'dayHours' && !hourKeys.includes(k)), []);
    assert.deepEqual(fields.filter(f => !ids.has(f)), []);
});

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ntt-aff-admin-'));
const OLD = [{link: 'https://s.shopee.vn/old', name: 'Cũ'}];
const writeOld = dir => fs.writeFileSync(linksFile(dir), JSON.stringify({updatedAt: '2020-01-01T00:00:00.000Z', items: OLD}));

// handler(req, res) → {url, close}; ghi lại request đã nhận
async function stub(handler) {
    const requests = [];
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        requests.push({url: req.url, key: req.headers['x-api-key']});
        handler(req, res);
    });
    server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const close = () => new Promise(r => { sockets.forEach(s => s.destroy()); server.close(r); });
    return {url: `http://127.0.0.1:${server.address().port}`, requests, close};
}

const json = body => (req, res) => { res.writeHead(200, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
const cfgFor = (dataDir, url) => ({dataDir, affApiUrl: url, affApiKey: 'k-aff', affCategory: 'meo', affMarketplace: 'SHOPEE'});

function captureWarn(type = 'warn') {
    const lines = [];
    const on = e => { if (e.type === type) lines.push(e.msg); };
    bus.on('log', on);
    return {lines, stop: () => bus.off('log', on)};
}

test('TC-27 loadLinks: admin trả 2 SP → {link,name}, ghi đè link.update, gửi X-API-Key + filter', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const s = await stub(json([
        {id: 1, name: 'Pate', link: 'https://s.shopee.vn/a', marketplace: 'SHOPEE', platforms: ['FACEBOOK']},
        {id: 2, name: 'Cát', link: 'https://s.shopee.vn/b', marketplace: 'SHOPEE', platforms: ['FACEBOOK']},
    ]));
    try {
        const items = await loadLinks(cfgFor(dir, `${s.url}/api/`));
        const expected = [{link: 'https://s.shopee.vn/a', name: 'Pate'}, {link: 'https://s.shopee.vn/b', name: 'Cát'}];
        assert.deepEqual(items, expected);
        assert.deepEqual(JSON.parse(fs.readFileSync(linksFile(dir), 'utf8')).items, expected);
        assert.equal(s.requests[0].url, '/api/tunnel/aff-products?category=meo&marketplace=SHOPEE');
        assert.equal(s.requests[0].key, 'k-aff');
    } finally {
        await s.close();
    }
});

test('TC-28 loadLinks: admin trả 200 rỗng → rỗng, không dùng file cũ (D-4)', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const s = await stub(json([]));
    try {
        assert.deepEqual(await loadLinks(cfgFor(dir, s.url)), []);
    } finally {
        await s.close();
    }
});

test('TC-29 loadLinks: admin 500 / 401 / từ chối kết nối / giữ header quá giờ → link.update cũ, log có mã', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const warn = captureWarn('error'); // FEAT-023 D-2: lỗi admin log mức error
    try {
        for (const status of [500, 401]) {
            const s = await stub((req, res) => { res.writeHead(status); res.end(); });
            assert.deepEqual(await loadLinks(cfgFor(dir, s.url)), OLD);
            await s.close();
        }
        const dead = await stub(() => {});
        const deadUrl = dead.url;
        await dead.close();
        assert.deepEqual(await loadLinks(cfgFor(dir, deadUrl)), OLD);
        const hang = await stub(() => {}); // không bao giờ gửi header
        assert.deepEqual(await loadLinks(cfgFor(dir, hang.url), {timeoutMs: 200}), OLD);
        await hang.close();
    } finally {
        warn.stop();
    }
    assert.equal(warn.lines.length, 4);
    assert.match(warn.lines[0], /\[HTTP_500\]/);
    assert.match(warn.lines[1], /\[HTTP_401\]/);
    assert.match(warn.lines[2], /\[ECONNREFUSED\]/);
    assert.match(warn.lines[3], /\[TimeoutError\]/);
    assert.deepEqual(JSON.parse(fs.readFileSync(linksFile(dir), 'utf8')).items, OLD); // file cũ không bị đổi
});

test('TC-29 loadLinks: body không phải danh sách → link.update cũ', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const s = await stub(json({code: 'X'}));
    try {
        assert.deepEqual(await loadLinks(cfgFor(dir, s.url)), OLD);
    } finally {
        await s.close();
    }
});

test('TC-30 loadLinks: admin lỗi và chưa có link.update → rỗng, không văng lỗi', async () => {
    const s = await stub((req, res) => { res.writeHead(503); res.end(); });
    try {
        assert.deepEqual(await loadLinks(cfgFor(tmpDir(), s.url)), []);
    } finally {
        await s.close();
    }
});

test('TC-31 loadLinks: chưa cấu hình admin → đọc link.update, không gọi HTTP', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const s = await stub(json([]));
    try {
        assert.deepEqual(await loadLinks({dataDir: dir, affApiUrl: ''}), OLD);
        assert.equal(s.requests.length, 0);
    } finally {
        await s.close();
    }
});

test('TC-32 refreshOnStartup: đã cấu hình admin → không crawl Beacons', async () => {
    // findChrome/needRefresh không được gọi: dataDir không tồn tại cũng không lỗi, không mở Chrome
    const logs = [];
    const on = e => logs.push(e.msg);
    bus.on('log', on);
    try {
        await refreshOnStartup({dataDir: path.join(tmpDir(), 'khong-co'), affApiUrl: 'http://127.0.0.1:1'});
    } finally {
        bus.off('log', on);
    }
    assert.equal(logs.length, 1);
    assert.match(logs[0], /không crawl Beacons/);
});

// FEAT-023: log mọi lần lấy danh sách SP từ admin, không lộ API key
const KEY = 'SECRET-X-aff';
const allLogs = [];

// Gọi loadLinks với stub handler, gom log theo loại; url ghi đè affApiUrl ('' = chưa cấu hình)
async function callAdmin(handler, {dir = tmpDir(), url, opts} = {}) {
    const s = await stub(handler);
    const lines = [];
    const on = e => lines.push(e);
    bus.on('log', on);
    let items;
    try {
        items = await loadLinks({...cfgFor(dir, url ?? s.url), affApiKey: KEY}, opts);
    } finally {
        bus.off('log', on);
        await s.close();
    }
    allLogs.push(...lines);
    const of = type => lines.filter(e => e.type === type).map(e => e.msg);
    return {items, of, requests: s.requests};
}

const oldDir = () => {
    const dir = tmpDir();
    writeOld(dir);
    return dir;
};

test('TC-1 log bắt đầu có URL lọc và log OK đếm SP hợp lệ, mục bị bỏ, thời gian', async () => {
    const r = await callAdmin(json([
        ...[1, 2, 3, 4].map(i => ({name: `SP${i}`, link: `https://s.shopee.vn/${i}`})),
        {name: 'Thiếu link'},
    ]));
    assert.equal(r.items.length, 4);
    assert.equal(r.requests[0].key, KEY);
    assert.ok(r.of('info').some(m => /Bắt đầu lấy danh sách SP từ admin: GET http:\/\/127\.0\.0\.1:\d+\/tunnel\/aff-products\?category=meo&marketplace=SHOPEE/.test(m)));
    assert.ok(r.of('ok').some(m => /Admin trả 4 SP, bỏ 1 mục thiếu link\/tên, \d+ ms/.test(m)));
});

test('TC-2 admin trả danh sách rỗng vẫn log OK 0 SP', async () => {
    const r = await callAdmin(json([]));
    assert.ok(r.of('ok').some(m => /Admin trả 0 SP, bỏ 0 mục/.test(m)));
});

test('TC-3 HTTP 500 log lỗi có mã, thời gian, body cắt còn 200 ký tự và số link file cũ', async () => {
    const r = await callAdmin((req, res) => { res.writeHead(500); res.end('x'.repeat(1000)); }, {dir: oldDir()});
    assert.deepEqual(r.items, OLD);
    const [line] = r.of('error');
    assert.match(line, /\[HTTP_500\] sau \d+ ms: admin trả HTTP 500: x+$/);
    assert.equal(/x+$/.exec(line)[0].length, 200);
    assert.ok(r.of('warn').some(m => /Dùng link\.update cũ \(1 link\)/.test(m)));
});

test('TC-4 HTTP 401 mà đọc body lỗi vẫn log lỗi HTTP_401, không ném lỗi mới', async () => {
    const r = await callAdmin((req, res) => {
        res.writeHead(401, {'Content-Length': '1000'});
        res.write('abc');
        setTimeout(() => res.socket.destroy(), 50);
    }, {dir: oldDir()});
    assert.deepEqual(r.items, OLD);
    assert.match(r.of('error')[0], /\[HTTP_401\] sau \d+ ms: admin trả HTTP 401$/);
});

test('TC-5 admin tắt → log lỗi ECONNREFUSED và số link file cũ', async () => {
    const dead = await stub(() => {});
    const deadUrl = dead.url;
    await dead.close();
    const r = await callAdmin(json([]), {dir: oldDir(), url: deadUrl});
    assert.deepEqual(r.items, OLD);
    assert.match(r.of('error')[0], /\[ECONNREFUSED\] sau \d+ ms/);
    assert.ok(r.of('warn').some(m => /Dùng link\.update cũ \(1 link\)/.test(m)));
});

test('TC-6 timeout → log lỗi TimeoutError', async () => {
    const r = await callAdmin(() => {}, {dir: oldDir(), opts: {timeoutMs: 200}});
    assert.deepEqual(r.items, OLD);
    assert.match(r.of('error')[0], /\[TimeoutError\] sau \d+ ms/);
});

test('TC-7 body là object hoặc không phải JSON → log lỗi BAD_BODY', async () => {
    const notJson = (req, res) => { res.writeHead(200); res.end('<html>'); };
    for (const handler of [json({code: 'X'}), notJson]) {
        const r = await callAdmin(handler, {dir: oldDir()});
        assert.deepEqual(r.items, OLD);
        assert.match(r.of('error')[0], /\[BAD_BODY\] sau \d+ ms/);
    }
});

test('TC-8 admin lỗi và chưa có link.update → log rõ link.update rỗng (0 link)', async () => {
    const r = await callAdmin((req, res) => { res.writeHead(503); res.end(); });
    assert.deepEqual(r.items, []);
    assert.ok(r.of('warn').some(m => m.endsWith('link.update rỗng (0 link)')));
});

test('TC-9 chưa cấu hình affApiUrl → log cảnh báo kèm số link file, không gọi admin', async () => {
    const r = await callAdmin(json([]), {dir: oldDir(), url: ''});
    assert.deepEqual(r.items, OLD);
    assert.equal(r.requests.length, 0);
    assert.ok(r.of('warn').some(m => /Chưa cấu hình API admin, dùng link\.update \(1 link\)/.test(m)));
});

test('TC-11 ghi link.update lỗi vẫn log OK số SP và cảnh báo ghi file', async () => {
    const notDir = path.join(tmpDir(), 'la-file');
    fs.writeFileSync(notDir, '');
    const r = await callAdmin(json([{name: 'Pate', link: 'https://s.shopee.vn/a'}]), {dir: notDir});
    assert.equal(r.items.length, 1);
    assert.ok(r.of('ok').some(m => /Admin trả 1 SP/.test(m)));
    assert.ok(r.of('warn').some(m => /Không ghi được link\.update/.test(m)));
});

test('TC-10 không dòng log nào của TC-1…TC-11 chứa API key', () => {
    assert.ok(allLogs.length >= 20);
    assert.deepEqual(allLogs.filter(e => e.msg.includes(KEY)), []);
});

// FEAT-023: gọi nền lúc mở app / sau lưu (BR-7, BR-8) và nút Test API (LOGIC-01: BR-9, BR-10)
function captureAll() {
    const lines = [];
    const on = e => lines.push(e);
    bus.on('log', on);
    return {lines, stop: () => bus.off('log', on)};
}

test('TC-12 gọi nền: loadLinks ném lỗi (async hoặc đồng bộ) → không reject, chỉ log lỗi', async () => {
    const cap = captureAll();
    try {
        await loadLinksInBackground({}, async () => { throw new Error('nổ async'); });
        await loadLinksInBackground({}, () => { throw new Error('nổ sync'); });
    } finally {
        cap.stop();
    }
    const errors = cap.lines.filter(e => e.type === 'error').map(e => e.msg);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /nổ async/);
});

test('TC-12 gọi nền trả về ngay, không chờ admin (không chặn tự chạy tab)', async () => {
    let release;
    const pending = new Promise(r => { release = r; });
    let done = false;
    const p = loadLinksInBackground({}, () => pending).then(() => { done = true; });
    await new Promise(r => setImmediate(r));
    assert.equal(done, false);
    release([]);
    await p;
    assert.equal(done, true);
});

const SAVED = {affApiUrl: 'http://admin/api', affApiKey: 'k', affCategory: 'meo', affMarketplace: 'SHOPEE', caption: 'a'};

test('TC-14 lưu đổi sàn, category hoặc URL → cần lấy lại danh sách', () => {
    assert.equal(affApiChanged(SAVED, {...SAVED, affMarketplace: 'TIKTOK_SHOP'}), true);
    assert.equal(affApiChanged(SAVED, {...SAVED, affCategory: 'cho'}), true);
    assert.equal(affApiChanged(SAVED, {...SAVED, affApiUrl: 'http://khac/api'}), true);
    assert.equal(affApiChanged({}, SAVED), true);
});

test('TC-15 lưu chỉ đổi khoá khác (caption, API key) → không gọi', () => {
    assert.equal(affApiChanged(SAVED, {...SAVED, caption: 'b', affApiKey: 'k2'}), false);
    assert.equal(affApiChanged(SAVED, {...SAVED}), false);
});

test('TC-16 lưu đổi category mà URL admin trống → không gọi', () => {
    assert.equal(affApiChanged(SAVED, {...SAVED, affApiUrl: '', affCategory: 'cho'}), false);
});

const formCfg = (dir, url) => ({dataDir: dir, affApiUrl: url, affApiKey: KEY, affCategory: 'meo', affMarketplace: 'SHOPEE'});

// Gọi testAdminApi với stub, gom log; trả {result | error, logs, requests}
async function callTest(handler, cfgOf) {
    const s = await stub(handler);
    const cap = captureAll();
    const out = {};
    try {
        out.result = await testAdminApi(cfgOf(s.url));
    } catch (err) {
        out.error = err;
    } finally {
        cap.stop();
        await s.close();
    }
    return {...out, logs: cap.lines, requests: s.requests};
}

test('TC-17 Test API: admin trả 5 SP → số SP và 3 tên đầu, không ghi link.update', async () => {
    const dir = tmpDir();
    const r = await callTest(json([1, 2, 3, 4, 5].map(i => ({name: `SP${i}`, link: `https://s.shopee.vn/${i}`}))), url => formCfg(dir, url));
    assert.deepEqual(r.result, {count: 5, names: ['SP1', 'SP2', 'SP3']});
    assert.equal(fs.existsSync(linksFile(dir)), false);
    assert.ok(r.logs.some(e => e.type === 'ok' && /Admin trả 5 SP/.test(e.msg)));
});

test('TC-18 Test API: admin 401 → lỗi có [HTTP_401], log mức error, link.update không đổi', async () => {
    const dir = tmpDir();
    writeOld(dir);
    const before = fs.readFileSync(linksFile(dir), 'utf8');
    const r = await callTest((req, res) => { res.writeHead(401); res.end('sai key'); }, url => formCfg(dir, url));
    assert.match(r.error.message, /^\[HTTP_401\] admin trả HTTP 401: sai key$/);
    assert.ok(r.logs.some(e => e.type === 'error' && /Test API admin lỗi \[HTTP_401\] sau \d+ ms/.test(e.msg)));
    assert.equal(fs.readFileSync(linksFile(dir), 'utf8'), before);
});

test('TC-19 Test API: URL trống → báo "Chưa nhập URL API admin", không gọi admin', async () => {
    const r = await callTest(json([]), () => formCfg(tmpDir(), ''));
    assert.equal(r.error.message, 'Chưa nhập URL API admin');
    assert.equal(r.requests.length, 0);
});

test('TC-20 Test API: kết quả, lỗi trả UI và log không chứa API key', async () => {
    const ok = await callTest(json([{name: 'Pate', link: 'https://s.shopee.vn/a'}]), url => formCfg(tmpDir(), url));
    const bad = await callTest((req, res) => { res.writeHead(500); res.end('lỗi'); }, url => formCfg(tmpDir(), url));
    assert.equal(ok.requests[0].key, KEY);
    const shown = [JSON.stringify(ok.result), bad.error.message, ...ok.logs.map(e => e.msg), ...bad.logs.map(e => e.msg)];
    assert.ok(shown.length >= 5);
    assert.deepEqual(shown.filter(m => m.includes(KEY)), []);
});

test('TC-21 Test API: giá trị form chưa Lưu ghi đè cấu hình đã lưu khi gọi admin', async () => {
    const r = await callTest(json([]), url => ({...SAVED, ...formCfg(tmpDir(), url), affCategory: 'cho'}));
    assert.deepEqual(r.result, {count: 0, names: []});
    assert.equal(r.requests[0].key, KEY);
    assert.match(r.requests[0].url, /^\/tunnel\/aff-products\?category=cho&marketplace=SHOPEE$/);
});

test('TC-21 nút Test API gửi giá trị form hiện tại và có ô hiện kết quả', () => {
    const ids = htmlIds();
    assert.ok(ids.has('btnAffTest') && ids.has('affTestResult'));
    assert.match(readSrc('renderer.js'), /call\('test-aff-api', readForm\(\)\)/);
    assert.match(readSrc('main.js'), /ipcMain\.handle\('test-aff-api'/);
});

test('TC-22 test Comment link aff chờ loadLinks(conf), không truyền thư mục hay Promise', () => {
    const main = readSrc('main.js');
    assert.match(main, /commentReels\(ctx, conf, await loadLinks\(conf\)/);
    assert.doesNotMatch(main, /loadLinks\(conf\.dataDir\)/);
});

// Phần gắn hàm trong main.js (bài học FEAT-021: test cả chỗ gọi, không chỉ hàm thuần)
test('TC-13 reload cửa sổ (did-finish-load lần 2) không gọi admin lại: có cờ affLoaded chặn', () => {
    const main = readSrc('main.js');
    assert.match(main, /let affLoaded = false;/);
    assert.match(main, /if \(!affLoaded\) \{\s*affLoaded = true;\s*loadLinksInBackground\(loadConfig\(\)\);\s*\}/);
    assert.equal(main.match(/loadLinksInBackground\(loadConfig\(\)\)/g).length, 1);
});

test('TC-12 did-finish-load gọi loadLinksInBackground không await (không chặn tự chạy tab)', () => {
    const main = readSrc('main.js');
    const load = main.slice(main.indexOf("'did-finish-load'"), main.indexOf('autoRunTabs(loadConfig())'));
    assert.match(load, /loadLinksInBackground\(loadConfig\(\)\)/);
    assert.doesNotMatch(load, /await\s+loadLinksInBackground/);
});

test('TC-14 save-config so cấu hình trước/sau lưu rồi mới gọi nền với cấu hình mới', () => {
    const main = readSrc('main.js');
    assert.match(main, /const prev = loadConfig\(\);\s*saveConfig\(cfg\);\s*const next = loadConfig\(\);\s*if \(affApiChanged\(prev, next\)\) loadLinksInBackground\(next\);/);
    assert.doesNotMatch(main, /await\s+loadLinksInBackground/);
});

// FEAT-023 #29 (BR-11): app gọi admin qua net.fetch của Electron; test thay bằng fetch giả và luôn đặt lại (R-4)
async function withFetch(fake, fn) {
    setAdminFetch(fake);
    try {
        return await fn();
    } finally {
        setAdminFetch(globalThis.fetch);
    }
}

const ADMIN = 'http://admin.test/api';

test('TC-23 fetch đặt qua setAdminFetch được fetchAdminLinks, loadLinks, testAdminApi dùng, đúng URL và X-API-Key', async () => {
    const calls = [];
    const fake = async (url, init) => {
        calls.push({url, key: init.headers['X-API-Key']});
        return new Response(JSON.stringify([{name: 'Pate', link: 'https://s.shopee.vn/a'}]), {status: 200});
    };
    const dir = tmpDir();
    await withFetch(fake, async () => {
        assert.deepEqual(await fetchAdminLinks(formCfg(dir, ADMIN)), [{link: 'https://s.shopee.vn/a', name: 'Pate'}]);
        assert.equal((await loadLinks(formCfg(dir, ADMIN))).length, 1);
        assert.deepEqual(await testAdminApi(formCfg(dir, ADMIN)), {count: 1, names: ['Pate']});
    });
    assert.equal(calls.length, 3);
    for (const c of calls) {
        assert.equal(c.url, `${ADMIN}/tunnel/aff-products?category=meo&marketplace=SHOPEE`);
        assert.equal(c.key, KEY);
    }
});

async function testWithThrow(err) {
    const cap = captureAll();
    try {
        return await withFetch(async () => { throw err; }, () => testAdminApi(formCfg(tmpDir(), ADMIN)))
            .then(() => assert.fail('phải lỗi'), e => ({error: e, logs: cap.lines}));
    } finally {
        cap.stop();
    }
}

test('TC-24 lỗi mạng Chromium net::ERR_… không có cause → mã ERR_… trong lỗi UI và log', async () => {
    const r = await testWithThrow(new Error('net::ERR_CONNECTION_TIMED_OUT'));
    assert.match(r.error.message, /^\[ERR_CONNECTION_TIMED_OUT\] /);
    assert.ok(r.logs.some(e => e.type === 'error' && /\[ERR_CONNECTION_TIMED_OUT\]/.test(e.msg)));
});

test('TC-25 lỗi undici có cause.code → vẫn giữ mã UND_ERR_CONNECT_TIMEOUT', async () => {
    const r = await testWithThrow(Object.assign(new Error('fetch failed'), {cause: {code: 'UND_ERR_CONNECT_TIMEOUT'}}));
    assert.match(r.error.message, /^\[UND_ERR_CONNECT_TIMEOUT\] /);
});

test('TC-24 lỗi không có cause, không có net::ERR_ → mã là err.name', async () => {
    const r = await testWithThrow(new TypeError('lạ'));
    assert.match(r.error.message, /^\[TypeError\] /);
});

test('TC-26 main.js đặt net.fetch trước createWindow (trước mọi lần loadLinks)', () => {
    const ready = readSrc('main.js').split('app.whenReady()')[1];
    assert.ok(ready.indexOf('setAdminFetch(net.fetch)') >= 0);
    assert.ok(ready.indexOf('setAdminFetch(net.fetch)') < ready.indexOf('createWindow()'));
});
