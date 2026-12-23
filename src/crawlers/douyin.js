// Crawler Douyin (FEAT-017 GĐ1): mọi request API do chính trang Douyin gửi, code chỉ bắt phản hồi (không tự ký a_bogus/msToken)
// Không đăng ký vào CRAWLERS (D-5): cần aweme_info + cookie, giao diện khác pinterest/xiaohongshu
import fs from 'fs';
import path from 'path';
import {log, logWarn} from '../logger.js';

export const SEARCH_API = '/aweme/v1/web/general/search/stream';
export const DETAIL_API = '/aweme/v1/web/aweme/detail/';
export const POST_API = '/aweme/v1/web/aweme/post/';
const NO_RESPONSE_MS = 15_000;
const GOTO_MS = 60_000;
const CACHE_MS = 10 * 60_000;

export class DouyinSessionError extends Error {
    constructor(reason) {
        super(`Phiên Douyin hết hạn hoặc bị yêu cầu xác minh (${reason}) — bấm "Mở Chrome Douyin" để đăng nhập lại`);
        this.code = 'SESSION_EXPIRED';
        this.reason = reason;
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fixUrl = u => u.replace(/\\u0026/g, '&');
// "\u0026" → "&" trong mọi chuỗi (URL) của object
const deepFix = v => {
    if (typeof v === 'string') return fixUrl(v);
    if (Array.isArray(v)) return v.map(deepFix);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepFix(x)]));
    return v;
};
const searchUrl = keyword => `https://www.douyin.com/search/${encodeURIComponent(keyword)}`;

export function idFromUrl(url) {
    const u = new URL(url);
    return u.searchParams.get('modal_id') || u.pathname.match(/\/video\/(\d+)/)?.[1] || null;
}

// BR-1, BR-2: chuỗi người dùng nhập → {keyword, url} | {awemeId} | {shortUrl}
export function parseInput(input) {
    const s = String(input ?? '').trim();
    if (!s) throw new Error('Nhập link Douyin hoặc từ khóa');
    if (!/^https?:\/\//i.test(s)) return {keyword: s, url: searchUrl(s)};
    const u = new URL(s);
    if (/(^|\.)v\.douyin\.com$/i.test(u.hostname)) return {shortUrl: s};
    if (!/(^|\.)douyin\.com$/i.test(u.hostname)) throw new Error('Chưa hỗ trợ link này — nhập link search/video Douyin hoặc từ khóa');
    const search = u.pathname.match(/\/search\/([^/]+)/);
    if (search) {
        const keyword = decodeURIComponent(search[1]);
        return {keyword, url: searchUrl(keyword)};
    }
    // FEAT-022 BR-10: link trang kênh /user/<secUid> → {secUid} (bỏ query)
    const user = u.pathname.match(/^\/user(?:\/([^/]*))?\/?$/);
    if (user) {
        if (!user[1]) throw new Error('Link kênh Douyin thiếu mã kênh — dạng https://www.douyin.com/user/<mã kênh>');
        return {secUid: decodeURIComponent(user[1])};
    }
    const awemeId = idFromUrl(s);
    if (awemeId) return {awemeId};
    throw new Error('Chưa hỗ trợ link này — nhập link search/video Douyin hoặc từ khóa');
}

// FEAT-033: ô "Link video Douyin" → {awemeId} | {shortUrl}. Nhận cả đoạn chia sẻ có chữ quanh link và link kênh/tìm kiếm có modal_id
export function parseVideo(input) {
    const url = String(input ?? '').match(/https?:\/\/[\w.~:/?#@!$&*+=%-]+/i)?.[0];
    const {hostname = ''} = url && URL.canParse(url) ? new URL(url) : {};
    if (/(^|\.)v\.douyin\.com$/i.test(hostname)) return {shortUrl: url};
    const awemeId = /(^|\.)douyin\.com$/i.test(hostname) ? idFromUrl(url) : null;
    if (!/^\d+$/.test(awemeId ?? '')) throw new Error('Nhập link video Douyin (https://www.douyin.com/video/<mã video> hoặc https://v.douyin.com/...)');
    return {awemeId};
}

// Vị trí ngay sau "}" đóng khối JSON bắt đầu ở `start`; -1 nếu khối bị cắt dở
function jsonEnd(text, start) {
    let depth = 0, inStr = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (inStr) {
            if (c === '\\') i++;
            else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return i + 1;
    }
    return -1;
}

// Mọi khối JSON trong body (bỏ tiền tố hex "af02", \r\n giữa các khối, khối cắt dở)
export function jsonBlocks(body) {
    const text = String(body ?? '');
    const blocks = [];
    let i = text.indexOf('{');
    while (i !== -1) {
        const end = jsonEnd(text, i);
        if (end === -1) break;
        try {
            blocks.push(JSON.parse(text.slice(i, end)));
            i = text.indexOf('{', end);
        } catch {
            i = text.indexOf('{', i + 1);
        }
    }
    return blocks;
}

const hasVideo = a => a?.aweme_id && (a.video?.bit_rate?.length || a.video?.play_addr?.url_list?.length);
const SKIP_KEYS = new Set(['user_list', 'user_info', 'challenge_list', 'hashtag_info', 'music', 'music_info']);

// Đệ quy card, mix, sub_card_list, aweme_list… lấy mọi aweme_info có video; bỏ live, user, hashtag, music
function collectAwemes(node, out) {
    if (Array.isArray(node)) return node.forEach(v => collectAwemes(v, out));
    if (!node || typeof node !== 'object') return;
    if (node.type === 'live' || node.live_room || node.cell_room) return;
    if (hasVideo(node)) return void out.push(node);
    for (const [k, v] of Object.entries(node)) if (!SKIP_KEYS.has(k) && k !== 'video') collectAwemes(v, out);
}

// BR-5: body search/stream → {videos: aweme_info[] (không trùng, đúng thứ tự), hasMore, blocks}
export function parseSearchStream(body) {
    const blocks = jsonBlocks(body);
    const found = [];
    for (const b of blocks) collectAwemes(b.data ?? b, found);
    const seen = new Set();
    const videos = [];
    for (const a of found) {
        if (seen.has(a.aweme_id)) continue;
        seen.add(a.aweme_id);
        videos.push(deepFix(a));
    }
    const flags = blocks.map(b => b.has_more).filter(v => v !== undefined);
    return {videos, hasMore: flags.length ? Number(flags.at(-1)) === 1 : false, blocks};
}

// BR-4: lý do phiên hỏng, hoặc null khi phản hồi hợp lệ
export function sessionProblem({status, text, headers = {}, json, timeout}) {
    if (timeout) return `${NO_RESPONSE_MS / 1000} giây không có phản hồi`;
    if (status === 403) return 'HTTP 403';
    if (headers['x-vc-bdturing-parameters'] || json?.search_nil_info?.search_nil_type === 'verify_check'
        || (!json && /captcha|verify/i.test(text ?? ''))) return 'captcha/xác minh';
    if (!String(text ?? '').trim()) return 'phản hồi rỗng';
    if (!json) return 'phản hồi không phải JSON';
    if (json.status_code !== undefined && Number(json.status_code) !== 0) return `status_code=${json.status_code}`;
    return null;
}

const sessionFile = dataDir => path.join(dataDir, 'douyin', 'session.json');

export function loadSession(dataDir) {
    try {
        return JSON.parse(fs.readFileSync(sessionFile(dataDir), 'utf8'));
    } catch {
        return {status: 'unknown', last_valid_at: null};
    }
}

function saveSession(dataDir, status, reason = null) {
    if (!dataDir) return;
    const now = new Date().toISOString();
    const prev = loadSession(dataDir);
    const next = {status, last_valid_at: status === 'valid' ? now : prev.last_valid_at ?? null, checked_at: now, reason};
    fs.mkdirSync(path.dirname(sessionFile(dataDir)), {recursive: true});
    fs.writeFileSync(sessionFile(dataDir), JSON.stringify(next, null, 2));
}

// Phản hồi hỏng → ghi session expired + ném DouyinSessionError (không thử lại); hợp lệ → ghi valid
export function checkResponse(res, dataDir) {
    const reason = sessionProblem(res);
    saveSession(dataDir, reason ? 'expired' : 'valid', reason);
    if (reason) throw new DouyinSessionError(reason);
}

const sessionTimeout = dataDir => checkResponse({status: 0, text: '', json: null, timeout: true}, dataDir);

// Che cookie/token trước khi lưu body thô để debug
export const maskSecrets = text => String(text)
    .replace(/((?:msToken|a_bogus|X-Bogus|verifyFp|fp|webid|ttwid|sessionid\w*|sid_tt|sid_guard|uid_tt|odin_tt|passport_csrf_token|s_v_web_id)["']?\s*[=:]\s*["']?)[^&"'\s;,]+/gi, '$1***');

// Đọc body; lỗi/rỗng thì dự phòng CDP Network.getResponseBody theo requestId
async function readBody(r, cdpBody) {
    let text = await r.text().catch(() => '');
    if (!text && cdpBody) text = await cdpBody(r.url()).catch(() => '');
    const json = jsonBlocks(text)[0] ?? null;
    return {status: r.status(), headers: r.headers(), text, json};
}

async function cdpReader(ctx, page, api) {
    try {
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Network.enable');
        const ids = new Map();
        cdp.on('Network.responseReceived', e => { if (e.response.url.includes(api)) ids.set(e.response.url, e.requestId); });
        return async url => {
            const {body, base64Encoded} = await cdp.send('Network.getResponseBody', {requestId: ids.get(url)});
            return base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
        };
    } catch {
        return null;
    }
}

// BR-4, BR-6: mở trang search, bắt search/stream khi cuộn tới khi đủ max, has_more=0 hoặc 2 lần cuộn liền không có video mới
export async function searchVideos(ctx, {keyword, url}, max, {dataDir, isRunning = () => true, waitMs = NO_RESPONSE_MS} = {}) {
    const page = await ctx.newPage();
    const queue = [];
    const cdpBody = await cdpReader(ctx, page, SEARCH_API);
    page.on('response', r => { if (r.url().includes(SEARCH_API)) queue.push(r); }); // đăng ký TRƯỚC khi mở trang
    const take = async () => {
        const t = Date.now();
        while (!queue.length && Date.now() - t < waitMs && isRunning()) await sleep(Math.min(300, waitMs));
        return queue.splice(0);
    };
    const rawDir = dataDir && path.join(dataDir, 'douyin', 'raw');
    const videos = [];
    const seen = new Set();
    let hasMore = true, idle = 0, n = 0;
    try {
        await page.goto(url ?? searchUrl(keyword), {waitUntil: 'domcontentloaded', timeout: GOTO_MS});
        let first = true;
        while (videos.length < max && hasMore && idle < 2 && isRunning()) {
            const responses = await take();
            if (!responses.length && first && isRunning()) sessionTimeout(dataDir);
            first = false;
            let added = 0;
            for (const r of responses) {
                const q = new URL(r.url()).searchParams;
                log('DOUYIN', `search/stream keyword=${q.get('keyword') ?? keyword} offset=${q.get('offset')} count=${q.get('count')}`);
                const res = await readBody(r, cdpBody);
                if (rawDir) {
                    fs.mkdirSync(rawDir, {recursive: true});
                    fs.writeFileSync(path.join(rawDir, `search_${++n}.txt`), maskSecrets(res.text));
                }
                checkResponse(res, dataDir);
                const parsed = parseSearchStream(res.text);
                hasMore = parsed.hasMore;
                for (const a of parsed.videos) {
                    if (seen.has(a.aweme_id)) continue;
                    seen.add(a.aweme_id);
                    videos.push(a);
                    added++;
                }
            }
            idle = added ? 0 : idle + 1;
            if (videos.length < max && hasMore) await page.mouse.wheel(0, 4000);
        }
    } finally {
        await page.close().catch(() => {});
    }
    log('DOUYIN', `Tìm "${keyword}": ${videos.length} video (has_more=${hasMore ? 1 : 0})`);
    return videos.slice(0, max);
}

// BR-6: cùng từ khóa trong 10 phút dùng lại kết quả (<dataDir>/douyin/searches.json), không mở lại trang
export async function cachedSearch(ctx, target, max, {dataDir, now = Date.now, search = searchVideos, ...opts} = {}) {
    const file = path.join(dataDir, 'douyin', 'searches.json');
    let all = [];
    try {
        all = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    all = all.filter(e => now() - Date.parse(e.created_at) < CACHE_MS);
    const hit = all.find(e => e.keyword === target.keyword && (e.results.length >= max || e.max >= max));
    if (hit) {
        log('DOUYIN', `Dùng kết quả tìm "${target.keyword}" đã lưu lúc ${hit.created_at}`);
        return hit.results.slice(0, max);
    }
    const results = await search(ctx, target, max, {dataDir, ...opts});
    all = all.filter(e => e.keyword !== target.keyword);
    all.push({keyword: target.keyword, created_at: new Date(now()).toISOString(), max, results});
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify(all));
    return results;
}

// Mở trang video (link rút gọn thì theo redirect lấy id), bắt API detail → aweme_detail
export async function fetchDetail(ctx, {awemeId, shortUrl}, {dataDir} = {}) {
    const page = await ctx.newPage();
    try {
        if (!awemeId) {
            await page.goto(shortUrl, {waitUntil: 'domcontentloaded', timeout: GOTO_MS});
            awemeId = idFromUrl(page.url()) ?? page.url().match(/\/(\d{15,})/)?.[1];
            if (!awemeId) throw new Error(`Không lấy được id video từ ${shortUrl}`);
        }
        const got = page.waitForResponse(r => r.url().includes(DETAIL_API) && r.url().includes(awemeId), {timeout: 0});
        got.catch(() => {});
        await page.goto(`https://www.douyin.com/video/${awemeId}`, {waitUntil: 'domcontentloaded', timeout: GOTO_MS});
        const r = await Promise.race([got, sleep(NO_RESPONSE_MS).then(() => null)]);
        if (!r) sessionTimeout(dataDir);
        const res = await readBody(r);
        checkResponse(res, dataDir);
        const detail = res.json.aweme_detail;
        if (!detail) throw new Error(`Douyin không trả dữ liệu video ${awemeId} (video đã xoá hoặc riêng tư?)`);
        return deepFix(detail);
    } finally {
        await page.close().catch(() => {});
    }
}

// FEAT-022 T-2: mở trang kênh, bắt API bài đăng. Không có untilId → chỉ trang đầu; có → cuộn tới khi gặp id đó,
// hết video (has_more=0), 2 lần cuộn liền không có video mới hoặc đủ maxScrolls. Trả aweme mới → cũ theo create_time
// (API đưa video ghim lên đầu nên phải sắp lại)
export async function fetchUserPosts(ctx, {secUid}, {dataDir, untilId = null, maxScrolls = 20, isRunning = () => true,
    waitMs = NO_RESPONSE_MS} = {}) {
    const page = await ctx.newPage();
    const queue = [];
    const cdpBody = await cdpReader(ctx, page, POST_API);
    page.on('response', r => { if (r.url().includes(POST_API)) queue.push(r); }); // đăng ký TRƯỚC khi mở trang
    const videos = new Map();
    let hasMore = true, idle = 0, scrolls = 0;
    try {
        await page.goto(`https://www.douyin.com/user/${encodeURIComponent(secUid)}`, {waitUntil: 'domcontentloaded', timeout: GOTO_MS});
        for (let first = true; isRunning(); first = false) {
            const t = Date.now();
            while (!queue.length && Date.now() - t < waitMs && isRunning()) await sleep(Math.min(300, waitMs));
            const responses = queue.splice(0);
            if (!responses.length && first && isRunning()) sessionTimeout(dataDir);
            const before = videos.size;
            for (const r of responses) {
                const res = await readBody(r, cdpBody);
                checkResponse(res, dataDir);
                for (const a of res.json.aweme_list ?? []) if (hasVideo(a) && !videos.has(a.aweme_id)) videos.set(a.aweme_id, deepFix(a));
                hasMore = Number(res.json.has_more) === 1;
            }
            idle = videos.size > before ? 0 : idle + 1;
            if (!untilId || videos.has(untilId) || !hasMore || idle >= 2 || scrolls >= maxScrolls) break;
            scrolls++;
            await page.mouse.wheel(0, 4000);
        }
    } finally {
        await page.close().catch(() => {});
    }
    log('DOUYIN', `Kênh ${secUid}: ${videos.size} video (cuộn ${scrolls} lần)`);
    return [...videos.values()].sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0));
}

const isH265 = b => Number(b?.is_h265) === 1
    || /bytevc1|h265/i.test([b?.gear_name, b?.format, b?.play_addr?.uri, ...(b?.play_addr?.url_list ?? [])].join(' '));
const gearRes = s => Number(s.gear.match(/_(\d{3,4})(?:_|$)/)?.[1]) || s.height;

// BR-7: chọn luồng không watermark theo chất lượng (best|1080|720|540), ưu tiên H.264. Không bao giờ dùng download_addr
export function pickStream(aweme, quality = '720') {
    const video = aweme?.video ?? {};
    const streams = (video.bit_rate ?? []).filter(b => b.play_addr?.url_list?.length).map(b => ({
        gear: b.gear_name ?? '', h265: isH265(b), height: b.play_addr.height ?? 0, bitrate: b.bit_rate ?? 0,
        urls: b.play_addr.url_list.map(fixUrl).slice(0, 3),
    }));
    const report = {quality: String(quality), available: streams.map(({urls, ...s}) => s)};
    if (!streams.length) {
        const urls = (video.play_addr?.url_list ?? []).map(fixUrl).slice(0, 3);
        if (!urls.length) throw new Error('Video không có luồng tải không watermark (thiếu bit_rate và play_addr)');
        const h265 = isH265({...video, play_addr: video.play_addr});
        return {urls, h265, report: {...report, chosen: 'play_addr', h265}};
    }
    let pool = streams;
    if (quality !== 'best') {
        const want = Number(quality);
        const exact = streams.filter(s => gearRes(s) === want);
        const lower = streams.filter(s => gearRes(s) && gearRes(s) <= want);
        pool = exact.length ? exact : lower.length ? lower : streams;
    }
    const chosen = [...pool].sort((a, b) => gearRes(b) - gearRes(a) || a.h265 - b.h265 || b.bitrate - a.bitrate)[0];
    return {urls: chosen.urls, h265: chosen.h265, report: {...report, chosen: chosen.gear, h265: chosen.h265}};
}

// Đệ quy aweme_info tìm khóa chứa "caption"/"subtitle" có url → [{url, lang}], tiếng Trung trước
export function captionSources(aweme) {
    const out = [];
    const walk = (node, inCaption) => {
        if (Array.isArray(node)) return node.forEach(v => walk(v, inCaption));
        if (!node || typeof node !== 'object') return;
        const lang = node.lang ?? node.language ?? '';
        for (const [k, v] of Object.entries(node)) {
            const hit = inCaption || /caption|subtitle/i.test(k);
            if (hit && k === 'url' && typeof v === 'string' && /^https?:/.test(v)) out.push({url: fixUrl(v), lang});
            else if (hit && k === 'url_list' && typeof v?.[0] === 'string') out.push({url: fixUrl(v[0]), lang});
            else walk(v, hit);
        }
    };
    walk(aweme, false);
    const uniq = [...new Map(out.map(s => [s.url, s])).values()];
    const zh = s => /^(zh|cmn)/i.test(s.lang) ? 0 : 1;
    return uniq.sort((a, b) => zh(a) - zh(b));
}

const clock = t => {
    const p = t.replace(',', '.').split(':').map(Number);
    return p.reduce((acc, v) => acc * 60 + v, 0);
};

// WebVTT/SRT hoặc JSON (utterances/[{start_time,end_time,text}] ms, [{start,end,text}] giây) → [{start,end,text}] giây
export function parseCaption(text) {
    const s = String(text ?? '').replace(/^﻿/, '').trim();
    const out = [];
    if (/^[[{]/.test(s)) {
        const walk = node => {
            if (Array.isArray(node)) return node.forEach(walk);
            if (!node || typeof node !== 'object') return;
            const ms = node.start_time ?? node.startTime;
            if (typeof node.text === 'string' && (ms !== undefined || node.start !== undefined)) {
                const start = ms !== undefined ? Number(ms) / 1000 : Number(node.start);
                const end = ms !== undefined ? Number(node.end_time ?? node.endTime) / 1000 : Number(node.end);
                out.push({start, end, text: node.text.trim()});
                return;
            }
            Object.values(node).forEach(walk);
        };
        try {
            walk(JSON.parse(s));
        } catch {
            return [];
        }
    } else {
        for (const block of s.split(/\r?\n\s*\r?\n/)) {
            const lines = block.split(/\r?\n/);
            const i = lines.findIndex(l => l.includes('-->'));
            if (i === -1) continue;
            const [a, b] = lines[i].split('-->').map(x => x.trim().split(/\s+/)[0]);
            const body = lines.slice(i + 1).map(l => l.replace(/<[^>]+>/g, '').trim()).filter(Boolean).join(' ');
            out.push({start: clock(a), end: clock(b), text: body});
        }
    }
    return out.filter(c => c.text && Number.isFinite(c.start) && c.end > c.start).sort((a, b) => a.start - b.start);
}

// BR-11: tải caption Douyin (Referer/Cookie) → <video>.captions.json; không có / lỗi tải → null
export async function findCaptions(aweme, videoFile, {headers = {}, fetchImpl = fetch} = {}) {
    for (const src of captionSources(aweme)) {
        try {
            const res = await fetchImpl(src.url, {headers, signal: AbortSignal.timeout(NO_RESPONSE_MS)});
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const caps = parseCaption(await res.text());
            if (!caps.length) continue;
            const file = videoFile.replace(/\.[^.\\/]+$/, '') + '.captions.json';
            fs.writeFileSync(file, JSON.stringify(caps, null, 1));
            log('DOUYIN', `Caption Douyin (${src.lang || '?'}): ${caps.length} dòng → ${path.basename(file)}`);
            return file;
        } catch (e) {
            logWarn('DOUYIN', `Bỏ qua caption Douyin: ${e.message}`);
        }
    }
    return null;
}
