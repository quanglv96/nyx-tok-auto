const {ipcRenderer} = require('electron');
const {DAY_JOBS, JOB_KEYS, jobAllowed, allowedHours, parseDayHours, formatDayHours, dayCells} = require('./dayOverview.cjs');

const $ = id => document.getElementById(id);

// Bug Electron/Windows: sau alert()/confirm() các ô input không nhận phím nữa → blur/focus lại cửa sổ
for (const name of ['alert', 'confirm']) {
    const native = window[name].bind(window);
    window[name] = msg => {
        const result = native(msg);
        ipcRenderer.invoke('refocus');
        return result;
    };
}
const FIELDS = ['dataDir', 'searchUrls', 'xhsUrls', 'pinterestEnabled', 'xhsEnabled', 'caption', 'tiktokEnabled', 'fbEnabled', 'fbHashtags', 'videosPerUrl', 'delayMinutes', 'maxScrolls',
    'chromePath', 'chromeProfileDir', 'telegramToken', 'telegramAdmin', 'scheduleEnabled', 'humanEnabled', 'humanFacebook', 'humanXhs', 'humanLikeRate', 'humanMinutes', 'autoStart', 'autoRun',
    'jobPost', 'jobGroup', 'jobTiktok',
    'tfRandom', 'tfRotate', 'tfColor', 'tfFps', 'tfAudio', 'tfPip', 'reactionPath', 'subCover',
    'fbCommentEnabled', 'fbProfileUrl', 'fbCommentCount', 'fbCommentTemplate', 'fbCommentMaxScrolls',
    'affApiUrl', 'affApiKey', 'affCategory', 'affMarketplace',
    'dubEnabled', 'dubEngine', 'dubVoice', 'dubEdgeVoice', 'dubSpeed', 'dubClarity', 'dubBgVolume',
    'translateUrl', 'translateKey',
    'fbGroupUrls', 'fbGroupPageUrl', 'fbGroupTextFile', 'fbGroupImageDir', 'fbGroupAutoRun',
    'douyinChannels', 'douyinKeywords', 'douyinCaption', 'douyinFollowText', 'douyinAutoRun',
    'douyinHumanEnabled', 'douyinHumanMinutes', 'douyinHumanLikeRate',
    'tiktokFollowEnabled', 'tiktokFollowKeyword', 'tiktokFollowCount', 'tiktokFollowTurns', 'tiktokFollowHours'];
// FEAT-029 D-5: 6 khoá giờ cũ thôi dùng — lưu rỗng để cấu hình cũ chỉ được chuyển sang dayHours một lần (BR-3)
const OLD_HOUR_KEYS = ['scheduleTimes', 'humanTimes', 'fbCommentTimes', 'fbGroupTimes', 'douyinTimes', 'douyinHumanTimes'];
let dayHours = Array(24).fill(''); // việc ưu tiên từng giờ trên "Lịch tổng trong ngày"
const STEPS = ['B1 Truy cập nguồn', 'B2 Quét video', 'B3 Lọc video mới', 'B4 Tải video', 'B5 Đăng TikTok', 'B6 Đăng Facebook', 'B7 Thông báo & xoá'];
const MAX_LOG_LINES = 1500;

// ---------- Steps ----------
$('steps').innerHTML = STEPS.map((s, i) => `<div class="step" id="step${i + 1}"><b>${s}</b><small></small></div>`).join('');

function setStep({step, status, detail}) {
    if (step === 0) {
        if (status === 'idle') STEPS.forEach((_, i) => paint(i + 1, '', ''));
        else $('stateChip').textContent = `Đang chạy — ${detail}`;
        return;
    }
    // bắt đầu bước mới → reset các bước phía sau
    if (status === 'running') for (let i = step + 1; i <= STEPS.length; i++) paint(i, '', '');
    paint(step, status, detail);
    if (status === 'running') $('stateChip').textContent = 'Đang chạy';
}

function paint(n, status, detail) {
    const el = $(`step${n}`);
    el.className = `step ${status}`;
    el.querySelector('small').textContent = detail ?? '';
}

// ---------- Logs ----------
let testBusy = false; // đang chạy test tính năng → log hiện thêm ở tab Test
function addLog({type, msg}) {
    for (const box of testBusy ? [$('logs'), $('testLogs')] : [$('logs')]) {
        const line = document.createElement('div');
        line.className = type;
        line.textContent = msg;
        box.appendChild(line);
        while (box.childElementCount > MAX_LOG_LINES) box.firstChild.remove();
        if ($('autoScroll').checked) box.scrollTop = box.scrollHeight;
    }
}

// ---------- Config ----------
async function loadConfig() {
    const cfg = await ipcRenderer.invoke('get-config');
    FIELDS.forEach(f => $(f).type === 'checkbox' ? $(f).checked = !!cfg[f] : $(f).value = cfg[f] ?? '');
    syncPlatforms();
    syncDub();
    dayHours = parseDayHours(cfg);
    renderDayOverview();
    URL_LISTS.forEach(l => l.load(cfg[l.field] ?? ''));
    $('version').textContent = `v${cfg.version}`;
    $('st-total').textContent = cfg.total;
}

function readForm() {
    const cfg = {};
    FIELDS.forEach(f => cfg[f] = $(f).type === 'checkbox' ? $(f).checked : $(f).type === 'number' ? Number($(f).value) : $(f).value.trim());
    OLD_HOUR_KEYS.forEach(k => cfg[k] = '');
    cfg.dayHours = formatDayHours(dayHours);
    return cfg;
}

async function call(channel, ...args) {
    try {
        return await ipcRenderer.invoke(channel, ...args);
    } catch (err) {
        const msg = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
        addLog({type: 'error', msg: `❌ ${msg}`});
        alert(msg);
        return false; // nơi gọi phân biệt được lỗi với thành công (B1-PMO#39)
    }
}

document.querySelectorAll('[data-pick]').forEach(btn => btn.onclick = async () => {
    const dir = await call('pick-dir');
    if (dir) $(btn.dataset.pick).value = dir;
});
document.querySelectorAll('[data-pick-file]').forEach(btn => btn.onclick = async () => {
    const file = await call('pick-file', btn.dataset.kind);
    if (file) $(btn.dataset.pickFile).value = file;
});

// ---------- Danh sách URL crawl: mỗi nguồn 1 danh sách riêng (lưu vào field dạng mỗi dòng 1 URL) ----------
const parseUrls = text => text.split(/[\s,;]+/).filter(s => /^https?:\/\//.test(s)); // cùng cách tách với pipeline
const hostIs = re => u => { try { return re.test(new URL(u).hostname); } catch { return false; } };

// "mèo hài hước · pins" cho dễ đọc thay vì chuỗi %C3%A8...
function describe(u) {
    try {
        const url = new URL(u);
        let kw = url.searchParams.get('q') || url.searchParams.get('keyword') || url.pathname;
        try { kw = decodeURIComponent(kw); } catch {} // keyword Xiaohongshu bị encode 2 lần
        return [kw, url.pathname.split('/').filter(Boolean).pop() ?? ''];
    } catch { return [u, '']; }
}

// p = tiền tố id trong index.html (<p>List, <p>New, <p>Add, <p>Count, <p>Enabled), field = ô ẩn lưu cấu hình
function urlList(p, enabledId, field, label, match) {
    const l = {field, urls: []};
    const save = next => { l.urls = next; render(); call('save-config', readForm()); };

    function render() {
        $(field).value = l.urls.join('\n');
        $(`${p}Count`).textContent = l.urls.length;
        $(`${p}List`).replaceChildren(...l.urls.map((u, i) => {
            const item = document.createElement('div');
            item.className = 'url-item';
            const [kw, type] = describe(u);
            const head = document.createElement('div');
            head.className = 'kw';
            head.append(Object.assign(document.createElement('b'), {textContent: `${i + 1}. ${kw}`}),
                Object.assign(document.createElement('small'), {textContent: type}));
            const input = Object.assign(document.createElement('input'), {value: u, title: u});
            input.onchange = () => update(i, input.value.trim());
            const del = Object.assign(document.createElement('button'), {textContent: '✕', title: 'Xoá', className: 'danger'});
            del.onclick = () => confirm(`Xoá URL "${kw}"?`) && save(l.urls.filter((_, j) => j !== i));
            const row = document.createElement('div');
            row.className = 'row';
            row.append(input, del);
            item.append(head, row);
            return item;
        }));
    }

    function add() {
        const found = parseUrls($(`${p}New`).value);
        if (!found.length) return alert('Không tìm thấy URL hợp lệ (phải bắt đầu bằng http:// hoặc https://)');
        const wrong = found.filter(u => !match(u));
        if (wrong.length) return alert(`Không phải URL ${label}:\n${wrong.join('\n')}`);
        const fresh = [...new Set(found)].filter(u => !l.urls.includes(u));
        if (fresh.length < found.length) addLog({type: 'warn', msg: `⚠️ Bỏ qua ${found.length - fresh.length} URL trùng`});
        $(`${p}New`).value = '';
        if (fresh.length) save([...l.urls, ...fresh]);
    }

    function update(i, u) {
        if (!/^https?:\/\/\S+$/.test(u) || !match(u)) alert(`URL ${label} không hợp lệ`);
        else if (l.urls.some((x, j) => x === u && j !== i)) alert('URL đã có trong danh sách');
        else return save(l.urls.map((x, j) => j === i ? u : x));
        render(); // sai → trả lại giá trị cũ
    }

    $(`${p}Add`).onclick = add;
    $(`${p}New`).onkeydown = e => { if (e.key === 'Enter') add(); }; // không return false — sẽ chặn mọi phím gõ
    // Dán URL hợp lệ → thêm luôn, không cần Enter (chờ giá trị dán vào ô xong mới đọc)
    $(`${p}New`).onpaste = () => setTimeout(() => parseUrls($(`${p}New`).value).length && add());
    $(enabledId).onchange = () => call('save-config', readForm());
    l.load = text => { l.urls = parseUrls(text); render(); };
    return l;
}

const URL_LISTS = [
    urlList('pin', 'pinterestEnabled', 'searchUrls', 'Pinterest', hostIs(/(^|\.)pinterest\.|^pin\.it$/i)),
    urlList('xhs', 'xhsEnabled', 'xhsUrls', 'Xiaohongshu', hostIs(/(^|\.)(rednote|xiaohongshu)\.com$/i)),
];

// Tích chọn nền tảng đăng: bỏ tích thì khoá ô caption/hashtag tương ứng, lưu ngay
function syncPlatforms() {
    $('caption').disabled = !$('tiktokEnabled').checked;
    $('fbHashtags').disabled = !$('fbEnabled').checked;
}
for (const id of ['tiktokEnabled', 'fbEnabled']) $(id).onchange = () => { syncPlatforms(); call('save-config', readForm()); };

// FEAT-029 (BR-1, BR-2, BR-10, BR-11): tab "Lịch tổng trong ngày" — 24 ô giờ liền nhau, mỗi ô chọn 1 việc ưu tiên được phép
// chạy (BR-13), đổi là lưu ngay. Giờ Trống ghi "lướt ngẫu nhiên" khi có loại lướt đang bật.
const pad = h => `${String(h % 24).padStart(2, '0')}:00`;
const HUMAN_TOGGLES = ['humanEnabled', 'humanFacebook', 'humanXhs', 'douyinHumanEnabled'];
const AUTO_RUN_TOGGLES = ['autoRun', 'fbGroupAutoRun', 'douyinAutoRun'];
const STATUS_ICONS = {done: '✅', skip: '⏭️', pending: '⬜'};
let calCells = []; // {box, status} của 24 ô, paintCalendar tô lại trên đúng phần tử này
function renderDayOverview() {
    const browsing = ($('humanEnabled').checked && ($('humanFacebook').checked || $('humanXhs').checked)) || $('douyinHumanEnabled').checked;
    const cfg = readForm();
    const options = [['', browsing ? 'Trống — lướt ngẫu nhiên' : 'Trống'], ...Object.entries(DAY_JOBS).filter(([kind]) => jobAllowed(cfg, kind))];
    // Giờ đang giữ việc bị bỏ tích hiện Trống, dayHours[h] không đổi tới khi PMO chọn việc khác (BR-14)
    calCells = allowedHours(cfg).map((kind, h) => {
        const select = document.createElement('select');
        select.append(...options.map(([value, text]) => Object.assign(document.createElement('option'), {value, textContent: text})));
        select.value = kind;
        select.onchange = () => {
            dayHours[h] = select.value;
            paintCalendar();
            call('save-config', readForm());
        };
        const box = document.createElement('div');
        const status = document.createElement('small');
        box.append(Object.assign(document.createElement('b'), {textContent: pad(h)}), select, status);
        return {box, status};
    });
    $('dayOverview').replaceChildren(...calCells.map(c => c.box));
    paintCalendar();
}
// T-44, T-46 (BR-11, BR-12): chỉ đổi lớp màu và chữ của ô có sẵn — dựng lại select sẽ đóng ô chọn PMO đang mở
function paintCalendar() {
    const cfg = readForm();
    const hours = allowedHours(cfg); // giờ của việc bị bỏ tích tính là Trống (T-61)
    const cells = dayCells(hours, Object.values(plans).flat(), Date.now());
    calCells.forEach(({box, status}, h) => {
        const {kind, items, current, past} = cells[h];
        box.className = `cal-cell job-${kind || 'free'}${current ? ' now' : ''}${past ? ' past' : ''}`;
        status.textContent = items.map(e => `${STATUS_ICONS[e.status]} ${fmtHour(e.at)} ${e.text}`).join('\n');
    });
    $('calLegend').replaceChildren(...Object.entries({...DAY_JOBS, '': 'Trống'}).filter(([kind]) => jobAllowed(cfg, kind)).map(([kind, name]) =>
        Object.assign(document.createElement('span'), {
            className: `job-${kind || 'free'}`,
            textContent: `${name} ${hours.filter(k => k === kind).length} giờ`,
        })));
}
setInterval(paintCalendar, 60_000); // T-45: sang giờ mới thì đổi ô hiện tại
HUMAN_TOGGLES.forEach(id => $(id).addEventListener('change', renderDayOverview));
// T-57 (BR-13, BR-15): ô việc được phép chạy và ô tự chạy tab — đổi là lưu ngay
Object.values(JOB_KEYS).forEach(id => $(id).addEventListener('change', () => { renderDayOverview(); call('save-config', readForm()); }));
AUTO_RUN_TOGGLES.forEach(id => $(id).addEventListener('change', () => call('save-config', readForm())));
$('tiktokFollowEnabled').addEventListener('change', () => call('save-config', readForm())); // FEAT-030 BR-9: lượt đang chờ dừng ngay

$('btnSave').onclick = $('btnSaveCommon').onclick = $('btnGroupSave').onclick = $('btnTiktokSave').onclick =
    async e => {
        const dialog = e.currentTarget.closest('dialog'); // lấy trước await: currentTarget mất sau khi event xử lý xong
        if (await call('save-config', readForm()) !== false) dialog?.close();
    };
// Modal cấu hình (FEAT-021): nút data-dialog mở modal, nút data-close đóng
document.querySelectorAll('[data-dialog]').forEach(btn => btn.onclick = () => $(btn.dataset.dialog).showModal());
document.querySelectorAll('dialog [data-close]').forEach(btn => btn.onclick = () => btn.closest('dialog').close());
$('btnStart').onclick = async () => {
    await call('save-config', readForm());
    $('btnStart').disabled = true;
    await call('start');
    if ($('btnStop').disabled) $('btnStart').disabled = false; // start lỗi
};
$('btnStop').onclick = () => call('stop');
$('btnReplan').onclick = async () => { await call('save-config', readForm()); await call('replan'); };
$('btnChrome').onclick = async () => { await call('save-config', readForm()); await call('open-chrome'); };
$('btnTele').onclick = async () => { await call('save-config', readForm()); await call('test-telegram'); };
$('btnData').onclick = () => call('open-data-dir');
$('btnEnv').onclick = () => { setEnv(null); call('recheck-env'); };
$('btnClear').onclick = () => $('logs').innerHTML = '';

// ---------- Events từ main ----------
function setEnv(env) {
    const chip = $('envChip');
    chip.className = `chip ${env ? (env.ok ? 'ok' : 'err') : ''}`;
    chip.textContent = !env ? 'Đang kiểm tra môi trường…' : env.ok ? 'Môi trường OK' : 'Lỗi môi trường';
    chip.title = env?.error ?? '';
}

ipcRenderer.on('log', (_, d) => addLog(d));
ipcRenderer.on('step', (_, d) => setStep(d));
ipcRenderer.on('env', (_, d) => setEnv(d));
ipcRenderer.on('stats', (_, s) => Object.entries(s).forEach(([k, v]) => $(`st-${k}`) && ($(`st-${k}`).textContent = v)));
const fmtTime = ts => new Date(ts).toLocaleString('vi-VN', {hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit'});
const fmtHour = ts => new Date(ts).toLocaleTimeString('vi-VN', {hour: '2-digit', minute: '2-digit'});
// BUG-01 (BR-16, D-6): "Lịch đã lên" gộp lịch luồng video, lịch đăng group và lịch đăng TikTok, xếp theo giờ
const plans = {plan: [], groupPlan: [], douyinPlan: []};
const renderPlan = () => $('plan').replaceChildren(...Object.values(plans).flat().sort((a, b) => a.at - b.at)
    .map(e => Object.assign(document.createElement('div'), {
        className: e.status,
        textContent: `${STATUS_ICONS[e.status]} ${fmtTime(e.at)} ${e.text}`,
    })));
for (const ch of Object.keys(plans)) ipcRenderer.on(ch, (_, list) => {
    plans[ch] = list;
    renderPlan();
    paintCalendar();
});
ipcRenderer.on('state', (_, {running}) => {
    $('btnStart').disabled = running;
    $('btnStop').disabled = !running;
    $('btnChrome').disabled = running;
    $('stateChip').className = `chip ${running ? 'run' : ''}`;
    $('stateChip').textContent = running ? 'Đang chạy' : 'Đang dừng';
});
ipcRenderer.on('updater', (_, u) => {
    const chip = $('updChip');
    const text = {available: `Có bản v${u.version}`, downloading: `Đang tải cập nhật ${u.percent}%`, downloaded: `v${u.version} sẵn sàng cài`}[u.event];
    chip.hidden = !text;
    chip.textContent = text ?? '';
    $('btnUpdate').disabled = u.event === 'checking' || u.event === 'downloading';
});
$('btnUpdate').onclick = () => ipcRenderer.send('check-for-updates');

// ---------- Tabs (nav chính + tab con trong Cấu hình / Test: mỗi nav chỉ bật/tắt các view của nó) ----------
document.querySelectorAll('[data-view]').forEach(btn => btn.onclick = () => {
    btn.parentElement.querySelectorAll('[data-view]').forEach(b => {
        b.classList.toggle('active', b === btn);
        $(b.dataset.view).hidden = b !== btn;
    });
});
// Tab chức năng (FEAT-021): nhớ tab đang mở cho lần mở app sau
document.querySelectorAll('#featNav [data-view]').forEach(btn => btn.addEventListener('click', () => localStorage.setItem('featTab', btn.dataset.view)));
document.querySelector(`#featNav [data-view="${localStorage.getItem('featTab')}"]`)?.click();

// ---------- Đăng group Facebook (FEAT-021) ----------
$('btnGroupLogin').onclick = async () => { await call('save-config', readForm()); await call('fbgroup-login'); };
$('btnGroupStart').onclick = async () => {
    await call('save-config', readForm());
    $('btnGroupStart').disabled = true;
    await call('fbgroup-start');
    if ($('btnGroupStop').disabled) $('btnGroupStart').disabled = false; // start lỗi
};
$('btnGroupStop').onclick = () => call('fbgroup-stop');
$('btnGroupTest').onclick = async () => {
    if (!confirm('Đăng THẬT bài này vào các group đã cấu hình?')) return;
    await call('save-config', readForm());
    $('btnGroupTest').disabled = true;
    $('btnGroupStop').disabled = false; // T-35: Dừng ngắt được lượt thử
    try {
        await call('fbgroup-test');
    } finally {
        $('btnGroupTest').disabled = false;
        $('btnGroupStop').disabled = !groupRunning;
    }
};
let groupRunning = false; // trạng thái lịch cuối từ fbgroup-state
ipcRenderer.on('fbgroup-state', (_, {running}) => {
    groupRunning = running;
    $('btnGroupStart').disabled = running;
    $('btnGroupStop').disabled = !running;
    $('groupChip').className = `chip ${running ? 'run' : ''}`;
    $('groupChip').textContent = running ? 'Đang chạy lịch' : 'Đang dừng';
});

// ---------- Lịch đăng TikTok (FEAT-024 LOGIC-02) ----------
$('btnTiktokStart').onclick = async () => {
    await call('save-config', readForm());
    $('btnTiktokStart').disabled = true;
    await call('tiktok-start');
    if ($('btnTiktokStop').disabled) $('btnTiktokStart').disabled = false; // start lỗi
};
$('btnTiktokStop').onclick = () => call('tiktok-stop');
ipcRenderer.on('tiktok-state', (_, {running}) => {
    $('btnTiktokStart').disabled = running;
    $('btnTiktokStop').disabled = !running;
    $('tiktokChip').className = `chip ${running ? 'run' : ''}`;
    $('tiktokChip').textContent = running ? 'Đang chạy lịch' : 'Đang dừng';
});

// ---------- Test chỉnh sửa video ----------
const {pathToFileURL} = require('url');
const fs = require('fs');
let testResult = null;

function showVideo(id, file) {
    const v = $(id), info = $(`${id}Info`);
    v.src = `${pathToFileURL(file).href}?t=${Date.now()}`; // cùng tên file nhưng nội dung mới → tránh cache
    return new Promise(resolve => v.onloadedmetadata = () => {
        info.textContent = `${v.videoWidth}x${v.videoHeight} · ${v.duration.toFixed(1)}s · ${(fs.statSync(file).size / 1048576).toFixed(1)} MB`;
        resolve();
    });
}

// Đồng bộ timeline 2 video: play/pause/tua ở video nào thì video kia theo.
// Bật pitch thì bản xử lý dài/ngắn hơn 2–3% → quy đổi thời gian theo tỉ lệ độ dài.
const vIn = $('testIn'), vOut = $('testOut');
const ratio = () => vOut.duration / vIn.duration || 1;
const SYNC_TOLERANCE = 0.12; // giây — lệch ít hơn thì bỏ qua (tránh 2 video tua qua lại vô hạn)
function follow(from, to, toTime) {
    from.onplay = () => to.paused && to.play();
    from.onpause = () => !to.paused && to.pause();
    from.onseeked = () => Math.abs(to.currentTime - toTime()) > SYNC_TOLERANCE && (to.currentTime = toTime());
}
follow(vIn, vOut, () => vIn.currentTime * ratio());
follow(vOut, vIn, () => vOut.currentTime / ratio());
// Video gốc làm chuẩn khi đang chạy: lệch (do decode, loop) thì kéo bản xử lý về đúng vị trí
vIn.ontimeupdate = () => {
    if (!vIn.paused && Math.abs(vOut.currentTime - vIn.currentTime * ratio()) > 0.25) vOut.currentTime = vIn.currentTime * ratio();
};

function playBoth(fromStart) {
    if (fromStart) vIn.currentTime = vOut.currentTime = 0;
    vIn.play();
}

// ▶ Tải & xử lý / ⬛ Che sub: cùng nguồn, cùng khung so sánh gốc ↔ kết quả
const TF_BUTTONS = [$('btnTest'), ...document.querySelectorAll('.subbtn')];
$('btnTest').onclick = () => runTf(() => call('test-transform', $('testSource').value.trim(), readForm()));
document.querySelectorAll('.subbtn').forEach(btn => btn.onclick = () =>
    runTf(() => call('test-sub', btn.dataset.sub, $('testSource').value.trim(), readForm())));

async function runTf(job) {
    TF_BUTTONS.forEach(b => b.disabled = true);
    $('testStatus').textContent = 'Đang chạy…';
    try {
        testResult = await job();
        if (!testResult) return $('testStatus').textContent = 'Lỗi — xem log';
        $('testCmd').textContent = testResult.cmd;
        await Promise.all([showVideo('testIn', testResult.input), showVideo('testOut', testResult.output)]);
        playBoth(true);
        $('testStatus').textContent = `[${testResult.tag}] Xong sau ${testResult.seconds.toFixed(1)}s → ${testResult.output}`;
        $('btnTestShow').disabled = $('btnTestCopy').disabled = false;
    } finally {
        TF_BUTTONS.forEach(b => b.disabled = false);
    }
}
$('btnTestPlay').onclick = () => vIn.paused ? playBoth(false) : vIn.pause();
$('btnTestRestart').onclick = () => playBoth(true);
$('btnTestAudio').onclick = () => {
    // 2 tiếng cùng lúc khó nghe → chỉ bật tiếng 1 bên, bấm để đổi
    vIn.muted = !vIn.muted;
    vOut.muted = !vIn.muted;
    $('btnTestAudio').textContent = `🔊 Tiếng: ${vIn.muted ? 'đã xử lý' : 'gốc'}`;
};
$('btnTestShow').onclick = () => call('show-file', testResult.output);
$('btnTestCopy').onclick = () => navigator.clipboard.writeText(testResult.cmd);
// ---------- Test tính năng: crawl / đăng TikTok / đăng Facebook / human ----------
const TESTS = {
    crawl: () => call('test-crawl', $('tCrawlUrl').value.trim() || URL_LISTS.flatMap(l => l.urls)[0] || '', readForm()).then(r => r && ($('tFile').value = r.file)),
    tiktok: () => confirm('Đăng THẬT video này lên TikTok?') && call('test-tiktok', $('tFile').value.trim(), readForm()),
    facebook: () => confirm('Đăng THẬT video này lên Facebook?') && call('test-facebook', $('tFile').value.trim(), readForm()),
    'human-tiktok': () => call('test-human', 'tiktok', $('tDyHumanMin').value, {...readForm(), humanLikeRate: $('douyinHumanLikeRate').value}),
    'human-facebook': () => call('test-human', 'facebook', $('tHumanMin').value, readForm()),
    'human-xhs': () => call('test-human', 'xiaohongshu', $('tHumanMin').value, readForm()),
    'aff-crawl': () => call('test-aff-crawl', $('tAffUrl').value.trim()),
    'fb-comment': async () => confirm('Comment THẬT link aff vào reels?') && (await call('save-config', readForm()), call('test-fb-comment', readForm())),
    'douyin-flow': async () => confirm('Đăng THẬT 1 video lên TikTok?') && await call('save-config', readForm()) !== false
        && testDouyinChannel('douyin-test-flow', $('tDyKind').value),
    'douyin-new': () => testDouyinChannel('douyin-test-new', $('tDyChannel').value),
    'douyin-backfill': () => testDouyinChannel('douyin-test-backfill', $('tDyChannel').value),
    'douyin-dub': () => testDouyinChannel('douyin-test-dub', $('tDouyinQuality').value, $('tDyVideo').value),
    'tiktok-follow': async () => {
        if (!confirm('Follow THẬT người dùng TikTok bằng tài khoản tab này?')) return;
        $('tDyResult').textContent = '';
        const r = await call('test-tiktok-follow', readForm());
        if (!r) $('tDyResult').textContent = '❌ Lỗi — xem log';
        else $('tDyResult').textContent = r.reason ? `⚠️ Đã follow ${r.count} người, dừng vì: ${r.reason}` : `✅ Đã follow ${r.count} người`;
    },
};

// FEAT-024 T-12: nút test Douyin (theo kênh, 1 luồng) → mã, mô tả, giờ đăng (giờ VN) hoặc file lồng tiếng
// Lỗi phiên (SESSION_EXPIRED) → banner + nút đăng nhập lại (TC-15)
async function testDouyinChannel(channel, ...args) {
    $('tDyResult').textContent = '';
    $('douyinWarn').hidden = true;
    let r;
    try {
        r = await ipcRenderer.invoke(channel, ...args);
    } catch (err) {
        const msg = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
        $('douyinWarn').hidden = !msg.startsWith('SESSION_EXPIRED ');
        const text = msg.replace(/^SESSION_EXPIRED /, '');
        $('tDyResult').textContent = `❌ ${text}`;
        addLog({type: 'error', msg: `❌ ${text}`});
        return alert(text);
    }
    $('tDyResult').textContent = 'file' in r ? dubResultText(r)
        : `✅ ${r.posted ? 'Đã đăng TikTok · ' : ''}${r.awemeId} · ${new Date(r.createTime * 1000).toLocaleString('vi-VN', {timeZone: 'Asia/Ho_Chi_Minh'})} · ${r.desc}`;
}

// LOGIC-01 (BR-8, AC-12): kết quả nút 3 → file gốc (tải mới / dùng lại), file lồng tiếng hoặc lý do không có
function dubResultText(r) {
    const src = `File gốc: ${r.file} (${r.reused ? 'dùng lại file đã có' : 'tải mới'})`;
    return r.output ? `✅ ${src} · File lồng tiếng: ${r.output}` : `⚠️ ${src} · Không có file lồng tiếng: ${r.error}`;
}

// FEAT-023 LOGIC-01: Test API admin bằng giá trị form; lỗi ("[mã] thông báo") do call hiện
$('btnAffTest').onclick = async () => {
    const btn = $('btnAffTest');
    btn.disabled = true;
    $('affTestResult').textContent = '⏳ Đang gọi admin…';
    try {
        const r = await call('test-aff-api', readForm());
        $('affTestResult').textContent = r ? `OK: ${r.count} SP${r.names.length ? ` — ${r.names.join(', ')}` : ''}` : '❌ Lỗi — xem log';
    } finally {
        btn.disabled = false;
    }
};

$('btnDouyinLogin').onclick = $('btnDouyinRelogin').onclick = () => call('douyin-login');

// ---------- Giọng lồng tiếng: chỉ hiện ô giọng của engine đang chọn, đổi là lưu ----------
function syncDub() {
    const vieneu = $('dubEngine').value === 'vieneu';
    $('dubVoice').hidden = !vieneu;
    $('dubEdgeVoice').hidden = vieneu;
}
for (const id of ['dubEnabled', 'dubEngine', 'dubVoice', 'dubEdgeVoice', 'dubSpeed', 'dubClarity', 'dubBgVolume'])
    $(id).addEventListener('change', () => { syncDub(); call('save-config', readForm()); });
let previewAudio = null;
$('btnDubPreview').onclick = async () => {
    const btn = $('btnDubPreview');
    btn.disabled = true;
    btn.textContent = '⏳ Đang tạo giọng…';
    previewAudio?.pause();
    try {
        const file = await call('dub-preview', $('dubPreviewText').value, readForm());
        if (file) {
            previewAudio = new Audio(`file:///${file.replace(/\\/g, '/')}`);
            await previewAudio.play();
        }
    } finally {
        btn.disabled = false;
        btn.textContent = '🔊 Nghe thử';
    }
};
const TEST_STOPS = [$('btnTestStop'), $('btnDouyinStop')]; // tab Test (video) và tab Đăng TikTok (Douyin)
TEST_STOPS.forEach(b => b.dataset.label = b.textContent.trim()); // nhãn gốc từng nút, khôi phục sau test (B2-PMO#39)
document.querySelectorAll('[data-test]').forEach(btn => btn.onclick = async () => {
    const all = document.querySelectorAll('.tbtn');
    all.forEach(b => b.disabled = true);
    TEST_STOPS.forEach(b => b.disabled = false);
    $('testLogs').innerHTML = '';
    $('testStatus').textContent = $('douyinStatus').textContent = `⏳ Đang chạy: ${btn.title || btn.textContent.replace(/^▶\s*/, '')}…`;
    testBusy = true;
    try {
        await TESTS[btn.dataset.test]();
    } finally {
        testBusy = false;
        all.forEach(b => b.disabled = false);
        TEST_STOPS.forEach(b => {
            b.disabled = true;
            b.textContent = b.dataset.label;
        });
        // test-progress còn giữ dòng cuối ("… 100%") → trông như vẫn chạy; kết quả nút Douyin nằm ở tDyResult
        $('testStatus').textContent = '■ Test đã kết thúc';
        $('douyinStatus').textContent = '';
    }
});
TEST_STOPS.forEach(btn => btn.onclick = () => {
    TEST_STOPS.forEach(b => {
        b.disabled = true;
        b.textContent = '⏳ Đang dừng…';
    });
    call('test-stop');
});

ipcRenderer.on('test-progress', (_, text) => $('testStatus').textContent = $('douyinStatus').textContent = text);

loadConfig();
