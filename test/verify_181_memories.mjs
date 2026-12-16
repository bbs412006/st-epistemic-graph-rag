import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../backfill.js';
import {BACKEND_BACKUP_KEY} from '../backend_sync.js';

const npc = '沈星', other = '陆离', key = 'st-epistemic-graph-rag';
const player = mes=>({name:'林舟',mes,is_user:true});
const assistant = (mes,swipe_id=0)=>({name:npc,mes,is_user:false,swipe_id});
const story = '沈星把旧船票藏进了雾港航志。';
async function start() {
    const h=await bootHarness({chat:[player('我来了。'),assistant(story),player('旧船票呢？')]});
    const {ctx,graph:g,idxSandbox:env,handlers,wandActions:actions}=h;
    ctx.saveMetadata=async()=>{};
    Object.assign(env.extension_settings[key],{autoSeedProfileFromLore:false,realtimeBuildMode:'inline',summaryApi:{mode:'tavern'}});
    const prompts=new Map();
    env.setExtensionPrompt=(k,v)=>prompts.set(k,v);
    await g.ingestEvent({event:{id:'dock',messageId:1,participants:[npc,other],floorStamp:floorStamp(ctx.chat[1])},
        facts:[{id:'ticket',content:story}],epistemicGrants:[npc,other].map(npcId=>({npcId,sourceType:'WITNESS',factId:'ticket'}))});
    const prepare=async(type='normal',verified=true)=>{
        const rows=structuredClone(ctx.chat);
        await env.epistemicGraphInterceptor(rows,8192,()=>{},type);
        const memory=prompts.get('epistemic_graph_rag');
        assert.match(memory,/旧船票/);
        const messages=[{role:'system',content:verified?memory:'另一个扩展'},...rows.map((m,i)=>({
            role:m.is_user?'user':'assistant',content:m.mes,__taFloor:i
        }))];
        await handlers.get('chat_completion_settings_ready')({type,messages});
        return actions.getLogs().entries.find(e=>e.kind==='recall');
    };
    const count=(id=npc)=>actions.inspectNpc(id).items.find(f=>f.factId==='ticket')?.recallCount;
    return {...h,g,env,actions,count,prepare};
}
test('进入正式请求且拿到回复才累计，主从角色分开，重复通知不叠加，清日志和重启不清次数',async()=>{
    const {ctx,g,handlers,actions,count,prepare}=await start();
    assert.equal(count(),0);
    await actions.runRecallPlayground({queryText:'旧船票',speaker:npc});
    assert.equal(count(),0);
    await prepare();
    handlers.get('generation_stopped')();
    assert.equal(count(),0);
    assert.equal((await prepare()).deliveryStatus,'sent');
    assert.equal(count(),0);
    ctx.chat.push(assistant('他沉默了一阵。'));
    await handlers.get('message_received')(3);
    await handlers.get('generation_ended')();
    await handlers.get('message_received')(3);
    assert.equal(count(),1);
    assert.equal(count(other),0);
    assert.equal(g.recallLog.size,0,'没有提及也能累计，不应加强记忆权重');
    actions.clearLogs();
    assert.equal(count(),1);
    assert.ok(ctx.chatMetadata[BACKEND_BACKUP_KEY]);
    await handlers.get('chat_changed')();
    assert.equal(count(),1);
    ctx.chat.push(player('下雨了吗？'));
    await prepare('normal',false);
    ctx.chat.push(assistant('看不清。'));
    await handlers.get('message_received')(5);
    assert.equal(count(),1);
});

test('宿主只发生成结束也能统计，续写逐次累计，重生成覆盖旧回复',async()=>{
    const {ctx,handlers,count,prepare}=await start();
    await prepare();
    ctx.chat.push(assistant('她点了点头。'));
    await handlers.get('generation_ended')();
    await handlers.get('generation_ended')();
    assert.equal(count(),1);
    await handlers.get('message_received')(3);
    assert.equal(count(),1);
    await prepare('continue');
    ctx.chat[3].mes += '接着又摇了摇头。';
    await handlers.get('message_received')(3);
    assert.equal(count(),2);
    await prepare('regenerate');
    ctx.chat[3]=assistant('她摇了摇头。');
    await handlers.get('message_received')(3);
    assert.equal(count(),1);
    ctx.chat[3].mes='手动替换了这一楼。';
    await handlers.get('message_edited')(3);
    assert.equal(count(),0);
});

test('只有回答、没有新增事实的候选能按原文切走和恢复，删楼回退计数',async()=>{
    const {ctx,handlers,count,prepare}=await start();
    await prepare();
    const reply=assistant('她点了点头。');
    ctx.chat.push(reply);
    await handlers.get('message_received')(3);
    assert.equal(count(),1);
    ctx.chat[3]=assistant('她摇头。',1);
    await handlers.get('message_swiped')(3);
    assert.equal(count(),0);
    ctx.chat[3]=reply;
    await handlers.get('message_swiped')(3);
    assert.equal(count(),1);
    ctx.chat.pop();
    await handlers.get('message_deleted')(3);
    assert.equal(count(),0);
});

for (const signal of ['message_received','generation_ended']) {
test(`生成候选时只有 ${signal}，切回上一候选仍能恢复召回次数`,async()=>{
    const {ctx,handlers,count,prepare}=await start();
    await prepare();
    const previous=assistant('她点头。');
    ctx.chat.push(previous);
    await handlers.get(signal)(3);
    assert.equal(count(),1);
    await prepare('swipe',false);
    ctx.chat[3]=assistant('她没有回答。',1);
    await handlers.get(signal)(3);
    assert.equal(count(),0);
    ctx.chat[3]=previous;
    await handlers.get('message_swiped')(3);
    assert.equal(count(),1);
});
}

test('旧图谱只回补仍有凭据的活跃分支，升级后清空统计不会从旧日志重算',async()=>{
    const {ctx,handlers,g,env,count,prepare}=await start();
    await prepare();
    ctx.chat.push(assistant('他笑了笑。'));
    await handlers.get('message_received')(3);
    const old=g.serialize();
    delete old.verifiedRecalls;
    env.GraphStorage.prototype.loadGraph=async()=>old;
    ctx.chatMetadata={};
    await handlers.get('chat_changed')();
    assert.equal(count(),1);
    old.verifiedRecalls=[];
    ctx.chatMetadata={};
    await handlers.get('chat_changed')();
    assert.equal(count(),0);
});

test('在全部条目上排序再分页，同次新楼优先、同楼后事优先；记住偏好，筛选和跳转有效',async()=>{
    const {ctx,graph:g,idxSandbox:env,panel,uiSandbox:ui,wandActions:actions}=await bootHarness({
        chat:Array.from({length:40},(_,i)=>assistant('第'+i+'楼。'))
    });
    ctx.saveMetadata=async()=>{};
    for (let n=1;n<=30;n++) {
        const facts = [{id:'m'+n,content:'船票线索'+n,isSecret:n===1 || n===29}];
        if (n===5) facts.push({id:'m5b',content:'次要线索五'});
        await g.ingestEvent({event:{id:'e'+n,messageId:n,participants:[npc,other]},facts,
            epistemicGrants:facts.flatMap(f=>[npc,other].map(npcId=>({npcId,sourceType:'ACTOR',factId:f.id})))});
    }
    g.recordVerifiedRecalls([
        {id:'a',floor:31,holders:[[npc,['m2','m5','m5b','m1']],[other,['m14']]]},
        {id:'b',floor:33,holders:[[npc,['m1']]]}
    ]);
    const select=sel=>panel.querySelector(sel);
    const click=sel=>panel.dispatch('click',select(sel));
    const cards=()=>select('[data-wb="memoryList"]').querySelectorAll('[data-fact-card]');
    const ids=()=>cards().map(el=>el.dataset.factCard);
    const sort=async value=>{
        const menu=select('[data-wb="memorySort"]');
        menu.value=value;
        await panel.dispatch('change',menu);
    };
    await click('[data-tab="memories"]');
    await click('[data-action="selectNpc"][data-npc-id="沈星"]');
    assert.equal(select('[data-wb="memorySort"]').value,'frequent');
    assert.deepEqual(ids().slice(0,6),['m1','m5b','m5','m2','m30','m29']);
    assert.equal(cards()[0].dataset.memoryKind,'secret');
    assert.equal(cards()[1].dataset.memoryKind,'actor');
    assert.equal(cards().length,24);
    assert.deepEqual(cards().slice(0,5).map(el=>el.querySelector('.egm-recall-count').textContent),
        ['召回 2 次','召回 1 次','召回 1 次','召回 1 次','召回 0 次']);
    await click('[data-action="memoryPage"][data-step="1"]');
    await sort('rare');
    assert.equal(ids()[0],'m30');
    await click('[data-action="setFilter"][data-filter="secret"]');
    assert.deepEqual(ids(),['m29','m1']);
    await sort('oldest');
    assert.deepEqual(ids(),['m1','m29']);
    await click('[data-action="setFilter"][data-filter="all"]');
    assert.deepEqual(ids().slice(0,6),['m1','m2','m3','m4','m5','m5b']);
    await sort('newest');
    assert.equal(ids()[0],'m30');
    assert.equal(env.extension_settings[key].memorySort,'newest');
    await actions.saveConfig({memorySort:'invalid'});
    assert.equal(actions.getState().settings.memorySort,'newest');
    ui.openMemoryFact(npc,'m1');
    assert.ok(ids().includes('m1'));
    await click('[data-action="selectNpc"][data-npc-id="陆离"]');
    assert.equal(ids()[0],'m30');
    await sort('frequent');
    assert.equal(ids()[0],'m14');
});
