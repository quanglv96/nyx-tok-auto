// Che sub tiếng Trung in cứng bằng subswap/ (PaddleOCR → ô che kính mờ theo thời gian từng câu)
import fs from 'fs';
import path from 'path';
import {spawn} from 'child_process';

const NO_SUB = 3; // mã thoát của `main.py cover` khi video không có sub
const REJECTED = [4, 5]; // `run --precheck`: video bị FLAG, SKIP (FEAT-033)

let envPromise = null;
// import lười: ensureEnv.js cần electron → pipeline.js vẫn test được bằng node thuần
const subEnv = onStatus => envPromise ??= import('./ensureEnv.js').then(m => m.ensureSubEnv(onStatus)).catch(err => {
    envPromise = null;
    throw err;
});

// → {output: <workDir>/<tên video>/nosub.mp4, hoặc null nếu video không có sub, cmd}
export async function coverSub(ffmpeg, input, workDir, opts = {}) {
    const {code, cmd} = await runSubswap(ffmpeg, ['--work-dir', workDir, 'cover', input], {...opts, resident: true});
    return {output: code === NO_SUB ? null : path.join(workDir, path.parse(input).name, 'nosub.mp4'), cmd};
}

// Việt hóa sub: OCR/sub mềm/caption Douyin → dịch (Claude) → che sub cũ + in sub Việt
// → {output: <workDir>/<tên video>/output.mp4, hoặc null nếu video không có sub, voiced: file ra có giọng Việt, cmd}
// dub: cấu hình giọng lồng tiếng (dubSettings) → ghi đè mục dub của subswap/config.yaml
// translate: cấu hình app → URL/khoá server dịch qua biến môi trường (không qua dòng lệnh để khoá không lộ)
// style: 'vlog' | 'product' → nhịp đọc khi dịch; trống → subswap dùng vlog
// precheck: chấm điểm video trước khi dịch; không đạt → {output: null, verdict: {result: 'FLAG' | 'SKIP', score, reasons}, cmd}
export async function vietSub(ffmpeg, input, workDir, {captions, dub, translate, style, precheck, ...opts} = {}) {
    const args = ['--work-dir', workDir, ...dubArgs(dub), 'run', input, '--mode', 'auto',
        ...(captions ? ['--captions', captions] : []), ...(style ? ['--style', style] : []),
        ...(precheck ? ['--precheck'] : [])];
    const {code, cmd} = await runSubswap(ffmpeg, args, {...opts, env: translateEnv(translate), resident: true});
    const dir = path.join(workDir, path.parse(input).name);
    if (code === NO_SUB) return {output: null, cmd};
    const readState = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    if (REJECTED.includes(code)) return {output: null, verdict: readState().precheck, cmd};
    let voiced = false;
    try {
        const state = readState();
        voiced = state.voiced === true && state.done.includes('dub'); // tắt lồng tiếng sau đó thì done không còn 'dub'
    } catch { /* không đọc được trạng thái → coi như không có giọng */ }
    return {output: path.join(dir, 'output.mp4'), voiced, cmd};
}

// Nghe thử 1 câu với cấu hình giọng → out (.wav)
export async function sayPreview(ffmpeg, text, out, workDir, {dub, ...opts} = {}) {
    await runSubswap(ffmpeg, ['--work-dir', workDir, ...dubArgs(dub), 'say', text, '--out', out], opts);
    return out;
}

const dubArgs = dub => dub ? ['--dub-json', JSON.stringify(dub)] : [];

// cấu hình app (.env) → mục dub của subswap
export const dubSettings = cfg => ({
    enabled: !!cfg.dubEnabled,
    engine: cfg.dubEngine === 'edge' ? 'edge' : 'vieneu',
    vieneu_voice: cfg.dubVoice || 'Mai Anh',
    voice: cfg.dubEdgeVoice || 'vi-VN-HoaiMyNeural',
    speed: Math.min(Math.max(Number(cfg.dubSpeed) || 1, 0.7), 1.5),
    clarity: ['natural', 'clear', 'very_clear'].includes(cfg.dubClarity) ? cfg.dubClarity : 'clear',
    bg_volume: Math.min(Math.max(Number(cfg.dubBgVolume) || 0, 0), 100) / 100,
});

// cấu hình app → biến môi trường subswap đọc; ô trống/khoảng trắng thì không đặt (giữ env/config.yaml cũ)
export const translateEnv = (cfg = {}) => {
    const env = {};
    const url = String(cfg?.translateUrl ?? '').trim();
    const key = String(cfg?.translateKey ?? '').trim();
    if (url) env.NTT_TRANSLATE_URL = url;
    if (key) env.NTT_TRANSLATE_KEY = key;
    return env;
};

const IO = {spawn, subEnv};
const DONE = '@@SUBSWAP_DONE';
const pyEnv = ffmpeg => ({...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', FFMPEG: ffmpeg});
const PY_ERROR = /^\s*[\w.]+(Error|Exception):/;
const ENV_ERROR = /^\s*(AttributeError|ImportError|ModuleNotFoundError):/;
const ENV_HINT = '\nGợi ý: thư viện lồng tiếng lệch phiên bản — cập nhật app để cài lại môi trường lồng tiếng.';

// BR-3: có dòng lỗi Python thì chỉ giữ dòng đó (bỏ traceback); BR-4: lỗi thư viện lệch thì kèm gợi ý
export const failMsg = (code, tail = '') => {
    const lines = String(tail).split(/[\r\n]+/).filter(l => !l.startsWith(DONE));
    const err = lines.filter(l => PY_ERROR.test(l)).pop();
    if (err) return `subswap lỗi (exit ${code}): ${err.trim()}${ENV_ERROR.test(err) ? ENV_HINT : ''}`;
    if (!lines.some(l => l.trim())) return `subswap lỗi (exit ${code})`;
    return `subswap lỗi (exit ${code}):\n${lines.slice(-6).join('\n')}`;
};

// Tiến trình `main.py serve` thường trú: PaddleOCR khởi tạo một lần cho cả phiên app (BR-1).
// {p, key, turn}: turn = lượt đang chạy {onData, done, fail}, null = rảnh
let worker = null;

function startWorker(io, sub, ffmpeg, key) {
    const p = io.spawn(sub.python, [sub.script, 'serve'], {windowsHide: true, env: pyEnv(ffmpeg)});
    const w = {p, key, turn: null};
    const end = () => {
        const t = w.turn;
        w.turn = null;
        return t;
    };
    let buf = '';
    p.stdout.on('data', d => {
        w.turn?.onData(d);
        const lines = (buf + d).split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
            const m = new RegExp(`^${DONE} (-?\\d+)$`).exec(line.trim());
            if (m) end()?.done(Number(m[1]));
        }
    });
    p.stderr.on('data', d => w.turn?.onData(d));
    p.stdin.on('error', () => {}); // ghi vào worker đã chết → lỗi thật báo qua 'close'
    // BR-3: chết/bị huỷ giữa lượt → lượt đó lỗi kèm mã thoát; lượt sau spawn worker mới
    const die = reason => {
        if (worker === w) worker = null;
        end()?.fail(reason);
    };
    p.on('error', die);
    p.on('close', die);
    return w;
}

// worker rảnh (spawn nếu chưa có); bận → null để chạy tiến trình riêng như cũ (BR-4)
function freeWorker(io, sub, ffmpeg) {
    if (worker?.turn) return null;
    const key = [sub.python, sub.script, ffmpeg].join('\n');
    if (worker && worker.key !== key) {
        worker.p.kill();
        worker = null;
    }
    return worker ??= startWorker(io, sub, ffmpeg, key);
}

// resident: lệnh run/cover đi qua worker thường trú; còn lại (say) spawn riêng
async function runSubswap(ffmpeg, subArgs, {onChild, onProgress, onLog, startMsg, env, resident = false, io = IO} = {}) {
    onProgress?.('Kiểm tra môi trường OCR…');
    const sub = await io.subEnv(onProgress);
    const args = [sub.script, ...subArgs];
    const cmd = [sub.python, ...args].map(a => /\s/.test(a) ? `"${a}"` : a).join(' ');
    const warm = resident && worker && !worker.turn;
    const w = resident ? freeWorker(io, sub, ffmpeg) : null;
    onProgress?.(startMsg ?? (warm ? 'Đọc video (OCR đã khởi tạo)…'
        : 'Đọc video + khởi tạo OCR (~10–30s, lần đầu tải thêm model ~100 MB)…'));
    const code = await new Promise((resolve, reject) => {
        let tail = '';
        const finish = code => [0, NO_SUB, ...REJECTED].includes(code) ? resolve(code) : reject(new Error(failMsg(code, tail)));
        const onData = d => {
            tail = (tail + d).slice(-3000);
            // tqdm ghi đè dòng bằng \r: "OCR:  45%|..." → thanh trạng thái; còn lại → log
            for (const line of String(d).split(/[\r\n]+/)) {
                const bar = /^(.+?):\s+(\d+)%\|/.exec(line);
                if (bar) onProgress?.(`${bar[1]} ${bar[2]}%`);
                else if (/subswap: |Error|Traceback/.test(line)) onLog?.(line.replace(/^.*?subswap: /, ''));
            }
        };
        if (w) {
            // worker thoát giữa lượt luôn là lỗi, kể cả mã 0/3/4/5
            w.turn = {onData, done: finish, fail: reason => reject(reason instanceof Error ? reason : new Error(failMsg(reason, tail)))};
            onChild?.(w.p); // huỷ = kill worker (BR-6)
            // env lượt này (khoá dịch) chỉ đi qua stdin, không vào cmd/log (BR-5)
            w.p.stdin.write(`${JSON.stringify({argv: subArgs, env: env ?? {}})}\n`);
            return;
        }
        const p = io.spawn(sub.python, args, {windowsHide: true, env: {...pyEnv(ffmpeg), ...env}});
        onChild?.(p);
        p.stdout.on('data', onData);
        p.stderr.on('data', onData);
        p.on('error', reject);
        p.on('close', finish);
    });
    return {code, cmd};
}
