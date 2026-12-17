// Tải video Douyin (FEAT-017 GĐ1): đổi link khi lỗi/chậm, tải tiếp bằng Range, lấy link mới khi cả 3 link hết hạn
import fs from 'fs';
import path from 'path';
import {spawn} from 'child_process';
import {pickStream, fetchDetail} from './crawlers/douyin.js';

const MAX_REFRESH = 2; // BR-9: số vòng lấy link mới
const LIMITS = {timeoutMs: 15_000, slowMs: 10_000, minBps: 50 * 1024};

export class LinksExpired extends Error {
    constructor(reasons) {
        super(`Tải video lỗi ở mọi link: ${reasons.join('; ')}`);
        this.reasons = reasons;
    }
}

// Header tải: Referer, User-Agent của Chrome đang dùng, Cookie của phiên Douyin
export async function douyinHeaders(ctx) {
    const page = ctx.pages()[0] ?? await ctx.newPage();
    const ua = await page.evaluate(() => navigator.userAgent);
    const cookies = await ctx.cookies('https://www.douyin.com');
    return {Referer: 'https://www.douyin.com/', 'User-Agent': ua, Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ')};
}

// Tải 1 link vào file .part (tiếp từ byte đã có). Lỗi → ném kèm lý do; chậm/đứt → giữ .part cho link sau
async function downloadOne(url, part, headers, {fetchImpl, timeoutMs, slowMs, minBps, onProgress}) {
    const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    const ctrl = new AbortController();
    let why = null;
    const abort = reason => { why = reason; ctrl.abort(); };
    let timer = setTimeout(() => abort(`${timeoutMs / 1000}s không phản hồi`), timeoutMs);
    let fh = null;
    try {
        const res = await fetchImpl(url, {headers: {...headers, ...(have ? {Range: `bytes=${have}-`} : {})}, signal: ctrl.signal, redirect: 'follow'});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const resume = have && res.status === 206;
        const total = Number(res.headers.get('content-range')?.split('/')[1]) || (Number(res.headers.get('content-length')) || 0) + (resume ? have : 0);
        fh = await fs.promises.open(part, resume ? 'a' : 'w');
        let size = resume ? have : 0;
        let windowStart = Date.now(), windowBytes = 0;
        clearTimeout(timer);
        timer = setInterval(() => {
            const sec = (Date.now() - windowStart) / 1000;
            if (sec * 1000 >= slowMs) {
                if (windowBytes / sec < minBps) abort(`chậm < ${minBps / 1024} KB/s trong ${slowMs / 1000}s`);
                windowStart = Date.now();
                windowBytes = 0;
            }
        }, Math.min(1000, slowMs));
        for await (const chunk of res.body) {
            await fh.write(chunk);
            size += chunk.length;
            windowBytes += chunk.length;
            if (total) onProgress?.(`Đang tải ${Math.floor(size * 100 / total)}%`);
        }
        if (total && size < total) throw new Error(`đứt kết nối ở ${size}/${total} byte`);
    } catch (e) {
        throw new Error(why ?? e.message);
    } finally {
        clearTimeout(timer);
        clearInterval(timer);
        await fh?.close();
    }
}

// BR-8: thử lần lượt tối đa 3 link; cả 3 lỗi → LinksExpired (bên gọi lấy link mới)
export async function downloadStream(urls, file, {headers = {}, fetchImpl = fetch, onProgress, onLog, ...limits} = {}) {
    const opts = {fetchImpl, onProgress, ...LIMITS, ...limits};
    const part = `${file}.part`;
    const reasons = [];
    for (const [i, url] of urls.slice(0, 3).entries()) {
        try {
            await downloadOne(url, part, headers, opts);
            fs.renameSync(part, file);
            return file;
        } catch (e) {
            reasons.push(`link[${i}] ${e.message}`);
            onLog?.(`Link tải [${i}] lỗi: ${e.message} → thử link sau`);
        }
    }
    throw new LinksExpired(reasons);
}

// BR-9: chọn luồng → tải; cả 3 link lỗi thì lấy chi tiết video mới (tối đa 2 vòng). Ghi <video>.stream_report.json
export async function fetchVideo(ctx, aweme, dir, {quality = '720', headers, dataDir, onProgress, onLog,
    refresh = id => fetchDetail(ctx, {awemeId: id}, {dataDir}), download = downloadStream} = {}) {
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, `douyin_${aweme.aweme_id}.mp4`);
    if (fs.existsSync(file)) return {file, aweme, reused: true}; // LOGIC-01: báo nơi gọi là dùng lại, không tải mới
    const rounds = [];
    let info = aweme;
    for (let round = 0; ; round++) {
        const {urls, h265, report} = pickStream(info, quality);
        rounds.push(report);
        try {
            await download(urls, file, {headers, onProgress, onLog});
            fs.writeFileSync(file.replace(/\.mp4$/, '.stream_report.json'), JSON.stringify({aweme_id: aweme.aweme_id, h265, rounds}, null, 1));
            return {file, aweme: info, h265, reused: false};
        } catch (e) {
            if (!(e instanceof LinksExpired)) throw e;
            if (round >= MAX_REFRESH) throw new Error(`Tải video ${aweme.aweme_id} lỗi sau ${MAX_REFRESH} lần lấy link mới — ${e.message}`);
            onLog?.(`Cả ${urls.length} link tải lỗi → lấy link mới (vòng ${round + 1}/${MAX_REFRESH})`);
            info = await refresh(aweme.aweme_id);
        }
    }
}

// Thông tin video từ log `ffmpeg -i` (ffmpeg của app là imageio-ffmpeg, không kèm ffprobe)
export function parseProbe(out) {
    const v = /Stream #\S+.*?: Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(out);
    const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(out);
    const fps = /Stream #\S+.*?: Video: [^\n]*?, ([\d.]+) (?:fps|tbr)/.exec(out);
    return {
        codec: v?.[1] ?? null, width: v ? Number(v[2]) : 0, height: v ? Number(v[3]) : 0,
        fps: fps ? Number(fps[1]) : 0,
        duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
        streams: [...out.matchAll(/Stream #\S+.*?: (Video|Audio|Subtitle): (\w+)/g)].map(m => `${m[1]}:${m[2]}`),
    };
}

// BR-10: có stream video, codec đọc được, thời lượng lệch thời lượng Douyin (ms) ≤ 1 giây
export function checkProbe(meta, expectedMs) {
    if (!meta.codec || meta.codec === 'none') throw new Error('File video tải về không có hình (thiếu stream video) — không xử lý sub');
    if (expectedMs && Math.abs(meta.duration - expectedMs / 1000) > 1)
        throw new Error(`File video tải về dài ${meta.duration.toFixed(1)}s, Douyin báo ${(expectedMs / 1000).toFixed(1)}s (tải thiếu?) — không xử lý sub`);
    return meta;
}

const ffmpegInfo = (ffmpeg, file) => new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-i', file], {windowsHide: true});
    let err = '';
    p.stderr.on('data', d => err += d);
    p.on('error', reject);
    p.on('close', () => resolve(err));
});

export async function verifyDownload(ffmpeg, file, expectedMs, {probe = ffmpegInfo} = {}) {
    const meta = checkProbe(parseProbe(await probe(ffmpeg, file)), expectedMs);
    fs.writeFileSync(file.replace(/\.mp4$/, '.meta.json'), JSON.stringify(meta, null, 1));
    return meta;
}
