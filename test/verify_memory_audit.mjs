import assert from 'node:assert/strict';
import {auditMemory} from '../memory_audit.js';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
const g = new LongTermEpistemicGraph();
await g.ingestEvent({event:{id:'e',messageId:1,participants:['甲']},facts:[{id:'a',content:'发现线索',narrative:{key:'clue',status:'open',importance:3},state:{entity:'甲',field:'location',value:'山洞'}}],epistemicGrants:[{npcId:'甲',factId:'a',sourceType:'ACTOR'}]});
assert.equal(auditMemory(g).totals.openThreads,1);
await g.ingestEvent({event:{id:'e2',messageId:2,participants:['甲']},facts:[{id:'b',content:'线索揭晓',narrative:{key:'clue',status:'resolved',importance:3},state:{entity:'甲',field:'location',value:'客栈'},supersedesFactId:'a'}]});
assert.equal(auditMemory(g).totals.openThreads,0);
assert.equal(auditMemory(g).totals.conflicts,0);
g.rollbackFloor(2);
assert.equal(auditMemory(g).totals.openThreads,1);
const copy=new LongTermEpistemicGraph();copy.deserialize(g.serialize());assert.equal(auditMemory(copy).totals.openThreads,1);
console.log('[PASS] memory audit, plot thread, state and rollback');

// Earlier saves can contain one realtime, raw, and multi-floor summary copy.
// Only the stamped row links these records. The report must not rewrite them.
const line = '沈星收起了旧船票。';
async function record(graph, id, source = {}, { floor = 2, npc = '沈星', content = line, grant = {} } = {}) {
    await graph.ingestEvent({
        event: { id: 'event-' + id, messageId: floor, participants: [npc], ...source },
        facts: [{ id, content }],
        epistemicGrants: [{ npcId: npc, factId: id, sourceType: 'ACTOR', ...grant }],
    });
}
const review = report => report.issues.filter(i => i.kind === 'suspected_duplicate');
{
    const graph = new LongTermEpistemicGraph();
    await record(graph, 'live', { floorStamp: 'row-2', swipe: 1 });
    await record(graph, 'raw', { backfill: { refs: [[2, 'row-2']], swipe: 1 } });
    await record(graph, 'summary', { backfill: { book: 'B', refs: [[2, 'row-2'], [3, 'row-3']] } }, { floor: 3 });
    const before = JSON.stringify(graph.serialize());
    const report = auditMemory(graph);
    assert.equal(JSON.stringify(graph.serialize()), before);
    assert.deepEqual(report.duplicates, [], 'overlapping receipts must not receive a merge action');
    assert.deepEqual(review(report).map(i => i.factId), ['raw', 'summary']);
    assert.ok(review(report).every(i => i.detail.includes('第2楼') && i.detail.includes(line)));
    const limited = auditMemory(graph, { maxItems: 1 });
    assert.equal(limited.issues.length, 1);
    assert.equal(limited.totals.issues, 2);
    assert.equal(limited.totals.suspectedDuplicates, 2);
}
{
    const graph = new LongTermEpistemicGraph();
    await record(graph, 'live', { floorStamp: 'row-2', swipe: 0 });
    await record(graph, 'branch', { floorStamp: 'row-2', swipe: 1 });
    await record(graph, 'edited', { floorStamp: 'other-stamp', swipe: 0 });
    await record(graph, 'repeated', { floorStamp: 'row-2' }, { floor: 5 });
    await record(graph, 'different', { floorStamp: 'row-2' }, { content: '沈星没有收起旧船票。' });
    await record(graph, 'stale', { backfill: { refs: [[2, 'row-2']], sourceDeleted: true } });
    await record(graph, 'unrelated', { backfill: { book: 'B', refs: [[1, 'row-1'], [2, 'new-stamp']] } });
    assert.deepEqual(auditMemory(graph).duplicates, []);
    assert.deepEqual(review(auditMemory(graph)), []);
}
for (const alternative of [
    { npc: '陆离' },
    { grant: { sourceType: 'HEARSAY', sourceNpc: '陆离', distortedContent: '船票已经丢了。' } },
    { grant: { sourceType: 'RUMOR_FALSE', sourceNpc: '陆离', distortedContent: '船票已经丢了。' } },
]) {
    const graph = new LongTermEpistemicGraph();
    await record(graph, 'a', { floorStamp: 'original' });
    await record(graph, 'b', { floorStamp: 'original' }, alternative);
    const before = JSON.stringify(graph.serialize());
    const report = auditMemory(graph);
    assert.deepEqual(report.duplicates, []);
    assert.equal(review(report).length, 1);
    assert.equal(JSON.stringify(graph.serialize()), before, 'preserve distinct grants and testimony');
}
{
    const graph = new LongTermEpistemicGraph();
    await record(graph, 'a', { npcRepair: { sourceKind: 'original', refs: [[2, 'same']] } });
    await record(graph, 'b', { backfill: { refs: [[2, 'same']] } });
    const report = auditMemory(graph);
    assert.deepEqual(report.duplicates, [['b', 'a']], 'prefer the direct source for the existing manual action');
    assert.equal(review(report).length, 0);
}
{
    const graph = new LongTermEpistemicGraph();
    const first = { floorStamp: 'turn', location: '车站', timestamp: '第1天·早晨' };
    await record(graph, 'first', first);
    await record(graph, 'other-place', { ...first, location: '码头' });
    await record(graph, 'other-time', { ...first, timestamp: '第2天·早晨' });
    assert.equal(review(auditMemory(graph)).length, 0);
    assert.deepEqual(auditMemory(graph).duplicates, []);
}
{
    const graph = new LongTermEpistemicGraph();
    const segments = ['车站', '码头', '车站'].map((location, sceneIndex) => ({
        location, sceneIndex, timestamp: '第1天·早晨', participants: ['沈星'],
    }));
    await graph.ingestEvent({
        event: { id: 'turn', messageId: 2, floorStamp: 'one-row', ...segments.at(-1) },
        facts: segments.map((_, segmentIndex) => ({ id: 's' + segmentIndex, segmentIndex, content: line })),
        epistemicGrants: segments.map((_, segmentIndex) => ({
            npcId: '沈星', factId: 's' + segmentIndex, sourceType: 'ACTOR', segmentIndex,
        })),
    }, { segments });
    assert.equal(graph.facts.size, 3);
    const report = auditMemory(graph);
    assert.deepEqual(report.duplicates, []);
    assert.deepEqual(review(report), [], 'distinct Continue segments can repeat the same action at the same location');
}
console.log('[PASS] legacy duplicate diagnostics respect stamped evidence, branches, segments and audiences');
