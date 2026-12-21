// FEAT-024 LOGIC-02: lịch đăng TikTok hằng ngày bằng video Douyin (sản phẩm theo từ khoá / vlog crawl từ kênh).
// Độc lập với Pipeline (tab Facebook): Chrome Douyin riêng, khung giờ riêng (BR-10, D-7, D-8).
import fs from 'fs';
import path from 'path';
import {bus, log, logOk, logWarn, logError} from './logger.js';
import {IdStore, parseSchedule, planDay, shuffle, fmtTime, dayStart, nextMidnight} from './pipeline.js';
import {parseInput, fetchUserPosts, fetchDetail, cachedSearch} from './crawlers/douyin.js';
import {douyinHeaders} from './douyinFetch.js';
import {localizeOne} from './douyin-localize.js';
import {ChannelStore, pickBackfill, enqueueNew, loadQueue, saveQueue} from './douyin-channels.js';
import {uploadToTiktok} from './tiktok.js';
import {sendTelegram} from './telegram.js';
import {humanSession, parseMinutes, pickHumanSession} from './human.js';

const TAG = 'DOUYIN';
const DAY_MS = 86_400_000;
const CHANNEL_CHECK_MS = 60 * 60_000; // BR-16: kiểm kênh mỗi giờ
const LATE_MS = 60_000;               // khung "HH:MM" có end = giờ hẹn → cho trễ 1 phút mới tính là quá giờ
const TRIES = 3;                      // mỗi khung thử tối đa 3 video cùng loại
const PRODUCT_SEARCH_MAX = 20;
const PLAN_TEXT = 'Đăng TikTok (Douyin)';
const HUMAN_TEXT = 'Lướt TikTok';
const KIND_TEXT = {product: 'video sản phẩm', vlog: 'video crawl từ kênh'};

const splitList = (text, re) => [...new Set(String(text ?? '').split(re).map(s => s.trim()).filter(Boolean))];
const dayKey = ts => new Date(ts).toLocaleDateString('sv-SE'); // YYYY-MM-DD theo giờ máy

// AC-15: kiểm cấu hình lúc Chạy lịch, báo đủ mọi mục còn thiếu. Link kênh sai → cảnh báo, bỏ qua link đó.
// Có kind ('product' | 'vlog', nút Test 1 luồng) → chỉ cần mục của loại đó, không cần khung giờ (BR-19)
export function checkTiktokConfig(cfg, kind) {
    const slots = kind ? [] : parseSchedule(cfg.douyinTimes);
    const keywords = splitList(cfg.douyinKeywords, /[\r\n,;]+/);
    const channels = [];
    for (const link of splitList(cfg.douyinChannels, /[\s,;]+/)) {
        try {
            const {secUid} = parseInput(link);
            if (!secUid) throw new Error('không phải link kênh douyin.com/user/…');
            if (!channels.includes(secUid)) channels.push(secUid);
        } catch (err) {
            logWarn(TAG, `Bỏ qua link kênh sai "${link}": ${err.message}`);
        }
    }
    const missing = [
        !kind && !slots.length && 'khung giờ',
        kind !== 'product' && !channels.length && 'link kênh Douyin hợp lệ',
        kind !== 'vlog' && !keywords.length && 'từ khoá sản phẩm',
    ].filter(Boolean);
    if (missing.length) throw new Error(`${kind ? 'Test 1 luồng' : 'Lịch đăng TikTok'}: chưa có ${missing.join(', ')}`);
    return {slots, channels, keywords};
}

// BR-23: lịch lướt TikTok lúc chờ; tắt → không có khung nào, không kiểm hai mục còn lại
export function checkHumanConfig(cfg) {
    if (!cfg.douyinHumanEnabled) return {humanSlots: [], humanMinutes: null};
    const humanSlots = parseSchedule(cfg.douyinHumanTimes);
    if (!humanSlots.length) throw new Error('Đã bật lướt TikTok nhưng chưa tick khung giờ lướt nào');
    return {humanSlots, humanMinutes: parseMinutes(cfg.douyinHumanMinutes)};
}

export class TiktokScheduler {
    // thay được trong test
    io = {fetchUserPosts, fetchDetail, cachedSearch, douyinHeaders, localizeOne, uploadToTiktok, sendTelegram, humanSession};
    running = false;
    plan = []; // {at, status, text} cho "Lịch đã lên"
    lastError = null; // lỗi gần nhất trong khung đang chạy → lý do bỏ khung
    lastCause = null; // lỗi gốc của lastError → runOnce ném lại, giữ được DouyinSessionError
    humanSlot = null; // phiên lướt TikTok kế tiếp (1 mục trong plan)
    #lock = Promise.resolve(); // kiểm kênh và lượt đăng dùng chung Chrome Douyin → chạy tuần tự
    #wake = null;

    // deps: openCtx (Chrome Douyin), getEnv (python/ffmpeg), kill (dừng cả cây tiến trình lồng tiếng); now/rand cho test;
    // kind: bản tạm của nút Test 1 luồng (runOnce) → chỉ kiểm cấu hình loại đó, không lướt
    constructor(cfg, deps = {}) {
        Object.assign(this, checkTiktokConfig(cfg, deps.kind), checkHumanConfig(deps.kind ? {} : cfg));
        this.cfg = cfg;
        this.deps = deps;
        this.now = deps.now ?? Date.now;
        this.rand = deps.rand ?? Math.random;
        this.store = new ChannelStore(path.join(cfg.dataDir, 'douyin', 'channels.txt'));
        this.ids = new IdStore(path.join(cfg.dataDir, 'crawled_ids.txt'));
        this.queueFile = path.join(cfg.dataDir, 'douyin', 'queue.json');
        this.stateFile = path.join(cfg.dataDir, 'douyin', 'schedule.json');
        this.state = this.loadState();
    }

    // BR-17: after = mốc bắt đầu khung đã chạy gần nhất, productDay = ngày gần nhất đã đăng sản phẩm,
    // humanAfter = mốc bắt đầu khung lướt đã chạy gần nhất (BR-25, chỉ có khi đã lướt)
    loadState() {
        let saved = null;
        try {
            saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        } catch { /* file thiếu hoặc hỏng → coi như chưa chạy gì */ }
        const humanAfter = Number(saved?.humanAfter);
        return {after: Number(saved?.after) || 0, productDay: String(saved?.productDay ?? ''), ...(humanAfter > 0 && {humanAfter})};
    }

    saveState() {
        try {
            fs.writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(this.state));
            fs.renameSync(`${this.stateFile}.tmp`, this.stateFile);
        } catch (err) {
            logWarn(TAG, `Không lưu được trạng thái lịch TikTok: ${err.message}`);
        }
    }

    async start() {
        this.running = true;
        log(TAG, `▶️ Bắt đầu lịch đăng TikTok (${this.slots.length} video / ngày)`);
        try {
            this.env = await this.deps.getEnv();
            if (this.running) {
                this.planHuman();
                this.startChannelCheck();
            }
            while (this.running) await this.#runDay();
        } catch (err) {
            if (this.running) {
                logError(TAG, err.message);
                await this.#notify(`❌ Lịch đăng TikTok dừng do lỗi\n${err.message}`);
            }
        } finally {
            this.running = false;
            clearInterval(this.channelTimer);
            this.plan = this.plan.filter(e => e.status !== 'pending');
            this.#emitPlan();
            log(TAG, '⏹️ Đã dừng lịch đăng TikTok');
        }
    }

    async #runDay() {
        const now = this.now();
        const day = planDay(this.slots, now, this.state.after, this.rand);
        const entries = day.map(s => ({at: s.at, status: 'pending', text: PLAN_TEXT}));
        const today = dayStart(now);
        this.plan = this.plan.filter(e => e.at >= today).concat(entries); // BR-6: chỉ giữ mục hôm nay
        this.#emitPlan();
        if (!day.length) { // BR-5
            log(TAG, '🌙 Hôm nay hết khung giờ đăng TikTok — chờ tới 00:00 để lên lịch ngày mới');
            await this.#sleepUntil(nextMidnight(now));
            if (this.running) this.planHuman();
            return;
        }
        log(TAG, `🗓️ Hẹn ${day.length} lượt đăng TikTok: ${day.map(s => fmtTime(s.at)).join(', ')}`);
        for (const [i, slot] of day.entries()) {
            await this.#sleepUntil(slot.at);
            if (!this.running) return;
            this.state.after = slot.start;
            this.saveState();
            let posted = false;
            if (this.now() >= nextMidnight(slot.start)) {
                // FEAT-029 BR-7, BR-8: video trước chạy quá giờ kết thúc khung vẫn đăng; chỉ bỏ khi đã qua ngày
                logWarn(TAG, `Khung ${fmtTime(slot.start)} đã qua ngày — bỏ`);
                await this.#notify(`⏭️ Bỏ khung đăng TikTok ${fmtTime(slot.start)}\nLý do: đã qua ngày`);
            } else {
                posted = await this.runSlot(slot, day.length - i - 1);
            }
            if (!posted && !this.running) return; // Dừng giữa chừng: mục pending do start() dọn
            entries[i].status = posted ? 'done' : 'skip';
            this.#emitPlan();
        }
    }

    stop() {
        if (!this.running) return;
        log(TAG, `⏹️ Đang dừng ${this.deps.kind ? 'test 1 luồng' : 'lịch đăng TikTok'}...`);
        this.running = false;
        clearInterval(this.channelTimer);
        if (this.child) (this.deps.kill ?? (p => p.kill()))(this.child);
        this.#wake?.();
    }

    // BR-16: kiểm kênh ngay rồi mỗi giờ, stop() xoá hẹn giờ
    startChannelCheck() {
        log(TAG, `📺 Kiểm ${this.channels.length} kênh Douyin mỗi giờ`);
        this.checkChannels();
        this.channelTimer = setInterval(() => this.checkChannels(), CHANNEL_CHECK_MS);
    }

    // BR-12, BR-13: left = số khung còn lại trong ngày sau khung này. Khung cuối mà ngày đó chưa có sản phẩm → bắt buộc sản phẩm
    pickKind(slot, left) {
        if (!left && this.state.productDay !== dayKey(slot.start)) return 'product';
        return this.rand() < 0.5 ? 'product' : 'vlog';
    }

    // BR-14: mỗi khung 1 video; không đăng được loại đã chọn thì bỏ khung + 1 Telegram, không thay bằng loại kia
    async runSlot(slot, left) {
        const kind = this.pickKind(slot, left);
        log(TAG, `🎲 Khung ${fmtTime(slot.start)}: ${KIND_TEXT[kind]}`);
        return this.#withLock(async () => {
            this.lastError = null;
            try {
                if (await this.tryPost(await this.deps.openCtx(), kind)) {
                    if (kind === 'product') {
                        this.state.productDay = dayKey(slot.start); // ngày của khung, kể cả khi đăng xong sau 0 giờ
                        this.saveState();
                    }
                    return true;
                }
            } catch (err) {
                this.lastError = err.message;
            }
            if (!this.running) return false;
            const reason = this.lastError ?? 'không còn video chưa đăng';
            logWarn(TAG, `Bỏ khung ${fmtTime(slot.start)} (${KIND_TEXT[kind]}): ${reason}`);
            await this.#notify(`⏭️ Bỏ khung đăng TikTok ${fmtTime(slot.start)}\nLoại: ${KIND_TEXT[kind]}\nLý do: ${reason}`);
            return false;
        });
    }

    // Thử tối đa 3 video cùng loại (D-15) → video đã đăng, hoặc null. Lịch và nút Test 1 luồng dùng chung
    // FEAT-025 BR-2, BR-3: key (từ khoá/kênh) lỗi bị loại tới hết lượt này, lượt sau dùng lại
    async tryPost(ctx, kind) {
        const excluded = new Set();
        for (let i = 0; i < TRIES && this.running; i++) {
            const pick = kind === 'vlog' ? await this.nextVlog(ctx, excluded) : await this.nextProduct(ctx, excluded);
            if (!pick) return null;
            if (await this.postDouyin(ctx, pick, kind)) return pick.aweme;
            excluded.add(pick.key);
        }
        return null;
    }

    // Nút Test 1 luồng (BR-19, BR-20): tìm → tải → lồng tiếng → đăng thật 1 video. Không ghi schedule.json, không phát lịch
    async runOnce(kind) {
        this.running = true;
        this.lastCause = null;
        try {
            this.env = await this.deps.getEnv();
            if (kind === 'vlog') await this.checkChannels();
            const video = this.running ? await this.tryPost(await this.deps.openCtx(), kind) : null;
            if (video) return video;
            if (!this.running) throw new Error('Đã dừng');
            throw this.lastCause ?? new Error('Không còn video chưa đăng');
        } finally {
            this.running = false;
        }
    }

    // BR-24: mục lướt kế tiếp; hết thì hẹn các khung lướt còn lại trong ngày (như planDay của lượt đăng)
    planHuman() {
        if (!this.humanSlots.length) return;
        const next = () => this.plan.find(e => e.human && e.status === 'pending') ?? null;
        if (!next()) {
            const day = planDay(this.humanSlots, this.now(), this.state.humanAfter, this.rand);
            this.plan = this.plan.concat(day.map(s => ({...s, human: true, status: 'pending', text: HUMAN_TEXT})));
            this.#emitPlan();
        }
        this.humanSlot = next();
        if (this.humanSlot) log(TAG, `🧍 Hẹn lướt TikTok lúc ${fmtTime(this.humanSlot.at)}`);
    }

    // Lướt 1 phiên trong lúc chờ giờ đăng postAt. Chờ khoá chung trước rồi mới tính giờ (đang kiểm kênh thì lướt sau đó).
    // Còn quá ngắn → để lần chờ sau; hết khung → bỏ. Lỗi chỉ ghi log, không làm dừng lịch đăng (BR-25)
    humanTurn(postAt) {
        return this.#withLock(async () => {
            if (!this.running) return;
            const slot = this.humanSlot;
            let status = 'skip';
            if (this.now() > slot.end + LATE_MS) {
                logWarn(TAG, 'Hết khung lướt TikTok mà chưa có lúc rảnh — bỏ phiên này');
            } else {
                const until = pickHumanSession(this.now(), postAt, this.humanMinutes, this.rand);
                if (!until) return;
                this.state.humanAfter = slot.start;
                this.saveState();
                try {
                    await this.io.humanSession(await this.deps.openCtx(), 'tiktok', until, () => this.running,
                        Number(this.cfg.douyinHumanLikeRate) || 0);
                    status = 'done';
                } catch (err) {
                    logWarn(TAG, `Phiên lướt TikTok lỗi: ${err.message}`);
                }
                if (!this.running) return; // Dừng giữa phiên: mục pending do start() dọn
            }
            slot.status = status;
            this.#emitPlan();
            this.planHuman();
        });
    }

    // Mỗi kênh lấy trang đầu, video mới nhất chưa đăng vào hàng chờ; lỗi một kênh → log + Telegram, kênh khác vẫn kiểm
    checkChannels() {
        return this.#withLock(async () => {
            if (!this.running) return;
            let ctx;
            try {
                ctx = await this.deps.openCtx();
            } catch (err) {
                logError(TAG, `Không mở được Chrome Douyin: ${err.message}`);
                return this.#notify(`❌ Douyin lỗi kiểm kênh\n${err.message}`);
            }
            for (const secUid of this.channels) {
                if (!this.running) return;
                try {
                    const list = await this.io.fetchUserPosts(ctx, {secUid}, this.#crawlOpts());
                    const v = enqueueNew(list, {store: this.store, ids: this.ids, queueFile: this.queueFile, secUid});
                    if (!v) continue;
                    logOk(TAG, `📥 Kênh ${secUid}: video mới ${v.aweme_id} vào hàng chờ vlog (${loadQueue(this.queueFile).length} video)`);
                } catch (err) {
                    if (!this.running) return;
                    logError(TAG, `Kiểm kênh ${secUid} lỗi: ${err.message}`);
                    await this.#notify(`❌ Douyin lỗi kiểm kênh\n${secUid}\n${err.message}`);
                }
            }
        });
    }

    // Video ngẫu nhiên trong hàng chờ (bỏ video đã ghi, video của kênh bị loại - FEAT-025 BR-4);
    // không có → video cũ hơn video cũ nhất đã đăng của kênh ngẫu nhiên chưa bị loại; hết → null
    async nextVlog(ctx, excluded = new Set()) {
        const queue = loadQueue(this.queueFile);
        const fresh = queue.filter(q => !this.#known(q.awemeId));
        if (fresh.length !== queue.length) saveQueue(this.queueFile, fresh);
        const usable = fresh.filter(q => !excluded.has(q.secUid));
        if (usable.length) {
            const q = usable[Math.floor(this.rand() * usable.length)];
            return {key: q.secUid, secUid: q.secUid, aweme: {aweme_id: q.awemeId, create_time: q.createTime}};
        }
        for (const secUid of shuffle(this.channels.filter(c => !excluded.has(c)), this.rand)) {
            if (!this.running) return null;
            try {
                const list = await this.io.fetchUserPosts(ctx, {secUid}, {...this.#crawlOpts(),
                    untilId: this.store.oldest(secUid)?.awemeId, maxScrolls: Math.max(1, Number(this.cfg.maxScrolls) || 20)});
                const v = pickBackfill(list.filter(a => !this.ids.has(String(a.aweme_id))), this.store, secUid);
                if (v) return {key: secUid, secUid, aweme: v};
                log(TAG, `Kênh ${secUid} không còn video cũ chưa đăng`);
            } catch (err) {
                if (!this.running) return null;
                excluded.add(secUid);
                this.lastError = err.message;
                this.lastCause = err;
                logError(TAG, `Lấy video cũ kênh ${secUid} lỗi: ${err.message}`);
            }
        }
        return null;
    }

    // BR-15: lần lượt từ khoá chưa bị loại (FEAT-025 BR-1, BR-2) theo thứ tự ngẫu nhiên → video đầu tiên chưa crawl;
    // hết từ khoá → null. Tìm lỗi → loại từ khoá khỏi lượt
    async nextProduct(ctx, excluded = new Set()) {
        for (const keyword of shuffle(this.keywords.filter(k => !excluded.has(k)), this.rand)) {
            if (!this.running) return null;
            try {
                const list = await this.io.cachedSearch(ctx, {keyword}, PRODUCT_SEARCH_MAX, this.#crawlOpts());
                const v = list.find(a => !this.#known(a.aweme_id));
                if (v) return {key: keyword, secUid: v.author?.sec_uid || '-', aweme: v};
                log(TAG, `Từ khoá "${keyword}": không còn video chưa crawl`);
            } catch (err) {
                if (!this.running) return null;
                excluded.add(keyword);
                this.lastError = err.message;
                this.lastCause = err;
                logError(TAG, `Tìm từ khoá "${keyword}" lỗi: ${err.message}`);
            }
        }
        return null;
    }

    // Ghi "processing" trước khi tải → Việt hoá (vlog cho phép không sub) → đăng TikTok → ghi posted/failed
    async postDouyin(ctx, {secUid, aweme}, kind) {
        const id = String(aweme.aweme_id);
        this.store.add(secUid, aweme, 'processing');
        this.ids.add(id, 'Douyin');
        let info = aweme, res = null, ok = false;
        try {
            // điền luôn vào aweme: video từ hàng chờ chỉ có mã + giờ, nút Test 1 luồng cần cả mô tả
            if (!info.video) info = Object.assign(aweme, await this.io.fetchDetail(ctx, {awemeId: id}, {dataDir: this.cfg.dataDir}));
            const headers = await this.io.douyinHeaders(ctx);
            res = await this.io.localizeOne(ctx, this.env, info, {quality: '720', headers, dataDir: this.cfg.dataDir, cfg: this.cfg,
                allowNoSub: kind === 'vlog', followText: this.cfg.douyinFollowText,
                isRunning: () => this.running, onChild: p => this.child = p});
            if (!res.output) throw new Error(res.error ?? 'Không render được video');
            if (!this.running) throw new Error('Đã dừng');
            await this.io.uploadToTiktok(ctx, res.output, this.cfg.douyinCaption || this.cfg.caption || '');
            ok = true;
        } catch (err) {
            if (this.running) {
                this.lastError = `${id}: ${err.message}`;
                this.lastCause = err;
                logError(TAG, `Đăng TikTok lỗi ${this.lastError}`);
            }
        } finally {
            this.child = null;
            for (const f of [res?.file, res?.output]) if (f) fs.rmSync(f, {force: true});
            if (res?.file) fs.rmSync(res.file.replace(/\.[^.\\/]+$/, '') + '.captions.json', {force: true});
        }
        this.store.add(secUid, info, ok ? 'posted' : 'failed');
        if (ok) {
            logOk(TAG, `✅ Đã đăng TikTok ${id}`);
            await this.#notify(`✅ Đăng TikTok thành công (${KIND_TEXT[kind]})\nID video: ${id}`);
        }
        return ok;
    }

    #crawlOpts() {
        return {dataDir: this.cfg.dataDir, isRunning: () => this.running};
    }

    #known(id) {
        return this.store.has(String(id)) || this.ids.has(String(id));
    }

    #withLock(fn) {
        const run = this.#lock.then(fn);
        this.#lock = run.catch(() => {});
        return run;
    }

    #emitPlan() {
        bus.emit('douyinPlan', this.plan.map(e => ({...e})));
    }

    async #notify(text) {
        try {
            await this.io.sendTelegram(this.cfg, text);
        } catch (err) {
            logWarn('TELEGRAM', err.message);
        }
    }

    // Ngủ từng đoạn ≤ 1 phút (máy ngủ dậy không lệch giờ hẹn), stop() đánh thức ngay. Tới mốc lướt thì lướt tại đây (D-16)
    async #sleepUntil(at) {
        while (this.running && this.now() < at) {
            if (this.humanSlot && this.now() >= this.humanSlot.at) await this.humanTurn(at);
            if (!this.running) return;
            const now = this.now(), human = this.humanSlot?.at;
            const ms = Math.min(at - now, 60_000, human > now ? human - now : Infinity);
            await new Promise(resolve => {
                const timer = setTimeout(resolve, ms);
                this.#wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
        }
    }
}
