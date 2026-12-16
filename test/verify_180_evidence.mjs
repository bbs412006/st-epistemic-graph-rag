import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {decodeBatch, floorStamp, mergeBackfillItem, npcGrantVerifier, planSources} from '../backfill.js';
import {decodeNpcRepair, applyNpcRepair} from '../npc_repair.js';

const actor = '沈星', observer = '陆离', other = '乔雨';
const content = '沈星藏起信封。', seen = '陆离看见沈星藏起信封。', denied = '陆离没有看见沈星藏起信封。';
const fact = {id:'f', content, quote:content, isSecret:true};
const witness = quote => ({npcId:observer, sourceType:'WITNESS', factId:'f', quote});
const turn = quote => ({
    present:[actor,observer], facts:[fact],
    grants:[{npcId:actor, sourceType:'ACTOR', factId:'f', quote:content}, witness(quote)]
});
const block = (body, data) => '<ta_zh>' + body + '</ta_zh><ta_graph_delta>' + JSON.stringify(data) + '</ta_graph_delta>';
const {idxSandbox:env} = await bootHarness();
const apply = async (g, mes, silent = null) => {
    const row = {name:'旁白', mes, is_user:false};
    const report = {}, options = {rawChat:[row], stamp:floorStamp(row), report};
    const ok = silent
        ? await env.applyDeltaPayloadToGraph(silent, 0, g, {...options, silent:true, sourceText:mes})
        : await env.parseAndApplyGraphMarkup(mes, 0, g, options);
    assert.ok(ok);
    return report;
};

test('同一事实只拒绝冲突的目击者，不让世界书专长重试或召回绕过', async () => {
    const g = new LongTermEpistemicGraph();
    const data = turn(denied);
    data.present.push(other);
    const actual = '乔雨看见沈星藏起信封。';
    data.grants.push({...witness(actual),npcId:other});
    const report = await apply(g,block(content + denied + actual, data));
    assert.equal(report.refusedGrants, 1);
    assert.equal(report.refusedGrantObjects.length, 0);
    assert.equal(report.refusedEvidence[0].npcId, observer);
    const [id] = g.facts.keys();
    assert.equal(g.facts.size, 1);
    assert.equal(g.knowledgeAt(actor,id).sourceType, 'ACTOR');
    assert.equal(g.knowledgeAt(other,id).sourceType, 'WITNESS');
    assert.equal(g.knowledgeAt(observer,id), null);
    const recalled = await g.retrieveContextForNpc({npcId:observer,queryText:'信封',currentMsgId:1});
    assert.deepEqual(recalled.activeFacts, []);
});

test('无引文的旧版增量仍可读取，正文单独改成否定时重审相同的建图 JSON', async () => {
    const g = new LongTermEpistemicGraph();
    const legacy = turn();
    for (const grant of legacy.grants) delete grant.quote;
    await apply(g,block(content + seen, legacy));
    assert.equal(g.knowledgeEdges.get(observer).size,1);
    const report = await apply(g,block(content + denied, legacy));
    assert.equal(report.refusedGrants,1);
    assert.equal(g.knowledgeEdges.get(observer).size,0);
    assert.equal(g.knowledgeEdges.get(actor).size,1);
    await apply(g,block(content + seen, legacy));
    assert.equal(g.knowledgeEdges.get(observer).size,1);
    assert.equal(g.facts.size,1);
});

test('静默抽取、同楼续写使用各自的可见正文，摘要、私密面板和相邻场景不能代证', async () => {
    const g = new LongTermEpistemicGraph();
    const silent = turn(seen);
    const report = await apply(g,content + '<ta_record>' + seen + '</ta_record><ta_npc_inner>' + seen + '</ta_npc_inner>',silent);
    assert.equal(report.refusedGrants,1);
    assert.equal(g.knowledgeEdges.get(actor).size,1);
    assert.equal(g.knowledgeEdges.get(observer).size,0);
    const two = new LongTermEpistemicGraph();
    const first = block(seen,{present:[observer],location:'客厅',facts:[{id:'x',content:'陆离经过客厅。'}]});
    const second = block(content,{...turn(seen),location:'地下室'});
    const segmented = await apply(two,first + second);
    assert.equal(segmented.refusedGrants,1);
    assert.equal(two.knowledgeEdges.get(observer).size,0);
    assert.equal(two.knowledgeEdges.get(actor).size,1);
    assert.equal(two.facts.size,2);
});

test('检查主语与前后分句，不能裁掉假设、混淆他人的否定或把离场当作目击', () => {
    for (const body of [denied,'陆离已离场，沈星藏起信封。','陆离不在场。沈星藏起信封。',
        '沈星藏起信封，陆离并未发现。','陆离假装看见沈星藏起信封。','陆离看见沈星藏起信封了吗？',
        '如果陆离看见沈星藏起信封。','陆离在场。沈星藏起信封。','陆离看见钥匙。','陆离站在门外，没看见沈星藏起信封。']) {
        assert.ok(npcGrantVerifier(body)(witness(body),fact),body);
    }
    assert.ok(npcGrantVerifier('假如'+seen)(witness(seen),fact));
    assert.ok(npcGrantVerifier(denied)(witness(seen),fact));
    assert.ok(npcGrantVerifier('陆离没有藏起信封。')({npcId:observer,sourceType:'ACTOR',quote:'陆离没有藏起信封。'},{content:'陆离藏起信封。'}));
    for (const body of [seen,'陆离看见沈星藏起信封，乔雨却没有看见。','陆离没看见前一幕，却看见沈星藏起信封。',
        '陆离离开前看见沈星藏起信封。','陆离先行离场。陆离返回时亲眼看见沈星藏起信封。',
        '陆离亲眼看见沈星藏起信封。随后陆离离开。']) {
        assert.equal(npcGrantVerifier(body)(witness(body),fact),'',body);
    }
    assert.equal(npcGrantVerifier('陆离看见沈星没有拆开信封。')(witness('陆离看见沈星没有拆开信封。'),{content:'沈星没有拆开信封。'}),'');
    const cue = {...fact,subtle:true};
    assert.ok(npcGrantVerifier(seen)({...witness(seen),noticedCue:'放大镜'},cue));
    assert.equal(npcGrantVerifier(seen)({...witness(seen),noticedCue:'看见'},cue),'');
});

test('转述校验听取和告知方向，保留本人实际听见的否定内容', () => {
    const check = (quote,distortedContent = '今晚出发') => npcGrantVerifier(quote)({
        sourceType:'HEARSAY',npcId:observer,sourceNpc:actor,quote,distortedContent
    },fact);
    assert.ok(check('陆离没有听见沈星说「今晚出发」。'));
    assert.ok(check('沈星并未告诉陆离「今晚出发」。'));
    assert.ok(check('陆离告诉沈星「今晚出发」。'));
    const clipped = '沈星告诉陆离「今晚出发」';
    assert.ok(npcGrantVerifier(clipped + '，陆离根本就没有听清。')({
        sourceType:'HEARSAY',npcId:observer,sourceNpc:actor,quote:clipped,distortedContent:'今晚出发'
    },fact));
    assert.ok(check('沈星告诉陆离「今晚出发」。','今晚出发，带上信封'));
    assert.equal(check('沈星告诉陆离「今晚没有车」。','今晚没有车'),'');
    assert.equal(check('陆离没听清前半句，但听见沈星说「今晚出发」。'),'');
});

test('单楼回填不接受删掉否定词的近似引文，保留事件及其他人的知情', async () => {
    const chat = [{name:'旁白',mes:content + denied}];
    const g = new LongTermEpistemicGraph();
    const sources = planSources({chat},'',null);
    const data = {...turn(denied),participants:[actor,observer]};
    data.grants.push(witness(seen));
    const [item] = decodeBatch(JSON.stringify(data),sources,{chat,graph:g});
    assert.equal(item.skippedCount,2);
    assert.equal(item.epistemicGrants.length,1);
    item.event.backfill.usable = true;
    const merged = mergeBackfillItem(g,item,chat);
    assert.deepEqual(await g.ingestEvent(merged),[]);
    assert.equal(g.facts.size,1);
    assert.equal(g.knowledgeEdges.get(observer).size,0);
    assert.equal(g.knowledgeEdges.get(actor).size,1);
});

test('回填推断保留逐字的个人猜测，不能补齐未知细节或遗漏推断依据', async () => {
    const clue = '陆离看见空抽屉。', version = '信封可能被人拿走了', quote = '陆离猜测信封可能被人拿走了。';
    const chat = [{name:'旁白',mes:content + clue + quote}];
    const g = new LongTermEpistemicGraph();
    const sources = planSources({chat},'',null);
    const inferred = {...witness(quote),sourceType:'INFERRED',distortedContent:version,basisFactIds:['c']};
    const data = {participants:[observer],facts:[{id:'c',content:clue,quote:clue},fact],grants:[
        {...witness(clue),factId:'c'},inferred,{...inferred,distortedContent:'信封被沈星藏起来了'},
        {...inferred,basisFactIds:['c','missing']}
    ]};
    const [item] = decodeBatch(JSON.stringify(data),sources,{chat,graph:g});
    assert.equal(item.skippedCount,2);
    assert.equal(item.epistemicGrants.length,2);
    item.event.backfill.usable = true;
    const merged = mergeBackfillItem(g,item,chat);
    assert.deepEqual(await g.ingestEvent(merged),[]);
    const secret = [...g.facts.values()].find(f=>f.content===content);
    assert.equal(g.knowledgeAt(observer,secret.id).distortedContent,version);
});

test('人物补缺按专属别名复核获知出处，不采纳否定句或条件句', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc(observer,observer,['阿离']);
    const negative = '阿离没有看见沈星藏起信封。';
    const positive = '阿离亲眼看见门外下雨。';
    const source = {key:'s',stamp:'s1',refs:[[1,'stamp']],text:negative + '如果' + seen + positive};
    const memories = [negative,seen,positive].map(quote => ({
        content:quote===positive?'门外下雨。':content,quote,sourceType:'WITNESS',isSecret:quote!==positive
    }));
    const decoded = decodeNpcRepair(JSON.stringify({items:[{source:0,memories}]}),[source],g.npcs.get(observer));
    const result = await applyNpcRepair(g,observer,decoded);
    assert.equal(result.rejected,2);
    assert.equal(result.added,1);
    assert.deepEqual([...g.facts.values()].map(f=>f.content),['门外下雨。']);
});
