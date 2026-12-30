import {app} from 'electron';
import fs from 'fs';
import path from 'path';

// userData/config.json chỉ giữ dataDir; mọi cấu hình khác nằm ở <dataDir>/.env
const pointerFile = () => path.join(app.getPath('userData'), 'config.json');
const envFile = dataDir => path.join(dataDir, '.env');
const envKey = k => k.replace(/[A-Z]/g, '_$&').toUpperCase(); // videosPerUrl → VIDEOS_PER_URL

const defaults = () => ({
    dataDir: path.join(app.getPath('documents'), 'NTT Auto'),
    pinterestEnabled: true,
    searchUrls: 'https://www.pinterest.com/search/videos/?q=mèo+cute&rs=content_type_filter&filter_location=1\nhttps://www.pinterest.com/search/pins/?q=m%C3%A8o+h%C3%A0i%20h%C6%B0%E1%BB%9Bc&rs=typed', // URL Pinterest (giữ tên cũ để không mất cấu hình)
    xhsEnabled: true,
    xhsUrls: '',           // URL Xiaohongshu / RedNote, mỗi dòng 1 URL
    chromePath: '',        // trống = tự tìm chrome.exe
    chromeProfileDir: '',  // trống = <dataDir>/chrome-profile
    caption: '#meo #cute #fyp',
    tiktokEnabled: true,   // tắt để test riêng Facebook
    fbEnabled: true,       // đăng thước phim Facebook (sau TikTok nếu bật, dù TikTok lỗi)
    fbHashtags: '',        // trống = dùng hashtag trong caption
    videosPerUrl: 3,
    delayMinutes: 15,
    maxScrolls: 20,
    autoStart: true,       // khởi động cùng Windows
    autoRun: false,        // mở app là tự bấm Bắt đầu tab Đăng video
    fbGroupAutoRun: false, // mở app là tự bấm Bắt đầu tab Đăng group
    // FEAT-029: việc ưu tiên từng giờ trên "Lịch tổng trong ngày" ("8=post,9=tiktok"); trống = chuyển từ 4 khoá giờ cũ
    dayHours: '',
    // BUG-03: việc được phép chạy; false = giờ của việc đó coi như Trống (comment dùng fbCommentEnabled).
    // Lần đầu chỉ tích Đăng video, sau đó theo file cấu hình (PMO #86)
    jobPost: true,
    jobGroup: false,
    jobTiktok: false,
    scheduleEnabled: true,
    scheduleTimes: '05:00-06:00, 12:00-13:00, 20:00-21:00', // tick theo giờ trên UI, mỗi khung 1 video
    humanEnabled: true,    // lúc chờ thỉnh thoảng lướt Facebook/Xiaohongshu như người thật (src/human.js)
    humanFacebook: true,   // được lướt Facebook
    humanXhs: false,       // được lướt Xiaohongshu (RedNote)
    humanLikeRate: 10,     // % video/post được like, tối đa 3 like / phiên
    humanTimes: '08:00-09:00, 11:00-12:00, 15:00-16:00, 21:00-22:00', // tick theo giờ trên UI, mỗi khung 1 phiên
    humanMinutes: '3-12',  // thời lượng mỗi phiên (phút)
    // Comment link affiliate (link.update) vào reels của page (src/fbComment.js)
    fbCommentEnabled: false,
    fbProfileUrl: 'https://www.facebook.com/profile.php?id=61595255017435&sk=reels_tab',
    fbCommentCount: '2-5',  // số reel mỗi lượt (random trong khoảng)
    fbCommentTemplate: '{name} 👉 {link}',
    fbCommentMaxScrolls: 3,
    fbCommentTimes: '10:00-11:00, 19:00-20:00', // tick theo giờ trên UI, mỗi khung 1 lượt
    // Lấy link aff từ admin-service (FEAT-019); trống = crawl Beacons như cũ
    affApiUrl: '',          // gốc API admin-service gồm /api, vd https://admin.xvibe.me/api/admin (qua Kong)
    affApiKey: '',          // X-API-Key (AFF_API_KEY của admin-service)
    tunnelToken: '',        // token Cloudflare tunnel để admin báo có việc ngay (src/affTunnel.js); trống = chỉ hỏi việc mỗi 30 giây
    tunnelPort: 7861,       // cổng trên máy, trùng cổng của path ntt-auto trên trang Cloudflare
    affCategory: 'meo',     // mã loại nội dung
    affMarketplace: 'SHOPEE', // SHOPEE | TIKTOK_SHOP | trống = mọi sàn
    // Xử lý video bằng ffmpeg — các tuỳ chọn kết hợp tự do (xem src/transform.js)
    tfRandom: true,        // mỗi video random ≥1 hiệu ứng trong các ô đã tick (không tick = tất cả)
    tfRotate: false,
    tfColor: false,
    tfFps: false,
    tfAudio: false,
    tfPip: false,          // reaction đè góc trên phải — kết hợp được với mọi tuỳ chọn khác
    reactionPath: '',      // PiP: file reaction hoặc thư mục (chọn ngẫu nhiên)
    subCover: true,        // dò sub tiếng Trung in cứng (OCR cả video) → có thì che bằng kính mờ, không có thì bỏ qua (subswap/)
    // Lồng tiếng Việt hóa Douyin (subswap/dub.py)
    dubEnabled: true,
    dubEngine: 'vieneu',   // vieneu (local) | edge (edge-tts, cần mạng)
    dubVoice: 'Mai Anh',   // giọng preset VieNeu
    dubEdgeVoice: 'vi-VN-HoaiMyNeural',
    dubSpeed: 1.0,         // 0.7–1.5
    dubClarity: 'clear',   // natural | clear | very_clear (tròn vành rõ chữ)
    dubBgVolume: 15,       // % âm lượng audio gốc làm nền
    // Server dịch phụ đề (ai-integration-service); trống = lấy từ biến môi trường / subswap/config.yaml
    translateUrl: '',
    translateKey: '',      // X-KEY, gửi ở header X-Internal-Key
    telegramToken: '',
    telegramAdmin: '',     // chat id hoặc username (admin phải /start bot trước)
    // Đăng bài kèm ảnh vào group Facebook theo khung giờ (src/fbGroupPost.js, Chrome profile <dataDir>/fbgroup-profile)
    fbGroupTimes: '',      // tick theo giờ trên UI, mỗi khung 1 lượt
    fbGroupUrls: '',       // URL group, mỗi dòng 1 URL (mỗi lượt tối đa 10 group đầu)
    fbGroupPageUrl: '',    // link quản trị Page để chuyển sang Page trước khi đăng
    fbGroupTextFile: '',   // file .txt nội dung bài
    fbGroupImageDir: '',   // thư mục ảnh (jpg/jpeg/png/webp)
    // Lịch đăng TikTok bằng video Douyin (src/tiktokSchedule.js): sản phẩm theo từ khoá + vlog từ kênh, Chrome profile <dataDir>/douyin-profile
    douyinAutoRun: false,  // mở app là tự bấm Chạy lịch tab Đăng TikTok
    douyinTimes: '',       // tick theo giờ trên UI, mỗi khung 1 video
    douyinCaption: '',     // trống = dùng caption
    douyinFollowText: '',  // câu kêu gọi follow chèn vào quãng nghỉ của lồng tiếng (FEAT-025); trống = không chèn
    douyinChannels: '',    // link kênh douyin.com/user/…, mỗi dòng 1 link — kiểm video mới mỗi giờ
    douyinKeywords: '',    // từ khoá tìm video sản phẩm, mỗi dòng 1 từ khoá
    douyinHumanEnabled: false, // lịch TikTok đang chạy thì lướt TikTok lúc chờ, bằng Chrome Douyin
    douyinHumanTimes: '08:00-09:00, 11:00-12:00, 15:00-16:00, 21:00-22:00', // tick theo giờ trên UI, mỗi khung 1 phiên
    douyinHumanMinutes: '3-12', // thời lượng mỗi phiên (phút)
    douyinHumanLikeRate: 10,    // % video được like, tối đa 3 like / phiên
    // Follow TikTok (src/tiktokFollow.js, FEAT-030): chạy khi lịch tab Đăng TikTok đang chạy, bằng Chrome Douyin
    tiktokFollowEnabled: false,
    tiktokFollowKeyword: '1000 flows',   // từ khoá trang tìm người dùng
    tiktokFollowCount: '5-20',           // số người mỗi lượt (random trong khoảng)
    tiktokFollowTurns: '1-2',            // số lượt mỗi ngày (random một lần / ngày)
    tiktokFollowHours: '08:00-23:00',    // app tự bốc giờ Trống trong khoảng này
    techMode: false,       // hiện các nút Test (FEAT-042 BR-11)
    configVersion: 1,      // app tự ghi 2 sau khi sao lưu cấu hình v1.0.33 (src/configBackup.js)
});

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };

// Giá trị ghi dạng JSON (chuỗi có ngoặc kép, giữ được xuống dòng); sửa tay không ngoặc vẫn đọc được
function readEnv(dataDir, keys) {
    let text = '';
    try { text = fs.readFileSync(envFile(dataDir), 'utf8'); } catch { return {}; }
    const byEnv = Object.fromEntries(keys.map(k => [envKey(k), k]));
    const cfg = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (!m || !byEnv[m[1]]) continue;
        try { cfg[byEnv[m[1]]] = JSON.parse(m[2]); } catch { cfg[byEnv[m[1]]] = m[2]; }
    }
    return cfg;
}

export function loadConfig() {
    const def = defaults();
    const pointer = readJson(pointerFile()); // config.json cũ (đủ trường) vẫn được dùng làm nền → tự chuyển sang .env khi lưu
    const dataDir = pointer.dataDir || def.dataDir;
    return {...def, ...pointer, ...readEnv(dataDir, Object.keys(def)), dataDir};
}

// BR-15: các tab được bật "tự chạy khi mở app", theo thứ tự video → group → TikTok
export const autoRunTabs = cfg =>
    [cfg.autoRun && 'video', cfg.fbGroupAutoRun && 'fbgroup', cfg.douyinAutoRun && 'tiktok'].filter(Boolean);

export const configFiles = () => [pointerFile(), envFile(loadConfig().dataDir)];

// tắt máy giữa chừng vẫn còn nguyên file cũ
function writeSafe(file, text) {
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
}

export function saveConfig(cfg) {
    const {dataDir, ...rest} = {...loadConfig(), ...cfg};
    fs.mkdirSync(dataDir, {recursive: true});
    writeSafe(envFile(dataDir), Object.entries(rest).map(([k, v]) => `${envKey(k)}=${JSON.stringify(v)}`).join('\n') + '\n');
    writeSafe(pointerFile(), JSON.stringify({dataDir}, null, 2));
}
