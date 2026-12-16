import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildFloorCoverageIndex, completeBackfillUnit, decodeBatch, floorStamp, mergeBackfillItem, planSources,
} from '../backfill.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { applyNpcRepair, decodeNpcRepair } from '../npc_repair.js';

const name = '阿宁';
const first = '阿宁把信封放进抽屉。';
const second = '阿宁把信封移到书架。';
const row = text => ({ name: '旁白', mes: '<ta_zh>' + text + '</ta_zh><ta_record>' + first + '</ta_record>' });
const actor = { npcId: name, sourceType: 'ACTOR' };

function fixture(texts = [first, second]) {
    const chat = texts.map(row);
    const graph = new LongTermEpistemicGraph();
    graph.registerNpc(name);
    function source(text, floor = null) {
        if (floor !== null) {
            const raw = planSources({ chat }, '', null)[floor];
            return { ...raw, passage: text, swipe: chat[floor].swipe_id ?? 0 };
        }
        const refs = chat.map((r, i) => [i, floorStamp(r)]);
        return { key: 'eg-backfill:["book","summary","part",0]:0', book: 'summary',
            refs, text, passage: text, stamp: 'archive', contributingBatches: ['part'] };
    }
    async function live(floor, content, fields = {}) {
        const id = 'fact:' + floor;
        const refused = await graph.ingestEvent({
            event: { id: 'live:' + floor, participants: [name], messageId: floor, swipe: 0, floorStamp: floorStamp(chat[floor]) },
            facts: [{ id, content, ...fields }], epistemicGrants: [{ ...actor, factId: id }],
        });
        assert.deepEqual(refused, []);
        return id;
    }
    async function fill(unit, fields = {}, repeat = false) {
        const facts = (repeat ? ['a', 'b'] : ['a']).map(id => ({ id, content: unit.passage, quote: unit.passage, ...fields }));
        const json = { participants: [name], facts, grants: facts.map(f => ({ ...actor, factId: f.id, quote: unit.passage })) };
        const [item] = decodeBatch(JSON.stringify(json), [unit], { chat });
        Object.assign(item.event.backfill, { usable: true, swipe: unit.swipe });
        const merged = mergeBackfillItem(graph, item, chat);
        assert.deepEqual(await graph.ingestEvent(merged), []);
        graph.rebuildDerivedIndexes();
        return merged;
    }
    function repair(unit) {
        const memories = [{ content: unit.passage, quote: unit.passage, sourceType: 'ACTOR' }];
        const decoded = decodeNpcRepair(JSON.stringify({ items: [{ source: 0, memories }] }), [unit], graph.npcs.get(name), chat);
        return applyNpcRepair(graph, name, decoded);
    }
    function revoke(id) {
        assert.ok(graph.revokeKnowledge(name, id));
        graph.facts.get(id).authorRevoked = [name];
        graph.deserialize(graph.serialize());
    }
    return { graph, chat, source, live, fill, repair, revoke };
}

test('实时旧状态被世界书复述时保留同一事实、覆盖链和可完成的回执', async () => {
    const { graph, live, fill, source } = fixture();
    const old = await live(0, first);
    const current = await live(1, second, { supersedesFactId: old });
    const book = source(first);
    await fill(book);
    assert.equal(graph.facts.size, 2);
    assert.equal(graph.facts.get(old).eventId, 'live:0');
    assert.equal(graph.facts.get(old).supersededBy, current);
    assert.deepEqual(graph.events.get(book.key).backfill.sharedFactIds, [old]);
    assert.ok(completeBackfillUnit(graph, book, buildFloorCoverageIndex(graph)));
    const result = await graph.retrieveContextForNpc({ npcId: name, queryText: '信封在哪里？', currentMsgId: 5 });
    assert.deepEqual(result.activeFacts.map(f => f.effectiveText), [second]);
    assert.deepEqual(result.historicalFacts.map(f => f.effectiveText), [first]);
    graph.markTransamBatchInvalidated('part', [0, 1]);
    assert.ok(!graph.isFactSourceDeleted(graph.facts.get(old)));
});

test('跨楼摘要与原文双向共享首楼事实，不把末楼的小总结当成独立证据', async () => {
    for (const archiveFirst of [true, false]) {
        const { graph, fill, source } = fixture();
        const raw = source(first, 0), book = source(first);
        for (const unit of archiveFirst ? [book, raw] : [raw, book]) await fill(unit);
        assert.equal(graph.facts.size, 1);
        const [fact] = graph.facts.values();
        assert.equal(fact.messageId, 0);
        assert.equal(fact.timestamp, '第0楼');
        assert.equal(fact.eventId, raw.key);
        assert.equal(graph.knowledgeEdges.get(name).get(fact.id).learnedAtMsg, 0);
        assert.ok(completeBackfillUnit(graph, raw));
        assert.ok(completeBackfillUnit(graph, book));
        graph.markTransamBatchInvalidated('part', [0, 1]);
        assert.ok(!graph.isFactSourceDeleted(fact));
    }
});

test('读档后原文、归档、人物补缺都不能绕过实时事实的撤销或人工修订', async () => {
    const { graph, live, fill, source, repair, revoke } = fixture();
    const id = await live(0, first, { isSecret: true });
    const fact = graph.facts.get(id);
    fact.authorOriginalContent = first;
    fact.content = '阿宁曾将信封收好。';
    revoke(id);
    await fill(source(first, 0));
    await fill(source(first), { subtle: true });
    assert.equal((await repair(source(first, 0))).duplicates, 1);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.facts.get(id).content, '阿宁曾将信封收好。');
    assert.equal(graph.knowledgeEdges.get(name).size, 0);
    assert.ok(!completeBackfillUnit(graph, source(first)), '仅有撤销记录不能当作可用知情');
});

test('归档省略原有保密标记时，不生成可用于额外授权的公开副本', async () => {
    const { graph, live, fill, source } = fixture();
    const id = await live(0, first, { isSecret: true });
    const merged = await fill(source(first));
    assert.equal(merged.facts.length, 0);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.facts.get(id).isSecret, true);
    assert.ok(completeBackfillUnit(graph, source(first)));
});

test('多楼摘要先回填时，人物补缺识别真实来源，撤销后不再次授予', async () => {
    for (const mode of ['npc', 'global']) {
        const { graph, fill, source, repair, revoke } = fixture();
        if (mode === 'npc') await repair(source(first));
        else await fill(source(first));
        const [fact] = graph.facts.values();
        assert.equal(fact.messageId, 0);
        revoke(fact.id);
        assert.equal((await repair(source(first, 0))).duplicates, 1);
        await fill(source(first, 0));
        assert.equal(graph.facts.size, 1);
        assert.equal(graph.knowledgeEdges.get(name).size, 0);
    }
});

test('同文不同楼及同楼不同 swipe 互不覆盖，同一来源重复返回同句只写一次', async () => {
    const { graph, live, fill, source, revoke, chat } = fixture([first, first]);
    const id = await live(0, first);
    revoke(id);
    await fill(source(first, 1), {}, true);
    assert.deepEqual([...graph.facts.values()].map(f => f.messageId), [0, 1]);
    assert.ok(!graph.knowledgeEdges.get(name).has(id));
    assert.equal(graph.knowledgeEdges.get(name).size, 1);
    chat[0].swipe_id = 1;
    await fill({ ...source(first, 0), swipe: 1 });
    assert.equal(graph.facts.size, 3);
    assert.ok(!graph.knowledgeEdges.get(name).has(id));
});

test('未逐字复述的归档只在同指纹范围内复用唯一一致的原有事实', async () => {
    const { graph, live, fill, source, revoke } = fixture();
    const summary = '阿宁将信放到抽屉内。';
    const id = await live(0, summary);
    revoke(id);
    await fill(source(summary));
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.knowledgeEdges.get(name).size, 0);
});

test('多楼出现同一句时，归档不把前楼的两次行为当成末楼新事实', async () => {
    const { graph, live, fill, source, revoke } = fixture([first, first, second]);
    const id = await live(0, first);
    await live(1, first);
    revoke(id);
    await fill(source(first));
    assert.deepEqual([...graph.facts.values()].map(f => f.messageId), [0, 1]);
    assert.ok(!graph.knowledgeEdges.get(name).has(id));
    assert.ok(completeBackfillUnit(graph, source(first)));
});

test('同楼续写在不同时间地点重复同句时，不任选一段给新角色授予知情', async () => {
    const visitor = '小苏';
    const text = visitor + '问起了信封。' + first;
    const { graph, chat, source } = fixture([text + text]);
    graph.registerNpc(visitor);
    const participants = [name, visitor];
    const segments = ['阁楼', '餐厅'].map((location, i) => ({
        sceneIndex: i, timestamp: '第' + (1 + i) + '天', location, participants,
    }));
    const facts = segments.map((s, segmentIndex) => ({ id: 'f' + segmentIndex, segmentIndex, content: first, timestamp: s.timestamp }));
    await graph.ingestEvent({
        event: { id: 'live', messageId: 0, participants, floorStamp: floorStamp(chat[0]), location: '餐厅' }, facts,
        epistemicGrants: facts.map(f => ({ ...actor, factId: f.id, segmentIndex: f.segmentIndex })),
    }, { segments });
    const book = source(text);
    const [item] = decodeBatch(JSON.stringify({ participants,
        facts: [{ id: 'f', quote: text, content: first }],
        grants: [{ sourceType: 'WITNESS', npcId: visitor, factId: 'f', quote: text }],
    }), [book], { chat });
    item.event.backfill.usable = true;
    const merged = mergeBackfillItem(graph, item, chat);
    assert.deepEqual(merged.epistemicGrants, []);
    await graph.ingestEvent(merged);
    assert.deepEqual([...graph.facts.values()].map(f => graph.events.get(f.eventId).location), ['阁楼', '餐厅']);
    assert.ok(completeBackfillUnit(graph, book));
    const memories = [{ content: first, quote: text, sourceType: 'WITNESS' }];
    const decoded = decodeNpcRepair(JSON.stringify({ items: [{ source: 0, memories }] }), [book], graph.npcs.get(visitor), chat);
    assert.equal((await applyNpcRepair(graph, visitor, decoded)).rejected, 1);
    assert.equal(graph.knowledgeEdges.get(visitor).size, 0);
});
