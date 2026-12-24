// FEAT-029 BUG-01 (D-3): lịch trong ngày dựng một chỗ cho cả 3 bộ lịch, từ bảng "Lịch tổng trong ngày" (dayHours).
// Lưu <dataDir>/dayplan.json để mở lại app trong ngày vẫn giữ giờ đã hẹn và trạng thái từng mục.
import fs from 'fs';
import path from 'path';
import {log, logWarn} from './logger.js';
import dayOverview from './dayOverview.cjs';
import {parseCount} from './fbComment.js';

const {DAY_JOBS, allowedHours, formatDayHours, legacyHours} = dayOverview;
const HOUR_MS = 3600_000;
const GAP_MS = 30 * 60_000; // BR-9: giờ bắt đầu cách việc ưu tiên trước ≥ 30 phút

export const isPriority = e => !!DAY_JOBS[e.kind];
const hourOf = e => new Date(e.start).getHours();

// BR-10: loại lướt đang bật
export const humanKinds = cfg => [
    cfg.humanEnabled && (cfg.humanFacebook || cfg.humanXhs) && 'human-fb',
    cfg.douyinHumanEnabled && 'human-tiktok',
].filter(Boolean);

// T-24, T-25: các giờ còn lại hôm nay (BR-4). Việc ưu tiên: phút ngẫu nhiên trong [max(giờ, trước + 30 phút, now), giờ:59];
// giờ Trống: 1 phiên lướt loại ngẫu nhiên. keep = mục giữ nguyên (làm mốc "trước").
// BUG-007: giờ có mục đã chạy vẫn nhận việc vừa đổi (khác loại đã chạy); còn mục chưa chạy hoặc đổi sang Trống thì không thêm.
export function planToday(hours, kinds, now, rand = Math.random, keep = []) {
    const first = new Date(now).getHours();
    const out = keep.filter(e => hourOf(e) < first);
    let prev = Math.max(-Infinity, ...out.filter(isPriority).map(e => e.at));
    for (let h = first; h < 24; h++) {
        const old = keep.filter(e => hourOf(e) === h);
        out.push(...old);
        prev = Math.max(prev, ...old.filter(isPriority).map(e => e.at));
        let kind = hours[h];
        if (old.length && (!kind || old.some(e => e.status === 'pending' || e.kind === kind))) continue;
        const start = new Date(now).setHours(h, 0, 0, 0);
        const last = start + HOUR_MS - 60_000;
        let from = Math.max(start, now);
        if (kind) {
            const spaced = Math.max(from, prev + GAP_MS);
            from = old.length ? Math.max(from, Math.min(spaced, last)) : spaced; // việc vừa đổi không tràn khỏi giờ của nó
        } else if (kinds.length) kind = kinds[Math.floor(rand() * kinds.length)];
        else continue;
        const at = from + Math.floor(rand() * Math.max(0, last - from));
        if (DAY_JOBS[kind]) prev = at;
        out.push({kind, start, end: start + HOUR_MS, at, status: 'pending'});
    }
    return out;
}

// ---------- FEAT-030: lượt Follow TikTok, app tự bốc giờ trong các giờ Trống ----------
const FOLLOW_HOURS = '08:00-23:00';
const FOLLOW_TURNS = [1, 2];
const TIME = '([01]?\\d|2[0-4])(:[0-5]\\d)?';
const HOUR_RANGE = new RegExp(`^${TIME}\\s*-\\s*${TIME}$`);

// BR-9, BR-10: các giờ được phép follow; null = ô tích tắt. Khoảng giờ sai / trống → 08:00-23:00
export function followWindow(cfg) {
    if (!cfg.tiktokFollowEnabled) return null;
    const text = String(cfg.tiktokFollowHours ?? '');
    const parts = text.split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
    const hours = parts.every(p => HOUR_RANGE.test(p)) ? legacyHours(text) : [];
    return hours.length ? hours : legacyHours(FOLLOW_HOURS);
}

// Bốc tối đa need giờ khác nhau từ giờ hiện tại: trong window, Trống, chưa có mục đã chạy hay lượt follow khác
export function pickFollowHours(hours, window, keep, need, now, rand = Math.random) {
    const first = new Date(now).getHours();
    const used = new Set(keep.filter(e => e.status !== 'pending' || e.kind === 'follow').map(hourOf));
    const free = window.filter(h => h >= first && !hours[h] && !used.has(h));
    const out = [];
    while (out.length < need && free.length) out.push(free.splice(Math.floor(rand() * free.length), 1)[0]);
    return out;
}

// BR-3: số lượt của ngày, bốc đúng một lần; saved = {day, turns} đã lưu
export function followTurns(cfg, day, saved, rand = Math.random) {
    if (saved?.day === day && Number.isInteger(saved.turns)) return saved;
    const [lo, hi] = parseCount(cfg.tiktokFollowTurns, FOLLOW_TURNS);
    return {day, turns: lo + Math.floor(rand() * (hi - lo + 1))};
}

let state = null; // {file, key, entries, follow, dropped} — mọi bộ lịch dùng chung đúng các object này; dropped chỉ ở bộ nhớ
let live = null;  // cấu hình mới nhất (main gọi setDayConfig khi lưu) → bộ lịch giữ cfg cũ vẫn ra cùng một lịch

let version = 0;  // tăng khi bảng tổng / loại lướt đổi → bộ lịch đang ngủ thôi chờ, lấy lại lượt sớm nhất (AC-2)
let sig = null;
const listeners = new Set();

export const dayPlanVersion = () => version;

// Đăng ký đánh thức khi lịch ngày đổi; trả hàm huỷ đăng ký
export function onDayPlanChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

// Lưu cấu hình (main) → bộ lịch dùng cấu hình này; bảng tổng / loại lướt / giờ follow đổi thì đánh thức bộ lịch, trả true
const sigOf = cfg => JSON.stringify([formatDayHours(allowedHours(cfg)), humanKinds(cfg), followWindow(cfg)]);

export function setDayConfig(cfg) {
    live = cfg;
    if (!cfg) { // null: bỏ cấu hình đã nhận (test)
        sig = null;
        return false;
    }
    const s = sigOf(cfg);
    if (s === sig) return false;
    sig = s;
    version++;
    [...listeners].forEach(fn => fn());
    return true;
}

// T-26: lịch hôm nay; đổi ngày / dayHours / loại lướt thì dựng lại từ now, giữ mục đã chạy và mục vẫn đúng cấu hình mới
export function getDayPlan(cfg, now = Date.now(), rand = Math.random) {
    const c = live ?? cfg;
    sig ??= sigOf(c); // mốc so sánh cho lần lưu cấu hình đầu tiên
    const hours = allowedHours(c);
    const kinds = humanKinds(c);
    const window = followWindow(c);
    const day = new Date(now).toLocaleDateString('sv-SE');
    const key = JSON.stringify([day, formatDayHours(hours), kinds, ...(window ? [window] : [])]);
    const file = path.join(c.dataDir, 'dayplan.json');
    if (state?.file === file && state.key === key) return state.entries;
    let saved = null;
    if (state?.file !== file) {
        try {
            saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch { /* chưa có / hỏng → dựng mới */ }
        if (saved?.key === key && Array.isArray(saved.entries)) {
            state = {file, key, entries: saved.entries, follow: saved.follow};
            return state.entries;
        }
    }
    const today = new Date(now).setHours(0, 0, 0, 0);
    const free = e => (e.kind === 'follow' ? !!window?.includes(hourOf(e)) : kinds.includes(e.kind)); // mục giờ Trống còn được phép
    const valid = e => e.start >= today && (e.status !== 'pending'
        || (isPriority(e) ? hours[hourOf(e)] === e.kind : !hours[hourOf(e)] && free(e)));
    const old = state?.file === file ? state : saved;
    // BUG-007: đổi việc rồi đổi lại trong giờ → lấy lại đúng mục cũ, vì nó có thể đang chạy dở (hẹn mục mới là đăng hai lần)
    const back = (old?.dropped ?? []).filter(e => e.start >= today && e.end > now && hours[hourOf(e)] === e.kind);
    let keep = [...(old?.entries ?? []).filter(valid), ...back];
    const dropped = [...(old?.entries ?? []), ...(old?.dropped ?? [])].filter(e => isPriority(e) && e.end > now && !keep.includes(e));
    let slots = hours;
    let follow = old?.follow; // ô tích tắt vẫn nhớ số lượt đã bốc → bật lại không bốc thêm (BR-3)
    if (window) {
        follow = followTurns(c, day, follow, rand);
        const need = follow.turns - keep.filter(e => e.kind === 'follow').length;
        const picked = pickFollowHours(hours, window, keep, need, now, rand);
        keep = keep.filter(e => e.status !== 'pending' || !picked.includes(hourOf(e))); // phiên lướt nhường giờ cho follow
        slots = hours.map((kind, h) => (picked.includes(h) ? 'follow' : kind));
    }
    state = {file, key, entries: planToday(slots, kinds, now, rand, keep).sort((a, b) => a.at - b.at), follow, dropped};
    saveDayPlan();
    return state.entries;
}

// Gọi lúc bộ lịch Bắt đầu, hoặc với loại việc vừa bật khi "Cập nhật lịch": lượt chưa chạy của giờ đã hết (tab khác / lần mở app trước dựng lịch) → bỏ, không chạy bù (BR-4).
// Bộ lịch đang chạy mà trễ vì việc khác thì không qua đây → vẫn chạy khi rảnh (BR-7)
export function skipPast(cfg, kinds, now = Date.now(), rand = Math.random) {
    const past = getDayPlan(cfg, now, rand).filter(e => kinds.includes(e.kind) && e.status === 'pending' && e.end <= now);
    if (!past.length) return;
    for (const e of past) e.status = 'skip';
    saveDayPlan();
    log('PLAN', `⏭️ Bỏ ${past.length} lượt của giờ đã qua: ${past.map(e => `${hourOf(e)}h`).join(', ')}`);
}

// Ghi trạng thái mục (bộ lịch đổi e.status rồi gọi); ghi file tạm rồi đổi tên → tắt giữa chừng không hỏng file
export function saveDayPlan() {
    if (!state) return;
    try {
        fs.mkdirSync(path.dirname(state.file), {recursive: true});
        fs.writeFileSync(`${state.file}.tmp`, JSON.stringify({key: state.key, entries: state.entries, follow: state.follow}));
        fs.renameSync(`${state.file}.tmp`, state.file);
    } catch (err) {
        logWarn('PLAN', `Không lưu được lịch ngày: ${err.message}`);
    }
}
