import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../floor_source.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
const name='沈星',player=()=>({name:'林舟',mes:'你拿到了什么？',is_user:true,swipe_id:0,extra:{}});
const items=['信封','木盒','船票'];
function row(swipe_id){
    const content=name+'在码头接过了'+items[swipe_id]+'。';
    const delta={present:[name],userPresent:[name],facts:[{id:'present',content,quote:content,entities:[name]}],
        grants:[{npcId:name,factId:'present',sourceType:'ACTOR',quote:content}]};
    return {name,swipe_id,extra:{},is_user:false,mes:'<ta_zh>'+content+'</ta_zh><ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>'};
}
async function host(){
    const chat=[player()];
    const {ctx,idxSandbox:e,graph,handlers}=await bootHarness({chat,withBridge:false});
    Object.assign(ctx,{name1:'林舟',async saveChat(){},async saveMetadata(){}});
    Object.assign(e,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},generateSummary:assert.fail});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',autoHideCoveredFloors:false,autoSeedProfileFromLore:false,
        realtimeBuildMode:'inline',autoJudgeRecall:false});
    function send(which,action='message_swiped'){
        chat[1]=row(which);
        return handlers.get(action)(1);
    }
    function check(index){
        const facts=[...graph.facts.values()];
        assert.equal(facts.length,1);
        assert.equal(facts[0].content,name+'在码头接过了'+items[index]+'。');
        assert.ok(graph.knowledgeEdges.get(name).has(facts[0].id));
        const event=graph.events.get(facts[0].eventId);
        assert.equal(event.swipe,index);
        assert.equal(event.floorStamp,floorStamp(chat[1]));
    }
    await send(0,'message_received');
    check(0);
    return {ctx,graph,handlers,chat,e,send,check};
}

test('快速连续换页只归档真正离开的候选，切回原分支不丢手改',async()=>{
    const {e,ctx,graph,send,check}=await host();
    const id=[...graph.facts.keys()][0];
    graph.facts.get(id).isCore=true;
    const stop=Promise.withResolvers();
    const held=e.enqueueGraphWrite(ctx.chatId,()=>stop.promise);
    const b=send(1), c=send(2);
    stop.resolve();
    await Promise.all([held,b,c]);
    check(2);
    assert.ok(graph.swipeBranches.get(1).has('0'));
    assert.ok(!graph.swipeBranches.get(1).has('1'));
    await send(0);
    check(0);
    assert.ok(graph.facts.get(id).isCore);
});
test('先编辑再换页，擦除中间候选，删楼和重复通知只执行一次',async()=>{
    const {e,ctx,graph,send,chat,handlers,check}=await host();
    const hold=Promise.withResolvers();
    const blocked=e.enqueueGraphWrite(ctx.chatId,()=>hold.promise);
    chat[1]={...row(1),swipe_id:0};
    const edit=handlers.get('message_edited')(1);
    const swap=send(2);
    hold.resolve();
    await Promise.all([blocked,edit,swap]);
    check(2);
    chat.pop();
    await Promise.all([handlers.get('message_deleted')(1),handlers.get('message_deleted')(1)]);
    assert.equal(graph.facts.size,0);
    assert.equal(graph.events.size,0);
    assert.equal(graph.swipeBranches.size,0);
    assert.ok(!graph.coveredFloors.has(1));
});
test('重生成只触发收楼也会撤销旧分支，重复收楼不追加事实',async()=>{
    const {handlers,chat,check,graph}=await host();
    chat[1]={...row(1),swipe_id:0};
    for(let i=0;i<2;i++)await handlers.get('message_received')(1);
    assert.equal(graph.facts.size,1);
    assert.match([...graph.facts.values()][0].content,/木盒/);
    await handlers.get('message_swiped')(1);
    chat[1]=row(0);
    await handlers.get('message_edited')(1);
    check(0);
});
test('同文不同候选离线换页失效旧来源，旧版无候选号的回执按指纹读取',async()=>{
    for (const legacy of [false,true]){
        const old=JSON.parse(readFileSync(new URL('./fixtures/backfill-240.json',import.meta.url)));
        // Use a non-opening row so browsing an unused greeting cannot trigger any work.
        const {graph,e,ctx}=await host();
        const save=old.save;
        const event=save.events[0][1];
        const fact=save.facts[0][1];
        event.messageId=1;
        event.backfill.refs[0][0]=1;
        fact.messageId=1;
        if(legacy)delete event.backfill.swipe;
        ctx.chat[1]={...old.chat[0],swipe_id:1};
        save.coveredFloors=[[1,floorStamp(ctx.chat[1])]];
        graph.deserialize(save);
        const data={...save,_floorStamps:ctx.chat.map(floorStamp)};
        await e.reconcileStoredTurns(ctx,data);
        assert.equal(Boolean(graph.events.get(event.id)?.backfill.sourceDeleted),!legacy);
        assert.equal(graph.coveredFloors.has(1),legacy);
    }
});
