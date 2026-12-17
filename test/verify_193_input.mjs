import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { hasSafeInput, patchSafeInput, restoreHaroInputTail } from '../transam_safe_input.js';
import { patchSafeKernel } from '../transam_safe_kernel.js';

const speaker = '沈星', name = '林舟';
const gate = () => ({role:'user',content:'<ta_rule_epistemic_gate>按角色所知</ta_rule_epistemic_gate>'});
const focus = () => ({role:'system',content:'【本轮约定与伏笔】请按角色所知回应。'});
const lock = () => ({role:'user',content:'<ta_rule_execution_lock>锁定</ta_rule_execution_lock>'});
const live = () => [{name:speaker},{name}];
const short = '钥匙呢？';
const long = '请说说之前归还铜钥匙的约定。';

test('单聊和群聊都只接受真实姓名及完整正文，将视角规则放回玩家输入之前',async () => {
    const chat = [{is_user:false, name:speaker, mes:'沈星登船。', swipe_id:0},
        {is_user:true, name, mes:short, swipe_id:0}];
    const {idxSandbox:env, ctx, taBridgeObj} = await bootHarness({chat,withBridge:true});
    ctx.name1 = name;
    Object.assign(env.getSettings(), {autoSeedProfileFromLore:false, speakerMode:'manual',activeSpeaker:speaker});
    taBridgeObj.presetVersion = '1.5.0.9';
    taBridgeObj.capabilities = {floorAnnotation:true};
    env.document[Symbol.for('transam.history.window')] = {recentWindowStart:()=>0};
    const prompts = new Map();
    env.setExtensionPrompt = (tag,body)=>prompts.set(tag,body);
    await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
    const view = prompts.get('epistemic_graph_perspective');
    const recall = prompts.get('epistemic_graph_rag');
    assert.match(view,/本轮接续/);
    for (const [prefix,body,valid,group] of [
        ['',short,true],['林舟: ',short,true],['林舟：',short,true],['林舟: ',short+'不匹配',false],
        ['林舟甲: ',short,false],['别人: ',short,false],['林舟: ',short,true,'crew'],['错名: ',short,false,'crew'],
    ]) {
        ctx.groupId = group;
        const player = {role:'user',content:prefix+body,__taFloor:1},rule = gate();
        const data = {type:'normal',messages:[
            {role:'assistant',content:'沈星: 沈星登船。',__taFloor:0},
            {role:'system',content:[view,recall].filter(Boolean).join('\n\n')},lock(),player,rule,
        ]};
        const before = structuredClone(data.messages);
        env.arrangeNarrative(data,ctx.chatId);
        if (!valid) { assert.deepEqual(data.messages,before); continue; }
        assert.equal(data.messages.at(-3),rule);
        assert.equal(data.messages.at(-2),player);
        assert.equal(data.messages.at(-2).content,prefix+body);
        assert.match(data.messages.at(-1).content,/本轮接续/);
    }
});

function exerciseTail(restore) {
    for (const text of [short,long]) for (const stamp of [true,false]) for (const prefix of ['','林舟: ','林舟：']) {
        const rule = gate(), reminder = focus(), source = {role:'user',content:prefix+text};
        if (stamp) source.__taFloor = 1;
        const last = {role:'system',content:'格式'};
        const a = [lock(),reminder,source,rule,last], ready = [a[0],rule,reminder,source,last];
        restore(a,{index:1,text},live);
        assert.deepEqual(a,ready);
        assert.equal(a.at(-2),source);
        assert.equal(source.content,prefix+text);
        restore(a,{index:1,text},live);
        assert.deepEqual(a,ready);
    }
}

test('内核兜底保留姓名、短句、提醒、尾部 system 和原消息对象',()=>exerciseTail(restoreHaroInputTail));

test('内核不搬动错误署名、混合规则、历史、工具、多模态或歧义来源',() => {
    for (const change of [
        a=>a[1].content='张三: '+short, a=>a[1].content+=long, a=>a[1].__taFloor=0,
        a=>a[2].__taFloor=2, a=>a[2].content+='另一段规则', a=>a[2].__taHistoryBackfilled=true,
        a=>a[1].__taHistoryCompacted=true, a=>a.push({role:'assistant',content:'预填'}),
        a=>a.unshift({role:'tool',content:'result'}), a=>a[1].content=[{type:'image_url'}],
        a=>a.push({role:'user',content:'附言'}), a=>a.splice(1,0,{...a[1]}),
        a=>{delete a[1].__taFloor;a.splice(1,0,{...a[1]});},
    ]) {
        const a=[lock(),{role:'user',content:'林舟: '+short,__taFloor:1},gate()];
        change(a);
        const before=structuredClone(a);
        restoreHaroInputTail(a,{index:1,text:short},live);
        assert.deepEqual(a,before);
    }
});

const preset = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json',import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url)
].find(existsSync);
const source = preset && JSON.parse(readFileSync(preset,'utf8').replace(/^\uFEFF/,'')).extensions.tavern_helper.scripts
    .find(s=>s.content.includes('function taConvergeDuplicateStoryAndAuditDrafts(')).content;

test('P32 内核先复位输入再转义，重复、缺失或定制函数均不覆盖',{skip:!preset},()=>{
    const next=patchSafeInput(source);
    assert.ok(hasSafeInput(next));
    new vm.Script(next);
    const combined = patchSafeKernel(next);
    assert.equal(combined,patchSafeInput(patchSafeKernel(source)));
    assert.match(combined,/P33-haro-safe-kernel/);
    new vm.Script(combined);
    assert.equal(patchSafeInput(next),next);
    const crlf = s=>s.replace(/\r?\n/g,'\r\n');
    assert.equal(patchSafeInput(crlf(source)),crlf(next));
    const start = next.indexOf('restoreHaroInputTail(body.messages, floor, readLiveChatMessages);');
    assert.ok(start>0 && start<next.indexOf('ensureStandaloneUserAnchorAndDilution(body.messages, floor, true'));
    const fn = next.match(/^    function restoreHaroInputTail\([^\n]*\) \{[\s\S]*?\n    \}/m)[0];
    exerciseTail(vm.runInNewContext('('+fn+')'));
    if (source===next) return;
    for(const other of [
        source.replace('function prepareRequest(', 'function customRequest('),
        source.replace('function prepareRequest(', 'function prepareRequest(/*custom*/'),
        source+'\n    function prepareRequest() {\n    }',
    ]) assert.equal(patchSafeInput(other),other);
});

test('X006 的 read_turn_input 实际收到当前具名短句，不会读到视角规则或上一轮同文',{skip:!preset},()=>{
    const kernel = patchSafeInput(patchSafeKernel(source));
    const bodies = ['restoreHaroInputTail','normalizedMessageRole','findTrailingUserIndexSkippingSystem',
        'extractPureTextFromTrailingUserMsg','injectTool'].map(name =>
        kernel.match(new RegExp('^    function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}', 'm'))[0]);
    const {restore,inject} = vm.runInNewContext(
        bodies.join('\n') + '\n({restore:restoreHaroInputTail,inject:injectTool})',{
            TRANSAM_TOOL_NAME:'transam_content', SYNTHETIC_INPUT_TOOL_NAME:'read_turn_input',
            GEMINI_SKIP_THOUGHT_SIG:'placeholder',appendSyntheticToolPrompt(){},
            syntheticInputTool(){return {};},syntheticTool(){return {};},
        });
    const rule = gate(), reminder = focus(), value = name+': '+short;
    const body = {messages:[{role:'user',content:value,__taFloor:0},lock(),reminder,
        {role:'user',content:value,__taFloor:1},rule,{role:'system',content:'格式'}]};
    restore(body.messages,{index:1,text:short},live);
    inject(body,{isStory:true,transAmActive:true});
    const last = body.messages.at(-1);
    assert.equal(last.name,'read_turn_input');
    assert.equal(last.content,value);
    assert.ok(body.messages.indexOf(rule)<body.messages.indexOf(reminder));
    assert.equal(body.messages.filter(m=>m.content===rule.content).length,1);
    assert.equal(body.messages[0].__taFloor,0);
});

