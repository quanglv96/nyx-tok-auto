// FEAT-042: lồng tiếng bắt buộc, trạng thái chung, sao lưu cấu hình, duyệt FLAG, màn hình v2
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {createRequire} from 'module';
import {TiktokScheduler, checkTiktokConfig, stepOf, todayVerdicts} from '../src/tiktokSchedule.js';
import {localizeOne} from '../src/douyin-localize.js';
import {addFlagged, flagFile, loadQueue} from '../src/douyin-channels.js';
import {noteAuth, authAlerts} from '../src/authAlerts.js';
import {runRound} from '../src/fbGroupPost.js';
import {migrateConfig, restoreBackup} from '../src/configBackup.js';
import {setupStatus, diagnostics} from '../src/setupStatus.js';
import dayOverview from '../src/dayOverview.cjs';
import {runJob} from '../src/jobQueue.js';
import {bus} from '../src/logger.js';

const require = createRequire(import.meta.url);
const read = f => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ntt042-'));
const aw = n => ({aweme_id: String(2000 + n), create_time: n, desc: `v${n}`});
const videos = count => Array.from({length: count}, (_, i) => aw(count - i)); // mới → cũ
const tick = () => new Promise(r => setTimeout(r, 20));

// dubbed(id) → video có giọng Việt hay không; progress: các dòng tiến độ subswap phát ra
function scheduler({dubbed = () => true, list = videos(12), progress = [], cfg = {}, deps = {}} = {}) {
    const dataDir = tmp();
    const p = new TiktokScheduler({dataDir, caption: '#c', douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k', ...cfg},
        {openCtx: async () => 'ctx', getEnv: async () => ({ffmpeg: 'ff'}), rand: () => 0.9, ...deps});
    Object.assign(p, {env: {ffmpeg: 'ff'}, running: true, posted: [], telegram: [], tried: []});
    p.io = {...p.io,
        fetchUserPosts: async () => list,
        cachedSearch: async () => list,
        douyinHeaders: async () => ({}),
        fetchDetail: async () => ({}),
        localizeOne: async (ctx, env, aweme, o) => {
            p.tried.push({id: aweme.aweme_id, precheck: o.precheck});
            progress.forEach(o.onProgress);
            const output = path.join(dataDir, `${aweme.aweme_id}.mp4`);
            fs.writeFileSync(output, 'x');
            return {file: output, output, dubbed: dubbed(aweme.aweme_id)};
        },
        uploadToTiktok: async (ctx, file) => { p.posted.push(path.basename(file, '.mp4')); },
        sendTelegram: async (c, text) => { p.telegram.push(text); return true; },
    };
    return p;
}
const pick = {secUid: 'A', aweme: aw(1)};

test('FEAT-042 TC-1, TC-2 video kênh không sub hoặc không đọc được giọng → không đăng', async () => {
    for (const voiced of [null, false]) { // null: không có sub; false: track im lặng
        const p = scheduler();
        const io = {fetchVideo: async () => ({file: path.join(p.cfg.dataDir, 'a.mp4'), aweme: pick.aweme}), verifyDownload: async () => {},
            findCaptions: async () => null, vietSub: async () => (voiced === null ? {output: null} : {output: '/v/vi.mp4', voiced}),
            ensureMusic: async () => '/m.mp4', transformVideo: async () => ({output: '/v/vi.music.mp4'})};
        p.io.localizeOne = (ctx, env, aweme, o) => localizeOne(ctx, env, aweme, {...o, io});
        assert.equal(await p.postDouyin('ctx', pick, 'vlog'), false);
        assert.deepEqual(p.posted, []);
        assert.equal(p.lastVerdict.result, 'NODUB');
    }
});

test('FEAT-042 TC-4, TC-6 video kênh có lồng tiếng thì đăng; video sản phẩm không giọng vẫn đăng như cũ', async () => {
    assert.equal(await scheduler().postDouyin('ctx', pick, 'vlog'), true);
    assert.equal(await scheduler({dubbed: () => false}).postDouyin('ctx', pick, 'product'), true);
});

test('FEAT-042 TC-3 3 video không lồng tiếng rồi 1 video đạt → đăng video thứ 4', async () => {
    const p = scheduler({dubbed: id => id === '2009'});
    assert.equal((await p.tryPost('ctx', 'vlog')).aweme_id, '2009');
    assert.deepEqual(p.tried.map(t => t.id), ['2012', '2011', '2010', '2009']);
    assert.deepEqual(p.posted, ['2009']);
});

test('FEAT-042 TC-5 track không có giọng thì không chèn câu follow (subswap/dub.py)', () => {
    assert.match(read('subswap/dub.py'), /if not has_voice\(track\):[^\n]*\n\s+return track, late, used\r?\n\s+return insert_follow/);
    assert.match(read('subswap/main.py'), /voiced=dubmod\.has_voice\(track\)/);
});

test('FEAT-042 TC-7 ô lồng tiếng tắt → chặn lịch và loại kênh; loại sản phẩm vẫn chạy', () => {
    const cfg = {dubEnabled: false, douyinChannels: 'https://www.douyin.com/user/A', douyinKeywords: 'k'};
    for (const kind of [undefined, 'vlog', 'flag']) assert.throws(() => checkTiktokConfig(cfg, kind), /Lồng tiếng Việt/);
    assert.doesNotThrow(() => checkTiktokConfig(cfg, 'product'));
});

test('FEAT-042 TC-8 video thứ 10 đạt thì đăng; 10 video không đạt → bỏ khung, đúng 1 tin Telegram', async () => {
    const tenth = scheduler({dubbed: id => id === '2003'});
    assert.equal((await tenth.tryPost('ctx', 'vlog')).aweme_id, '2003');
    const none = scheduler({dubbed: () => false});
    const start = new Date(2026, 11, 17, 8).getTime();
    assert.equal(await none.runSlot({start, end: start + 3600_000, at: start}, 1), false);
    assert.equal(none.tried.length, 10);
    assert.equal(none.telegram.length, 1);
    assert.match(none.telegram[0], /Bỏ khung[\s\S]*10 video/);
});

test('FEAT-042 TC-19 thanh bước không lùi trong một video, video mới về bước 1', async () => {
    assert.deepEqual(['Tải video', 'Kiểm chữ 1', 'OCR 5%', 'Lồng tiếng 2/9', 'Render'].map(stepOf), [0, 1, 2, 3, 2]);
    const steps = [];
    const on = d => steps.push(d.step);
    bus.on('tiktokStep', on);
    try {
        const p = scheduler({progress: ['Kiểm chữ', 'Dịch', 'Lồng tiếng', 'Render']});
        await p.postDouyin('ctx', pick, 'vlog');
        await p.postDouyin('ctx', {secUid: 'A', aweme: aw(2)}, 'vlog');
    } finally {
        bus.off('tiktokStep', on);
    }
    assert.deepEqual(steps, [0, 1, 2, 3, 4, 4, 0, 1, 2, 3, 4, 4]);
});

test('FEAT-042 TC-20 bộ đếm theo ngày: 23:59 và 00:01 là hai ngày, mở lại vẫn giữ', () => {
    const clock = {t: new Date(2026, 11, 17, 23, 59).getTime()};
    const p = scheduler({deps: {now: () => clock.t}});
    p.countVerdict('PASS');
    p.countVerdict('FLAG');
    assert.deepEqual(todayVerdicts(p.cfg.dataDir, clock.t), {day: '2026-12-17', PASS: 1, FLAG: 1, SKIP: 0, NODUB: 0});
    assert.equal(p.loadState().verdicts.PASS, 1);
    clock.t += 2 * 60_000;
    assert.equal(todayVerdicts(p.cfg.dataDir, clock.t).PASS, 0);
    p.countVerdict('SKIP');
    assert.deepEqual(todayVerdicts(p.cfg.dataDir, clock.t), {day: '2026-12-18', PASS: 0, FLAG: 0, SKIP: 1, NODUB: 0});
});

test('FEAT-042 TC-21 cùng video FLAG hai lần → 1 mục; file hỏng → coi như trống', () => {
    const file = flagFile(tmp());
    addFlagged(file, {awemeId: '1', score: 1});
    addFlagged(file, {awemeId: '1', score: 2});
    assert.deepEqual(loadQueue(file), [{awemeId: '1', score: 2}]);
    fs.writeFileSync(file, '{hỏng');
    assert.deepEqual(loadQueue(file), []);
});

const flagged = p => addFlagged(p.flagFile, {secUid: 'A', awemeId: '2001', createTime: 1, kind: 'vlog', desc: 'd', reasons: ['r']});
// giữ hàng đợi chung bằng một việc khác cho tới khi release()
function holdQueue() {
    let release;
    const done = runJob('Đăng group', () => new Promise(r => { release = r; }));
    return async () => { await tick(); release(); await done; };
}

test('FEAT-042 TC-22 duyệt khi lịch chạy và khi lịch dừng → đăng sau việc đang chạy, không chấm lại', async () => {
    for (const running of [true, false]) {
        const p = scheduler();
        p.running = running;
        flagged(p);
        const release = holdQueue();
        const approved = p.approve('2001');
        await tick();
        assert.deepEqual(p.posted, []);
        await release();
        await approved;
        assert.deepEqual(p.posted, ['2001']);
        assert.equal(p.tried[0].precheck, false);
        assert.deepEqual(loadQueue(p.flagFile), []);
        assert.equal(p.running, running);
    }
});

test('FEAT-042 TC-23 Dừng giữa lúc duyệt, hoặc không có lồng tiếng → không đăng, video ở lại kèm lý do', async () => {
    const p = scheduler();
    p.running = false;
    flagged(p);
    const release = holdQueue();
    const approved = assert.rejects(p.approve('2001'), /Đã dừng/);
    await tick();
    p.stop();
    await release();
    await approved;
    const silent = scheduler({dubbed: () => false});
    flagged(silent);
    await assert.rejects(silent.approve('2001'), /Không có lồng tiếng/);
    for (const s of [p, silent]) {
        assert.deepEqual(s.posted, []);
        assert.equal(loadQueue(s.flagFile).length, 1);
        assert.ok(loadQueue(s.flagFile)[0].error);
    }
});

test('FEAT-042 TC-10 Dừng tất cả gọi đủ lệnh dừng và không ghi cấu hình', () => {
    const main = read('src/main.js');
    const body = main.slice(main.indexOf('function stopAll()'), main.indexOf("ipcMain.handle('stop-all'"));
    for (const call of ['pipeline?.stop()', 'groupScheduler?.stop()', 'tiktokScheduler?.stop()', 'stopTestRound()', 'stopTest()']) {
        assert.ok(body.includes(call), call);
    }
    assert.doesNotMatch(body, /saveConfig|app\.quit/);
});

test('FEAT-042 TC-11 giờ đã qua, việc bỏ tích không cảnh báo; bật tắt lịch thì cảnh báo đổi theo', () => {
    const hours = dayOverview.allowedHours({dayHours: '8=tiktok,20=tiktok,21=group', jobGroup: false});
    const idle = tiktok => dayOverview.idleHours(hours, {video: false, group: false, tiktok}, 10).map(e => e.hour);
    assert.deepEqual([false, true, false, true].map(idle), [[20], [], [20], []]);
});

test('FEAT-042 TC-24, TC-25 cảnh báo phiên riêng từng tab; lỗi mạng không tạo cảnh báo', () => {
    noteAuth('video:TikTok', Object.assign(new Error('chưa đăng nhập'), {login: true}));
    noteAuth('tiktok:TikTok');
    noteAuth('group:Facebook', new Error('ECONNRESET'));
    assert.deepEqual(authAlerts(), ['video:TikTok']);
    noteAuth('video:TikTok', new Error('ECONNRESET'));
    assert.deepEqual(authAlerts(), ['video:TikTok']);
    noteAuth('video:TikTok');
    assert.deepEqual(authAlerts(), []);
});

test('FEAT-042 AC-24 hết phiên khi đăng group và khi lịch TikTok đăng → đúng khoá, banner đúng tab; lần sau tốt thì hết', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'bai.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'x');
    const page = {address: 'https://www.facebook.com/login/', url: () => page.address, goto: async () => {}, waitForTimeout: async () => {}, $: async () => null};
    const cfg = {fbGroupUrls: 'https://www.facebook.com/groups/1', fbGroupPageUrl: 'https://www.facebook.com/p', fbGroupTextFile: path.join(dir, 'bai.txt'), fbGroupImageDir: dir};
    const round = () => runRound({pages: () => [page]}, cfg, {isRunning: () => false});
    const p = scheduler();
    const upload = p.io.uploadToTiktok;
    p.io.uploadToTiktok = async () => { throw Object.assign(new Error('chưa đăng nhập'), {login: true}); };
    await round();
    await p.postDouyin('ctx', pick, 'vlog');
    assert.deepEqual(authAlerts(), ['group:Facebook', 'tiktok:TikTok']);

    const s = screen({runtime: {job: '', lanes: {}, auth: authAlerts(), flags: 0, verdicts: {}, profiles: {}}});
    await tick();
    assert.equal(s.$('authBanner').hidden, false);
    assert.deepEqual(s.$('authBanner').children.map(row => row.children[0].textContent),
        ['🔐 Hết phiên đăng nhập Facebook ở tab Đăng group Facebook', '🔐 Hết phiên đăng nhập TikTok ở tab Đăng TikTok']);
    s.$('authBanner').children.forEach(row => row.children[1].onclick());
    assert.deepEqual(s.calls.map(c => c[0]).filter(c => /login/.test(c)), ['fbgroup-login', 'douyin-login']);

    page.address = 'https://www.facebook.com/p';
    p.io.uploadToTiktok = upload;
    await round();
    await p.postDouyin('ctx', pick, 'vlog');
    assert.deepEqual(authAlerts(), []);
});

test('FEAT-042 AC-31 tài liệu và câu hướng dẫn khớp code', () => {
    const wrong = {
        'README.md': /Chỉ đăng trong các khung giờ|08:00-09:00/,
        '.env.example': /3-5/,
        'docs/douyin-localize.md': /claude|màn \**Test/i,
        'subswap/README.md': /claude/i,
        'src/index.html': /Video không lồng tiếng[^<]*vẫn đăng/,
        'docs/video-verification-smart-masking-rules.md': /90s|9:16/,
    };
    const found = Object.entries(wrong).flatMap(([file, re]) =>
        read(file).split('\n').flatMap((line, i) => (re.test(line) ? [`${file}:${i + 1} ${line.trim()}`] : [])));
    assert.deepEqual(found, []);
    for (const line of ['TIKTOK_FOLLOW_COUNT="5-20"', 'TECH_MODE=', 'CONFIG_VERSION=']) assert.ok(read('.env.example').includes(line), line);
});

function oldConfig() {
    const dir = tmp();
    const files = [path.join(dir, 'config.json'), path.join(dir, '.env')];
    fs.writeFileSync(files[0], '{"dataDir": "x"}');
    fs.writeFileSync(files[1], 'CAPTION="a\\nb"\nKHOA_LA=1\r\nNHIEU_DONG="x\ny"\n');
    return {files, root: path.join(dir, 'backups'), saved: []};
}
const migrate = (c, more = {}) => migrateConfig({files: c.files, root: c.root, configVersion: 1, save: v => c.saved.push(v), ...more});

test('FEAT-042 TC-15, TC-16 máy mới không sao lưu; bản sao giống từng byte; lần hai không sao lưu lại', () => {
    const fresh = oldConfig();
    fresh.files.forEach(f => fs.rmSync(f));
    assert.equal(migrate(fresh), null);
    assert.ok(!fs.existsSync(fresh.root));
    const c = oldConfig();
    const {dir} = migrate(c);
    for (const f of c.files) assert.ok(fs.readFileSync(path.join(dir, path.basename(f))).equals(fs.readFileSync(f)));
    assert.equal(migrate(c, {configVersion: 2}), null);
    assert.equal(fs.readdirSync(c.root).length, 1);
});

test('FEAT-042 TC-17 chép lỗi giữa chừng → không ghi cấu hình, .env nguyên, không tự chạy lịch', () => {
    const c = oldConfig();
    const before = fs.readFileSync(c.files[1], 'utf8');
    const io = {...fs, copyFileSync: (a, b) => { if (a.endsWith('.env')) throw new Error('đĩa đầy'); fs.copyFileSync(a, b); }};
    assert.deepEqual(migrate(c, {io}), {error: 'đĩa đầy'});
    assert.deepEqual(c.saved, []);
    assert.equal(fs.readFileSync(c.files[1], 'utf8'), before);
    assert.match(read('src/main.js'), /autoStarted \|\| upgrade\?\.error \? \[\] : autoRunTabs/);
});

test('FEAT-042 TC-18 khôi phục lấy bản mới nhất; không có bản nào thì báo rõ', () => {
    const c = oldConfig();
    assert.throws(() => restoreBackup(c.root), /Không có bản sao lưu/);
    migrate(c, {now: new Date(2026, 11, 1).getTime()});
    fs.writeFileSync(c.files[1], 'moi nhat');
    migrate(c, {now: new Date(2026, 11, 2).getTime()});
    fs.writeFileSync(c.files[1], 'v2');
    restoreBackup(c.root);
    assert.equal(fs.readFileSync(c.files[1], 'utf8'), 'moi nhat');
});

test('FEAT-042 TC-26 việc không được tích thì không tính là thiếu cấu hình', () => {
    const steps = cfg => setupStatus(cfg, {envOk: true, profiles: {}, exists: () => false}).flatMap(s => s.missing).join('; ');
    const off = {jobPost: false, jobGroup: false, fbCommentEnabled: false, jobTiktok: true};
    assert.match(steps(off), /link kênh Douyin/);
    assert.doesNotMatch(steps(off), /group|Video FB/);
    assert.doesNotMatch(steps({...off, jobTiktok: false}), /Douyin|Chrome/);
});

test('FEAT-042 TC-28 nội dung chẩn đoán đã che token và X-KEY', () => {
    const text = diagnostics({version: '2', system: 'win', error: 'X-KEY: abc123 token=tok456 bot 777:zzz',
        cfg: {telegramToken: '777:zzz'}});
    assert.match(text, /NTT Auto v2[\s\S]*Lỗi môi trường/);
    for (const secret of ['abc123', 'tok456', '777:zzz']) assert.ok(!text.includes(secret), secret);
});

// ---------- Màn hình: chạy nguyên renderer.js trên DOM giả dựng từ index.html ----------
function element(tag, attrs = {}) {
    const classes = new Set(String(attrs.class ?? '').split(/\s+/).filter(Boolean));
    const listeners = {};
    const el = {tag, attrs, type: attrs.type ?? tag, value: attrs.value ?? '', checked: 'checked' in attrs, hidden: 'hidden' in attrs,
        disabled: 'disabled' in attrs, title: attrs.title ?? '', textContent: '', open: false, children: [], style: {},
        dataset: Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-'))
            .map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v])),
        get className() { return [...classes].join(' '); },
        set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
        classList: {contains: c => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))},
        append(...nodes) { el.children.push(...nodes); },
        appendChild(node) { el.children.push(node); },
        replaceChildren(...nodes) { el.children = nodes; },
        querySelector: () => (el.child ??= element('small')),
        get firstElementChild() { return el.children[0] ?? el.querySelector(); },
        addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
        fire(name, e = {preventDefault() {}, currentTarget: el}) {
            el[`on${name}`]?.(e);
            (listeners[name] ?? []).forEach(fn => fn(e));
        },
        click() { el.fire('click'); },
        showModal() { el.open = true; },
        close() { el.open = false; el.fire('close'); },
    };
    return el;
}

function screen({cfg = {}, runtime, storage = {}} = {}) {
    const all = [], byId = new Map(), navs = [];
    for (const [, tag, raw] of read('src/index.html').matchAll(/<([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
        const attrs = Object.fromEntries([...raw.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(m => [m[1], m[2] ?? '']));
        const el = element(tag, attrs);
        all.push(el);
        if (attrs.id) byId.set(attrs.id, el);
        if (tag === 'nav') navs.push([]);
        if (tag === 'button' && attrs['data-view']) {
            const group = navs.at(-1);
            group.push(el);
            el.parentElement = {querySelectorAll: () => group};
        }
    }
    const main = all.find(e => e.tag === 'main'), body = all.find(e => e.tag === 'body');
    const query = selector => {
        if (selector === 'main') return [main];
        const m = /^(?:#(\w+) )?(\w+)?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
        const [, , tag, cls, attr, value] = m;
        return all.filter(e => (!tag || e.tag === tag) && (!cls || e.classList.contains(cls))
            && (!attr || (attr === 'open' ? e.open : attr in e.attrs && (value === undefined || e.attrs[attr] === value))));
    };
    const document = {body,
        getElementById: id => byId.get(id) ?? (/^step\d$/.test(id) ? byId.set(id, element('div')).get(id) : null),
        createElement: tag => element(tag),
        querySelectorAll: query,
        querySelector: s => query(s)[0] ?? null,
        addEventListener() {},
    };
    const calls = [];
    const replies = {'get-config': {...cfg}, runtime, 'setup-status': [], 'flag-list': []};
    const ipcRenderer = {on() {}, send() {}, invoke: async (channel, ...args) => (calls.push([channel, ...args]), replies[channel])};
    const stubs = {electron: {ipcRenderer, shell: {}}, './dayOverview.cjs': dayOverview};
    const api = new Function('require', 'window', 'document', 'localStorage', 'setInterval', 'navigator', 'alert', 'confirm',
        `${read('src/renderer.js')}\nreturn {openConfig, closeConfig, autoSave, selectHours};`)(
        id => stubs[id] ?? require(id), {alert() {}, confirm: () => true, innerHeight: 800}, document,
        {getItem: k => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v); }}, () => 0, {}, () => {}, () => true);
    return {...api, $: id => byId.get(id), body, main, calls, saves: () => calls.filter(c => c[0] === 'save-config').map(c => c[1])};
}

test('FEAT-042 mọi id mà renderer.js dùng đều có trong index.html', () => {
    const html = read('src/index.html');
    const ids = [...read('src/renderer.js').matchAll(/\$\('([\w-]+)'\)/g)].map(m => m[1]);
    assert.deepEqual([...new Set(ids)].filter(id => !html.includes(`id="${id}"`)), []);
});

test('FEAT-042 TC-9 không việc nào chạy → "Rảnh", "0/3 lịch"', async () => {
    const s = screen({runtime: {job: '', lanes: {video: false, group: false, tiktok: false}, auth: [], flags: 0,
        verdicts: {PASS: 0, FLAG: 0, SKIP: 0, NODUB: 0}, profiles: {video: 'chrome-profile'}}});
    await tick();
    assert.equal(s.$('jobChip').textContent, 'Rảnh');
    assert.equal(s.$('laneChip').textContent, '0/3 lịch');
    assert.equal(s.$('profile-video').textContent, 'Chrome: chrome-profile');
});

test('FEAT-042 TC-12, TC-13 đóng cửa sổ cấu hình: không đổi thì đóng luôn; đổi thì hỏi, Ở lại giữ, Bỏ thay đổi không ghi', async () => {
    const s = screen({cfg: {caption: 'cũ', tiktokEnabled: false}});
    await tick();
    const dialog = s.$('dlgVideo');
    s.openConfig(dialog);
    s.closeConfig(dialog);
    assert.equal(dialog.open, false);
    assert.equal(s.$('dlgUnsaved').open, false);
    s.openConfig(dialog);
    s.$('caption').value = 'mới';
    s.$('tiktokEnabled').checked = true;
    s.$('tiktokEnabled').fire('change');
    s.closeConfig(dialog);
    assert.equal(s.$('dlgUnsaved').open, true);
    s.$('btnUnsavedStay').click();
    assert.equal(s.$('caption').value, 'mới');
    assert.equal(dialog.open, true);
    s.closeConfig(dialog);
    s.$('btnUnsavedDrop').click();
    await tick();
    assert.equal(s.$('caption').value, 'cũ');
    assert.equal(s.$('tiktokEnabled').checked, false);
    assert.equal(dialog.open, false);
    assert.deepEqual(s.saves(), []);
});

test('FEAT-042 TC-14 Chế độ kỹ thuật theo giá trị đã lưu; Test Telegram luôn hiện', async () => {
    const s = screen({cfg: {techMode: true}});
    await tick();
    assert.ok(s.body.classList.contains('tech'));
    s.$('techMode').checked = false;
    s.$('btnSave').fire('click', {currentTarget: {closest: () => null}});
    await tick();
    assert.ok(!s.body.classList.contains('tech'));
    assert.ok(!s.$('btnTele').classList.contains('dev'));
});

test('FEAT-042 TC-27 kéo ngược 11h → 8h gán 4 giờ, lưu 1 lần; gán Trống thì xoá', async () => {
    const s = screen();
    await tick();
    for (const [job, expected] of [['tiktok', '8=tiktok,9=tiktok,10=tiktok,11=tiktok'], ['', '']]) {
        const before = s.saves().length;
        s.selectHours(11, 8);
        s.$('calBulkJob').value = job;
        s.$('calBulkJob').fire('change');
        await tick();
        assert.equal(s.saves().length, before + 1);
        assert.equal(s.saves().at(-1).dayHours, expected);
    }
});

test('FEAT-042 TC-29 tab đã nhớ từ bản cũ vẫn mở đúng sau khi đổi tên', async () => {
    const s = screen({storage: {featTab: 'featTiktok'}});
    await tick();
    assert.equal(s.$('featTiktok').hidden, false);
    assert.equal(s.$('featVideo').hidden, true);
});
