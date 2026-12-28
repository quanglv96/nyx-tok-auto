# NTT Auto

Electron app: lấy video từ Pinterest, Xiaohongshu, Douyin → xử lý → đăng TikTok và Facebook theo lịch bằng Playwright (Chrome thật) → báo Telegram.

## Tính năng
| Tab / việc | Nội dung |
|---|---|
| **Video FB & TikTok** | Pinterest / Xiaohongshu → tải → xử lý → TikTok Studio và thước phim Facebook |
| **Đăng TikTok** | Video Douyin theo từ khoá hoặc kênh → chấm điểm → dịch, che sub, lồng tiếng Việt → đăng. Video từ kênh không có lồng tiếng thì không đăng, app lấy video khác. Video FLAG vào **Hàng chờ duyệt**. Chi tiết: `docs/douyin-localize.md` |
| **Đăng group Facebook** | Đăng 1 bài (chữ + ảnh) vào tối đa 10 group với tư cách Page |
| **Gắn link aff** | Comment link sản phẩm affiliate vào reels của page; sản phẩm và từ khoá lấy từ API admin |
| **Follow TikTok** | Follow 5-20 người mỗi lượt, 1-2 lượt mỗi ngày (mặc định) vào giờ Trống, khi lịch tab Đăng TikTok đang chạy |
| **Lướt tự nhiên** | Lướt Facebook / Xiaohongshu / TikTok vào giờ Trống |

Header hiện việc đang chạy, số lịch đang bật, số cảnh báo và nút **Dừng tất cả**. Nút Test chỉ hiện khi bật **Chế độ kỹ thuật** ở ⚙️ Cấu hình chung.

## Luồng tab Video FB & TikTok (nguồn Pinterest)
| Bước | Việc                                                                                                                              |
|---|-----------------------------------------------------------------------------------------------------------------------------------|
| B1 | Mở lần lượt từng URL Pinterest trong cấu hình                                                                                     |
| B2 | Bắt các request `.../logo/resource/ApiCResource/create/` (đọc cả response và request body)                                         |
| B3 | Lấy `options.events[].event_data.videoUrl` + `object_id_str`, bỏ id đã có trong `crawled_ids.txt`                                 |
| B4 | `src/python/downloader.py` (yt-dlp + ffmpeg, best quality, gộp HLS → .mp4). Lỗi → quay lại B3 lấy video khác, id lỗi vẫn được lưu |
| B4b | `src/transform.js` — ffmpeg biến đổi video, các tuỳ chọn kết hợp tự do (xoay+zoom, màu, FPS, audio pitch + bố cục gốc / split-screen / PiP reaction), xuất 1080x1920 libx264 CRF 20 + AAC. Lỗi → bỏ video, không đăng bản gốc. Thử trước ở tab con Test → Xử lý video, cần bật Chế độ kỹ thuật (file ra `<thư mục dữ liệu>/test`) |
| B5 | Upload lên `tiktok.com/tiktokstudio/upload` (logic port từ fb-crawler)                                                            |
| B6 | `src/facebook.js` — đăng thước phim qua `business.facebook.com/latest/posts/all_clips` (chạy dù TikTok thành công/thất bại, tắt bằng ô "Đăng thước phim Facebook") |
| B7 | Telegram cho admin kết quả từng nền tảng → xoá file .mp4                                                                          |

## Lịch đăng
1. ⚙️ Cấu hình chung: tích các việc được chạy → **Lưu cấu hình**.
2. Tab **🗓️ Lịch tổng trong ngày**: lưới 24 giờ, mỗi giờ chọn 1 việc, đổi là lưu ngay. Kéo trên số giờ, hoặc bấm Sáng / Trưa / Tối / Cả ngày, để gán một việc cho nhiều giờ.
3. Bấm chạy ở tab tương ứng (**Bắt đầu** hoặc **Chạy lịch**), hoặc tích ô tự chạy khi mở app. Ô giờ viền vàng nét đứt = lịch của tab đó chưa chạy nên giờ này sẽ bị bỏ.

Mỗi giờ được chọn chạy 1 lượt vào một phút ngẫu nhiên. Mọi việc dùng chung một hàng đợi, mỗi lúc một việc; trễ thì chạy khi rảnh, qua 00:00 thì bỏ.

## Thư mục dữ liệu (chọn trên dashboard)
```
<dataDir>/
  crawled_ids.txt   # mọi id đã xử lý (thành công + lỗi), không bao giờ xoá
  videos/           # video đang chờ đăng (xoá sau khi đăng xong)
  logs/YYYY-MM-DD.log
  .env              # cấu hình (mẫu: .env.example)
  chrome-profile/   # profile Chrome của tab Video FB & TikTok
  douyin-profile/   # profile Chrome của tab Đăng TikTok (Douyin + TikTok)
  fbgroup-profile/  # profile Chrome của tab Đăng group Facebook
  douyin/           # lịch sử kênh, hàng chờ, hàng chờ duyệt FLAG (flagged.json)
```

## Sao lưu và khôi phục cấu hình v1.0.33
- Lần đầu mở v2, app chép `config.json` và `.env` vào `backups/v1.0.33_<thời gian>/` trong thư mục cài đặt người dùng (`userData`) rồi mới ghi cấu hình. Mở lại không sao lưu lần nữa.
- Sao lưu lỗi: app vẫn mở, không ghi cấu hình, không tự chạy lịch, hiện banner lý do. Bấm **Lưu cấu hình** để thử lại.
- Quay về bản cũ: ⚙️ Cấu hình chung → **Khôi phục cấu hình v1.0.33**. App dừng mọi lịch, trả lại cấu hình rồi đóng; sau đó cài lại v1.0.33.

## Môi trường (tự kiểm tra mỗi lần mở app)
1. Python 3.9+ (không có → tự cài Python 3.12 qua `winget`)
2. Virtualenv riêng trong `%APPDATA%/ntt-auto/pyenv`
3. `pip install -U yt-dlp imageio-ffmpeg` (imageio-ffmpeg kèm sẵn ffmpeg.exe)
4. Google Chrome

Chạy downloader độc lập:
```
pip install -U yt-dlp imageio-ffmpeg
python src/python/downloader.py "<url .m3u8 / pinimg / pinterest>" "D:/Videos/Cats" [ten_file]
```

## Lần đầu sử dụng
Checklist đầu cửa sổ báo mục còn thiếu. Các bước cho tab Video FB & TikTok:
1. ⚙️ Cấu hình chung: chọn thư mục dữ liệu, nhập Telegram bot token + admin → **Lưu**. Tab Video FB & TikTok → ⚙️ Cấu hình: nhập URL Pinterest / Xiaohongshu → **Lưu**.
2. **Mở Chrome đăng nhập** → đăng nhập **Pinterest** (chưa đăng nhập thì Pinterest không bắn event video), **Xiaohongshu**, **TikTok** và **Facebook** → đóng Chrome. Tab Đăng TikTok và Đăng group có nút đăng nhập riêng, dùng Chrome profile riêng.
3. Admin Telegram nhắn `/start` cho bot (nếu dùng username thay vì chat id) → **Test Telegram**.
4. Chọn giờ ở tab Lịch tổng trong ngày → quay lại tab Video FB & TikTok bấm **Bắt đầu**.

## Dev / Release
```
npm install
npm start
npm test
```
Release: tăng `version` trong `package.json`, push tag `vX.Y.Z` → GitHub Actions (`.github/workflows/release.yml`) build NSIS và publish lên `quanglv96/nyx-tok-auto`:
```
npm test
npm version patch -m "release v%s"   # 1.0.14 -> 1.0.15: sửa package.json + package-lock.json, commit, tạo tag v1.0.15
git push origin HEAD --follow-tags   # push commit + tag -> Actions tự build & publish
```
(`npm version minor` / `major` để tăng số giữa/đầu. Theo dõi build ở tab Actions của repo.)

App đã cài sẽ tự kiểm tra bản mới khi khởi động:
- Chỉ sửa code (`dependencies` + bản Electron giữ nguyên) → chỉ tải `code.tgz` (vài KB) vào `%APPDATA%/NTT Auto/code/<version>`, khởi động lại là chạy bản mới. Python/venv/Chrome profile không bị cài lại.
- Đổi `dependencies` hoặc Electron → tải bộ cài NSIS đầy đủ (electron-updater).

`npm version patch`         # tăng version, tự commit và tạo tag
`git push --follow-tags`     # push cả commit lẫn tag
->đợi action->publish app