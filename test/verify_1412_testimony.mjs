import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const owner = '沈星', listener = '陆离', third = '乔雨';
const truth = '信封在旧书房第一层抽屉。';
const heard = '信封在屋子里。';
const g = new LongTermEpistemicGraph();
await g.ingestEvent({
    event: { id:'desk', messageId:1, participants:[owner] },
    facts: [{ id:'letter', content:truth, isSecret:true }],
    epistemicGrants: [{ npcId:owner, factId:'letter', sourceType:'ACTOR' }]
});
const tell = (fromNpcId, toNpcId, learnedAtMsg, partialOrDistortedText) =>
    g.propagateFact({fromNpcId, toNpcId, factId:'letter', learnedAtMsg, partialOrDistortedText});
assert.ok(tell(owner,listener,4,heard));
assert.ok(tell(listener,third,8));
g.removeNpc(owner);
const snapshot = JSON.parse(exportGraphJson(g));
const prior = snapshot.events[0].grants.find(row => row.npcId === listener);
assert.equal(prior.testimony.text, heard);
assert.ok(!JSON.stringify(prior).includes(truth));
const restored = new LongTermEpistemicGraph();
const result = await importGraphJson(snapshot,restored);
assert.equal(result.edges,2);
assert.deepEqual(result.warnings,[]);
assert.ok(!restored.npcs.has(owner));
assert.ok(restored.excludedNpcs.has(owner));
for (const [npcId, floor] of [[listener,4],[third,8]]) {
    const edge = restored.knowledgeEdges.get(npcId).get('letter');
    assert.equal(edge.distortedContent, heard);
    assert.equal(edge.sourceType,'HEARSAY');
    assert.ok(!edge.manual);
    assert.equal(edge.learnedAtMsg,floor);
    const read = async currentMsgId => (await restored.retrieveContextForNpc({
        npcId,currentMsgId,queryText:'信封在哪里'
    })).activeFacts.map(r=>r.effectiveText);
    assert.deepEqual(await read(floor-1), []);
    assert.deepEqual(await read(floor),[heard]);
}

// The receipt cannot authorize new knowledge during normal model ingestion.
assert.equal(restored.grantKnowledge({...prior, npcId:'顾澄'}), false);
for (const change of [
    (copy, row) => delete row.testimony,
    (copy, row) => { row.distortedContent = truth; },
    (copy, row) => { row.learnedAtMsg = 1; },
    (copy, row) => { copy.events[0].facts[0].authorRevoked = [listener]; },
    (copy, row) => { row.npcId = third; },
    copy => { delete copy.haroFormat; }
]) {
    const copy=structuredClone(snapshot);
    change(copy,copy.events[0].grants.find(row=>row.npcId===listener));
    const target = new LongTermEpistemicGraph();
    const validation=await importGraphJson(copy,target);
    assert.ok(!target.knowledgeEdges.get(listener)?.size);
    assert.ok(!target.knowledgeEdges.get(third)?.size);
    assert.equal(validation.edges,0);
    assert.ok(validation.warnings.length);
}
console.log('[PASS] 删除传话者后仍可回读原证词，普通建图及矛盾的收听记录不得越权。');
