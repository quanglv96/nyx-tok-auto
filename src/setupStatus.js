// FEAT-042: checklist cài đặt 4 bước (BR-21) và nội dung Copy chẩn đoán (BR-26)
import fs from 'fs';
import dayOverview from './dayOverview.cjs';
import {checkTiktokConfig} from './tiktokSchedule.js';
import {checkGroupConfig} from './fbGroupPost.js';
import {maskSecrets} from './crawlers/douyin.js';

const TABS = {video: 'Video FB & TikTok', tiktok: 'Đăng TikTok', group: 'Đăng group Facebook'};

const problemOf = check => {
    try {
        check();
        return '';
    } catch (err) {
        return err.message;
    }
};

// Chỉ xét việc đang được tích. profiles: {video, tiktok, group} → thư mục Chrome profile, đã có = đã mở để đăng nhập
// → [{name, missing: [mục còn thiếu]}], missing trống = bước đã xong
export function setupStatus(cfg, {envOk, profiles, exists = fs.existsSync}) {
    const on = kind => dayOverview.jobAllowed(cfg, kind);
    const used = {video: on('post') || on('comment'), tiktok: on('tiktok'), group: on('group')};
    const hasSource = (cfg.pinterestEnabled && cfg.searchUrls) || (cfg.xhsEnabled && cfg.xhsUrls);
    const planned = dayOverview.allowedHours(cfg).some(Boolean) || (on('post') && !cfg.scheduleEnabled);
    const steps = {
        'Môi trường': [!envOk && 'môi trường chưa sẵn sàng'],
        'Đăng nhập': Object.keys(TABS).map(tab => used[tab] && !exists(profiles[tab]) && `Mở Chrome đăng nhập cho tab ${TABS[tab]}`),
        'Cấu hình tối thiểu': [
            on('post') && !hasSource && 'URL nguồn crawl (tab Video FB & TikTok)',
            on('post') && !cfg.tiktokEnabled && !cfg.fbEnabled && 'nơi đăng: TikTok hoặc Facebook (tab Video FB & TikTok)',
            on('comment') && !cfg.fbProfileUrl && 'link trang reels để gắn link aff',
            used.tiktok && problemOf(() => checkTiktokConfig(cfg)),
            used.group && problemOf(() => checkGroupConfig(cfg)),
        ],
        'Lên lịch': [!planned && 'chọn việc cho ít nhất 1 giờ ở tab Lịch tổng trong ngày'],
    };
    return Object.entries(steps).map(([name, missing]) => ({name, missing: missing.filter(Boolean)}));
}

export function diagnostics({version, system, error, cfg}) {
    const text = maskSecrets(`NTT Auto v${version}\n${system}\nLỗi môi trường: ${error || 'không có'}`)
        .replace(/((?:key|token|secret|password)\w*["']?\s*[=:]\s*["']?)[^\s"'&,;]+/gi, '$1***');
    return [cfg.telegramToken, cfg.affApiKey, cfg.translateKey, cfg.tunnelToken].filter(Boolean).reduce((t, s) => t.replaceAll(s, '***'), text);
}
