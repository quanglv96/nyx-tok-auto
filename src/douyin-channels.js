// FEAT-022: video Douyin đã đăng / lỗi theo kênh (D-5) + chọn video mới (BR-3) / video cũ hơn (BR-4)
import fs from 'fs';
import path from 'path';
import {parseInput, DouyinSessionError} from './crawlers/douyin.js';

// FEAT-024 TC-15: lỗi phiên Douyin → Error "SESSION_EXPIRED …" (renderer bật banner đăng nhập lại); lỗi khác giữ nguyên
export function sessionError(e, onExpired = () => {}) {
    if (!(e instanceof DouyinSessionError)) return e;
    onExpired(e);
    return new Error(`SESSION_EXPIRED ${e.message}`);
}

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

// FEAT-024 BR-1: ô nhập nút test Douyin → secUid (link douyin.com/user/… hoặc secUid trần); khác → lỗi
export function parseChannel(input) {
    const s = String(input ?? '').trim();
    if (/^MS4wLjABAAAA[\w.-]+$/.test(s)) return s;
    let target = null;
    try {
        target = parseInput(s);
    } catch { /* báo lỗi chung bên dưới */ }
    if (!target?.secUid) throw new Error('Nhập link kênh Douyin (https://www.douyin.com/user/<mã kênh>) hoặc mã kênh secUid');
    return target.secUid;
}

// FEAT-024 T-1, T-2: hàng chờ vlog (mảng {secUid, awemeId, createTime}); file thiếu/hỏng → []
export function loadQueue(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')).filter(q => q?.awemeId);
    } catch {
        return [];
    }
}

export function saveQueue(file, queue) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(queue));
    fs.renameSync(`${file}.tmp`, file); // tắt giữa chừng không mất hàng chờ
}

export const flagFile = dataDir => path.join(dataDir, 'douyin', 'flagged.json');

// FEAT-042 BR-17: hàng chờ duyệt video FLAG, mới nhất trước; trùng mã → thay bản cũ
export function addFlagged(file, item) {
    saveQueue(file, [item, ...loadQueue(file).filter(q => q.awemeId !== item.awemeId)]);
}

const byNewest = list => [...list].sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0));

// FEAT-024 T-3 (BR-3, BR-4): video mới nhất (theo create_time) chưa có ở lịch sử kênh, đã crawl, hàng chờ → thêm vào
// hàng chờ, trả video; có rồi → null, không ghi gì. Pipeline.checkChannels và nút test dùng chung
export function enqueueNew(list, {store, ids, queueFile, secUid}) {
    const v = pickNew(byNewest(list), store);
    if (!v || ids.has(String(v.aweme_id))) return null;
    const queue = loadQueue(queueFile);
    if (queue.some(q => q.awemeId === String(v.aweme_id))) return null;
    queue.push({secUid, awemeId: String(v.aweme_id), createTime: Number(v.create_time) || 0});
    saveQueue(queueFile, queue);
    return v;
}

// FEAT-024 T-7 (BR-5, BR-6, D-3): video gần nhất trước video cũ nhất của kênh, chưa crawl → ghi lịch sử 'crawled'
// để thành mốc cũ nhất mới; không có → null, lịch sử không đổi
export function claimBackfill(list, {store, ids, secUid}) {
    const v = pickBackfill(byNewest(list).filter(a => !ids.has(String(a.aweme_id))), store, secUid);
    if (v) store.add(secUid, v, 'crawled');
    return v;
}
