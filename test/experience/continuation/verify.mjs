import {checkedWriter} from '../writer_fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// The same checks run in the repository and against the unpacked runtime ZIP.
// None of the validation scripts or CLI wrappers needs to ship to the phone.
const runtime = file => process.env.HARO_DIR
    ? pathToFileURL(resolve(process.env.HARO_DIR, file)) : new URL('../../../' + file, import.meta.url);
const { mergeClosedContinuation, patchContinueEvents, patchContinuation } = await import(runtime('transam_continuation.js'));
const { extractQueryFloorText, previewBackfillFloor } = await import(runtime('backfill.js'));
const { upgradeRubyWriting } = await import(runtime('transam_ruby.js'));

const segment = (t, n) => '<ta_plan>段落'+n+'</ta_plan><ta_zh>'+t+'</ta_zh><ta_record>'+t+'</ta_record>'+
    '<ta_graph_delta>'+JSON.stringify({facts:[{id:'f1',content:t}]})+'</ta_graph_delta><ta_resolve>[]</ta_resolve>';
const first = segment('顾澄扣上黄铜锁。', 1);
const second = segment('沈星交出银环钥匙。', 2);
const third = segment('顾澄放好钥匙。', 3);
const noDelta = first.replace(/<ta_graph_delta>.*?<\/ta_graph_delta>/, '');
const clean = s => s.replace(/<ta_plan>.*?<\/ta_plan>/g, '');
const count = (s, key) => s.split('<ta_'+key+'>').length - 1;

for (const response of [first+second, noDelta+second, clean(noDelta)+second, second]) {
    const merged = mergeClosedContinuation(first,response);
    assert.equal(count(merged,'record'),1);
    assert.equal(count(merged,'plan'),1);
    assert.equal(count(merged,'zh'),2);
    assert.equal(count(merged,'graph_delta'),2);
    assert.ok(merged.includes('<ta_record>顾澄扣上黄铜锁。\n沈星交出银环钥匙。</ta_record>'));
    const thrice = mergeClosedContinuation(merged,merged+third);
    assert.equal(count(thrice,'graph_delta'),3);
    assert.equal(count(thrice,'record'),1);
    const row = {mes:thrice,is_user:false};
    for(const get of [extractQueryFloorText,previewBackfillFloor]){
        const {text} = get(row);
        assert.match(text,/黄铜锁.*银环钥匙.*放好钥匙/s);
        assert.doesNotMatch(text,/ta_graph_delta|ta_plan|ta_record/);
    }
}
assert.equal(mergeClosedContinuation('<ta_zh>递给','<ta_zh>递给顾澄。</ta_zh>'),null);
assert.equal(mergeClosedContinuation(first,first),null);
assert.equal(mergeClosedContinuation(first,first+first),first);
assert.equal(mergeClosedContinuation(first,first+'<ta_resolve>[]</ta_resolve>'),null);
const echoed = mergeClosedContinuation(first,first+segment('顾澄扣上黄铜锁。沈星交出钥匙。',2));
assert.ok(echoed.includes('<ta_zh>沈星交出钥匙。</ta_zh>'));

// 1.19.1 appendFinal uses the already filtered generation copy as its prefix.
// The stored original still holds the private thought, actual graph and recap.
const beforeStamp = '柜员给我盖了章，收起印章。';
const afterStamp = '她递回凭证。';
const visible = beforeStamp + afterStamp;
const filtered = '<ta_zh>' + visible + '</ta_zh><ta_record></ta_record><ta_graph_delta>{}</ta_graph_delta>';
const handoff = segment('沈星把凭证交到顾澄手里。', 2);
for (const thought of [
    '<ta_npc_inner>沈星：私密编码鹿鸣908</ta_npc_inner>',
    '<ta_inner>沈星：<ta_inner>鹿鸣908</ta_inner>。</ta_inner>',
    '<tw_inner>私密编码鹿鸣908</tw_inner>'
]) {
    const stored = clean(segment(visible, 1)).replace(visible, beforeStamp + thought + afterStamp);
    const result = mergeClosedContinuation(stored, filtered + handoff);
    assert.equal(count(result, 'zh'), 2);
    assert.equal(count(result, 'graph_delta'), 2);
    assert.equal(count(result, 'record'), 1);
    assert.ok(result.includes(beforeStamp + thought + afterStamp));
    assert.ok(result.includes('<ta_record>' + visible + '\n沈星把凭证交到顾澄手里。</ta_record>'));
    assert.equal(result.split('鹿鸣908').length, 2, '私密只留在原位置，不复制到公开记录');
    assert.equal(mergeClosedContinuation(stored, filtered.replace('递回', '收走') + handoff), null);
    assert.equal(mergeClosedContinuation(stored, filtered.replace(beforeStamp, '') + handoff), null);
    assert.equal(mergeClosedContinuation(stored.replace(thought, '<ta_inner>未合上'), filtered + handoff), null);
}

// Exercise both the shipped kernel, when available, and a small independent
// copy of the old formatting hooks so clean checkouts also cover the upgrade.
function checkPlanBoundaries(kernel) {
    const patched = patchContinuation(kernel);
    assert.equal(patchContinuation(patched), patched);
    assert.match(patched, /P25-plan-boundaries/);
    const start = patched.indexOf('function sanitizeAssistantTextForFormatGuard(');
    const end = patched.indexOf('function sanitizeExternalMvuSystemTextForFormatGuard(', start);
    assert.ok(start >= 0 && end > start);
    const fn = new vm.Script('(' + patched.slice(start, end).trim() + ')(text, flags)');
    const format = (text, flags) => fn.runInNewContext({text, flags},
        {timeout: 1000, contextCodeGeneration: {strings: false, wasm: false}});
    for (const tag of ['ta', 'tw']) {
        const plan = '<'+tag+'_plan>文中可穿插 <'+tag+'_inner>，结尾用 <'+tag+'_npc_inner>。</'+tag+'_plan>';
        const inline = '<'+tag+'_inner>隐私一</'+tag+'_inner>';
        const panel = '<'+tag+'_npc_inner>隐私二</'+tag+'_npc_inner>';
        const body = '<'+tag+'_zh>沈星落锁。'+inline+'她转身。</'+tag+'_zh>';
        const publicBody = body.replace(inline, '');
        const text = plan + body + panel;
        const flags = {plan: true, record: true};
        assert.equal(format(text, flags), plan + publicBody);
        assert.equal(format(text, {...flags, plan: false}), publicBody);
        assert.equal(format(text, {...flags, npcInner: true}), plan + publicBody + panel);
        assert.equal(format(text, {...flags, npcInnerInline: true}), plan + body);
    }
}
checkPlanBoundaries(String.raw`/* haro-bridge v1 preserve-continued-segments */
function taConvergeDuplicateStoryAndAuditDrafts() {}
function sanitizeAssistantTextForFormatGuard(rawText, flags, effMvuMode) {
    let text = rawText, f = flags;
    if (!f.plan) text = text.replace(/<(?:ta|tw)_plan\b[^>]*>[\s\S]*?<\/(?:ta|tw)_plan\s*>/gi, '');
    if (!f.npcInnerInline) text = text.replace(/<(?:ta|tw)_inner\b[^>]*>[\s\S]*?<\/(?:ta|tw)_inner\s*>/gi, '');
    if (!f.npcInner || f.npcInnerInline) text = text.replace(/<(?:ta|tw)_npc_inner\b[^>]*>[\s\S]*?<\/(?:ta|tw)_npc_inner\s*>/gi, '');
    return text;
}
function sanitizeExternalMvuSystemTextForFormatGuard() {}`);

const file = process.env.TRANSAM_FILE || runtime('dist/TRANS-AM-v1.5.0.9-haro.json');
if (fs.existsSync(file)) {
    const scripts = JSON.parse(fs.readFileSync(file,'utf8')).extensions.tavern_helper.scripts;
    const controller = scripts.find(s=>s.content.includes('let planContinueRun = null;')).content;
    const kernel = scripts.find(s=>s.content.includes('function taConvergeDuplicateStoryAndAuditDrafts(')).content;
    const installed = patchContinueEvents(controller);
    assert.ok(installed.includes(mergeClosedContinuation.toString()));
    assert.equal(patchContinueEvents(installed),installed);
    assert.match(installed, /P25-console-plan-boundaries/);
    const consoleHook = new vm.Script(installed.slice(installed.indexOf('function enforceNpcInnerOff('),
        installed.indexOf('function isCotSlotSelfCheck(')) + '\nenforceNpcInnerOff(data);');
    for (const encoded of [false, true]) {
        const close = tag => encoded ? '&lt;/' + tag + '&gt;' : '</' + tag + '>';
        const plan = '<ta_plan>使用 <ta_inner> 或 <ta_npc_inner>。' + close('ta_plan');
        const content = plan + '<ta_zh>她关门。<ta_inner>念头' + close('ta_inner') +
            '他点头。</ta_zh><ta_npc_inner>心声' + close('ta_npc_inner');
        const data = {messages: [{role: 'assistant', content}, {role: 'assistant', content: [{type: 'text', text: content}]}]};
        consoleHook.runInNewContext({data, quickApi: {get: () => ({})}, quickPrompt: () => ({enabled: false})},
            {timeout: 1000, contextCodeGeneration: {strings: false, wasm: false}});
        const expected = plan + '<ta_zh>她关门。他点头。</ta_zh>';
        assert.equal(data.messages.at(-2).content, expected);
        assert.equal(data.messages.at(-1).content[0].text, expected);
    }
    checkPlanBoundaries(kernel);
    const upgraded = upgradeRubyWriting(installed);
    await checkedWriter(upgraded,runtime);
    const edited = installed.replace('function mountRubyWriting(', 'function mountRubyWriting( /* customised */ ');
    assert.equal(upgradeRubyWriting(edited),edited);
}
console.log('PASS Native Continue keeps all body and graph segments, folds one recap and preserves incomplete tails');
