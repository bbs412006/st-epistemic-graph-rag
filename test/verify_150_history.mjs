import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { historyOf, rebuildKnowledge, knowledgeAsOf } from '../knowledge_history.js';

const [a, b, c] = ['沈星', '陆离', '乔雨'];
const factId = 'letter';
const first = '有一封蓝信。', second = '蓝信在书桌里。', truth = '蓝信在书桌的暗格里。';
const scene = (g, floor, people) => g.ingestEvent({
    event: { id:'scene' + floor, messageId:floor, participants:people }
});
async function initial() {
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id:'one', messageId:1, participants:[a] },
        facts: [{ id:factId, content:truth, isSecret:true }],
        epistemicGrants:[{npcId:a, factId, sourceType:'ACTOR'}]
    });
    return g;
}
const tell = (g, from, to, floor, text, rumor = false) => g.propagateFact({
    fromNpcId:from, toNpcId:to, learnedAtMsg:floor, partialOrDistortedText:text, factId, isFalseRumor:rumor
});
async function render(g, floor, npc = b) {
    const request = {npcId:npc, queryText:'蓝信在哪', currentMsgId:floor};
    const recalled = await g.retrieveContextForNpc(request);
    const single = g.buildEpistemicPrompt({npcId:npc, ...recalled, queryContext:request});
    const group = await g.buildSceneEpistemicPrompt([npc], floor, request.queryText);
    return {single, group, row:recalled.activeFacts[0]};
}
function roundtrip(g) {
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return copy;
}

test('两次披露可按楼回看，较早的转述只得到当时的版本，重复回执不改日期', async () => {
    const g = await initial();
    assert.equal(tell(g,a,b,2,first), true);
    const old = g.knowledgeEdges.get(b).get(factId);
    old.distortedEmbedding = new Float32Array([1,0]);
    old.distortedEmbeddingSpace = 'first';
    old.learnedTriggers = ['蓝信'];
    assert.equal(tell(g,a,b,4,second), true);
    assert.equal(tell(g,a,b,5,second), true);
    assert.equal(g.knowledgeAt(b,factId,1), null);
    assert.equal(g.knowledgeAt(b,factId).learnedAtMsg, 4);
    const versions = g.knowledgeHistory(b,'f1');
    assert.deepEqual(versions.map(e => [e.learnedAtMsg,e.distortedContent]), [[2,first],[4,second]]);
    assert.ok(versions.every(e => !e.history && !e.distortedEmbedding && !e.distortedEmbeddingSpace));
    versions[0].learnedTriggers.push('不应回写');
    assert.deepEqual(g.knowledgeAt(b,factId,2).learnedTriggers, ['蓝信']);
    assert.ok(!g.knowledgeAt(b,factId,2).history);
    for (const copy of [g, roundtrip(g)]) {
        const {row, single, group} = await render(copy,3);
        assert.equal(row?.effectiveText, first);
        assert.match(single,/第2楼获知/);
        for (const text of [single,group]) {
            assert.ok(text.includes(first));
            assert.doesNotMatch(text,/暗格里|书桌|第4楼/);
        }
        assert.equal(tell(copy,b,c,1),false);
        assert.equal(tell(copy,b,c,3),true);
        assert.equal((await render(copy,4,c)).row.effectiveText,first);
    }
});

test('再次亲见取代旧传闻，切换候选、保存、删楼平移与截断后可恢复', async () => {
    let g = await initial();
    assert.ok(tell(g,a,b,2,first));
    await scene(g,5,[b]);
    assert.ok(g.grantKnowledge({npcId:b, factId, sourceType:'WITNESS', learnedAtMsg:5, noticedCue:'亲手打开书桌暗格'}));
    assert.equal((await render(g,4)).row.effectiveText,first);
    assert.equal((await render(g,5)).row.effectiveText,truth);
    assert.equal(g.switchSwipeBranch(5,0,1),false);
    assert.equal((await render(g,5)).row.effectiveText,first);
    assert.ok(tell(g,a,b,5,second));
    g = roundtrip(g);
    assert.equal(g.switchSwipeBranch(5,1,0),true);
    assert.equal(g.knowledgeAt(b,factId).sourceType,'WITNESS');
    g.shiftFloorsAfterDelete(0);
    assert.deepEqual(g.knowledgeHistory(b,factId).map(e=>e.learnedAtMsg),[1,4]);
    assert.equal(g.switchSwipeBranch(4,0,1),true);
    assert.equal(g.knowledgeAt(b,factId).distortedContent,second);
    assert.equal(g.knowledgeAt(b,factId,3).distortedContent,first);
    g.truncateFromFloor(4);
    assert.equal(g.knowledgeAt(b,factId).distortedContent,first);
    g.rollbackFloor(1);
    assert.equal(g.knowledgeAt(b,factId),null);
});

test('非主导证词、冲突传言和旧存档不混入更早视角', async () => {
    const g = await initial();
    assert.ok(tell(g,a,b,2,first));
    assert.ok(tell(g,b,a,4,'信已经被撕了。',true));
    assert.ok(tell(g,b,a,7,'信已经被烧了。',true));
    assert.deepEqual(g.knowledgeHistory(a,factId).map(e=>e.learnedAtMsg),[1,4,7]);
    assert.equal(g.knowledgeAt(a,factId).sourceType,'ACTOR');
    assert.doesNotMatch((await render(g,3,a)).single,/撕|烧/);
    assert.match((await render(g,5,a)).single,/撕/);
    assert.doesNotMatch((await render(g,5,a)).group,/烧/);
    const legacy = g.serialize();
    const edge = legacy.knowledgeEdges[0][1][0][1];
    delete edge.history;
    delete edge.historyIndex;
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(legacy);
    assert.deepEqual(copy.knowledgeHistory(a,factId).map(e=>e.learnedAtMsg),[1,7]);
    assert.doesNotMatch((await render(copy,5,a)).single,/烧/);
    g.rollbackFloor(7);
    assert.equal(g.knowledgeAt(a,factId).conflictRumor.distortedContent,'信已经被撕了。');
    g.rollbackFloor(4);
    assert.equal(g.knowledgeAt(a,factId).conflictRumor,undefined);
});

test('剧情遗忘只影响指定楼层之后，后续重新告知及撤回可逆', async () => {
    let g = await initial();
    assert.ok(tell(g,a,b,2,first));
    assert.equal(g.forgetKnowledge(b,factId,1),false);
    assert.ok(g.forgetKnowledge(b,factId,4));
    assert.equal(g.knowledgeAt(b,factId),null);
    assert.equal(tell(g,b,c,5),false);
    assert.deepEqual((await render(g,4)).row,undefined);
    assert.equal((await render(g,3)).row.effectiveText,first);
    assert.ok(tell(g,a,b,7,first));
    g = roundtrip(g);
    assert.equal(g.knowledgeAt(b,factId,6),null);
    assert.equal(g.knowledgeAt(b,factId,7).learnedAtMsg,7);
    g.truncateFromFloor(7);
    assert.equal(g.knowledgeAt(b,factId),null);
    g.rollbackFloor(4);
    assert.equal(g.knowledgeAt(b,factId).learnedAtMsg,2);
});

test('历史补录和同楼时间顺序不依赖强证据存放在根节点', () => {
    const event = (learnedAtMsg, sourceType) => ({factId,learnedAtMsg,sourceType,distortedContent:sourceType === 'HEARSAY' ? first : null});
    const records = [event(7,'HEARSAY'),event(5,'WITNESS'),event(5,'HEARSAY'),event(2,'HEARSAY')];
    const live = rebuildKnowledge(records);
    assert.equal(knowledgeAsOf(live,3).sourceType,'HEARSAY');
    assert.equal(knowledgeAsOf(live,5).conflictRumor.learnedAtMsg,5);
    assert.deepEqual(historyOf(live).map(e=>[e.learnedAtMsg,e.sourceType]),[[2,'HEARSAY'],[5,'WITNESS'],[5,'HEARSAY']]);
    assert.deepEqual(rebuildKnowledge(historyOf(live)),live);
});
