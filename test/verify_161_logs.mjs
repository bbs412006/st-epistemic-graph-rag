import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as logs from '../memory_logs.js';
import * as backfill from '../backfill.js';
import * as ghost from '../ghost_hide.js';
import * as backend from '../backend_sync.js';
import * as provider from '../provider_api.js';
import * as lore from '../lore_profile_sync.js';
import * as story from '../story_context.js';
import { buildRecallJudgePrompt } from '../recall_judge.js';

const player = mes => ({ name:'玩家', is_user:true, mes });
const assistant = mes => ({ name:'沈星', mes });
const a = '沈星', b = '陆离', c = '乔雨';
const stamp = backfill.floorStamp;
const storage = cap => {
    const rows = new Map();
    return {getItem:key=>rows.get(key), removeItem:key=>rows.delete(key), setItem(key, value) {
        if (value.length > cap) throw Error('quota');
        rows.set(key,value);
    }};
};

// Actual generation callbacks. Only in-memory storage and fictional rows.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm,'').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g,'');
const cfg = {enabled:true,speakerMode:'manual',activeSpeaker:a,transamArchivePolicy:'strict',
    autoSeedProfileFromLore:false, autoHideCoveredFloors:false, summaryApi:{mode:'tavern'}};
const text = '沈星将青瓷药瓶交给了站在窗前的陆离。';
const ctx = {chatId:'trace',name2:a,chat:[player('开始。'),assistant('<ta_zh>'+text+'</ta_zh>'),
    player('青瓷药瓶给谁了？'+'雪'.repeat(1100)+'【查询结尾】')], chatMetadata:{},async saveMetadata(){}};
const g = new LongTermEpistemicGraph();
const handlers = new Map(), prompts = new Map();
const persistent = storage(800000);
let ready, actions;
const env = {
    ...backfill, ...backend, ...ghost, ...provider, ...lore, ...story, ...logs,
    createMemoryLogStore:opts=>logs.createMemoryLogStore({...opts,storage:persistent}),
    __taBridge__:{v:1,presetVersion:'1.5.0.9',historyFloors:5,capabilities:{floorAnnotation:true},modules:{historyWindow:true,haroMemory:true}},
    console, URL, Map, Set, Object, Array, Promise, localStorage:persistent,
    getContext:()=>ctx, extension_settings:{'st-epistemic-graph-rag':cfg},
    eventSource:{on:(name,fn)=>handlers.set(name,fn)},
    event_types:{ CHAT_CHANGED:'chat',CHAT_COMPLETION_SETTINGS_READY:'ready',GENERATION_STOPPED:'stop',MESSAGE_RECEIVED:'receive' },
    extension_prompt_types:{IN_CHAT:1},setExtensionPrompt:(key,value)=>prompts.set(key,value),
    jQuery(arg) {
        if (typeof arg === 'function') ready=Promise.resolve().then(arg);
        return {length:0,on(){return this},text(){return this},prop(){return false}};
    },
    getRequestHeaders:()=>({}),saveSettingsDebounced(){},setTimeout:()=>0,
    GraphStorage:class{async loadGraph(){return null} async saveGraph(){}},
    EmbeddingService:class{},LongTermEpistemicGraph:class{constructor(){return g}},
    importGraphJsonImpl(){},exportGraphJsonImpl(){},mountMemoryWand(next){ actions=next;return true; },
    refreshMemoryPanel(){},openMemoryCenter(){},
    document:{getElementById:()=>null,querySelector:()=>null,
        [Symbol.for('transam.history.window')]:{recentWindowStart:()=>0}}
};
env.globalThis=env;
Object.assign(env,runtimeModules);
vm.runInNewContext(source,env,{filename:'index.js'});
await ready;
await g.ingestEvent({
    event:{id:'evt',messageId:1,participants:[a]},
    facts:[{id:'vial',content:text}],epistemicGrants:[{npcId:a,factId:'vial',sourceType:'ACTOR'}]
});
const latest = () => actions.getLogs().entries.find(item=>item.kind==='recall');
async function request(){
    const copy = ctx.chat.map(row=>({...row}));
    await env.epistemicGraphInterceptor(copy,8192,()=>{},'normal');
    const memory = prompts.get('epistemic_graph_rag');
    assert.ok(memory.includes(text));
    assert.equal(latest().deliveryStatus,'selected');
    return {type:'normal',messages:[{role:'system',content:'非哈罗系统信息111\n'+memory+'\n其他扩展222'},
        ...copy.map((m,i)=>({role:m.is_user?'user':'assistant',content:m.mes,__taFloor:i}))]};
}
const send = payload => handlers.get('ready')(payload);
const req = await request();
await send({...req,type:'quiet',messages:structuredClone(req.messages)});
await send({...req,dryRun:true,messages:structuredClone(req.messages)});
await send({...req, messages:[{role:'system', content:'[TRANS-AM BIG SUMMARY REQUEST]'},...structuredClone(req.messages)]});
assert.equal(latest().deliveryStatus,'selected');
await send(req);
assert.equal(latest().deliveryStatus,'sent');
assert.equal(latest().items[0].effectiveText,text);
assert.equal(latest().items[0].status,'referenced');
assert.ok(latest().promptPreview.includes(text));
assert.ok(latest().finalMemory.includes('见第1楼正文') && !latest().finalMemory.includes(text));
assert.ok(req.messages.some(m=>m.content.includes(latest().finalMemory)));
assert.doesNotMatch(JSON.stringify(latest()),/非哈罗系统信息111|其他扩展222/);
assert.ok(latest().queryText.endsWith('【查询结尾】'));
assert.equal(actions.getMatrixLogState().byNpc.get(a).get('vial').status,'referenced');
handlers.get('stop')();
assert.equal(latest().deliveryStatus,'failed');
assert.equal(latest().finalMemory,'');
const stoppedStats=latest().stats;
assert.equal(stoppedStats.source,'host');
assert.match(stoppedStats.diagnostics,/校验后等待/);
assert.doesNotMatch(stoppedStats.diagnostics,/青瓷|陆离|查询结尾/);
const reloadedStop=logs.createMemoryLogStore({storage:persistent}).getLogs('trace');
assert.equal(logs.filterLogEntries(reloadedStop,{query:'酒馆停止事件'}).length,1);
assert.deepEqual(reloadedStop[0].stats,stoppedStats);
assert.equal(actions.getMatrixLogState().byNpc.get(a).get('vial').lastUsedFloor,null);
await send(req);
assert.equal(latest().deliveryStatus,'failed','late callbacks must not reopen a cancelled run');
assert.deepEqual(latest().stats,stoppedStats);
const duplicate=await request();
duplicate.messages.unshift({...duplicate.messages[0]});
await send(duplicate);
assert.equal(latest().deliveryStatus,'unverified');
assert.equal(latest().finalMemory,'');
const old=await request();
cfg.activeSpeaker=b;
await send(old);
assert.equal(old.messages.length,0);
assert.equal(latest().deliveryStatus,'failed');
assert.equal(latest().stats.source,'haro');
assert.match(latest().stats.reason,/发言角色已改变/);
cfg.activeSpeaker=a;
await send(await request());
const response='正文开头'+'示'.repeat(3200)+'中段验证点'+'例'.repeat(5000)+'回复结束。';
ctx.chat.push(assistant('<ta_zh>'+response+'</ta_zh><ta_record>不可写入正文333</ta_record>'));
await handlers.get('receive')(3);
const writing=latest();
assert.ok(writing.replyFull.includes('中段验证点') && writing.replyExcerpt.includes('中段省略'));
assert.doesNotMatch(writing.replyFull,/不可写入正文333/);
assert.equal(actions.getMatrixLogState().id,writing.id);
assert.equal(actions.resolveLogMatrixCell(writing.id,a,'vial').factId,'vial');
assert.equal(actions.resolveLogMatrixCell(writing.id,b,'vial'),null);
ctx.chat[3].swipe_id=1;
assert.equal(actions.getMatrixLogState(),null,'cannot link a different reply with identical text');
assert.equal(actions.resolveLogMatrixCell(writing.id,a,'vial'),null);
ctx.chat[3].swipe_id=0;
ctx.chat[0].mes='改写开场。';
assert.equal(actions.getMatrixLogState(),null);
ctx.chat[0].mes='开始。';
assert.equal(actions.getMatrixLogState().id,writing.id);
const reloaded = logs.createMemoryLogStore({storage:persistent});
assert.equal(reloaded.getEntry(ctx.chatId,writing.id).replyFull,writing.replyFull);
assert.equal(reloaded.getMatrixLogState(ctx.chatId,ctx.chat,stamp,g).id,writing.id);

assert.equal(actions.getMatrixLogState(2),null,'prior floor must not expose later requests');
assert.equal(actions.getMatrixLogState(3).id,writing.id);
const longFacts=Array.from({length:8}, (_,i)=>({
    id:'line'+i, content:'沈星查验蓝色信封第'+i+'封。'+'墨'.repeat(340)+'【本条结尾'+i+'】'
}));
await g.ingestEvent({event:{id:'letters',messageId:3,participants:[a]},
    facts:longFacts,epistemicGrants:longFacts.map(f=>({npcId:a,factId:f.id,sourceType:'ACTOR'}))});
ctx.chat.push(player('蓝色信封在哪？'));
const copy=ctx.chat.map(m=>({...m}));
await env.epistemicGraphInterceptor(copy,8192,()=>{},'normal');
const budget=prompts.get('epistemic_graph_rag');
const mixed={type:'normal',messages:[
    {role:'system',content:[{type:'text',text:'私有头部'+budget.slice(0,100)},
        {type:'text',text:budget.slice(100)+'私有尾部'}]},
    ...copy.map((m,i)=>({role:m.is_user?'user':'assistant',__taFloor:i,content:m.mes}))
]};
await send(mixed);
const actual=latest();
assert.ok(actual.promptPreview.length>2400);
assert.equal(actual.promptPreview,budget);
assert.equal(actual.finalMemory,budget);
assert.doesNotMatch(actual.finalMemory,/私有头部|私有尾部/);
assert.ok(actual.items.some(item=>item.status==='budget'));
for (const f of longFacts) {
    const item=actual.items.find(candidate=>candidate.factId===f.id);
    if (!item) continue;
    assert.equal(item.effectiveText,f.content);
    assert.equal(item.status,budget.includes(f.content)?'sent':'budget');
}
assert.equal(actions.getMatrixLogState(3).id,writing.id);
const first=actions.getMatrixLogState().byNpc.get(a).get('vial');
if (first?.status==='not_recalled') assert.equal(first.lastUsedFloor,3);

// Long logs preserve complete text across reload; per-role variants and past
// states must not be combined just because a short id or fact id is shared.
const backing = storage(900000);
const store = logs.createMemoryLogStore({storage:backing});
const content='青瓷瓶'+'蓝'.repeat(800)+'单条末尾验证';
const prompt='哈罗预算段落'+'证'.repeat(2950)+'预算末尾验证';
const final='哈罗最终段落'+'证'.repeat(2550)+'最终末尾验证';
const item={factId:'vial',shortId:'f1',messageId:1,effectiveText:content,npcId:a,sharedNpcs:[a,b],emitted:true};
const entry=store.appendRecall('long',{
    ...store.captureBranch(ctx.chat,4,stamp),floor:4,sceneNpcs:[a,b,c],isSceneMode:true,
    queryText:'风'.repeat(1400)+'查询末尾验证',promptPreview:prompt,promptChars:prompt.length,
    items:[item,{...item,npcId:c,sharedNpcs:[],effectiveText:'只知道有个瓶子',emitted:false},
        ...Array.from({length:30},(_,i)=>({...item,factId:'extra'+i,shortId:'f'+(i+2),emitted:false}))],
    historicalItems:[{...item,factId:'old',shortId:'f50',sharedNpcs:[],emitted:false}]
});
store.recordOutgoing('long',entry.id,{verified:true,ownMemory:final});
const load=logs.createMemoryLogStore({storage:backing});
const full=load.getEntry('long',entry.id);
assert.equal(full.items.length,32);
assert.equal(full.items[0].effectiveText,content);
assert.equal(full.promptPreview,prompt);
assert.equal(full.finalMemory,final);
assert.ok(full.queryText.endsWith('查询末尾验证'));
assert.doesNotMatch(buildRecallJudgePrompt(full),/预算末尾验证|单条末尾验证|最终末尾验证|查询末尾验证/);
const matrix=load.getMatrixLogState('long',ctx.chat,stamp);
assert.equal(matrix.byNpc.get(a).get('vial').status,'sent');
assert.equal(matrix.byNpc.get(b).get('vial').status,'sent');
assert.equal(matrix.byNpc.get(c).get('vial').status,'budget');
assert.equal(matrix.byNpc.get(a).get('old').status,'budget');
assert.equal(matrix.byNpc.get(b).has('old'),false);
store.appendRecall('long',{triggerType:'preview',floor:4,speaker:c});
assert.equal(store.getMatrixLogState('long',ctx.chat,stamp).id,entry.id);
assert.equal(store.getMatrixLogState('other',ctx.chat,stamp),null);
const tiny=storage(9000);
const limited=logs.createMemoryLogStore({storage:tiny});
const saved=limited.appendRecall('quota',{...store.captureBranch(ctx.chat,4,stamp), floor:4,
    items:[item],promptPreview:prompt.repeat(15)});
assert.equal(limited.hasVolatileLogs('quota'),true);
assert.equal(limited.getEntry('quota',saved.id).promptPreview,prompt.repeat(15));
const restored=logs.createMemoryLogStore({storage:tiny});
assert.equal(restored.getEntry('quota',saved.id).traceReduced,true);
assert.equal(restored.getMatrixLogState('quota',ctx.chat,stamp),null);
console.log('[PASS] budget vs final memory, references, actor isolation, stopped runs, quotas, reloads and swipe identity');
