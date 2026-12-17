// FEAT-003: danh sách link affiliate (tên SP + link Shopee) crawl từ Beacons → <dataDir>/link.update
// Khởi động app: chưa có file / file hỏng / cũ hơn 24h thì crawl lại; lỗi hoặc 0 link thì giữ file cũ.
import fs from 'fs';
import path from 'path';
import {chromium} from 'playwright';
import {findChrome} from './chrome.js';
import {log, logOk, logWarn, logError} from './logger.js';

const TAG = 'AFF';
const BEACONS_URL = 'https://beacons.ai/pinmeow';
const FILE = 'link.update';
const DAY_MS = 86_400_000;

const ENT = {amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' '};
const decode = s => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ENT[e]).trim();

export const linksFile = dataDir => path.join(dataDir, FILE);

// Mỗi nút link (thẻ <a> MUI Button) → {link: href, name: text .text-sm-normal}; thiếu href/name thì bỏ, trùng link thì bỏ
export function parseBeacons(html) {
    const out = [];
    const seen = new Set();
    for (const [a] of String(html ?? '').matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) {
        if (!/^<a\b[^>]*class="[^"]*\bMuiButton-root\b/i.test(a)) continue;
        const link = decode(/^<a\b[^>]*\bhref="([^"]*)"/i.exec(a)?.[1] ?? '');
        const name = decode(/class="[^"]*\btext-sm-normal\b[^"]*"[^>]*>([^<]*)</i.exec(a)?.[1] ?? '');
        if (!/^https?:\/\//i.test(link) || !name || seen.has(link)) continue;
        seen.add(link);
        out.push({link, name});
    }
    return out;
}

const readFile = file => {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(data?.items) ? data : null;
    } catch {
        return null;
    }
};

// Chưa có / hỏng / rỗng / cũ hơn 24h → cần crawl lại
export function needRefresh(file, now = Date.now()) {
    const data = readFile(file);
    return !data?.items.length || !(now - Date.parse(data.updatedAt) < DAY_MS);
}

const readItems = dataDir => readFile(linksFile(dataDir))?.items ?? [];

// Ghi file tạm rồi đổi tên → tắt giữa chừng không hỏng file cũ
function writeLinks(dataDir, items) {
    fs.mkdirSync(dataDir, {recursive: true});
    const file = linksFile(dataDir);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({updatedAt: new Date().toISOString(), items}, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    return file;
}

// affApiUrl là gốc API admin-service gồm tiền tố /api (qua Kong: .../api/admin) → GET /api/tunnel/aff-products
const ADMIN_PATH = '/tunnel/aff-products';
const ADMIN_TIMEOUT_MS = 15_000;

// FEAT-023 #29: trong app main.js đặt net.fetch của Electron (proxy/VPN hệ thống như Chrome, BR-11); test Node dùng fetch mặc định
let adminFetch = globalThis.fetch;
export const setAdminFetch = f => { adminFetch = f; };

// FEAT-019: GET danh sách SP từ admin-service theo loại nội dung + sàn → [{link, name}].
// Lỗi ném kèm err.code: HTTP_<status>, mã mạng (ECONNREFUSED…), TimeoutError, BAD_BODY.
export async function fetchAdminLinks(cfg, {timeoutMs = ADMIN_TIMEOUT_MS} = {}) {
    const params = new URLSearchParams({category: cfg.affCategory || 'meo'});
    if (cfg.affMarketplace) params.set('marketplace', cfg.affMarketplace);
    const url = `${String(cfg.affApiUrl).replace(/\/+$/, '')}${ADMIN_PATH}?${params}`;
    // FEAT-023: key chỉ nằm ở header nên log được URL (BR-1, BR-6); mọi lỗi kèm thời gian gọi err.ms (BR-3)
    const started = Date.now();
    const fail = (message, code) => Object.assign(new Error(message), {code, ms: Date.now() - started});
    log(TAG, `🔗 Bắt đầu lấy danh sách SP từ admin: GET ${url}`);
    let res;
    try {
        res = await adminFetch(url, {
            headers: {'X-API-Key': cfg.affApiKey ?? '', Accept: 'application/json'},
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        // net.fetch báo lỗi mạng dạng "net::ERR_…" trong message, không có cause
        throw fail(err.message, err.cause?.code ?? /net::(ERR_\w+)/.exec(err.message)?.[1] ?? err.name);
    }
    if (!res.ok) {
        const body = await res.text().then(t => t.slice(0, 200), () => '');
        throw fail(`admin trả HTTP ${res.status}${body ? `: ${body}` : ''}`, `HTTP_${res.status}`);
    }
    let data;
    try {
        data = await res.json();
    } catch (err) {
        throw fail(`body không đọc được: ${err.message}`, err.name === 'TimeoutError' ? err.name : 'BAD_BODY');
    }
    if (!Array.isArray(data)) throw fail('body không phải danh sách', 'BAD_BODY');
    const items = data.filter(p => p?.link && p?.name).map(p => ({link: String(p.link), name: String(p.name)}));
    logOk(TAG, `Admin trả ${items.length} SP, bỏ ${data.length - items.length} mục thiếu link/tên, ${Date.now() - started} ms`);
    return items;
}

// Link cho lượt comment (BR-9). Chưa cấu hình admin → đọc link.update như cũ.
// Admin trả danh sách (kể cả rỗng, D-4) → ghi đè link.update và dùng luôn; admin lỗi → log lỗi kèm mã + dùng file cũ.
export async function loadLinks(cfg, opts) {
    if (!cfg.affApiUrl) {
        const local = readItems(cfg.dataDir);
        logWarn(TAG, `Chưa cấu hình API admin, dùng link.update (${local.length} link)`);
        return local;
    }
    let items;
    try {
        items = await fetchAdminLinks(cfg, opts);
    } catch (err) {
        logError(TAG, `Lấy danh sách SP từ admin lỗi [${err.code ?? 'UNKNOWN'}] sau ${err.ms ?? '?'} ms: ${err.message}`);
        const old = readItems(cfg.dataDir);
        logWarn(TAG, old.length ? `Dùng link.update cũ (${old.length} link)` : 'link.update rỗng (0 link)');
        return old;
    }
    try {
        logOk(TAG, `🔗 Lấy ${items.length} link affiliate từ admin → ${writeLinks(cfg.dataDir, items)}`);
    } catch (err) {
        logWarn(TAG, `Không ghi được link.update (vẫn dùng link từ admin): ${err.message}`);
    }
    return items;
}

// FEAT-023 BR-7, BR-8: gọi nền (mở app / sau lưu cấu hình), lỗi chỉ log, không bao giờ reject
export const loadLinksInBackground = (cfg, load = loadLinks) =>
    Promise.resolve().then(() => load(cfg)).catch(err => logError(TAG, `Lấy danh sách SP nền lỗi: ${err.message}`));

// FEAT-023 BR-8: đổi URL / category / marketplace và URL không trống → cần lấy lại danh sách
const AFF_API_KEYS = ['affApiUrl', 'affCategory', 'affMarketplace'];
export const affApiChanged = (prev, next) =>
    !!next?.affApiUrl && AFF_API_KEYS.some(k => (prev?.[k] ?? '') !== (next[k] ?? ''));

// FEAT-023 LOGIC-01 (BR-9, BR-10): gọi thử admin bằng cfg form, không ghi link.update; lỗi ném "[mã] thông báo"
export async function testAdminApi(cfg, opts) {
    if (!cfg?.affApiUrl) throw new Error('Chưa nhập URL API admin');
    let items;
    try {
        items = await fetchAdminLinks(cfg, opts);
    } catch (err) {
        const code = err.code ?? 'UNKNOWN';
        logError(TAG, `Test API admin lỗi [${code}] sau ${err.ms ?? '?'} ms: ${err.message}`);
        throw new Error(`[${code}] ${err.message}`);
    }
    return {count: items.length, names: items.slice(0, 3).map(p => p.name)};
}

// Crawl Beacons bằng ctx (Playwright BrowserContext) → ghi link.update. Lỗi / 0 link: giữ file cũ, trả null.
export async function refreshLinks(ctx, dataDir, url = BEACONS_URL) {
    let page;
    try {
        page = await ctx.newPage();
        log(TAG, `🌐 Mở ${url}`);
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 60_000});
        await page.waitForSelector('a .text-sm-normal', {timeout: 30_000}).catch(() => {});
        const items = parseBeacons(await page.content());
        if (!items.length) throw new Error('không tìm thấy link sản phẩm nào');
        const file = writeLinks(dataDir, items);
        logOk(TAG, `🔗 Đã cập nhật ${items.length} link affiliate → ${file}`);
        return items;
    } catch (err) {
        logError(TAG, `Crawl link affiliate lỗi (giữ file cũ): ${err.message}`);
        return null;
    } finally {
        await page?.close().catch(() => {});
    }
}

// Gọi lúc khởi động (chạy nền): Chrome headless riêng, không đụng Chrome profile của pipeline
export async function refreshOnStartup(cfg) {
    if (cfg.affApiUrl) return log(TAG, '🔗 Đã cấu hình lấy link từ admin — không crawl Beacons');
    if (!needRefresh(linksFile(cfg.dataDir))) return log(TAG, '🔗 link.update còn mới (<24h) — không crawl lại');
    const executablePath = findChrome(cfg);
    if (!executablePath) return logWarn(TAG, 'Không tìm thấy Chrome — bỏ qua cập nhật link affiliate');
    let browser;
    try {
        browser = await chromium.launch({executablePath, headless: true});
        await refreshLinks(await browser.newContext({locale: 'vi-VN'}), cfg.dataDir);
    } catch (err) {
        logError(TAG, `Không mở được Chrome để crawl link affiliate: ${err.message}`);
    } finally {
        await browser?.close().catch(() => {});
    }
}
