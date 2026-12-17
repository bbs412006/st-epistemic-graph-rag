import assert from 'node:assert/strict';
import test from 'node:test';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp, isTransAmAuxiliaryMessage } from '../backfill.js';

const npc = '沈星';
const clue = '沈星在北塔的窗棂下看到了一串七瓣靴印。';
const oath = '沈星答应在茶馆归还青铜钥匙。';
const row = (mes, is_user=false) => ({ name:is_user ? '林舟' : npc, is_user, mes, swipe_id:0 });

async function prepare({linked=true, sameText=false}={}) {
    const chat = [row('今天晴朗。'),row('我去北塔。',true),row(sameText ? oath : clue),row('那串七瓣靴印和青铜钥匙呢？',true)];
    const {ctx,idxSandbox:env,handlers,graph,wandActions:actions,taBridgeObj,uiSandbox} =
        await bootHarness({chat,withBridge:linked});
    uiSandbox.toggleMemoryCenter('overview');
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    Object.assign(env.getSettings(),{speakerMode:'manual',activeSpeaker:npc,autoSeedProfileFromLore:false,
        summaryApi:{mode:'tavern'},realtimeBuildMode:'inline',autoCommitments:true});
    if (linked) taBridgeObj.modules.haroFollowups=true;
    const fact = {id:'trace',content:chat[2].mes,entities:sameText ? ['青铜钥匙'] : ['七瓣靴印']};
    if (!sameText) fact.narrative={key:'影子',status:'open',importance:3};
    await graph.ingestEvent({
        event:{id:'tower',messageId:2,participants:[npc],floorStamp:floorStamp(chat[2])},
        facts:[fact],epistemicGrants:[{npcId:npc,factId:fact.id,sourceType:'WITNESS'}]
    },{skipEmbedding:true});
    graph.addCommitment({id:'key',content:oath,knowers:[npc],triggerItems:['青铜钥匙'],createdAtMsg:2,
        factId:sameText ? fact.id : null});
    let memory;
    env.setExtensionPrompt=(tag,text)=>{if (tag==='epistemic_graph_rag') memory=text;};
    const rows=structuredClone(chat);
    await env.epistemicGraphInterceptor(rows,8192,assert.fail,'normal');
    assert.ok(memory.includes(oath));
    const data={type:'normal',messages:[{role:'system',content:memory}, ...rows.map((r,i)=>({
        role:r.is_user?'user':'assistant',content:r.mes,__taFloor:i
    }))]};
    const send=(request=data)=>handlers.get('chat_completion_settings_ready')(request);
    const receipt=()=>actions.getLogs().entries.find(e=>e.kind==='recall');
    const feedback=()=>[
        actions.inspectNpc(npc).items.find(f=>f.factId==='trace').recallCount,
        graph.commitments.get('key').reminders.length,
        graph.recallLog.size
    ];
    const receive=async (prose='他喝了一口茶。')=>{
        assert.deepEqual(feedback(),[0,0,0]);
        chat.push(row(prose));
        await handlers.get('message_received')(4);
        const first=feedback();
        await handlers.get('generation_ended')();
        await handlers.get('message_received')(4);
        assert.deepEqual(feedback(),first);
        return first;
    };
    return {ctx,chat,data,send,receipt,receive};
}

for (const stage of ['dry','no-hook','changed-earlier','clipped-quoted']) {
    test('没有完整且匹配当前分支的送达凭据时，不计次、冷却或强化提及 '+stage,async()=>{
        const {chat,data,send,receive}=await prepare();
        if (stage==='dry') data.dryRun=true;
        if (stage==='clipped-quoted') data.messages.shift();
        if (stage!=='no-hook') await send();
        if (stage==='changed-earlier') chat[1].mes='更早的剧情被改写了。';
        assert.deepEqual(await receive(clue),[0,0,0]);
    });
}

for (const linked of [true,false]) {
    test('只按最后一次设置核验，移除整段记忆会取消计次和冷却 '+(linked?'联动副本':'独立同一数组'),async()=>{
        const {data,send,receipt,receive}=await prepare({linked});
        await send();
        assert.equal(receipt().deliveryStatus,'sent');
        const changed=linked?structuredClone(data):data;
        const at=linked?changed.messages.findIndex(m=>m.content.startsWith('【本轮约定与伏笔】')):0;
        assert.ok(at>=0);
        changed.messages.splice(at,1);
        await send(changed);
        assert.equal(receipt().deliveryStatus,'unverified');
        assert.equal(receipt().finalMemory,'');
        assert.deepEqual(await receive(),[0,0,0]);
    });
}

test('同一请求整个消息数组被替换后，不能沿用之前的计次或冷却',async()=>{
    const {data,send,receipt,receive}=await prepare();
    await send();
    assert.equal(receipt().deliveryStatus,'sent');
    data.messages=[{role:'user',content:'替换后的请求'}];
    await send();
    assert.equal(receipt().deliveryStatus,'unverified');
    assert.deepEqual(await receive(),[0,0,0]);
});

test('撤下又恢复的重点按最终文本计次，克隆和无关请求不破坏本轮核验',async()=>{
    const {data,send,receipt,receive}=await prepare();
    await send();
    const original=receipt().finalMemory;
    const at=data.messages.findIndex(m=>m.content.startsWith('【本轮约定与伏笔】'));
    assert.ok(at>=0);
    const [block]=data.messages.splice(at,1);
    await send(data);
    assert.equal(receipt().deliveryStatus,'unverified');
    data.messages.splice(at,0,block);
    await send(structuredClone(data));
    await send({type:'normal',messages:[{role:'user',content:'无关工具指令'}]});
    await send({type:'normal',messages:[{role:'system',content:'[TRANS-AM BIG SUMMARY REQUEST]\n归档。'},data.messages.at(-1)]});
    assert.equal(receipt().finalMemory,original);
    assert.deepEqual(await receive(clue),[1,1,1]);
});

test('同文约定改成近期正文引用时保留该提醒和事实的凭据，重复回调仍只算一次',async()=>{
    const {data,send,receipt,receive}=await prepare({sameText:true});
    await send();
    await send(structuredClone(data));
    const log=receipt();
    assert.match(log.finalMemory,/待兑现约定.*见第2楼正文/);
    assert.equal(log.items.find(e=>e.factId==='trace').status,'referenced');
    assert.deepEqual(await receive(),[1,1,0]);
});

test('首次请求等待归档读取时，迟到的回调不会覆盖最后一次核验',async()=>{
    const {ctx,data,send,receipt,receive}=await prepare();
    const gate=Promise.withResolvers();
    ctx.chatMetadata.ta_big_summary_v1={book:'旧档',ownerChatId:ctx.chatId};
    ctx.loadWorldInfo=()=>gate.promise;
    const first=structuredClone(data);
    first.messages.unshift({role:'system',content:'[TRANS-AM CHAT EVENT ARCHIVE]\n归档\n过去。'});
    const reading=send(first);
    data.messages.shift();
    await send();
    gate.resolve(null);
    await reading;
    assert.equal(receipt().deliveryStatus,'unverified');
    assert.deepEqual(await receive(),[0,0,0]);
});

test('只有系统独立首行标识和完整旧上下文可以声明内部任务',()=>{
    for (const marker of ['[TRANS-AM BIG SUMMARY REQUEST]','[TRANS-AM GRAPH RAG MEMORY REQUEST]','TA_BIG_SUMMARY_REQUEST']) {
        const valid={role:'system',content:'  '+marker+' \r\n任务'};
        assert.equal(isTransAmAuxiliaryMessage(valid),true);
        for (const role of ['user','assistant','tool']) assert.equal(isTransAmAuxiliaryMessage({...valid,role}),false);
        assert.equal(isTransAmAuxiliaryMessage({...valid,content:marker+' 是纸条上的字。'}),false);
        assert.equal(isTransAmAuxiliaryMessage({...valid,content:'这是引用。\n'+marker}),false);
        assert.equal(isTransAmAuxiliaryMessage({...valid,__taFloor:0}),false);
    }
    const parts=[{type:'text',text:'[TRANS-AM BIG '},{type:'text',text:'SUMMARY REQUEST]\n任务'}];
    assert.ok(isTransAmAuxiliaryMessage({role:'system',content:parts}));
    assert.ok(isTransAmAuxiliaryMessage({role:'system',content:'<ta_big_summary_context>归档</ta_big_summary_context>'}));
});
