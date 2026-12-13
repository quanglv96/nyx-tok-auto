# Việt hóa video Douyin (GĐ1)

Màn **Test** → mục **Việt hóa Douyin**: tìm hoặc lấy video Douyin, tải bản không watermark, đọc sub tiếng Trung, dịch sang tiếng Việt, che sub cũ và in sub Việt đúng mốc thời gian của dòng gốc.

Sau khi in sub, app lồng tiếng Việt: đọc từng câu dịch bằng VieNeu-TTS (chạy local trên CPU, lần đầu tải model từ huggingface.co), đặt đúng mốc thời gian của câu (đọc nhanh tối đa ×1.5 nếu câu dài hơn khoảng trống), giữ audio gốc ở 15% làm nền. VieNeu không nạp được (vd Windows Smart App Control chặn DLL `sea_g2p_rs`) thì tự dùng edge-tts (cần mạng).

### Giọng lồng tiếng (màn Test → 🎙️ Giọng lồng tiếng)

| Ô | Giá trị |
|---|---|
| Lồng tiếng Việt | Bật/tắt. Tắt sau khi đã lồng → lần chạy sau trả `output.mp4` về audio gốc (không render lại hình) |
| Engine | VieNeu-TTS (máy, mặc định) hoặc edge-tts (cần mạng) |
| Giọng | 25 giọng VieNeu (mặc định **Mai Anh** — nữ Bắc, giọng tin tức, rõ chữ) / 2 giọng edge-tts |
| Độ rõ chữ | **Tự nhiên** (biểu cảm, tăng tốc tới ×1.5) · **Rõ chữ** (mặc định, ×1.35) · **Tròn vành rõ chữ** (đọc chắc từng chữ, đủ dấu, tăng tốc tối đa ×1.3) |
| Tốc độ | ×0.7–1.5 (mặc định ×1.0) |
| Nhạc nền gốc | % âm lượng audio gốc giữ lại (mặc định 15%; 0 = tắt) |
| 🔊 Nghe thử | Đọc câu trong ô với cấu hình đang chọn (~15–20s, phải nạp model) |

Độ rõ chữ hạ `temperature`/`top_k`/`top_p` khi VieNeu lấy mẫu → đọc ổn định, ít nuốt chữ, ít méo dấu. Câu dịch được chuẩn hóa trước khi đọc: xuống dòng thành dấu phẩy, bỏ ký tự trang trí, thêm dấu chấm cuối câu để ngắt giọng tròn câu. Cả video dùng chung một tốc độ đọc (đủ để tổng giọng vừa thời lượng có sub); câu nào vẫn tràn mới đọc nhanh thêm, trong trần của độ rõ chữ. Câu được vào sớm tối đa 0.3s so với sub. Câu dịch quá dài thì có thể trễ hơn sub (log báo số câu trễ > 0.5s): tăng tốc độ hoặc chọn độ rõ thấp hơn.

Đổi giọng / độ rõ / tốc độ / nhạc nền → lần chạy sau tự lồng tiếng lại (không OCR/dịch lại). Audio gốc được lưu ở `orig_audio.m4a` nên vẫn lồng lại được dù video nguồn đã bị xóa. Chạy tay: `python main.py --dub-json '{"vieneu_voice":"Thiện Minh","clarity":"very_clear"}' run <video>` / `python main.py say "câu thử" --out a.wav`.

GĐ1 chưa có: tách giọng, ASR, xóa chữ bằng inpaint, màn danh sách/chi tiết job, đăng TikTok tự động.

## 1. Đăng nhập Douyin (một lần)

1. Bấm **🌐 Mở Chrome Douyin**: app mở Chrome với profile riêng `<thư mục dữ liệu>/douyin-profile` (không dùng chung profile Pinterest/TikTok).
2. Đăng nhập douyin.com (quét QR bằng app Douyin). Có thể để cửa sổ mở hoặc đóng.
3. Profile nằm trong thư mục dữ liệu, không nằm trong repo.

Khi phiên hỏng (chưa đăng nhập, captcha/xác minh, HTTP 403, `status_code` ≠ 0, phản hồi rỗng, 15 giây không có phản hồi), app dừng ngay, không thử lại, hiện cảnh báo kèm nút **Đăng nhập lại**. Mở Chrome Douyin, xử lý captcha/đăng nhập rồi chạy lại.

## 2. Chạy

| Ô | Giá trị |
|---|---|
| Link / từ khóa | `https://www.douyin.com/search/...`, từ khóa (`免手洗拖把`), `https://www.douyin.com/video/<id>`, link có `modal_id=`, `https://v.douyin.com/...`. Link nguồn khác: báo "Chưa hỗ trợ". |
| Số video | 1–20 (mặc định 1). Chỉ dùng khi tìm theo từ khóa. |
| Chất lượng | `best`, `1080`, `720` (mặc định), `540`. Không có đúng chất lượng thì lấy mức thấp hơn gần nhất. |

Bấm **▶ Test Việt hóa Douyin**. **■ Dừng test** dừng trước video kế tiếp.

Các bước cho mỗi video: chọn luồng không watermark (ưu tiên H.264) → tải (đổi link khi lỗi/chậm, tải tiếp bằng Range, hết hạn thì lấy link mới tối đa 2 vòng) → kiểm file (có hình, thời lượng lệch ≤ 1 giây) → tìm caption Douyin → `subswap run --mode auto`.

Nguồn sub theo thứ tự: sub mềm > hardsub (OCR) > caption Douyin. Không có nguồn nào: báo "Video không có sub", không render.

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

| Biến (`subswap/.env`) | Ý nghĩa |
|---|---|
| `LLM_MODEL` | Tùy chọn, model Claude dùng để dịch (mặc định `opus`; vd `sonnet`, `haiku`) |
| `CLAUDE_BIN` | Tùy chọn, đường dẫn `claude` nếu không nằm trong PATH / `~/.local/bin` |

Dịch tự động gọi Claude Code CLI trên máy (`claude -p`), không dùng API key: cài Claude Code rồi chạy `claude` → `/login` một lần.

OCR, font, cỡ chữ, ô che: `subswap/config.yaml` (xem `subswap/README.md`). Không cần GPU; có GPU NVIDIA thì bật `ocr.use_gpu`.

## 5. Lỗi thường gặp

| Thông báo | Cách xử lý |
|---|---|
| Phiên Douyin hết hạn hoặc bị yêu cầu xác minh | Mở Chrome Douyin, đăng nhập/giải captcha, chạy lại |
| Profile Chrome đang được mở ở cửa sổ khác | Đóng Chrome đang dùng profile `douyin-profile` |
| Tải video lỗi sau 2 lần lấy link mới | Mạng chậm hoặc video bị chặn; thử lại sau, xem `stream_report.json` |
| File video tải về thiếu stream video / lệch thời lượng | File tải thiếu; xóa `douyin_<id>.mp4` rồi chạy lại |
| Video không có sub | Video không có sub mềm, hardsub hay caption Douyin |
| Claude API key sai / hết credit | Sửa `subswap/.env` |
