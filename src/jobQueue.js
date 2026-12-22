// FEAT-029 BUG-01 (BR-7, BR-8, D-1): hàng đợi việc chung của tiến trình main — đăng video, đăng group, đăng TikTok,
// comment, lướt chạy lần lượt theo thứ tự xin lượt, không bao giờ hai việc cùng lúc.
import {log} from './logger.js';

let tail = Promise.resolve();
let waiting = 0;
export const jobState = {busy: false, label: ''};

// Tới lượt mà now() >= deadline (00:00 sau ngày hẹn) → {expired: true}, không chạy fn.
// Tới lượt mà valid() sai (việc bị bỏ khỏi lịch lúc đang xếp hàng, BR-13) → {dropped: true}, không chạy fn.
// Lỗi trong fn vẫn nhả lượt (finally) rồi ném lại cho nơi gọi.
export function runJob(label, fn, {deadline = Infinity, now = Date.now, valid = () => true} = {}) {
    if (jobState.busy || waiting) log('QUEUE', `⏳ ${label}: chờ ${jobState.label || 'việc trước'} xong`);
    waiting++;
    const run = tail.then(async () => {
        waiting--;
        if (now() >= deadline) return {expired: true};
        if (!valid()) {
            log('QUEUE', `⏭️ ${label}: không còn trong lịch — không chạy`);
            return {dropped: true};
        }
        Object.assign(jobState, {busy: true, label});
        try {
            return await fn();
        } finally {
            Object.assign(jobState, {busy: false, label: ''});
        }
    });
    tail = run.catch(() => {});
    return run;
}
