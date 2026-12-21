// Luồng chính B1 → B7, lặp qua danh sách URL nguồn (Pinterest, ... — xem src/crawlers) cho tới khi bấm Dừng
import fs from 'fs';
import path from 'path';
import {spawn} from 'child_process';
import {bus, log, logOk, logWarn, logError, setStep} from './logger.js';
import {openChrome} from './chrome.js';
import {uploadToTiktok} from './tiktok.js';
import {uploadToFacebook} from './facebook.js';
import {crawlerFor} from './crawlers/index.js';
import {humanSession, pickHumanSession, parseMinutes} from './human.js';
import {sendTelegram} from './telegram.js';
import {transformVideo, tfEnabled, tfTag, randomOpts} from './transform.js';
import {coverSub} from './subswap.js';
import {commentReels} from './fbComment.js';
import {loadLinks} from './affLinks.js';
import {groupRun} from './fbGroupPost.js';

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

// Vòng chờ của pipeline: như cũ, riêng lúc đang đăng group (groupRun.busy) thì chờ tiếp dù đã tới mốc (BR-8)
export const keepWaiting = (p, end, now = Date.now()) => p.running && (groupRun.busy || (now < end && !p.replanned));

export class Pipeline {
    // thay được trong test
    io = {transformVideo, ensureMusic, uploadToTiktok, uploadToFacebook, sendTelegram};
    running = false;
    waiting = false; // đang ngủ trong #waitUntil → lượt đăng group được chạy
    stats = {found: 0, downloaded: 0, uploaded: 0, failed: 0};
    lastPostAt = 0;
    slotOpen = false; // đã tới giờ của khung hiện tại, đang crawl/đăng
    humanSlot = null; // phiên lướt TikTok/FB kế tiếp (1 mục trong plan)
    postSlot = null; // khung đăng đang chờ / đang crawl (1 mục trong plan)
    commentSlot = null; // lượt comment link aff kế tiếp (1 mục trong plan)
    dayEnd = nextMidnight(Date.now()); // 00:00 kế tiếp → #rollDay lên lịch ngày mới
    plan = []; // lịch đã lên: {kind: 'post'|'human', start, end, at, site?, status: 'pending'|'done'|'skip'}

    constructor(cfg, env) {
        this.cfg = cfg;
        this.env = env;
        this.delayMs = Math.max(0, Number(cfg.delayMinutes) || 0) * 60_000;
        this.slots = cfg.scheduleEnabled ? parseSchedule(cfg.scheduleTimes) : []; // mỗi khung đã tick = 1 video
        if (cfg.scheduleEnabled && !this.slots.length) throw new Error('Đã bật lịch đăng nhưng chưa tick khung giờ nào');
        // Lịch lướt: như lịch đăng, mỗi khung đã tick 1 phiên vào phút ngẫu nhiên
        this.humanSlots = cfg.humanEnabled ? parseSchedule(cfg.humanTimes) : [];
        if (cfg.humanEnabled && !this.humanSlots.length) throw new Error('Đã bật human action nhưng chưa tick khung giờ lướt nào');
        this.humanMinutes = cfg.humanEnabled ? parseMinutes(cfg.humanMinutes) : null;
        this.humanSites = [cfg.humanFacebook && 'facebook', cfg.humanXhs && 'xiaohongshu'].filter(Boolean); // TikTok: tab Đăng TikTok (BR-22)
        if (cfg.humanEnabled && !this.humanSites.length) throw new Error('Đã bật human action nhưng chưa tích Lướt Facebook / Xiaohongshu');
        // Lịch comment link aff vào reels: mỗi khung đã tick 1 lượt vào phút ngẫu nhiên
        this.commentSlots = cfg.fbCommentEnabled ? parseSchedule(cfg.fbCommentTimes) : [];
        if (cfg.fbCommentEnabled && !this.commentSlots.length) throw new Error('Đã bật comment link aff nhưng chưa tick khung giờ nào');
        if (!cfg.tiktokEnabled && !cfg.fbEnabled) throw new Error('Chưa tích chọn nền tảng đăng (TikTok / Facebook)');
    }

    async start() {
        this.running = true;
        this.ids = new IdStore(path.join(this.cfg.dataDir, 'crawled_ids.txt'));
        this.videoDir = path.join(this.cfg.dataDir, 'videos');
        this.subDir = path.join(this.cfg.dataDir, 'subswap');
        this.#loadPlan();
        this.#emitStats();
        log('RUN', `▶️ Bắt đầu | đã có ${this.ids.size} id trong lịch sử`);
        const hhmm = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        if (this.slots.length) log('RUN', `🗓️ Lịch đăng: ${this.slots.map(s => `${hhmm(s.start)}-${hhmm(s.end)}`).join(', ')} (random phút trong mỗi khung)`);
        if (this.humanSlots.length) {
            log('RUN', `🧍 Lịch lướt: ${this.humanSlots.map(s => `${hhmm(s.start)}-${hhmm(s.end)}`).join(', ')} (${this.humanMinutes.join('–')} phút/phiên)`);
            this.#planHuman();
        }
        if (this.commentSlots.length) {
            log('RUN', `💬 Lịch comment link aff: ${this.commentSlots.map(s => `${hhmm(s.start)}-${hhmm(s.end)}`).join(', ')}`);
            this.#planComment();
        }
        try {
            this.ctx = await openChrome(this.cfg);
            this.ctx.on('close', () => {
                if (this.running) logWarn('RUN', 'Chrome bị đóng — dừng');
                this.running = false;
            });
            await this.loop();
        } catch (err) {
            if (this.running) {
                logError('RUN', err.message);
                await this.#notify(`❌ App dừng do lỗi:\n${err.message}`);
            }
        } finally {
            this.running = false;
            await this.ctx?.close().catch(() => {});
            setStep(0, 'idle');
            log('RUN', '⏹️ Đã dừng');
        }
    }

    // Đổi cấu hình lịch lúc đang chạy: bỏ các mục chưa chạy rồi lên lịch mới ngay, không ngắt lượt crawl/đăng/lướt đang dở
    replan(cfg) {
        const next = new Pipeline(cfg, this.env); // kiểm tra cấu hình mới như lúc Bắt đầu
        Object.assign(this, {cfg, delayMs: next.delayMs, slots: next.slots, humanSlots: next.humanSlots, humanMinutes: next.humanMinutes, humanSites: next.humanSites,
            commentSlots: next.commentSlots});
        const busy = e => (this.slotOpen && e === this.postSlot) || ((e === this.humanSlot || e === this.commentSlot) && Date.now() >= e.at);
        this.plan = this.plan.filter(e => e.status !== 'pending' || busy(e));
        this.planKey = this.#planKey();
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

        while (this.running) {
            let posted = 0;
            for (const url of shuffle(urls)) {
                if (!this.running) break;
                // Có lịch: tới giờ random trong khung mới crawl; chưa đăng được thì thử URL tiếp trong cùng khung
                if (this.slots.length && !this.slotOpen) {
                    await this.#waitSlot();
                    if (!this.running) break;
                    this.slotOpen = true;
                }
                await this.waitGroup();
                if (!this.running) break;
                try {
                    const n = await this.#crawlUrl(url);
                    posted += n;
                    if (n && this.slotOpen) {
                        this.slotOpen = false;
                        this.#mark(this.postSlot, 'done');
                    }
                } catch (err) {
                    if (!this.running) break;
                    setStep(1, 'error', err.message);
                    logError('B1', `${url}: ${err.message}`);
                    await this.#notify(`❌ B1 lỗi crawl\n${url}\n${err.message}`);
                }
            }
            if (this.running && !posted) {
                logWarn('RUN', 'Vòng này không đăng được video nào');
                await this.#wait();
            }
        }
    }

    // B1–B3 do crawler theo nguồn của URL đảm nhận; mỗi video mới → B4 tải/xử lý → B5–B7 đăng
    async #crawlUrl(url) {
        const max = this.slots.length ? 1 : Math.max(1, Number(this.cfg.videosPerUrl) || 1); // mỗi khung 1 video
        const crawler = crawlerFor(url);
        const videos = crawler.crawl(this.ctx, url, {
            isRunning: () => this.running,
            isKnown: id => this.ids.has(id),
            maxScrolls: Math.max(1, Number(this.cfg.maxScrolls) || 20),
        });
        let posted = 0;
        for await (const v of videos) {
            this.stats.found++;
            this.ids.add(v.id, crawler.name); // lưu ngay, kể cả khi tải/đăng lỗi
            this.#emitStats();
            const file = await this.transform(await this.#download(v), v);
            if (!file || !await this.#upload(file, v)) continue; // lỗi → lấy video khác
            posted++;
            if (this.running && !this.slots.length) await this.#wait(); // có lịch thì khung giờ quyết định
            if (posted >= max) break;
        }
        return posted;
    }

    // B4: gọi downloader.py (yt-dlp + ffmpeg)
    async #download(v) {
        setStep(4, 'running', `video ${v.id}`);
        log('B4', `⬇️ Tải ${v.id}: ${v.url}`);
        const file = await downloadVideo(this.env, v.url, this.videoDir, `${v.id}.mp4`, {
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
        } catch (err) {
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

    // Lịch lưu ở <dataDir>/plan.json → app tắt/bật lại (máy lỗi, khởi động lại) vẫn theo mốc cũ.
    // Đổi khung giờ / nền tảng trong cấu hình thì lên lịch mới.
    #loadPlan() {
        this.planFile = path.join(this.cfg.dataDir, 'plan.json');
        this.planKey = this.#planKey();
        try {
            const saved = JSON.parse(fs.readFileSync(this.planFile, 'utf8'));
            if (saved.key === this.planKey) this.plan = saved.plan;
        } catch {}
        if (this.plan.length) log('RUN', `🗓️ Dùng lại lịch đã lưu (${this.plan.filter(e => e.status === 'pending').length} mục chưa chạy)`);
        this.#savePlan();
    }

    #planKey() {
        return JSON.stringify([this.slots, this.humanSlots, this.cfg.tiktokEnabled, this.cfg.fbEnabled, this.humanSites, this.commentSlots]);
    }

    #savePlan() {
        const today = dayStart(Date.now());
        this.plan = this.plan.filter(e => e.at >= today).sort((a, b) => a.at - b.at); // BR-6: chỉ giữ mục hôm nay
        try {
            fs.writeFileSync(this.planFile, JSON.stringify({key: this.planKey, plan: this.plan}));
        } catch (err) {
            logWarn('RUN', `Không lưu được lịch: ${err.message}`);
        }
        const platforms = [this.cfg.tiktokEnabled && 'TikTok', this.cfg.fbEnabled && 'Facebook'].filter(Boolean).join(', ');
        const site = {tiktok: 'TikTok', facebook: 'Facebook', xiaohongshu: 'Xiaohongshu'};
        bus.emit('plan', this.plan.map(e => ({at: e.at, status: e.status, text: e.kind === 'post' ? `Đăng ${platforms}` : e.kind === 'comment' ? 'Comment link aff' : `Lướt ${site[e.site]}`})));
    }

    #mark(e, status) {
        if (!e) return;
        e.status = status;
        this.#savePlan();
    }

    // Mục chưa chạy kế tiếp; hết thì lên lịch thêm 24h
    #next(kind) {
        let e = this.plan.find(e => e.kind === kind && e.status === 'pending');
        if (e) return e;
        const slots = {post: this.slots, human: this.humanSlots, comment: this.commentSlots}[kind];
        const after = Math.max(0, ...this.plan.filter(e => e.kind === kind).map(e => e.start));
        const sites = this.humanSites;
        this.plan.push(...planDay(slots, Date.now(), after).map(s => ({
            kind, ...s, status: 'pending', ...kind === 'human' && {site: sites[Math.floor(Math.random() * sites.length)]},
        })));
        this.#savePlan();
        return this.plan.find(e => e.kind === kind && e.status === 'pending');
    }

    async #waitSlot() {
        do {
            this.replanned = false;
            if (!this.slots.length) return; // vừa tắt lịch đăng → đăng luôn
            // "Chờ (phút)" = khoảng cách tối thiểu với video trước; quá giờ kết thúc khung vẫn đăng (BR-7), qua ngày thì bỏ (BR-8)
            const min = Math.max(Date.now(), this.lastPostAt + this.delayMs);
            let slot;
            while ((slot = this.#next('post')) && nextMidnight(slot.start) <= min) {
                logWarn('RUN', `Bỏ lượt đăng hẹn ${fmtTime(slot.at)}: đã qua ngày`);
                this.#mark(slot, 'skip');
            }
            if (!slot) { // BR-5: hết khung hôm nay → chờ 00:00 rồi lên lịch ngày mới
                log('RUN', '🌙 Hôm nay hết khung giờ đăng — chờ tới 00:00 để lên lịch ngày mới');
                await this.#waitUntil(nextMidnight(Date.now()), 'chờ ngày mới');
                this.replanned = true;
                continue;
            }
            if (slot.at < min) slot.at = min; // lỡ mốc (app tắt / chờ giãn cách) → chạy ngay khi được
            this.postSlot = slot;
            this.#savePlan();
            log('RUN', `🗓️ Hẹn crawl & đăng lúc ${fmtTime(slot.at)}`);
            await this.#waitUntil(slot.at, `đăng lúc ${fmtTime(slot.at)}`);
        } while (this.running && this.replanned);
    }

    async #wait() {
        if (!this.delayMs) return;
        log('RUN', `⏳ Chờ ${this.delayMs / 60_000} phút...`);
        const end = Date.now() + this.delayMs;
        do {
            this.replanned = false;
            await this.#waitUntil(end, 'chờ');
        } while (this.running && this.replanned); // cập nhật lịch chỉ cần tính lại phiên lướt, vẫn chờ đủ
    }

    // BR-8: không lịch / chờ 0 thì không qua #waitSlot, #wait → trước khi crawl vẫn đứng chờ lượt group đang đăng
    async waitGroup() {
        await this.#waitUntil(0, '');
    }

    // waiting = đang ngủ chờ (đăng group FEAT-021 được chen vào); đang đăng group thì chờ tiếp, không lướt/comment
    async #waitUntil(end, label) {
        this.#rollDay();
        while (keepWaiting(this, end)) {
            this.#rollDay();
            if (groupRun.busy) {
                setStep(0, 'wait', '👥 Đang đăng group Facebook — chờ xong');
            } else {
                this.waiting = false;
                if (this.humanSlot && Date.now() >= this.humanSlot.at) await this.#human(end);
                if (this.running && this.commentSlot && Date.now() >= this.commentSlot.at) await this.#comment();
                // Chỉ hiện mục sắp tới gần nhất: phiên lướt (nếu tới trước) hoặc lượt chờ hiện tại
                const h = this.humanSlot;
                const [at, text] = h && h.at > Date.now() && h.at < end ? [h.at, `🧍 lướt ${h.site} lúc ${fmtTime(h.at)}`] : [end, label];
                setStep(0, 'wait', `${text} (còn ${Math.ceil((at - Date.now()) / 60_000)} phút)`);
            }
            this.waiting = true;
            await new Promise(r => setTimeout(r, 1000));
        }
        this.waiting = false;
    }

    // BR-5: qua 00:00 → bỏ mục hôm qua, lên lại lướt/comment đã hết khung hôm qua
    #rollDay() {
        if (Date.now() < this.dayEnd) return;
        this.dayEnd = nextMidnight(Date.now());
        this.#savePlan();
        if (!this.humanSlot) this.#planHuman();
        if (!this.commentSlot) this.#planComment();
    }

    #planHuman() {
        this.humanSlot = (this.humanSlots.length && this.#next('human')) || null;
        if (this.humanSlot) log('HUMAN', `🧍 Hẹn lướt lúc ${fmtTime(this.humanSlot.at)}`);
        else if (this.humanSlots.length) log('HUMAN', '🌙 Hôm nay hết khung giờ lướt — lên lịch lại sau 00:00');
    }

    // Lướt TikTok/Facebook trong lúc chờ. Tới giờ mà đang crawl/đăng → lướt ở lần chờ sau; hết khung thì bỏ, sang khung kế
    async #human(end) {
        if (Date.now() > this.humanSlot.end) {
            logWarn('HUMAN', 'Hết khung lướt mà chưa có lúc rảnh — bỏ phiên này');
            this.#mark(this.humanSlot, 'skip');
            return this.#planHuman();
        }
        const until = pickHumanSession(Date.now(), end, this.humanMinutes);
        if (!until) return; // lần chờ này quá ngắn
        const {site} = this.humanSlot;
        setStep(0, 'wait', `🧍 lướt ${site} tới ${fmtTime(until)}`);
        await humanSession(this.ctx, site, until, () => this.running, Number(this.cfg.humanLikeRate) || 0);
        if (!this.running) return;
        this.#mark(this.humanSlot, 'done');
        this.#planHuman();
    }

    #planComment() {
        this.commentSlot = (this.commentSlots.length && this.#next('comment')) || null;
        if (this.commentSlot) log('FBCMT', `💬 Hẹn comment link aff lúc ${fmtTime(this.commentSlot.at)}`);
        else if (this.commentSlots.length) log('FBCMT', '🌙 Hôm nay hết khung giờ comment — lên lịch lại sau 00:00');
    }

    // Comment link aff trong lúc chờ (1 lượt / khung). Hết khung mà chưa rảnh thì bỏ, sang khung kế
    async #comment() {
        if (Date.now() > this.commentSlot.end) {
            logWarn('FBCMT', 'Hết khung comment mà chưa có lúc rảnh — bỏ lượt này');
            this.#mark(this.commentSlot, 'skip');
            return this.#planComment();
        }
        setStep(0, 'wait', '💬 comment link aff');
        try {
            await commentReels(this.ctx, this.cfg, await loadLinks(this.cfg), {notify: t => this.#notify(t), isRunning: () => this.running});
        } catch (err) {
            if (!this.running) return;
            logError('FBCMT', `Lượt comment link aff lỗi: ${err.message}`);
            await this.#notify(`❌ Comment link aff lỗi\n${err.message}`);
        }
        if (!this.running) return;
        this.#mark(this.commentSlot, 'done');
        this.#planComment();
    }

    #emitStats() {
        bus.emit('stats', {...this.stats, total: this.ids.size});
    }
}
