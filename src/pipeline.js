// Luồng chính B1 → B7, lặp qua danh sách URL nguồn (Pinterest, ... — xem src/crawlers) cho tới khi bấm Dừng
import fs from 'fs';
import path from 'path';
import {spawn} from 'child_process';
import {bus, log, logOk, logWarn, logError, setStep} from './logger.js';
import {openChrome} from './chrome.js';
import {uploadToTiktok} from './tiktok.js';
import {uploadToFacebook} from './facebook.js';
import {crawlerFor} from './crawlers/index.js';
import {humanSession, parseMinutes} from './human.js';
import {sendTelegram} from './telegram.js';
import {transformVideo, tfEnabled, tfTag, randomOpts} from './transform.js';
import {coverSub} from './subswap.js';
import {commentReels} from './fbComment.js';
import {loadLinks} from './affLinks.js';
import {runJob} from './jobQueue.js';
import {noteAuth} from './authAlerts.js';
import {getDayPlan, saveDayPlan, skipPast, dayPlanVersion, onDayPlanChange} from './dayPlan.js';

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

// File id đã crawl (cả video lỗi) — mỗi dòng "category<TAB>id" (category = nguồn: Pinterest / Xiaohongshu), chỉ append.
// Migration: bản cũ chỉ crawl Pinterest, mỗi dòng chỉ có id → ghi lại thành "Pinterest<TAB>id" (1 lần, lúc mở file).
export class IdStore {
    constructor(file) {
        this.file = file;
        fs.mkdirSync(path.dirname(file), {recursive: true});
        let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
        if (lines.some(l => !l.includes('\t'))) {
            lines = lines.map(l => l.includes('\t') ? l : `Pinterest\t${l}`);
            fs.writeFileSync(`${file}.tmp`, lines.map(l => `${l}\n`).join(''));
            fs.renameSync(`${file}.tmp`, file); // ghi file tạm rồi đổi tên → tắt giữa chừng không mất dữ liệu
        }
        this.ids = new Set(lines.map(l => l.split('\t').pop()));
    }
    has(id) { return this.ids.has(id); }
    add(id, category = '') {
        if (this.ids.has(id)) return;
        this.ids.add(id);
        fs.appendFileSync(this.file, `${category}\t${id}\n`);
    }
    get size() { return this.ids.size; }
}

// Lịch đăng: "08:00-09:00, 12:30-13:00, 20:00" → [{start, end}] tính theo phút trong ngày.
// "HH:MM" đơn lẻ = đăng đúng giờ đó. Khung qua nửa đêm (23:00-01:00) được hỗ trợ.
export function parseSchedule(text) {
    const toMin = s => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
        return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
    };
    return String(text ?? '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean).map(part => {
        const [a, b = a] = part.split('-');
        const start = toMin(a), end = toMin(b);
        if (start === null || end === null) throw new Error(`Khung giờ không hợp lệ: "${part}" (đúng dạng 08:00-09:30)`);
        return {start, end: end < start ? end + 1440 : end};
    }).sort((x, y) => x.start - y.start);
}

// 00:00 của ngày chứa ts / 00:00 ngày kế tiếp (giờ máy)
export const dayStart = ts => new Date(ts).setHours(0, 0, 0, 0);
export const nextMidnight = ts => new Date(ts).setHours(24, 0, 0, 0);

// BR-4: khung gần nhất của hôm nay chưa dùng (bắt đầu sau `after`) và chưa kết thúc → giờ đăng random trong khung.
// Hết khung hôm nay → null. Khung qua nửa đêm chỉ lấy phần trước 00:00.
export function pickSlot(slots, now, after = 0, rand = Math.random) {
    const midnight = dayStart(now);
    const dayEnd = nextMidnight(now);
    for (const s of slots) {
        const start = midnight + s.start * 60_000;
        const end = Math.min(midnight + s.end * 60_000, dayEnd);
        if (start <= after || end < now) continue;
        const from = Math.max(start, now);
        return {start, end, at: from + Math.floor(rand() * (end - from))};
    }
    return null;
}

// Lên lịch hết ngày: các khung còn lại của hôm nay, mỗi khung 1 mốc random; hết khung → [] (BR-5: chờ 00:00 rồi gọi lại)
export function planDay(slots, now, after = 0, rand = Math.random) {
    const out = [];
    let dayEnd = Infinity;
    for (let s; (s = pickSlot(slots, now, after, rand)) && s.start < dayEnd; after = s.start) {
        if (!out.length) dayEnd = new Date(s.start).setHours(24, 0, 0, 0);
        out.push(s);
    }
    return out;
}

// Fisher–Yates: mỗi vòng dùng URL theo thứ tự ngẫu nhiên, mỗi URL đúng 1 lần
export function shuffle(arr, rand = Math.random) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

export const fmtTime = ts => new Date(ts).toLocaleString('vi-VN', {hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit'});

// Gọi downloader.py (yt-dlp + ffmpeg) → đường dẫn .mp4 hoặc null nếu lỗi
export function downloadVideo(env, url, dir, filename, {onChild, onProgress, onLog} = {}) {
    return new Promise(resolve => {
        const p = spawn(env.python, [env.script, url, dir, filename], {windowsHide: true, env: {...process.env, PYTHONIOENCODING: 'utf-8'}});
        onChild?.(p);
        const timer = setTimeout(() => p.kill(), DOWNLOAD_TIMEOUT_MS);
        let saved = null, buf = '';
        const onData = d => {
            const lines = (buf + d).split(/\r?\n/);
            buf = lines.pop();
            for (const line of lines.map(l => l.trim()).filter(Boolean)) {
                if (line.startsWith('SAVED:')) saved = line.slice(6);
                else if (line.startsWith('PROGRESS ')) onProgress?.(line.slice(9));
                else onLog?.(line);
            }
        };
        p.stdout.on('data', onData);
        p.stderr.on('data', onData);
        p.on('error', err => onLog?.(err.message));
        p.on('close', code => {
            clearTimeout(timer);
            resolve(code === 0 && saved && fs.existsSync(saved) ? saved : null);
        });
    });
}

const MUSIC_URL = 'https://www.youtube.com/watch?v=NstTz8iyl-c';
const MUSIC_FILE = 'bgm_NstTz8iyl-c.mp4';

// Nhạc nền B4: tải 1 lần vào dir rồi dùng lại; lỗi → null (lần sau thử tải lại)
export async function ensureMusic(env, dir, {download = downloadVideo, onChild, onLog} = {}) {
    const file = path.join(dir, MUSIC_FILE);
    if (fs.existsSync(file)) return file;
    onLog?.(`🎵 Tải nhạc nền: ${MUSIC_URL}`);
    return await download(env, MUSIC_URL, dir, MUSIC_FILE, {onChild, onLog});
}

// Vòng chờ của pipeline: tới mốc / Dừng / đổi lịch thì thôi chờ (lượt chạy do hàng đợi chung xếp — FEAT-029 BR-7)
export const keepWaiting = (p, end, now = Date.now()) => p.running && now < end && !p.replanned;

export class Pipeline {
    // thay được trong test
    io = {openChrome, downloadVideo, transformVideo, ensureMusic, uploadToTiktok, uploadToFacebook, sendTelegram};
    running = false;
    stats = {found: 0, downloaded: 0, uploaded: 0, failed: 0};
    lastPostAt = 0;
    slotOpen = false; // đã tới giờ của khung hiện tại, đang crawl/đăng
    humanSlot = null; // phiên lướt FB/XHS kế tiếp (1 mục của lịch ngày)
    postSlot = null; // lượt đăng đang chờ / đang crawl (1 mục của lịch ngày)
    commentSlot = null; // lượt comment link aff kế tiếp (1 mục của lịch ngày)
    dayEnd = nextMidnight(Date.now()); // 00:00 kế tiếp → #rollDay lên lịch ngày mới
    planVersion = dayPlanVersion(); // khác dayPlanVersion() → bảng tổng vừa đổi, #rollDay lên lại
    plan = []; // mục của luồng này trong lịch ngày: {kind: 'post'|'human-fb'|'comment', start, end, at, site?, status}

    constructor(cfg, env) {
        this.cfg = cfg;
        this.env = env;
        this.delayMs = Math.max(0, Number(cfg.delayMinutes) || 0) * 60_000;
        // Giờ đăng lấy từ "Lịch tổng trong ngày" (FEAT-029 BR-1). Bỏ tích Đăng video → coi như có lịch mà không có giờ nào,
        // nếu không sẽ đăng liên tục (BR-13)
        this.scheduled = !!cfg.scheduleEnabled || cfg.jobPost === false;
        this.humanMinutes = cfg.humanEnabled ? parseMinutes(cfg.humanMinutes) : null;
        this.humanSites = cfg.humanEnabled ? [cfg.humanFacebook && 'facebook', cfg.humanXhs && 'xiaohongshu'].filter(Boolean) : [];
        if (cfg.humanEnabled && !this.humanSites.length) throw new Error('Đã bật Lướt tự nhiên nhưng chưa tích Lướt Facebook / Xiaohongshu');
        this.commentOn = !!cfg.fbCommentEnabled;
        if (!cfg.tiktokEnabled && !cfg.fbEnabled) throw new Error('Chưa tích chọn nền tảng đăng (TikTok / Facebook)');
    }

    #kinds() {
        return [this.scheduled && 'post', this.humanSites.length && 'human-fb', this.commentOn && 'comment'].filter(Boolean);
    }

    async start() {
        this.running = true;
        this.ids = new IdStore(path.join(this.cfg.dataDir, 'crawled_ids.txt'));
        this.videoDir = path.join(this.cfg.dataDir, 'videos');
        this.subDir = path.join(this.cfg.dataDir, 'subswap');
        this.#emitStats();
        log('RUN', `▶️ Bắt đầu | đã có ${this.ids.size} id trong lịch sử`);
        const off = onDayPlanChange(() => { // BUG-007: đổi bảng tổng → hiện lịch mới ngay, kể cả đang crawl/đăng
            this.#next('post');
            this.#savePlan();
        });
        try {
            this.ctx = await this.io.openChrome(this.cfg);
            this.ctx.on('close', () => {
                if (this.running) logWarn('RUN', 'Chrome bị đóng — dừng');
                this.running = false;
            });
            skipPast(this.cfg, this.#kinds());
            await this.loop();
        } catch (err) {
            if (this.running) {
                logError('RUN', err.message);
                await this.#notify(`❌ App dừng do lỗi:\n${err.message}`);
            }
        } finally {
            off();
            this.running = false;
            this.plan = this.plan.filter(e => e.status !== 'pending'); // chỉ bỏ khỏi màn hình, dayplan.json giữ để Bắt đầu lại
            this.#savePlan();
            await this.ctx?.close().catch(() => {});
            setStep(0, 'idle');
            log('RUN', '⏹️ Đã dừng');
        }
    }

    // Đổi cấu hình lịch lúc đang chạy: bỏ các mục chưa chạy rồi lên lịch mới ngay, không ngắt lượt crawl/đăng/lướt đang dở
    replan(cfg) {
        const next = new Pipeline(cfg, this.env); // kiểm tra cấu hình mới như lúc Bắt đầu
        const before = this.#kinds();
        Object.assign(this, {cfg, delayMs: next.delayMs, scheduled: next.scheduled, humanMinutes: next.humanMinutes, humanSites: next.humanSites,
            commentOn: next.commentOn});
        // Loại vừa bật: không chạy bù giờ đã qua (BR-4). Loại đã bật từ trước mà trễ vì việc khác thì giữ (BR-7)
        skipPast(cfg, this.#kinds().filter(k => !before.includes(k)));
        const busy = e => (e === this.humanSlot || e === this.commentSlot) && Date.now() >= e.at;
        this.#next('post');
        this.#savePlan();
        log('RUN', '🔄 Đã cập nhật lịch theo cấu hình mới');
        if (!this.humanSlot || !busy(this.humanSlot)) this.#planHuman();
        if (!this.commentSlot || !busy(this.commentSlot)) this.#planComment();
        this.replanned = true; // #waitSlot / #wait đang chờ thì tính lại mốc
    }

    stop() {
        if (!this.running) return;
        log('RUN', '⏹️ Đang dừng...');
        this.running = false;
        this.child?.kill();
    }

    // Public để test
    async loop() {
        // Nhiều URL: tách theo xuống dòng / dấu cách / , ; — bỏ trùng và dòng không phải URL
        const list = text => (text ?? '').split(/[\s,;]+/).filter(s => /^https?:\/\//.test(s));
        const urls = [...new Set([
            ...(this.cfg.pinterestEnabled ? list(this.cfg.searchUrls) : []),
            ...(this.cfg.xhsEnabled ? list(this.cfg.xhsUrls) : []),
        ])];
        if (!urls.length) throw new Error('Chưa bật nguồn crawl nào (Pinterest / Xiaohongshu) hoặc danh sách URL trống');
        this.#next('post');
        this.#savePlan();
        this.#planHuman();
        this.#planComment();

        while (this.running) {
            // Lượt đang chờ thử lại mà bị bỏ khỏi lịch → đóng lượt, hẹn lại. Đã sang ngày thì để runJob báo "đã qua ngày"
            if (this.slotOpen && Date.now() < nextMidnight(this.postSlot.start) && !this.#planned(this.postSlot)) this.slotOpen = false;
            // Có lịch: tới giờ hẹn mới crawl; chưa đăng được thì vòng sau thử lại trong cùng lượt
            if (this.scheduled && !this.slotOpen) {
                await this.#waitSlot();
                if (!this.running) break;
                this.slotOpen = this.scheduled; // vừa chuyển sang đăng liên tục → không có lượt nào để mở
            }
            const slot = this.slotOpen ? this.postSlot : null;
            // FEAT-029 BR-7: có lịch → giữ lượt hàng đợi chung tới khi đăng được hoặc thử hết URL; không lịch → mỗi video 1 lượt,
            // "Chờ (phút)" nằm ngoài lượt để comment/lướt và việc khác chạy được trong lúc chờ
            const batches = slot ? [shuffle(urls)] : shuffle(urls).map(url => [url]);
            const perBatch = slot ? 1 : Math.max(1, Number(this.cfg.videosPerUrl) || 1);
            const switched = () => !slot && this.scheduled; // đang đăng liên tục mà "Cập nhật lịch" chuyển sang theo lịch → thôi đăng tiếp
            let posted = 0, closed = false; // closed: lượt đã qua ngày hoặc bị bỏ khỏi lịch
            for (const batch of batches) {
                for (let i = 0; i < perBatch && this.running && !switched(); i++) {
                    const res = await runJob('Đăng video', () => this.#crawlBatch(batch), {deadline: slot ? nextMidnight(slot.start) : Infinity,
                        valid: () => (slot ? this.#planned(slot) : !switched())});
                    if (res?.dropped) {
                        closed = true;
                        this.slotOpen = false;
                        break;
                    }
                    if (res?.expired) { // BR-8
                        closed = true;
                        logWarn('RUN', `Bỏ lượt đăng hẹn ${fmtTime(slot.at)}: đã qua ngày`);
                        this.slotOpen = false;
                        this.#mark(slot, 'skip');
                        break;
                    }
                    if (!res) break; // URL này hết video đăng được → URL khác
                    posted += res;
                    if (!slot && this.running) await this.#wait(); // có lịch thì giờ hẹn quyết định
                }
            }
            if (!this.running || closed || switched()) continue;
            if (posted && slot) {
                this.slotOpen = false;
                this.#mark(slot, 'done');
            } else if (!posted) {
                logWarn('RUN', 'Vòng này không đăng được video nào');
                await this.#wait();
            }
        }
    }

    // Một lượt crawl/đăng trong hàng đợi chung: thử lần lượt các URL, dừng ở video đầu tiên đăng được → số video đã đăng (0/1)
    async #crawlBatch(urls) {
        for (const url of urls) {
            if (!this.running) break;
            try {
                if (await this.#crawlUrl(url)) return 1;
            } catch (err) {
                if (!this.running) break;
                setStep(1, 'error', err.message);
                logError('B1', `${url}: ${err.message}`);
                await this.#notify(`❌ B1 lỗi crawl\n${url}\n${err.message}`);
            }
        }
        return 0;
    }

    // B1–B3 do crawler theo nguồn của URL đảm nhận; mỗi video mới → B4 tải/xử lý → B5–B7 đăng. Đăng được 1 video → true
    async #crawlUrl(url) {
        const crawler = crawlerFor(url);
        const videos = crawler.crawl(this.ctx, url, {
            isRunning: () => this.running,
            isKnown: id => this.ids.has(id),
            maxScrolls: Math.max(1, Number(this.cfg.maxScrolls) || 20),
        });
        for await (const v of videos) {
            this.stats.found++;
            this.ids.add(v.id, crawler.name); // lưu ngay, kể cả khi tải/đăng lỗi
            this.#emitStats();
            const file = await this.transform(await this.#download(v), v);
            if (file && await this.#upload(file, v)) return true; // lỗi → lấy video khác
        }
        return false;
    }

    // B4: gọi downloader.py (yt-dlp + ffmpeg)
    async #download(v) {
        setStep(4, 'running', `video ${v.id}`);
        log('B4', `⬇️ Tải ${v.id}: ${v.url}`);
        const file = await this.io.downloadVideo(this.env, v.url, this.videoDir, `${v.id}.mp4`, {
            onChild: p => this.child = p,
            onProgress: pct => setStep(4, 'running', `video ${v.id} — ${pct}`),
            onLog: line => log('B4', line),
        });
        this.child = null;

        if (file) {
            this.stats.downloaded++;
            this.#emitStats();
            setStep(4, 'ok', path.basename(file));
            logOk('B4', `Đã tải ${file}`);
            return file;
        }
        if (!this.running) return null;
        this.stats.failed++;
        this.#emitStats();
        setStep(4, 'error', `video ${v.id} lỗi — tìm video khác`);
        logError('B4', `Tải lỗi video ${v.id} — quay lại B3`);
        await this.#notify(`❌ B4 tải video lỗi\nID: ${v.id}\n${v.url}`);
        return null;
    }

    // B4b: có sub thì che (subswap), rồi ffmpeg biến đổi video (theo các tuỳ chọn tf*) + chèn nhạc nền — lỗi thì bỏ video,
    // không đăng bản gốc. Public để test.
    async transform(file, v) {
        if (!file) return file;
        const temps = [file]; // file trung gian, xoá hết trừ file trả về
        let cur = file;
        try {
            if (this.cfg.subCover) {
                setStep(4, 'running', `video ${v.id} — dò sub`);
                const {output} = await coverSub(this.env.ffmpeg, cur, this.subDir, {
                    onChild: p => this.child = p,
                    onProgress: text => setStep(4, 'running', `video ${v.id} — ${text}`),
                    onLog: msg => log('B4', msg),
                });
                if (output) {
                    cur = path.join(this.videoDir, `${v.id}_nosub.mp4`);
                    fs.renameSync(output, cur);
                    temps.push(cur);
                    logOk('B4', '⬛ Đã che sub');
                } else log('B4', 'Không có sub → bỏ qua che sub');
            }
            setStep(4, 'running', `video ${v.id} — nhạc nền`);
            const musicPath = await this.io.ensureMusic(this.env, path.join(this.cfg.dataDir, 'music'), {
                onChild: p => this.child = p,
                onLog: line => log('B4', line),
            });
            if (!this.running) throw new Error('Đã dừng');
            if (!musicPath) logWarn('B4', '⚠️ Không tải được nhạc nền → video này không chèn nhạc (video sau thử tải lại)');
            const opts = randomOpts(this.cfg);
            // Không hiệu ứng và không có nhạc → giữ nguyên file như trước
            if (tfEnabled(opts) || musicPath) {
                setStep(4, 'running', `video ${v.id} — xử lý ffmpeg (${tfTag(opts)})`);
                if (opts !== this.cfg) log('B4', `🎲 Hiệu ứng random: ${tfTag(opts)}`);
                ({output: cur} = await this.io.transformVideo(this.env.ffmpeg, cur, {...opts, musicPath}, {
                    onChild: p => this.child = p,
                    onProgress: pct => setStep(4, 'running', `video ${v.id} — xử lý ffmpeg ${pct}%`),
                    onLog: msg => log('B4', msg),
                }));
            }
            setStep(4, 'ok', path.basename(cur));
            logOk('B4', `🎬 Đã xử lý ${path.basename(cur)}`);
            return cur;
        } catch (err) {
            cur = null;
            if (!this.running) return null;
            this.stats.failed++;
            this.#emitStats();
            setStep(4, 'error', `video ${v.id} xử lý lỗi — tìm video khác`);
            logError('B4', `Xử lý lỗi ${v.id}: ${err.message}`);
            await this.#notify(`❌ B4 xử lý video lỗi
ID: ${v.id}
${err.message}`);
            return null;
        } finally {
            this.child = null;
            for (const f of temps) if (f !== cur) fs.rmSync(f, {force: true});
            fs.rmSync(path.join(this.subDir, v.id), {recursive: true, force: true}); // frame OCR, segments...
        }
    }

    // B5 TikTok → B6 Facebook (đăng dù TikTok lỗi) → B7 thông báo & xoá file
    async #upload(file, v) {
        const tiktok = this.cfg.tiktokEnabled
            ? await this.#post(5, 'TikTok', v, () => this.io.uploadToTiktok(this.ctx, file, this.cfg.caption ?? ''))
            : (setStep(5, 'ok', 'bỏ qua (đã tắt)'), logWarn('B5', 'Bỏ qua đăng TikTok (đã tắt trong cấu hình)'), false);
        const facebook = this.cfg.fbEnabled && this.running
            && await this.#post(6, 'Facebook', v, () => this.io.uploadToFacebook(this.ctx, file, this.cfg.fbHashtags || this.cfg.caption));
        fs.rmSync(file, {force: true});
        logOk('B7', `🗑️ Đã xóa ${path.basename(file)}`);
        if (!tiktok && !facebook) return false;

        this.stats.uploaded++;
        this.lastPostAt = Date.now();
        this.#emitStats();
        setStep(7, 'ok', `xong video ${v.id}`);
        return true;
    }

    async #post(step, name, v, fn) {
        setStep(step, 'running', `video ${v.id}`);
        try {
            await fn();
            noteAuth(`video:${name}`);
        } catch (err) {
            noteAuth(`video:${name}`, err);
            this.stats.failed++;
            this.#emitStats();
            setStep(step, 'error', err.message);
            logError(`B${step}`, `Đăng ${name} lỗi ${v.id}: ${err.message}`);
            await this.#notify(`❌ B${step} đăng ${name} thất bại
ID: ${v.id}
Lỗi: ${err.message}`);
            return false;
        }
        setStep(step, 'ok', `video ${v.id}`);
        await this.#notify(`✅ Đăng ${name} thành công
ID video: ${v.id}`);
        return true;
    }

    async #notify(text) {
        try {
            if (await this.io.sendTelegram(this.cfg, text)) log('TELEGRAM', '📨 Đã gửi thông báo');
        } catch (err) {
            logWarn('TELEGRAM', err.message);
        }
    }

    // FEAT-029 D-3: lịch ở <dataDir>/dayplan.json dùng chung 3 bộ lịch (src/dayPlan.js); BR-6: chỉ có mục hôm nay
    #savePlan() {
        saveDayPlan();
        const platforms = [this.cfg.tiktokEnabled && 'TikTok', this.cfg.fbEnabled && 'Facebook'].filter(Boolean).join(', ');
        const site = {facebook: 'Facebook', xiaohongshu: 'Xiaohongshu'};
        const text = e => ({post: `Đăng ${platforms}`, comment: 'Gắn link aff'}[e.kind] ?? `Lướt ${site[e.site] ?? 'FB/XHS'}`);
        bus.emit('plan', this.plan.map(e => ({at: e.at, status: e.status, text: text(e)})));
    }

    #mark(e, status) {
        if (!e) return;
        e.status = status;
        this.#savePlan();
    }

    // T-29: mục chưa chạy kế tiếp của loại kind trong lịch ngày chung (null = hôm nay hết giờ)
    #next(kind) {
        const day = getDayPlan(this.cfg, Date.now());
        const kinds = this.#kinds();
        this.plan = day.filter(e => kinds.includes(e.kind));
        return (kinds.includes(kind) && day.find(e => e.kind === kind && e.status === 'pending')) || null;
    }

    // Mục còn trong lịch ngày và chưa chạy (bỏ tích / đổi giờ trên bảng tổng thì không còn)
    #planned(slot) {
        return slot.status === 'pending' && getDayPlan(this.cfg, Date.now()).includes(slot);
    }

    async #waitSlot() {
        do {
            this.replanned = false;
            if (!this.scheduled) return; // vừa tắt lịch đăng → đăng luôn
            // "Chờ (phút)" = khoảng cách tối thiểu với video trước; quá giờ hẹn vẫn đăng (BR-7), qua ngày thì bỏ (BR-8, ở loop)
            const min = Math.max(Date.now(), this.lastPostAt + this.delayMs);
            const slot = this.#next('post');
            if (!slot) { // BR-5: hết giờ hôm nay → chờ 00:00 rồi lên lịch ngày mới
                this.#savePlan();
                log('RUN', '🌙 Hôm nay hết khung giờ đăng — chờ tới 00:00 để lên lịch ngày mới');
                await this.#waitUntil(nextMidnight(Date.now()), 'chờ ngày mới');
                this.replanned = true;
                continue;
            }
            const due = slot.at; // giờ hẹn gốc, để xếp thứ tự với lướt/comment đã trễ
            if (slot.at < min) slot.at = min; // lỡ mốc (app tắt / chờ giãn cách) → chạy ngay khi được
            this.postSlot = slot;
            this.#savePlan();
            log('RUN', `🗓️ Hẹn crawl & đăng lúc ${fmtTime(slot.at)}`);
            await this.#waitUntil(slot.at, `đăng lúc ${fmtTime(slot.at)}`);
            await this.#runDue(due); // lướt/comment hẹn trước lượt đăng này mà chưa chạy → chạy trước (BR-7)
            if (this.running && this.#next('post') !== slot) { // giờ này vừa đổi trên bảng tổng / đã sang ngày → hẹn lại
                if (Date.now() >= nextMidnight(slot.start)) logWarn('RUN', `Bỏ lượt đăng hẹn ${fmtTime(slot.at)}: đã qua ngày`);
                this.replanned = true;
            }
        } while (this.running && this.replanned);
    }

    async #wait() {
        if (!this.delayMs) { // không chờ nhưng lướt/comment tới giờ vẫn phải có lượt
            this.#rollDay();
            return this.#runDue(Date.now());
        }
        log('RUN', `⏳ Chờ ${this.delayMs / 60_000} phút...`);
        const end = Date.now() + this.delayMs;
        do {
            this.replanned = false;
            await this.#waitUntil(end, 'chờ');
        } while (this.running && this.replanned); // cập nhật lịch chỉ cần tính lại phiên lướt, vẫn chờ đủ
    }

    // Chạy lần lượt các phiên lướt / lượt comment đã tới giờ và hẹn không muộn hơn limit, theo giờ hẹn (BR-7)
    async #runDue(limit) {
        while (this.running) {
            const [slot] = [this.humanSlot, this.commentSlot].filter(s => s && s.at <= Math.min(Date.now(), limit)).sort((a, b) => a.at - b.at);
            if (!slot) return;
            await (slot === this.humanSlot ? this.#human() : this.#comment());
        }
    }

    // Lúc chờ: tới giờ lướt / comment thì xin lượt hàng đợi chung (T-33: không còn cờ group riêng).
    // Chỉ gọi khi không giữ lượt nào, nếu không sẽ tự chờ chính mình.
    async #waitUntil(end, label) {
        this.#rollDay();
        while (keepWaiting(this, end)) {
            this.#rollDay();
            await this.#runDue(end);
            if (!keepWaiting(this, end)) break;
            // Chỉ hiện mục sắp tới gần nhất: phiên lướt (nếu tới trước) hoặc lượt chờ hiện tại
            const h = this.humanSlot;
            const [at, text] = h && h.at > Date.now() && h.at < end ? [h.at, `🧍 lướt ${h.site} lúc ${fmtTime(h.at)}`] : [end, label];
            setStep(0, 'wait', `${text} (còn ${Math.ceil((at - Date.now()) / 60_000)} phút)`);
            await new Promise(r => setTimeout(r, 1000));
        }
    }

    // BR-5: qua 00:00 → bỏ mục hôm qua, lên lại lướt/comment đã hết khung hôm qua.
    // AC-2: bảng tổng vừa đổi → thôi chờ lượt cũ (replanned), lấy lại lượt đăng/lướt/comment sớm nhất
    #rollDay() {
        const changed = dayPlanVersion() !== this.planVersion;
        if (!changed && Date.now() < this.dayEnd) return;
        if (changed) {
            this.planVersion = dayPlanVersion();
            this.replanned = true;
        }
        this.dayEnd = nextMidnight(Date.now());
        this.#next('post'); // lịch ngày mới (src/dayPlan.js tự dựng khi sang ngày / đổi bảng tổng)
        this.#savePlan();
        if (changed || !this.humanSlot) this.#planHuman();
        if (changed || !this.commentSlot) this.#planComment();
    }

    #planHuman() {
        this.humanSlot = this.#next('human-fb');
        if (this.humanSlot) {
            const sites = this.humanSites;
            this.humanSlot.site ??= sites[Math.floor(Math.random() * sites.length)]; // Facebook / Xiaohongshu ngẫu nhiên
            this.#savePlan();
            log('HUMAN', `🧍 Hẹn lướt lúc ${fmtTime(this.humanSlot.at)}`);
        } else if (this.humanSites.length) log('HUMAN', '🌙 Hôm nay hết giờ lướt — lên lịch lại sau 00:00');
    }

    // T-31: lướt FB/XHS qua hàng đợi chung; quá giờ hẹn vẫn lướt khi tới lượt (BR-7), qua ngày thì bỏ (BR-8).
    // Dài theo "phút/phiên", không cắt theo giờ việc kế (Q-9)
    async #human() {
        const slot = this.humanSlot;
        if (this.#next('human-fb') !== slot) return this.#planHuman(); // giờ này vừa đổi trên bảng tổng
        const res = await runJob('Lướt FB/XHS', async () => {
            if (!this.running) return;
            const [lo, hi] = this.humanMinutes;
            const until = Date.now() + (lo + Math.random() * (hi - lo)) * 60_000;
            setStep(0, 'wait', `🧍 lướt ${slot.site} tới ${fmtTime(until)}`);
            await humanSession(this.ctx, slot.site, until, () => this.running, Number(this.cfg.humanLikeRate) || 0);
        }, {deadline: nextMidnight(slot.start)});
        if (!this.running) return;
        if (res?.expired) logWarn('HUMAN', `Bỏ phiên lướt hẹn ${fmtTime(slot.at)}: đã qua ngày`);
        this.#mark(slot, res?.expired ? 'skip' : 'done');
        this.#planHuman();
    }

    #planComment() {
        this.commentSlot = this.#next('comment');
        if (this.commentSlot) log('FBCMT', `💬 Hẹn gắn link aff lúc ${fmtTime(this.commentSlot.at)}`);
        else if (this.commentOn) log('FBCMT', '🌙 Hôm nay hết giờ gắn link aff — lên lịch lại sau 00:00');
    }

    // T-32: comment link aff qua hàng đợi chung; quá giờ hẹn vẫn chạy khi tới lượt (BR-7), qua ngày thì bỏ (BR-8)
    async #comment() {
        const slot = this.commentSlot;
        if (this.#next('comment') !== slot) return this.#planComment(); // giờ này vừa đổi trên bảng tổng
        const res = await runJob('Gắn link aff', async () => {
            if (!this.running) return;
            setStep(0, 'wait', '💬 gắn link aff');
            try {
                await commentReels(this.ctx, this.cfg, await loadLinks(this.cfg), {notify: t => this.#notify(t), isRunning: () => this.running});
            } catch (err) {
                if (!this.running) return;
                logError('FBCMT', `Lượt gắn link aff lỗi: ${err.message}`);
                await this.#notify(`❌ Gắn link aff lỗi\n${err.message}`);
            }
        }, {deadline: nextMidnight(slot.start), valid: () => this.#planned(slot)});
        if (!this.running) return;
        if (res?.dropped) return this.#planComment();
        if (res?.expired) logWarn('FBCMT', `Bỏ lượt comment hẹn ${fmtTime(slot.at)}: đã qua ngày`);
        this.#mark(slot, res?.expired ? 'skip' : 'done');
        this.#planComment();
    }

    #emitStats() {
        bus.emit('stats', {...this.stats, total: this.ids.size});
    }
}
