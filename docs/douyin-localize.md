# Việt hóa video Douyin (GĐ1)

Màn **Test** → mục **Việt hóa Douyin**: tìm hoặc lấy video Douyin, tải bản không watermark, đọc sub tiếng Trung, dịch sang tiếng Việt, che sub cũ và in sub Việt đúng mốc thời gian của dòng gốc.

GĐ1 chưa có: lồng tiếng, tách giọng, ASR, xóa chữ bằng inpaint, màn danh sách/chi tiết job, đăng TikTok tự động.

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
| `subswap/douyin_<id>/segments.json`, `translated.txt`, `state.json` | Sub gốc, bản dịch, bước đã xong (chạy lại sẽ làm tiếp từ bước chưa xong) |

Muốn làm lại từ đầu một video: xóa `subswap/douyin_<id>/`.

## 4. Cấu hình

| Biến (`subswap/.env`) | Ý nghĩa |
|---|---|
| `ANTHROPIC_API_KEY` | Bắt buộc để dịch tự động |
| `LLM_MODEL` | Tùy chọn, model Claude dùng để dịch (mặc định `claude-opus-5-5`) |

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
