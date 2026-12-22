import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { assessFloorsRealtimeCoverage, reviewTurn, floorStamp } from '../backfill.js';
import { completeEncounter } from '../story_roles.js';
import * as lore from '../lore_profile_sync.js';
import { mergeBackfillItem } from '../backfill_merge.js';

const a='沈星', b='陆离', c='唐宁';
const first='沈星签署了离职协议。', second='陆离签署了调岗协议。';
const delivered='陆离把蓝色信封递到唐宁手中。';
const visible={present:[a,b,c],trackedNpcs:[a,b,c],userPresent:[]};
const claim=(line,npcId=a,id='one')=>({...visible,facts:[{id,content:line,quote:line}],
    grants:[{npcId,sourceType:'ACTOR',factId:id,quote:line}]});

async function exercise(mode,prose,input) {
    const chat=[{name:'林舟',is_user:true,mes:'后来呢？',swipe_id:0}];
    const h=await bootHarness({chatId:'v3-events',chat,withBridge:false});
    const {graph:g,handlers,ctx,idxSandbox:env,wandActions:ui}=h;
    Object.assign(ctx,{name1:'林舟',name2:'雾港纪事',characterId:0,characters:[{name:'雾港纪事',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,realtimeBuildMode:mode,includeTags:'ta_zh',autoJudgeRecall:false,autoSeedProfileFromLore:false,
        autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},summaryApi:{mode:'profile',profileId:'test'}});
    const calls=[];
    const item={...input,source:0,participants:input.present};
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_cfg,request){
            calls.push(request);
            if(calls.length>4)throw Error('重复请求');
            return JSON.stringify(mode==='gap'?{items:[item]}:input);
        }});
    const delta=mode==='inline'||mode==='hybrid'?'<ta_graph_delta>'+JSON.stringify(input)+'</ta_graph_delta>':'';
    chat.push({name:ctx.name2,is_user:false,swipe_id:0,mes:'<ta_zh>'+prose+'</ta_zh>'+delta});
    if(mode==='gap')await ui.start('gap');
    else {
        await handlers.get('message_received')(1,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<18;i++) {
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env)) break;
        }
    }
    return {g,calls,ui,chat,coverage:()=>assessFloorsRealtimeCoverage([1],chat,g,{storyFilter:{includeTags:'ta_zh'}})};
}
const owners=(g,f)=>[a,b,c].filter(id=>g.knowledgeAt(id,f.id)?.sourceType==='ACTOR');

for(const mode of ['inline','hybrid','background','gap'])test(mode+' 双签署只报第一件时仍能依据完整原句补齐第二件，不重复建图',async()=>{
    const {g,ui,coverage,calls}=await exercise(mode,first+second,claim(first,a,'local_1'));
    assert.equal(g.facts.size,2);
    const [f1,f2]=[...g.facts.values()];
    assert.notEqual(f1.id,f2.id);
    assert.deepEqual(owners(g,f1),[a]);
    assert.deepEqual(owners(g,f2),[b]);
    assert.match(f2.content,/调岗协议/);
    assert.ok(coverage().covered);
    await ui.start('gap');
    assert.equal(g.facts.size,2);
    assert.equal(calls.length,['inline','hybrid'].includes(mode)?0:1);
});

test('智能补缺一楼两件事三人各有亲历，保留原事实与人工撤销',async()=>{
    const one='沈星签收了北港通行证。', two='陆离把蓝色信封交给唐宁。';
    const {g,ui,coverage,calls}=await exercise('gap',one+two,claim(one));
    assert.equal(g.facts.size,2);
    const [f1,f2]=[...g.facts.values()];
    assert.deepEqual(owners(g,f1),[a]);
    assert.deepEqual(owners(g,f2),[b,c]);
    assert.ok(coverage().covered);
    g.revokeKnowledge(c,f2.id);
    await ui.start('gap');
    assert.equal(g.knowledgeAt(c,f2.id),null);
    assert.equal(g.facts.size,2);
    assert.equal(calls.length,1);
});

test('明确递到对方手中本人也获知，拒接、未交、听说、假设和秘密不补',async()=>{
    const g=new Graph();
    const both=completeEncounter(g,claim(delivered,b),delivered);
    assert.deepEqual(both.grants.map(r=>r.npcId),[b,c]);
    const empty={...visible,facts:[],grants:[],noNewFacts:true};
    for(const s of ['陆离把蓝色信封递向唐宁。','陆离把蓝色信封递给唐宁，唐宁却没有接。','陆离把装有钥匙的信封递到唐宁手中。',
        '陆离没有把蓝色信封递到唐宁手中。','如果'+delivered,'听说'+delivered,'唐宁说：“'+delivered+'”',delivered+delivered]){
        assert.equal(completeEncounter(g,empty,s).grants.length,0,s);
    }
});

test('有现成证据的同一交接、签署原句不重复造事实，不以人物名或协议一词误合并',()=>{
    const g=new Graph();
    const existing=claim('陆离把蓝色信封交给唐宁。',b);
    existing.facts[0].quote=delivered;
    existing.grants[0].quote=delivered;
    const result=completeEncounter(g,existing,delivered);
    assert.equal(result.facts.length,1);
    assert.deepEqual(result.grants.map(r=>r.npcId),[b,c]);
    const secondItem='沈星签署了调岗协议。';
    assert.equal(completeEncounter(g,claim(first),first+secondItem).facts.length,2);
    assert.equal(completeEncounter(g,claim(first),first+first).facts.length,1);
    const response=completeEncounter(g,claim(first),first+delivered+'唐宁接过了蓝色信封。');
    assert.equal(response.facts.length,2);
    assert.deepEqual(response.grants.map(r=>r.npcId),[a,b,c]);
});

test('原文回填仍遗漏具名重要动作时不标记完整，也不误判三红已覆盖',async()=>{
    const missed='陆离亲自把钥匙锁入保险箱后，正式辞去了北港主管。';
    const {g,ui,chat,coverage}=await exercise('gap',first+missed,claim(first));
    assert.equal(g.facts.size,1);
    assert.equal(coverage().covered,false);
    assert.deepEqual([...(await ui.previewBackfill()).plannedFloors],[1]);
    assert.equal(g.isCoveredFloor(1,chat[1],chat),false);
});

test('复核定位不同协议的同名动作，请求只指向缺失句而不补到第一条上',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'scene',messageId:1,participants:[a,b]},
        facts:[{id:'f',content:first}],epistemicGrants:[{npcId:a,factId:'f',sourceType:'ACTOR'}]});
    const gaps=reviewTurn({graph:g,event:g.events.get('scene'),floor:1,prose:first+second}).gaps;
    assert.deepEqual(gaps.map(r=>[r.kind,r.text]),[['fact',second]]);
});

test('并列句分开处理，补的是首句时也按原文顺序排列，不能让相似句互相覆盖',async()=>{
    const g=new Graph();
    const paired=first.replace(/。$/u,'，')+second;
    const result=completeEncounter(g,claim(second,b),paired);
    assert.deepEqual(result.facts.map(f=>f.content.replace(/。$/u,'')),[first.slice(0,-1),second.slice(0,-1)]);
    const again=completeEncounter(g,result,paired);
    assert.equal(again.facts.length,2);
    assert.deepEqual(result.grants.map(r=>r.npcId).sort(),[a,b].sort());
    assert.equal(completeEncounter(g,claim(first),first+second,{allowCreate:false}).facts.length,1);
    const extra='沈星签署了离职协议补充条款。';
    await g.ingestEvent({event:{id:'original',messageId:1,participants:[a]},
        facts:[{id:'f',content:first}],epistemicGrants:[{npcId:a,factId:'f',sourceType:'ACTOR'}]});
    assert.deepEqual(reviewTurn({graph:g,event:g.events.get('original'),floor:1,prose:first+extra}).gaps.map(r=>r.text),[extra]);
    assert.equal(completeEncounter(g,claim(first),first+extra).facts.length,2);
});

test('递出后明确拒收、未来计划、否定或转引都不增加收件经历',()=>{
    const g=new Graph();
    const empty={...visible,facts:[],grants:[],noNewFacts:true};
    const hand='陆离把蓝色信封递给唐宁。';
    for(const s of [hand+'但唐宁却没有接。',hand+'她拒绝收下。',hand+'唐宁并未伸手。',hand+'对方不肯接过信封。',
        '陆离把蓝色信封递到唐宁面前。','沈星签署了协议的消息是假的。','沈星明天将签署离职协议。','有人希望沈星签署离职协议。']) {
        assert.equal(completeEncounter(g,empty,s).grants.length,0,s);
    }
    assert.equal(completeEncounter(g,empty,hand+'唐宁没有接电话。').grants.length,2);
});

async function legacyFloor(prose=first+second,payload=claim(first)) {
    const mes='<ta_zh>'+prose+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>';
    const chat=[{is_user:true,name:'林舟',mes:'后来呢？',swipe_id:0},{is_user:false,name:'雾港纪事',swipe_id:0,mes}];
    const stamp=floorStamp(chat[1]),userStamp=floorStamp(chat[0]);
    const g=new Graph();
    const oldId='turn_1_1_one';
    const deltaStamp=floorStamp({name:'0',mes:JSON.stringify([payload,[]])});
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,swipe:0,userSwipe:0,userStamp,
            deltaStamp,floorStamp:stamp,participants:[a,b,c],coverageComplete:true,coveredPairFloors:[0,1]},
        facts:[{id:oldId,content:first,shortId:'f35'}],epistemicGrants:[{factId:oldId,npcId:a,sourceType:'ACTOR'}]});
    g.coveredFloors.set(1,stamp);
    g.coveredFloors.set(0,userStamp);
    const copy=g.serialize();
    copy.roleSchema=1;
    return {copy,chat,mes,stamp,oldId,prose};
}

test('升级旧档的确切漏项先撤回覆盖，智能补缺只需一轮，保留编号，清除原楼待补标志',async()=>{
    const {copy,chat,oldId}=await legacyFloor();
    const {graph:g,idxSandbox:env,ctx,wandActions:ui}=await bootHarness({chatId:'legacy-gaps',chat,withBridge:false});
    Object.assign(ctx,{name1:'林舟',name2:'雾港纪事',characterId:0,characters:[{name:'雾港纪事',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',autoJudgeRecall:false,autoSeedProfileFromLore:false,
        autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},summaryApi:{mode:'profile',profileId:'test'}});
    let calls=0;
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(){calls++;return JSON.stringify({items:[{...claim(first),source:0,participants:[a,b,c]}]});}});
    g.deserialize(copy);
    env.reconcileAttributionInChat(ctx);
    assert.equal(calls,0);
    assert.equal(g.events.get('evt_msg_1').reviewPending,true);
    assert.equal(g.coveredFloors.has(1),false);
    assert.equal(g.coveredFloors.has(0),false);
    assert.deepEqual([...(await ui.previewBackfill()).plannedFloors],[1]);
    await ui.start('gap');
    assert.equal(calls,1);
    assert.equal(g.facts.size,2);
    assert.equal(g.resolveFactRef('f35')?.id,oldId);
    assert.equal([...g.facts.values()].filter(f=>g.knowledgeAt(b,f.id)).length,1);
    assert.ok(!g.events.get('evt_msg_1').reviewPending);
    assert.ok(assessFloorsRealtimeCoverage([1],chat,g,{storyFilter:{includeTags:'ta_zh'}}).covered);
    await ui.start('gap');
    assert.equal(calls,1);
});

test('同源旧内联通知不能因新规则补事实而重置作者撤权、手改、遗忘或已删除的记录',async()=>{
    const {copy,chat,mes,stamp,oldId}=await legacyFloor();
    const {idxSandbox:env}=await bootHarness();
    for(const protect of ['revoke','forget','edit','delete']) {
        const g=new Graph();
        g.deserialize(structuredClone(copy));
        if(protect==='revoke')g.revokeKnowledge(a,oldId);
        if(protect==='forget')g.forgetKnowledge(a,oldId,2);
        if(protect==='edit')Object.assign(g.facts.get(oldId),{authorOriginalContent:first,content:'手动修订。'});
        if(protect==='delete')g.removeFact(oldId);
        const before=g.serialize();
        await env.parseAndApplyGraphMarkup(mes,1,g,{rawChat:chat,stamp});
        assert.equal(g.factSeq,35,protect);
        assert.deepEqual(g.serialize().facts,before.facts,protect);
        assert.deepEqual(g.serialize().knowledgeEdges,before.knowledgeEdges,protect);
    }
});

test('旧档无新增、撤权、手工改动、删除痕迹和新档均不触发补缺或扩大授权',async()=>{
    const {copy,oldId,prose}=await legacyFloor();
    for(const reason of ['new','noFacts','manual','revoke','forget','deleted','unchanged']) {
        const g=new Graph();
        g.deserialize({...structuredClone(copy),roleSchema:reason==='new'?2:1});
        const event=g.events.get('evt_msg_1');
        if(reason==='noFacts')Object.assign(event,{noNewFacts:true,metadataOnly:true});
        if(reason==='manual')g.facts.get(oldId).manual=true;
        if(reason==='revoke')g.revokeKnowledge(a,oldId);
        if(reason==='forget')g.forgetKnowledge(a,oldId,2);
        const read=()=>reason==='unchanged'?first:prose;
        g.repairStoryRoles(read,null,()=>reason==='deleted');
        assert.ok(!event.reviewPending,reason);
        assert.equal(g.facts.size,1);
    }
});

test('原内联明明已抽出两件事却只剩一件，视为人为删除，不依赖有限长度的日志',async()=>{
    const payload=claim(first);
    payload.facts.push(...claim(second,b,'two').facts);
    payload.grants.push(...claim(second,b,'two').grants);
    const {copy,chat}=await legacyFloor(first+second,payload);
    const {graph:g,ctx,idxSandbox:env}=await bootHarness({chat,chatId:'removed-segment',withBridge:false});
    g.deserialize(copy);
    env.reconcileAttributionInChat(ctx);
    assert.ok(!g.events.get('evt_msg_1').reviewPending);
    assert.equal(g.facts.size,1);
});

test('部分名单遗漏的第二份协议交给复核，不凭模型漏名直接给人授权',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'named',messageId:1,participants:[a]},
        facts:[{id:'one',content:first}],epistemicGrants:[{npcId:a,factId:'one',sourceType:'ACTOR'}]});
    const gaps=reviewTurn({graph:g,event:g.events.get('named'),floor:1,prose:first+second}).gaps;
    assert.deepEqual(gaps.map(g=>[g.kind,g.text]),[['fact',second]]);
    assert.equal(g.npcs.has(b),false);
});

test('旧档原句未收录尾句号，补缺时只复用原编号，不能复制一条绕过撤权',async()=>{
    const g=new Graph();
    const {copy,stamp,oldId,chat}=await legacyFloor();
    g.deserialize(copy);
    g.facts.get(oldId).content=first.slice(0,-1);
    g.revokeKnowledge(a,oldId);
    const item={event:{id:'backfill',messageId:1,participants:[a,b],backfill:{refs:[[1,stamp]],swipe:0}},
        facts:[{id:'one',content:first,quote:first},{id:'two',content:second,quote:second}],
        epistemicGrants:[{factId:'one',npcId:a,sourceType:'ACTOR'},{factId:'two',npcId:b,sourceType:'ACTOR'}]};
    const patch=mergeBackfillItem(g,item,chat,first+second);
    assert.deepEqual(patch.facts.map(f=>f.content),[second]);
    assert.deepEqual(patch.epistemicGrants.map(g=>g.npcId),[b]);
});

test('交接后紧跟反向确认只算一件事，但原物交还仍需两件事',()=>{
    const receipt='唐宁从陆离手中接过了蓝色信封。';
    const returned='唐宁把蓝色信封交还给陆离。';
    const g=new Graph();
    for(const supplied of [{...visible,noNewFacts:true,facts:[],grants:[]},claim(delivered,b),claim(receipt,c)]) {
        const result=completeEncounter(g,supplied,delivered+receipt+returned);
        assert.equal(result.facts.length,2);
        for(const f of result.facts)
            assert.deepEqual(result.grants.filter(x=>x.factId===f.id).map(x=>x.npcId).sort(),[b,c].sort());
    }
});
