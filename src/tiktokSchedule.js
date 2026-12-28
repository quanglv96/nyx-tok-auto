// FEAT-024 LOGIC-02: lịch đăng TikTok hằng ngày bằng video Douyin (sản phẩm theo từ khoá / vlog crawl từ kênh).
// Độc lập với Pipeline (tab Facebook): Chrome Douyin riêng, khung giờ riêng (BR-10, D-7, D-8).
import fs from 'fs';
import path from 'path';
import {bus, log, logOk, logWarn, logError} from './logger.js';
import {IdStore, shuffle, fmtTime, nextMidnight} from './pipeline.js';
import {runJob} from './jobQueue.js';
import {getDayPlan, saveDayPlan, skipPast, dayPlanVersion, onDayPlanChange} from './dayPlan.js';
import {parseInput, fetchUserPosts, fetchDetail, cachedSearch} from './crawlers/douyin.js';
import {douyinHeaders} from './douyinFetch.js';
import {localizeOne} from './douyin-localize.js';
import {ChannelStore, pickBackfill, enqueueNew, loadQueue, saveQueue, addFlagged, flagFile} from './douyin-channels.js';
import {noteAuth} from './authAlerts.js';
import {uploadToTiktok} from './tiktok.js';
import {sendTelegram} from './telegram.js';
import {humanSession, parseMinutes} from './human.js';
import {followUsers} from './tiktokFollow.js';
import {loadKeywords, pickProduct, reportUsage} from './affKeywords.js';

const TAG = 'DOUYIN';
const AUTH_KEY = 'tiktok:TikTok'; // khoá cảnh báo phiên (authAlerts.js), riêng với tab Video
const DAY_MS = 86_400_000;
const CHANNEL_CHECK_MS = 60 * 60_000; // BR-16: kiểm kênh mỗi giờ
const TRIES = 3;                      // mỗi khung thử tối đa 3 video cùng loại
const MAX_SEEN = 10;                  // FEAT-033 BR-15: mỗi khung xem tối đa 10 video, gồm cả FLAG/SKIP
const STUCK_MS = 30 * 60_000;         // FEAT-035 BR-6: chừng này không có tiến độ mới = kẹt
const MAX_STUCK = 2;                  // FEAT-035 BR-8: kẹt lần thứ 2 thì bỏ khung
const PRODUCT_SEARCH_MAX = 20;
const PLAN_TEXT = 'Đăng TikTok (Douyin)';
const HUMAN_TEXT = 'Lướt TikTok';
const FOLLOW_TEXT = 'Follow TikTok';
const KIND_TEXT = {product: 'video sản phẩm', vlog: 'video crawl từ kênh'};
const RUN_TEXT = {product: 'Test 1 luồng', vlog: 'Test 1 luồng', flag: 'Duyệt & Đăng'}; // bản tạm theo deps.kind
const STEP_PICK = 0, STEP_SCORE = 1, STEP_TRANSLATE = 2, STEP_DUB = 3, STEP_POST = 4; // FEAT-042 BR-15
const VERDICTS = ['PASS', 'FLAG', 'SKIP', 'NODUB'];

const splitList = (text, re) => [...new Set(String(text ?? '').split(re).map(s => s.trim()).filter(Boolean))];
const dayKey = ts => new Date(ts).toLocaleDateString('sv-SE'); // YYYY-MM-DD theo giờ máy

// FEAT-042 BR-15: dòng tiến độ của subswap → bước; tải video, khởi động OCR vẫn thuộc bước Chọn
export function stepOf(text) {
    if (text.startsWith('Kiểm chữ')) return STEP_SCORE;
    if (text.startsWith('Lồng tiếng')) return STEP_DUB;
    return /^(Cắt frame|OCR|Dịch|Đọc thử|Render)/.test(text) ? STEP_TRANSLATE : STEP_PICK;
}

const stateFile = dataDir => path.join(dataDir, 'douyin', 'schedule.json');
const readState = file => {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { // file thiếu hoặc hỏng → coi như chưa chạy gì
        return null;
    }
};
// FEAT-042 BR-16: bộ đếm của ngày chứa ts; đã sang ngày khác → về 0
const verdictsOf = (state, ts) => {
    const saved = state?.verdicts?.day === dayKey(ts) ? state.verdicts : {};
    return {day: dayKey(ts), ...Object.fromEntries(VERDICTS.map(k => [k, Number(saved[k]) || 0]))};
};
export const todayVerdicts = (dataDir, now = Date.now()) => verdictsOf(readState(stateFile(dataDir)), now);

// AC-15: kiểm cấu hình lúc Chạy lịch, báo đủ mọi mục còn thiếu. Link kênh sai → cảnh báo, bỏ qua link đó.
// Có kind ('product' | 'vlog', nút Test 1 luồng) → chỉ cần mục của loại đó (BR-19); 'flag' (Duyệt & Đăng) không cần kênh, từ khoá.
// FEAT-042 BR-4: video từ kênh phải có lồng tiếng nên ô lồng tiếng tắt thì không chạy. Giờ đăng chọn ở "Lịch tổng trong ngày" (FEAT-029)
export function checkTiktokConfig(cfg, kind) {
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
        (!kind || kind === 'vlog') && !channels.length && 'link kênh Douyin hợp lệ',
        (!kind || kind === 'product') && !keywords.length && 'từ khoá sản phẩm',
    ].filter(Boolean);
    const problems = [
        kind !== 'product' && cfg.dubEnabled === false && 'cần bật "Lồng tiếng Việt" trong ⚙️ Cấu hình tab Đăng TikTok',
        missing.length && `chưa có ${missing.join(', ')}`,
    ].filter(Boolean);
    if (problems.length) throw new Error(`${RUN_TEXT[kind] ?? 'Lịch đăng TikTok'}: ${problems.join('; ')}`);
    return {channels, keywords};
}

// BR-23: lướt TikTok lúc chờ; giờ lướt = giờ Trống trên "Lịch tổng trong ngày" (FEAT-029 BR-10)
export function checkHumanConfig(cfg) {
    if (!cfg.douyinHumanEnabled) return {humanOn: false, humanMinutes: null};
    return {humanOn: true, humanMinutes: parseMinutes(cfg.douyinHumanMinutes)};
}

export class TiktokScheduler {
    // thay được trong test
    io = {fetchUserPosts, fetchDetail, cachedSearch, douyinHeaders, localizeOne, uploadToTiktok, sendTelegram, humanSession, followUsers};
    running = false;
    plan = []; // {at, status, text} cho "Lịch đã lên"
    lastError = null; // lỗi gần nhất trong khung đang chạy → lý do bỏ khung
    lastCause = null; // lỗi gốc của lastError → runOnce ném lại, giữ được DouyinSessionError
    lastVerdict = null; // {result, score, reasons} nếu video vừa thử bị FLAG/SKIP (FEAT-033) hoặc NODUB (FEAT-042 BR-2)
    lastStuck = false; // video vừa thử bị kẹt (FEAT-035); sau tryPost còn true = bỏ vì kẹt đủ MAX_STUCK lần
    aff = {keywords: [], recentProductIds: []}; // từ khoá mới kèm sản phẩm, tải lại đầu mỗi lượt đăng sản phẩm (FEAT-039)
    humanSlot = null; // phiên lướt TikTok hoặc lượt follow kế tiếp (1 mục trong plan)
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
        this.flagFile = flagFile(cfg.dataDir);
        this.stateFile = stateFile(cfg.dataDir);
        this.state = this.loadState();
    }

    // BR-17: after = mốc bắt đầu khung đã chạy gần nhất, productDay = ngày gần nhất đã đăng sản phẩm,
    // humanAfter = mốc bắt đầu khung lướt đã chạy gần nhất (BR-25, chỉ có khi đã lướt), verdicts = bộ đếm theo ngày (FEAT-042 BR-16)
    loadState() {
        const saved = readState(this.stateFile);
        const humanAfter = Number(saved?.humanAfter);
        return {after: Number(saved?.after) || 0, productDay: String(saved?.productDay ?? ''), ...(humanAfter > 0 && {humanAfter}),
            ...(saved?.verdicts && {verdicts: saved.verdicts})};
    }

    countVerdict(result) {
        this.state.verdicts = verdictsOf(this.state, this.now());
        this.state.verdicts[result]++;
        this.saveState();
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
        log(TAG, '▶️ Bắt đầu lịch đăng TikTok');
        const off = onDayPlanChange(() => { // đổi bảng tổng → hiện lịch mới ngay kể cả đang đăng (BUG-007); đang ngủ thì lên lại ngay (AC-2)
            this.#day();
            this.#emitPlan();
            this.#wake?.();
        });
        try {
            this.env = await this.deps.getEnv();
            skipPast(this.cfg, ['tiktok', 'follow', this.humanOn && 'human-tiktok'], this.now(), this.rand);
            if (this.running) this.startChannelCheck();
            while (this.running) await this.#runDay();
        } catch (err) {
            if (this.running) {
                logError(TAG, err.message);
                await this.#notify(`❌ Lịch đăng TikTok dừng do lỗi\n${err.message}`);
            }
        } finally {
            off();
            this.running = false;
            clearInterval(this.channelTimer);
            this.plan = this.plan.filter(e => e.status !== 'pending');
            this.#emitPlan();
            log(TAG, '⏹️ Đã dừng lịch đăng TikTok');
        }
    }

    // T-36: mục của lịch này trong lịch ngày chung (BR-6: chỉ hôm nay) → this.plan; trả lượt đăng chưa chạy
    #day() {
        const kinds = ['tiktok', 'follow', this.humanOn && 'human-tiktok'];
        this.plan = getDayPlan(this.cfg, this.now(), this.rand).filter(e => kinds.includes(e.kind));
        return this.plan.filter(e => e.kind === 'tiktok' && e.status === 'pending');
    }

    async #runDay() {
        const now = this.now();
        const pending = this.#day();
        this.planHuman(); // mỗi vòng lấy lại phiên lướt: lượt đăng vừa rồi có thể đã qua 00:00 hoặc bảng tổng đã đổi
        if (!pending.length) { // BR-5
            log(TAG, '🌙 Hôm nay hết khung giờ đăng TikTok — chờ tới 00:00 để lên lịch ngày mới');
            await this.#sleepUntil(nextMidnight(now));
            return;
        }
        const slot = pending[0];
        log(TAG, `🗓️ Hẹn đăng TikTok lúc ${fmtTime(slot.at)} (${pending.length} lượt còn lại hôm nay)`);
        await this.#sleepUntil(slot.at);
        if (!this.running) return;
        if (this.now() < slot.at || !this.#day().includes(slot)) return; // bảng tổng vừa đổi → lên lại
        if (this.humanSlot?.at <= slot.at) return this.humanTurn(); // phiên lướt hẹn trước mà chưa chạy → lướt trước (BR-7)
        // T-37 (BR-7, BR-8): xin lượt hàng đợi chung rồi mới lấy khoá Chrome Douyin (R-5); tới lượt đã qua ngày → bỏ
        const res = await runJob('Đăng TikTok', () => this.runSlot(slot, pending.length - 1),
            {deadline: nextMidnight(slot.start), now: this.now, valid: () => this.running && this.#day().includes(slot)});
        if (res?.dropped) return; // bị bỏ khỏi lịch lúc đang xếp hàng → lên lại
        if (res?.expired) {
            logWarn(TAG, `Khung ${fmtTime(slot.start)} đã qua ngày — bỏ`);
            await this.#notify(`⏭️ Bỏ khung đăng TikTok ${fmtTime(slot.start)}\nLý do: đã qua ngày`);
        }
        const posted = res === true;
        if (!posted && !this.running) return; // Dừng giữa chừng: mục pending không hiện nữa
        slot.status = posted ? 'done' : 'skip';
        saveDayPlan();
        this.#emitPlan();
    }

    stop() {
        if (!this.running) return;
        log(TAG, `⏹️ Đang dừng ${RUN_TEXT[this.deps.kind] ?? 'lịch đăng TikTok'}...`);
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
    // FEAT-033 BR-15: FLAG/SKIP không tính lần thử, không loại key; xem đủ MAX_SEEN video thì thôi
    // FEAT-035 BR-7, BR-8: video kẹt cũng không tính lần thử, không loại key; kẹt lần MAX_STUCK thì thôi
    async tryPost(ctx, kind) {
        const excluded = new Set();
        let failed = 0, stuck = 0;
        if (kind === 'product') this.aff = await loadKeywords(this.cfg);
        for (let seen = 0; failed < TRIES && stuck < MAX_STUCK && this.running; seen++) {
            this.lastStuck = false;
            if (seen === MAX_SEEN) {
                this.lastError = `đã xem ${MAX_SEEN} video, không có video đạt`;
                this.lastCause = new Error(this.lastError);
                return null;
            }
            const pick = kind === 'vlog' ? await this.nextVlog(ctx, excluded) : await this.nextProduct(ctx, excluded);
            if (!pick) return null;
            if (await this.postDouyin(ctx, pick, kind)) return pick.aweme;
            stuck += Number(this.lastStuck);
            if (this.lastVerdict || this.lastStuck) continue;
            failed++;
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
            if (this.lastStuck) await this.#notify(`❌ Test 1 luồng dừng: video bị kẹt ${MAX_STUCK} lần\nLý do: ${this.lastError}`);
            throw this.lastCause ?? new Error('Không còn video chưa đăng');
        } finally {
            this.running = false;
        }
    }

    // FEAT-042 BR-18, BR-19: đăng một video trong hàng chờ FLAG, không chấm điểm lại. Đăng xong thì rời hàng chờ; lỗi thì ở lại kèm lý do.
    // Lịch đang chạy → gọi trên chính lịch đó; không thì main.js tạo bản tạm (kind 'flag'), chỉ "chạy" trong lượt duyệt này
    async approve(awemeId) {
        const find = () => loadQueue(this.flagFile).find(q => q.awemeId === awemeId);
        const solo = !this.running;
        this.running = true;
        try {
            await runJob('Duyệt & Đăng video FLAG', () => this.#withLock(async () => {
                if (!this.running) throw new Error('Đã dừng');
                const item = find();
                if (!item) throw new Error('Video không còn trong hàng chờ duyệt');
                this.env ??= await this.deps.getEnv();
                this.lastError = null;
                const aweme = {aweme_id: item.awemeId, create_time: item.createTime, desc: item.desc};
                if (await this.postDouyin(await this.deps.openCtx(), {secUid: item.secUid, aweme}, item.kind, {precheck: false})) return;
                throw new Error(this.lastVerdict?.reasons.join('; ') ?? this.lastError ?? 'Đã dừng');
            }));
            saveQueue(this.flagFile, loadQueue(this.flagFile).filter(q => q.awemeId !== awemeId));
        } catch (err) {
            saveQueue(this.flagFile, loadQueue(this.flagFile).map(q => (q.awemeId === awemeId ? {...q, error: err.message} : q)));
            throw err;
        } finally {
            if (solo) this.running = false;
        }
    }

    // T-38: phiên lướt TikTok hoặc lượt follow (FEAT-030) kế tiếp = mục chưa chạy sớm nhất của lịch ngày chung
    // (giờ Trống, BR-10; tắt cả hai thì plan không có mục này → null) và phát "Lịch đã lên"
    planHuman() {
        this.#day();
        const next = this.plan.find(e => e.kind !== 'tiktok' && e.status === 'pending') ?? null;
        if (next && next !== this.humanSlot) log(TAG, `🧍 Hẹn ${next.kind === 'follow' ? 'follow' : 'lướt'} TikTok lúc ${fmtTime(next.at)}`);
        this.humanSlot = next;
        this.#emitPlan();
    }

    // T-39: lướt 1 phiên qua hàng đợi chung rồi khoá Chrome Douyin (R-5). Quá giờ hẹn vẫn lướt khi tới lượt (BR-7),
    // qua ngày thì bỏ (BR-8); dài theo "phút/phiên" (Q-9). Lỗi chỉ ghi log, không làm dừng lịch đăng (BR-25)
    async humanTurn() {
        const slot = this.humanSlot;
        this.#day();
        if (!this.plan.includes(slot) || slot.status !== 'pending') return this.planHuman(); // giờ này vừa đổi trên bảng tổng
        if (slot.kind === 'follow') return this.followTurn(slot);
        const res = await runJob('Lướt TikTok', () => this.#withLock(async () => {
            if (!this.running) return null;
            const [lo, hi] = this.humanMinutes;
            const until = this.now() + (lo + this.rand() * (hi - lo)) * 60_000;
            try {
                await this.io.humanSession(await this.deps.openCtx(), 'tiktok', until, () => this.running,
                    Number(this.cfg.douyinHumanLikeRate) || 0);
                return 'done';
            } catch (err) {
                logWarn(TAG, `Phiên lướt TikTok lỗi: ${err.message}`);
                return 'skip';
            }
        }), {deadline: nextMidnight(slot.start), now: this.now});
        if (!this.running) return; // Dừng giữa phiên: mục pending không hiện nữa
        if (res?.expired) logWarn(TAG, `Bỏ phiên lướt TikTok hẹn ${fmtTime(slot.at)}: đã qua ngày`);
        slot.status = res?.expired ? 'skip' : res;
        saveDayPlan();
        this.planHuman();
    }

    // FEAT-030 T-21: 1 lượt follow qua hàng đợi chung rồi khoá Chrome Douyin. Bỏ tích lúc đang chờ thì không chạy (BR-9);
    // ghi 'done' trước khi chạy để tắt/bật ô tích giữa lượt không bốc thêm lượt (D-5). Lỗi không làm dừng lịch đăng
    async followTurn(slot) {
        const planned = () => this.#day() && this.plan.includes(slot);
        const res = await runJob(FOLLOW_TEXT, () => this.#withLock(async () => {
            if (!this.running || !planned()) return;
            slot.status = 'done';
            saveDayPlan();
            try {
                const {reason} = await this.io.followUsers(await this.deps.openCtx(), this.cfg,
                    {notify: text => this.#notify(text), isRunning: () => this.running, rand: this.rand});
                if (reason) slot.status = 'skip';
            } catch (err) {
                slot.status = 'skip';
                if (!this.running) return;
                logWarn(TAG, `Lượt follow TikTok lỗi: ${err.message}`);
                await this.#notify(`❌ Lượt Follow TikTok lỗi\n${err.message}`);
            }
        }), {deadline: nextMidnight(slot.start), now: this.now, valid: planned});
        if (res?.expired) {
            slot.status = 'skip';
            logWarn(TAG, `Bỏ lượt follow TikTok hẹn ${fmtTime(slot.at)}: đã qua ngày`);
        }
        saveDayPlan();
        if (this.running) this.planHuman();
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
    // hết từ khoá → null. Tìm lỗi → loại từ khoá khỏi lượt.
    // FEAT-039 BR-12: thử hết từ khoá mới rồi mới tới từ khoá mặc định; video của từ khoá mới có thêm aff
    async nextProduct(ctx, excluded = new Set()) {
        const fresh = new Map(this.aff.keywords.map(k => [k.keyword, k]));
        const usable = list => shuffle(list.filter(k => !excluded.has(k)), this.rand);
        for (const keyword of [...usable([...fresh.keys()]), ...usable(this.keywords.filter(k => !fresh.has(k)))]) {
            if (!this.running) return null;
            try {
                const list = await this.io.cachedSearch(ctx, {keyword}, PRODUCT_SEARCH_MAX, this.#crawlOpts());
                const v = list.find(a => !this.#known(a.aweme_id));
                if (v) return {key: keyword, secUid: v.author?.sec_uid || '-', aweme: v, ...(fresh.has(keyword) && {aff: fresh.get(keyword)})};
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

    // Ghi "processing" trước khi tải → Việt hoá → đăng TikTok → ghi posted/failed
    // FEAT-042 BR-1, BR-3: video từ kênh không có lồng tiếng → lastVerdict NODUB, tryPost lấy video khác. precheck: false = lượt duyệt FLAG
    async postDouyin(ctx, {secUid, aweme, aff}, kind, {precheck = true} = {}) {
        const id = String(aweme.aweme_id);
        this.store.add(secUid, aweme, 'processing');
        this.ids.add(id, 'Douyin');
        let res = null, ok = false, step = STEP_PICK;
        const showStep = (n, status = 'running') => {
            step = Math.max(step, n);
            bus.emit('tiktokStep', {id, step, status});
        };
        showStep(STEP_PICK);
        this.lastVerdict = null;
        try {
            // FEAT-035 BR-9: chỉ canh kẹt phần lấy thông tin → tải → Việt hoá, không canh bước đăng
            res = await this.#watch(async watched => {
                // điền luôn vào aweme: video từ hàng chờ chỉ có mã + giờ, nút Test 1 luồng cần cả mô tả
                if (!aweme.video) Object.assign(aweme, await this.io.fetchDetail(ctx, {awemeId: id}, {dataDir: this.cfg.dataDir}));
                const headers = await this.io.douyinHeaders(ctx);
                if (!watched.isRunning()) throw new Error('Đã dừng');
                return this.io.localizeOne(ctx, this.env, aweme, {quality: '720', headers, dataDir: this.cfg.dataDir, cfg: this.cfg,
                    precheck, style: kind, followText: this.cfg.douyinFollowText, ...watched,
                    onProgress: text => {
                        watched.onProgress(text);
                        if (watched.isRunning() && stepOf(text) > step) showStep(stepOf(text));
                    }});
            });
            this.lastVerdict = res.verdict ?? null;
            if (!this.lastVerdict && kind === 'vlog' && res.dubbed !== true) {
                this.lastVerdict = {result: 'NODUB', reasons: [`Không có lồng tiếng: ${res.error ?? 'không đọc được câu nào'}`]};
                logWarn(TAG, `Bỏ video ${id}: ${this.lastVerdict.reasons[0]} — không đăng TikTok`);
            }
            const judged = this.lastVerdict || res.output;
            if (judged && precheck && !this.deps.kind) this.countVerdict(this.lastVerdict?.result ?? 'PASS'); // nút Test, lượt duyệt không tính
            if (!this.lastVerdict) {
                if (!res.output) throw new Error(res.error ?? 'Không render được video');
                if (!this.running) throw new Error('Đã dừng');
                showStep(STEP_POST);
                await this.io.uploadToTiktok(ctx, res.output, this.cfg.douyinCaption || this.cfg.caption || '');
                noteAuth(AUTH_KEY);
                ok = true;
            }
        } catch (err) {
            noteAuth(AUTH_KEY, err);
            if (this.running) {
                this.lastError = `${id}: ${err.message}`;
                this.lastCause = err;
                this.lastStuck = !!err.stuck;
                logError(TAG, `Đăng TikTok lỗi ${this.lastError}`);
            }
        } finally {
            this.child = null;
            for (const f of [res?.file, res?.output]) if (f) fs.rmSync(f, {force: true});
            if (res?.file) fs.rmSync(res.file.replace(/\.[^.\\/]+$/, '') + '.captions.json', {force: true});
        }
        showStep(step, ok ? 'ok' : 'error');
        this.store.add(secUid, aweme, ok ? 'posted' : 'failed');
        const productText = await this.#useProduct(aff, id, ok);
        if (ok) {
            logOk(TAG, `✅ Đã đăng TikTok ${id}`);
            await this.#notify(`✅ Đăng TikTok thành công (${KIND_TEXT[kind]})\nID video: ${id}${productText}`);
        } else if (this.lastVerdict?.result === 'FLAG') { // BR-14: SKIP chỉ ghi log (localizeOne)
            const {score, reasons} = this.lastVerdict;
            addFlagged(this.flagFile, {secUid, awemeId: id, createTime: Number(aweme.create_time) || 0, kind, desc: aweme.desc ?? '',
                score, reasons, at: this.now()});
            await this.#notify(`🚩 Video cần xem lại, không đăng (${KIND_TEXT[kind]})\nhttps://www.douyin.com/video/${id}\nLý do: ${res.error}`
                + '\nDuyệt trong app: tab Đăng TikTok → Hàng chờ duyệt');
        }
        return ok;
    }

    // FEAT-039: video của từ khoá mới (aff) → chọn sản phẩm, ghi nhận lên admin-service, trả đoạn thêm vào tin Telegram.
    // Từ khoá mặc định, từ khoá hết sản phẩm hoặc video bị FLAG/SKIP → chuỗi rỗng
    async #useProduct(aff, videoId, ok) {
        const product = aff && !this.lastVerdict && pickProduct(aff, this.aff.recentProductIds);
        if (!product) return '';
        await reportUsage(this.cfg, {keyword: aff.keyword, videoId, productId: product.id, result: ok ? 'POSTED' : 'FAILED'});
        return `\nSản phẩm: ${product.name}\n${product.link}`;
    }

    // FEAT-035 BR-6: chạy fn({isRunning, onChild, onProgress}); STUCK_MS liền không có log DOUYIN/SUB hay tiến độ mới
    // → kill tiến trình con và ném lỗi có stuck = true. Lượt đã bỏ về muộn không đụng tới lượt sau
    async #watch(fn) {
        const kill = this.deps.kill ?? (p => p.kill());
        let ended = false, timer, expire, last = 'lấy thông tin video', progress, logged;
        const isRunning = () => !ended && this.running;
        const touch = text => {
            last = text;
            clearTimeout(timer);
            timer = setTimeout(expire, STUCK_MS);
        };
        const onLog = ({msg}) => {
            const m = /^\[[^\]]*\] \[(?:DOUYIN|SUB)\] (.*)/s.exec(msg);
            if (m) touch(m[1]);
        };
        const onProgress = text => {
            if (ended || text === progress) return;
            progress = text;
            // BR-5: 1 dòng log khi sang bước mới (bỏ mọi con số) hoặc qua mốc 25%
            const mark = `${text.replace(/\d+/g, '')}${Math.floor((/(\d+)%/.exec(text)?.[1] ?? 0) / 25)}`;
            if (mark !== logged) log(TAG, `⏳ ${text}`);
            logged = mark;
            touch(text);
        };
        const onChild = p => {
            if (isRunning()) this.child = p;
            else if (p) kill(p);
        };
        const stuck = new Promise((_, reject) => {
            expire = () => {
                ended = true;
                if (this.child) kill(this.child);
                reject(Object.assign(new Error(`Kẹt ${STUCK_MS / 60_000} phút không có tiến độ mới, bước cuối: ${last}`), {stuck: true}));
            };
        });
        bus.on('log', onLog);
        touch(last);
        try {
            return await Promise.race([fn({isRunning, onChild, onProgress}), stuck]);
        } finally {
            ended = true;
            clearTimeout(timer);
            bus.off('log', onLog);
        }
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
        bus.emit('douyinPlan', this.plan.map(e => (e.kind === 'tiktok'
            ? {at: e.at, status: e.status, text: PLAN_TEXT}
            : {at: e.at, status: e.status, text: e.kind === 'follow' ? FOLLOW_TEXT : HUMAN_TEXT, human: true})));
    }

    async #notify(text) {
        try {
            await this.io.sendTelegram(this.cfg, text);
        } catch (err) {
            logWarn('TELEGRAM', err.message);
        }
    }

    // Ngủ từng đoạn ≤ 1 phút (máy ngủ dậy không lệch giờ hẹn), stop() đánh thức ngay. Tới mốc lướt thì lướt tại đây (D-16)
    // Lịch ngày đổi (AC-2) thì thôi chờ để #runDay lấy lại lượt sớm nhất
    async #sleepUntil(at) {
        const v = dayPlanVersion();
        while (this.running && this.now() < at && dayPlanVersion() === v) {
            if (this.humanSlot && this.now() >= this.humanSlot.at) await this.humanTurn();
            if (!this.running || dayPlanVersion() !== v) return;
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
