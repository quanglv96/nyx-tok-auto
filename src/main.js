import {app, BrowserWindow, ipcMain, dialog, shell, Menu, net} from 'electron';
import fs from 'fs';
import os from 'os';
import {spawn} from 'child_process';
import path from 'path';
import {fileURLToPath} from 'url';
import {bus, log, logError, logOk, logWarn, setLogDir} from './logger.js';
import {loadConfig, saveConfig, autoRunTabs, configFiles} from './config.js';
import {migrateConfig, restoreBackup} from './configBackup.js';
import {setupStatus, diagnostics} from './setupStatus.js';
import {authAlerts} from './authAlerts.js';
import {ensureEnv} from './ensureEnv.js';
import {coverSub, dubSettings, sayPreview, vietSub} from './subswap.js';
import {fetchDetail, fetchUserPosts, findCaptions, parseVideo, loadSession, DouyinSessionError} from './crawlers/douyin.js';
import {localizeOne} from './douyin-localize.js';
import {douyinHeaders, fetchVideo, verifyDownload} from './douyinFetch.js';
import crypto from 'crypto';
import {Pipeline, IdStore, downloadVideo, ensureMusic} from './pipeline.js';
import {ChannelStore, parseChannel, enqueueNew, claimBackfill, loadQueue, saveQueue, flagFile, sessionError as toSessionError} from './douyin-channels.js';
import {crawlerFor} from './crawlers/index.js';
import {uploadToTiktok} from './tiktok.js';
import {uploadToFacebook} from './facebook.js';
import {humanSession} from './human.js';
import {transformVideo, tfTag, cmdLine, randomOpts} from './transform.js';
import {openChrome} from './chrome.js';
import {sendTelegram} from './telegram.js';
import {refreshOnStartup, loadLinks, refreshLinks, loadLinksInBackground, affApiChanged, testAdminApi, setAdminFetch} from './affLinks.js';
import {runAffJob} from './affJob.js';
import {startServer, startTunnel} from './affTunnel.js';
import {commentReels} from './fbComment.js';
import {GroupScheduler, groupRun, testRound, stopTestRound} from './fbGroupPost.js';
import {TiktokScheduler, todayVerdicts} from './tiktokSchedule.js';
import {setDayConfig} from './dayPlan.js';
import dayOverview from './dayOverview.cjs';
import {followUsers} from './tiktokFollow.js';
import {runJob, jobState} from './jobQueue.js';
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
let envResult = null;    // {ok, error} của lần kiểm môi trường gần nhất
let upgrade = null;      // kết quả sao lưu cấu hình lúc lên v2 (FEAT-042 BR-12, BR-13): {dir, keys} | {error} | null

const send = (channel, data) => win?.webContents.send(channel, data);
for (const ch of ['log', 'step', 'stats', 'plan', 'tiktokStep', 'groupPlan', 'douyinPlan']) bus.on(ch, d => send(ch, d));

function checkEnv() {
    envPromise ??= ensureEnv(loadConfig())
        .then(env => {
            envResult = {ok: true};
            send('env', envResult);
            return env;
        })
        .catch(err => {
            logError('ENV', err.message);
            envResult = {ok: false, error: err.message};
            send('env', envResult);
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

// FEAT-039: hỏi việc đọc sản phẩm, hẹn lượt sau khi lượt này xong nên không chạy chồng; lỗi kéo dài chỉ log một lần
const AFF_JOB_MS = 30_000;
let affJobError = '';
let affTimer = null;
let affPolling = false;
let affTunnel = null;
// Cũng được gọi khi admin báo có việc: đang chạy thì bỏ qua, luôn chỉ có một vòng hỏi
async function pollAffJob() {
    if (affPolling) return;
    affPolling = true;
    clearTimeout(affTimer);
    try {
        await runAffJob(loadConfig(), {openCtx: douyinChrome});
        affJobError = '';
    } catch (err) {
        if (err.message !== affJobError) logWarn('AFF', `Hỏi việc đọc sản phẩm lỗi, sẽ thử lại: ${err.message}`);
        affJobError = err.message;
    }
    affPolling = false;
    affTimer = setTimeout(pollAffJob, AFF_JOB_MS);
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
        const tabs = autoStarted || upgrade?.error ? [] : autoRunTabs(loadConfig());
        if (tabs.length) autoStarted = true;
        for (const tab of tabs) {
            log('RUN', `🚀 Tự động bắt đầu tab ${{video: 'Video FB & TikTok', fbgroup: 'Đăng group', tiktok: 'Đăng TikTok'}[tab]}`);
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
    return {...cfg, version: VERSION, total: countIds(cfg.dataDir), upgrade};
});

// ---------- FEAT-042: trạng thái chung cho header, lưới lịch, banner; Dừng tất cả; sao lưu cấu hình ----------
const backupRoot = () => path.join(app.getPath('userData'), 'backups');
const migrate = () => migrateConfig({files: configFiles(), root: backupRoot(), configVersion: loadConfig().configVersion, save: saveConfig});
const profileDirs = cfg => ({
    video: cfg.chromeProfileDir || path.join(cfg.dataDir, 'chrome-profile'),
    tiktok: path.join(cfg.dataDir, 'douyin-profile'),
    group: path.join(cfg.dataDir, 'fbgroup-profile'),
});

// renderer hỏi mỗi 2 giây (D-2)
ipcMain.handle('runtime', () => {
    const cfg = loadConfig();
    return {
        job: jobState.label || (testRunning || groupRun.testing ? 'Test tính năng' : ''),
        lanes: {video: !!pipeline?.running, group: !!groupScheduler?.running, tiktok: !!tiktokScheduler?.running},
        auth: [...(loadSession(cfg.dataDir).status === 'expired' ? ['tiktok:Douyin'] : []), ...authAlerts()],
        flags: loadQueue(flagFile(cfg.dataDir)).length,
        verdicts: todayVerdicts(cfg.dataDir),
        profiles: Object.fromEntries(Object.entries(profileDirs(cfg)).map(([tab, dir]) => [tab, path.basename(dir)])),
    };
});

ipcMain.handle('setup-status', () => {
    const cfg = loadConfig();
    return setupStatus(cfg, {envOk: !!envResult?.ok, profiles: profileDirs(cfg)});
});

ipcMain.handle('diagnostics', () => diagnostics({version: VERSION, system: `${os.type()} ${os.release()} ${os.arch()}`,
    error: envResult?.error, cfg: loadConfig()}));

function stopAll() {
    log('RUN', '⏹️ Dừng tất cả');
    pipeline?.stop();
    groupScheduler?.stop();
    tiktokScheduler?.stop();
    stopTestRound();
    stopTest();
}
ipcMain.handle('stop-all', stopAll);

ipcMain.handle('restore-config', () => {
    stopAll();
    logOk('CONFIG', `Đã khôi phục cấu hình v1.0.33 từ ${restoreBackup(backupRoot())} — app sẽ đóng`);
    app.quit();
});

ipcMain.handle('save-config', (_, cfg) => {
    if (upgrade?.error) { // BR-13: chưa có bản sao lưu thì không ghi đè cấu hình v1.0.33; thử sao lưu lại trước
        upgrade = migrate();
        if (upgrade?.error) throw new Error(`Chưa lưu cấu hình vì chưa sao lưu được bản v1.0.33: ${upgrade.error}`);
    }
    const prev = loadConfig();
    saveConfig(cfg);
    const next = loadConfig();
    if (affApiChanged(prev, next)) loadLinksInBackground(next); // FEAT-023 BR-8
    applyAffTunnel(next);
    const dayChanged = setDayConfig(next); // FEAT-029 BR-2: bảng tổng đổi giờ → mọi bộ lịch đang chạy lên lại ngay
    if (app.isPackaged) app.setLoginItemSettings({openAtLogin: !!loadConfig().autoStart});
    setLogDir(path.join(loadConfig().dataDir, 'logs'));
    const later = dayChanged ? ' — lịch tổng áp dụng ngay, mục khác từ lần chạy sau' : ' — áp dụng từ lần chạy sau';
    logOk('CONFIG', 'Đã lưu cấu hình' + (pipeline?.running ? later : ''));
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
    else if (groupScheduler?.running || tiktokScheduler) log('RUN', '🔄 Đã cập nhật lịch theo cấu hình mới'); // 2 lịch này tự lên lại lúc lưu cấu hình
    else log('RUN', '🗓️ Chưa chạy — lịch mới được lên khi bấm Bắt đầu');

    // BUG-007 BR-7: việc từ giờ hiện tại thuộc tab chưa chạy → cảnh báo, không tự bật tab
    const lanes = {video: pipeline?.running, group: groupScheduler?.running, tiktok: tiktokScheduler?.running};
    const idle = dayOverview.idleHours(dayOverview.allowedHours(loadConfig()), lanes, new Date().getHours());
    for (const [kind, name] of Object.entries(dayOverview.DAY_JOBS)) {
        const waiting = idle.filter(e => e.kind === kind);
        if (waiting.length) logWarn('RUN', `⚠️ ${name} (${waiting.map(e => `${e.hour}h`).join(', ')}) sẽ không chạy: tab ${waiting[0].tab} chưa chạy`);
    }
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
    await (await ctx.newPage()).goto('https://www.facebook.com/');
    log('CHROME', 'Đã mở Chrome profile — đăng nhập Pinterest + Xiaohongshu + TikTok + Facebook rồi đóng cửa sổ Chrome');
});

// ---------- Test tính năng: chạy riêng từng bước trên Chrome đăng nhập, cfg lấy từ form (chưa cần Lưu) ----------
async function runTest(name, fn, getCtx = toolChrome) {
    if (testRunning) throw new Error('Đang chạy 1 test khác');
    testRunning = true;
    log('TEST', `▶️ ${name}`);
    try {
        const res = await fn(await getCtx());
        // FEAT-033: video bị FLAG/SKIP hoặc không có sub → không có file ra, không báo "Xong"
        if (res?.output === null) logWarn('TEST', `Không có file lồng tiếng: ${name} → ${res.error}`);
        else logOk('TEST', `Xong: ${name}`);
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
ipcMain.handle('test-human', (_, site, minutes, cfg) => runTest(`Lướt tự nhiên ${site} ${minutes} phút`, ctx =>
    humanSession(ctx, site, Date.now() + Math.max(1, Number(minutes) || 3) * 60_000, () => testRunning, Number(cfg.humanLikeRate) || 0),
    site === 'tiktok' ? douyinChrome : toolChrome)); // D-19: lướt TikTok đúng Chrome mà lịch TikTok dùng
// Gắn link aff: cfg từ form (đã Lưu ở renderer), link lấy qua admin (lỗi / chưa cấu hình → link.update)
ipcMain.handle('test-fb-comment', (_, cfg) => runTest('Gắn link aff', async ctx => {
    const conf = {...loadConfig(), ...cfg};
    return commentReels(ctx, conf, await loadLinks(conf), {notify: text => sendTelegram(conf, text).catch(() => {}), isRunning: () => testRunning});
}));
// FEAT-030: follow THẬT 1 lượt bằng Chrome tab Đăng TikTok, cfg từ form; xếp hàng chung với các việc theo lịch
ipcMain.handle('test-tiktok-follow', (_, cfg) => runTest('Follow TikTok', async ctx => {
    const conf = {...loadConfig(), ...cfg};
    const res = await runJob('Follow TikTok (chạy thử)', () => followUsers(ctx, conf,
        {notify: text => sendTelegram(conf, text).catch(() => {}), isRunning: () => testRunning}), {valid: () => testRunning});
    if (res.dropped) throw new Error('Đã dừng');
    return res;
}, douyinChrome));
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
let testFlow = null;        // bản TiktokScheduler tạm của nút Test 1 luồng (D-14: không chạy cùng lúc với lịch)
ipcMain.handle('tiktok-start', () => startTiktokScheduler());

// Dùng chung cho nút Chạy lịch và tự chạy khi mở app
function startTiktokScheduler() {
    if (tiktokScheduler) return;
    try {
        if (testFlow) throw new Error('Đang test 1 luồng: chờ xong hoặc bấm Dừng');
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
const groupDeps = cfg => ({openCtx: fbGroupChrome, notify: text => sendTelegram(cfg, text).catch(() => {})});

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

// BR-7, D-4: lấy link mới (link API có hạn) rồi lồng tiếng; chỉ lưu file, không đăng TikTok
// FEAT-033: có link video thì chạy trên link đó, trống thì dùng video vừa tìm ở nút 1/2
ipcMain.handle('douyin-test-dub', (_, quality, link) => {
    const hasLink = Boolean(link?.trim());
    if (!hasLink && !lastDouyinTest) throw new Error('Chưa có video: bấm Crawl video mới hoặc Lấy video cũ hơn trước, hoặc dán link video');
    const target = hasLink ? parseVideo(link) : {awemeId: String(lastDouyinTest.aweme.aweme_id)};
    return runTest(`Lồng tiếng video Douyin ${target.awemeId ?? target.shortUrl}`, async ctx => {
        const {dataDir} = loadConfig();
        const env = await checkEnv();
        try {
            const aweme = await fetchDetail(ctx, target, {dataDir});
            const awemeId = aweme.aweme_id;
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

// BUG-01: Test 1 luồng — chạy luồng thật của lịch TikTok với 1 video, ĐĂNG THẬT (BR-19 → BR-21)
ipcMain.handle('douyin-test-flow', async (_, type) => {
    if (tiktokScheduler) throw new Error('Lịch đăng TikTok đang chạy: bấm Dừng lịch rồi test lại');
    if (testRunning || testFlow) throw new Error('Đang chạy 1 test khác');
    const kind = type === 'vlog' ? 'vlog' : 'product';
    // tạo trước runTest (runTest mở Chrome) → thiếu cấu hình thì báo ngay
    const flow = testFlow = new TiktokScheduler(loadConfig(), {openCtx: douyinChrome, getEnv: checkEnv, kill: killTree, kind});
    try {
        return await runTest(`Test 1 luồng (${kind === 'vlog' ? 'video từ kênh' : 'video sản phẩm'})`, async () => {
            if (!testRunning) throw new Error('Đã dừng'); // bấm Dừng lúc Chrome đang mở
            return {...videoInfo(await flow.runOnce(kind)), posted: true};
        }, douyinChrome);
    } catch (e) {
        throw sessionError(e);
    } finally {
        testFlow = null;
    }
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
ipcMain.handle('test-stop', () => stopTest());
function stopTest() {
    if (testRunning) log('TEST', '⏹️ Đang dừng test...');
    testRunning = false;
    testFlow?.stop();
    killTree(testChild);
}

// ---------- FEAT-042 BR-17 → BR-19: hàng chờ duyệt video FLAG ----------
ipcMain.handle('flag-list', () => loadQueue(flagFile(loadConfig().dataDir)));
ipcMain.handle('flag-skip', (_, awemeId) => {
    const file = flagFile(loadConfig().dataDir);
    saveQueue(file, loadQueue(file).filter(q => q.awemeId !== awemeId));
});
// Lịch TikTok đang chạy → xếp hàng trên chính lịch đó; không → bản tạm giữ ở testFlow để Dừng tất cả dừng được
ipcMain.handle('flag-approve', async (_, awemeId) => {
    if (tiktokScheduler) {
        if (!tiktokScheduler.running) throw new Error('Lịch đăng TikTok đang dừng dở — thử lại sau vài giây');
        return tiktokScheduler.approve(awemeId);
    }
    if (testRunning || testFlow) throw new Error('Đang chạy 1 test hoặc lượt duyệt khác');
    testFlow = new TiktokScheduler(loadConfig(), {openCtx: douyinChrome, getEnv: checkEnv, kill: killTree, kind: 'flag'});
    try {
        await testFlow.approve(awemeId);
    } finally {
        testFlow = null;
    }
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
    upgrade = migrate();
    if (upgrade?.error) logError('CONFIG', `Không sao lưu được cấu hình v1.0.33: ${upgrade.error} — không tự chạy lịch nào`);
    else if (upgrade) logOk('CONFIG', `Đã sao lưu cấu hình v1.0.33 vào ${upgrade.dir}`);
    if (app.isPackaged) app.setLoginItemSettings({openAtLogin: !!loadConfig().autoStart});
    setAdminFetch(net.fetch); // FEAT-023 BR-11: gọi admin qua mạng Chromium (proxy/VPN hệ thống), trước mọi lần loadLinks
    createWindow();
    affTimer = setTimeout(pollAffJob, AFF_JOB_MS);
    const cfg = loadConfig();
    refreshOnStartup(cfg).catch(err => logError('AFF', err.message)); // chạy nền, không chặn UI
    applyAffTunnel(cfg);
});

let affServer = null;
let affApplied = ''; // token, cổng, khoá của lần mở cổng thành công gần nhất
let affQueue = Promise.resolve();
// FEAT-039, FEAT-049: gọi lúc mở app và mỗi lần lưu cấu hình, chạy lần lượt. Mở được cổng mới chạy tunnel;
// lỗi ở đây không ảnh hưởng vòng hỏi việc 30 giây
function applyAffTunnel(cfg) {
    affQueue = affQueue.then(async () => {
        const values = JSON.stringify([cfg.tunnelToken, cfg.tunnelPort, cfg.affApiKey]);
        if (affServer && values === affApplied) return;
        affTunnel?.stop();
        affTunnel = null;
        if (affServer) {
            await new Promise(resolve => {
                affServer.close(resolve);
                affServer.closeAllConnections();
            });
            affServer = null;
        }
        const missing = [[cfg.tunnelToken, 'token tunnel'], [cfg.tunnelPort, 'cổng'], [cfg.affApiKey, 'API key admin']]
            .filter(([value]) => !value).map(([, name]) => name);
        if (missing.length) {
            log('AFF', `Chưa đủ token tunnel, cổng và API key admin nên không bật tunnel (thiếu: ${missing.join(', ')}) — app vẫn hỏi việc mỗi 30 giây`);
            return;
        }
        affServer = await startServer(cfg, pollAffJob);
        affApplied = values;
        log('AFF', `Đã mở cổng ${cfg.tunnelPort} nhận tín hiệu có việc từ admin`);
        affTunnel = startTunnel(cfg.tunnelToken);
    }).catch(err => logWarn('AFF', `Không mở được cổng ${cfg.tunnelPort} nên không bật tunnel, app vẫn hỏi việc mỗi 30 giây: ${err.message}`));
}

// Mọi đường thoát (đóng cửa sổ, khởi động lại, cài bản mới) đều qua đây
app.on('will-quit', () => affTunnel?.stop());

app.on('window-all-closed', async () => {
    pipeline?.stop();
    tiktokScheduler?.stop();
    testFlow?.stop();
    await loginCtx?.close().catch(() => {});
    app.quit();
});
