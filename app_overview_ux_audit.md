# NTT Auto: tổng quan ứng dụng & rà soát UX sơ bộ

> **Phạm vi:** v1.0.33, ngày 28/12/2026. **Nguồn:** `README.md`, `docs/*`, `subswap/README.md`, `.env.example` và code trong `src/`, `subswap/`.
> Thứ tự hiển thị được kiểm bằng cách render `src/index.html` ở 1320×850 với dữ liệu giả. Chưa chạy luồng đăng thật.
> Khi tài liệu và code khác nhau, báo cáo mô tả theo **code** và ghi chỗ lệch ở mục 4.
> **[Cần làm rõ]** = tài liệu và code không đủ để kết luận.

---

## 1. Tổng quan & Mục tiêu

**Ứng dụng làm gì?** App desktop Windows (Electron) tự động lấy video từ nguồn có sẵn, xử lý lại, rồi đăng lên TikTok và Facebook theo lịch. App điều khiển Chrome thật bằng Playwright và báo kết quả qua Telegram.

| Nhóm việc | Nội dung |
|---|---|
| Đăng video | Pinterest / Xiaohongshu → tải → che sub, hiệu ứng, nhạc nền → TikTok Studio và/hoặc thước phim Facebook |
| Đăng TikTok từ Douyin | Tìm theo từ khoá sản phẩm hoặc kênh → chấm điểm video → dịch, che sub, lồng tiếng Việt → đăng |
| Đăng group Facebook | Đăng 1 bài (chữ + ảnh) vào tối đa 10 group, với tư cách Page |
| Affiliate | Comment link sản phẩm vào reels; đọc sản phẩm TikTok Shop và lấy từ khoá từ admin-service |
| Hoạt động tài khoản | Lướt Facebook / Xiaohongshu / TikTok lúc chờ, follow người dùng TikTok |

**Vấn đề được giải quyết** (suy ra trực tiếp từ tính năng): bớt việc thủ công ở các khâu tìm, tải, Việt hoá, đăng và gắn link, chạy được cả ngày mà không cần ngồi máy.

**Người dùng mục tiêu:** **[Cần làm rõ]**, vì không tài liệu nào nêu. Các dấu hiệu hiện có:
- Một "admin" nhận Telegram, có Page Facebook, tài khoản TikTok và link affiliate Shopee / TikTok Shop.
- Hai mảng nội dung: thú cưng (caption mặc định `#meo`) và đồ gia dụng (từ khoá, câu mẫu lồng tiếng).
- Giao diện đòi hỏi hiểu biết kỹ thuật: Chrome profile, `X-KEY`, API URL, biến môi trường.
- Chưa rõ app chỉ dùng nội bộ hay sẽ giao cho người không rành kỹ thuật.

---

## 2. Kiến trúc & Bố trí giao diện

### 2.1 Khung chung (một cửa sổ)

```
┌ Header: tên · phiên bản · Kiểm tra cập nhật · chip môi trường · ⚙️ Cấu hình chung · chip trạng thái
├ Nav:    🎬 Đăng video Facebook │ 🎵 Đăng TikTok │ 👥 Đăng group Facebook │ 🗓️ Lịch tổng trong ngày
├ Sidebar 230px ┬ Nội dung tab (cuộn riêng)
│ "Lịch đã lên" │
│ (chỉ để xem)  ├ Log dùng chung (cố định 28% chiều cao cửa sổ)
└───────────────┴
```

Tab đang mở được nhớ cho lần mở app sau. Cấu hình nằm trong modal, tách khỏi màn vận hành.

### 2.2 Các màn hình

| Màn | Nút chính | Nội dung |
|---|---|---|
| **Đăng video Facebook** | ▶ Bắt đầu | Tab con **Tiến trình** (7 bước B1–B7, 5 số thống kê) và **Test** (Tính năng / Xử lý video) |
| **Đăng TikTok** | ▶ Chạy lịch | Đăng nhập Douyin + TikTok, 3 cụm nút test. Không có khối tiến trình hay thống kê |
| **Đăng group Facebook** | ▶ Bắt đầu | Đăng thử 1 lượt, đăng nhập, một đoạn hướng dẫn |
| **Lịch tổng trong ngày** | Không có nút nổi bật | 24 ô giờ, mỗi ô chọn 1 việc; 3 ô "tự chạy tab khi mở app"; nút Cập nhật lịch |

### 2.3 Các modal cấu hình

| Modal | Số ô nhập | Nội dung |
|---|---:|---|
| ⚙️ Cấu hình chung | 13 | Thư mục dữ liệu, việc được chạy, server dịch, Chrome, Telegram |
| ⚙️ Đăng video Facebook | 33* | 6 tab: Nguồn crawl, Đăng bài, Lịch đăng, Xử lý video, Human action, Comment link aff |
| ⚙️ Đăng TikTok | 19 | Một trang dài: kênh/từ khoá, lướt, follow, giọng lồng tiếng |
| ⚙️ Đăng group | 4 | Page, group, file bài, thư mục ảnh |

<sub>* Chưa tính các ô URL sinh động theo danh sách nguồn.</sub>

### 2.4 Thứ tự ưu tiên hiển thị

1. **Màu hồng đỏ** nổi nhất, nhưng dùng chung cho ba vai trò: tab nav đang mở, tab con đang mở và nút chạy. Ở màn đầu tiên có 3 khối hồng cùng lúc.
2. **Nút chạy** nằm góc trên trái vùng nội dung, vị trí nhất quán ở 3 tab đăng.
3. **Tab video:** tiếp theo là 7 bước, rồi 5 con số thống kê.
4. **Tab TikTok:** sau hàng nút là các công cụ test, không phải tình trạng lịch.
5. **Log** là khối lớn nhất ở mọi tab, kể cả khi trống.

---

## 3. Luồng thao tác cốt lõi

**Quy tắc chung khi chạy:** 3 tab có 3 bộ lịch bật/tắt riêng, nhưng mọi việc đi qua **một hàng đợi**, mỗi lúc chỉ chạy một việc. Mỗi giờ được chọn = 1 lượt vào phút ngẫu nhiên. Trễ thì chạy khi rảnh; qua 00:00 thì bỏ.

### 3.1 Thiết lập lần đầu và đăng video (Pinterest / Xiaohongshu)
1. Mở app, chờ kiểm tra môi trường (Python, yt-dlp, ffmpeg, Chrome).
2. **Cấu hình chung:** chọn thư mục, nhập Telegram → Lưu.
3. Cùng modal: **Mở Chrome đăng nhập** → đăng nhập các tài khoản → đóng Chrome.
4. **Tab video → Cấu hình:** thêm URL nguồn, caption, nền tảng, hiệu ứng → Lưu.
5. **Lịch tổng:** chọn giờ "Đăng video".
6. Quay lại **tab video → Bắt đầu**.
7. App tự chạy: crawl → lọc trùng → tải → xử lý → TikTok → Facebook → Telegram → xoá file.

### 3.2 Đăng TikTok từ Douyin
1. **Cấu hình chung:** tích "Đăng TikTok" (mặc định tắt), nhập server dịch và `X-KEY`.
2. **Tab TikTok:** Mở Chrome đăng nhập (profile riêng, tách khỏi profile video).
3. **Tab TikTok → Cấu hình:** nhập **cả** kênh **và** từ khoá (thiếu một thì lịch không chạy), chọn giọng → Lưu.
4. **Lịch tổng:** chọn giờ "Đăng TikTok".
5. Quay lại **tab TikTok → Chạy lịch**.
6. App tự chạy: chọn loại video → chấm điểm → `PASS` thì dịch, lồng tiếng, đăng; `FLAG` thì báo Telegram và không đăng; `SKIP` thì chỉ ghi log.

### 3.3 Đăng group Facebook
Cấu hình chung (tích "Đăng group") → tab Group: đăng nhập profile riêng → Cấu hình 4 ô → *(tuỳ chọn)* Đăng thử → Lịch tổng chọn giờ → quay lại tab Group bấm Bắt đầu.

### 3.4 Comment link affiliate
Cấu hình chung (tích "Comment link aff") → tab video → Cấu hình → Comment link aff (trang reels, mẫu comment, API admin) → Lịch tổng chọn giờ → **tab video phải đang chạy**.

### 3.5 Đổi lịch khi đang chạy
Đổi ô giờ → tự lưu, các bộ lịch đang chạy nhận ngay. Với cấu hình khác: tab video cần bấm "Cập nhật lịch"; tab TikTok và Group phải dừng rồi chạy lại.

---

## 4. Điểm nghẽn sơ bộ

Mức độ là đánh giá qua đọc code và giao diện, chưa có dữ liệu người dùng thật.

### 🔴 Cao: dễ làm sai hoặc tưởng app đang chạy

| # | Vấn đề | Bằng chứng |
|---|---|---|
| 1 | **Một mục tiêu phải đi qua nhiều nơi.** Muốn đăng TikTok theo lịch phải qua Cấu hình chung → tab TikTok → modal của tab → Lịch tổng → quay lại tab. Không có checklist hay chỉ báo còn thiếu gì. | Mục 3.2 |
| 2 | **Chọn giờ xong không có nghĩa là sẽ chạy.** Nếu tab tương ứng chưa bật, ô lịch vẫn tô màu bình thường. Cảnh báo chỉ nằm trong log và chỉ hiện khi bấm "Cập nhật lịch". | `main.js:237-251` |
| 3 | **Trạng thái ở header gây hiểu nhầm.** Chip "Đang dừng / Đang chạy" chỉ phản ánh tab video. TikTok đang chạy lịch thì header vẫn ghi "Đang dừng". | `renderer.js:289-295` |
| 4 | **Quy tắc lưu không nhất quán.** Có ô tự lưu, có ô phải bấm Lưu, dù nằm cùng một modal. Bấm "Đóng" không huỷ thay đổi: giá trị vẫn nằm trên form và bị ghi ở lần tự lưu kế tiếp, vì mỗi lần lưu là lưu **toàn bộ** form. | `renderer.js:80-86`, `:248` |
| 5 | **Tên tab không đúng phạm vi.** "Đăng video Facebook" mặc định đăng cả TikTok (bước B5), nên có hai đường đăng TikTok với hai Chrome profile và hai caption. Hai đường dùng cùng hay khác tài khoản: **[Cần làm rõ]**. | `index.html:118`, `:236`; `config.js:19` |

### 🟠 Trung bình: rời rạc, khó theo dõi

| # | Vấn đề | Bằng chứng |
|---|---|---|
| 6 | **Tab TikTok thiếu tiến trình.** Đây là luồng nhiều bước (OCR, dịch, lồng tiếng) nhưng khi chạy theo lịch chỉ theo dõi được qua log và "Lịch đã lên". | `index.html:379-426` |
| 7 | **Video `FLAG` không có chỗ duyệt.** Tài liệu ghi "chờ kiểm tra thủ công", app chỉ gửi link Telegram rồi bỏ, không có danh sách hay nút duyệt. | `tiktokSchedule.js`, `postDouyin` |
| 8 | **Hết phiên Douyin khi chạy lịch không hiện banner.** Banner "Đăng nhập lại" chỉ bật từ các nút test; khi chạy lịch chỉ có log và Telegram. | `renderer.js:454-467` |
| 9 | **Cấu hình phụ thuộc chéo giữa các tab.** Caption TikTok trống thì lấy của tab video. Lướt giữa 2 group dùng Human action của tab video. API admin nằm ở "Comment link aff" nhưng còn cấp từ khoá cho tab TikTok, và giao diện không nói điều này. | `index.html:435`, `:535`; `affKeywords.js` |
| 10 | **Nút đăng thật nằm cạnh nút thử an toàn**, cùng kiểu dáng. Có hộp xác nhận, nhưng nhìn nút thì không phân biệt được. | `index.html:324-346`, `:391-422` |
| 11 | **Hai nút dừng cạnh nhau ở tab TikTok:** "Dừng lịch" và "Dừng" (thực ra là dừng test). Không có nút dừng tất cả cho 3 bộ lịch. | `index.html:382-385` |
| 12 | **Hướng dẫn đăng nhập thiếu bước.** Nút ở tab video mở sẵn Pinterest, Xiaohongshu, TikTok nhưng không mở Facebook, dù Facebook là đích đăng chính của tab. | `main.js:266-273` |

### 🟡 Thấp: bố cục

| # | Vấn đề |
|---|---|
| 13 | Log chiếm chỗ cố định khiến lưới 24 giờ bị cắt hàng cuối (18h–23h) ở kích thước cửa sổ mặc định. |
| 14 | Nhãn "Trống — lướt ngẫu nhiên" bị cắt trong ô lịch; phải chọn từng ô, không chọn được nhiều giờ một lượt. |
| 15 | Lịch hiện ở hai nơi (sidebar và Lịch tổng); ở tab Lịch tổng, sidebar gần như lặp lại. |
| 16 | Nhiều đoạn chú thích dài, chữ 11px, chứa quy tắc quan trọng (ví dụ "đăng thật"). |
| 17 | Thuật ngữ lẫn lộn: "Human action / Lướt", "Bắt đầu / Chạy lịch", "crawl", "aff", tên biến môi trường. |
| 18 | Lỗi môi trường chỉ hiện chi tiết khi rê chuột vào chip hoặc xem log. |

### 📄 Tài liệu lệch với app hiện tại

| Tài liệu ghi | Thực tế trong code |
|---|---|
| README: chỉ mô tả Pinterest → TikTok/Facebook | Đã có thêm Xiaohongshu, Douyin, group, affiliate, follow |
| README: nhập khung giờ dạng chữ `08:00-09:00` | Chọn trên lưới 24 giờ |
| `douyin-localize.md`: màn Test → "Việt hóa Douyin", nút "Mở Chrome Douyin" | Đã chuyển sang tab Đăng TikTok, tên nút khác |
| `douyin-localize.md`, `subswap/README.md`: dịch bằng Claude Code CLI | Dịch qua server riêng (URL + `X-KEY`) |
| `video-verification…md`: bắt buộc 15–90 giây và khung 9:16 | `subswap/config.yaml` chỉ đặt tối thiểu 15 giây, nhận cả ngang/vuông |
| `.env.example`: follow mặc định 3–5 người/lượt | `config.js`: 5–20 người/lượt |

### ❓ Cần làm rõ trước khi đề xuất phương án

1. **[Cần làm rõ]** Ai dùng app: chỉ nội bộ hay cả người không rành kỹ thuật?
2. **[Cần làm rõ]** Tab video và tab TikTok dùng cùng hay khác tài khoản TikTok? Có chủ đích giữ hai đường đăng không?
3. **[Cần làm rõ]** Việc nào làm hằng ngày, việc nào chỉ cài một lần?
4. **[Cần làm rõ]** Các nút Test dành cho người vận hành hay chỉ để phát triển và gỡ lỗi?
5. **[Cần làm rõ]** Video `FLAG` có cần duyệt và đăng ngay trong app không?
6. **[Cần làm rõ]** Follow mặc định 3–5 hay 5–20 người mỗi lượt là đúng?
