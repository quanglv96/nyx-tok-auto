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

// allowNoSub (vlog, BR-8): không ra bản Việt hoá thì chỉ chèn nhạc vào file gốc; sản phẩm (BR-7) trả lỗi "không có sub"
export async function localizeOne(ctx, env, aweme, {quality, headers, dataDir, cfg, allowNoSub = false,
    isRunning = () => true, onChild = () => {}, onProgress = () => {}, io = IO} = {}) {
    const stopped = () => { if (!isRunning()) throw new Error('Đã dừng'); };
    const onLog = line => log('DOUYIN', line);
    const child = {onLog, onChild};
    log('DOUYIN', `⬇️ Tải ${aweme.aweme_id}: ${aweme.desc ?? ''}`);
    const {file, aweme: info} = await io.fetchVideo(ctx, aweme, path.join(dataDir, 'douyin', 'videos'),
        {quality, headers, dataDir, onProgress, onLog});
    await io.verifyDownload(env.ffmpeg, file, info.video?.duration ?? info.duration);
    const captions = await io.findCaptions(info, file, {headers});
    stopped();
    let {output} = await io.vietSub(env.ffmpeg, file, path.join(dataDir, 'subswap'),
        {captions, dub: dubSettings(cfg), translate: cfg, onProgress, onLog: line => log('SUB', line), onChild})
        .finally(() => onChild(null));
    stopped();
    if (!output && allowNoSub) {
        logWarn('DOUYIN', `${aweme.aweme_id}: vlog không có sub tiếng Trung → chỉ chèn nhạc nền`);
        output = await withMusic(env, file, dataDir, {...child, io}).finally(() => onChild(null));
    } else if (output) {
        output = await withMusic(env, output, dataDir, {...child, io}).finally(() => onChild(null));
    }
    stopped();
    if (output) logOk('DOUYIN', `${aweme.aweme_id} → ${output}`);
    else logWarn('DOUYIN', `${aweme.aweme_id}: video không có sub — không render`);
    return {awemeId: aweme.aweme_id, desc: info.desc ?? aweme.desc ?? '', file, output, error: output ? null : 'Video không có sub'};
}
