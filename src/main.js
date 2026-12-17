import {app, BrowserWindow, ipcMain, dialog, shell, Menu, net} from 'electron';
import fs from 'fs';
import os from 'os';
import {spawn} from 'child_process';
import path from 'path';
import {fileURLToPath} from 'url';
import {bus, log, logError, logOk, logWarn, setLogDir} from './logger.js';
import {loadConfig, saveConfig, autoRunTabs} from './config.js';
import {ensureEnv} from './ensureEnv.js';
import {coverSub, dubSettings, sayPreview, vietSub} from './subswap.js';
import {parseInput, cachedSearch, fetchDetail, fetchUserPosts, findCaptions, DouyinSessionError} from './crawlers/douyin.js';
import {localizeOne} from './douyin-localize.js';
import {douyinHeaders, fetchVideo, verifyDownload} from './douyinFetch.js';
import crypto from 'crypto';
import {Pipeline, IdStore, downloadVideo, ensureMusic} from './pipeline.js';
import {ChannelStore, parseChannel, enqueueNew, claimBackfill, sessionError as toSessionError} from './douyin-channels.js';
import {crawlerFor} from './crawlers/index.js';
import {uploadToTiktok} from './tiktok.js';
import {uploadToFacebook} from './facebook.js';
import {humanSession} from './human.js';
import {transformVideo, tfTag, cmdLine, randomOpts} from './transform.js';
import {openChrome} from './chrome.js';
import {sendTelegram} from './telegram.js';
import {refreshOnStartup, loadLinks, refreshLinks, loadLinksInBackground, affApiChanged, testAdminApi, setAdminFetch} from './affLinks.js';
import {commentReels} from './fbComment.js';
import {GroupScheduler, testRound, stopTestRound} from './fbGroupPost.js';
import {TiktokScheduler} from './tiktokSchedule.js';
import {setupAutoUpdater} from './updater.js';
import {VERSION} from './version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let win = null;
let pipeline = null;
let loginCtx = null;
let envPromise = null;
let autoStarted = false;
let affLoaded = false;   // FEAT-023 BR-7: lấy danh sách SP admin một lần mỗi lần mở app
let testRunning = false; // test tính năng đang chạy — bấm Dừng test thì false
let testChild = null;    // tiến trình subswap của test Douyin đang chạy — Dừng test thì kill

const send = (channel, data) => win?.webContents.send(channel, data);
for (const ch of ['log', 'step', 'stats', 'plan', 'groupPlan', 'douyinPlan']) bus.on(ch, d => send(ch, d));

function checkEnv() {
    envPromise ??= ensureEnv(loadConfig())
        .then(env => {
            send('env', {ok: true});
            return env;
        })
        .catch(err => {
            logError('ENV', err.message);
            send('env', {ok: false, error: err.message});
            envPromise = null; // cho phép thử lại khi bấm Start
            throw err;
        });
    return envPromise;
}

function countIds(dataDir) {
    try {
        return fs.readFileSync(path.join(dataDir, 'crawled_ids.txt'), 'utf8').split(/\r?\n/).filter(Boolean).length;
    } catch {
        return 0;
    }
}

function createWindow() {
    win = new BrowserWindow({
        width: 1320,
        height: 880,
        title: `NTT Auto v${VERSION}`,
        webPreferences: {nodeIntegration: true, contextIsolation: false},
    });
    // Ẩn thanh menu nhưng giữ menu Edit → Ctrl+C/V/X/A/Z vẫn chạy (removeMenu() làm mất các phím tắt này)
    win.setMenu(Menu.buildFromTemplate([{role: 'editMenu'}]));
    win.setMenuBarVisibility(false);
    // Chuột phải trong ô nhập: Cắt / Sao chép / Dán / Chọn tất cả
    win.webContents.on('context-menu', (_, p) => p.isEditable && Menu.buildFromTemplate([
        {role: 'cut', label: 'Cắt'}, {role: 'copy', label: 'Sao chép'}, {role: 'paste', label: 'Dán'},
        {type: 'separator'}, {role: 'selectAll', label: 'Chọn tất cả'},
    ]).popup({window: win}));
    win.loadFile(path.join(__dirname, 'index.html'));
    win.webContents.on('did-finish-load', () => {
        setupAutoUpdater(win);
        send('state', {running: !!pipeline?.running});
        send('fbgroup-state', {running: !!groupScheduler?.running});
        send('tiktok-state', {running: !!tiktokScheduler});
        checkEnv().catch(() => {});
        if (!affLoaded) {
            affLoaded = true;
            loadLinksInBackground(loadConfig());
        }
        // BR-15: chỉ một lần mỗi lần mở app; mỗi tab khởi động độc lập, tab lỗi không chặn tab khác
        const tabs = autoStarted ? [] : autoRunTabs(loadConfig());
        if (tabs.length) autoStarted = true;
        for (const tab of tabs) {
            log('RUN', `🚀 Tự động bắt đầu tab ${{video: 'Đăng video', fbgroup: 'Đăng group', tiktok: 'Đăng TikTok'}[tab]}`);
            if (tab === 'video') startPipeline().catch(err => logError('RUN', err.message));
            else try { (tab === 'tiktok' ? startTiktokScheduler : startGroupScheduler)(); } catch { /* hàm start đã log lỗi */ }
        }
    });
}

// ======================
// IPC
// ======================
ipcMain.handle('refocus', () => {
    win?.blur();
    win?.focus();
});

ipcMain.handle('get-config', () => {
    const cfg = loadConfig();
    return {...cfg, version: VERSION, total: countIds(cfg.dataDir)};
});

ipcMain.handle('save-config', (_, cfg) => {
    const prev = loadConfig();
    saveConfig(cfg);
    const next = loadConfig();
    if (affApiChanged(prev, next)) loadLinksInBackground(next); // FEAT-023 BR-8
    if (app.isPackaged) app.setLoginItemSettings({openAtLogin: !!loadConfig().autoStart});
    setLogDir(path.join(loadConfig().dataDir, 'logs'));
    logOk('CONFIG', 'Đã lưu cấu hình' + (pipeline?.running ? ' — áp dụng từ lần chạy sau' : ''));
});

ipcMain.handle('pick-dir', async () =>
    (await dialog.showOpenDialog(win, {properties: ['openDirectory', 'createDirectory']})).filePaths[0]);

const FILE_FILTERS = {chrome: {name: 'Chrome', extensions: ['exe']}, video: {name: 'Video', extensions: ['mp4', 'mov', 'webm', 'mkv', 'm4v']},
    text: {name: 'Text', extensions: ['txt']}};
ipcMain.handle('pick-file', async (_, kind = 'chrome') =>
    (await dialog.showOpenDialog(win, {properties: ['openFile'], filters: [FILE_FILTERS[kind]]})).filePaths[0]);

// Link (Pinterest pin / link video) → tải gốc vào thư mục test (cache theo link); file trên máy → dùng luôn
async function testInput(env, source) {
    const dir = path.join(loadConfig().dataDir, 'test');
    let input = source;
    if (/^https?:\/\//i.test(source)) {
        const name = `goc_${crypto.createHash('md5').update(source).digest('hex').slice(0, 10)}.mp4`;
        input = path.join(dir, name);
        if (!fs.existsSync(input)) {
            log('TEST', `⬇️ Tải video gốc: ${source}`);
            input = await downloadVideo(env, source, dir, name, {
                onProgress: pct => send('test-progress', `Đang tải ${pct}`),
                onLog: line => log('TEST', line),
            });
            if (!input) throw new Error('Tải video gốc lỗi — xem log');
        }
    } else if (!source || !fs.existsSync(source)) {
        throw new Error('Nhập link video hoặc chọn file');
    }
    return input;
}

// Công cụ test: video nguồn → xử lý theo tuỳ chọn đang chọn trên form
ipcMain.handle('test-transform', async (_, source, opts) => {
    opts = randomOpts(opts); // bật random thì test cũng random như lúc chạy thật
    const env = await checkEnv();
    const input = await testInput(env, source);
    const dir = path.join(loadConfig().dataDir, 'test');
    fs.mkdirSync(dir, {recursive: true});
    const output = path.join(dir, `${path.parse(input).name}__${tfTag(opts)}.mp4`);
    const t = Date.now();
    // giống pipeline: có sub thì che trước, rồi mới áp hiệu ứng
    const sub = opts.subCover ? await coverSub(env.ffmpeg, input, path.join(loadConfig().dataDir, 'subswap'), {
        onProgress: text => send('test-progress', text),
        onLog: line => log('SUB', line),
    }) : null;
    if (sub && !sub.output) log('SUB', 'Không có sub → bỏ qua che sub');
    log('TEST', `🎬 Xử lý ${path.basename(input)} (${tfTag(opts)})`);
    const musicPath = await ensureMusic(env, path.join(loadConfig().dataDir, 'music'), {onLog: line => log('TEST', line)});
    const res = await transformVideo(env.ffmpeg, sub?.output ?? input, {...opts, musicPath}, {
        output,
        onProgress: pct => send('test-progress', `Đang xử lý ${pct}%`),
        onLog: line => log('TEST', line),
    });
    const seconds = (Date.now() - t) / 1000;
    logOk('TEST', `Xong ${path.basename(output)} sau ${seconds.toFixed(1)}s`);
    const cmd = [sub?.output && sub.cmd, cmdLine(env.ffmpeg, res.args)].filter(Boolean).join('\n');
    return {input, output: res.output, cmd, seconds, tag: [sub?.output && 'che sub', tfTag(opts)].filter(Boolean).join(' + ')};
});

// ⬛ Che sub: chỉ che sub (subswap/). Kết quả + file trung gian ở <dataDir>/subswap/<tên video>/
ipcMain.handle('test-sub', async (_, action, source) => {
    const env = await checkEnv();
    const input = await testInput(env, source);
    const t = Date.now();
    log('SUB', `⬛ Che sub ${path.basename(input)}`);
    const {output, cmd} = await coverSub(env.ffmpeg, input, path.join(loadConfig().dataDir, 'subswap'), {
        onProgress: text => send('test-progress', text),
        onLog: line => log('SUB', line),
    });
    if (!output) throw new Error('Không phát hiện sub trong video');
    const seconds = (Date.now() - t) / 1000;
    logOk('SUB', `Xong ${output} sau ${seconds.toFixed(1)}s`);
    return {input, output, cmd, seconds, tag: 'che sub'};
});

ipcMain.handle('show-file', (_, p) => shell.showItemInFolder(p));

async function startPipeline() {
    if (pipeline?.running) return;
    const env = await checkEnv();
    if (loginCtx) await loginCtx.close().catch(() => {});
    pipeline = new Pipeline(loadConfig(), env);
    send('state', {running: true});
    pipeline.start().finally(() => send('state', {running: false}));
}

ipcMain.handle('start', startPipeline);

ipcMain.handle('stop', () => pipeline?.stop());

ipcMain.handle('replan', () => {
    if (pipeline?.running) pipeline.replan(loadConfig());
    else log('RUN', '🗓️ Chưa chạy — lịch mới được lên khi bấm Bắt đầu');
});

// Chrome dùng cho đăng nhập & test tính năng (cùng profile với pipeline → đang chạy thì dùng chung Chrome của pipeline)
async function toolChrome() {
    if (pipeline?.running) {
        if (!pipeline.ctx) throw new Error('Pipeline đang mở Chrome — thử lại sau vài giây');
        return pipeline.ctx;
    }
    if (!loginCtx) {
        loginCtx = await openChrome(loadConfig());
        loginCtx.on('close', () => loginCtx = null);
    }
    return loginCtx;
}

ipcMain.handle('open-chrome', async () => {
    const ctx = await toolChrome();
    const pinterest = ctx.pages()[0] ?? await ctx.newPage();
    await pinterest.goto('https://www.pinterest.com/login/');
    await (await ctx.newPage()).goto('https://www.rednote.com/explore');
    await (await ctx.newPage()).goto('https://www.tiktok.com/tiktokstudio/upload');
    log('CHROME', 'Đã mở Chrome profile — đăng nhập Pinterest + Xiaohongshu + TikTok + Facebook rồi đóng cửa sổ Chrome');
});

// ---------- Test tính năng: chạy riêng từng bước trên Chrome đăng nhập, cfg lấy từ form (chưa cần Lưu) ----------
async function runTest(name, fn, getCtx = toolChrome) {
    if (testRunning) throw new Error('Đang chạy 1 test khác');
    testRunning = true;
    log('TEST', `▶️ ${name}`);
    try {
        const res = await fn(await getCtx());
        logOk('TEST', `Xong: ${name}`);
        return res;
    } finally {
        testRunning = false;
    }
}

// Crawl tới video đầu tiên (không đối chiếu / không ghi crawled_ids) rồi tải về thư mục test
ipcMain.handle('test-crawl', (_, url, cfg) => runTest(`Crawl ${url}`, async ctx => {
    const env = await checkEnv();
    const dir = path.join(loadConfig().dataDir, 'test');
    const videos = crawlerFor(url).crawl(ctx, url, {isRunning: () => testRunning, maxScrolls: Math.max(1, Number(cfg.maxScrolls) || 20)});
    for await (const v of videos) {
        log('TEST', `⬇️ Tải ${v.id}: ${v.url}`);
        const file = await downloadVideo(env, v.url, dir, `crawl_${v.id}.mp4`, {onLog: line => log('TEST', line)});
        if (!file) throw new Error(`Tải video ${v.id} lỗi — xem log`);
        return {...v, file};
    }
    throw new Error(testRunning ? 'Không tìm thấy video nào' : 'Đã dừng');
}));

const needFile = file => { if (!file || !fs.existsSync(file)) throw new Error('Chọn file video để đăng'); };
ipcMain.handle('test-tiktok', (_, file, cfg) => (needFile(file), runTest('Đăng TikTok', ctx => uploadToTiktok(ctx, file, cfg.caption ?? ''))));
ipcMain.handle('test-facebook', (_, file, cfg) => (needFile(file), runTest('Đăng Facebook', ctx => uploadToFacebook(ctx, file, cfg.fbHashtags || cfg.caption))));
ipcMain.handle('test-human', (_, site, minutes, cfg) => runTest(`Human ${site} ${minutes} phút`, ctx =>
    humanSession(ctx, site, Date.now() + Math.max(1, Number(minutes) || 3) * 60_000, () => testRunning, Number(cfg.humanLikeRate) || 0)));
// Comment link aff: cfg từ form (đã Lưu ở renderer), link lấy qua admin (lỗi / chưa cấu hình → link.update)
ipcMain.handle('test-fb-comment', (_, cfg) => runTest('Comment link aff', async ctx => {
    const conf = {...loadConfig(), ...cfg};
    return commentReels(ctx, conf, await loadLinks(conf), {notify: text => sendTelegram(conf, text).catch(() => {}), isRunning: () => testRunning});
}));
// FEAT-023 LOGIC-01: gọi thử API admin bằng giá trị form (chưa cần Lưu), không mở Chrome, không ghi link.update
ipcMain.handle('test-aff-api', (_, cfg) =>
    runTest('Test API admin', () => testAdminApi({...loadConfig(), ...cfg}), async () => null));
// Crawl danh mục SP (link aff) từ URL (trống = Beacons mặc định) → ghi <dataDir>/link.update
ipcMain.handle('test-aff-crawl', (_, url) => runTest('Crawl danh mục sản phẩm', async ctx => {
    const items = await refreshLinks(ctx, loadConfig().dataDir, url || undefined);
    if (!items) throw new Error('Crawl danh mục sản phẩm lỗi — xem log');
    return items.length;
}));
// ---------- Douyin (FEAT-017 GĐ1): profile Chrome riêng <dataDir>/douyin-profile, 1 context dùng chung ----------
let douyinCtx = null;
async function douyinChrome() {
    if (!douyinCtx) {
        const cfg = loadConfig();
        douyinCtx = await openChrome({...cfg, chromeProfileDir: path.join(cfg.dataDir, 'douyin-profile')});
        douyinCtx.on('close', () => douyinCtx = null);
    }
    return douyinCtx;
}

ipcMain.handle('douyin-login', async () => {
    const ctx = await douyinChrome();
    await (ctx.pages()[0] ?? await ctx.newPage()).goto('https://www.douyin.com/');
    await (await ctx.newPage()).goto('https://www.tiktok.com/tiktokstudio/upload'); // D-8: lịch đăng TikTok bằng Chrome này
    log('DOUYIN', 'Đã mở Chrome profile Douyin — đăng nhập cả Douyin (quét QR) và TikTok rồi để cửa sổ mở hoặc đóng');
});

// ---------- Lịch đăng TikTok (FEAT-024 LOGIC-02): chạy độc lập với pipeline tab Facebook ----------
let tiktokScheduler = null; // giữ tới khi dừng hẳn (đang đăng dở thì chưa cho chạy lịch mới)
ipcMain.handle('tiktok-start', () => startTiktokScheduler());

// Dùng chung cho nút Chạy lịch và tự chạy khi mở app
function startTiktokScheduler() {
    if (tiktokScheduler) return;
    try {
        tiktokScheduler = new TiktokScheduler(loadConfig(), {openCtx: douyinChrome, getEnv: checkEnv, kill: killTree});
    } catch (err) {
        logError('DOUYIN', err.message);
        throw err;
    }
    send('tiktok-state', {running: true});
    tiktokScheduler.start().finally(() => {
        tiktokScheduler = null;
        send('tiktok-state', {running: false});
    });
}

ipcMain.handle('tiktok-stop', () => tiktokScheduler?.stop());

// ---------- Đăng group Facebook (FEAT-021): profile Chrome riêng <dataDir>/fbgroup-profile, xếp hàng với pipeline ----------
let fbGroupCtx = null;
let groupScheduler = null;
async function fbGroupChrome() {
    if (!fbGroupCtx) {
        const cfg = loadConfig();
        fbGroupCtx = await openChrome({...cfg, chromeProfileDir: path.join(cfg.dataDir, 'fbgroup-profile')});
        fbGroupCtx.on('close', () => fbGroupCtx = null);
    }
    return fbGroupCtx;
}
const groupDeps = cfg => ({openCtx: fbGroupChrome, getPipeline: () => pipeline, notify: text => sendTelegram(cfg, text).catch(() => {})});

ipcMain.handle('fbgroup-login', async () => {
    const ctx = await fbGroupChrome();
    await (ctx.pages()[0] ?? await ctx.newPage()).goto('https://www.facebook.com/');
    log('FBGROUP', 'Đã mở Chrome profile đăng group — đăng nhập Facebook (tài khoản quản trị Page) rồi đóng cửa sổ');
});

ipcMain.handle('fbgroup-start', () => startGroupScheduler());

// Dùng chung cho nút Bắt đầu tab group và tự chạy khi mở app (BR-15)
function startGroupScheduler() {
    if (groupScheduler?.running) return;
    const cfg = loadConfig();
    try {
        groupScheduler = new GroupScheduler(cfg, groupDeps(cfg));
    } catch (err) {
        logError('FBGROUP', err.message);
        throw err;
    }
    send('fbgroup-state', {running: true});
    groupScheduler.start().finally(() => send('fbgroup-state', {running: false}));
}

ipcMain.handle('fbgroup-stop', () => {
    groupScheduler?.stop();
    stopTestRound();
});

ipcMain.handle('fbgroup-test', () => {
    const cfg = loadConfig();
    log('FBGROUP', '🧪 Đăng thử 1 lượt group');
    return testRound(cfg, groupDeps(cfg));
});

ipcMain.handle('test-douyin', (_, input, count, quality) => runTest(`Việt hóa Douyin ${input}`, async ctx => {
    const {dataDir} = loadConfig();
    const env = await checkEnv();
    try {
        const target = parseInput(input);
        const n = Math.min(Math.max(1, Number(count) || 1), 20);
        let awemes;
        if (target.keyword) awemes = await cachedSearch(ctx, target, n, {dataDir, isRunning: () => testRunning});
        else if (target.secUid) awemes = (await fetchUserPosts(ctx, target, {dataDir, isRunning: () => testRunning})).slice(0, n);
        else awemes = [await fetchDetail(ctx, target, {dataDir})];
        if (!awemes.length) throw new Error('Không tìm thấy video nào');
        const headers = await douyinHeaders(ctx);
        const results = [];
        for (const aweme of awemes) {
            if (!testRunning) throw new Error('Đã dừng');
            try {
                results.push(await localizeOne(ctx, env, aweme, {quality, headers, dataDir, cfg: loadConfig(),
                    isRunning: () => testRunning, onChild: p => testChild = p,
                    onProgress: text => send('test-progress', `[${aweme.aweme_id}] ${text}`)}));
            } catch (e) {
                if (e instanceof DouyinSessionError) throw e;
                if (!testRunning) throw new Error('Đã dừng'); // subswap bị kill do bấm Dừng test
                logError('DOUYIN', `${aweme.aweme_id}: ${e.message}`);
                results.push({awemeId: aweme.aweme_id, desc: aweme.desc ?? '', output: null, error: e.message});
            }
        }
        return results;
    } catch (e) {
        if (e instanceof DouyinSessionError) {
            logError('DOUYIN', `Phiên Douyin hỏng: ${e.reason}`);
            throw new Error(`SESSION_EXPIRED ${e.message}`);
        }
        throw e;
    }
}, douyinChrome));

// ---------- FEAT-024: 3 nút test Douyin theo kênh, dùng chung logic lịch TikTok (D-2) ----------
let lastDouyinTest = null; // BR-7: video vừa tìm ở nút 1/2 → {secUid, aweme}

// D-5: lịch TikTok đang chạy → dùng chính store/ids của nó (tránh lệch dữ liệu trong bộ nhớ); không → mở từ file
function douyinStores(dataDir) {
    if (tiktokScheduler) return {store: tiktokScheduler.store, ids: tiktokScheduler.ids, queueFile: tiktokScheduler.queueFile};
    return {store: new ChannelStore(path.join(dataDir, 'douyin', 'channels.txt')),
        ids: new IdStore(path.join(dataDir, 'crawled_ids.txt')), queueFile: path.join(dataDir, 'douyin', 'queue.json')};
}

const sessionError = e => toSessionError(e, s => logError('DOUYIN', `Phiên Douyin hỏng: ${s.reason}`));

const videoInfo = v => ({awemeId: String(v.aweme_id), desc: v.desc ?? '', createTime: Number(v.create_time) || 0});

// BR-1: kiểm ô nhập TRƯỚC runTest (runTest mở Chrome Douyin)
ipcMain.handle('douyin-test-new', (_, input) => {
    const secUid = parseChannel(input);
    return runTest(`Crawl video mới kênh ${secUid}`, async ctx => {
        const {dataDir} = loadConfig();
        try {
            const list = await fetchUserPosts(ctx, {secUid}, {dataDir, isRunning: () => testRunning});
            const v = enqueueNew(list, {...douyinStores(dataDir), secUid});
            if (!v) throw new Error('Không có video mới');
            lastDouyinTest = {secUid, aweme: v};
            log('DOUYIN', `📥 Kênh ${secUid}: video mới ${v.aweme_id} vào hàng chờ vlog`);
            return videoInfo(v);
        } catch (e) {
            throw sessionError(e);
        }
    }, douyinChrome);
});

ipcMain.handle('douyin-test-backfill', (_, input) => {
    const secUid = parseChannel(input);
    return runTest(`Lấy video cũ hơn kênh ${secUid}`, async ctx => {
        const cfg = loadConfig();
        try {
            const stores = douyinStores(cfg.dataDir);
            const list = await fetchUserPosts(ctx, {secUid}, {dataDir: cfg.dataDir, isRunning: () => testRunning,
                untilId: stores.store.oldest(secUid)?.awemeId, maxScrolls: Math.max(1, Number(cfg.maxScrolls) || 20)});
            const v = claimBackfill(list, {...stores, secUid});
            if (!v) throw new Error('Kênh không còn video cũ hơn');
            lastDouyinTest = {secUid, aweme: v};
            log('DOUYIN', `📼 Kênh ${secUid}: video cũ hơn ${v.aweme_id} đã ghi lịch sử kênh`);
            return videoInfo(v);
        } catch (e) {
            throw sessionError(e);
        }
    }, douyinChrome);
});

// BR-7, D-4: lấy link mới (link API có hạn) rồi lồng tiếng như test-douyin; chỉ lưu file, không đăng TikTok
ipcMain.handle('douyin-test-dub', (_, quality) => {
    if (!lastDouyinTest) throw new Error('Chưa có video: bấm Crawl video mới hoặc Lấy video cũ hơn trước');
    const {aweme_id: awemeId} = lastDouyinTest.aweme;
    return runTest(`Lồng tiếng video Douyin ${awemeId}`, async ctx => {
        const {dataDir} = loadConfig();
        const env = await checkEnv();
        try {
            const aweme = await fetchDetail(ctx, {awemeId: String(awemeId)}, {dataDir});
            const res = await localizeOne(ctx, env, aweme, {quality, headers: await douyinHeaders(ctx), dataDir, cfg: loadConfig(),
                isRunning: () => testRunning, onChild: p => testChild = p,
                onProgress: text => send('test-progress', `[${awemeId}] ${text}`)});
            // LOGIC-01 (BR-8, D-6): không sub vẫn trả object để renderer hiện đường dẫn file gốc và lý do
            const {file, reused, output, error} = res;
            return {awemeId: String(awemeId), file, reused, output, error};
        } catch (e) {
            if (!testRunning && !(e instanceof DouyinSessionError)) throw new Error('Đã dừng');
            throw sessionError(e);
        }
    }, douyinChrome);
});

// Nghe thử giọng lồng tiếng với cấu hình đang chọn trên form (chưa cần Lưu) → đường dẫn .wav để renderer phát
ipcMain.handle('dub-preview', async (_, text, form) => {
    const {dataDir} = loadConfig();
    const env = await checkEnv();
    const out = path.join(dataDir, 'subswap', 'preview', `preview_${Date.now()}.wav`);
    fs.rmSync(path.dirname(out), {recursive: true, force: true}); // chỉ giữ bản nghe thử mới nhất
    const dub = dubSettings({...loadConfig(), ...form});
    log('DUB', `🔊 Nghe thử: ${dub.engine === 'vieneu' ? dub.vieneu_voice : dub.voice}, tốc độ ×${dub.speed}, ${dub.clarity}`);
    await sayPreview(env.ffmpeg, String(text || '').trim() || 'Xin chào, đây là giọng đọc thử.', out, path.join(dataDir, 'subswap'), {
        dub, startMsg: 'Nạp giọng đọc (VieNeu lần đầu tải model, ~30–60s)…',
        onProgress: t => send('test-progress', `🔊 ${t}`), onLog: line => log('DUB', line),
    });
    send('test-progress', '🔊 Đã tạo giọng thử');
    return out;
});

// Kill cả cây tiến trình subswap đang chạy (python → ffmpeg / claude)
function killTree(p) {
    if (!p?.pid || p.exitCode !== null) return;
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], {windowsHide: true});
    else p.kill('SIGKILL');
}

// Dừng test: tắt cờ + kill tiến trình đang chạy, không chờ hết video
ipcMain.handle('test-stop', () => {
    if (testRunning) log('TEST', '⏹️ Đang dừng test...');
    testRunning = false;
    killTree(testChild);
});

ipcMain.handle('test-telegram', async () => {
    if (!(await sendTelegram(loadConfig(), '🔔 Test thông báo từ NTT Auto'))) throw new Error('Chưa nhập Bot token / Admin');
    logOk('TELEGRAM', 'Đã gửi tin test');
});

ipcMain.handle('open-data-dir', () => {
    const dir = loadConfig().dataDir;
    fs.mkdirSync(dir, {recursive: true});
    return shell.openPath(dir);
});

ipcMain.handle('recheck-env', () => {
    envPromise = null;
    return checkEnv();
});

// ======================
// APP
// ======================
app.whenReady().then(() => {
    setLogDir(path.join(loadConfig().dataDir, 'logs'));
    if (app.isPackaged) app.setLoginItemSettings({openAtLogin: !!loadConfig().autoStart});
    setAdminFetch(net.fetch); // FEAT-023 BR-11: gọi admin qua mạng Chromium (proxy/VPN hệ thống), trước mọi lần loadLinks
    createWindow();
    refreshOnStartup(loadConfig()).catch(err => logError('AFF', err.message)); // chạy nền, không chặn UI
});

app.on('window-all-closed', async () => {
    pipeline?.stop();
    tiktokScheduler?.stop();
    await loginCtx?.close().catch(() => {});
    app.quit();
});
