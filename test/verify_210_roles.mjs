import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {applyCommitmentChanges} from '../commitment_extraction.js';
import {exportGraphJson,importGraphJson} from '../graph_io.js';
import {buildFloorCoverageIndex, floorStamp,reviewRealtime,replyStatus} from '../backfill.js';

const user='林舟', npc='沈星';
const player=(name=user,avatar='a.png')=>({is_user:true,name,force_avatar:avatar,mes:'我看向渡口。'});
const reply=mes=>({is_user:false,name:'旁白',swipe_id:0,mes});
const actor=(name='user',value='左手腕扭伤',field='伤势')=>({entity:name,field,value});
async function world(){
    const chat=[player()];
    const {ctx,graph:g,idxSandbox:env,wandActions:ui}=await bootHarness({chat});
    Object.assign(ctx,{name1:user,user_avatar:'a.png',async saveMetadata(){},powerUserSettings:{persona_description:'旧档介绍'}});
    Object.assign(env.getSettings(),{includeTags:'ta_zh',autoSeedProfileFromLore:false,realtimeBuildMode:'inline'});
    env.generateSummary=assert.fail;
    const id=ui.getState().inspector.persona.id;
    const put=async (text,state,options={})=>{
        if (!chat.at(-1).is_user) chat.push(player(ctx.name1,ctx.user_avatar));
        const fact={id:'one',content:text,quote:text,entities:['user'],state,...options};
        const markup='<ta_zh>'+text+'</ta_zh><ta_graph_delta>'+JSON.stringify({present:[],facts:[fact],grants:[],
            personaGrants:[{factId:'one',sourceType:'ACTOR',quote:text}]})+'</ta_graph_delta>';
        const floor=chat.push(reply(markup))-1;
        const report={};
        await env.parseAndApplyGraphMarkup(markup,floor,g,{rawChat:chat,stamp:floorStamp(chat[floor]),report});
        return [...g.facts.values()].find(f=>f.messageId===floor);
    };
    const card=()=>{
        const pid=ui.getState().inspector.persona?.id || g.activePersonaId;
        const structured=g.getStructuredNpcProfile(pid);
        return {id:pid,profile:{...g.getNpcProfile(pid),...structured.fields},hist:ui.inspectNpcProfileHistory(pid)};
    };
    return {g,ui,put,ctx,chat,id,card};
}
test('无 NPC 也能确认状态，矩阵可查原事实，支持主角亲历、编辑锁与恢复自动',async()=>{
    const {g,put,card,ui,id,chat,ctx}=await world();
    await put('林舟左手腕扭伤。',actor());
    assert.equal(card().profile.health,'左手腕扭伤');
    assert.equal(g.npcs.size,1);
    assert.equal(g.knowledgeEdges.get(id).size,1);
    assert.equal(g.listNarratorCandidates().length,0);
    assert.equal(ui.inspectMatrix().facts.length,1);
    assert.equal(ui.inspectMatrix().npcs.length,1);
    assert.equal(ui.inspectMatrix().npcs[0].id,id);
    assert.equal(ui.inspectMatrix().npcs[0].isProtagonist,true);
    assert.equal(g.isCoveredFloor(1,chat[1],chat),true);
    const branch=reviewRealtime(g,chat,buildFloorCoverageIndex(g),{includeTags:'ta_zh'});
    assert.equal(replyStatus(branch,1),'completed');
    const h1=card().hist;
    assert.equal(await ui.saveNpcProfile(id,{health:'已包扎',__profileEdit:{chatId:ctx.chatId,npcId:id,floor:h1.floor,stamp:h1.stamp,swipe:h1.swipe,structured:true,before:{health:'左手腕扭伤'}}}),true);
    assert.equal(card().profile.health,'已包扎');
    const before=card().hist;
    await put('林舟左手腕已经痊愈。',actor(user,'左手腕已经痊愈'));
    assert.equal(await ui.saveNpcProfile(id,{health:'过期编辑',__profileEdit:{chatId:ctx.chatId,npcId:id,floor:before.floor,stamp:before.stamp,swipe:before.swipe,structured:true,before:{health:'已包扎'}}}),false);
    assert.match(card().profile.health,/左手腕已痊愈/);
    g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.match(card().profile.health,/左手腕已痊愈/);
    assert.equal(Boolean(g.updateNpcProfile(id,{},{floor:chat.length-1,source:'manual',unlockFields:['health'],recordRevision:false})?.changed),true);
    assert.match(card().profile.health,/左手腕已痊愈/);
});
test('分开身份及身体部位，拒绝跨人显式覆盖，删除康复楼恢复旧伤', async()=>{
    const {put,ctx,g,card}=await world();
    const left=await put('林舟左手腕扭伤。',actor());
    const right=await put('林舟右手腕受伤。',actor('user','右手腕受伤'),{supersedesFactId:left.id});
    assert.ok(!left.supersededBy && !right.supersedesFactId);
    const healed=await put('林舟左手腕已经痊愈。',actor(user,'左手腕已经痊愈'));
    assert.equal(healed.supersedesFactId,left.id);
    assert.match(card().profile.health,/右手腕受伤/);
    g.rollbackFloor(5);
    assert.equal(card().profile.health,'左手腕扭伤；右手腕受伤');
    Object.assign(ctx,{name1:'陆离',user_avatar:'b.png'});
    const other=await put('陆离左手腕扭伤。',actor(),{supersedesFactId:left.id});
    assert.ok(!other.supersedesFactId && !left.supersededBy);
    assert.equal(card().profile.health,'左手腕扭伤');
    Object.assign(ctx,{name1:user,user_avatar:'a.png'});
    assert.equal(card().profile.health,'左手腕扭伤；右手腕受伤');
});
test('原句核验、原始设定独立和物品持有人变化',async()=>{
    const {put,ctx,card}=await world();
    await put('你打算接任渡口主管。',actor('user','渡口主管','职业'));
    await put('如果你正式接任渡口主管。',actor('user','渡口主管','职业'));
    assert.equal(card().profile.role,'');
    await put('你正式接任渡口主管。',actor('user','渡口主管','职业'));
    assert.equal(card().profile.role,'渡口主管');
    await put('林舟接过铜钥匙。',actor('铜钥匙','user','持有人'));
    assert.match(card().profile.items,/铜钥匙/);
    await put('林舟把铜钥匙交给沈星。',actor('铜钥匙',npc,'持有人'));
    assert.equal(card().profile.items,'');
    ctx.powerUserSettings.persona_description='改名片';
    assert.equal(card().profile.role,'渡口主管');
});
test('当事人独自履约，后续告知、导入、重载及两次撤楼都不越权',async()=>{
    const g=new Graph();
    const p=g.bindPersona({name1:user,user_avatar:'a.png',chat:[player()]});
    g.registerNpc(npc);
    const perform=async(floor,action,quote,seen)=>{
        const id='key'+floor;
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:seen?[npc]:[]},
            facts:[{content:quote,id,entities:['user']}],epistemicGrants:seen?[{npcId:npc,factId:id,sourceType:'WITNESS'}]:[]},{skipEmbedding:true});
        return applyCommitmentChanges(g,[{action,id:'return',quote,content:'明晚归还铜钥匙',knowers:seen?[npc]:[],factId:id}],
            {floor,prose:quote,factIds:new Map([[id,id]]),contextNpcs:seen?[npc]:[],resolvePerson:n=>n});
    };
    const state=(graph,id='')=>graph.listCommitments({npcId:id})[0]?.status;
    assert.equal(await perform(1,'add','林舟答应明晚归还铜钥匙。',true),1);
    assert.equal(await perform(2,'fulfill','林舟试图归还铜钥匙。',false),0);
    assert.equal(await perform(3,'fulfill','林舟已经归还铜钥匙。',false),1);
    g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.equal(state(g),'fulfilled');
    assert.equal(state(g,npc),'open');
    assert.equal(state(g,p.id),undefined);
    const copy=new Graph();
    await importGraphJson(exportGraphJson(g),copy);
    assert.equal(state(copy),'fulfilled');
    assert.equal(state(copy,npc),'open');
    assert.equal(await perform(4,'inform','林舟告诉沈星，已经归还铜钥匙。',true),1);
    assert.equal(state(g,npc),'fulfilled');
    g.rollbackFloor(4);
    assert.equal(state(g,npc),'open');
    assert.equal(state(g),'fulfilled');
    g.rollbackFloor(3);
    assert.equal(state(g),'open');
    assert.equal(g.knowledgeEdges.get(p.id)?.size||0,0);
});
test('噪声两次再命中，重载后按来源回退，手动清除后不复活',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'e',messageId:0,participants:[npc]},facts:[{id:'a',content:'铜钥匙。'}],
        epistemicGrants:[{factId:'a',npcId:npc,sourceType:'ACTOR'}]},{skipEmbedding:true});
    const value=()=>g.knowledgeEdges.get(npc).get('a').noiseCount||0;
    const score=(floor,mark)=>{
        const {staged}=g.stageJudgeFeedback('gen'+floor,{floor,ts:floor,aiEval:{itemMarks:{a:mark},missedCandidates:[]}},
            {targets:new Map([['a',{npc,id:'a'}]])});
        g.deserialize(JSON.parse(JSON.stringify(staged.serialize())));
    };
    score(2,'noise'); score(4,'noise');score(6,'hit');
    assert.equal(value(),0);
    g.rollbackFloor(6);assert.equal(value(),2);
    g.rollbackFloor(4);assert.equal(value(),1);
    g.clearEdgeFeedback(npc,'a');
    g.rollbackFloor(2);assert.equal(value(),0);
});

test('回填纯主角变化一次即可，重复预览不再请求，导出导入不丢职业',async()=>{
    const quote='林舟正式接任渡口主管。';
    const chat=[player(),reply('<ta_zh>'+quote+'</ta_zh>')];
    const {ctx,idxSandbox:env,graph:g,wandActions:ui}=await bootHarness({chat,withBridge:false});
    Object.assign(ctx,{name1:user,user_avatar:'a.png',async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{includeTags:'ta_zh',autoHideCoveredFloors:false});
    let requests=0;
    Object.assign(env,{LongTermEpistemicGraph:Graph,structuredClone,refreshMemoryPanel(){},
        generateSummary:async()=>{requests++;return JSON.stringify({items:[
            {source:0,participants:[],facts:[{id:'a',content:quote,quote,entities:['user']}],grants:[]}
        ]});}});
    await env.startBackfill('gap');
    assert.equal(requests,1);
    assert.equal(g.getStructuredNpcProfile(g.activePersonaId).fields.role,'渡口主管');
    assert.equal(g.isCoveredFloor(1,chat[1],chat),false);
    const preview=await ui.previewBackfill('gap');
    assert.deepEqual([...preview.profileOnlyFloors],[1]);
    assert.equal(requests,1);
    const copy=new Graph();
    await importGraphJson(exportGraphJson(g),copy);
    assert.equal(copy.getStructuredNpcProfile(copy.activePersonaId).fields.role,'渡口主管');
    assert.equal(copy.knowledgeEdges.get(copy.activePersonaId)?.size||0,0);
});

test('旧档同楼身份明确时修复错链，主角记录迁入统一矩阵且不进旁白',async()=>{
    const {put,ctx,g,id,card}=await world();
    const a=await put('林舟左手腕扭伤。',actor());
    Object.assign(ctx,{name1:'陆离',user_avatar:'b.png'});
    const b=await put('陆离左手腕扭伤。',actor());
    g.grantPersonaKnowledge(id,a.id,{sourceType:'ACTOR',learnedAtMsg:1});
    const data=JSON.parse(JSON.stringify(g.serialize()));
    delete data.roleSchema;
    for(const [,f] of data.facts){
        delete f.roleChange; delete f.personaAction;
        if(f.id===a.id) f.supersededBy=b.id;
        if(f.id===b.id) f.supersedesFactId=a.id;
    }
    g.deserialize(data);
    assert.equal(card().profile.health,'左手腕扭伤');
    assert.ok(!g.facts.get(a.id).supersededBy && !g.facts.get(b.id).supersedesFactId);
    assert.equal(g.listNarratorCandidates().length,0);
    assert.equal(g.knowledgeEdges.get(id).size,1);
    assert.equal(g.knowledgeView({maxFloor:3}).page(40).npcs[0].id,g.activePersonaId);
});

test('同一主角切换候选恢复人工字段和事实，已编辑的证据不可重用',async()=>{
    const {put,g,id,card}=await world();
    await put('林舟左手腕扭伤。',actor());
    assert.ok(g.updateNpcProfile(id,{role:'站长'},{floor:1,source:'manual',recordRevision:true})?.changed);
    g.switchSwipeBranch(1,0,1);
    assert.equal(card().profile.role,'');
    assert.equal(card().profile.health,'');
    g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.ok(g.switchSwipeBranch(1,1,0));
    assert.equal(card().profile.role,'站长');
    assert.equal(card().profile.health,'左手腕扭伤');
});

test('重评不恢复手动清掉的单项反馈，原楼重生成时撤回剩余贡献',async()=>{
    const g=new Graph(), ids=['a','b'];
    await g.ingestEvent({event:{id:'e',messageId:0,participants:[npc]},facts:ids.map(id=>({id,content:id+'信件。'})),
        epistemicGrants:ids.map(factId=>({factId,npcId:npc,sourceType:'ACTOR'}))},{skipEmbedding:true});
    const score=mark=>{
        const proposal=g.stageJudgeFeedback(JSON.stringify(['attempt','branch','reply']),
            {floor:2,ts:10,aiEval:{itemMarks:{a:'noise',b:mark},missedCandidates:[]}},
            {targets:new Map(ids.map(id=>[id,{npc,id}]))});
        if(proposal) g.deserialize(structuredClone(proposal.staged.serialize()));
    };
    const noise=()=>ids.map(id=>g.knowledgeEdges.get(npc).get(id).noiseCount||0);
    score('noise');
    assert.deepEqual(noise(),[1,1]);
    g.clearEdgeFeedback(npc,'a');
    g.deserialize(structuredClone(g.serialize()));
    score('hit'); assert.deepEqual(noise(),[0,0]);
    score('noise'); assert.deepEqual(noise(),[0,1]);
    g.discardVerifiedRecallsAt(2,'attempt'); assert.deepEqual(noise(),[0,1]);
    g.discardVerifiedRecallsAt(2,'new'); assert.deepEqual(noise(),[0,0]);
});

test('不采用计划、误称、拜访对象及交接方向相反的状态',async()=>{
    const {put,card}=await world();
    for(const text of ['你试着接任渡口主管。','你被误叫作渡口主管。','林舟拜访渡口主管。','林舟不是渡口主管。'])
        await put(text,actor('user','渡口主管','职业'));
    assert.equal(card().profile.role,'');
    await put('林舟把钥匙交给沈星。',actor('钥匙','user','持有人'));
    assert.equal(card().profile.items,'');
    await put('沈星把钥匙交给林舟。',actor('钥匙','user','持有人'));
    assert.match(card().profile.items,/钥匙/);
    await put('林舟把另一把钥匙交给沈星。',actor('钥匙',npc,'持有人'));
    assert.match(card().profile.items,/钥匙/);
});

test('档案连续核对进度不能跳过缺楼，最近的字段变化仍可查',async()=>{
    const {g,chat,put,card}=await world();
    await put('林舟左手腕扭伤。',actor());
    assert.equal(replyStatus(reviewRealtime(g,chat,buildFloorCoverageIndex(g),{includeTags:'ta_zh'}),1),'completed');
    chat.push(player(),reply('<ta_zh>渡船尚未抵达。</ta_zh>'));
    await put('林舟正式接任渡口主管。',actor('user','渡口主管','职业'));
    const branch=reviewRealtime(g,chat,buildFloorCoverageIndex(g),{includeTags:'ta_zh'});
    assert.equal(replyStatus(branch,1),'completed');
    assert.notEqual(replyStatus(branch,3),'completed');
    assert.equal(card().hist.changes[0].floor,5);
    assert.equal(card().profile.role,'渡口主管');
});

test('旧预设的主角授权并入统一 grants 列表且不改写原对象，同批有效 NPC 授权保留',async()=>{
    const {mergeTurnResponses}=await import('../turn_chunks.js');
    const {g:graph}=await world();
    const old={npcId:'user',factId:'a',sourceType:'ACTOR'};
    const p={present:[],userPresent:[],facts:[],grants:[old],personaGrants:[old]};
    const read=payload=>mergeTurnResponses([{payload}],{graph});
    const isolated=read(p);
    assert.notEqual(isolated.noNewFacts,true);
    assert.equal(isolated.personaGrants,undefined);
    assert.ok(isolated.grants.length>=1);
    const allowed={...old,npcId:npc};
    const both=read({...p,facts:[{id:'a',content:'沈星接过信件。'}],grants:[old,allowed]});
    assert.ok(both.grants.some(g=>g.npcId===npc));
    assert.ok(both.grants.some(g=>g.npcId==='user'));
    assert.equal(both.facts.length,1);
    assert.equal(p.grants.length,1);
});
