// FEAT-019: lấy link aff từ admin-service (stub HTTP thật trên cổng ngẫu nhiên)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import {loadLinks, linksFile, refreshOnStartup, loadLinksInBackground, affApiChanged, testAdminApi, fetchAdminLinks, setAdminFetch} from '../src/affLinks.js';
import {bus} from '../src/logger.js';
import {EventEmitter} from 'events';
import {closeModal, parseProduct, runAffJob} from '../src/affJob.js';
import {startServer, startTunnel} from '../src/affTunnel.js';
import {diagnostics} from '../src/setupStatus.js';
import {loadKeywords, pickProduct} from '../src/affKeywords.js';
import {runJob} from '../src/jobQueue.js';
import {TiktokScheduler} from '../src/tiktokSchedule.js';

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
    // FEAT-042 R-5: configVersion do app ghi lúc nâng cấp, không có ô nhập
    assert.ok(!fields.includes('configVersion'));
    assert.deepEqual(defaultKeys().filter(k => !fields.includes(k) && k !== 'dayHours' && k !== 'configVersion' && !hourKeys.includes(k)), []);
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

// ---------- FEAT-039: đọc sản phẩm TikTok Shop, từ khoá mới, chọn sản phẩm ----------
// Admin giả: routes['METHOD /path'] = (req, body) => [status, json, headers]; ghi lại {route, body, headers}
async function affStub(routes) {
    const calls = [];
    const s = await stub((req, res) => {
        let raw = '';
        req.on('data', d => { raw += d; }).on('end', () => {
            const route = `${req.method} ${req.url}`;
            const body = raw ? JSON.parse(raw) : null;
            calls.push({route, body, headers: req.headers});
            const [status, data, headers] = routes[route]?.(req, body) ?? [404];
            res.writeHead(status, headers);
            res.end(data === undefined ? undefined : JSON.stringify(data));
        });
    });
    return {...s, calls, of: route => calls.filter(c => c.route === route)};
}

// Trang giả: buttons = {đoạn selector: số lần bấm thì đóng (Infinity = không đóng được)}
function productPage({title = 'Máy xay tỏi', url = 'https://www.tiktok.com/view/product/1729384756012345678', text = '', buttons = {}} = {}) {
    const state = {clicks: [], closed: false, shot: null};
    const left = {...buttons};
    const page = {
        state, url: () => url, goto: async () => {}, close: async () => { state.closed = true; },
        screenshot: async ({path: p}) => { state.shot = p; },
        locator: selector => {
            const key = Object.keys(left).find(k => selector.includes(k));
            const loc = {
                first: () => loc, waitFor: async () => {},
                isVisible: async () => key !== undefined && left[key] > 0,
                click: async () => { state.clicks.push(key); left[key]--; },
                textContent: async () => (selector === 'h1' ? title : ''),
                innerText: async () => `Trang chủ 1.000₫\n${title}\n${text}`,
            };
            return loc;
        },
    };
    return page;
}

test('FEAT-039 AC-2, TC-4, TC-5 đóng modal: không có thì qua ngay, đổi class dùng dự phòng, không đóng được vẫn đi tiếp', async () => {
    const run = async buttons => {
        const page = productPage({buttons});
        return [await closeModal(page, {stepMs: 0}), page.state.clicks];
    };
    assert.deepEqual(await run({}), [true, []]);
    assert.deepEqual(await run({'closeIcon-d8KdpY': 1}), [true, ['closeIcon-d8KdpY']]);
    assert.deepEqual(await run({'38.7 12.12': 1}), [true, ['38.7 12.12']]);
    assert.deepEqual(await run({'aria-label': 2}), [true, ['aria-label', 'aria-label']]);
    const [closed, clicks] = await run({'aria-label': Infinity});
    assert.equal(closed, false);
    assert.equal(clicks.length, 3);
});

test('FEAT-039 AC-3 đọc đủ trường từ chữ trên trang, trường thiếu là null, bỏ query của link', async () => {
    const full = await parseProduct(productPage({
        url: 'https://www.tiktok.com/shop/vn/pdp/may-xay/1729384756012345678?utm=x',
        text: '4.3 (12.3K)\n231.1K đã được bán\n79.000₫ 199.000₫\n-60%\nMiễn phí vận chuyển\nĐược bán bởi Dr.flash Life-VN\nGợi ý',
    }));
    assert.deepEqual(full, {
        finalUrl: 'https://www.tiktok.com/shop/vn/pdp/may-xay/1729384756012345678', productKey: '1729384756012345678',
        title: 'Máy xay tỏi', price: 79000, priceOriginal: 199000, discountPct: -60, shopName: 'Dr.flash Life-VN',
        rating: 4.3, ratingCountText: '12.3K', soldText: '231.1K đã được bán', freeship: true,
    });
    const bare = await parseProduct(productPage({text: '12.000 đã bán'}));
    for (const k of ['price', 'priceOriginal', 'discountPct', 'shopName', 'rating', 'ratingCountText', 'freeship']) assert.equal(bare[k], null, k);
    assert.equal(bare.soldText, '12.000 đã bán');
});

test('FEAT-039 TC-6 không có tên hoặc trang xác minh, đăng nhập thì báo lỗi; tên thường không có mã vẫn nhận', async () => {
    await assert.rejects(parseProduct(productPage({title: ''})), /Không đọc được tên/);
    await assert.rejects(parseProduct(productPage({title: 'Log in to TikTok', url: 'https://www.tiktok.com/login'})), /Không đọc được tên/);
    assert.equal((await parseProduct(productPage({url: 'https://www.tiktok.com/x'}))).productKey, null);
});

const NEXT = 'POST /tunnel/aff-jobs/next';
const RESULT = 'POST /tunnel/aff-jobs/7/result';
const AI = 'POST /internal/ai/product-keywords';
const JOB = () => [200, {id: 7, link: 'https://vt.tiktok.com/x', knownTypes: ['storage']}];
const affCfg = (s, dataDir = tmpDir()) => ({dataDir, affApiUrl: s.url, affApiKey: 'k', translateUrl: `${s.url}/`, translateKey: 'ai-key'});

test('FEAT-039 AC-8 nhận việc, đọc trang, xin AI bằng khoá server dịch, gửi kết quả và đóng tab', async () => {
    const s = await affStub({[NEXT]: JOB, [RESULT]: () => [204], [AI]: () => [200, {productType: 'kitchen', keywords: ['绞肉机']}]});
    const page = productPage({text: '79.000₫'});
    try {
        assert.equal(await runAffJob(affCfg(s), {openCtx: async () => ({newPage: async () => page}), stepMs: 0}), true);
    } finally {
        await s.close();
    }
    const [{body}] = s.of(RESULT);
    assert.deepEqual([body.title, body.price, body.productType, body.keywords], ['Máy xay tỏi', 79000, 'kitchen', ['绞肉机']]);
    const [ai] = s.of(AI);
    assert.equal(ai.headers['x-internal-key'], 'ai-key');
    assert.deepEqual(ai.body, {title: 'Máy xay tỏi', knownTypes: ['storage']});
    assert.equal(page.state.closed, true);
});

test('FEAT-039 TC-15 AI lỗi hoặc chưa cấu hình vẫn gửi sản phẩm kèm lý do', async () => {
    const s = await affStub({[NEXT]: JOB, [RESULT]: () => [204], [AI]: () => [503, {message: 'quota'}]});
    const openCtx = async () => ({newPage: async () => productPage()});
    try {
        await runAffJob(affCfg(s), {openCtx, stepMs: 0});
        await runAffJob({...affCfg(s), translateKey: ''}, {openCtx, stepMs: 0});
    } finally {
        await s.close();
    }
    const [first, second] = s.of(RESULT).map(c => c.body);
    assert.deepEqual([first.title, first.keywords], ['Máy xay tỏi', []]);
    assert.match(first.suggestError, /HTTP_503/);
    assert.match(second.suggestError, /chưa cấu hình/);
    assert.equal(s.of(AI).length, 1);
});

test('FEAT-039 TC-6 trang captcha: gửi lỗi kèm đường dẫn ảnh, không gọi AI, vẫn đóng tab', async () => {
    const s = await affStub({[NEXT]: JOB, [RESULT]: () => [204]});
    const page = productPage({title: ''});
    try {
        await runAffJob(affCfg(s), {openCtx: async () => ({newPage: async () => page}), stepMs: 0});
    } finally {
        await s.close();
    }
    const [{body}] = s.of(RESULT);
    assert.match(body.error, /Không đọc được tên sản phẩm.*viec-7\.png/);
    assert.equal(body.error.includes(page.state.shot), true);
    assert.equal(s.of(AI).length, 0);
    assert.equal(page.state.closed, true);
});

test('FEAT-039 kết quả bị admin từ chối 400 thì gửi lỗi thay vì để việc lặp mãi', async () => {
    const s = await affStub({[NEXT]: JOB, [RESULT]: (req, body) => (body.error ? [204] : [400]), [AI]: () => [502]});
    try {
        assert.equal(await runAffJob(affCfg(s), {openCtx: async () => ({newPage: async () => productPage()}), stepMs: 0}), true);
    } finally {
        await s.close();
    }
    assert.match(s.of(RESULT)[1].body.error, /từ chối/);
});

test('FEAT-039 không hỏi việc khi hàng đợi bận hoặc chưa cấu hình; không có việc thì không mở Chrome', async () => {
    const s = await affStub({[NEXT]: () => [204]});
    const openCtx = async () => { throw new Error('không được mở Chrome'); };
    try {
        assert.equal(await runAffJob({...affCfg(s), affApiUrl: ''}, {openCtx}), false);
        await runJob('Đăng video', async () => assert.equal(await runAffJob(affCfg(s), {openCtx}), false));
        assert.equal(s.calls.length, 0);
        assert.equal(await runAffJob(affCfg(s), {openCtx}), false);
        assert.equal(s.calls.length, 1);
    } finally {
        await s.close();
    }
});

const BUNDLE = {keywords: [{keyword: '绞肉机', productType: 'a', products: [
    {id: 1, name: 'Máy xay', link: 'https://vt.tiktok.com/1', productType: 'a', weight: 100, pinned: false, lastUsedAt: null},
]}], recentProductIds: []};

test('FEAT-039 TC-18 từ khoá mới: lưu kèm ETag, 304 và mất mạng dùng bản lưu, chưa có bản lưu thì rỗng', async () => {
    const s = await affStub({'GET /tunnel/aff-keywords': req => (req.headers['if-none-match'] === '"e1"' ? [304] : [200, BUNDLE, {ETag: '"e1"'}])});
    const cfg = affCfg(s);
    try {
        assert.deepEqual(await loadKeywords(cfg), BUNDLE);
        assert.deepEqual(await loadKeywords(cfg), BUNDLE);
        assert.equal(s.calls[1].headers['if-none-match'], '"e1"');
    } finally {
        await s.close();
    }
    const warn = captureWarn();
    try {
        assert.deepEqual(await loadKeywords(cfg), BUNDLE);
        assert.deepEqual(await loadKeywords({...cfg, dataDir: tmpDir()}), {keywords: [], recentProductIds: []});
    } finally {
        warn.stop();
    }
    assert.equal(warn.lines.length, 2);
    assert.deepEqual(await loadKeywords({dataDir: tmpDir(), affApiUrl: ''}), {keywords: [], recentProductIds: []});
});

test('FEAT-039 AC-4, TC-8, TC-13, TC-14 chấm điểm: ghim, cùng loại, vừa dùng, bằng điểm lấy lâu chưa dùng', () => {
    const p = (id, o = {}) => ({id, productType: 'x', weight: 100, pinned: false, lastUsedAt: null, ...o});
    const pick = (products, recent = []) => pickProduct({productType: 'a', products}, recent)?.id;
    assert.equal(pick([]), undefined);
    assert.equal(pick([p(1), p(2, {productType: 'a'}), p(3)]), 2);
    assert.equal(pick([p(1, {weight: 299}), p(2, {productType: 'a'})]), 2);
    assert.equal(pick([p(1, {productType: 'a'}), p(2)], [1]), 2);
    assert.equal(pick([p(1, {pinned: true}), p(2, {productType: 'a'})], [1]), 1);
    assert.equal(pick([p(1, {lastUsedAt: '2026-12-02T10:00:00'}), p(2, {lastUsedAt: '2026-12-01T10:00:00'})]), 2);
    assert.equal(pick([p(1, {lastUsedAt: '2026-12-01T10:00:00'}), p(2)]), 2);
});

function affScheduler(cfg, {search, output = 'x.mp4', upload = async () => {}}) {
    const sent = [];
    const sch = new TiktokScheduler({...cfg, douyinKeywords: 'mặc định', douyinChannels: ''}, {kind: 'product', rand: () => 0});
    Object.assign(sch, {running: true, env: {}});
    Object.assign(sch.io, {cachedSearch: search, douyinHeaders: async () => ({}), localizeOne: async () => ({output: output && path.join(cfg.dataDir, output), error: 'render lỗi'}),
        uploadToTiktok: upload, sendTelegram: async (_, text) => { sent.push(text); }});
    return {sch, sent};
}
const video = id => ({aweme_id: id, create_time: 1, video: {}, author: {sec_uid: 's'}});

test('FEAT-039 AC-5, AC-6, AC-9 dùng từ khoá mới trước, báo sản phẩm; hết video hoặc sau /reset_kw thì dùng mặc định', async () => {
    let bundle = BUNDLE;
    const s = await affStub({'GET /tunnel/aff-keywords': () => [200, bundle], 'POST /tunnel/aff-usage': () => [204]});
    const asked = [];
    const videos = {'绞肉机': [video('1')], 'mặc định': [video('2'), video('3')]};
    const {sch, sent} = affScheduler(affCfg(s), {search: async (_, {keyword}) => { asked.push(keyword); return videos[keyword]; }});
    try {
        assert.equal((await sch.tryPost({}, 'product')).aweme_id, '1');
        assert.deepEqual(asked, ['绞肉机']);
        assert.match(sent[0], /ID video: 1\nSản phẩm: Máy xay\nhttps:\/\/vt\.tiktok\.com\/1$/);
        assert.deepEqual(s.of('POST /tunnel/aff-usage')[0].body, {keyword: '绞肉机', videoId: '1', productId: 1, result: 'POSTED'});

        assert.equal((await sch.tryPost({}, 'product')).aweme_id, '2'); // hết video của từ khoá mới
        assert.deepEqual(asked.slice(1), ['绞肉机', 'mặc định']);
        assert.match(sent[1], /ID video: 2$/);

        bundle = {keywords: [], recentProductIds: []}; // /reset_kw
        assert.equal((await sch.tryPost({}, 'product')).aweme_id, '3');
        assert.deepEqual(asked.slice(3), ['mặc định']);
        assert.equal(s.of('POST /tunnel/aff-usage').length, 1);
    } finally {
        await s.close();
    }
});

test('FEAT-039 TC-8, TC-10, TC-19 đăng lỗi báo FAILED, từ khoá mới tìm lỗi thì đổi từ khoá, hết sản phẩm vẫn đăng', async () => {
    let bundle = BUNDLE;
    const s = await affStub({'GET /tunnel/aff-keywords': () => [200, bundle], 'POST /tunnel/aff-usage': () => [500]});
    try {
        const failing = affScheduler(affCfg(s), {search: async (_, {keyword}) => (keyword === '绞肉机' ? [video('1')] : []), upload: async () => { throw new Error('lỗi đăng'); }});
        assert.equal(await failing.sch.tryPost({}, 'product'), null);
        assert.equal(s.of('POST /tunnel/aff-usage')[0].body.result, 'FAILED');
        assert.deepEqual(failing.sent, []);

        const broken = affScheduler(affCfg(s), {search: async (_, {keyword}) => {
            if (keyword === '绞肉机') throw new Error('tìm lỗi');
            return [video('2')];
        }});
        assert.equal((await broken.sch.tryPost({}, 'product')).aweme_id, '2');

        bundle = {keywords: [{...BUNDLE.keywords[0], products: []}], recentProductIds: []};
        const empty = affScheduler(affCfg(s), {search: async () => [video('4')]});
        assert.equal((await empty.sch.tryPost({}, 'product')).aweme_id, '4');
        assert.match(empty.sent[0], /ID video: 4$/);
        assert.equal(s.of('POST /tunnel/aff-usage').length, 1);
    } finally {
        await s.close();
    }
});

// ---------- FEAT-039 LOGIC-01: tín hiệu có việc qua tunnel ----------
const wait = ms => new Promise(r => setTimeout(r, ms));
const knock = async (server, {path: p = '/ntt-auto', method = 'POST', key} = {}) =>
    (await fetch(`http://127.0.0.1:${server.address().port}${p}`, {method, headers: key ? {'X-API-Key': key} : {}})).status;

test('FEAT-039 AC-10, AC-15 cổng nhận tín hiệu: đúng khoá 202 và gọi app, sai khoá 401, đường dẫn khác 404', async () => {
    let wakes = 0;
    const server = await startServer({affApiKey: 'khoa-aff', tunnelPort: 0}, () => { wakes++; });
    const noKey = await startServer({affApiKey: '', tunnelPort: 0}, () => { wakes++; });
    try {
        assert.equal(server.address().address, '127.0.0.1');
        assert.equal(await knock(server), 401);
        assert.equal(await knock(server, {key: 'khoa-sai'}), 401);
        assert.equal(await knock(server, {key: 'khoa-aff-dai-hon'}), 401);
        assert.equal(await knock(server, {key: 'khoa-aff', path: '/sbok'}), 404);
        assert.equal(await knock(server, {key: 'khoa-aff', method: 'GET'}), 404);
        assert.equal(await knock(noKey), 401);
        assert.equal(wakes, 0);
        assert.equal(await knock(server, {key: 'khoa-aff'}), 202);
        assert.equal(wakes, 1);
        await assert.rejects(startServer({affApiKey: 'k', tunnelPort: server.address().port}, () => {}), /EADDRINUSE/); // TC-32
    } finally {
        server.close();
        noKey.close();
    }
});

// cloudflared giả: ghi lại các lần chạy; die() giả lập tiến trình chết
function fakeCloudflared() {
    const runs = [];
    const spawnImpl = (cmd, args, opts) => {
        const child = Object.assign(new EventEmitter(), {cmd, args, opts, killed: false, stderr: new EventEmitter(), kill: () => { child.killed = true; }});
        child.die = text => { child.stderr.emit('data', text); child.emit('close', 1); };
        runs.push(child);
        return child;
    };
    return {runs, spawnImpl};
}

test('FEAT-039 AC-14, TC-33, TC-35 cloudflared chết thì chạy lại, giãn dần; stop thì tắt và không chạy lại; không lộ token', async () => {
    const {runs, spawnImpl} = fakeCloudflared();
    const warn = captureWarn();
    try {
        const tunnel = startTunnel('token-bi-mat', {spawnImpl, retryMs: 20});
        assert.equal(runs[0].opts.env.TUNNEL_TOKEN, 'token-bi-mat');
        assert.doesNotMatch(runs[0].args.join(' '), /token-bi-mat|metrics/);
        runs[0].die('INF chạy\nERR token-bi-mat bị từ chối\nINF thoát\n');
        await wait(100);
        assert.equal(runs.length, 2);
        assert.match(warn.lines[0], /sau 0\.02 giây: mã 1 ERR \*\*\* bị từ chối$/);
        runs[1].die('');
        assert.match(warn.lines[1], /sau 0\.04 giây/);
        tunnel.stop(); // đang chờ chạy lại
        await wait(100);
        assert.equal(runs.length, 2);

        const running = startTunnel('token-bi-mat', {spawnImpl, retryMs: 20});
        running.stop();
        assert.equal(runs[2].killed, true);
        runs[2].emit('close', null);
        await wait(60);
        assert.equal(runs.length, 3);
    } finally {
        warn.stop();
    }
    assert.doesNotMatch(warn.lines.join('\n'), /token-bi-mat/);
});

test('FEAT-039 TC-32 máy thiếu cloudflared: báo một lần, không chạy lại', async () => {
    const {runs, spawnImpl} = fakeCloudflared();
    const warn = captureWarn();
    try {
        startTunnel('t', {spawnImpl, retryMs: 5});
        runs[0].emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), {code: 'ENOENT'}));
        runs[0].emit('close', -4058);
        await wait(40);
    } finally {
        warn.stop();
    }
    assert.equal(runs.length, 1);
    assert.equal(warn.lines.length, 1);
    assert.match(warn.lines[0], /chưa cài cloudflared/);
});

// Chạy đúng đoạn vòng hỏi việc của main.js với đồng hồ giả: timers là các hẹn giờ còn hiệu lực
function pollLoop(run) {
    const main = readSrc('main.js');
    const timers = new Set();
    const code = main.slice(main.indexOf('const AFF_JOB_MS'), main.indexOf('function createWindow()'));
    const poll = new Function('runAffJob', 'loadConfig', 'douyinChrome', 'logWarn', 'setTimeout', 'clearTimeout', `${code}\nreturn pollAffJob;`)(
        run, () => ({}), null, () => {}, fn => { const t = {fn}; timers.add(t); return t; }, t => timers.delete(t));
    return {poll, timers};
}

test('FEAT-039 AC-10, TC-30, TC-31 báo nhiều lần: hỏi việc ngay, không chạy chồng, chỉ còn một vòng hỏi', async () => {
    let calls = 0;
    let finish;
    const {poll, timers} = pollLoop(() => { calls++; return new Promise(r => { finish = r; }); });
    const first = poll();
    await Promise.all([poll(), poll()]); // đang chạy → bỏ qua
    assert.equal(calls, 1);
    assert.equal(timers.size, 0);
    finish();
    await first;
    assert.equal(timers.size, 1);
    const second = poll(); // đang chờ 30 giây → chạy ngay, huỷ hẹn cũ
    assert.equal(calls, 2);
    assert.equal(timers.size, 0);
    finish();
    await second;
    assert.equal(timers.size, 1);
});

// Chạy đúng đoạn khởi động, thoát và handler save-config của main.js; cfg.busy = cổng bị chiếm; over = thay hàm giả.
// save(cfg) lưu như bấm Lưu rồi chờ cổng xử lý xong
async function bootApp(cfg, over = {}) {
    const main = readSrc('main.js');
    const handlers = {}, logs = [], state = {served: 0, tunnels: 0, stopped: 0, polls: 0, open: 0, last: null};
    const app = {isPackaged: false, whenReady: () => Promise.resolve(), on: (name, fn) => { handlers[name] = fn; }, quit: () => handlers['will-quit']()};
    const deps = {app, path, net: {}, affTimer: null, affTunnel: null, upgrade: null, AFF_JOB_MS: 0, pipeline: null, tiktokScheduler: null, testFlow: null, loginCtx: null,
        loadConfig: () => ({dataDir: 'd', ...cfg}), setLogDir() {}, migrate: () => null, setAdminFetch() {}, createWindow() {}, pollAffJob() {},
        setTimeout: () => { state.polls++; }, refreshOnStartup: async () => {},
        startServer: async c => {
            state.served++;
            if (c.busy || state.open) throw new Error('EADDRINUSE');
            state.open++;
            state.last = c;
            return {close: cb => setImmediate(() => { state.open--; cb(); }), closeAllConnections() {}};
        },
        startTunnel: () => { state.tunnels++; return {stop: () => { state.stopped++; }}; },
        log: (_, m) => logs.push(m), logOk() {}, logError: (_, m) => logs.push(m), logWarn: (_, m) => logs.push(m),
        ipcMain: {handle: (name, fn) => { handlers[name] = fn; }}, saveConfig: next => { cfg = next; },
        affApiChanged: () => false, loadLinksInBackground() {}, setDayConfig: () => false, ...over};
    const saveHandler = main.slice(main.indexOf("ipcMain.handle('save-config'"), main.indexOf("ipcMain.handle('pick-dir'"));
    const settled = new Function(...Object.keys(deps), `${saveHandler}\n${main.slice(main.indexOf('app.whenReady()'))}\nreturn () => affQueue;`)(...Object.values(deps));
    await wait(10);
    await settled();
    const save = next => {
        handlers['save-config'](null, next);
        return settled();
    };
    return {state, handlers, logs, app, save};
}
const tunnelCfg = {tunnelToken: 'token-bi-mat', affApiKey: 'k', tunnelPort: 7861};

test('FEAT-039 AC-14, TC-32 mở app: đủ cấu hình thì bật tunnel; thiếu hoặc cổng bận thì log rõ và vẫn hỏi việc', async () => {
    const ok = await bootApp(tunnelCfg);
    assert.deepEqual([ok.state.served, ok.state.tunnels, ok.state.polls], [1, 1, 1]);
    for (const k of Object.keys(tunnelCfg)) {
        const {state, logs} = await bootApp({...tunnelCfg, [k]: ''});
        assert.deepEqual([state.served, state.tunnels, state.polls], [0, 0, 1], k);
        assert.match(logs.join('\n'), /Chưa đủ token tunnel/);
    }
    const busy = await bootApp({...tunnelCfg, busy: true});
    assert.deepEqual([busy.state.tunnels, busy.state.polls], [0, 1]);
    assert.match(busy.logs.join('\n'), /Không mở được cổng 7861.*EADDRINUSE/);
    assert.doesNotMatch([...ok.logs, ...busy.logs].join('\n'), /token-bi-mat/);
    assert.doesNotThrow(() => busy.app.quit());
});

test('FEAT-039 AC-14, TC-34 đóng cửa sổ, khởi động lại, cài bản mới đều tắt tunnel của app', async () => {
    const closed = await bootApp(tunnelCfg);
    await closed.handlers['window-all-closed']();
    assert.equal(closed.state.stopped, 1);
    // Khởi động lại sau cập nhật code dùng app.quit, cài bản mới dùng quitAndInstall: cả hai đều phát will-quit; app.exit thì không
    const updater = readSrc('updater.js');
    assert.match(updater, /app\.relaunch\(\);\s+app\.quit\(\);/);
    assert.match(updater, /autoUpdater\.quitAndInstall\(/);
    assert.doesNotMatch(updater + readSrc('main.js'), /app\.exit\(/);
});

const without = k => ({...tunnelCfg, [k]: ''});
const changed = k => ({...tunnelCfg, [k]: k === 'tunnelPort' ? 7862 : `${tunnelCfg[k]}-moi`});
const running = state => [state.open, state.tunnels - state.stopped];

test('FEAT-049 AC-1 BUG-01: app đang mở, lưu đủ cấu hình thì cổng và tunnel bật ngay, log báo cổng đã mở', async () => {
    const {state, logs, save} = await bootApp({});
    assert.deepEqual(running(state), [0, 0]);
    await save(tunnelCfg);
    assert.deepEqual(running(state), [1, 1]);
    assert.match(logs.at(-1), /Đã mở cổng 7861/);
});

test('FEAT-049 AC-2, AC-3 health trả 200 UP không cần khoá, không gọi app; báo có việc giữ nguyên', async () => {
    let wakes = 0;
    const server = await startServer({...tunnelCfg, tunnelPort: 0}, () => { wakes++; });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/ntt-auto/health`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), '{"status":"UP"}');
        assert.equal(await knock(server, {path: '/ntt-auto/health', key: tunnelCfg.affApiKey}), 404);
        assert.equal(await knock(server), 401);
        assert.equal(await knock(server, {key: tunnelCfg.affApiKey, path: '/khac'}), 404);
        assert.equal(wakes, 0);
        assert.equal(await knock(server, {key: tunnelCfg.affApiKey}), 202);
        assert.equal(wakes, 1);
    } finally {
        server.close();
    }
});

test('FEAT-049 AC-4 đổi token, cổng hoặc API key rồi lưu: tắt cái cũ, chạy theo giá trị mới, chỉ một tunnel', async () => {
    for (const k of Object.keys(tunnelCfg)) {
        const {state, save} = await bootApp(tunnelCfg);
        await save(changed(k));
        assert.deepEqual([state.served, state.stopped, ...running(state)], [2, 1, 1, 1], k);
        assert.equal(state.last[k], changed(k)[k]);
    }
});

test('FEAT-049 AC-4 cổng thật: đổi API key mở lại đúng cổng cũ dù còn kết nối treo, khoá cũ hết tác dụng', async () => {
    const free = await stub(() => {});
    const tunnelPort = Number(new URL(free.url).port);
    await free.close();
    let server;
    const real = async (...args) => { server = await startServer(...args); return server; };
    const {logs, save} = await bootApp({...tunnelCfg, tunnelPort}, {startServer: real});
    const idle = net.connect(tunnelPort, '127.0.0.1');
    idle.on('error', () => {});
    try {
        await new Promise(r => idle.once('connect', r));
        await save({...changed('affApiKey'), tunnelPort});
        assert.doesNotMatch(logs.join('\n'), /Không mở được cổng/);
        assert.equal(server.address().port, tunnelPort);
        assert.equal(await knock(server, {key: tunnelCfg.affApiKey}), 401);
        assert.equal(await knock(server, {key: changed('affApiKey').affApiKey}), 202);
    } finally {
        idle.destroy();
        server.close();
    }
});

test('FEAT-049 AC-5 lưu mục khác thì tunnel đang chạy giữ nguyên', async () => {
    const {state, save} = await bootApp(tunnelCfg);
    await save({...tunnelCfg, caption: 'mới'});
    assert.deepEqual([state.served, state.tunnels, state.stopped], [1, 1, 0]);
});

test('FEAT-049 AC-6 thiếu một mục khi mở app hoặc sau khi lưu: tắt cổng và tunnel, log nêu đúng mục, vẫn hỏi việc', async () => {
    const names = {tunnelToken: 'token tunnel', tunnelPort: 'cổng', affApiKey: 'API key admin'};
    for (const [k, name] of Object.entries(names)) {
        const opened = await bootApp(without(k));
        assert.ok(opened.logs.at(-1).includes(`(thiếu: ${name})`), k);
        const {state, logs, save} = await bootApp(tunnelCfg);
        await save(without(k));
        assert.deepEqual([...running(state), state.polls], [0, 0, 1], k);
        assert.ok(logs.at(-1).includes(`(thiếu: ${name})`), k);
        await save(tunnelCfg); // nhập lại đúng giá trị cũ vẫn phải bật lại
        assert.deepEqual(running(state), [1, 1], k);
    }
});

test('FEAT-049 AC-7 cổng bị chiếm: vẫn lưu, log nêu cổng và lỗi, không chạy tunnel, lần lưu sau thử lại', async () => {
    const {state, logs, save} = await bootApp({});
    await save({...tunnelCfg, busy: true});
    assert.deepEqual(running(state), [0, 0]);
    assert.match(logs.at(-1), /Không mở được cổng 7861.*EADDRINUSE/);
    await save(tunnelCfg);
    assert.deepEqual(running(state), [1, 1]);
});

test('FEAT-049 AC-8 lưu nhiều lần liên tiếp: chạy lần lượt, kết quả theo lần lưu cuối', async () => {
    const {state, logs, save} = await bootApp(tunnelCfg);
    const last = changed('tunnelPort');
    await Promise.all([save(changed('tunnelToken')), save(without('affApiKey')), save(changed('affApiKey')), save(last)]);
    assert.deepEqual(running(state), [1, 1]);
    assert.equal(state.last.tunnelPort, last.tunnelPort);
    assert.doesNotMatch(logs.join('\n'), /Không mở được cổng|-moi/);
});

test('FEAT-049 AC-9 mở app đủ cấu hình thì tự bật, thoát app thì tắt tunnel, kể cả tunnel bật sau khi lưu', async () => {
    const opened = await bootApp(tunnelCfg);
    assert.deepEqual(running(opened.state), [1, 1]);
    opened.app.quit();
    assert.equal(opened.state.stopped, 1);
    const saved = await bootApp({});
    await saved.save(tunnelCfg);
    saved.app.quit();
    assert.equal(saved.state.stopped, 1);
});

test('FEAT-039 TC-35 thông tin chẩn đoán che token tunnel', () => {
    const text = diagnostics({version: '2', system: 'win', error: 'cloudflared token-bi-mat lỗi', cfg: {tunnelToken: 'token-bi-mat'}});
    assert.doesNotMatch(text, /token-bi-mat/);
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
