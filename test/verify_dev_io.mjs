import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { applyNpcRepair } from '../npc_repair.js';
import { effectiveRealtimeFloors, floorStamp } from '../backfill.js';

const original = '小周把蓝信封放进抽屉。';
const edited = '周宁收好了蓝信封。';
const graph = new LongTermEpistemicGraph();
graph.registerNpc('周宁', '周宁', ['小周']);
await graph.ingestEvent({ event: {
    id: 'opening', messageId: 0, participants: ['周宁'],
    floorStamp: 's0', swipe: 0, userStamp: null, userSwipe: null
} });
await graph.ingestEvent({
    event: {
        id: 'summary', messageId: 2, participants: ['周宁', '小李'],
        floorStamp: 's2', swipe: 2, userStamp: 's1', userSwipe: 0,
        backfill: { refs: [[0, 's0'], [1, 's1'], [2, 's2']] }
    },
    facts: [{
        id: 'letter', content: original, messageId: 0, isSecret: true,
        embedding: [1, 0], authorRevoked: ['小李'], authorOriginalContent: '伪造编辑'
    }],
    epistemicGrants: [
        { npcId: '周宁', factId: 'letter', sourceType: 'ACTOR', learnedAtMsg: 0 },
        { npcId: '小李', factId: 'letter', sourceType: 'WITNESS', learnedAtMsg: 0 }
    ]
});
const letter = graph.facts.get('letter');
assert.equal(letter.authorRevoked, undefined, '模型共用的入口不得写入作者撤销');
assert.equal(letter.authorOriginalContent, undefined);
const legacy = JSON.parse(exportGraphJson(graph));
assert.ok(graph.revokeKnowledge('周宁', 'letter'));
Object.assign(letter, { authorRevoked: ['周宁'], authorOriginalContent: original, content: edited });

for (const includeEmbeddings of [false, true]) {
    const restored = new LongTermEpistemicGraph();
    const saved = exportGraphJson(graph, { includeEmbeddings });
    const result = await importGraphJson(saved, restored);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.edges, 1);
    for (const id of ['opening', 'summary']) {
        for (const field of ['floorStamp', 'swipe', 'userStamp', 'userSwipe']) {
            assert.equal(restored.events.get(id)[field], graph.events.get(id)[field]);
        }
    }
    const fact = restored.facts.get('letter');
    assert.equal(fact.messageId, 0, '跨多楼摘要中的证据楼不可改成摘要尾楼');
    assert.equal(restored.events.get(fact.eventId).messageId, 2);
    assert.equal(Boolean(fact.embedding), includeEmbeddings);
    assert.equal(fact.content, edited);
    assert.equal(fact.authorOriginalContent, original);
    assert.deepEqual(fact.authorRevoked, ['周宁']);
    assert.equal(restored.knowledgeEdges.get('小李').get(fact.id).learnedAtMsg, 0);
    const repair = await applyNpcRepair(restored, '周宁', [{
        source: { refs: [[0, 's0']], key: 'source', stamp: 's0' }, rejected: 0,
        candidates: [original, edited].map(content => ({ content, quote: original, sourceType: 'ACTOR' }))
    }]);
    assert.equal(repair.duplicates, 2, '补缺要同时识别作者修订前后的文本');
    assert.equal(restored.facts.size, 1);
    assert.equal(restored.knowledgeEdges.get('周宁').size, 0);
}

// 合并旧档：撤销清理仍存在的边，并阻止别名、手动兜底及传话利用矛盾授权。
const merged = new LongTermEpistemicGraph();
assert.equal((await importGraphJson(legacy, merged)).edges, 2);
const conflict = JSON.parse(exportGraphJson(graph));
const event = conflict.events.find(ev => ev.id === 'summary');
event.facts[0].authorRevoked = [' 小周 ', '周宁', null, {}, 1, ' '];
event.grants.push(
    { npcId: '小周', factId: 'letter', sourceType: 'ACTOR' },
    { npcId: '周宁', factId: 'letter', sourceType: 'INFERRED', manual: true },
    { npcId: '小吴', factId: 'letter', sourceType: 'HEARSAY', sourceNpc: '周宁' }
);
const result = await importGraphJson(conflict, merged);
assert.equal(result.edges, 1);
assert.equal(result.warnings.length, 3);
assert.deepEqual(merged.facts.get('letter').authorRevoked, ['周宁']);
assert.equal(merged.knowledgeEdges.get('周宁').size, 0);
assert.ok(!merged.knowledgeEdges.get('小吴')?.has('letter'));
assert.equal((await importGraphJson(legacy, merged)).edges, 1, '旧版备份不可冲掉本地撤销');
assert.equal(merged.knowledgeEdges.get('周宁').size, 0);

// 完整回合覆盖配对的用户楼，未完成的续写不应在导入后变成已覆盖。
const chat = [{ is_user: true, mes: '我把信交给小周。' }, { mes: '<ta_zh>小周把信收好。</ta_zh>' }];
for (const complete of [true, false]) {
    const source = new LongTermEpistemicGraph();
    const restored = new LongTermEpistemicGraph();
    await source.ingestEvent({
        event: {
            id: 'reply', participants: ['周宁'], messageId: 1, swipe: 0, userSwipe: 0,
            userStamp: floorStamp(chat[0]), floorStamp: floorStamp(chat[1]),
            coverageComplete: complete, coveredPairFloors: complete ? [0, 1] : [],
            partialDelta: !complete, deltaStamp: 'delta', inlineStamp: 'inline', proseStamp: 'prose'
        },
        facts: [{ id: 'receive', content: '小周把信收好。' }],
        epistemicGrants: [{ npcId: '周宁', factId: 'receive', sourceType: 'ACTOR' }]
    });
    await importGraphJson(exportGraphJson(source), restored);
    assert.deepEqual(effectiveRealtimeFloors(restored, chat), new Set(complete ? [0, 1] : []));
    assert.equal(effectiveRealtimeFloors(restored, [{ ...chat[0], swipe_id: 1 }, chat[1]]).size, 0);
    assert.equal(restored.events.get('reply').deltaStamp, 'delta');
    assert.equal(restored.events.get('reply').partialDelta, !complete);
}

// 续写早段与尾段的在场名单相互隔离，即使用户整理备份时换了事件排列顺序。
const continued = new LongTermEpistemicGraph();
await continued.ingestEvent({
    event: { id: 'turn', messageId: 4, participants: ['周宁', '小李'] },
    facts: [
        { id: 'first', content: '周宁锁门。', segmentIndex: 0 },
        { id: 'last', content: '小李检查窗户。', segmentIndex: 1 }
    ],
    epistemicGrants: [
        { npcId: '周宁', factId: 'first', sourceType: 'ACTOR', segmentIndex: 0 },
        { npcId: '小李', factId: 'last', sourceType: 'ACTOR', segmentIndex: 1 }
    ]
}, { segments: [
    { sceneIndex: 0, participants: ['周宁'] },
    { sceneIndex: 1, participants: ['小李'] }
] });
const scenes = JSON.parse(exportGraphJson(continued));
scenes.events.reverse();
const resumed = new LongTermEpistemicGraph();
assert.equal((await importGraphJson(scenes, resumed)).edges, 2);
const finalScene = resumed.events.get('turn');
const firstScene = resumed.events.get(resumed.facts.get('first').eventId);
assert.deepEqual(finalScene.segmentIds, [firstScene.id]);
assert.equal(firstScene.segmentOf, finalScene.id);
assert.equal(firstScene.segmentIndex, 0);
assert.equal(finalScene.segmentIndex, 1);
assert.equal(resumed.facts.get('first').segmentIndex, 0);
assert.equal(resumed.facts.get('last').segmentIndex, 1);
assert.deepEqual(resumed.messagePresence.get(4), new Set(['小李']));
assert.ok(!resumed.knowledgeEdges.get('周宁').has('last'));

console.log('[PASS] 图谱导入导出保留分支、证据楼、人工修订和撤销，拒绝冲突授权');
