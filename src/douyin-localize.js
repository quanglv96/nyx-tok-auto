// Tải video Douyin → kiểm file → caption Douyin → Việt hoá sub (subswap run --mode auto) → nhạc nền.
// Dùng chung cho test tay (main.js) và pipeline (FEAT-022, D-2).
import path from 'path';
import {log, logOk, logWarn} from './logger.js';
import {dubSettings, vietSub} from './subswap.js';
import {findCaptions} from './crawlers/douyin.js';
import {fetchVideo, verifyDownload} from './douyinFetch.js';
import {transformVideo} from './transform.js';
import {ensureMusic} from './pipeline.js';

const IO = {fetchVideo, verifyDownload, findCaptions, vietSub, ensureMusic, transformVideo};

// Chèn nhạc nền như pipeline B4: hình giữ nguyên (-c:v copy), chỉ trộn nhạc; không tải được nhạc → giữ file cũ
export async function withMusic(env, file, dataDir, {onLog, onChild, io = IO} = {}) {
    const musicPath = await io.ensureMusic(env, path.join(dataDir, 'music'), {onLog, onChild});
    if (!musicPath) {
        logWarn('DOUYIN', '⚠️ Không tải được nhạc nền → giữ video không nhạc');
        return file;
    }
    return (await io.transformVideo(env.ffmpeg, file, {musicPath}, {onLog, onChild})).output;
}

// Không có sub → trả lỗi "không có sub". dubbed = file ra có giọng Việt (FEAT-042 BR-1); precheck: false = bỏ chấm điểm (BR-18)
// followText (FEAT-025 BR-6): câu kêu gọi follow subswap chèn vào quãng nghỉ của giọng lồng tiếng; trống → không chèn
export async function localizeOne(ctx, env, aweme, {quality, headers, dataDir, cfg, precheck = true, followText = '', style,
    isRunning = () => true, onChild = () => {}, onProgress = () => {}, io = IO} = {}) {
    const stopped = () => { if (!isRunning()) throw new Error('Đã dừng'); };
    const onLog = line => log('DOUYIN', line);
    const child = {onLog, onChild};
    log('DOUYIN', `⬇️ Tải ${aweme.aweme_id}: ${aweme.desc ?? ''}`);
    const {file, aweme: info, reused = false} = await io.fetchVideo(ctx, aweme, path.join(dataDir, 'douyin', 'videos'),
        {quality, headers, dataDir, onProgress, onLog});
    // LOGIC-01 (BR-8, AC-13): mỗi bước một dòng log kèm đường dẫn
    log('DOUYIN', `${reused ? '♻️ Dùng lại file đã có' : '✅ Tải xong'}: ${file}`);
    await io.verifyDownload(env.ffmpeg, file, info.video?.duration ?? info.duration);
    const captions = await io.findCaptions(info, file, {headers});
    log('DOUYIN', captions ? '📝 Có caption Douyin' : '📝 Không có caption Douyin → dò sub trên hình');
    stopped();
    const follow = String(followText ?? '').trim();
    const dub = follow ? {...dubSettings(cfg), follow_text: follow} : dubSettings(cfg);
    let {output, verdict, voiced} = await io.vietSub(env.ffmpeg, file, path.join(dataDir, 'subswap'),
        {captions, dub, translate: cfg, style, precheck, onProgress, onLog: line => log('SUB', line), onChild})
        .finally(() => onChild(null));
    stopped();
    const result = {awemeId: aweme.aweme_id, desc: info.desc ?? aweme.desc ?? '', file, reused};
    if (verdict) { // FEAT-033 BR-14: bị FLAG/SKIP → không chèn nhạc, kể cả vlog
        const score = verdict.score == null ? '' : ` (${verdict.score.toFixed(1)} điểm)`;
        const error = `${verdict.result}${score}: ${verdict.reasons.join('; ')}`;
        // lý do đã có từng dòng ở log SUB ngay phía trên
        logWarn('DOUYIN', `Bỏ video ${aweme.aweme_id} (${verdict.result}): không dịch, không lồng tiếng, không đăng`);
        return {...result, output: null, verdict, error};
    }
    if (output) {
        log('DOUYIN', `🎙️ Lồng tiếng xong: ${output}`);
        const base = output;
        output = await withMusic(env, base, dataDir, {...child, io}).finally(() => onChild(null));
        if (output !== base) log('DOUYIN', `🎵 Chèn nhạc xong: ${output}`);
    }
    stopped();
    if (output) logOk('DOUYIN', `${aweme.aweme_id} → ${output}`);
    else logWarn('DOUYIN', `${aweme.aweme_id}: video không có sub — không render (file gốc: ${file})`);
    return {...result, output, dubbed: !!output && voiced === true, error: output ? null : 'Video không có sub'};
}
