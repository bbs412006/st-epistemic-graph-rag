import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';
import {createMemoryLogStore} from '../memory_logs.js';
import {explicitUserAttitude} from '../persona_link.js';
import {buildFloorCoverageIndex, floorStamp} from '../backfill.js';
import {buildSilentTurnExtractionMessages,parseSilentTurnDeltaResponse} from '../lore_profile_sync.js';

const user = '林舟', npc = '沈星', claim = '林舟亲眼看见沈星藏起信封。', content = '沈星藏起信封。';
const attitude = '沈星对林舟保持警惕。';
const assistant = mes => ({name:npc,is_user:false,mes,swipe_id:0});
const player = mes => ({name:user,is_user:true,mes,force_avatar:'lin.png'});
const mark = (prose,d) => '<ta_zh>'+prose+'</ta_zh><ta_graph_delta>'+JSON.stringify(d)+'</ta_graph_delta>';
const delta = () => ({
    present:[user,npc,'{user}'],trackedNpcs:[npc,user,'玩家'],userPresent:[npc,user],
    facts:[{id:'a',content}], grants:[{npcId:npc,factId:'a',sourceType:'ACTOR'}],
    personaGrants:[{factId:'a',sourceType:'WITNESS',quote:claim}],
    relations:[{from:npc,to:'{{user}}',stance:'警惕',evidence:attitude,note:'林舟问过名册'},
        {from:'user',to:npc,stance:'信任',trust:'凭空编造',evidence:'我信任沈星。'}],
    commitments:[{action:'add',content:'明天到渡口',knowers:['user',npc],withNpcs:['{user}']}]
});
async function setup(text='我信任沈星。'){
    const chat=[player(text),assistant('')];
    const {ctx,graph:g,idxSandbox:env,wandActions:a,handlers}=await bootHarness({chat});
    Object.assign(ctx,{async saveMetadata(){},name1:user,user_avatar:'lin.png',powerUserSettings:{persona_description:'主角私有说明'}});
    g.registerNpc(npc);
    const id=a.inspectRelations().centerId;
    const ingest=async(mes,at=1)=>{
        ctx.chat[at].mes=mes;
        const report={};
        assert.ok(await env.parseAndApplyGraphMarkup(mes,at,g,{rawChat:ctx.chat,stamp:floorStamp(ctx.chat[at]),report}));
        return report;
    };
    return {ctx,g,env,a,id,ingest,handlers};
}
test('同一事实同时保留主角与 NPC 授权、双向关系与主角首列矩阵',async()=>{
    const {a,g,id,ingest}=await setup();
    const source=mark(claim+attitude,delta());
    const report=await ingest(source);
    assert.equal(report.relationUpdatedCount,2);
    await ingest(source);
    assert.deepEqual([...g.npcs.keys()].sort(),[id,npc].sort());
    assert.deepEqual([...g.messagePresence.get(1)].sort(),[id,npc].sort());
    assert.equal(g.facts.size,1);
    assert.equal(g.commitments.size,1);
    const card=a.inspectPersona();
    assert.equal(card.name,'林舟');
    assert.equal(card.description,'主角私有说明');
    assert.equal(card.memories.length,1);
    assert.equal(card.commitments.length,1);
    assert.equal(card.relations[0].stance,'信任');
    assert.notEqual(card.relations[0].trust,'凭空编造');
    assert.equal(a.inspectRelations().relations.length,2);
    assert.equal(a.inspectRelations().people.find(person=>person.id===id).name, user);
    assert.equal(a.inspectRelations({asOf:1}).people.find(person=>person.id===id).name, user);
    assert.equal(a.inspectNpc(npc).relations[0].target,id);
    const first=a.inspectMatrix();
    assert.equal(first.npcs[0].id,id);
    assert.equal(first.npcs[0].isProtagonist,true);
    assert.equal(first.facts[0].cells[id].sourceType,'WITNESS');
    assert.equal(first.facts[0].cells[npc].sourceType,'ACTOR');
    assert.equal(a.inspectRelations({asOf:0}).relations.length,0);
    const out=g.getPromptRelationsAtFloor(npc,1);
    assert.equal(out[user].stance,'警惕');
    assert.equal(out[user].note,'','无依据的备注不能借已核实的态度进入提示');
    assert.doesNotMatch(JSON.stringify(out),/@user:|我信任沈星|私有说明|凭空编造/);
    assert.equal(g.knowledgeEdges.has(id),true);
});
test('未给证据、AI 代写、重复在场和无引文秘密 ACTOR 均不自动授予主角',async()=>{
    const {g,a,id,ingest}=await setup('我走开。');
    const d=delta();
    d.grants=[{npcId:'user',sourceType:'ACTOR',factId:'a'}];
    await ingest(mark('沈星藏起信封。林舟在场。',d));
    assert.equal(a.inspectPersona().memories.length,0);
    assert.equal(g.getNpcRelations(id).length,0);
    assert.equal(g.getNpcRelations(npc).length,0,'正文没有警惕的依据，也不能写入 NPC 对主角的看法');
    assert.equal(g.knowledgeEdges.get(id).size,0);
    assert.equal(buildFloorCoverageIndex(g).usableEvents.size,0);
    delete d.personaGrants;
    d.grants=[];
    await ingest(mark('沈星藏起信封。林舟在场。',d));
    assert.equal(a.inspectPersona().memories.length,0);
    await ingest(mark(claim,d));
    assert.equal(a.inspectPersona().memories.length,1);
});
test('主角主动关系要求用户自己的明确陈述，限定目标、方向和否定语义',()=>{
    const check=(line,stance='信任',evidence=line)=>explicitUserAttitude({stance,evidence},npc,{name:user},line);
    for (const good of ['我信任沈星。','我已经信任沈星！','“我信任沈星。”','林舟信任沈星']) assert.equal(check(good)?.stance,'信任',good);
    assert.equal(check('我不信任沈星。','不信任')?.stance,'不信任');
    assert.equal(check('我对沈星很警惕。','警惕')?.stance,'警惕');
    for(const bad of ['我不信任沈星。','我信任沈星？','如果我信任沈星','我信任陆离，沈星呢？','我假装信任沈星','沈星问我信任沈星吗','我只是听说他信任沈星','我对沈星并不信任']){
        assert.equal(check(bad),null,bad);
    }
    assert.equal(check('乔雨说：“我信任沈星。”','信任','我信任沈星。'),null);
    assert.equal(check('我信任沈星吗？','信任','我信任沈星'),null);
});
test('图和档案按楼回看、拒绝已过期的编辑、删除方向和分支隔离',async()=>{
    const {a,ctx,g,id,ingest}=await setup();
    const original=mark(claim+attitude,delta());
    await ingest(original);
    const prior=a.inspectRelations();
    ctx.chat.push(player('我回去了。'));
    assert.equal(await a.saveNpcRelation(npc,id,{stance:'过期'},prior.stamp),false);
    assert.equal(await a.saveNpcRelation(npc,id,{stance:'疑惑'},a.inspectRelations().stamp),true);
    assert.equal(a.inspectRelations({asOf:1}).relations.find(r=>r.from===npc).stance,'警惕');
    assert.equal(g.getPromptRelationsAtFloor(npc,2)[user].stance,'疑惑');
    assert.equal(a.inspectNpc(npc).relations[0].stance,'疑惑');
    assert.equal(a.getLogs().entries.find(e=>e.opType==='relation').title, '主观关系 · 沈星 → 林舟');
    assert.equal(await a.deleteNpcRelation(npc,id,a.inspectRelations().stamp),true);
    assert.equal(a.inspectRelations().relations.length,1);
    assert.equal(a.inspectRelations().relations[0].from,id);
    g.rollbackFloor(2);
    assert.equal(a.inspectNpc(npc).relations[0].stance,'警惕');
    const current=a.inspectRelations();
    ctx.user_avatar='other.png';
    assert.equal(await a.deleteNpcRelation(npc,id,current.stamp),false);
    assert.notEqual(a.inspectPersona().id,id);
    assert.equal(a.inspectPersona().memories.length,0);
    assert.equal(a.inspectNpc(npc).relations.length,0);
    assert.equal(a.inspectRelations({asOf:1}).centerId,id);
    assert.equal(a.inspectMatrix(40,{asOf:1}).npcs[0].id,id);
    assert.equal(a.inspectMatrix(40).npcs[0].id,a.inspectPersona().id);
    assert.equal(a.inspectRelations().relations.length,0);
});
test('多段续写局部编号重复，拒绝跨段引用，单独撤回听传保留原始事件',async()=>{
    const {a,g,ctx,id,ingest}=await setup();
    const first=delta(),second={facts:[{id:'a',content:'陆离拨动了钟表铺的钟。'}],
        present:['陆离','唐筝'],grants:[{npcId:'唐筝',factId:'a',sourceType:'WITNESS'}],
        personaGrants:[{factId:'a',sourceType:'WITNESS',quote:claim}]};
    await ingest(mark(claim,first)+mark('陆离拨动了钟表铺的钟。',second));
    assert.equal(g.facts.size,2);
    assert.equal(a.inspectPersona().memories.length,1);
    const clock=[...g.facts.values()].find(f=>f.content.includes('钟'));
    assert.ok(!g.personaEvidenceAt(id,clock.id));
    const quote='唐筝告诉林舟，钟表铺的人动过钟。';
    ctx.chat.push(player('钟怎么了？'),assistant(''));
    const told={present:['唐筝',user],facts:[],grants:[],personaGrants:[{
        factId:clock.shortId,sourceType:'HEARSAY',sourceNpc:'唐筝',quote,distortedContent:'钟表铺的人动过钟'}]};
    await ingest(mark(quote,told),3);
    assert.equal(g.personaEvidenceAt(id,clock.id,2),null);
    assert.equal(g.personaEvidenceAt(id,clock.id,3)?.distortedContent,'钟表铺的人动过钟');
    assert.equal(a.inspectPersona().memories.length,2);
    g.rollbackFloor(3);
    assert.equal(a.inspectPersona().memories.length,1);
    assert.equal(g.facts.size,2);
});
test('静默建图去除主角知情字段，用户身份变化使原请求失效',async()=>{
    const {ctx,env}=await setup();
    const msgs=buildSilentTurnExtractionMessages({personaName:user,userText:'我来找人。',assistantText:claim});
    assert.doesNotMatch(msgs[0].content,/personaGrants/);
    assert.match(msgs[0].content,/facts\[\].state/);
    assert.match(msgs[1].content,/林舟/);
    const d={personaGrants:delta().personaGrants};
    assert.equal(parseSilentTurnDeltaResponse(JSON.stringify(d)),null);
    ctx.chat[1].mes=claim;
    const source=env.silentSource(ctx,1);
    assert.equal(env.silentFailureMatches(ctx,source),true);
    ctx.user_avatar='alt.png';
    assert.equal(env.silentFailureMatches(ctx,source),false);
    ctx.user_avatar='lin.png';
    ctx.chat[0].force_avatar='alt.png';
    assert.equal(env.silentFailureMatches(ctx,source),false);
});
test('没有新事实的回复也能在切换候选后恢复关系，重用候选编号不能误还原',async()=>{
    for (const metadataOnly of [true,false]) {
        const {ctx,g,id,a,env,ingest,handlers}=await setup();
        const original=metadataOnly ? mark('沈星没有开口。',{facts:[],grants:[],present:[npc],
            relations:[{from:npc,to:'user',stance:'犹豫'}]}) : '沈星没有开口。';
        if (metadataOnly) await ingest(original);
        else ctx.chat[1].mes=original;
        env.initFloorSwipeMap(ctx.chat);
        assert.equal(await a.saveNpcRelation(npc,id,{stance:'主动纠正'},a.inspectRelations().stamp),true);
        const swap=async (swipe_id,mes)=>{
            ctx.chat[1]={...assistant(mes),swipe_id};
            await handlers.get('message_swiped')(1);
        };
        await swap(1,'另一个候选。');
        assert.equal(g.getNpcRelations(npc).length,0);
        g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
        await swap(0,original);
        assert.equal(g.getNpcRelations(npc)[0]?.stance,'主动纠正');
        await swap(1,'另一个候选。');
        await swap(0,'候选已重写。');
        assert.equal(g.getNpcRelations(npc).length,0);
        assert.equal(g.facts.size,0);
    }
});
test('主角统一展示记忆计数，支持按分类检索与回滚',async()=>{
    const {g,a,id,ctx}=await setup();
    const facts=[
        {id:'walk',content:'林舟走到渡口。'},
        {id:'key',content:'钥匙还在船上。',isSecret:true},
        {id:'lead',content:'水闸改道。',narrative:{key:'水闸',status:'open',importance:2}},
        {id:'routine',content:'船长今天值班。',narrative:{key:'值班',status:'open',importance:1}},
        {id:'resolved',content:'案子已查清。',narrative:{key:'旧案',status:'resolved',importance:3}},
        {id:'false',content:'今晚渡口关闭。'},
        {id:'guess',content:'渡口可能停船。'},
        {id:'promise',content:'明早归还旧船票。',narrative:{key:'归还',status:'open',importance:3}}
    ];
    await g.ingestEvent({event:{id:'dock',messageId:1,participants:[npc]},facts,
        epistemicGrants:facts.map(f=>({npcId:npc,factId:f.id,sourceType:'ACTOR'}))});
    for(const fact of facts){
        const edge=fact.id==='false'?{sourceType:'RUMOR_FALSE',sourceNpc:npc,distortedContent:'今晚照常开船。'}:
            fact.id==='guess'?{sourceType:'INFERRED',basisFactIds:['walk'],distortedContent:'也许船开走了。'}:
            {sourceType:'WITNESS'};
        assert.ok(g.grantPersonaKnowledge(id,fact.id,{...edge,learnedAtMsg:1}));
    }
    const promise=g.addCommitment({content:facts.at(-1).content,knowers:[id],createdAtMsg:1});
    const highlights=()=>a.inspectPersona({specialOnly:true});
    const count=()=>a.getState().inspector.persona.memoryCount;
    assert.equal(count(),8);
    const profile=highlights();
    assert.deepEqual(new Set(profile.memories.map(m=>m.kind)),new Set(['秘密','重要线索','误信','推断']));
    assert.equal(profile.commitments.length,1);
    assert.equal(profile.memories.find(m=>m.factId==='false').content,'今晚照常开船。');
    assert.equal(a.inspectPersona().memories.length,8);
    assert.equal(a.inspectKnowledge(id,'walk').cell.sourceType,'WITNESS');
    assert.deepEqual(a.inspectKnowledge(id,'guess').cell.basisFactIds,['walk']);
    assert.ok(g.resolveCommitment(promise.id,{status:'fulfilled',floor:2}));
    assert.equal(count(),8);
    assert.equal(highlights().commitments.length,0);
    ctx.powerUserSettings.persona_description='新设定';
    assert.equal(highlights().description,'新设定');
    g.rollbackFloor(1);
    assert.equal(count(),0);
    assert.equal(highlights().memories.length,0);
});

test('旧版生成的关系和约定标题只显示名字，不改写正文、用户备注或原始日志',()=>{
    const rows = [
        {id:'r',kind:'op',opType:'relation',title:'主观关系 · 林舟（user） → 沈星',summary:'原话：林舟（user）'},
        {id:'s',kind:'op',opType:'relation',title:'主观关系 · 沈星 → 林舟(user)'},
        {id:'c',kind:'op',opType:'commitment',title:'新增约定/伏笔 · 林舟（user）、沈星'},
        {id:'o',kind:'op',opType:'other',title:'原文（user）'},
        {id:'log',kind:'recall',title:'原始召回（user）',replyExcerpt:'林舟（user）'}
    ];
    const storage={getItem:()=>JSON.stringify(rows), setItem:()=>assert.fail('display must not write to storage')};
    const logs=createMemoryLogStore({storage});
    const shown=logs.getLogs('old');
    assert.deepEqual(shown.map(e=>e.title),['主观关系 · 林舟 → 沈星','主观关系 · 沈星 → 林舟','新增约定/伏笔 · 林舟、沈星','原文（user）','原始召回（user）']);
    assert.equal(shown[0].summary,rows[0].summary);
    assert.equal(shown[4].replyExcerpt,rows[4].replyExcerpt);
    assert.equal(logs.getEntry('old','c').title,shown[2].title);
});
