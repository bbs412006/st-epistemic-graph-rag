import assert from 'node:assert/strict';
import test from 'node:test';
import {
    applyBackfillPersonaGrants, backfillPersonaHint, buildFloorCoverageIndex, completeBackfillUnit,
    decodeBatch, floorStamp, mergeBackfillItem, planSources, supportedPersonaGrant,
} from '../backfill.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { historyOf } from '../knowledge_history.js';
import { bootHarness } from './host_fixture.mjs';

const player = { name: '林舟', aliases: ['小林'] };
const action = '沈星藏起信封。';
const witness = '林舟亲眼看见沈星藏起信封。';
const report = '唐筝告诉林舟，钟表铺的人动过钟。';
const clock = '陆离拨动了钟表铺的钟。';
const heard = { sourceType:'HEARSAY', sourceNpc:'唐筝', distortedContent:'钟表铺的人动过钟', quote:report };
const row = mes => ({ name:'旁白', mes });
const user = (name, mes, avatar) => ({ name, mes, force_avatar:avatar, is_user:true });
const grant = (quote = witness) => ({ factId:'a', sourceType:'WITNESS', quote });
const fact = (content = action) => ({ id:'a', content, quote:content });
const batchItem = (extra = {}) => ({ participants:[], facts:[fact()], grants:[], personaGrants:[grant()], ...extra });

function setup(chat, current = '林舟', avatar = 'lin.png') {
    const graph = new LongTermEpistemicGraph();
    const persona = graph.bindPersona({ name1: current, user_avatar:avatar, chat });
    const sources = planSources({ chat }, '', null);
    const book = {
        refs:chat.map((r,i)=>[i,floorStamp(r)]), key:'eg-backfill:["book","book","part",0]:0',
        book:'book', text:chat.map(m=>m.mes).join('\n'), stamp:'archive',
    };
    const decode = (item, source=sources[0]) =>
        decodeBatch(JSON.stringify(item), [source], { chat, graph })[0];
    const fill = async (raw, source) => {
        const item = decode(raw, source);
        item.event.backfill.usable = true;
        const merged = mergeBackfillItem(graph, item, chat);
        assert.deepEqual(await graph.ingestEvent(merged), []);
        applyBackfillPersonaGrants(graph, merged);
        graph.rebuildDerivedIndexes();
        return merged;
    };
    return { graph, persona, sources, book, decode, fill };
}

test('显式获知需要正文、正确的主语与对应内容，不能借人物在场、引语、心理或旁白授权', () => {
    const supports = (g, prose=g.quote, f={content:action}, owner=player) => supportedPersonaGrant(owner,g,prose,f);
    assert.ok(supports(grant()));
    assert.ok(supports(grant('小林看到沈星藏起信封。')));
    assert.ok(supports(grant('你目睹沈星藏起信封。')));
    assert.ok(supports({sourceType:'ACTOR',quote:'你把钥匙交给沈星。'},undefined,{content:'林舟把钥匙交给沈星。'}));
    assert.ok(supports(heard,report,{content:clock}));
    assert.ok(supports({...heard,sourceType:'RUMOR_FALSE'},report,{content:clock}));
    assert.ok(supports({...grant(),noticedCue:'亲眼看见'},witness,{content:action,subtle:true}));
    assert.equal(supports(grant(),witness,{content:action,subtle:true}),false);
    assert.equal(supports({...grant(),distortedContent:'凭空补写的版本'}),false);
    assert.equal(supports({...grant(),noticedCue:'没有见到的细节'}),false);
    assert.equal(supports(grant('林舟看见信封。')),false);
    assert.equal(supports(grant('我看到了沈星藏起信封。'),undefined,undefined,{...player,userInput:true}),true);
    for(const q of ['林舟看见了沈星。','林舟只是站在一旁，沈星藏起信封。','林舟在场。沈星藏起信封。',
        '林舟没有看见沈星藏起信封。','林舟听到乔雨说沈星藏起信封。','林舟看见沈星离开，沈星藏起信封。',
        '沈星听见林舟说自己藏起信封。','林舟看见沈星藏起信封了吗？','我看见沈星藏起信封。','林舟亲眼看见了时钟。'])
        assert.equal(supports(grant(q)),false,q);
    for (const text of ['如果'+witness, '唐筝说：“'+witness+'”','<ta_npc_inner>'+witness+'</ta_npc_inner>',
        '沈星把信封藏进书里。','[ta_record]'+witness+'[/ta_record]','<ta_plan>'+witness,'<ta_record>'+witness+'</ta_record>'])
        assert.equal(supports(grant(),text),false,text);
    for (const patch of [{sourceNpc:'陆离'}, {distortedContent:'陆离动过钟'}, {quote:'林舟告诉唐筝，钟表铺的人动过钟。'},
        {quote:'唐筝没有告诉林舟，钟表铺的人动过钟。'}, {quote:'唐筝告诉林舟天气不错。沈星说，钟表铺的人动过钟。'}])
        assert.equal(supports({...heard,...patch},undefined,{content:clock}),false);
    const reasoning = {sourceType:'INFERRED',quote:'林舟推断沈星藏起信封。',distortedContent:'沈星藏起信封',basisFactIds:['b']};
    assert.equal(supports(reasoning),true);
    assert.equal(supports({...reasoning,basisFactIds:[]}),false);
    assert.equal(supports({...reasoning,distortedContent:''}),false);
    // 同一连续目击场景下的无主语连动分句可获知，但离场、时移、转折或换主语仍拒绝
    const clueFact = {content:'沈星发现渡船名册第7页背面少了红漆印章'};
    assert.equal(supports(grant('林舟亲眼看见沈星翻开案头旧簿，皱眉发现渡船名册第7页背面少了红漆印章。'),undefined,clueFact),true);
    assert.equal(supports(grant('林舟看见沈星打开暗格，顺手藏起信封。')),true);
    for (const q of [
        '林舟看见沈星低头，沈星藏起信封。',
        '林舟看见沈星离开，把信封藏进砖下。',
        '林舟看见沈星站在窗边，随后把信封藏进砖下。',
        '林舟看见沈星站在窗边，陆离藏起信封。'
    ]) {
        const f = q.includes('陆离') ? {content:'陆离藏起信封。'} : {content:action};
        assert.equal(supports(grant(q),undefined,f),false,q);
    }
});

test('同源复用实时事实，旧 NPC 授权、别名和出场不能为主角开第二份档案', async () => {
    const chat=[row(witness)];
    const { graph, persona, sources, fill }=setup(chat);
    assert.match(backfillPersonaHint(graph, sources),/林舟.*personaGrants/);
    assert.equal(backfillPersonaHint(new LongTermEpistemicGraph(),sources),'');
    await graph.ingestEvent({event:{id:'live',messageId:0,participants:['沈星'],floorStamp:floorStamp(chat[0])},
        facts:[{id:'live-id',content:action}]});
    const raw = batchItem({participants:['林舟','沈星'],trackedNpcs:['林舟','沈星'],aliases:{'沈星':['林舟']},
        grants:[{...grant(),npcId:'林舟'}],personaGrants:[{...grant(),learnedAtMsg:99,personaId:'other'}]});
    for (let pass=0;pass<2;pass++) {
        const merged=await fill(raw);
        assert.deepEqual(merged.facts,[]);
        assert.deepEqual(merged.event.participants,['沈星']);
        assert.deepEqual(merged.epistemicGrants,[]);
        assert.equal(merged.personaGrants[0].factId,'live-id');
        assert.equal(merged.personaGrants[0].personaId,persona.id);
    }
    assert.equal(graph.facts.size,1);
    assert.equal(graph.npcs.has('林舟'),false);
    assert.equal(graph.personaEvidenceAt(persona.id,'live-id').learnedAtMsg,0);
    assert.equal(historyOf(persona.knowledge.get('live-id')).length,1);
    assert.equal(buildFloorCoverageIndex(graph).usableEvents.size,0);
    assert.equal(completeBackfillUnit(graph,sources[0]),false);
    assert.equal(graph.personaKnowledgeAt(persona.id).size,1);
});

test('仅主角知情的回填不会替 NPC 的归档建立覆盖凭证，旧预设没有字段就保持未知', async()=>{
    const {graph, persona, sources, fill, decode}=setup([row(witness)]);
    const old = batchItem({personaGrants:undefined, userPresent:['林舟'], participants:['林舟']});
    assert.equal(decode(old).personaGrants,undefined);
    assert.equal(decode(batchItem(),{...sources[0],swipe:1}).personaGrants,undefined);
    const merged=await fill(batchItem());
    assert.equal(merged.facts.length,1);
    assert.equal(graph.personaKnowledgeAt(persona.id).size,1);
    assert.equal(completeBackfillUnit(graph,sources[0]),false);
    const withNpc=batchItem({participants:['沈星'],grants:[{sourceType:'ACTOR',npcId:'沈星',factId:'a',quote:action}]});
    await fill(withNpc);
    assert.equal(completeBackfillUnit(graph,sources[0]),true);
    assert.equal(graph.facts.size,1);
});

test('归档逐字定位获知楼，时间与说法独立，跨楼重复或已改原文不推断归属',async()=>{
    const chat=[row(clock),row(report),row('窗外开始下雨。')];
    const {graph,persona,book,fill,decode}=setup(chat);
    const raw=batchItem({facts:[fact(clock)],personaGrants:[{factId:'a',...heard}]});
    const merged=await fill(raw,book);
    const id=merged.facts[0].id;
    assert.equal(graph.facts.get(id).messageId,0);
    assert.equal(graph.personaEvidenceAt(persona.id,id,0),null);
    assert.equal(graph.personaEvidenceAt(persona.id,id,1).distortedContent,heard.distortedContent);
    const again=setup([row(clock),row(report),row(report)]);
    assert.equal(again.decode(raw,again.book).personaGrants,undefined);
    chat[1].mes='唐筝没说话。';
    assert.equal(decode(raw,book).personaGrants,undefined);
});

test('严格按来源楼的 Persona 绑定，跨身份归档、提交前切换绑定均不自动授权', async()=>{
    const chat=[user('林舟','我看见沈星藏起信封。','lin.png'),user('林安','我看见沈星藏起信封。','an.png')];
    const { graph, persona, decode, book, sources, fill }=setup(chat,'林安','an.png');
    const raw=batchItem({personaGrants:[grant(chat[0].mes)]});
    const first=graph.personaIdAtFloor(0);
    assert.notEqual(persona.id,first);
    assert.equal(backfillPersonaHint(graph,[book]),'');
    assert.equal(decode(raw,book).personaGrants,undefined);
    assert.equal(sources.length,0,'用户输入不再产生独立回填任务');
    // Older receipts can still mention a user row and must keep the
    // floor-specific identity checks even after the planner stops sending it.
    const legacy={key:'eg-backfill:["chat",0]:0',partIndex:0,text:'林舟：'+chat[0].mes,
        refs:[[0,floorStamp(chat[0])]],stamp:'legacy',book:''};
    const merged=await fill(raw,legacy);
    assert.equal(graph.personaKnowledgeAt(first).size,1);
    assert.equal(graph.personaKnowledgeAt(persona.id).size,0);
    graph.personaFloors.set(0,persona.id);
    assert.equal(applyBackfillPersonaGrants(graph,merged),0);
    assert.equal(graph.personaKnowledgeAt(persona.id).size,0);
    graph.personaFloors.set(0,null);
    assert.equal(decode(raw,legacy).personaGrants,undefined);
});

test('同一来源的推断依据编号随复用事实重映射，不允许缺失、自引用或无证据推断',async()=>{
    const clue='林舟发现书里有夹层。', deduction='林舟推断沈星藏起信封。';
    const chat=[row(clue+deduction+action)];
    const { graph, persona, fill }=setup(chat);
    await graph.ingestEvent({event:{id:'live',messageId:0,participants:[],floorStamp:floorStamp(chat[0])},
        facts:[{id:'old',content:'书里有夹层。'}]});
    const inferred={factId:'a',quote:deduction,sourceType:'INFERRED',distortedContent:'沈星藏起信封'};
    const merged=await fill(batchItem({
        facts:[fact(),{id:'b',content:'书里有夹层。',quote:clue}],
        personaGrants:[{...inferred,basisFactIds:['b']},{...inferred,basisFactIds:['z']},
            {...inferred,basisFactIds:['a']},{...grant(clue),factId:'b'}],
    }));
    assert.equal(merged.personaGrants.length,2);
    const edge=graph.personaEvidenceAt(persona.id,merged.facts[0].id);
    assert.deepEqual(edge.basisFactIds,['old']);
    assert.equal(edge.distortedContent,'沈星藏起信封');
});

test('正式回填动作复用同次提取并在中途切换 Persona 时放弃整个未提交批次',async()=>{
    const {ctx,idxSandbox,graph}=await bootHarness({chat:[user('林舟','','lin.png'),row(witness)],withBridge:false});
    Object.assign(ctx,{name1:'林舟',user_avatar:'lin.png',saveMetadata:async()=>{},saveChat:async()=>{}});
    // Use an independent graph for each staged write, as in the extension.
    const prompts=[];
    Object.assign(idxSandbox,{LongTermEpistemicGraph,structuredClone,refreshMemoryPanel:()=>{},
        console:{...console,error:()=>{},warn:()=>{},log:()=>{}},
        generateSummary:async (_, {prompt})=>{
            prompts.push(prompt);
            if (prompts.length===1) ctx.user_avatar='other.png';
            return JSON.stringify({items:[batchItem({source:0,participants:['林舟','沈星'],
                grants:[{sourceType:'ACTOR',npcId:'沈星',factId:'a',quote:witness}]})]});
        }});
    await assert.rejects(idxSandbox.startBackfill('gap'), /主角身份已变化/);
    assert.equal(graph.facts.size,0);
    assert.equal(graph.personaKnowledgeAt().size,0);
    ctx.user_avatar='lin.png';
    assert.equal((await idxSandbox.startBackfill('gap')).completed,1);
    assert.equal(prompts.length,2);
    assert.match(prompts[1],/林舟.*personaGrants/);
    assert.equal(graph.facts.size,1);
    assert.equal(graph.personaKnowledgeAt().size,1);
    assert.deepEqual([...graph.npcs.keys()],['沈星']);
});
