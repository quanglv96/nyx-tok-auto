# NTT Auto v2.0.0 — Tài Liệu Tổng Hợp & Lộ Trình Nâng Cấp UI/UX

> **Cơ sở:** Tổng hợp từ báo cáo rà soát `v1.0.33` (28/12/2026) và đề xuất cải thiện UI/UX (Phase 2).
> **Mục tiêu:** Giải quyết sự đứt gãy giữa cấu hình, trạng thái chạy và phạm vi tab; chuẩn hoá trải nghiệm trước khi chuyển đổi lên **v2.0.0**.

## 1. Bức Tranh Hiện Tại (v1.0.33) & Phạm Vi Sản Phẩm

**Ứng dụng làm gì?** App desktop Windows (Electron) tự động lấy video từ nguồn có sẵn, xử lý lại và đăng lên TikTok / Facebook theo lịch. Điều khiển Chrome thật bằng Playwright và báo kết quả qua Telegram.

| Nhóm việc | Nội dung cốt lõi |
| --- | --- |
| **Đăng video** | Pinterest / Xiaohongshu → tải → che sub, hiệu ứng, nhạc nền → TikTok Studio và/hoặc Reels Facebook |
| **Đăng TikTok từ Douyin** | Tìm theo từ khoá sản phẩm hoặc kênh → chấm điểm video → dịch, che sub, lồng tiếng Việt → đăng |
| **Đăng group Facebook** | Đăng 1 bài (chữ + ảnh) vào tối đa 10 group với tư cách Page |
| **Affiliate** | Comment link sản phẩm vào reels; đọc sản phẩm TikTok Shop và lấy từ khoá từ admin-service |
| **Hoạt động tài khoản** | Lướt Facebook / Xiaohongshu / TikTok lúc chờ, follow người dùng TikTok |

### Các điểm cần chốt trước khi khoá spec v2.0.0

1. **[Cần làm rõ]** Đối tượng dùng app: chỉ nội bộ hay giao cho người không rành kỹ thuật?
2. **[Cần làm rõ]** Tab Video và tab TikTok dùng chung hay khác tài khoản TikTok? Có chủ đích giữ hai đường đăng?
3. **[Cần làm rõ]** Tác vụ nào chạy hằng ngày, tác vụ nào chỉ cài một lần?
4. **[Cần làm rõ]** Các nút Test dành cho người vận hành hay chỉ để phát triển/gỡ lỗi?
5. **[Cần làm rõ]** Video `FLAG` có cần duyệt và đăng ngay trong app không?
6. **[Cần làm rõ]** Follow mặc định `3–5` hay `5–20` người/lượt là đúng?

## 2. Kiến Trúc Thông Tin & Đề Xuất Nâng Cấp Giao Diện (v2.0.0)

### 2.1 Khung chung (Global Layout)

* **Header → Runtime Strip:** Thay chip trạng thái đơn lẻ (đang chỉ phản ánh tab Video) bằng 3 chỉ báo thời gian thực:
  * **Queue:** `Idle` / `Đang chạy: <tên task>`
  * **Schedules Active:** `X/3 bộ lịch đang bật`
  * **Alerts:** số lỗi phiên đăng nhập / video `FLAG` chưa xử lý
  * Bổ sung nút **Dừng tất cả** (Global Stop) để xử lý khẩn cấp ngay trên header.
* **Điều hướng & Tên tab:**
  * Đổi tên tab 1 từ *Đăng video Facebook* → **Video FB & TikTok** (gắn badge Chrome profile đang dùng cho từng tab).
  * Giữ nhất quán thứ tự ưu tiên thị giác: **màu accent chính** chỉ dùng cho nút chạy thật & trạng thái active chính, tránh lạm dụng 3 khối màu nổi cùng lúc.
* **Sidebar "Lịch đã lên":** Tự động ẩn/thu gọn khi đang ở tab **Lịch tổng trong ngày** để tránh lặp lại và nhường chiều ngang cho lưới 24 giờ.
* **Log Panel:** Chuyển từ cố định `28%` chiều cao sang **thu gọn / kéo resize**, mặc định chỉ mở rộng khi có log mới hoặc khi người dùng bật. Tránh cắt mất hàng 18h–23h của lưới lịch.

### 2.2 Cải tiến theo từng màn hình

| Màn hình | Vấn đề ở v1.0.33 | Thay đổi ở v2.0.0 |
| --- | --- | --- |
| **Video FB & TikTok** | Tên tab thiếu phạm vi; đăng nhập thiếu trang Facebook | Đổi tên tab; mở sẵn thêm Facebook khi bấm *Mở Chrome đăng nhập*; tách rõ nút *Test* khỏi nút *Chạy thật* |
| **Đăng TikTok (Douyin)** | Thiếu tiến trình & thống kê; 2 nút Dừng dễ nhầm | Bổ sung thanh bước (`Chọn → Chấm điểm → OCR/Dịch → TTS → Đăng`), bộ đếm `PASS / FLAG / SKIP`; thêm drawer **Hàng chờ duyệt FLAG**; gộp/đổi tên rõ *Dừng lịch* vs *Dừng test* |
| **Đăng group Facebook** | Phụ thuộc ngầm cấu hình lướt của tab Video | Gắn nhãn nguồn kế thừa rõ ràng ngay trong modal cấu hình |
| **Lịch tổng trong ngày** | Chọn giờ xong vẫn không cảnh báo nếu tab chưa bật; bị cắt hàng cuối; nhãn dài | Tự động tô viền cảnh báo + tooltip trên ô giờ nếu module tương ứng chưa bật; thêm **kéo chọn nhiều giờ** & preset nhanh; rút gọn nhãn (`Trống · Lướt`) |

### 2.3 Chuẩn hoá Modal Cấu hình & Cơ chế Lưu

* **Tách rõ 2 cơ chế lưu:**
  * **Auto-save:** chỉ áp dụng cho toggle nhanh và lưới lịch.
  * **Draft + Lưu/Huỷ:** áp dụng cho modal cấu hình nhiều ô nhập. Khi bấm *Đóng* lúc có thay đổi chưa lưu, hiển thị hộp thoại xác nhận: `Lưu` / `Bỏ thay đổi` / `Ở lại`.
* **Minh bạch phụ thuộc chéo:** Ghi chú ngay cạnh ô nhập các giá trị kế thừa (ví dụ: *"Trống → dùng caption tab Video"*, *"Từ khoá lấy từ API Admin"*).
* **Setup Checklist (Onboarding):** Thêm checklist 4 bước ở lần mở đầu tiên (`Môi trường → Đăng nhập/Profile → Cấu hình tối thiểu → Lên lịch`), tự động tích xanh khi hoàn tất.
* **Cảnh báo môi trường & Auth:** Đưa banner **Hết phiên đăng nhập** lên cấp global (bắt được cả khi chạy lịch). Lỗi môi trường hiện thẳng lý do + nút *Copy chẩn đoán* thay vì bắt rê chuột.

### 2.4 Ngôn ngữ & Thị giác

* Loại bỏ chữ `11px` cho các quy tắc quan trọng (ví dụ: cảnh báo "đăng thật").
* Nút chạy thật giữ kiểu `solid/accent`; nút test chuyển sang `outline/ghost` và gom vào khu vực *Công cụ test/dev* (có thể ẩn sau toggle *Chế độ kỹ thuật*).
* Việt hoá & thống nhất thuật ngữ: *Lướt tự nhiên* (thay *Human action*), *Gắn link aff*, gom biến môi trường/URL kỹ thuật vào mục *Nâng cao*.

## 3. Đối Chiếu Điểm Nghẽn v1.0.33 → Giải Pháp v2.0.0

| Mức độ | # | Vấn đề ở v1.0.33 | Giải pháp ở v2.0.0 |
| --- | --- | --- | --- |
| 🔴 Cao | 1 | Thiết lập 1 luồng phải đi qua 4–5 nơi | Setup Checklist theo từng luồng + chỉ báo thiếu cấu hình |
| 🔴 Cao | 2 | Chọn giờ nhưng module chưa bật vẫn tô màu bình thường | Validation trực tiếp trên lưới 24h + cảnh báo ngay khi chọn |
| 🔴 Cao | 3 | Chip trạng thái header chỉ phản ánh tab Video | Header Runtime Strip (Queue / Schedules / Alerts) |
| 🔴 Cao | 4 | Auto-save lẫn lộn với nút Lưu; bấm Đóng không huỷ | Tách Auto-save vs Draft + xác nhận khi đóng modal |
| 🔴 Cao | 5 | Tên tab "Đăng video Facebook" gây nhầm phạm vi | Đổi tên `Video FB & TikTok` + badge Chrome profile |
| 🟠 TB | 6 | Tab TikTok thiếu tiến trình & thống kê | Thanh tiến trình 5 bước + bộ đếm `PASS / FLAG / SKIP` |
| 🟠 TB | 7 | Video `FLAG` không có chỗ duyệt | Drawer **Hàng chờ duyệt FLAG** (Duyệt & Đăng / Bỏ qua) |
| 🟠 TB | 8 | Hết phiên Douyin khi chạy lịch không hiện banner | Banner Auth cấp global |
| 🟠 TB | 9 | Cấu hình phụ thuộc chéo không ghi chú | Nhãn kế thừa ngay cạnh ô nhập |
| 🟠 TB | 10 | Nút đăng thật và nút test giống nhau | Phân cấp `solid` vs `outline/ghost` + khu vực Test riêng |
| 🟠 TB | 11 | Hai nút dừng cạnh nhau ở tab TikTok | Đổi nhãn rõ ràng + nút **Dừng tất cả** trên header |
| 🟠 TB | 12 | Đăng nhập tab Video không mở sẵn Facebook | Bổ sung Facebook vào danh sách URL mở sẵn |
| 🟡 Thấp | 13–18 | Log cắt lưới 24h, lặp sidebar, chữ 11px, lẫn thuật ngữ | Log resize/thu gọn, ẩn sidebar ở Lịch tổng, chuẩn hoá nhãn & copy |

## 4. Cơ chế Migration từ v1.0.33 sang v2.0.0

### 4.1 Nguyên tắc bắt buộc

* **An toàn dữ liệu (Backup trước khi ghi):** Luôn sao lưu bản gốc trước khi chuyển đổi; không ghi đè trực tiếp lên file cấu hình cũ nếu chưa ghi xong file mới.
* **Idempotent (Chạy lại không hỏng):** Có `schemaVersion` và cờ trạng thái migration; mở lại v2.0.0 không migrate lặp hoặc làm mất cấu hình đã chỉnh ở v2.
* **Không làm đứt luồng đang chạy:** Nếu migrate gặp lỗi parse/thiếu trường, app vẫn mở được ở chế độ an toàn (tắt auto-run lịch, bật banner cảnh báo + nút khôi phục backup).
* **Tương thích ngược tạm thời (Rollback):** Hỗ trợ khôi phục nhanh về v1.0.33 trong 1 bước nếu cần hạ phiên bản.

### 4.2 Quy trình thực thi khi khởi động (Electron `main` process)

1. **Phát hiện phiên bản dữ liệu:** Đọc `config.json` (hoặc `.env` / thư mục `userData` hiện tại). Nếu thiếu `schemaVersion` hoặc `schemaVersion < 2`, đánh dấu cần migrate.
2. **Tạo bản sao lưu đóng dấu thời gian:**
   * Lưu vào `<userData>/backups/v1.0.33_<timestamp>/` gồm: `config.json`, bản chụp các thiết lập liên quan, danh sách profile Chrome (không copy đè session đang lock).
3. **Đọc & chuẩn hoá dữ liệu nguồn (Read-only):** Gom key rải rác từ `config.json`, legacy schedule, `subswap/config.yaml` (nếu có) vào bộ nhớ tạm.
4. **Ánh xạ & xử lý xung đột (xem mục 4.3):** Sinh object cấu hình v2.0.0 theo 4 nhánh (`global`, `profiles`, `modules`, `schedule`).
5. **Ghi nguyên tử (Atomic write):** Ghi ra `config.v2.tmp` → verify JSON schema → rename/swap sang `config.json` (hoặc file v2 đích), ghi `migration.log`.
6. **Kiểm tra sau migrate & báo cáo UI:** Hiển thị modal/banner tóm tắt: số trường đã chuyển, danh sách mục cần rà soát tay (ví dụ `FLAG`, profile trùng, chênh lệch follow), kèm nút **Mở thư mục backup** và **Khôi phục v1.0.33**.

### 4.3 Xử lý các ca lệch & phụ thuộc chéo từ v1.0.33

| Tình huống ở v1.0.33 | Cách migrate sang v2.0.0 | Cảnh báo cho người dùng |
| --- | --- | --- |
| **API Admin nằm trong Aff** | Đưa lên `global.adminApi`, trỏ cả `modules.aff` và `modules.tiktok.keywordSource` về đây | Báo đã gom key chung; nhắc kiểm tra quyền truy cập |
| **Human action rải rác** | Đưa mặc định vào `global.humanAction`; giữ `override` nếu Tab Video và Group có giá trị khác nhau rõ rệt | Hiện badge *"Đang dùng cấu hình riêng"* nếu có lệch |
| **2 đường đăng TikTok (Video B5 & Douyin)** | Tạo 2 entry riêng trong `profiles` (`video`, `douyin-tt`), giữ nguyên đường dẫn Chrome cũ | Gắn cờ **[Cần xác nhận tài khoản]** nếu 2 profile trỏ cùng thư mục |
| **Lịch nằm cả ở modal Video lẫn Lịch tổng** | Hợp nhất vào `schedule.slots`; ưu tiên slot đang bật, lưu slot bị đè vào `migration-conflicts.json` | Liệt kê các giờ bị gộp để kiểm tra lại |
| **Lệch tham số follow (3–5 vs 5–20)** | Không tự ép đổi ngầm; giữ giá trị đang chạy trong code + ghi `source: "legacy_runtime"` | Hiện cảnh báo chênh lệch với `.env.example` |
| **Video `FLAG` cũ chỉ có log/Telegram** | Không xoá lịch sử; tạo mục rỗng/chỉ mục tham chiếu trong hàng chờ duyệt nếu còn metadata | Ghi chú *"Bản ghi cũ không có file preview trong app"* |

### 4.4 Cơ chế Rollback về v1.0.33

* **Khi nào kích hoạt:** Người dùng bấm **Khôi phục bản backup v1.0.33** hoặc migrate lỗi ở bước 4–5.
* **Thao tác:** Dừng toàn bộ queue & scheduler → khôi phục `config.json` từ `<userData>/backups/v1.0.33_<latest>/` → ghi `rollback.log` → yêu cầu mở lại bản v1.0.33 (không tự chạy lịch ngay sau rollback).

### 4.5 Checklist nghiệm thu migration

* [ ] Chạy migrate trên bản sao `userData` thật của v1.0.33 không lỗi.
* [ ] File backup tồn tại và đọc được JSON hợp lệ.
* [ ] Chạy thử 1 lượt dry-run / kiểm tra môi trường sau migrate không báo thiếu `X-KEY` hay sai profile.
* [ ] Mở lại app lần 2 không chạy lại migration.
* [ ] Test rollback về v1.0.33 giữ nguyên được lịch & cấu hình cũ.

## 5. Lộ Trình Chuyển Đổi Lên v2.0.0

### Phase A — An toàn & Khử hiểu nhầm (Ưu tiên cao nhất)

* [ ] Header **Runtime Strip** + nút **Dừng tất cả**.
* [ ] Validation trực tiếp trên lưới lịch 24h + rút gọn nhãn ô lịch.
* [ ] Tách cơ chế **Auto-save** và **Draft + Lưu/Huỷ** cho các modal cấu hình.
* [ ] Đổi tên tab `Video FB & TikTok`, bổ sung mở sẵn Facebook khi đăng nhập.
* [ ] Phân cấp thị giác nút *Chạy thật* vs nút *Test*.
* [ ] Triển khai **Cơ chế Migration v1.0.33 → v2.0.0** (backup, atomic write, rollback).

### Phase B — Vận hành & Theo dõi

* [ ] Thanh tiến trình & thống kê `PASS / FLAG / SKIP` cho tab TikTok.
* [ ] Drawer **Hàng chờ duyệt FLAG**.
* [ ] Banner **Hết phiên đăng nhập** cấp global + **Setup Checklist** khởi tạo.
* [ ] Nhãn ghi chú phụ thuộc chéo trong các modal.

### Phase C — Tinh chỉnh UI & Đồng bộ Tài liệu

* [ ] Log panel có thể thu gọn / kéo resize; ẩn sidebar khi ở tab *Lịch tổng*.
* [ ] Chuẩn hoá thuật ngữ, kích thước chữ cho cảnh báo quan trọng, nút *Copy chẩn đoán* lỗi môi trường.
* [ ] Hỗ trợ kéo chọn nhiều giờ & preset lịch nhanh.
* [ ] Cập nhật toàn bộ tài liệu lệch với code (xem mục 6).

## 6. Checklist Đồng Bộ Tài Liệu (Docs vs Code)

| Tài liệu | Nội dung cần cập nhật theo thực tế code |
| --- | --- |
| `README.md` | Bổ sung Xiaohongshu, Douyin, group, affiliate, follow; đổi hướng dẫn nhập giờ `08:00-09:00` → lưới 24 giờ |
| `douyin-localize.md` | Cập nhật vị trí từ màn Test → tab **Đăng TikTok** và đổi tên nút đúng thực tế |
| `douyin-localize.md`, `subswap/README.md` | Đổi mô tả dịch từ *Claude Code CLI* → *server riêng (URL + `X-KEY`)* |
| `video-verification…md` | Đồng bộ quy tắc độ dài/tỷ lệ với `subswap/config.yaml` (tối thiểu 15 giây, nhận ngang/vuông) |
| `.env.example` | Chốt lại mặc định follow (`3–5` hay `5–20` người/lượt) khớp với `config.js` |