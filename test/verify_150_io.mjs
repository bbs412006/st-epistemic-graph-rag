import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const owner = '沈星', listener = '林悦', guest = '乔雨', outsider = '顾澄';
const factId = 'letter', truth = '信封在北仓二楼。';
const tell = (g,fromNpcId,toNpcId,learnedAtMsg,partialOrDistortedText,isFalseRumor=false) =>
    g.propagateFact({fromNpcId,toNpcId,factId,learnedAtMsg,partialOrDistortedText,isFalseRumor});
const summary = (g,npc,floor) => {
    const edge = g.knowledgeAt(npc,factId,floor);
    return edge && [edge.sourceType, edge.sourceNpc, edge.distortedContent || truth, edge.confidence, edge.conflictRumor];
};
async function scenario(){
    const g = new LongTermEpistemicGraph();
    for(const npc of [guest,listener,owner,outsider]) g.registerNpc(npc);
    await g.ingestEvent({
        event: { id:'scene', messageId:1, participants:[owner] },
        facts: [{ id:factId, content:truth, isSecret:true }],
        epistemicGrants: [{ npcId:owner, factId, sourceType:'ACTOR' }]
    });
    // Same-floor forwarding in reverse roster order, then a correction and forgetting.
    assert.ok(tell(g,owner,listener,2,'信封在一间仓库里。'));
    assert.ok(tell(g,listener,guest,2));
    assert.ok(tell(g,owner,listener,4,'信封在北仓。'));
    assert.ok(tell(g,listener,guest,5));
    assert.ok(g.forgetKnowledge(listener,factId,6));
    return g;
}

async function compare(g,payload) {
    const restored = new LongTermEpistemicGraph();
    for(let i=0;i<2;i++) {
        const report = await importGraphJson(payload,restored);
        assert.deepEqual(report.warnings,[]);
        assert.equal(report.edges,g.npcs.size-1);
        for(const npc of [...g.npcs.keys()]) {
            for(const floor of [0,1,2,3,4,5,6,8,10]) {
                assert.deepEqual(summary(restored,npc,floor),summary(g,npc,floor),npc+' #'+floor);
            }
            assert.equal(restored.knowledgeHistory(npc,factId).length,g.knowledgeHistory(npc,factId).length);
        }
    }
    return restored;
}

{
    const g=await scenario();
    const data = JSON.parse(exportGraphJson(g));
    const last=data.events[0].grants.find(r=>r.npcId===listener);
    assert.ok(last.forgotten);
    assert.ok(last.history.every(h=>!h.history&&!h.distortedEmbedding));
    const restored = await compare(g,data);
    restored.rollbackFloor(6);
    assert.equal(restored.knowledgeAt(listener,factId).distortedContent,'信封在北仓。');
    restored.rollbackFloor(4);
    assert.equal(restored.knowledgeAt(listener,factId).distortedContent,'信封在一间仓库里。');
}
{
    const g=await scenario();
    assert.ok(tell(g,owner,listener,8,'信封在楼上。'));
    g.removeNpc(owner);
    const raw = exportGraphJson(g);
    const restored = await compare(g,raw);
    assert.deepEqual(restored.knowledgeAt(listener,factId,7),null);
    assert.ok(!restored.npcs.has(owner));
    assert.equal(restored.knowledgeAt(guest,factId,2).distortedContent,'信封在一间仓库里。');
}
{
    const g=await scenario();
    // Manual grants on an old fact should override at their actual time only.
    assert.ok(g.grantManualKnowledge(outsider,factId,{sourceType:'HEARSAY',sourceNpc:owner,
        learnedAtMsg:8,confidence:.63,distortedContent:'蓝色的信封。'}));
    assert.ok(tell(g,guest,owner,5,'在南仓。',true));
    assert.ok(g.knowledgeAt(owner,factId,5).conflictRumor);
    const original=JSON.parse(exportGraphJson(g));
    const restored = new LongTermEpistemicGraph();
    assert.deepEqual((await importGraphJson(original,restored)).warnings,[]);
    for (const floor of [1,3,5,7,9]) {
        for (const npc of [outsider,owner]) assert.deepEqual(summary(restored,npc,floor),summary(g,npc,floor));
    }
    assert.ok(restored.knowledgeAt(outsider,factId,9).manual);
}
{
    const g=await scenario();
    const original=JSON.parse(exportGraphJson(g));
    const row = original.events[0].grants.find(r=>r.npcId===listener);
    row.history.push({factId, npcId:outsider, sourceType:'WITNESS', learnedAtMsg:1});
    row.history.push({sourceType:'HEARSAY', sourceNpc:owner, learnedAtMsg:0, confidence:1});
    const target=new LongTermEpistemicGraph();
    assert.equal((await importGraphJson(original,target)).warnings.length,2);
    assert.ok(!target.knowledgeAt(outsider,factId));
    assert.ok(!target.knowledgeAt(listener,factId,1));
    assert.ok(!target.knowledgeAt(listener,factId,10));
}
console.log('[PASS] 手动图谱保留历次证词、失真版本、同楼传递、忘却与再次获知，且重复导入不重记。');
