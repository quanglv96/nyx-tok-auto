// FEAT-027: tiến trình subswap thường trú (worker giả tiêm qua io.spawn)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {vietSub, coverSub, sayPreview} from '../src/subswap.js';

const tick = () => new Promise(r => setImmediate(r));
const until = async f => { while (!f()) await tick(); };

function fakeProc(onLine) {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => setImmediate(() => p.emit('close', null));
    p.stdin = Object.assign(new EventEmitter(), {
        lines: [],
        write(s) {
            for (const l of s.split('\n').filter(Boolean)) {
                const req = JSON.parse(l);
                this.lines.push(req);
                onLine?.(req, p);
            }
            return true;
        },
    });
    return p;
}

const reply = (p, code, log = '') => setImmediate(() => {
    if (log) p.stderr.emit('data', log);
    p.stdout.emit('data', `@@SUBSWAP_DONE ${code}\r\n`);
});

// mỗi test một ffmpeg khác → worker của test trước (rảnh) bị thay bằng worker mới
let n = 0;
function harness({onReq = (req, p) => reply(p, 0), onSolo = (args, p) => setImmediate(() => p.emit('close', 0))} = {}) {
    const ffmpeg = `ff-${++n}`;
    const workers = [], solos = [];
    const io = {
        subEnv: async () => ({python: 'py', script: 'main.py'}),
        spawn: (cmd, args, opts) => {
            if (args[1] === 'serve') {
                const p = fakeProc(onReq);
                workers.push({p, opts});
                return p;
            }
            const p = fakeProc();
            solos.push({p, args, opts});
            onSolo(args, p);
            return p;
        },
    };
    return {ffmpeg, io, workers, solos};
}

test('TC-1: hai lượt Việt hoá liên tiếp dùng chung một worker, spawn một lần', async () => {
    const h = harness();
    const a = await vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io});
    const b = await vietSub(h.ffmpeg, 'b.mp4', 'W', {io: h.io});
    assert.equal(h.workers.length, 1);
    assert.equal(h.solos.length, 0);
    assert.equal(a.output, path.join('W', 'a', 'output.mp4'));
    assert.equal(b.output, path.join('W', 'b', 'output.mp4'));
    assert.deepEqual(h.workers[0].p.stdin.lines.map(r => r.argv.at(-3)), ['a.mp4', 'b.mp4']);
    assert.equal(h.workers[0].opts.env.FFMPEG, h.ffmpeg);
});

test('FEAT-031 AC-1: vietSub truyền --style khi có loại video, không có thì giữ lệnh cũ', async () => {
    const h = harness();
    await vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io, style: 'product'});
    await vietSub(h.ffmpeg, 'b.mp4', 'W', {io: h.io});
    const [a, b] = h.workers[0].p.stdin.lines.map(r => r.argv);
    assert.deepEqual(a.slice(-2), ['--style', 'product']);
    assert.ok(!b.includes('--style'));
});

test('TC-3: worker trả mã 3 → vietSub/coverSub trả output null', async () => {
    const h = harness({onReq: (req, p) => reply(p, 3)});
    assert.equal((await vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io})).output, null);
    assert.equal((await coverSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io})).output, null);
    assert.equal(h.workers.length, 1);
});

test('FEAT-033 AC-10: mã 4, 5 → vietSub trả verdict từ state.json, cả worker lẫn tiến trình riêng', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'subswap-'));
    const verdict = {result: 'FLAG', score: 5, reasons: ['tổng 5.0 điểm, dưới 7.0']};
    fs.mkdirSync(path.join(work, 'a'));
    fs.writeFileSync(path.join(work, 'a', 'state.json'), JSON.stringify({done: [], precheck: verdict}));
    let hold = false;
    const h = harness({onReq: (req, p) => { if (!hold) reply(p, 4); }, onSolo: (args, p) => setImmediate(() => p.emit('close', 5))});
    const viaWorker = await vietSub(h.ffmpeg, 'a.mp4', work, {io: h.io, precheck: true});
    assert.equal(viaWorker.output, null);
    assert.deepEqual(viaWorker.verdict, verdict);
    assert.equal(h.workers[0].p.stdin.lines[0].argv.at(-1), '--precheck');

    hold = true;
    const busy = coverSub(h.ffmpeg, 'b.mp4', work, {io: h.io});
    await until(() => h.workers[0].p.stdin.lines.length === 2);
    assert.deepEqual((await vietSub(h.ffmpeg, 'a.mp4', work, {io: h.io, precheck: true})).verdict, verdict);
    assert.equal(h.solos.length, 1);
    reply(h.workers[0].p, 0);
    await busy;
});

test('FEAT-033 AC-14: coverSub và vietSub không bật precheck → không gửi --precheck', async () => {
    const h = harness();
    await coverSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io});
    await vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io});
    assert.ok(h.workers[0].p.stdin.lines.every(r => !r.argv.includes('--precheck')));
});

test('TC-4: worker trả mã 1 → reject kèm 6 dòng log cuối, không lẫn dấu DONE', async () => {
    const log = Array.from({length: 8}, (_, i) => `dòng ${i + 1}`).join('\n') + '\n';
    const h = harness({onReq: (req, p) => reply(p, 1, log)});
    await assert.rejects(coverSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io}), err => {
        assert.match(err.message, /^subswap lỗi \(exit 1\):/);
        assert.match(err.message, /dòng 4\ndòng 5\ndòng 6\ndòng 7\ndòng 8/);
        assert.doesNotMatch(err.message, /dòng 2\n|@@SUBSWAP_DONE/);
        return true;
    });
});

test('TC-5: worker chết giữa lượt 1 → lỗi kèm mã thoát; lượt 2 spawn worker mới và thành công', async () => {
    let first = true;
    const h = harness({
        onReq: (req, p) => {
            if (!first) return reply(p, 0);
            first = false;
            setImmediate(() => { p.stderr.emit('data', 'Traceback: chết\n'); p.emit('close', 3221225477); });
        },
    });
    await assert.rejects(vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io}), /exit 3221225477[\s\S]*Traceback/);
    const b = await vietSub(h.ffmpeg, 'b.mp4', 'W', {io: h.io});
    assert.equal(b.output, path.join('W', 'b', 'output.mp4'));
    assert.equal(h.workers.length, 2);
});

test('TC-5b: worker thoát mã 0 giữa lượt vẫn là lỗi', async () => {
    const h = harness({onReq: (req, p) => setImmediate(() => p.emit('close', 0))});
    await assert.rejects(coverSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io}), /exit 0/);
});

test('TC-6: worker đang bận → yêu cầu sau chạy tiến trình riêng, không chờ', async () => {
    let release;
    const h = harness({onReq: (req, p) => { release = () => reply(p, 0); }});
    const first = vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io});
    await until(() => release);
    const second = await coverSub(h.ffmpeg, 'b.mp4', 'W2', {io: h.io});
    assert.equal(second.output, path.join('W2', 'b', 'nosub.mp4'));
    assert.equal(h.solos.length, 1);
    assert.deepEqual(h.solos[0].args, ['main.py', '--work-dir', 'W2', 'cover', 'b.mp4']);
    release();
    assert.equal((await first).output, path.join('W', 'a', 'output.mp4'));
    assert.equal(h.workers.length, 1);
});

test('TC-7: lượt 1 có khoá dịch, lượt 2 không → lệnh lượt 2 không mang khoá cũ', async () => {
    const h = harness();
    await vietSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io, translate: {translateKey: 'k-1'}});
    await vietSub(h.ffmpeg, 'b.mp4', 'W', {io: h.io, translate: {}});
    assert.deepEqual(h.workers[0].p.stdin.lines.map(r => r.env), [{NTT_TRANSLATE_KEY: 'k-1'}, {}]);
});

test('TC-9: khoá dịch không xuất hiện trong cmd, log, tham số spawn worker', async () => {
    const logs = [];
    const h = harness({onReq: (req, p) => reply(p, 0, 'x subswap: dịch xong\n')});
    const {cmd} = await vietSub(h.ffmpeg, 'a.mp4', 'W',
        {io: h.io, translate: {translateKey: 'k-bi-mat'}, onLog: l => logs.push(l), onProgress: l => logs.push(l)});
    assert.ok(logs.includes('dịch xong'));
    for (const s of [cmd, ...logs, JSON.stringify(h.workers.map(w => w.opts.env))]) {
        assert.ok(!String(s).includes('k-bi-mat'), s);
    }
});

test('TC-10: kill qua onChild khi đang chạy → reject; yêu cầu sau spawn worker mới', async () => {
    let child = null;
    let first = true;
    const h = harness({onReq: (req, p) => { if (!first) reply(p, 0); first = false; }});
    const run = coverSub(h.ffmpeg, 'a.mp4', 'W', {io: h.io, onChild: p => { child = p; }});
    await until(() => child && h.workers[0].p.stdin.lines.length);
    assert.equal(child, h.workers[0].p);
    child.kill();
    await assert.rejects(run, /exit null/);
    await coverSub(h.ffmpeg, 'b.mp4', 'W', {io: h.io});
    assert.equal(h.workers.length, 2);
});

test('nghe thử (say) luôn chạy tiến trình riêng, không dùng worker', async () => {
    const h = harness();
    await sayPreview(h.ffmpeg, 'xin chào', 'a.wav', 'W', {io: h.io});
    assert.equal(h.workers.length, 0);
    assert.equal(h.solos[0].args[3], 'say');
});
