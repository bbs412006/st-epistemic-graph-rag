import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { addEvidence, knowledgeAsOf } from '../knowledge_history.js';

const a = '陆离', alias = '小陆', b = '沈星', c = '顾宁';
const makeGraph = async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc(a, a, ['陆同学']);
    const refused = await g.ingestEvent({
        event: { id: 'scene', messageId: 1, participants: [a, b, c, alias] },
        facts: [
            { id: 'clue', content: '金锁上有指纹。', isSecret: true },
            { id: 'guess', content: '有人碰过金锁。' },
            { id: 'end', content: '箱子可能被打开过。' },
        ],
        epistemicGrants: [
            { factId: 'clue', npcId: a, sourceType: 'WITNESS' },
            { factId: 'clue', npcId: alias, sourceType: 'WITNESS' },
            { factId: 'guess', npcId: a, sourceType: 'INFERRED', basisFactIds: ['clue'] },
            { factId: 'end', npcId: c, sourceType: 'WITNESS' },
        ],
    });
    assert.equal(refused.length, 0);
    assert.ok(g.propagateFact({ fromNpcId: a, toNpcId: b, factId: 'guess', learnedAtMsg: 2 }));
    assert.ok(g.grantKnowledge({ npcId: b, factId: 'end', sourceType: 'INFERRED', basisFactIds: ['guess'], learnedAtMsg: 3 }));
    return g;
};

test('Correcting the only premise removes dependent inferences and testimony, not objective facts', async () => {
    const g = await makeGraph();
    const before = JSON.stringify(g.serialize());
    const { dependents } = g.knowledgeImpact('陆同学', 'clue');
    assert.equal(JSON.stringify(g.serialize()), before);
    assert.deepEqual(dependents.map(x => [x.npcId, x.factId, x.kind]), [
        [a, 'guess', 'inference'], [b, 'guess', 'disclosure'], [b, 'end', 'inference'],
    ]);
    g.recordRecallUsage(4, b, ['guess', 'end']);
    assert.ok(g.revokeKnowledge('陆同学', 'clue'));
    assert.equal(g.facts.size, 3);
    assert.deepEqual(g.facts.get('clue').authorRevoked, [a]);
    assert.equal(g.knowledgeEdges.get(a).size, 0);
    assert.equal(g.knowledgeEdges.get(b).size, 0);
    assert.ok(g.knowledgeEdges.get(c).has('end'));
    assert.equal(g.recallLog.has(4), false);
    const res = await g.retrieveContextForNpc({npcId:b, currentMsgId:8, queryText:'箱子'});
    assert.equal(res.activeFacts.length + res.historicalFacts.length, 0);
});

test('Independent evidence survives; a later witness does not retroactively justify earlier conclusions', async () => {
    for (const seenAt of [1, 4]) {
        const g = await makeGraph();
        const edges = g.knowledgeEdges.get(b);
        edges.set('guess', addEvidence(edges.get('guess'), {factId:'guess', sourceType:'WITNESS', learnedAtMsg:seenAt}));
        assert.ok(g.knowledgeImpact(a, 'clue').dependents.some(x => x.npcId === b && x.factId === 'guess' && x.retained));
        assert.ok(g.revokeKnowledge(a, 'clue'));
        assert.equal(knowledgeAsOf(edges.get('guess'), 5).sourceType, 'WITNESS');
        assert.equal(Boolean(knowledgeAsOf(edges.get('guess'), 2)), seenAt === 1);
        assert.equal(edges.has('end'), seenAt === 1);
    }
});

test('Explicit corrections prevail in either merge direction until a manual grant', async () => {
    for (const [src,dst] of [[a,alias],[alias,a]]) {
        const g = await makeGraph();
        g.revokeKnowledge(a, 'clue');
        const conflicts = g.mergeImpact(src, dst).conflicts;
        assert.deepEqual(conflicts.map(x => x.factId), ['clue']);
        assert.ok(g.knowledgeEdges.get(alias).has('clue'));
        const result = g.mergeNpcs(src, dst);
        assert.deepEqual(result.conflicts, conflicts);
        assert.deepEqual(g.facts.get('clue').authorRevoked, [dst]);
        assert.equal(g.knowledgeEdges.get(dst).has('clue'), false);
        assert.equal(g.grantKnowledge({npcId:dst,factId:'clue',sourceType:'WITNESS'}), false);
        assert.equal(g.grantKnowledge({npcId:dst,factId:'clue',sourceType:'INFERRED',basisFactIds:['end'],learnedAtMsg:7}), false);
        assert.ok(g.grantManualKnowledge(dst, 'clue'));
        assert.ok(!g.facts.get('clue').authorRevoked?.length);
    }
});

test('Correcting evidence retires a cached disclosure, and unrelated swipe content remains intact', async () => {
    const g = await makeGraph();
    g.switchSwipeBranch(2, 0, 1);
    assert.ok(g.swipeBranches.get(2).get('0').edges.some(([n, id]) => n === b && id === 'guess'));
    g.revokeKnowledge(a, 'clue');
    assert.equal(g.switchSwipeBranch(2, 1, 0), true);
    assert.equal(g.knowledgeEdges.get(b).has('guess'), false);
    assert.ok(g.knowledgeEdges.get(c).has('end'));
});

test('Cached alias corrections survive a merge and a serialized round trip', async () => {
    const g = await makeGraph();
    g.revokeKnowledge(alias, 'clue');
    g.switchSwipeBranch(1, 0, 1);
    g.mergeNpcs(alias, a);
    const next = new LongTermEpistemicGraph();
    next.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.ok(next.switchSwipeBranch(1, 1, 0));
    assert.deepEqual(next.facts.get('clue').authorRevoked, [a]);
    assert.equal(next.knowledgeEdges.get(a).has('clue'), false);
    assert.equal(next.knowledgeEdges.get(a).has('guess'), false);
    assert.ok(next.knowledgeEdges.get(c).has('end'));
});
