import test from 'node:test';
import assert from 'node:assert/strict';
import {translateEnv} from '../src/subswap.js';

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
