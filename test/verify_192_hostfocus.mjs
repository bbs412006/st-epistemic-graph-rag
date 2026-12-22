import assert from 'node:assert/strict';
import test from 'node:test';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp } from '../backfill.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { createMemoryLogStore } from '../memory_logs.js';

const a = '沈星', b = '陆离';
const clue = '窗棂下有一串靴印。', oath = '交还青铜钥匙。', task = '带路人去西市。', shared = '替掌柜修缮茶亭。';
const actor = mes => ({is_user:false, name:a, mes, swipe_id:0});
const player = mes => ({is_user:true, name:'林舟', mes, swipe_id:0});
const query = '沈星和陆离，你们看见钥匙和靴印了吗？';

async function prepare({scene=false, linked=true, auto=true, withClue=true, withShared=false, withBasis=false, recent=false}={}) {
    const chat=[actor('铜锁已开。'), actor([clue,withBasis?oath:'','柜台上摆着两只空茶盏。'].join('')), actor('两人站在柜前。'),player(query)];
    const h=await bootHarness({chat, withBridge:linked});
    const {graph,idxSandbox:env,handlers,ctx,taBridgeObj,wandActions:actions}=h;
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    graph.bindPersona(ctx);
    Object.assign(env.getSettings(),{
        autoSeedProfileFromLore:false, summaryApi:{mode:'tavern'}, realtimeBuildMode:'inline', autoCommitments:auto,
        speakerMode:scene?'scene':'manual', activeSpeaker:a, maxPromptChars:3200
    });
    if (taBridgeObj) {
        taBridgeObj.presetVersion='1.5.0.9';
        taBridgeObj.modules.haroFollowups=true;
        if (recent) {
            taBridgeObj.capabilities={floorAnnotation:true};
            env.document[Symbol.for('transam.history.window')]={recentWindowStart:()=>0};
        }
    }
    const prompts=new Map();
    env.setExtensionPrompt=(tag,body)=>prompts.set(tag,body);
    const facts=[{id:'ordinary',content:'柜台上摆着两只空茶盏。'}];
    if (withClue) facts.push({id:'clue',content:clue,isSecret:true,entities:['靴印'],narrative:{key:'作者线索名',status:'open',importance:3}});
    if (withBasis) facts.push({id:'basis',content:oath,isSecret:true});
    assert.deepEqual(await graph.ingestEvent({
        event:{id:'inn',messageId:1,participants:[a,b,'林舟'],floorStamp:floorStamp(chat[1])},
        facts,
        epistemicGrants:facts.flatMap(({id})=>(id==='ordinary'?[a,b,'林舟']:[a]).map(npcId=>({npcId,factId:id,sourceType:'WITNESS'})))
    },{skipEmbedding:true}),[]);
    const add=(id,content,knowers,factId)=>assert.ok(graph.addCommitment({id,content,knowers,factId,triggerItems:['钥匙'],createdAtMsg:1}));
    add('key',oath,[a],withBasis?'basis':null);
    add('west',task,[b]);
    if (withShared) add('roof',shared,[a,b]);
    const rows=structuredClone(chat);
    await env.epistemicGraphInterceptor(rows,8192,assert.fail,'normal');
    const selected=prompts.get('epistemic_graph_rag');
    const messages=[{role:'system',content:selected},
        ...rows.map((r,i)=>({role:r.is_user?'user':'assistant',content:r.mes,__taFloor:i}))];
    const send=(data={})=>handlers.get('chat_completion_settings_ready')({type:'normal',messages,...data});
    const log=()=>actions.getLogs().entries.find(e=>e.kind==='recall');
    const count=(id,npc=a)=>actions.inspectNpc(npc).items.find(f=>f.factId===id)?.recallCount;
    const receive=async()=>{
        chat.push(actor('沈星喝了一口茶。'));
        await handlers.get('message_received')(chat.length-1);
    };
    return {...h,messages,selected,send,log,count,receive};
}

const focused = rows => rows.filter(row => row.role==='system' && row.content.startsWith('【本轮约定与伏笔】'));
const copies = (source, excerpt) => source.split(excerpt).length - 1;

function verifyFocus(h) {
    const {messages,log}=h;
    const blocks=focused(messages);
    assert.equal(blocks.length,1);
    const index=messages.findIndex(row=>row.role==='user' && row.__taFloor===3);
    assert.equal(messages[index].content,query);
    assert.equal(messages[index-1],blocks[0]);
    const main=messages.find(row=>row.role==='system' && row.content.includes('[HARO CHARACTER KNOWLEDGE]'));
    const focus=blocks[0].content;
    assert.match(main.content,/空茶盏/);
    assert.doesNotMatch(main.content,/线索待查|待兑现约定/);
    assert.doesNotMatch(focus,/作者线索名|空茶盏|ACTIVE PENDING LEDGER|ta_resolve/);
    const receipt=log();
    assert.equal(receipt.deliveryStatus,'sent');
    assert.ok(receipt.finalMemory.includes(focus));
    assert.ok(receipt.finalMemory.includes(main.content));
    return focus;
}

test('单人重点紧邻真实输入，同文事实与约定只发一遍，出站日志和冷却仍对应本轮',async()=>{
    const h=await prepare({withBasis:true});
    assert.equal(copies(h.selected,oath),2,'覆盖同一事实已同时进入记忆与提醒的情形');
    const tail={role:'user',content:'<ta_rule_epistemic_gate>保留</ta_rule_epistemic_gate>'};
    h.messages.push(tail);
    await h.send();
    const focus=verifyFocus(h);
    assert.equal(h.messages.at(-1),tail);
    assert.match(focus,/线索待查/);
    assert.match(focus,/id=key\b/);
    assert.doesNotMatch(focus,/带路人|陆离/);
    for (const line of [clue,oath]) {
        assert.ok(focus.includes(line));
        assert.equal(copies(h.log().finalMemory,line),1);
    }
    assert.equal(h.count('clue'),0);
    assert.equal(h.graph.commitments.get('key').reminders.length,0);
    await h.receive();
    await h.handlers.get('generation_ended')();
    await h.handlers.get('message_received')(4);
    assert.equal(h.count('clue'),1);
    assert.equal(h.count('basis'),1);
    assert.deepEqual(h.graph.commitments.get('key').reminders.map(r=>r.npcId),[a]);
    assert.equal(h.graph.commitments.get('west').reminders.length,0);
});

test('群像重点保留私人范围，共同的约定只发一次，分别给知情者记录提醒',async()=>{
    const h=await prepare({scene:true,withShared:true});
    await h.send();
    const focus=verifyFocus(h);
    const sections=Array.from(focus.matchAll(/<private_memory of="([^"]+)">([\s\S]*?)<\/private_memory>/g));
    for (const [text,people] of [[clue,[a]],[oath,[a]],[task,[b]],[shared,[a,b]]]) {
        assert.equal(copies(h.log().finalMemory,text),1,text);
        const owner=sections.find(([, ,body])=>body.includes(text))?.[1];
        assert.deepEqual(owner?.split('、').sort(),[...people].sort(),text);
    }
    await h.receive();
    assert.deepEqual(h.graph.commitments.get('roof').reminders.map(r=>r.npcId).sort(),[a,b].sort());
    assert.deepEqual(h.graph.commitments.get('west').reminders.map(r=>r.npcId),[b]);
    assert.equal(h.count('clue'),1);
    assert.equal(h.count('clue',b),undefined);
});

test('旧预设已注入清单时保留归档事件，并在原提醒位置只保留哈啰本轮重点',async()=>{
    const h=await prepare();
    h.taBridgeObj.modules.haroFollowups=false;
    h.taBridgeObj.modules.pendingLedger=true;
    const archive='[TRANS-AM CHAT EVENT ARCHIVE]\n';
    h.messages.splice(-1,0,
        {role:'system',content:archive+'AUTHORITATIVE HISTORICAL CONTINUITY\n旧桥已经修好。\n\n【当前未决定事项】\n- 旧清单'},
        {role:'system',content:archive+'[ACTIVE PENDING LEDGER — READ-ONLY BOOKKEEPING]\n- 旧清单\n<ta_resolve>'});
    const data={type:'normal',messages:h.messages};
    await h.handlers.get('chat_completion_settings_ready')(data);
    const text=JSON.stringify(data.messages);
    assert.match(text,/旧桥已经修好/);
    assert.doesNotMatch(text,/旧清单|ACTIVE PENDING LEDGER|ta_resolve/);
    assert.ok(verifyFocus({...h,messages:data.messages}).includes(oath));
});

test('RUBY 协同和近期正文去重后，重点仍紧靠真实玩家，保留楼层引用与私密边界',async()=>{
    const h=await prepare({recent:true});
    h.idxSandbox.analysisSnapshot=analysisSnapshot;
    const bridge=h.idxSandbox.window.__haroMemory__;
    h.messages.unshift({role:'system',content:'<ta_rule_haro_memory>协议</ta_rule_haro_memory>'});
    const data={type:'normal',messages:h.messages};
    let trace;
    const item={key:'character',value:'两人可以看看茶盏。',confidence:.9,evidence:['E1'],sources:['#2 柜台上摆着两只空茶盏。']};
    assert.ok(bridge.stageWriting(data,{
        chatId:h.ctx.chatId, report:result=>{trace=result;},
        resolve:()=>({budget:800,pace:'medium',items:[item]})
    }));
    await h.handlers.get('chat_completion_settings_ready')(data);
    const rows=data.messages;
    assert.equal(trace.references,1);
    assert.ok(trace.text.includes(item.value));
    assert.doesNotMatch(JSON.stringify(trace),/交还青铜钥匙|靴印|西市/);
    assert.equal(rows.at(-1).content,query);
    assert.equal(rows.at(-2),focused(rows)[0]);
    assert.ok(rows.at(-2).content.includes(oath) && rows.at(-2).content.includes(clue));
    assert.equal(rows.at(-3).content,trace.text);
    assert.equal(rows.at(-4).content,trace.rule);
    assert.match(h.log().finalMemory,/见第1楼正文/);
    assert.doesNotMatch(h.log().finalMemory,/空茶盏|TA_RUBY_WRITING/);
    assert.equal(h.log().items.find(f=>f.factId==='ordinary').status,'referenced');
    await h.handlers.get('chat_completion_settings_ready')(data);
    assert.equal(h.log().items.find(f=>f.factId==='ordinary').status,'referenced');
    assert.equal(focused(data.messages).length,1);
});

test('重复核验同一出站请求时，只有提醒区和记忆均完整才保留计次和冷却',async()=>{
    for (const remove of ['', 'focus', 'memory']) {
        const h=await prepare();
        await h.send();
        verifyFocus(h);
        if (remove==='focus') h.messages.splice(h.messages.indexOf(focused(h.messages)[0]),1);
        if (remove==='memory') h.messages.shift();
        await h.send();
        assert.equal(focused(h.messages).length,remove==='focus'?0:1);
        assert.equal(h.log().deliveryStatus,remove?'unverified':'sent');
        if (remove) assert.equal(h.log().finalMemory,'');
        await h.receive();
        assert.equal(h.count('clue'),remove?0:1);
        assert.equal(h.graph.commitments.get('key').reminders.length,remove?0:1);
    }
});

test('另一次请求和已收正文后的迟到核验不能改写已送达的记录',()=>{
    const store=createMemoryLogStore({storage:null});
    const chat=[player(query)], cid='focus';
    const {id}=store.appendRecall(cid,{...store.captureBranch(chat,1,floorStamp),floor:1,speaker:a,items:[]});
    store.recordOutgoing(cid,id,{verified:true,ownMemory:clue});
    store.recordOutgoing(cid,id,{verified:false});
    assert.equal(store.getLogs(cid)[0].finalMemory,clue);
    chat.push(actor('沈星喝了一口茶。'));
    assert.ok(store.attachReply(cid,id,chat[1].mes,{chat,floor:1,stamp:floorStamp}).replyStamp);
    store.recordOutgoing(cid,id,{verified:false,recheck:true});
    assert.equal(store.getLogs(cid)[0].finalMemory,clue);
});

test('停用自动跟进约定仍可展示本人已知的未解伏笔，无可用项时不发空块',async()=>{
    const h=await prepare({auto:false});
    await h.send();
    const focus=verifyFocus(h);
    assert.ok(focus.includes(clue));
    assert.doesNotMatch(h.log().finalMemory,/待兑现约定|交还青铜钥匙|带路人/);
    await h.receive();
    assert.equal(h.graph.commitments.get('key').reminders.length,0);
    const empty=await prepare({auto:false,withClue:false});
    await empty.send();
    assert.equal(focused(empty.messages).length,0);
    assert.equal(empty.log().finalMemory,empty.selected);
});

test('无三红桥接时保持原位，静默、预演和归档请求不单独发送提醒',async()=>{
    const solo=await prepare({linked:false});
    await solo.send();
    assert.equal(focused(solo.messages).length,0);
    assert.ok(solo.log().finalMemory.includes(oath));
    assert.equal(solo.log().finalMemory,solo.selected);
    const h=await prepare();
    for(const override of [{type:'quiet'},{dryRun:true},{summary:true}]) {
        const messages=structuredClone(h.messages);
        if(override.summary) messages.unshift({role:'system',content:'[TRANS-AM BIG SUMMARY REQUEST]\n归档事件'});
        await h.send({...override,messages});
        assert.equal(focused(messages).length,0);
        assert.equal(h.log().deliveryStatus,'selected');
    }
    await h.send();
    verifyFocus(h);
    h.handlers.get('generation_stopped')();
    assert.equal(h.log().deliveryStatus,'failed');
    assert.equal(h.count('clue'),0);
    assert.equal(h.graph.commitments.get('key').reminders.length,0);
});

test('系统记忆被重复拼接或宿主移除时，不能重新注入或误算已送达',async()=>{
    for (const duplicate of [true,false]) {
        const h=await prepare();
        if(duplicate) h.messages.unshift({...h.messages[0]});
        else h.messages[0].content='外部提示';
        await h.send();
        assert.equal(focused(h.messages).length,0);
        assert.equal(h.log().deliveryStatus,'unverified');
        await h.receive();
        assert.equal(h.count('clue'),0);
        assert.equal(h.graph.commitments.get('key').reminders.length,0);
    }
});
