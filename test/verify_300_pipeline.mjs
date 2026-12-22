import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { decodeBatch, mergeBackfillItem, rawPartProse, floorStamp } from '../backfill.js';
import { mergeTurnResponses } from '../turn_chunks.js';
import * as lore from '../lore_profile_sync.js';

const a='沈星', b='陆离', c='唐宁';
const give='沈星把蓝色信封交给陆离。', goal='沈星决定找回信件。', belief='沈星以为唐宁还不知道蓝色信封的事。';
const stance='沈星信任陆离。';
const prose=give+goal+belief+stance;
const packet=()=>({
    present:[a,b,c],trackedNpcs:[a,b,c],userPresent:[],
    facts:[{id:'a',content:give,quote:give}],
    grants:[a,b].map(npcId=>({npcId,factId:'a',quote:give,sourceType:'ACTOR'})),
    roleStates:[{npcId:a,kind:'goal',content:goal}],
    beliefs:[{npcId:a,targetNpcId:c,factId:'a',stance:'unaware',evidence:belief}],
    relations:[{from:a,to:b,stance:'信任',quote:stance,evidence:stance},{from:b,to:a,stance:'敌视',note:'沈星是叛徒'}]
});
const row=(body,delta)=>({is_user:false,name:'雾港纪事',swipe_id:0,
    mes:'<ta_zh>'+body+'</ta_zh>'+(delta?'<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>':'')});
async function replay(mode, {body=prose,data=packet(),enabled=true,raw}={}) {
    const chat=[{is_user:true,name:'林舟',swipe_id:0,mes:'后来呢？'}];
    const h=await bootHarness({chatId:'role-unification',chat,withBridge:false});
    const {ctx,idxSandbox:env,handlers,graph:g,wandActions:ui}=h;
    Object.assign(ctx,{name1:'林舟',characterId:0,name2:'雾港纪事',characters:[{name:'雾港纪事',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',realtimeBuildMode:mode,autoJudgeRecall:false,
        autoSeedProfileFromLore:false,autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},
        summaryApi:{mode:'profile',profileId:'test'},analysisApi:{mode:'tavern'},recallV2:{theoryOfMind:enabled}});
    const calls=[];
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_cfg,req) {
            calls.push(req.prompt);
            if(calls.length>5)throw Error('重复调用');
            const answer=typeof data==='function'?data(req.prompt,calls.length):data;
            if(mode!=='gap') return JSON.stringify(answer);
            const items=Array.isArray(answer)?answer:[answer];
            return JSON.stringify({items:items.map((item,source)=>({source,...item,participants:item.present}))});
        }});
    chat.push(raw || row(body,mode==='inline'?data:null));
    if(mode==='gap'){
        await ui.start('gap');
        await ui.start('gap');
    } else {
        await handlers.get('message_received')(1,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<18;i++){
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env))break;
        }
    }
    return {g,calls,env,chat};
}
for (const mode of ['inline','hybrid','background','gap']) test(mode+' 心境、知情判断和有据关系沿同一来源写入并回滚',async()=>{
    const {g,calls}=await replay(mode);
    assert.equal(g.facts.size,1);
    assert.equal(calls.length,mode==='inline'?0:1);
    const f=[...g.facts.values()][0];
    const copy=new Graph();copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    for (const world of [g,copy]){
        assert.equal(world.roleStatesAt(a,1).some(s=>s.content===goal),true);
        assert.equal(world.beliefObservations.length,1);
        assert.equal(world.beliefObservations[0].factId,f.id);
        assert.equal(world.beliefObservations[0].stance,'unaware');
        assert.equal(world.events.get(world.beliefObservations[0].sceneId)?.messageId,1);
        assert.equal(world.beliefsFor(a,f.id,1).length,1);
        assert.equal(world.knowledgeAt(c,f.id),null);
        assert.equal(world.getNpcRelations(a)[0]?.stance,'信任');
        assert.deepEqual(world.getNpcRelations(b),[]);
    }
    copy.rollbackFloor(1);
    assert.deepEqual(copy.roleStatesAt(a,1),[]);
    assert.deepEqual(copy.beliefObservations,[]);
    assert.deepEqual(copy.getNpcRelations(a),[]);
});
for(const mode of ['hybrid','gap']) test(mode+' 禁用他人知情判断不留记录，标签外的心境不写入',async()=>{
    const raw=row(give+belief);raw.mes+='<ta_record>'+goal+stance+'</ta_record>';
    const {g}=await replay(mode,{raw,enabled:false});
    assert.equal(g.facts.size,1);
    assert.equal(g.beliefObservations.length,0);
    assert.deepEqual(g.roleStatesAt(a,1),[]);
    assert.deepEqual(g.getNpcRelations(a),[]);
});
test('后台分片重新映射判断、关系和授权引用，不串入邻段的人或证据',()=>{
    const second=JSON.parse(JSON.stringify(packet()).replaceAll('蓝色','绿色'));
    const parts=[{assistantText:prose,payload:packet()},{assistantText:prose.replaceAll('蓝色','绿色'),payload:second}];
    for(const {payload} of parts)payload.relations[0].factId='a';
    const merged=mergeTurnResponses(parts);
    assert.deepEqual(merged.beliefs.map(r=>r.factId),merged.facts.map(f=>f.id));
    assert.deepEqual(merged.relations.filter(r=>r.factId).map(r=>r.factId),merged.facts.map(f=>f.id));
    parts[0].assistantText=give;
    parts[1].payload.present=[b,c];
    const wrong=mergeTurnResponses(parts);
    assert.ok(!wrong.beliefs?.length);
    assert.ok(!wrong.roleStates?.length);
});
test('纯后台与智能回填无新事实楼保留心境且不生成知情',async()=>{
    for(const mode of ['background','gap']){
        const data={...packet(),facts:[],grants:[],beliefs:[],relations:[],noNewFacts:true};
        if(mode==='gap') delete data.trackedNpcs;
        const {g}=await replay(mode,{body:goal,data});
        assert.equal(g.roleStatesAt(a,1).length,1,mode);
        assert.equal(g.facts.size,0);
    }
});
test('来源撤销时一并撤销原文回填判断，归档摘要没有写入资格',async()=>{
    const {g,env}=await replay('gap');
    const event=[...g.events.values()].find(r=>r.backfill);
    assert.ok(event);
    assert.equal(g.beliefObservations.length,1);
    env.retireBackfillEvents(g,new Set([event.id]));
    assert.equal(g.beliefObservations.length,0);
    assert.equal(g.roleStates.length,0);
    assert.deepEqual(g.getNpcRelations(a),[]);
    const chat=[row(prose)];
    const unit={key:'archive',book:'book',refs:[[0,floorStamp(chat[0])]],text:prose};
    const decoded=decodeBatch(JSON.stringify(packet()),[unit],{chat,graph:g})[0];
    assert.equal(decoded.beliefs,undefined);
    assert.equal(decoded.roleStates,undefined);
    assert.equal(decoded.relations,undefined);
});
test('再回填已有事实沿用真实旧编号，不使用模型的局部编号',async()=>{
    const g=new Graph(),chat=[row(prose)],stamp=floorStamp(chat[0]);
    await g.ingestEvent({event:{id:'old',messageId:0,participants:[a,b,c],floorStamp:stamp},
        facts:[{id:'old-fact',content:give}],epistemicGrants:[{npcId:a,factId:'old-fact',sourceType:'ACTOR'}]});
    const unit={key:'new',book:'',refs:[[0,stamp]],text:prose};
    const decoded=decodeBatch(JSON.stringify(packet()),[unit],{chat,graph:g})[0];
    const merged=mergeBackfillItem(g,decoded,chat,prose);
    assert.equal(merged.facts.length,0);
    assert.equal(merged.beliefs?.[0].factId,'old-fact');
    // The author panel stores the original together with the edit.
    g.facts.get('old-fact').authorOriginalContent=give;
    g.updateFact('old-fact',{content:'作者改成了另一种信件。'});
    const guarded=mergeBackfillItem(g,decoded,chat,prose);
    assert.equal(guarded.beliefs,undefined);
});
test('跨片的条件句、转述、手动隐藏、旧分支与被改过的原文都不产生角色证据',()=>{
    const sample=row(prose);
    const source={refs:[[0,floorStamp(sample)]],text:prose,swipe:0};
    for(const invalid of [{...sample,swipe_id:1},{...sample,mes:sample.mes+'夜色渐深。'},
        {...sample,extra:{manual_hidden:true}},{...sample,extra:{type:'narrator'}}]){
        assert.equal(rawPartProse(source,invalid,prose),'');
    }
    for(const [start,end] of [['如果',''],['陆离说：“先等等。','”'],['陆离说："先等等。','"']]){
        const body=start+goal+end+give;
        const raw=row(body);
        const later={refs:[[0,floorStamp(raw)]],text:goal+end+give};
        assert.equal(rawPartProse(later,raw,body),give);
        const pieces=[
            {assistantStart:0,assistantText:start,payload:{facts:[],grants:[]}},
            {assistantStart:start.length,assistantText:later.text,payload:packet()}
        ];
        assert.ok(!mergeTurnResponses(pieces,{fullProse:body}).roleStates?.length);
    }
});
test('知情判断拒绝假设、转述、否定与跨句拼接，绝不覆盖同楼手动修改',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'one',messageId:1,participants:[a,b,c]},facts:[{id:'a',content:give}],
        epistemicGrants:[{npcId:a,factId:'a',sourceType:'ACTOR'}]});
    const raw={...packet().beliefs[0],observedAtMsg:1,source:'inline'};
    for(const text of ['假如'+belief,'陆离说：“'+belief+'”','听说，'+belief,'并非'+belief,'陆离说：“让开。'+belief+'”']){
        assert.equal(g.recordBelief(raw,{participants:[a,b,c],text}),false,text);
    }
    const joined='沈星以为信件已被烧毁。唐宁还不知道蓝色信封的事。';
    assert.equal(g.recordBelief({...raw,evidence:joined},{participants:[a,b,c],text:joined}),false);
    assert.ok(g.recordBelief({...raw,source:'manual',stance:'clear'}));
    assert.equal(g.recordBelief(raw,{participants:[a,b,c],text:belief}),false);
    assert.equal(g.beliefObservations[0].stance,'clear');
});
test('真实超长后台消息中同名局部事实 ID 重启，两个判断各自命中对应事实',async()=>{
    const body=prose+'风过。'.repeat(1750)+prose.replaceAll('蓝色','绿色');
    const {g,calls}=await replay('background',{body,data:(_prompt,n)=>n===1?packet():
        JSON.parse(JSON.stringify(packet()).replaceAll('蓝色','绿色'))});
    assert.equal(calls.length,2);
    assert.equal(g.beliefObservations.length,2);
    assert.deepEqual(g.beliefObservations.map(r=>g.facts.get(r.factId)?.content),[give,give.replaceAll('蓝色','绿色')]);
    assert.equal(g.roleStatesAt(a,1).length,1);
});
test('智能回填超过 6000 字时允许后片真凭据，丢弃前片虚报，撤除后片同步失效', async()=>{
    const quiet={facts:[],grants:[],present:[a,b,c],trackedNpcs:[a,b,c],noNewFacts:true,
        roleStates:packet().roleStates,relations:packet().relations};
    const valid=packet();
    valid.relations[0].factId='a';
    const {g,env}=await replay('gap',{body:'雨。'.repeat(3200)+prose,data:prompt=>
        prompt.split(/\nSOURCE \d+\n/).slice(1).map(source=>source.includes(give)?valid:quiet)});
    assert.equal(g.facts.size,1);
    const eventId=[...g.facts.values()][0].eventId;
    assert.equal(g.roleStates.length,1);
    assert.equal(g.roleStates[0].segment,1);
    assert.equal(g.roleStates[0].eventId,eventId);
    assert.equal(g.beliefObservations[0].sceneId,eventId);
    assert.equal(g.getNpcRelations(a)[0]?.stance,'信任');
    env.retireBackfillEvents(g,new Set([eventId]));
    assert.equal(g.beliefObservations.length,0);
    assert.deepEqual(g.roleStatesAt(a,1),[]);
    assert.deepEqual(g.getNpcRelations(a),[]);
});
