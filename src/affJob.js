// FEAT-039: đọc sản phẩm TikTok Shop theo việc admin-service giao (admin gửi link cho bot Telegram).
import fs from 'fs';
import path from 'path';
import {adminRequest} from './affLinks.js';
import {jobState, runJob} from './jobQueue.js';
import {log, logOk, logWarn} from './logger.js';

const TAG = 'AFF';
const GOTO_MS = 60_000;
const TITLE_MS = 20_000;
const AI_MS = 60_000;
const MODAL_TRIES = 3;
// BR-3: class nút đóng là động nên có cách dự phòng theo hình dấu X rồi theo aria-label
const CLOSE_BUTTONS = [
    'button:has(svg.closeIcon-d8KdpY):visible',
    ':is(button, [role="button"]):has(svg path[d*="38.7 12.12"]):visible',
    ':is(button, [role="button"]):is([aria-label*="close" i], [aria-label*="đóng" i]):visible',
];
const TITLES = ['h1 [data-fmp="true"]', 'h1'];
const BLOCKED = /captcha|verify|xác minh|log in|đăng nhập/i;
const DETAIL_CHARS = 3000; // chỉ đọc phần chữ ngay sau tên, tránh giá của sản phẩm gợi ý

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Không có modal → true ngay; bấm đủ MODAL_TRIES lượt mà vẫn còn → false, nơi gọi vẫn đi tiếp
export async function closeModal(page, {stepMs = 1000} = {}) {
    for (let i = 0; i <= MODAL_TRIES; i++) {
        let open = false;
        for (const selector of CLOSE_BUTTONS) {
            const button = page.locator(selector).first();
            if (!await button.isVisible()) continue;
            open = true;
            if (i === MODAL_TRIES) break;
            await button.click({timeout: 3000}).catch(() => {});
            await sleep(stepMs);
        }
        if (!open) return true;
    }
    logWarn(TAG, 'Không đóng được cửa sổ gợi ý, vẫn đọc trang');
    return false;
}

// Thiếu tên → ném lỗi; trường khác thiếu → null (BR-4). Giá đọc theo chữ trên trang vì chưa có DOM ổn định (R-2)
export async function parseProduct(page) {
    let title = '';
    for (const selector of TITLES) {
        title ||= (await page.locator(selector).first().textContent({timeout: 2000}).catch(() => '') ?? '').replace(/\s+/g, ' ').trim();
    }
    const url = new URL(page.url());
    const productKey = /\/(?:product|pdp)\/(?:.*\/)?(\d{8,})\/?$/.exec(url.pathname)?.[1] ?? null;
    if (!title || (!productKey && BLOCKED.test(title))) throw new Error('Không đọc được tên sản phẩm (captcha, chưa đăng nhập hoặc trang lỗi)');

    const body = (await page.locator('body').innerText()).replace(/[^\S\n]+/g, ' ');
    const at = body.indexOf(title);
    const text = body.slice(at < 0 ? 0 : at + title.length).slice(0, DETAIL_CHARS);
    const prices = [...text.matchAll(/₫ ?(\d[\d.,]*)|(\d{1,3}(?:[.,]\d{3})+) ?(?:₫|đ(?!\p{L})|VND)/gu)].map(m => Number((m[1] ?? m[2]).replace(/[.,]/g, '')));
    const price = prices[0] ?? null;
    const discount = /- ?(\d{1,2}) ?%/.exec(text)?.[1];
    const rating = /(?<![\d.,])([0-4][.,]\d|5[.,]0)\s*(?:\/ ?5\s*)?\(?\s*(\d[\d.,]*\s?[KM]?)\s*(?:\)|đánh giá|reviews|ratings)/i.exec(text);
    return {
        finalUrl: `${url.origin}${url.pathname}`.slice(0, 1000),
        productKey,
        title: title.slice(0, 300),
        price,
        priceOriginal: discount ? prices.slice(1).find(p => p > price) ?? null : null,
        discountPct: discount ? -Number(discount) : null,
        shopName: /(?:Được bán bởi|Bán bởi|Sold by)\s*:?\s*([^\n]{1,200})/i.exec(text)?.[1].trim() || null,
        rating: rating ? Number(rating[1].replace(',', '.')) : null,
        ratingCountText: rating?.[2].trim().slice(0, 50) ?? null,
        soldText: /\d[\d.,]*\s?[KM]? (?:đã (?:được )?bán|sold)|đã bán \d[\d.,]*\s?[KM]?/i.exec(text)?.[0].slice(0, 50) ?? null,
        freeship: /miễn phí vận chuyển|freeship|free shipping/i.test(text) || null,
    };
}

// AI lỗi hoặc chưa cấu hình → vẫn lưu sản phẩm, admin tự nhập từ khoá (R-7). Dùng lại adminRequest vì cùng cách gọi HTTP
export async function suggestKeywords(cfg, title, knownTypes) {
    const failed = suggestError => ({productType: '', keywords: [], suggestError});
    if (!cfg.translateUrl || !cfg.translateKey) return failed('chưa cấu hình server dịch trong app');
    try {
        const {data} = await adminRequest({affApiUrl: cfg.translateUrl}, '/internal/ai/product-keywords',
            {method: 'POST', body: {title, knownTypes}, headers: {'X-Internal-Key': cfg.translateKey}, timeoutMs: AI_MS});
        return {productType: data.productType ?? '', keywords: data.keywords.map(k => k.slice(0, 100)).slice(0, 5)};
    } catch (err) {
        logWarn(TAG, `AI đề xuất từ khoá lỗi [${err.code ?? 'UNKNOWN'}]: ${err.message}`);
        return failed(`server AI lỗi ${err.code ?? 'dữ liệu trả về sai'}`);
    }
}

async function readProduct(link, id, {openCtx, dataDir, stepMs}) {
    let page = null;
    try {
        page = await (await openCtx()).newPage();
        await page.goto(link, {waitUntil: 'domcontentloaded', timeout: GOTO_MS});
        await page.locator('h1').first().waitFor({timeout: TITLE_MS}).catch(() => {});
        await closeModal(page, {stepMs});
        return await parseProduct(page);
    } catch (err) {
        const reason = err.message.split('\n')[0].slice(0, 500);
        const shot = path.join(dataDir, 'aff-errors', `viec-${id}.png`);
        const saved = await page?.screenshot({path: shot}).then(() => true, () => false);
        return {error: saved ? `${reason} — ảnh trên máy chạy app: ${shot}` : reason};
    } finally {
        await page?.close().catch(() => {});
    }
}

// Nhận tối đa một việc. Trả true khi đã gửi kết quả; hàng đợi bận, chưa cấu hình hoặc không có việc → false
export async function runAffJob(cfg, {openCtx, stepMs} = {}) {
    if (!cfg.affApiUrl || jobState.busy) return false;
    const {data: job} = await adminRequest(cfg, '/tunnel/aff-jobs/next', {method: 'POST'});
    if (!job) return false;
    log(TAG, `🛍️ Đọc sản phẩm việc ${job.id}: ${job.link}`);
    fs.mkdirSync(path.join(cfg.dataDir, 'aff-errors'), {recursive: true});
    const product = await runJob(`Đọc sản phẩm việc ${job.id}`, () => readProduct(job.link, job.id, {openCtx, dataDir: cfg.dataDir, stepMs}));
    const result = product.error ? product : {...product, ...await suggestKeywords(cfg, product.title, job.knownTypes)};
    const send = body => adminRequest(cfg, `/tunnel/aff-jobs/${job.id}/result`, {method: 'POST', body});
    try {
        await send(result);
    } catch (err) {
        if (err.code !== 'HTTP_400') throw err;
        // Dữ liệu đọc được bị từ chối: báo lỗi, nếu không việc sẽ được giao lại mãi
        await send({error: 'admin-service từ chối dữ liệu đọc được từ trang'});
    }
    if (product.error) logWarn(TAG, `Việc ${job.id} lỗi: ${product.error}`);
    else logOk(TAG, `Đã gửi sản phẩm việc ${job.id}: ${product.title}`);
    return true;
}
