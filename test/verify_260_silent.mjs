import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import {sceneOnly,routeSceneFacts} from '../fact_policy.js';
import {reviewTurn} from '../turn_review.js';
import {applyTurnPatch} from '../turn_patch.js';
import {floorStamp, assessFloorsRealtimeCoverage, decodeBatch, updateCoverage} from '../backfill.js';
import {exportGraphJson,importGraphJson} from '../graph_io.js';

const name='沈星', guest='陆离';
const secret='沈星悄悄把铜钥匙藏进蓝色花盆。';
const leave='陆离已离开。';
const climate='海面泛起层层微光，浪花轻轻拍打礁石。';
const personal={id:'turn_1_key',content:secret,isSecret:true,entities:[name,'铜钥匙']};
const line=content=>({id:'x',content,quote:content});
const data=f=>({present:[name,guest],userPresent:[],facts:[f],grants:[]});
const row=(txt,swipe_id=0)=>({name,is_user:false,mes:txt,swipe_id});
const restore=g=>{const c=new Graph();c.deserialize(JSON.parse(JSON.stringify(g.serialize())));return c};
const actor=(npcId=name,quote=secret)=>({npcId,factId:personal.id,quote,sourceType:'ACTOR'});

test('整句场景约束仅影响在场，不吞掉秘密、实质行动、伏笔及既有引用',()=>{
    for (const content of [climate,'窗外飘过几滴小雨。','灯光映在水面上。','沈星和陆离对此都不知情。',leave,'陆离没有听到。']) {
        const result=routeSceneFacts(data(line(content)),content);
        assert.deepEqual(result.facts,[],content);
        assert.equal(result.noNewFacts,true);
        assert.deepEqual(result.present,content===leave?[name]:[name,guest]);
    }
    for(const content of ['陆离拿着钥匙离开。','陆离离开后失踪。','沈星故意骗陆离说不知道。','陆离永远离开。','台风导致北港停航。','陆离没有听到，但他看见了钥匙。',secret]) {
        assert.equal(sceneOnly({content}),false,content);
    }
    const x=line(leave);
    for(const extra of [{authorRevoked:[name]},{manual:true},{isSecret:true},{importance:'high'},
        {state:{entity:guest,field:'任职',value:'辞职'}},{narrative:{key:'离开'}},{authorOriginalContent:'旧版'}]) {
        assert.equal(sceneOnly({...x,...extra}),false);
    }
    for(const extra of [{grants:[{factId:'x'}]},{commitments:[{factId:'x'}]},{personaGrants:[{factId:'x'}]},
        {grants:[{factId:'b',basisFactIds:['x']}]},{facts:[x,{id:'y',content:'回来了。',supersedesFactId:'x'}]},
        {partialDelta:true},{incompleteExtraction:true}]) {
        const payload={...data(x),...extra};
        assert.equal(routeSceneFacts(payload,leave),payload);
    }
    assert.deepEqual(routeSceneFacts(data(x),'如果'+leave).facts,[x]);
    const nodded='陆离又点了点头。';
    assert.equal(routeSceneFacts(data(line(nodded)),nodded).facts.length,0);
    assert.equal(routeSceneFacts(data(line(nodded)),'你同意吗？'+nodded).facts.length,1);
    const denied='沈星说：“我不知道钥匙在哪儿。”';
    assert.equal(routeSceneFacts(data(line(denied)),denied+'但她在撒谎。').facts.length,1);
    assert.deepEqual(routeSceneFacts(data(x),leave+'后来陆离又回到客厅。').present,[name,guest]);
});

test('回填只略过原文证实的场景句，伪造引文不产生无新增凭据',()=>{
    const source={key:'s',text:leave,refs:[[2,'v']],stamp:'v'};
    const batch=f=>decodeBatch(JSON.stringify({items:[{source:0,participants:[guest],facts:[f],grants:[]}]}),[source]);
    const [out]=batch(line(leave));
    assert.deepEqual(out.facts,[]);
    assert.equal(out.event.backfill.noNewFacts,true);
    assert.deepEqual(out.event.participants,[]);
    assert.throws(()=>batch({...line(leave),quote:'他人离开。'}),/来源引文/);
});

test('旧版纯离场楼保留 ID、原文及历史，智能补缺不重跑，修改和换候选需重新核验',async()=>{
    const g=new Graph(),chat=[row('开场'),{is_user:true,mes:'出发'},row(leave)];
    await g.ingestEvent({event:{id:'old',messageId:2,swipe:0,floorStamp:floorStamp(chat[2]),participants:[]},
        facts:[{...line(leave),shortId:'f38',entities:[guest]}]});
    const c=restore(g);
    assert.equal(c.floorEvidence(2).gap,false);
    assert.equal(c.floorEvidence(2).preserve,true);
    const inspect=()=>assessFloorsRealtimeCoverage([2],chat,c);
    assert.deepEqual(inspect().noFactsFloors,[2]);
    assert.equal(inspect().covered,false);
    updateCoverage(c,[],{chat});
    assert.equal(c.coveredFloors.has(2),false);
    assert.equal(c.resolveFactRef('f38').content,leave);
    assert.equal(c.hasFactHolderAtFloor('x'),false);
    chat[2]=row(leave,1);
    assert.deepEqual(inspect().gapFloors,[2]);
    chat[2]=row('陆离接过钥匙。');
    assert.deepEqual(inspect().gapFloors,[2]);
});

test('公共状态按地点和服务更新，关闭新公告不会复活旧公告，回看和回退遵循楼层',async()=>{
    const g=new Graph();
    const add=async (floor,content,extra={})=>{
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:[]},
            facts:[{...line(content),id:'n'+floor,...extra}]});
        g.reconcileAttribution(()=>content,{floor});
        assert.equal(g.listNarratorCandidates().find(r=>r.id==='n'+floor)?.enabled,false);
        if ([1,2,5].includes(floor)) g.setNarratorBackground('n'+floor,true);
    };
    const query=(at=Infinity,text='北港')=>g.buildNarratorBlock(text,at,1000);
    await add(1,'北港即日起全面停航。');
    await add(2,'南港即日起全面停航。');
    await add(3,'据说北港即日起恢复通航。');
    await add(4,'北港正式恢复通航。',{isSecret:true});
    assert.match(query(),/停航/);
    assert.doesNotMatch(query(),/恢复/);
    await add(5,'北港正式复航。');
    assert.match(query(),/正式复航/);
    assert.doesNotMatch(query(),/停航/);
    assert.match(query(2),/停航/);
    assert.match(query(5,'南港'),/南港即日起/);
    assert.equal(g.knowledgeEdges.size,0);
    assert.equal(g.buildNarratorBlock('北港',5,1000,{visibleFullFloors:new Set([5])}),'');
    assert.equal(g.buildNarratorBlock('无关话题',5,1000),'');
    g.setNarratorBackground('n5',false);
    assert.equal(query(),'');
    const copy=restore(g);
    assert.equal(copy.buildNarratorBlock('北港',6,1000),'');
    copy.rollbackFloor(5);
    assert.match(copy.buildNarratorBlock('北港',6,1000),/北港即日起全面停航/);
});

test('私下行动只能复查唯一具名当事人，截句、旁观者、手动撤销及引语均不能补授',async()=>{
    const graph=new Graph(),floor=1;
    await graph.ingestEvent({event:{id:'one',messageId:floor,participants:[name,guest]},facts:[personal]});
    const event=graph.events.get('one');
    const review=prose=>reviewTurn({graph,event,floor,prose}).gaps;
    for (const p of ['如果'+secret,'“'+secret+'”',secret+secret,'据说'+secret,'他猜测'+secret])
        assert.equal(review(p).filter(g=>g.actorOnly).length,0,p);
    const gaps=review(secret);
    assert.deepEqual(gaps.map(g=>[g.kind,g.npcId,g.actorOnly]),[['grant',name,true]]);
    const patch=grants=>applyTurnPatch(graph,{event,floor,prose:secret,gaps,payload:{grants}});
    for (const grant of [actor(guest),actor(name,'沈星悄悄把铜钥匙'),{...actor(),sourceType:'WITNESS'}]) {
        assert.equal((await patch([grant])).addedGrants,0);
        assert.equal(graph.hasFactHolderAtFloor(personal.id),false);
    }
    assert.equal((await patch([actor()])).addedGrants,1);
    assert.equal(graph.knowledgeAt(name,personal.id).sourceType,'ACTOR');
    assert.equal(graph.knowledgeAt(guest,personal.id),null);
    assert.deepEqual(review(secret),[]);
    graph.revokeKnowledge(name,personal.id);
    assert.deepEqual(review(secret),[]);
    assert.equal((await patch([actor()])).addedGrants,0);
    assert.equal(graph.buildNarratorBlock('铜钥匙',2,999),'');
});

async function host({mode='hybrid',response}={}) {
    const chat=[{is_user:true,mes:'接着呢？',name:'林舟',swipe_id:0}];
    const h=await bootHarness({chatId:'quiet-review',chat});
    const {ctx,idxSandbox:env,graph,handlers}=h;
    Object.assign(ctx,{name1:'林舟',name2:name,characterId:0,characters:[{name}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',realtimeBuildMode:mode,autoSeedProfileFromLore:false,
        autoJudgeRecall:false,autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},
        summaryApi:{mode:'openai-compatible',model:'test',baseUrl:'https://invalid.example/v1'}});
    const calls=[];
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_cfg,req) {
            calls.push(req.prompt);
            if(calls.length>3)throw Error('重复请求');
            return JSON.stringify(response?.(calls.length)??{noNewFacts:true,facts:[],grants:[]});
        }});
    for(const id of [name,guest]) graph.registerNpc(id);
    const receive=async (text,delta,swipe=0)=>{
        if(text)chat[1]=row('<ta_zh>'+text+'</ta_zh>'+(delta?'<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>':''),swipe);
        await handlers.get('message_received')(1,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<12;i++) {
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env))return;
        }
        assert.fail('静默队列未收敛');
    };
    return {...h,env,chat,receive,calls};
}

for(const mode of ['hybrid','background']) test(mode+' 仅场景变化不触发补缺，重发不占新编号',async()=>{
    const {graph,receive,calls,wandActions}=await host({mode,response:()=>data(line(leave))});
    const run=()=>receive(leave,mode==='hybrid'?data(line(leave)):null);
    await run();await run();
    assert.equal(graph.facts.size,0);
    assert.equal(graph.factSeq,1);
    assert.equal(calls.length,mode==='hybrid'?0:1);
    assert.deepEqual([...(await wandActions.previewBackfill()).noFactsFloors],[1]);
    assert.equal(graph.coveredFloors.has(1),false);
});

for (const accepted of [false,true]) test('混合静默只补一次，'+(accepted?'核准后只授权本人':'不足时保留原文且重开不重复补授'),async()=>{
    const {graph,receive,calls,env,ctx}=await host({response:()=>accepted?{present:[name],grants:[actor()]}:null});
    await receive(secret,data(personal));
    assert.equal(calls.length,1);
    assert.match(calls[0],/turn_1_key/);
    assert.equal(graph.hasFactHolderAtFloor(personal.id),accepted);
    assert.equal(graph.knowledgeAt(guest,personal.id),null);
    const ev=graph.events.get('evt_msg_1');
    assert.equal(ev.reviewAttempted,true);
    assert.equal(Boolean(ev.reviewPending),!accepted);
    const copy=new Graph();
    await importGraphJson(exportGraphJson(graph,{includeEmbeddings:false}),copy);
    assert.equal(copy.events.get(ev.id).reviewAttempted,true);
    await receive();
    assert.equal(calls.length,1);
    if(!accepted) {
        assert.equal(graph.coveredFloors.has(1),false);
        assert.equal(env.window.__haroMemory__.canArchiveBatch(ctx.chatId,[1]),false);
        assert.equal(graph.buildNarratorBlock('铜钥匙',2,800),'');
    }
});

test('有目击者的复航也能结束旧停航，正文未证实的恢复消息不影响现状',async()=>{
    const g=new Graph();
    const closed='北港即日起全面停航。', opened='北港正式恢复通航。';
    await g.ingestEvent({event:{id:'start',messageId:1,participants:[]},facts:[line(closed)]});
    g.reconcileAttribution(()=>closed,{floor:1});
    g.setNarratorBackground('x',true);
    await g.ingestEvent({event:{id:'end',messageId:2,participants:[name]},
        facts:[{...line(opened),id:'end'}],epistemicGrants:[{npcId:name,factId:'end',sourceType:'WITNESS'}]});
    const query=()=>g.buildNarratorBlock('北港',3,1200);
    g.reconcileAttribution(()=>'据传'+opened,{floor:2});
    assert.match(query(),/停航/);
    g.reconcileAttribution(()=>opened,{floor:2});
    assert.equal(query(),'');
    assert.equal(g.hasFactHolderAtFloor('x'),false);
    assert.ok(g.knowledgeAt(name,'end'));
    g.rollbackFloor(2);
    assert.match(query(),/停航/);
});

test('换候选后已尝试的旧补缺不锁住新分支，旧候选不泄漏',async()=>{
    const {graph,receive,calls}=await host();
    await receive(secret,data(personal));
    const next='沈星悄悄把档案藏进空木箱。';
    await receive(next,data({...personal,content:next}),1);
    assert.equal(calls.length,2);
    assert.equal(graph.facts.size,1);
    assert.equal([...graph.facts.values()][0].content,next);
    assert.ok(!calls[1].includes(secret));
});

test('旧版内联楼重新通知，手工授权和原编号仍在',async()=>{
    const {idxSandbox:env}=await bootHarness();
    const payload=data({...line(leave),entities:[guest]});
    const mes='<ta_zh>'+leave+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>';
    const chat=[row(mes)],g=new Graph();
    const stamp=floorStamp(chat[0]);
    const deltaStamp=floorStamp({name:'0',mes:JSON.stringify([payload,[]])});
    await g.ingestEvent({event:{id:'evt_msg_0',messageId:0,swipe:0,userStamp:null,userSwipe:null,
        participants:[name,guest],floorStamp:stamp,deltaStamp},
        facts:[{...line(leave),id:'turn_0_1_x',shortId:'f23',entities:[guest]}]});
    assert.equal(g.grantManualKnowledge(name,'turn_0_1_x',{sourceType:'WITNESS',learnedAtMsg:0}),true);
    await env.parseAndApplyGraphMarkup(mes,0,g,{rawChat:chat,stamp});
    assert.equal(g.factSeq,23);
    assert.equal(g.resolveFactRef('f23').content,leave);
    assert.equal(g.knowledgeAt(name,'turn_0_1_x').manual,true);
});
