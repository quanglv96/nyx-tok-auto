# Quy Tắc Xác Minh Video & Lọc Nội Dung (Video Verification Rules)

Tài liệu này định nghĩa bộ quy tắc lọc đầu vào (Pre-processing & Content Filtering) cho pipeline crawl video Douyin, giúp phân luồng theo loại nội dung (`vlog_story` và `product_review`), loại bỏ video không đạt chuẩn và hạn chế tối đa lỗi **che nhầm chữ trên bao bì sản phẩm** hoặc **lồng tiếng/sub vượt nhịp**.

---

## 0. Phân Loại Đầu Vào (`content_type`)

Trước khi chấm điểm và chạy OCR/ASR, mỗi video cần được gắn nhãn `content_type` (từ từ khóa tìm kiếm, metadata hoặc bước phân loại ban đầu):

* **`vlog_story`**: Vlog đời sống, sau giờ làm, sống chậm/chill, trải nghiệm người trưởng thành.
* **`product_review`**: Review đồ gia dụng, giải quyết bài toán thực tế, giới thiệu công dụng sản phẩm.

---

## 1. Quy Tắc Chống Che Nhầm Chữ Trên Sản Phẩm (Smart Masking / ROI Filter)

Thay vì vẽ mask che toàn bộ kết quả OCR tiếng Trung, hệ thống phải phân biệt giữa **phụ đề (subtitle)** và **chữ in trên vật thể/bao bì**.

* **Giới hạn vùng quét (ROI - Region of Interest):**
  * Chỉ cho phép tạo mask che sub cố định trong dải **65% – 92%** tính từ đỉnh khung hình xuống (mọi tỷ lệ khung hình).
  * Vùng giữa màn hình (**20% – 65%**) nơi sản phẩm/chủ thể thường xuất hiện: **tuyệt đối không tự động che**.
* **Độ ổn định theo tọa độ & góc nghiêng:**
  * Phụ đề gốc thường nằm ngang, căn giữa và giữ độ cao tương đối ổn định.
  * Chữ trên bao bì sản phẩm thường xoay nghiêng hoặc dịch chuyển theo tay cầm/camera.
  * **Quy tắc bỏ qua mask (không che box đó):**
    * Góc nghiêng (`angle`) `> 5°`.
    * Độ lệch trục dọc `Δy > 3%` chiều cao video qua `≥ 3` frame liên tiếp.
    * Chiều cao ký tự `< 2.5%` chiều cao video (tem nhãn nhỏ, chữ rời rạc).
* **Ngưỡng phân luồng nhiễu chữ vùng giữa (`20% – 65%`):**
  * Nếu `> 40%` số frame mẫu có text box lớn nằm ở vùng `20% – 65%` -> gắn cờ **`FLAG` (Review tay)**.
  * Nếu có text hiệu ứng/meme dày đặc che phủ toàn khung hình liên tục -> **`SKIP`**.

---

## 2. Quy Tắc Kiểm Soát Nhịp Thoại & Chuyển Cảnh (Pacing Filter)

Tiếng Việt thường dài hơn tiếng Trung khoảng **20% – 35%** về âm tiết. Cần kiểm tra nhịp ngay từ đầu vào để đồng bộ với bước dịch thuật và TTS.

* **Mật độ chữ gốc (CPS - Characters Per Second):**
  * `vlog_story`: tối đa **`≤ 4 – 5` ký tự tiếng Trung / giây**.
  * `product_review`: tối đa **`≤ 6 – 7` ký tự tiếng Trung / giây**.
* **Tỷ lệ khoảng lặng (Silence Ratio):**
  * `vlog_story`: ưu tiên **`≥ 20% – 30%`** tổng thời lượng là khoảng lặng (nhạc nền/ASMR).
  * `product_review`: **không áp dụng cứng** ngưỡng khoảng lặng tối thiểu để tránh loại nhầm video review ngắn gọn, súc tích.
* **Tốc độ chuyển cảnh (Scene Change):**
  * Dùng `ffmpeg` kiểm tra scene change (ví dụ `select='gt(scene,0.35)'`). Nếu trong 10 giây đổi cảnh `> 6 – 7` lần -> cảnh báo nhịp quá nhanh (dễ `FLAG` hoặc `SKIP` tùy tổng điểm).
* **Đồng bộ với bước dịch & TTS:**
  * Không ép rút gọn cứng cho `vlog_story` chỉ vì lệch slot nhẹ; ưu tiên xử lý ở tầng nhịp/dựng (`SLOW_VIDEO` nhẹ trên cảnh tĩnh hoặc cắt khoảng lặng thừa) theo `translation_tts_logic.md`.

---

## 3. Lọc Metadata Cứng (Hard Gate)

Fail bất kỳ tiêu chí nào dưới đây -> **`SKIP` ngay**, không chấm điểm tiếp. Ngưỡng đặt ở mục `precheck` của `subswap/config.yaml`:

* **Thời lượng:** ngắn hơn `15s` (`min_duration`), không giới hạn tối đa.
* **Độ phân giải:** cạnh ngắn nhỏ hơn `720` (`min_short_side`).

Tỷ lệ khung hình không phải tiêu chí loại: nhận cả video dọc, ngang và vuông.

---

## 4. Bảng Trọng Số Chấm Điểm (Thang 10)

| Tiêu chí | Trọng số tối đa | Điều kiện đạt tối đa |
| :--- | :---: | :--- |
| **Metadata & độ nét** | `2.0` | Đạt hard gate, hình ảnh rõ nét, ít nhiễu nén |
| **ROI & độ sạch chữ** | `3.0` | Tối đa `2` dòng sub/frame, ít text bay/meme, vùng `20% – 65%` sạch |
| **Tốc độ thoại (CPS & Silence)** | `3.0` | Đúng ngưỡng CPS theo `content_type` (và đạt silence ratio nếu là `vlog_story`) |
| **Nhịp chuyển cảnh** | `2.0` | Ít chuyển cảnh giật cục (`≤ 6–7` lần / 10s) |

### Quy tắc quyết định cuối cùng

* **`PASS` (Tổng điểm `≥ 7.0` và không vi phạm hard gate):** Đưa thẳng vào hàng đợi dịch thuật & auto-masking vùng ROI.
* **`FLAG` (Tổng điểm `5.0 – 6.9` hoặc dính ngưỡng nhiễu vùng giữa `20% – 65%`):** Chờ kiểm tra thủ công trước khi render.
* **`SKIP` (Tổng điểm `< 5.0` hoặc fail hard gate):** Loại bỏ.

---

## 5. Luồng Kiểm Tra Tự Động (Pre-check Pipeline)

1. **Hard Gate Metadata:** Lọc thời lượng, độ phân giải.
2. **Sample OCR/ASR & Scene Scan:** Lấy mẫu mỗi `0.5s/frame` + chạy `ffmpeg` scene detect.
3. **ROI Stability Tagging:** Đánh dấu các box hợp lệ để mask (`65% – 92%`, ổn định `Δy`, `angle <= 5°`).
4. **Score & Route:** Tính điểm theo `content_type` -> xuất trạng thái `PASS` / `FLAG` / `SKIP`.