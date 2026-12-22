import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const actor = '林悦', subject = '乔雨', source = '沈星';
const g = new LongTermEpistemicGraph();
for (const npc of [actor, subject, source]) g.registerNpc(npc);
await g.ingestEvent({
    event: { id:'envelope', messageId:1, participants:[source] },
    facts: [{ id:'letter', content:'蓝信封在北仓。', isSecret:true }],
    epistemicGrants: [{ npcId:source, factId:'letter', sourceType:'ACTOR' }]
});
assert.ok(g.propagateFact({ fromNpcId:source, toNpcId:actor, factId:'letter', learnedAtMsg:2, partialOrDistortedText:'信封已取走。' }));
assert.ok(g.recordBelief({npcId:actor,targetNpcId:subject,factId:'letter',observedAtMsg:3,
    stance:'unsure',evidence:'乔雨反复问起信封。',source:'manual'}));
assert.ok(g.propagateFact({fromNpcId:source,toNpcId:actor,factId:'letter',learnedAtMsg:7,partialOrDistortedText:'信封在仓库。'}));
const data = JSON.parse(exportGraphJson(g));
assert.equal(data.roleStates, undefined);
assert.equal(data.beliefObservations.length,1);
// Legacy saves with roleStates should still import cleanly and ignore them;
// editing the archive still can't grant the subject knowledge of this secret.
data.roleStates = [{ npcId: actor, kind: 'goal', floor: 3, segment: 0, source: 'manual', content: '找回信封', ttl: 9 }];
data.beliefObservations.push({...data.beliefObservations[0],npcId:subject,targetNpcId:actor});
const restored = new LongTermEpistemicGraph();
for (let n=0;n<2;n++) {
    await importGraphJson(data,restored);
    assert.equal(restored.roleStates, undefined);
    assert.deepEqual(restored.beliefObservations,g.beliefObservations);
    assert.equal(restored.beliefsFor(actor,'letter',3)[0]?.stance,'unsure');
    assert.deepEqual(restored.beliefsFor(actor,'letter',7),[]);
    assert.equal(restored.knowledgeAt(subject,'letter',7),null);
}
console.log('[PASS] 二阶认知通过手动图谱往返，旧档 roleStates 平滑忽略，保持历史隔离且不向被观察者授权。');
