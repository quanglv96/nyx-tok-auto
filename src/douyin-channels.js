// FEAT-022: video Douyin đã đăng / lỗi theo kênh (D-5) + chọn video mới (BR-3) / video cũ hơn (BR-4)
import fs from 'fs';
import path from 'path';

// Mỗi dòng "secUid<TAB>awemeId<TAB>createTime<TAB>status", chỉ append; đọc lấy dòng cuối của mỗi awemeId.
// Dòng hỏng (tắt app giữa lúc ghi, sửa tay sai) bị bỏ qua (BR-9).
export class ChannelStore {
    constructor(file) {
        this.file = file;
        this.items = new Map();
        fs.mkdirSync(path.dirname(file), {recursive: true});
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
        for (const line of lines) {
            const [secUid, awemeId, createTime, status] = line.split('\t');
            if (!secUid || !/^\d+$/.test(awemeId ?? '') || !/^\d+$/.test(createTime ?? '') || !status) continue;
            this.items.set(awemeId, {secUid, awemeId, createTime: Number(createTime), status});
        }
    }

    has(id) { return this.items.has(id); }

    add(secUid, aweme, status) {
        const item = {secUid, awemeId: String(aweme.aweme_id), createTime: Number(aweme.create_time) || 0, status};
        this.items.set(item.awemeId, item);
        fs.appendFileSync(this.file, `${secUid}\t${item.awemeId}\t${item.createTime}\t${status}\n`);
    }

    // Video cũ nhất đã ghi của kênh (bỏ mục chưa biết giờ đăng); chưa có → null
    oldest(secUid) {
        let min = null;
        for (const it of this.items.values()) {
            if (it.secUid === secUid && it.createTime && (!min || it.createTime < min.createTime)) min = it;
        }
        return min;
    }
}

// BR-3: video mới nhất của kênh nếu chưa ghi trong store, ngược lại null (mỗi kênh tối đa 1 video / lần kiểm)
export function pickNew(list, store) {
    const v = list[0];
    return v && !store.has(String(v.aweme_id)) ? v : null;
}

// BR-4: video đầu tiên (mới → cũ) cũ hơn video cũ nhất đã ghi của kênh và chưa ghi; kênh chưa ghi gì → video mới nhất
export function pickBackfill(list, store, secUid) {
    const oldest = store.oldest(secUid);
    return list.find(a => !store.has(String(a.aweme_id))
        && (!oldest || (Number(a.create_time) || 0) < oldest.createTime)) ?? null;
}
