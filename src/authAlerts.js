// FEAT-042 BR-20: Chrome profile nào đang hết phiên đăng nhập. Khoá "<tab>:<trang>", vd "video:TikTok"
const expired = new Set();

// Gọi sau mỗi lần dùng: không lỗi → hết cảnh báo, lỗi có login → cảnh báo, lỗi khác (mất mạng…) → giữ nguyên
export function noteAuth(key, err) {
    if (!err) expired.delete(key);
    else if (err.login) expired.add(key);
}

export const authAlerts = () => [...expired];
