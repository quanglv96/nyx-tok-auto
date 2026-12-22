# Logic Dịch Thuật, Rút Gọn & Kiểm Soát Ngôn Ngữ (Translation & TTS Logic)

Tài liệu này mô tả logic xử lý ngôn ngữ ở bước **Translate & Summarize (trước khi gọi TTS)** nhằm đảm bảo bản dịch tiếng Việt **mượt tai, khớp thời lượng đọc, giữ đúng cấu trúc Chủ – Vị và nhất quán đại từ xưng hô**.

---

## 1. Bộ quy tắc xử lý ngôn ngữ

* **Khóa danh sách xưng hô (Persona Lock):**
  * Truyền `persona_pronouns` cố định cho toàn bộ video (ví dụ: `mình` cho vlog trưởng thành/sau giờ làm, hoặc `tôi` / `mình – các bạn`).
  * Tuyệt đối không nhảy đại từ giữa chừng (ví dụ: đầu câu *mình*, giữa câu *tôi*, cuối câu *bạn*).
* **Bảo toàn khung Chủ – Vị tối thiểu:**
  * Khi rút gọn câu để khớp slot thời gian, ưu tiên cắt: **trạng ngữ lặp -> thán từ đệm -> tính từ bổ sung**.
  * **Không được cắt mất Chủ ngữ hoặc Vị ngữ chính** làm câu biến thành cụm danh từ cụt ngủn.
* **Cắt theo cụm nghĩa (Clause Compression):**
  * Không cắt giữa từ hoặc dịch word-by-word. Viết lại thành vế ngắn tự nhiên.
  * *Ví dụ:* `"Cái này thực sự rất hữu ích cho những ai đang ở nhà thuê"` -> `"Món này rất hợp ở nhà thuê"`.
* **Ngân sách âm tiết (Syllable Budget):**
  * Quy đổi `slot_seconds` sang số âm tiết tiếng Việt an toàn:
    * Vlog chill / trưởng thành: `3.5 – 4.2` âm tiết / giây.
    * Review gia dụng nhanh: tối đa `4.8` âm tiết / giây.
* **Tách dòng theo nhịp thở (Sub Chunking):**
  * Chia câu dài theo dấu phẩy/mệnh đề để vừa khớp ngắt nghỉ của TTS, vừa dễ đọc trên màn hình dọc.

---

## 2. Pseudocode tích hợp Pipeline

```text
function prepare_tts_segments(segments, persona="mình", style="chill_adult"):
  target_cps = 3.8 if style == "chill_adult" else 4.6
  results = []

  for seg in segments:
    max_syllables = floor(seg.duration_sec * target_cps)

    # Lần 1: Dịch + rút gọn theo ngữ cảnh
    draft = llm_translate_and_compress(
      text_cn=seg.text_cn,
      prev_context_vn=last_n_lines(results, 2),
      pronoun=persona,
      max_syllables=max_syllables,
      rules=[
        "keep_subject_verb",
        "single_pronoun_only",
        "drop_fillers_first",
        "natural_spoken_vietnamese"
      ]
    )

    if not validate_grammar_and_pronoun(draft, persona):
      draft = llm_repair_grammar(draft, persona)

    tts_audio = synthesize_tts(draft.text_vn)
    ratio = tts_audio.duration_sec / seg.duration_sec

    # Lần 2: Ép gọn mạnh hơn nếu vẫn tràn thời gian
    if ratio > 1.25:
      tighter_max = floor(max_syllables * 0.8)
      draft = llm_compress_strict(draft.text_vn, persona, tighter_max)
      tts_audio = synthesize_tts(draft.text_vn)
      ratio = tts_audio.duration_sec / seg.duration_sec

    # Quyết định nhịp cuối: ưu tiên tự nhiên hơn ép tốc độ đọc
    action = "KEEP"
    if ratio > 1.20:
      action = "SLOW_VIDEO_OR_TRIM_SILENCE" # ví dụ slow xuống 0.85x - 0.90x nếu cảnh tĩnh
    elif ratio > 1.08:
      action = "TTS_RATE_1_08"

    results.append({
      "id": seg.id,
      "text_vn": draft.text_vn,
      "audio": tts_audio,
      "action": action
    })

  return results
```

---

## 3. System Prompt mẫu cho API dịch & rút gọn

```text
Bạn là biên tập viên lời thoại tiếng Việt cho video ngắn (ưu tiên tự nhiên, mượt tai).
Nhiệm vụ: Dịch đoạn thoại tiếng Trung sang tiếng Việt để lồng tiếng TTS, có thể rút gọn nếu cần nhưng PHẢI giữ cấu trúc Chủ - Vị rõ ràng.

Ràng buộc bắt buộc:
1. Đại từ xưng hô cố định: chỉ dùng "{pronoun}" (nếu câu gốc không có đại từ, giữ câu gọn tự nhiên, không tự đổi sang tôi/tớ/bạn).
2. Thứ tự ưu tiên khi cắt từ: bỏ từ đệm/lặp -> gộp mệnh đề phụ -> giữ đủ Chủ ngữ + Động từ chính + Tân ngữ cốt lõi.
3. Không tạo câu cụt thiếu vị ngữ hoặc dịch word-by-word gây cấn tai.
4. Độ dài mục tiêu: tối đa khoảng {max_syllables} âm tiết tiếng Việt.
5. Trả về JSON thuần: {"text_vn": "...", "trimmed": true/false}.
```

---

## 4. Guardrails kiểm tra nhanh trước khi xuất TTS

* **Kiểm tra đại từ bằng Regex:** Quét các đại từ lệch khỏi `persona` (ví dụ đang khóa `mình` mà lọt `tôi`, `cậu`, `bọn mình`) để ép sửa ngay.
* **Kiểm tra động từ cốt lõi:** Nếu `trimmed == true` mà câu bị rút mất hẳn động từ hành động (ví dụ chỉ còn cụm danh từ *"Nồi chiên không dầu"*) -> gắn cờ `needs_rewrite` để gọi LLM sửa lại thay vì đẩy thẳng sang TTS.