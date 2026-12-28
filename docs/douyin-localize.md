# Việt hóa video Douyin (GĐ1)

Tab **Đăng TikTok**: lấy video Douyin theo từ khoá hoặc kênh, tải bản không watermark, đọc sub tiếng Trung, dịch sang tiếng Việt, che sub cũ và in sub Việt đúng mốc thời gian của dòng gốc, rồi đăng TikTok theo lịch.

**Lồng tiếng là bắt buộc với video từ kênh:** không có sub hoặc không đọc được câu nào thì không đăng, app lấy video khác trong cùng khung giờ (tối đa 10 video). Ô lồng tiếng tắt thì lịch không chạy.

Sau khi in sub, app lồng tiếng Việt: đọc từng câu dịch bằng VieNeu-TTS (chạy local trên CPU, lần đầu tải model từ huggingface.co), đặt đúng mốc thời gian của câu (đọc nhanh tối đa ×1.5 nếu câu dài hơn khoảng trống), giữ audio gốc ở 15% làm nền. VieNeu không nạp được (vd Windows Smart App Control chặn DLL `sea_g2p_rs`) thì tự dùng edge-tts (cần mạng).

### Giọng lồng tiếng (tab Đăng TikTok → ⚙️ Cấu hình → 🎙️ Giọng lồng tiếng)

| Ô | Giá trị |
|---|---|
| Lồng tiếng Việt | Bật/tắt, phải bật để chạy lịch. Tắt sau khi đã lồng → lần chạy sau trả `output.mp4` về audio gốc (không render lại hình) |
| Engine | VieNeu-TTS (máy, mặc định) hoặc edge-tts (cần mạng) |
| Giọng | 25 giọng VieNeu (mặc định **Mai Anh** — nữ Bắc, giọng tin tức, rõ chữ) / 2 giọng edge-tts |
| Độ rõ chữ | **Tự nhiên** (biểu cảm, tăng tốc tới ×1.5) · **Rõ chữ** (mặc định, ×1.35) · **Tròn vành rõ chữ** (đọc chắc từng chữ, đủ dấu, tăng tốc tối đa ×1.3) |
| Tốc độ | ×0.7–1.5 (mặc định ×1.0) |
| Nhạc nền gốc | % âm lượng audio gốc giữ lại (mặc định 15%; 0 = tắt) |
| 🔊 Nghe thử | Đọc câu trong ô với cấu hình đang chọn (~15–20s, phải nạp model) |

Độ rõ chữ hạ `temperature`/`top_k`/`top_p` khi VieNeu lấy mẫu → đọc ổn định, ít nuốt chữ, ít méo dấu. Câu dịch được chuẩn hóa trước khi đọc: xuống dòng thành dấu phẩy, bỏ ký tự trang trí, thêm dấu chấm cuối câu để ngắt giọng tròn câu. Cả video dùng chung một tốc độ đọc (đủ để tổng giọng vừa thời lượng có sub); câu nào vẫn tràn mới đọc nhanh thêm, trong trần của độ rõ chữ. Câu được vào sớm tối đa 0.3s so với sub. Câu dịch quá dài thì có thể trễ hơn sub (log báo số câu trễ > 0.5s): tăng tốc độ hoặc chọn độ rõ thấp hơn.

Đổi giọng / độ rõ / tốc độ / nhạc nền → lần chạy sau tự lồng tiếng lại (không OCR/dịch lại). Audio gốc được lưu ở `orig_audio.m4a` nên vẫn lồng lại được dù video nguồn đã bị xóa. Chạy tay: `python main.py --dub-json '{"vieneu_voice":"Thiện Minh","clarity":"very_clear"}' run <video>` / `python main.py say "câu thử" --out a.wav`.

Chưa có: tách giọng, ASR, xóa chữ bằng inpaint, màn danh sách/chi tiết job.

## 1. Đăng nhập Douyin (một lần)

1. Bấm **🔐 Mở Chrome đăng nhập (Douyin + TikTok)**: app mở Chrome với profile riêng `<thư mục dữ liệu>/douyin-profile` (không dùng chung profile của tab Video FB & TikTok).
2. Đăng nhập douyin.com (quét QR bằng app Douyin) và TikTok. Có thể để cửa sổ mở hoặc đóng.
3. Profile nằm trong thư mục dữ liệu, không nằm trong repo.

Khi phiên hỏng (chưa đăng nhập, captcha/xác minh, HTTP 403, `status_code` ≠ 0, phản hồi rỗng, 15 giây không có phản hồi), app dừng ngay, không thử lại, hiện banner ở mọi tab kèm nút **Đăng nhập lại**. Bấm nút đó, xử lý captcha/đăng nhập rồi chạy lại.

## 2. Chạy

**Theo lịch:** ⚙️ Cấu hình nhập link kênh và từ khoá → chọn giờ "Đăng TikTok" ở tab Lịch tổng trong ngày → **▶ Chạy lịch**.

**Chạy thử:** bật Chế độ kỹ thuật ở ⚙️ Cấu hình chung để hiện các nút Test.

| Nút | Việc |
|---|---|
| ▶ Test 1 luồng | Chạy trọn luồng và **đăng thật** 1 video, không tính vào lịch. Dừng lịch trước khi test |
| ▶ Crawl video mới | Nhập link kênh: thêm video mới nhất vào hàng chờ |
| ▶ Lấy video cũ hơn | Nhập link kênh: lấy video cũ hơn, ghi vào lịch sử kênh |
| ▶ Tải và dịch lồng tiếng | Dán link `https://www.douyin.com/video/<id>` hoặc `https://v.douyin.com/...`, trống = video vừa tìm. Chỉ lưu file, không đăng |

Chất lượng tải khi thử: `best`, `1080`, `720` (mặc định), `540`; lịch luôn dùng `720`. Không có đúng chất lượng thì lấy mức thấp hơn gần nhất. **■ Dừng test** dừng ngay tiến trình đang chạy.

**Video bị FLAG** nằm ở **🚩 Hàng chờ duyệt**. "Duyệt & Đăng" bỏ qua chấm điểm rồi đăng thật; video từ kênh vẫn phải có lồng tiếng.

Các bước cho mỗi video: chọn luồng không watermark (ưu tiên H.264) → tải (đổi link khi lỗi/chậm, tải tiếp bằng Range, hết hạn thì lấy link mới tối đa 2 vòng) → kiểm file (có hình, thời lượng lệch ≤ 1 giây) → tìm caption Douyin → `subswap run --mode auto`.

Nguồn sub theo thứ tự: sub mềm > hardsub (OCR) > caption Douyin. Không có nguồn nào: báo "Video không có sub", không render, không đăng.

## 3. File

| Đường dẫn (trong thư mục dữ liệu) | Nội dung |
|---|---|
| `douyin/session.json` | Trạng thái phiên: `status` (valid/expired), `last_valid_at`, `reason` |
| `douyin/searches.json` | Kết quả tìm kiếm theo từ khóa, dùng lại trong 10 phút |
| `douyin/raw/search_<n>.txt` | Body search/stream thô lần tìm gần nhất (đã che cookie/token), để sửa parser |
| `douyin/videos/douyin_<id>.mp4` | Video gốc đã tải (có rồi thì không tải lại) |
| `douyin/videos/douyin_<id>.stream_report.json` | Các luồng có sẵn và luồng đã chọn mỗi vòng |
| `douyin/videos/douyin_<id>.meta.json` | Thời lượng, fps, độ phân giải, codec, các stream |
| `douyin/videos/douyin_<id>.captions.json` | Caption Douyin `[{start,end,text}]` (nếu có) |
| `subswap/douyin_<id>/output.mp4` | **Video kết quả** |
| `subswap/douyin_<id>/dub/*.wav` (VieNeu) hoặc `*.mp3` (edge-tts), `dub.wav`, `orig_audio.m4a` | Giọng đọc từng câu (cache theo nội dung + giọng + độ rõ), track giọng Việt đã ghép, audio gốc |
| `subswap/douyin_<id>/segments.json`, `translated.txt`, `state.json` | Sub gốc, bản dịch, bước đã xong (chạy lại sẽ làm tiếp từ bước chưa xong) |

Muốn làm lại từ đầu một video: xóa `subswap/douyin_<id>/`.

## 4. Cấu hình

Dịch qua server riêng (ai-integration-service) trong VPN WireGuard. Nhập ở ⚙️ Cấu hình chung → **Nâng cao: server dịch phụ đề**:

| Ô | Ô trống thì lấy từ |
|---|---|
| URL server dịch (`http://<IP WireGuard server>:2060`) | Biến môi trường / `subswap/.env`: `NTT_TRANSLATE_URL`, rồi `translate.server_url` trong `subswap/config.yaml` |
| X-KEY | Biến môi trường / `subswap/.env`: `NTT_TRANSLATE_KEY` |

OCR, font, cỡ chữ, ô che: `subswap/config.yaml` (xem `subswap/README.md`). Không cần GPU; có GPU NVIDIA thì bật `ocr.use_gpu`.

## 5. Lỗi thường gặp

| Thông báo | Cách xử lý |
|---|---|
| Phiên Douyin hết hạn hoặc bị yêu cầu xác minh | Mở Chrome Douyin, đăng nhập/giải captcha, chạy lại |
| Profile Chrome đang được mở ở cửa sổ khác | Đóng Chrome đang dùng profile `douyin-profile` |
| Tải video lỗi sau 2 lần lấy link mới | Mạng chậm hoặc video bị chặn; thử lại sau, xem `stream_report.json` |
| File video tải về thiếu stream video / lệch thời lượng | File tải thiếu; xóa `douyin_<id>.mp4` rồi chạy lại |
| Video không có sub | Video không có sub mềm, hardsub hay caption Douyin; app không đăng video này |
| Lỗi dịch: sai khoá hoặc không gọi được server | Kiểm tra VPN WireGuard, URL server dịch và X-KEY ở ⚙️ Cấu hình chung → Nâng cao |
