// Che sub tiếng Trung in cứng bằng subswap/ (PaddleOCR → ô che kính mờ theo thời gian từng câu)
import path from 'path';
import {spawn} from 'child_process';

const NO_SUB = 3; // mã thoát của `main.py cover` khi video không có sub

let envPromise = null;
// import lười: ensureEnv.js cần electron → pipeline.js vẫn test được bằng node thuần
const subEnv = onStatus => envPromise ??= import('./ensureEnv.js').then(m => m.ensureSubEnv(onStatus)).catch(err => {
    envPromise = null;
    throw err;
});

// → {output: <workDir>/<tên video>/nosub.mp4, hoặc null nếu video không có sub, cmd}
export async function coverSub(ffmpeg, input, workDir, opts = {}) {
    const {code, cmd} = await runSubswap(ffmpeg, ['--work-dir', workDir, 'cover', input], opts);
    return {output: code === NO_SUB ? null : path.join(workDir, path.parse(input).name, 'nosub.mp4'), cmd};
}

// Việt hóa sub: OCR/sub mềm/caption Douyin → dịch (Claude) → che sub cũ + in sub Việt
// → {output: <workDir>/<tên video>/output.mp4, hoặc null nếu video không có sub, cmd}
// dub: cấu hình giọng lồng tiếng (dubSettings) → ghi đè mục dub của subswap/config.yaml
// translate: cấu hình app → URL/khoá server dịch qua biến môi trường (không qua dòng lệnh để khoá không lộ)
export async function vietSub(ffmpeg, input, workDir, {captions, dub, translate, ...opts} = {}) {
    const args = ['--work-dir', workDir, ...dubArgs(dub), 'run', input, '--mode', 'auto', ...(captions ? ['--captions', captions] : [])];
    const {code, cmd} = await runSubswap(ffmpeg, args, {...opts, env: translateEnv(translate)});
    return {output: code === NO_SUB ? null : path.join(workDir, path.parse(input).name, 'output.mp4'), cmd};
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

async function runSubswap(ffmpeg, subArgs, {onChild, onProgress, onLog, startMsg, env} = {}) {
    onProgress?.('Kiểm tra môi trường OCR…');
    const sub = await subEnv(onProgress);
    const args = [sub.script, ...subArgs];
    const cmd = [sub.python, ...args].map(a => /\s/.test(a) ? `"${a}"` : a).join(' ');
    onProgress?.(startMsg ?? 'Đọc video + khởi tạo OCR (~10–30s, lần đầu tải thêm model ~100 MB)…');
    const code = await new Promise((resolve, reject) => {
        const p = spawn(sub.python, args, {windowsHide: true, env: {...process.env, ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', FFMPEG: ffmpeg}});
        onChild?.(p);
        let tail = '';
        const onData = d => {
            tail = (tail + d).slice(-3000);
            // tqdm ghi đè dòng bằng \r: "OCR:  45%|..." → thanh trạng thái; còn lại → log
            for (const line of String(d).split(/[\r\n]+/)) {
                const bar = /^(.+?):\s+(\d+)%\|/.exec(line);
                if (bar) onProgress?.(`${bar[1]} ${bar[2]}%`);
                else if (/subswap: |Error|Traceback/.test(line)) onLog?.(line.replace(/^.*?subswap: /, ''));
            }
        };
        p.stdout.on('data', onData);
        p.stderr.on('data', onData);
        p.on('error', reject);
        p.on('close', code => code === 0 || code === NO_SUB ? resolve(code)
            : reject(new Error(`subswap lỗi (exit ${code}):\n${tail.split(/[\r\n]+/).slice(-6).join('\n')}`)));
    });
    return {code, cmd};
}
