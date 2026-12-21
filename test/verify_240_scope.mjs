import assert from 'node:assert/strict';
import test from 'node:test';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { recallWindow, queryForRecipient } from '../recall_pipeline.js';
import { selectSceneBudget } from '../memory_budget.js';
import { buildSilentTurnExtractionMessages, parseSilentTurnDeltaResponse } from '../lore_profile_sync.js';
import { scopedGraphRule, reviseHaroRule } from '../transam_prompts.js';
import { extractionRules, calendarExtractionRules, planSources, decodeBatch, mergeBackfillItem, floorStamp } from '../backfill.js';

const npc = '沈星', guest = '陆离';
const prior = '沈星记住了暗号紫杉木。', current = '我叫来陆离和沈星，检查灯塔钥匙。';
const story = text => ({is_user:false,name:'旁白',mes:'<ta_zh>'+text+'</ta_zh>'});
const player = text => ({is_user:true,name:'林舟',mes:text});
const prev = [story(prior),player(current)];

test('共用一次正文提取，分段和查询串都按发言者过滤，续写无输入不降级到旁白', () => {
    const graph = new Graph();
    graph.messagePresence.set(0,new Set([npc]));
    const q = recallWindow(prev,[0,1],'',true,{includeTags:'ta_zh'});
    assert.equal(q.queryText,prior+'\n'+current);
    const options = {queryRows:q.rows,turnText:current,querySegments:q.querySegments};
    const a = queryForRecipient(graph,npc,[npc],q.queryText,options);
    assert.deepEqual(a.querySegments.recentTexts,[prior]);
    for (const cast of [[npc],[npc,guest],[]]) {
        const b = queryForRecipient(graph,guest,cast,q.queryText,options);
        assert.equal(b.queryText,current);
        assert.deepEqual(b.querySegments,{currentText:current,recentTexts:[]});
    }
    const empty = queryForRecipient(graph,guest,[npc],prior,{queryRows:q.rows.slice(0,1),
        turnText:'',querySegments:{currentText:prior,recentTexts:[]}});
    assert.equal(empty.queryText,'');
    assert.deepEqual(empty.querySegments,{currentText:'',recentTexts:[]});
});

test('上一幕秘密发生变化，新入场者本地召回和得分保持一致',async()=>{
    const g = new Graph();
    g.registerNpc(guest); g.registerNpc(npc);
    for (const [i,k] of ['紫杉木','月光石','蓝宝石','灯塔','纸扇','青铜','彩虹','冰雪','银丝绸','咖啡'].entries()) {
        const id = 'F'+i;
        await g.ingestEvent({
            event:{id:'e'+i,messageId:i,participants:[guest]},
            facts:[{id,content:guest+'在第'+i+'天买下了'+k+'，放在桌上。',entities:[guest,k],keywords:[k]}],
            epistemicGrants:[{npcId:guest,factId:id,sourceType:'ACTOR',learnedAtMsg:i}]
        },{skipEmbedding:true});
    }
    async function result(last) {
        const turnText='我把陆离叫进来，让他查查昨天剩下的货物。', outRecallDetails=[];
        await g.buildSceneEpistemicPrompt([npc,guest],20,last+'\n'+turnText,{
            turnText,presentNpcs:[npc],focusNpcs:[npc,guest],topK:2,outRecallDetails,
            querySegments:{currentText:turnText,recentTexts:last?[last]:[]}
        });
        return outRecallDetails.find(r=>r.npcId===guest).activeFacts.map(f=>[f.factId,f.score]);
    }
    const expected = await result('');
    assert.ok(expected.length);
    assert.deepEqual(await result(prior), expected);
    assert.deepEqual(await result(prior.replace('紫杉木','月光石')),expected);
});

test('角色预算分开挑独立事件，保留有时限的约定、置顶和精排名次，包装只计一次',()=>{
    const row = (sectionKey,eventId,priority,b={},isCore=false)=>({
        kind:'private',sectionKey,priority,line:'a'.repeat(9),wrapperOverhead:10,
        entry:{fact:{eventId,messageId:2},item:{score:priority,scoreBreakdown:b,isCore},isCore}
    });
    const first=row(npc,1,1,{overviewMatch:true});
    const sibling=row(npc,1,.99,{overviewMatch:true});
    const highlight=row(npc,2,.9,{overviewMatch:true,overviewLead:true});
    const alternative=row(npc,3,.87,{overviewMatch:true});
    const core=row(npc,1,.01,{},true);
    const reminder={...row(npc,0,1.2),kind:'private_supp',reminder:{}};
    const other=row(guest,9,.1);
    const input=[first,sibling,highlight,alternative,core,reminder,other];
    const {pickedCandidates,remaining}=selectSceneBudget(input,60);
    assert.deepEqual([...pickedCandidates],[core,highlight,reminder,first,alternative]);
    assert.equal(remaining,0);
    assert.deepEqual(input,[first,sibling,highlight,alternative,core,reminder,other]);
    const ranked=row(npc,1,1.1,{llmScore:3});
    assert.deepEqual([...selectSceneBudget([first,highlight,ranked],20).pickedCandidates],[ranked]);
    assert.equal(selectSceneBudget([first,other],39).pickedCandidates.size,1);
});

test('三红、独立内联、静默建图和回填都说明事实权重和主次实体，手改规则不重写',async()=>{
    const {idxSandbox:e} = await bootHarness();
    const rule = scopedGraphRule();
    assert.ok(rule.length<=1559);
    for (const text of [rule, e.buildGraphRulesText(), buildSilentTurnExtractionMessages()[0].content, extractionRules,calendarExtractionRules]) {
        for (const word of ['importance','milestone','high','normal','low','focalEntities','secondaryEntities','narrative']) {
            assert.ok(text.includes(word),word);
        }
    }
    assert.equal(reviseHaroRule(rule,'1.6.0.18'),rule);
    assert.equal(reviseHaroRule(rule+'手改','1.6.0.18'),rule+'手改');
});

test('三条建图路径与旧档回读保留两种重要度，实体标注不授权、不自动置顶',async()=>{
    const {idxSandbox:e}=await bootHarness();
    const content='沈星把铜钥匙藏在灯塔的柜子里。';
    const fact={id:'k',content,quote:content,entities:['沈星','铜钥匙','灯塔'],importance:'milestone',
        focalEntities:['铜钥匙'],secondaryEntities:['灯塔'],narrative:{key:'藏钥匙',status:'open',importance:2}};
    const data={facts:[fact],present:[npc,guest],grants:[{npcId:npc,factId:'k',sourceType:'ACTOR',quote:content}]};
    for (const mode of ['inline','silent','backfill']) {
        const g = new Graph();
        g.registerNpc(npc); g.registerNpc(guest);
        const row = story(content);
        const chat = [row];
        if (mode==='backfill') {
            const [unit]=planSources({chat},'',null);
            const [item]=decodeBatch(JSON.stringify(data),[unit],{chat,graph:g});
            assert.deepEqual(await g.ingestEvent(mergeBackfillItem(g,item,chat),{skipEmbedding:true}),[]);
        } else {
            if (mode==='inline') row.mes+='<ta_graph_delta>'+JSON.stringify(data)+'</ta_graph_delta>';
            const options = {rawChat:chat,stamp:floorStamp(row),report:{}};
            const ok = mode==='inline' ? await e.parseAndApplyGraphMarkup(row.mes,0,g,options)
                : await e.applyDeltaPayloadToGraph(parseSilentTurnDeltaResponse(JSON.stringify(data)),0,g,
                    {...options,silent:true,sourceText:row.mes});
            assert.ok(ok,mode);
        }
        const replay = new Graph();
        replay.deserialize(g.serialize());
        for (const graph of [g,replay]) {
            assert.equal(graph.facts.size,1,mode);
            const [saved]=graph.facts.values();
            assert.equal(saved.importance,'milestone',mode);
            assert.equal(saved.narrative?.importance,2,mode);
            assert.deepEqual([...saved.focalEntities],fact.focalEntities);
            assert.deepEqual([...saved.secondaryEntities],fact.secondaryEntities);
            assert.ok(!saved.isCore);
            assert.equal(!!graph._evidenceAt(guest,saved.id,0),false);
            assert.ok(graph._evidenceAt(npc,saved.id,0),mode);
        }
    }
});

test('回填识别内联在场名单时仍以 participants 为准，拒绝无原句授权',()=>{
    const content='沈星把铜钥匙藏在灯塔的柜子里。';
    const chat=[story(content)], [unit]=planSources({chat},'',null);
    const data={facts:[{id:'x',content,quote:content}],present:[npc],
        grants:[{npcId:npc,sourceType:'ACTOR',factId:'x',quote:content}]};
    const grants = payload => decodeBatch(JSON.stringify(payload),[unit],{chat})[0].epistemicGrants;
    assert.equal(grants(data).length,1);
    assert.equal(grants({...data,participants:[npc]}).length,1);
    assert.equal(grants({...data,participants:[]}).length,0);
    assert.equal(grants({...data,grants:[{...data.grants[0],quote:'沈星走到码头。'}]}).length,0);
});
