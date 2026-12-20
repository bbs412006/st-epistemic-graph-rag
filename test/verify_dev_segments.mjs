import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghost from '../ghost_hide.js';
import * as bridge from '../transam_bridge.js';

// Exercise the actual delta reader and writer. Do not run the preset or make
// network calls; the snapshot represents a 1.5.0.9 session with the clock on.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const sandbox = {
    ...backfill, ...ghost, ...bridge, console, Map, Set, Array, Object, LongTermEpistemicGraph,
    __taBridge__: { v: 1, presetVersion: '1.5.0.9', modules: { timeline: true, haroMemory: true } },
    getContext: () => ({}), extension_settings: {}, GraphStorage: class {},
    EmbeddingService: class {}, jQuery() {}, setTimeout() {}
};
Object.assign(sandbox,runtimeModules);
vm.runInNewContext(source, sandbox, {filename: 'index.js'});
const a = '沈星', b = '陆离';
const before = '2026/05/04 周一 10:00', after = '2026/05/05 周二 09:00';
const clue = '沈星把蓝钥匙放在窗边。', breakfast = '陆离在餐厅吃早饭。';
const actor = (npcId, factId) => ({npcId, factId, sourceType: 'ACTOR'});
const segment = (time, location, present, facts, grants) => {
    const text = facts.map(f => f.content).join('');
    const payload = JSON.stringify({present, location, storyTime: time, facts, grants});
    return `<ta_zh><ta_time>${time}</ta_time>${text}</ta_zh><ta_graph_delta>${payload}</ta_graph_delta>`;
};
const tell = id => '<graph_op>' + JSON.stringify({type:'TELL',from:a,to:b,factId:id,text:clue}) + '</graph_op>';
const first = segment(before, '阁楼', [a], [{id:'k', content:clue, isSecret:true}], [actor(a,'k')]);
const second = segment(after, '餐厅', [b], [{id:'k',content:breakfast}], [actor(b,'k')]);
const chat = [{is_user:true,name:'玩家',mes:'后来呢？'}];
async function apply(graph, text, extra = {}) {
    chat[1] = {is_user:false,name:a,mes:text,swipe_id:0,extra};
    const report = {};
    const ok = await sandbox.parseAndApplyGraphMarkup(text, 1, graph, {
        rawChat: chat, stamp: backfill.floorStamp(chat[1]), report
    });
    assert.equal(ok, true);
    return report;
}
const recall = (graph, npcId) => graph.retrieveContextForNpc({npcId,queryText:'蓝钥匙',currentMsgId:2});

{
    // Replaying the original inline delta after Continue must not undo an
    // author's edit or replay a revoked grant, even before a later TELL.
    const g = new LongTermEpistemicGraph();
    const room = segment(before, '阁楼', [a,b], [{id:'k',content:clue}], [actor(a,'k'),actor(b,'k')]);
    await apply(g, room + tell('k'));
    const fact = [...g.facts.values()][0];
    assert.ok(g.revokeKnowledge(b, fact.id));
    fact.authorRevoked = [b];
    fact.authorOriginalContent = clue;
    g.updateFact(fact.id, { content: '沈星把钥匙放在柜子里。', isSecret: true });
    await apply(g, room + tell('k') + second);
    const restored = g.facts.get(fact.id);
    assert.ok(restored);
    assert.equal(restored.content, fact.content);
    assert.equal(restored.isSecret, true);
    assert.equal(restored.authorOriginalContent, clue);
    assert.deepEqual(restored.authorRevoked, [b]);
    assert.ok(!g.knowledgeEdges.get(b).has(fact.id));
    assert.ok(g.knowledgeEdges.get(a).has(fact.id));
    assert.equal(g.knowledgeEdges.get(b).size, 1);
    assert.ok(g.grantManualKnowledge(b, fact.id));
    assert.ok(!restored.authorRevoked?.length);
}

{
    const g = new LongTermEpistemicGraph();
    await apply(g, first + tell('k'));
    assert.equal(g.knowledgeEdges.get(b)?.size || 0, 0);
    const text = first + tell('k') + second;
    await apply(g, text);
    await apply(g, text + '<ta_resolve>[]</ta_resolve>');
    assert.equal(g.facts.size,2);
    assert.deepEqual([...g.facts.values()].map(f=>[f.timestamp,g.events.get(f.eventId).location]),
        [[before,'阁楼'], [after,'餐厅']]);
    assert.deepEqual([...g.messagePresence.get(1)], [b]);
    assert.deepEqual([...g.effectivePresenceForFloor(0, chat, [0,1], 0)], [a]);
    assert.equal(g.timeAnchor.currentLabel, after);
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    for (const graph of [g,copy]) {
        assert.deepEqual((await recall(graph,a)).activeFacts.map(f=>f.effectiveText), [clue]);
        assert.deepEqual((await recall(graph,b)).activeFacts.map(f=>f.effectiveText), [breakfast]);
        assert.ok(backfill.effectiveRealtimeFloors(graph,chat).has(1));
    }
    g.rollbackFloor(1);
    assert.equal(g.events.size + g.facts.size, 0);
}
{
    const g = new LongTermEpistemicGraph();
    const repeated = (t, loc) => segment(t, loc, [a], [{id:'k',content:clue,isSecret:true}], [actor(a,'k')]);
    const report = await apply(g, first + repeated(before,'阁楼'));
    assert.equal(report.refusedGrants,0);
    assert.equal(g.facts.size,1);
    assert.ok(backfill.effectiveRealtimeFloors(g,chat).has(1));
    await apply(g, first + repeated(before,'楼下') + repeated(after,'楼下'));
    assert.equal(g.facts.size, 3, 'different times and locations must not collapse identical actions');
}
{
    const g = new LongTermEpistemicGraph();
    const forged = segment(before,'阁楼',[a],[{id:'k',content:clue,isSecret:true}],
        [actor(a,'k'),{npcId:b,factId:'k',sourceType:'WITNESS'}]);
    const report = await apply(g, forged + second);
    assert.equal(report.refusedGrants,1);
    assert.deepEqual((await recall(g,b)).activeFacts.map(f=>f.effectiveText), [breakfast]);
}
{
    const g = new LongTermEpistemicGraph();
    const early = segment(before,'阁楼',[a,b],[{id:'k',content:clue}],
        [actor(a,'k'),{npcId:a,factId:'future',sourceType:'WITNESS'}]);
    const later = segment(before,'阁楼',[a,b],[{id:'future',content:breakfast}],[actor(b,'future')]);
    assert.equal((await apply(g, early + later)).refusedGrants,1);
    assert.deepEqual((await recall(g,a)).activeFacts.map(f=>f.effectiveText), [clue]);
}
for (const ref of ['turn_1_a_1','f1','local']) {
    const g = new LongTermEpistemicGraph();
    const id = ref === 'local' ? 'k' : 'turn_1_a_1';
    const old = segment(before,'阁楼',[a],[{id,content:clue}],[actor(a,id)]);
    await apply(g, old);
    const original = [...g.facts.values()][0];
    const nextId = ref === 'local' ? 'k' : 'turn_1_a_2';
    const updated = '沈星把蓝钥匙收进抽屉。';
    const next = segment(after,'阁楼',[a],[{id:nextId,content:updated,supersedesFactId:ref==='local'?id:ref}],
        [actor(a,nextId)]);
    await apply(g, old + next);
    assert.equal(g.facts.get(original.id).shortId, original.shortId);
    const result = await recall(g,a);
    assert.deepEqual(result.activeFacts.map(f=>f.effectiveText), [updated]);
    assert.deepEqual(result.historicalFacts.map(f=>f.effectiveText), [clue]);
}
{
    const g = new LongTermEpistemicGraph();
    const shared = segment(before,'阁楼',[a,b],[{id:'hint',content:clue,isSecret:true}],[actor(a,'hint')]);
    const guess = '陆离猜钥匙就在附近。';
    const inference = segment(after,'楼下',[b],[{id:'guess',content:guess}],
        [{npcId:b,factId:'guess',sourceType:'INFERRED',basisFactIds:['hint']}]);
    await apply(g, shared + tell('hint') + inference);
    assert.equal(g.knowledgeEdges.get(b).size,2,'a valid transfer may justify a subsequent inference');
}
{
    const g = new LongTermEpistemicGraph();
    const missing = '<ta_zh>' + clue + '</ta_zh>';
    await apply(g, missing + second);
    assert.ok(!backfill.effectiveRealtimeFloors(g,chat).has(1));
    assert.equal(g.coveredFloors.size,0);
    const bilingual = '<ta_source>First.</ta_source>' + missing + '<ta_source>Second.</ta_source>' + second;
    const report = await apply(new LongTermEpistemicGraph(), bilingual);
    assert.ok(report.hadDelta);
    const paraphrased = missing + second.replace('陆离在餐厅吃早饭。','陆离坐下用餐。');
    const saved = {transam_continue_backup:{swipe:0,original:missing}};
    const partial = await apply(new LongTermEpistemicGraph(), paraphrased, saved);
    assert.equal(partial.hadDelta,false);
}
{
    const g = new LongTermEpistemicGraph();
    const masked = second.replace('"present"', '""');
    assert.equal(await sandbox.parseAndApplyGraphMarkup(masked, 1, g),false);
    assert.equal(g.facts.size,0);
}
console.log('[PASS] continuation segments preserve scene evidence, timing, prior IDs and incomplete coverage');
