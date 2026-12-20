import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { patchSafeConsole } from '../transam_safe_console.js';

const preset = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
const check = preset ? test : test.skip;
const original = preset && JSON.parse(readFileSync(preset, 'utf8').replace(/^\uFEFF/, ''))
    .extensions.tavern_helper.scripts.find(s => s.content.includes('function bigSummaryText(')).content;
const patched = preset && patchSafeConsole(original);
const get = name => patched.match(new RegExp('^function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}', 'm'))[0];

check('P33 控制台升级幂等，原样保留自定义、缺失和重复的实现', () => {
    new vm.Script(patched);
    assert.match(patched, /P33-haro-export-privacy/);
    assert.match(patched, /P33-haro-summary-privacy/);
    assert.equal(patchSafeConsole(patched), patched);
    const crlf = text => text.replace(/\r?\n/g, '\r\n');
    assert.equal(patchSafeConsole(crlf(original)), crlf(patched));
    if (original === patched) return;
    const custom = original.replace('function bigSummaryText(row) {', 'function bigSummaryText(row) { /* custom */');
    assert.doesNotMatch(patchSafeConsole(custom), /P33-haro-summary-privacy/);
    for (const modified of [
        original.replace('function taStitchRestoreSecretsInPlace', 'function customRestore'),
        original + '\nfunction taStitchRedactSecretsInPlace(node) {\n  return node;\n}',
        original.replace('schemaVersion: 2,\n    presetVersion: srcExt', 'schemaVersion: 3,\n    presetVersion: srcExt'),
    ]) {
        const result = patchSafeConsole(modified);
        assert.doesNotMatch(result, /P33-haro-export-privacy/);
        assert.doesNotMatch(result, /TA_STITCH_SECRET_KEY_RX = .*custom\[_-\]/);
    }
});

check('导出与恢复共用密钥和地址屏蔽规则，保留本机凭据，内部迁移不丢配置', () => {
    const key = 'ta-core:self-heal-config:v1';
    const config = {customModel:'qa-model', customUrl:'https://fake.invalid/?key=FAKE_CANARY_URL', customKey:'FAKE_CANARY_KEY',
        profiles:[{apiKey:'FAKE_CANARY_API', headers:{Authorization:'FAKE_CANARY_AUTH', 'x-goog-api-key':'FAKE_CANARY_GOOGLE'}}]};
    const store = { [key]:JSON.stringify(config), 'ta-core:mvu-mode:v1':'managed' };
    const functions = [...['normalizeRestateShare','extractRestateShare'].filter(name=>patched.includes('function '+name+'(')),'taStitchDeepClone', 'taStitchFindPrompt', 'taStitchRedactSecretsInPlace',
        'taStitchRestoreSecretsInPlace', 'extractFullUserStateSnapshot'].map(get).join('\n');
    const api = vm.runInNewContext([
        patched.match(/^const TA_STITCH_SECRET_KEY_RX = .*$/m)[0], functions,
        '({extract:extractFullUserStateSnapshot, restore:taStitchRestoreSecretsInPlace})',
    ].join('\n'), {host:{localStorage:{getItem:k => store[k]}}});
    const exported = api.extract({});
    assert.doesNotMatch(JSON.stringify(exported), /FAKE_CANARY/);
    const entry = exported.browserStorage[key];
    assert.equal(entry.customModel, 'qa-model');
    assert.equal(exported.browserStorage['ta-core:mvu-mode:v1'], 'managed');
    assert.equal(entry.customUrl, '');
    assert.equal(entry.customKey, '');
    const local = {customKey:'LOCAL_KEY', customUrl:'https://local.invalid/'};
    api.restore(entry, local);
    assert.equal(entry.customKey, local.customKey);
    assert.equal(entry.customUrl, local.customUrl);
    assert.deepEqual(structuredClone(api.extract({}, {redactSecrets:false}).browserStorage[key]), config);
    assert.equal(store[key], JSON.stringify(config));
    store[key] = '{"customKey":"FAKE_CANARY_UNCLOSED';
    assert.ok(!(key in api.extract({}).browserStorage));
});

check('大总结隔离私密块、截断和同名嵌套，保留可见续段、普通括号及相似标签', () => {
    const clean = vm.runInNewContext('(' + get('bigSummaryText') + ')', {bigSummaryOriginal:x => x});
    const before = '<ta_zh>他说（桥边）</ta_zh>', after = '<ta_zh>离开</ta_zh>';
    for (const tag of ['think', 'ta_plan', 'ta_npc_inner', 'ta_inner', 'ta_choices', 'ta_record', 'ta_graph_delta',
        'graph_op', 'ta_hub', 'ta_user_record', 'ta_source', 'ta_resolve', 'UpdateVariable', 'JSONPatch',
        'tw_mind', 'tw_inner', 'tw_graph_delta', 'cot', 'ta_cot']) {
        const open = '<' + tag + ' v="1">', close = '</' + tag + '>';
        const block = open + '内部' + close;
        assert.equal(clean(before + block + after), '他说（桥边）离开', tag);
        assert.equal(clean(before + open + '内部' + after), '他说（桥边）', tag);
        assert.equal(clean(before + open + block + '内部' + close + after), '他说（桥边）离开', tag);
    }
    assert.equal(clean('<ta_plan>指令提到 <ta_inner></ta_plan>' + after), '离开');
    assert.equal(clean('正文<ta_inner>甲<ta_record>乙</ta_record>丙</ta_inner>结尾'), '正文结尾');
    assert.equal(clean('正文&lt;ta_inner&gt;隐私&lt;/ta_inner&gt;结尾'), '正文结尾');
    assert.equal(clean('甲＜tw_inner＞隐私＜/tw_inner＞乙'), '甲乙');
    assert.equal(clean('甲&#60;ta_inner v="x&amp;y"&#62;隐私&#60;/ta_inner&#62;乙'), '甲乙');
    assert.equal(clean('前文<ta_graph_delta />（自检：删）<ta_inner_log>保留</ta_inner_log>'), '前文<ta_inner_log>保留</ta_inner_log>');
});

