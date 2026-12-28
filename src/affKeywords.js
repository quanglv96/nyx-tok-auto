// FEAT-039: từ khoá Douyin admin đã xác nhận, kèm sản phẩm; chọn sản phẩm cho video và báo lại sau khi đăng.
import fs from 'fs';
import path from 'path';
import {adminRequest} from './affLinks.js';
import {logWarn} from './logger.js';

const TAG = 'AFF';
const EMPTY = {keywords: [], recentProductIds: []};

// Chưa cấu hình API admin → rỗng; 304 hoặc lỗi → bản đã lưu gần nhất, chưa có thì rỗng (chỉ còn từ khoá mặc định)
export async function loadKeywords(cfg) {
    if (!cfg.affApiUrl) return EMPTY;
    const file = path.join(cfg.dataDir, 'douyin', 'aff-keywords.json');
    let saved = null;
    try {
        saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* chưa có hoặc hỏng → tải lại từ đầu */ }
    const old = Array.isArray(saved?.data?.keywords) ? saved : {etag: null, data: EMPTY};
    try {
        const {data, etag} = await adminRequest(cfg, '/tunnel/aff-keywords', {headers: old.etag ? {'If-None-Match': old.etag} : {}});
        if (!data) return old.data;
        if (!Array.isArray(data.keywords)) throw new Error('body không có danh sách từ khoá');
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(`${file}.tmp`, JSON.stringify({etag, data}));
        fs.renameSync(`${file}.tmp`, file);
        return data;
    } catch (err) {
        logWarn(TAG, `Không tải được từ khoá mới, dùng bản đã lưu (${old.data.keywords.length} từ khoá): ${err.message}`);
        return old.data;
    }
}

// BR-8, BR-13: sản phẩm điểm cao nhất, bằng điểm thì lâu chưa dùng nhất; không có sản phẩm → null
export function pickProduct({productType, products}, recentProductIds) {
    const score = p => (p.pinned ? 1000 : 0) + p.weight + (p.productType === productType ? 200 : 0)
        - (recentProductIds.includes(p.id) ? 500 : 0);
    return [...products].sort((a, b) => score(b) - score(a) || (a.lastUsedAt ?? '').localeCompare(b.lastUsedAt ?? ''))[0] ?? null;
}

// Lỗi chỉ ghi log: video đã đăng xong
export async function reportUsage(cfg, {keyword, videoId, productId, result}) {
    try {
        await adminRequest(cfg, '/tunnel/aff-usage', {method: 'POST', body: {keyword, videoId, productId, result}});
    } catch (err) {
        logWarn(TAG, `Không báo được sản phẩm đã dùng cho video ${videoId}: ${err.message}`);
    }
}
