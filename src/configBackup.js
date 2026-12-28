// FEAT-042 BR-12 → BR-14: sao lưu cấu hình v1.0.33 một lần trước khi v2 ghi, và khôi phục bản sao lưu mới nhất
import fs from 'fs';
import path from 'path';

const CONFIG_VERSION = 2;
const PREFIX = 'v1.0.33_';
const TARGETS = 'targets.json'; // tên file trong bản sao lưu → đường dẫn gốc (thư mục dữ liệu có thể đổi sau khi nâng cấp)

// "2026-12-28_09-05-07": xếp theo tên = xếp theo giờ
const stamp = ts => new Date(ts).toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-');

// files: config.json và .env; save: ghi cấu hình. Đã là v2 hoặc máy mới → null; xong → {dir, keys}; lỗi → {error}, không ghi cấu hình
export function migrateConfig({files, root, configVersion, save, now = Date.now(), io = fs}) {
    if (configVersion >= CONFIG_VERSION) return null;
    const dir = path.join(root, PREFIX + stamp(now));
    let copied = false; // đã sao lưu đủ thì giữ lại, kể cả khi bước ghi cấu hình sau đó lỗi
    try {
        const found = files.filter(f => io.existsSync(f));
        let keys = 0;
        if (found.length) {
            io.mkdirSync(dir, {recursive: true});
            for (const file of found) {
                const copy = path.join(dir, path.basename(file));
                io.copyFileSync(file, copy);
                if (!io.readFileSync(copy).equals(io.readFileSync(file))) throw new Error(`Bản sao ${path.basename(file)} không khớp bản gốc`);
                keys = Math.max(keys, io.readFileSync(copy, 'utf8').split(/\r?\n/).filter(l => /^\s*("\w+":|[A-Z0-9_]+\s*=)/.test(l)).length);
            }
            io.writeFileSync(path.join(dir, TARGETS), JSON.stringify(Object.fromEntries(found.map(f => [path.basename(f), f]))));
        }
        copied = true;
        save({configVersion: CONFIG_VERSION});
        return found.length ? {dir, keys} : null;
    } catch (err) {
        if (!copied) try { io.rmSync(dir, {recursive: true, force: true}); } catch { /* bản dở dang, lần mở sau tạo bản khác */ }
        return {error: err.message};
    }
}

export function restoreBackup(root) {
    const names = fs.existsSync(root) ? fs.readdirSync(root).filter(n => n.startsWith(PREFIX)).sort() : [];
    if (!names.length) throw new Error('Không có bản sao lưu cấu hình v1.0.33 nào để khôi phục');
    const dir = path.join(root, names.at(-1));
    const targets = Object.entries(JSON.parse(fs.readFileSync(path.join(dir, TARGETS), 'utf8')));
    for (const [name, file] of targets) { // chép hết ra file tạm rồi mới đổi tên: lỗi giữa chừng thì cấu hình đang dùng còn nguyên
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.copyFileSync(path.join(dir, name), `${file}.tmp`);
    }
    for (const [, file] of targets) fs.renameSync(`${file}.tmp`, file);
    return dir;
}
