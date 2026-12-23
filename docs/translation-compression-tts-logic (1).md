# Quy Chuẩn Dịch Thuật, Biên Soạn Văn Nói & TTS (Translation & TTS Logic)

Tài liệu này chuẩn hóa quy trình xử lý ngôn ngữ ở bước **Translate & Rewrite (trước khi gọi TTS)**. Mục tiêu cốt lõi là dịch **từng câu đánh số (1, 2, 3, 4...) khớp trực tiếp với sub gốc của video**, đảm bảo **sát nghĩa, thuần thục văn nói thường ngày, liền mạch và không bị ngắt nghỉ cứng nhắc**.

---

## 1. Nguyên tắc cốt lõi (Standard Rules)

* **Dịch theo khối đánh số (Segmented & Context-Aware):** Tuyệt đối không dịch rời rạc từng câu riêng lẻ. Luôn gửi kèm các câu trước và sau (sliding window) để AI nắm được mạch câu gốc, đảm bảo các câu `1 -> 2 -> 3 -> 4` nối nhau mượt mà như một đoạn hội thoại liền mạch.
* **Sát nghĩa nhưng phải thuần văn nói:** Bám sát ý nghĩa của sub gốc để khớp hình ảnh trên video (nói đến đâu hình hiện đến đó), nhưng diễn đạt lại theo cách nói tự nhiên của người Việt — bỏ cấu trúc dịch word-by-word khô cứng.
* **Chống ngắt nghỉ vụn vặt (Anti-Choppy Pacing):** Hạn chế tối đa dấu phẩy (`,`) hoặc dấu chấm (`.`) không cần thiết ở giữa câu ngắn. Việc lạm dụng dấu câu khiến giọng đọc AI (TTS) bị khựng, ngắt nghỉ cứng nhắc và mất nhịp tự nhiên.
* **Giữ khung Chủ – Vị & nhất quán xưng hô (Persona Lock):** Cố định một ngôi xưng hô cho toàn bộ video (ví dụ: `mình`). Không cắt cụt câu thành cụm danh từ rời rạc.

---

## 2. Quy chuẩn xử lý mạch câu `1 -> 2 -> 3 -> 4`

Khi video gốc tách một ý dài thành nhiều dòng sub liên tiếp (`[1]`, `[2]`, `[3]`, `[4]`):

1. **Bảo toàn số lượng và thứ tự ID:** Đầu ra phải giữ đúng chỉ số `1, 2, 3, 4` để khớp với timestamp/sub gốc khi render.
2. **Xử lý câu vắt dòng (Cross-Segment Flow):**
   * Nếu câu gốc ở dòng `[1]` chưa hết ý và nối sang dòng `[2]`, **không được tự ý đặt dấu chấm (`.`) kết thúc ở cuối dòng `[1]`**.
   * Dùng từ nối nhẹ (*thì, mà, rồi, là, nên...*) ở đầu dòng sau hoặc để mở tự nhiên để TTS đọc liền hơi/chuyển nhịp mượt mà.
3. **Quy tắc dùng dấu câu cho TTS:**
   * *Lỗi cứng nhắc:* `"Hôm nay, sau khi tan làm, mình về nhà, và tự nấu một bát mì."` (quá nhiều dấu phẩy làm AI đọc khựng từng cụm).
   * *Chuẩn văn nói liền mạch:* `"Hôm nay tan làm về thì mình tự nấu một bát mì nóng."`

---

## 3. Phân tầng xử lý theo loại nội dung

| Tiêu chí | `vlog_story` (Vlog / Sau giờ làm / Chill) | `product_review` (Đồ gia dụng / Review) |
| :--- | :--- | :--- |
| **Độ bám nghĩa** | **Sát nghĩa & giữ trọn cảm xúc gốc.** | **Sát công dụng & thông tin chính** (chuyển văn viết sang văn nói). |
| **Dấu câu / Ngắt nghỉ** | Hạn chế dấu phẩy vụn; ưu tiên câu trôi chảy, êm tai. | Dứt khoát giữa các ý chính, nhưng mượt trong từng câu. |
| **Chính sách cắt từ** | Không nén câu mặc định; chỉ bỏ từ lặp/lỗi OCR. | Gộp từ quảng cáo sáo rỗng, giữ đủ Chủ – Vị. |
| **Xử lý khi vượt slot** | 1\. Giãn nhẹ cảnh tĩnh (`SLOW_VIDEO` `0.85x – 0.90x`).<br>2. Cắt khoảng lặng thừa. | 1\. Diễn đạt lại ngắn gọn hơn nhưng vẫn đủ ý.<br>2. Tăng tốc TTS nhẹ (tối đa `1.10x`). |

---

## 4. Pseudocode tích hợp Pipeline (Dịch theo Batch có ngữ cảnh)

```text
function translate_and_prepare_segments(all_segments, content_type, persona="mình"):
  # Gom theo batch (ví dụ 8-12 câu/lần) để AI hiểu toàn bộ mạch 1, 2, 3, 4...
  batches = chunk_segments(all_segments, size=10, overlap=2)
  translated_map = {}

  for batch in batches:
    # Gửi cả mảng [{id, text_cn, duration_sec}, ...] cho LLM
    draft_list = llm_translate_batch_spoken(
      items=batch,
      content_type=content_type,
      pronoun=persona,
      rules=[
        "keep_exact_ids",
        "faithful_meaning_natural_spoken_vn",
        "minimal_commas_no_stiff_pauses",
        "smooth_transition_between_numbered_lines"
      ]
    )
    for item in draft_list:
      translated_map[item.id] = clean_excess_punctuation(item.text_vn)

  results = []
  for seg in all_segments:
    text_vn = translated_map[seg.id]
    audio = synthesize_tts(text_vn)
    ratio = audio.duration_sec / seg.duration_sec

    if content_type == "vlog_story":
      if ratio <= 1.15:
        action = "KEEP"
      elif ratio <= 1.35:
        action = "SLOW_VIDEO_OR_TRIM_SILENCE"
      else:
        text_vn = llm_polish_slightly_shorter(text_vn, persona, seg.duration_sec)
        audio = synthesize_tts(text_vn)
        action = "TTS_RATE_1_08"
    else: # product_review
      if ratio > 1.25:
        text_vn = llm_rephrase_natural_concise(text_vn, persona, seg.duration_sec)
        audio = synthesize_tts(text_vn)
        ratio = audio.duration_sec / seg.duration_sec
      action = "TTS_RATE_1_10" if ratio > 1.12 else "KEEP"

    results.append({
      "id": seg.id,
      "text_vn": text_vn,
      "audio": audio,
      "action": action
    })

  return results
```

---

## 5. System Prompt mẫu (Dịch Batch `1, 2, 3, 4...`)

```text
Bạn là biên tập viên lời thoại tiếng Việt chuyên dịch video ngắn (dạng {content_type}).
Đầu vào là danh sách các câu phụ đề tiếng Trung được đánh số theo thứ tự 1, 2, 3, 4...

Nhiệm vụ: Dịch sang tiếng Việt SÁT NGHĨA từng câu để khớp hình ảnh video gốc, đồng thời chuyển thành VĂN NÓI TỰ NHIÊN, trôi chảy và liền mạch giữa các câu.

Quy tắc bắt buộc:
1. Giữ đúng thứ tự và số lượng câu theo ID gốc. Không gộp mất dòng, không tự thêm dòng.
2. Dịch sát ý nghĩa gốc nhưng thuần văn nói người Việt, tuyệt đối không dịch cứng word-by-word.
3. Kết nối mượt mà giữa câu trước và câu sau: nếu câu gốc bị tách dòng ở giữa ý, không tự ý đặt dấu chấm ngắt cụt giữa dòng.
4. HẠN CHẾ DẤU PHẨY (,) và dấu ngắt nghỉ vụn vặt để giọng đọc AI (TTS) không bị khựng, cứng nhắc. Chỉ đặt dấu câu khi thực sự cần ngắt ý lớn.
5. Đại từ xưng hô cố định: chỉ dùng "{pronoun}" xuyên suốt video. Giữ rõ cấu trúc Chủ - Vị, không viết cụt ngủn.
6. Trả về JSON mảng thuần: [{"id": 1, "text_vn": "..."}, {"id": 2, "text_vn": "..."}].
```

---

## 6. Guardrails kiểm tra chất lượng trước khi xuất TTS

* **Check khớp ID & số lượng:** Đảm bảo mảng đầu ra từ LLM có đủ đúng `1, 2, 3, 4...` như đầu vào.
* **Check thừa dấu phẩy (`clean_excess_punctuation`):** Cảnh báo hoặc tự động lược bỏ dấu phẩy thừa nếu một câu dưới 10 từ mà chứa `≥ 2` dấu phẩy.
* **Check lệch ngôi (Regex Pronoun Check):** Quét xem có đại từ nào khác với `persona` đã khóa hay không -> nếu có, tự động gọi sửa.
* **Check câu cụt (Choppy Sentence Check):** Đánh dấu lỗi `needs_rewrite` nếu một câu đứng độc lập (không phải câu vắt dòng) bị nén thiếu động từ/vị ngữ chính.