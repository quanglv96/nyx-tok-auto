// FEAT-029 BUG-01: "Lịch tổng trong ngày" — mỗi giờ 0..23 tối đa 1 việc ưu tiên, lưu ở khoá cấu hình dayHours
// dạng "8=post,9=tiktok" (giờ không ghi = Trống). CommonJS để renderer require và module ESM import được.
const DAY_JOBS = {post: 'Đăng video', group: 'Đăng group', tiktok: 'Đăng TikTok', comment: 'Gắn link aff'};
// BR-3: cấu hình cũ trùng giờ → giữ theo thứ tự này
const LEGACY_KEYS = [['post', 'scheduleTimes'], ['group', 'fbGroupTimes'], ['tiktok', 'douyinTimes'], ['comment', 'fbCommentTimes']];

// Khung giờ cũ ("05:00-06:00, 07:30-09:00") → các giờ được tick (như lưới giờ cũ)
function legacyHours(text) {
    const ranges = String(text ?? '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean).map(part => part.split('-').map(t => {
        const [h, m] = t.split(':').map(Number);
        return h * 60 + (m || 0);
    })).filter(r => r.every(Number.isFinite)).map(([a, b = a]) => [a, b < a ? b + 1440 : b]);
    const hit = x => ranges.some(([a, b]) => (a === b ? Math.floor(a / 60) * 60 === x : a <= x && x < b));
    return Array.from({length: 24}, (_, h) => h).filter(h => hit(h * 60) || hit(h * 60 + 1440));
}

// T-19: cfg → mảng 24 ('post' | 'group' | 'tiktok' | 'comment' | ''). Chưa có dayHours → chuyển từ 4 khoá giờ cũ
function parseDayHours(cfg) {
    const hours = Array(24).fill('');
    const text = String(cfg.dayHours ?? '').trim();
    if (text) {
        for (const part of text.split(',')) {
            const [h, kind] = part.split('=').map(s => s.trim());
            if (/^\d{1,2}$/.test(h) && +h < 24 && DAY_JOBS[kind]) hours[+h] = kind;
        }
        return hours;
    }
    for (const [kind, key] of LEGACY_KEYS) {
        for (const h of legacyHours(cfg[key])) hours[h] ||= kind;
    }
    return hours;
}

// T-49 (BR-13, BR-14): khoá ô tích của từng việc; thiếu khoá = được phép. Chỉ lọc lúc đọc, dayHours giữ lựa chọn gốc
const JOB_KEYS = {post: 'jobPost', tiktok: 'jobTiktok', group: 'jobGroup', comment: 'fbCommentEnabled'};
const jobAllowed = (cfg, kind) => cfg[JOB_KEYS[kind]] !== false;
const allowedHours = cfg => parseDayHours(cfg).map(kind => (jobAllowed(cfg, kind) ? kind : ''));

// T-20: mảng 24 → "8=post,9=tiktok", bỏ giờ Trống
const formatDayHours = hours => hours.map((kind, h) => (kind ? `${h}=${kind}` : '')).filter(Boolean).join(',');

// T-40 (BR-12): nội dung 24 ô lịch. entries: mục {at, status, text} của "Lịch đã lên"; mục khác ngày với now bị bỏ
function dayCells(hours, entries, now) {
    const today = new Date(now).toDateString();
    const hourNow = new Date(now).getHours();
    const items = entries.filter(e => new Date(e.at).toDateString() === today).sort((a, b) => a.at - b.at);
    return hours.map((kind, h) => ({
        kind,
        items: items.filter(e => new Date(e.at).getHours() === h),
        current: h === hourNow,
        past: h < hourNow,
    }));
}

// FEAT-042 BR-8: giờ chưa qua có việc mà lịch của tab chưa chạy → [{hour, kind, tab}]. lanes: {video, group, tiktok} đang chạy
const VIDEO_TAB = ['video', 'Video FB & TikTok'];
const JOB_TABS = {post: VIDEO_TAB, comment: VIDEO_TAB, group: ['group', 'Đăng group Facebook'], tiktok: ['tiktok', 'Đăng TikTok']};
const idleHours = (hours, lanes, hourNow) => hours.flatMap((kind, hour) =>
    (kind && hour >= hourNow && !lanes[JOB_TABS[kind][0]] ? [{hour, kind, tab: JOB_TABS[kind][1]}] : []));

module.exports = {idleHours, DAY_JOBS, LEGACY_KEYS, JOB_KEYS, legacyHours, jobAllowed, allowedHours, parseDayHours, formatDayHours, dayCells};
