import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeClosedContinuation, patchContinueEvents, patchContinuation } from '../transam_continuation.js';
import { extractQueryFloorText, previewBackfillFloor } from '../backfill.js';
import { upgradeRubyWriting, mountRubyWriting } from '../transam_ruby.js';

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
const file = process.env.TRANSAM_FILE || new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url);
if (fs.existsSync(file)) {
    const scripts = JSON.parse(fs.readFileSync(file,'utf8')).extensions.tavern_helper.scripts;
    const controller = scripts.find(s=>s.content.includes('let planContinueRun = null;')).content;
    const kernel = scripts.find(s=>s.content.includes('function taConvergeDuplicateStoryAndAuditDrafts(')).content;
    const installed = patchContinueEvents(controller);
    assert.ok(installed.includes(mergeClosedContinuation.toString()));
    assert.equal(patchContinueEvents(installed),installed);
    assert.equal(patchContinuation(patchContinuation(kernel)),patchContinuation(kernel));
    const upgraded = upgradeRubyWriting(installed);
    assert.ok(upgraded.includes(mountRubyWriting.toString()));
    const edited = installed.replace('function mountRubyWriting(', 'function mountRubyWriting( /* customised */ ');
    assert.equal(upgradeRubyWriting(edited),edited);
}
console.log('PASS Native Continue keeps all body and graph segments, folds one recap and preserves incomplete tails');
