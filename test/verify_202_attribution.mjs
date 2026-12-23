import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { npcGrantVerifier, deniedWitnessInSource } from '../npc_evidence.js';
import { assessFloorsRealtimeCoverage, decodeBatch, floorStamp, updateCoverage } from '../backfill.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { bootHarness } from './host_fixture.mjs';

const actor = '唐筝', witness = '沈星', other = '程雪';
const content = '唐筝把红钥匙藏进花盆。';
const secret = { id:'key', content, isSecret:true, quote:content };
const world = { id:'gate', content:'北港即日起全面停航。', entities:['北港'] };
const action = { id:'book', content:'沈星亲手签署了航运协议。' };
const grants = [
    { npcId:actor, factId:'key', sourceType:'ACTOR', quote:content },
    { npcId:witness, factId:'key', sourceType:'WITNESS' }
];
const intro = content+'沈星在长椅上读书。';
const denials = [
    '她全程都没看见'+content, '她对唐筝把红钥匙藏进花盆的事一无所知。',
    '趁她熟睡，唐筝悄悄把红钥匙藏进花盆。', '沈星全程都没看见'+content,
    '沈星对唐筝把红钥匙藏进花盆的事一无所知。'
];
const row = (text, floor=2) => ({ name:'世界卡', mes:'<ta_zh>'+text+'</ta_zh>', is_user:false, swipe_id:0, send_date:String(floor) });
const scene = async (g, facts, epistemicGrants = [], extra = {}) => {
    await g.ingestEvent({
        event:{ id:'event', messageId:2, participants:[actor, witness, other], ...extra },
        facts, epistemicGrants
    }, { skipEmbedding:true });
    return g;
};
const restore = g => {
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return copy;
};

test('同名、代词、整句与截短引文在实时和回填都拦截错误的目击，独立亲历照常可用', async () => {
    const {idxSandbox} = await bootHarness();
    for (const quote of denials) {
        const prose = intro + quote;
        const spec = {present:[actor,witness],participants:[actor,witness],facts:[secret],
            grants:[grants[0],{...grants[1],quote}]};
        for (const part of [quote, prose]) {
            assert.ok(npcGrantVerifier(prose, null, [actor,witness])({...grants[1],quote:part},secret), part);
        }
        assert.ok(deniedWitnessInSource(prose,[witness],content,[actor]), quote);
        const batch = [{key:'bf',text:prose,refs:[[2,'stamp']],stamp:'stamp'}];
        const [decoded] = decodeBatch(JSON.stringify({items:[{...spec,source:0}]}), batch);
        assert.deepEqual(decoded.epistemicGrants.map(g=>g.npcId), [actor]);
        assert.equal(decoded.event.backfill.rejectedFactIds.length, 1);
        const reply = row(prose);
        reply.mes += '<ta_graph_delta>'+JSON.stringify(spec)+'</ta_graph_delta>';
        const g = new LongTermEpistemicGraph();
        await idxSandbox.parseAndApplyGraphMarkup(reply.mes, 2, g, {rawChat:[row('开场'),{is_user:true,mes:'继续'},reply],stamp:floorStamp(reply)});
        const saved = restore(g);
        const [id] = saved.facts.keys();
        assert.ok(saved.knowledgeAt(actor,id), quote);
        assert.ok(!saved.knowledgeAt(witness,id), quote);
        const result = await saved.retrieveContextForNpc({npcId:witness,currentMsgId:12,queryText:'红钥匙在哪里'});
        assert.doesNotMatch(saved.buildEpistemicPrompt({npcId:witness,...result,queryText:'红钥匙'}), /花盆/);
    }
    const seen = '沈星亲眼看见'+content;
    assert.equal(deniedWitnessInSource(intro+denials[0]+seen,[witness],content,[actor]),false);
    assert.equal(npcGrantVerifier(seen+'程雪全程没看见'+content)({...grants[1],quote:seen},secret),'');
});

test('旧档仅纠正原句明确否定的自动目击，同时清理依赖它的转述，后续真实获知仍有效', async () => {
    const g = restore(await scene(new LongTermEpistemicGraph(),[secret],grants));
    assert.ok(g.grantKnowledge({npcId:other, factId:'key', learnedAtMsg:3, sourceType:'HEARSAY',
        sourceNpc:witness, distortedContent:'钥匙在花盆里'}));
    assert.ok(g.knowledgeAt(other,'key'));
    const proof = () => intro+denials[0];
    assert.equal(g.reconcileAttribution(proof).corrected,1);
    assert.ok(!g.knowledgeAt(witness,'key'));
    assert.ok(!g.knowledgeAt(other,'key'));
    assert.ok(g.knowledgeAt(actor,'key'));
    assert.ok(!g.facts.get('key').authorRevoked);
    assert.equal(g.listNarratorCandidates().length,0);
    const saved = restore(g);
    assert.deepEqual(saved.reconcileAttribution(proof), { corrected:0, repaired:0, activated:0 });
    assert.ok(saved.grantKnowledge({npcId:witness, factId:'key', learnedAtMsg:4, sourceType:'HEARSAY',
        sourceNpc:actor, distortedContent:'在花盆里'}));
    assert.equal(saved.knowledgeAt(witness,'key').sourceType,'HEARSAY');
    assert.equal(saved.reconcileAttribution(proof).corrected,0);
    const manual = await scene(new LongTermEpistemicGraph(),[secret],grants.slice(0,1));
    assert.ok(manual.grantManualKnowledge(witness,'key',{sourceType:'WITNESS'}));
    assert.equal(manual.reconcileAttribution(proof).corrected,0);
    assert.ok(manual.knowledgeAt(witness,'key').manual);
    const absent = await scene(new LongTermEpistemicGraph(),[secret],grants);
    assert.equal(absent.reconcileAttribution(()=>'').corrected,0);
    assert.ok(absent.knowledgeAt(witness,'key'));
});

test('世界背景、待核实和未归属动态分开，原楼补亲历和公共变化，排除角色、归档、约定及重复', async () => {
    const facts = [world, action, secret,
        {id:'rain',content:'窗边飘过几滴小雨。'},
        {id:'rainCopy',content:'窗边飘过几滴小雨'},
        {id:'future',content:'如果明天北港宣布长期停航，商船将改道。'},
        {id:'held',content:'程雪收下信件。'},
        {id:'duplicate',content:'程雪收下信件。'},
        {id:'promise',content:'周末去港口。'},
        {id:'thread',content:'有人留下了未署名的字条。',narrative:{key:'paper',status:'open',importance:2}},
        {id:'proposal',content:'沈星可能会收到协议。'}
    ];
    const g = await scene(new LongTermEpistemicGraph(),facts,[{npcId:other,factId:'held',sourceType:'ACTOR'}]);
    g.archiveNpc(other);
    g.commitments.set('trip',{id:'trip',factId:'promise',createdAtMsg:2,content:'周末去港口。'});
    const groups = () => Object.fromEntries(g.listNarratorCandidates().map(x=>[x.id,x.kind]));
    assert.deepEqual(groups(),{gate:'world',book:'review',key:'review',rainCopy:'ordinary',future:'ordinary',proposal:'review'});
    const source = () => facts.map(f=>f.content).join('\n');
    assert.deepEqual(g.reconcileAttribution(source),{corrected:0,repaired:1,activated:0,verified:1});
    assert.equal(g.knowledgeAt(witness,'book').sourceType,'ACTOR');
    assert.equal(groups().book,undefined);
    assert.equal(g.reconcileAttribution(source).repaired,0);
    assert.equal(g.buildNarratorBlock('北港停航',3,900),'');
    g.setNarratorBackground('gate',true);
    assert.match(g.buildNarratorBlock('北港停航',3,900), /北港即日起全面停航/);
    assert.equal(g.buildNarratorBlock('北港',3,900,{visibleFullFloors:new Set([2])}), '');
    assert.equal(await g.buildSceneEpistemicPrompt([],3,'北港',{visibleFullFloors:new Set([2])}), '');
    for (const [query,floor,budget] of [['北港停航',1,900],['北港停航',3,20],['天气',3,900]]) {
        assert.equal(g.buildNarratorBlock(query,floor,budget),'');
    }
    assert.equal(g.buildNarratorBlock('红钥匙小雨',3,900),'');
    g.setNarratorBackground('gate',false);
    const copy = restore(g);
    assert.equal(copy.reconcileAttribution(source).activated,0);
    assert.equal(copy.buildNarratorBlock('北港停航',3,900),'');
    assert.ok(copy.setNarratorBackground('gate',true));
    assert.ok(copy.grantKnowledge({factId:'gate',npcId:witness,sourceType:'ACTOR'}));
    assert.equal(copy.buildNarratorBlock('北港停航',3,900),'');
    assert.ok(!copy.listNarratorCandidates().some(f=>f.id==='gate'));
});

test('模型不能给自己开启旁白，旧档普通勾选保留，秘密重新确认，开关与证据问题跨导出导入保留', async () => {
    const g = await scene(new LongTermEpistemicGraph(),[
        {...world, narratorBackground:'false'}, {...secret,narratorBackground:true,narratorChoice:'secret'},
        {...action,narratorBackground:true,narratorChoice:'auto'}
    ]);
    assert.ok(g.listNarratorCandidates().every(f=>!f.enabled));
    const old = g.serialize();
    for (const [id,f] of old.facts) f.narratorBackground = id==='book' ? 'false' : true;
    const migrated = new LongTermEpistemicGraph();
    migrated.deserialize(old);
    assert.deepEqual(migrated.listNarratorCandidates().filter(f=>f.enabled).map(f=>f.id), ['gate']);
    assert.equal(migrated.buildNarratorBlock('红钥匙',3,1000),'');
    assert.throws(()=>migrated.setNarratorBackground('key',true),/先确认/);
    migrated.setNarratorBackground('key',true,true);
    migrated.setNarratorBackground('gate',false);
    migrated.facts.get('book').evidenceIssue = true;
    const imported = new LongTermEpistemicGraph();
    await importGraphJson(exportGraphJson(migrated),imported);
    assert.match(imported.buildNarratorBlock('红钥匙',3,1000),/红钥匙/);
    const prose = () => world.content+action.content;
    assert.deepEqual(imported.reconcileAttribution(prose), { corrected:0,repaired:0,activated:0 });
    assert.equal(imported.facts.get('gate').narratorChoice,'off');
    imported.events.get('event').backfill = {sourceDeleted:true};
    assert.equal(imported.buildNarratorBlock('红钥匙',3,1000),'');
    assert.equal(imported.listNarratorCandidates().length,0);
});

test('宿主只核对当前选中楼层，手动停用在切回和删除楼层时保持一致',async()=>{
    const text = intro+denials[0]+world.content;
    const rows = [row('序幕'), {is_user:true,mes:'出门'},row(text)];
    const h = await bootHarness({chatId:'legacy-attribution',chat:rows});
    const g = h.graph;
    await scene(g,[world,secret],grants,{floorStamp:floorStamp(rows[2]), swipe:0});
    rows[2].swipe_id = 1;
    assert.equal(h.idxSandbox.reconcileAttributionInChat(h.ctx),false);
    rows[2].swipe_id = 0;
    assert.equal(h.idxSandbox.reconcileAttributionInChat(h.ctx),true);
    assert.equal(h.idxSandbox.reconcileAttributionInChat(h.ctx),false);
    assert.ok(!g.knowledgeAt(witness,'key'));
    assert.equal(g.buildNarratorBlock('北港',3,900),'');
    g.setNarratorBackground('gate',false);
    g.switchSwipeBranch(2,0,1);
    assert.equal(g.listNarratorCandidates().length,0);
    assert.equal(g.switchSwipeBranch(2,1,0),true);
    assert.equal(g.facts.get('gate').narratorChoice,'off');
    assert.equal(h.idxSandbox.reconcileAttributionInChat(h.ctx),false);
    g.rollbackFloor(2);
    assert.equal(g.listNarratorCandidates().length,0);
    assert.equal(g.buildNarratorBlock('北港',3,900),'');
});

test('旧档有手动停用日志时只认同编号且同内容的记录，主动恢复后不再回放', async () => {
    const g = restore(await scene(new LongTermEpistemicGraph(),[world]));
    const id = g.facts.get('gate').shortId;
    const disabled = new Map([[id,world.content]]);
    const source = () => world.content;
    assert.equal(g.reconcileAttribution(source,{disabled}).preserved,1);
    assert.equal(g.facts.get('gate').narratorChoice,'off');
    assert.ok(!g.hasEnabledNarration());
    assert.ok(g.setNarratorBackground('gate',true));
    const copy = restore(g);
    assert.equal(copy.reconcileAttribution(source,{disabled}).preserved,undefined);
    assert.equal(copy.listNarratorCandidates()[0].enabled,true);
    const another = await scene(new LongTermEpistemicGraph(),[world]);
    assert.equal(another.reconcileAttribution(source,{disabled:new Map([[id,'旧内容']])}).verified,1);
});

test('同一条内联实时写入后只处理证据充足的未归属事实，重播不会恢复手动停用项', async () => {
    const {idxSandbox:env} = await bootHarness();
    const reply = row(world.content + action.content + '路灯下洒满月光。');
    const packet = {present:[witness],trackedNpcs:[witness],grants:[],facts:[world,action,
        {id:'light',content:'路灯下洒满月光。',narratorBackground:true},
        {id:'hidden',content:'远处城门即日起全面封闭。',narratorBackground:true}]};
    reply.mes += '<ta_graph_delta>'+JSON.stringify(packet)+'</ta_graph_delta>';
    const rawChat = [row('开场'),{is_user:true,mes:'往前走。'},reply];
    const g = new LongTermEpistemicGraph();
    const commit = () => env.parseAndApplyGraphMarkup(reply.mes,2,g,{rawChat,stamp:floorStamp(reply)});
    await commit();
    const rows = g.listNarratorCandidates();
    assert.deepEqual(rows.filter(f=>f.enabled).map(f=>f.content),[]);
    const book = [...g.facts.values()].find(f=>f.content===action.content);
    assert.equal(g.knowledgeAt(witness,book.id).sourceType,'ACTOR');
    const gate = rows.find(r=>r.content===world.content);
    g.setNarratorBackground(gate.id,false);
    await commit();
    assert.equal(g.facts.get(gate.id).narratorChoice,'off');
    assert.equal(g.buildNarratorBlock('北港',3,900),'');
});

test('仅在场、被否定、台词、多人或已手工纠正的事实均不能据人名推测知情',async()=>{
    for (const [text, extra] of [
        ['有人说“'+action.content+'”',{}], ['程雪以为'+action.content,{}],
        ['沈星并没有签署了航运协议。',{}], [action.content,{rejectedPairs:[{factId:'book',npcId:witness}]}],
        [action.content,{trackedNpcs:[actor]}], [action.content,{sourceDeleted:true}],
        [action.content,{segmentIndex:1}], [action.content,{backfill:{book:true}}]
    ]) {
        const g = await scene(new LongTermEpistemicGraph(),[action],[],extra);
        assert.equal(g.reconcileAttribution(()=>text).repaired,0,text);
    }
    const g = await scene(new LongTermEpistemicGraph(),[action],[{npcId:witness,factId:'book',sourceType:'ACTOR'}]);
    g.revokeKnowledge(witness,'book');
    assert.equal(g.reconcileAttribution(()=>action.content).repaired,0);
    assert.match(g.listNarratorCandidates()[0].reason,/手动/);
});

test('普通召回限制覆盖同楼和关联事实，核心另列且不重复，群像陪同角色也遵守 K=1',async()=>{
    const g = new LongTermEpistemicGraph();
    const facts = Array.from({length:18},(_,i)=>({
        id:'f'+i,content:'第'+i+'号船的航行记录，封条编号 ZP-'+(200+i),
        entities:['航行记录','ZP-'+(200+i)],isCore:i===1
    }));
    await scene(g,facts,facts.flatMap(f=>[actor,witness].map(npcId=>({npcId,factId:f.id,sourceType:'ACTOR'}))));
    for (const topK of [1,3,8,12,24]) {
        const result = await g.retrieveContextForNpc({npcId:witness,topK,currentMsgId:3,queryText:'航行记录 ZP-217'});
        assert.ok(result.activeFacts.filter(x=>!x.isCore).length <= topK);
        assert.equal(new Set(result.activeFacts.map(x=>x.factId)).size,result.activeFacts.length);
        assert.ok(result.activeFacts.some(x=>x.factId==='f17'));
        assert.deepEqual(result.coreFacts.map(x=>x.factId),['f1']);
    }
    const details=[];
    await g.buildSceneEpistemicPrompt([actor,witness],3,'航行记录 ZP-217',{topK:1,outRecallDetails:details,focusNpcs:[actor]});
    assert.equal(details.length,2);
    assert.ok(details.every(r=>r.activeFacts.filter(f=>!f.isCore).length<=1));
});

test('仅世界背景的实时楼层自动结算，保留原文与摘要，混入待核实事实时仍需补缺', async()=>{
    const reply = row(world.content);
    const chat = [row('开场'),{is_user:true,mes:'出发。'},reply];
    const g = await scene(new LongTermEpistemicGraph(),[world],[],{floorStamp:floorStamp(reply),swipe:0});
    g.reconcileAttribution(()=>world.content);
    g.setNarratorBackground('gate',false);
    const saved = restore(g);
    const result = assessFloorsRealtimeCoverage([2],chat,saved);
    assert.deepEqual(result.worldOnlyFloors,[2]);
    assert.equal(result.reviewed,true);
    assert.equal(result.covered,false);
    assert.deepEqual(result.gapFloors,[]);
    updateCoverage(saved,[],{chat});
    assert.equal(saved.coveredFloors.size,0);
    chat[2] = row('切换后的新内容。');
    assert.deepEqual(assessFloorsRealtimeCoverage([2],chat,saved).gapFloors,[2]);
    chat[2] = reply;
    const mixed = await scene(new LongTermEpistemicGraph(),[world,secret],[],{floorStamp:floorStamp(reply),swipe:0});
    mixed.reconcileAttribution(()=>world.content);
    assert.deepEqual(assessFloorsRealtimeCoverage([2],chat,mixed).gapFloors,[2]);
});

test('智能回填仅世界背景时不重复请求，也不覆盖普通正文', async()=>{
    const h = await bootHarness({chatId:'world-only',chat:[{is_user:true,name:'林舟',mes:'过河。'}]});
    const {idxSandbox:env,ctx,graph,wandActions:ui} = h;
    Object.assign(env,{LongTermEpistemicGraph,structuredClone,clearTimeout,refreshMemoryPanel(){}});
    Object.assign(ctx,{name1:'林舟',characterId:0,async saveMetadata(){}});
    Object.assign(env.getSettings(),{realtimeBuildMode:'inline',includeTags:'ta_zh',autoSeedProfileFromLore:false,
        autoHideCoveredFloors:false,summaryApi:{mode:'profile',profileId:'fixture'}});
    let calls = 0;
    env.generateSummary = async()=>{
        calls++;
        return JSON.stringify({items:[{source:0,participants:[],facts:[{...world,quote:world.content}],grants:[]}]});
    };
    ctx.chat.push(row(world.content,1));
    await h.handlers.get('message_received')(1);
    await ui.start('gap');
    assert.equal(calls,1);
    assert.equal(graph.facts.size,1);
    assert.equal(graph.coveredFloors.size,0);
    const preview = await ui.previewBackfill();
    assert.deepEqual([...preview.worldOnlyFloors],[1]);
    assert.deepEqual([...preview.plannedFloors],[]);
    await ui.start('gap');
    assert.equal(calls,1);
    assert.equal(graph.buildNarratorBlock('北港',2,800),'');
});

test('同文秘密不能由普通副本绕过确认，失效与已被取代的背景不再注入',async()=>{
    const g = await scene(new LongTermEpistemicGraph(), [world,{...world,id:'private',isSecret:true}]);
    const untrusted = g.facts.get('gate');
    untrusted.narratorBackground = true;
    assert.equal(g.buildNarratorBlock('北港',3,900),'');
    assert.deepEqual(g.listNarratorCandidates().map(f=>f.id),['private']);
    const fresh = await scene(new LongTermEpistemicGraph(), [world]);
    fresh.reconcileAttribution(()=>world.content);
    fresh.setNarratorBackground('gate',true);
    await fresh.ingestEvent({event:{id:'reopen',messageId:4,participants:[]},facts:[
        {id:'open',content:'北港正式恢复通航。',supersedesFactId:'gate'}
    ],epistemicGrants:[]},{skipEmbedding:true});
    assert.equal(fresh.buildNarratorBlock('北港',4,800),'');
    assert.match(fresh.buildNarratorBlock('北港',3,800),/停航/);
    assert.deepEqual(fresh.listNarratorCandidates().map(f=>f.id),['open']);
});
