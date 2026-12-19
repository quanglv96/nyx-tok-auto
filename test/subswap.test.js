import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {failMsg, translateEnv} from '../src/subswap.js';

// FEAT-028 TC-1
test('requirements.txt của subswap ghim tokenizers bản dưới 1.0 cho vieneu', () => {
    const req = fs.readFileSync(new URL('../subswap/requirements.txt', import.meta.url), 'utf8');
    const m = /^tokenizers==(\d+)\.(\d+)(?:\.\d+)?\s*$/m.exec(req);
    assert.ok(m, 'thiếu dòng ghim tokenizers==x.y.z');
    assert.equal(Number(m[1]), 0);
    assert.match(req, /^vieneu==3\.8\./m, 'đổi vieneu thì xem lại ghim tokenizers (R-4)');
});

// FEAT-028 BUG-01 (TC-11, TC-12): pip đọc requirements.txt theo bảng mã máy (cp1252 trên Windows)
const reqBytes = () => fs.readFileSync(new URL('../subswap/requirements.txt', import.meta.url));
// Byte không có trong bảng cp1252 (Python decode strict sẽ lỗi), ví dụ 0x8D trong "gọi"
const CP1252_UNDEFINED = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

test('requirements.txt của subswap chỉ chứa ký tự ASCII', () => {
    const bad = [...reqBytes()].map((b, i) => [b, i]).filter(([b]) => b >= 0x80);
    assert.deepEqual(bad, [], 'byte ngoài ASCII [giá trị, vị trí]');
});

test('requirements.txt của subswap giải mã được bằng cp1252 không lỗi', () => {
    const bad = [...reqBytes()].filter(b => CP1252_UNDEFINED.has(b));
    assert.deepEqual(bad, []);
});

const TRACE = [
    'Traceback (most recent call last):',
    '  File "C:\\Users\\Admin\\AppData\\Roaming\\NTT Auto\\subenv\\Lib\\site-packages\\vieneu\\x.py", line 291, in _build_rows',
    '    phone_ids = self.tokenizer.encode(phonemes, add_special_tokens=False).ids',
].join('\r\n');

// FEAT-028 TC-4
test('failMsg chỉ giữ mã thoát và dòng lỗi gốc, bỏ traceback File/line', () => {
    const msg = failMsg(1, `${TRACE}\r\nAttributeError: 'tokenizers.Tokenizer' object has no attribute 'encode'\r\n`);
    assert.match(msg, /^subswap lỗi \(exit 1\): AttributeError: 'tokenizers\.Tokenizer' object has no attribute 'encode'/);
    assert.doesNotMatch(msg, /File "/);
    assert.doesNotMatch(msg, /line 291/);
    assert.match(msg, /cài lại môi trường/);
});

// FEAT-028 TC-5
test('failMsg kèm gợi ý cài lại môi trường khi thiếu module Python', () => {
    const msg = failMsg(1, `${TRACE}\nModuleNotFoundError: No module named 'vieneu'`);
    assert.match(msg, /ModuleNotFoundError: No module named 'vieneu'/);
    assert.match(msg, /cập nhật app để cài lại môi trường/);
    assert.match(failMsg(1, 'ImportError: DLL load failed'), /cài lại môi trường/);
});

// FEAT-028 TC-6
test('failMsg giữ dòng lỗi thường nhưng không gợi ý cài lại môi trường', () => {
    const msg = failMsg(2, `${TRACE}\nRuntimeError: ffmpeg không chạy`);
    assert.equal(msg, 'subswap lỗi (exit 2): RuntimeError: ffmpeg không chạy');
});

// FEAT-028 TC-6: lấy dòng lỗi cuối cùng khi có nhiều exception nối nhau
test('failMsg lấy dòng lỗi cuối cùng của chuỗi exception', () => {
    const msg = failMsg(1, 'KeyError: x\nDuring handling...\nvalueerror text\nmod.CustomException: hỏng');
    assert.equal(msg, 'subswap lỗi (exit 1): mod.CustomException: hỏng');
});

// FEAT-028 TC-7
test('failMsg giữ 6 dòng cuối như cũ khi tail không có dòng lỗi Python', () => {
    const tail = ['a', 'b', 'c', 'd', 'e', 'f', 'g', '@@SUBSWAP_DONE 1'].join('\n');
    assert.equal(failMsg(1, tail), 'subswap lỗi (exit 1):\nb\nc\nd\ne\nf\ng');
});

// FEAT-028 TC-8
test('failMsg chỉ báo mã thoát khi tail rỗng hoặc không truyền', () => {
    assert.equal(failMsg(1, ''), 'subswap lỗi (exit 1)');
    assert.equal(failMsg(1, '\r\n'), 'subswap lỗi (exit 1)');
    assert.equal(failMsg(null), 'subswap lỗi (exit null)');
});

// TC-25
test('translateEnv đặt cả URL và khoá đã lưu, đè giá trị env sẵn có khi gộp', () => {
    const env = translateEnv({translateUrl: 'http://10.8.0.1:2060', translateKey: 'k-1'});
    assert.deepEqual(env, {NTT_TRANSLATE_URL: 'http://10.8.0.1:2060', NTT_TRANSLATE_KEY: 'k-1'});
    const merged = {...{NTT_TRANSLATE_URL: 'http://old', NTT_TRANSLATE_KEY: 'old'}, ...env};
    assert.equal(merged.NTT_TRANSLATE_URL, 'http://10.8.0.1:2060');
    assert.equal(merged.NTT_TRANSLATE_KEY, 'k-1');
});

// TC-26
test('translateEnv không đặt biến nào khi hai ô trống hoặc chỉ có khoảng trắng', () => {
    assert.deepEqual(translateEnv({translateUrl: '', translateKey: ''}), {});
    assert.deepEqual(translateEnv({translateUrl: '   ', translateKey: '\t '}), {});
    assert.deepEqual(translateEnv(undefined), {});
    assert.deepEqual(translateEnv({}), {});
    const merged = {...{NTT_TRANSLATE_URL: 'http://old'}, ...translateEnv({})};
    assert.equal(merged.NTT_TRANSLATE_URL, 'http://old');
});

// TC-27
test('translateEnv chỉ đặt khoá khi chỉ điền X-KEY', () => {
    assert.deepEqual(translateEnv({translateUrl: '', translateKey: 'k-2'}), {NTT_TRANSLATE_KEY: 'k-2'});
});

// TC-28
test('translateEnv cắt khoảng trắng đầu/cuối của giá trị dán vào', () => {
    assert.deepEqual(translateEnv({translateUrl: '  http://10.8.0.1:2060 \n', translateKey: ' k-3 '}),
        {NTT_TRANSLATE_URL: 'http://10.8.0.1:2060', NTT_TRANSLATE_KEY: 'k-3'});
});
