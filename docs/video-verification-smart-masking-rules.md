# Quy Tắc Xác Minh Video & Lọc Nội Dung (Video Verification Rules)

Tài liệu này định nghĩa bộ quy tắc lọc đầu vào (Pre-processing & Content Filtering) cho pipeline crawl video Douyin, giúp loại bỏ các video không đạt chuẩn chất lượng và hạn chế tối đa lỗi **che nhầm chữ trên bao bì sản phẩm** hoặc **tốc độ thoại quá nhanh**.

---

## 1. Quy tắc chống che nhầm chữ trên sản phẩm (Smart Masking / ROI Filter)

Thay vì cứ phát hiện chữ tiếng Trung (OCR) là vẽ box che hết, hệ thống cần phân biệt rõ đâu là **phụ đề (subtitle)** và đâu là **chữ in trên vật thể/bao bì**.

* **Giới hạn vùng quét (ROI - Region of Interest):**
  * Chỉ cho phép tạo mask che sub ở dải cố định: **65% – 92%** tính từ đỉnh khung hình xuống (đối với video dọc `9:16`).
  * Vùng giữa màn hình (**20% – 65%**) nơi sản phẩm thường xuất hiện: **tuyệt đối không che tự động**.
* **Độ ổn định theo tọa độ (Position Stability):**
  * Phụ đề gốc luôn có tọa độ `y` (trục dọc) gần như cố định và căn giữa (`x` đối xứng qua tâm khung hình).
  * Chữ trên bao bì sản phẩm thường di chuyển, xoay nghiêng hoặc thay đổi kích thước theo chuyển động camera/tay cầm.
  * **Quy tắc:** Nếu bounding box có góc nghiêng (`angle`) `> 5°` hoặc tọa độ `y` thay đổi liên tục giữa các frame liên tiếp -> **Bỏ qua (không che)**.
* **Tỷ lệ khung hình & Kích thước chữ:**
  * Sub gốc thường nằm trên 1–2 dòng ngang, chiều cao chữ đồng đều, độ tương phản cao (thường có viền đen/trắng).
  * **Quy tắc:** Bỏ qua các box có chiều cao ký tự `< 2.5%` chiều cao video (thường là tem nhãn nhỏ, chữ in rải rác).

---

## 2. Quy tắc kiểm soát tốc độ thoại gốc (Pacing Filter)

Lồng tiếng AI tiếng Việt thường dài hơn tiếng Trung khoảng **20% – 35%** về mặt âm tiết. Lọc tốc độ gốc ngay từ đầu giúp tránh tình trạng lồng tiếng bị tua nhanh.

* **Giới hạn mật độ chữ gốc (CPS - Characters Per Second):**
  * Vlog đời sống / chữa lành / sau giờ làm: tối đa **`≤ 4 – 5` ký tự tiếng Trung / giây**.
  * Video review đồ gia dụng nhanh: tối đa **`≤ 6 – 7` ký tự tiếng Trung / giây**.
  * Vượt ngưỡng này -> **Loại bỏ** hoặc đánh dấu cần rút gọn mạnh ở bước dịch.
* **Tỷ lệ khoảng lặng (Silence Ratio):**
  * Video gu "người trưởng thành / thư giãn" nên có ít nhất **20% – 30% tổng thời lượng là khoảng lặng** (nhạc nền/ASMR).
  * Nếu audio gốc dày đặc thoại liên tục từ đầu đến cuối -> **Loại**.

---

## 3. Bảng tiêu chí chấm điểm video đầu vào (Crawler Scoring)

Chấm điểm từng video ngay lúc crawl (khuyến nghị đạt từ **7/10 điểm** trở lên mới đưa vào hàng đợi render):

| Tiêu chí | Ngưỡng đạt (Pass) | Lý do / Hành động |
| :--- | :--- | :--- |
| **Thời lượng video** | `15s – 90s` | Dưới 15s quá ngắn để gắn mạch cảm xúc; trên 90s tốn tài nguyên render và giảm tỷ lệ xem hết. |
| **Tỷ lệ khung hình** | `9:16` (Dọc) | Loại video ngang/vuông để không phải crop mất chủ thể. |
| **Độ phân giải** | `≥ 720x1280` | Video mờ làm OCR nhận diện sai chữ trên sản phẩm nhiều hơn. |
| **Số lượng vùng chữ** | Tối đa `2` dòng sub / frame | Nếu frame có quá nhiều chữ bay khắp màn hình (effect, meme, nhãn dán) -> **Loại**. |
| **Tỷ lệ chuyển cảnh** | Ít chuyển cảnh giật cục | Dùng `ffmpeg` check scene change: nếu 10s đổi cảnh `> 6–7` lần -> Khó lồng tiếng mượt. |

---

## 4. Luồng kiểm tra tự động (Pre-check Pipeline)

1. **Crawl Metadata Filter:** Lọc thời lượng, tỷ lệ `9:16`, độ phân giải, tương tác.
2. **Sample OCR/ASR Scan:** Lấy mẫu mỗi `0.5s/frame`:
   * Tính mật độ chữ/giây -> Vượt ngưỡng -> **Skip**.
   * Kiểm tra số lượng text box nằm trong vùng sản phẩm (`20% – 65%`) -> Nếu quá dày -> **Gắn cờ Review tay / Skip**.
3. **Pass Queue:** Chỉ đẩy các video đạt chuẩn sang bước **Dịch thuật & Rút gọn**.