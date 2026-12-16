import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { buildFloorCoverageIndex, decodeBatch, filterConvertedArchive, floorStamp, mergeBackfillItem } from '../backfill.js';
import { applyNpcRepair, buildNpcRepairPrompt } from '../npc_repair.js';
import { allowSummaryParaphrase, visibleKnowledge } from '../memory_equivalence.js';
import {
    planNpcChapterCandidates, buildChapterConsolidationMessages, heuristicConsolidateChapter,
    parseChapterConsolidationResponse, selectRelevantNpcChapters,
} from '../chapter_consolidation.js';

const a = '沈星', b = '陆离', id = 'letter';
const truth = '沈星把蓝信封藏进暗格。';
const rumor = '沈星把蓝信封放进抽屉。';
const chat = [truth, '渡口', '青石桥', '小巷', '听闻', '散步', '开箱', '离开', '遗忘', '重逢']
    .map(mes => ({ name: '旁白', mes }));

async function timeline() {
    const graph = new LongTermEpistemicGraph();
    for (let i = 0; i < chat.length; i++) {
        const people = i ? [a, b] : [a];
        const facts = i ? [{ id: 'street' + i, content: '两人在第' + i + '站坐船。' }]
            : [{ id, content: truth, isSecret: true }];
        await graph.ingestEvent({
            event: { id: 'turn' + i, messageId: i, floorStamp: floorStamp(chat[i]), participants: people },
            facts, epistemicGrants: people.map(npcId => ({ npcId, factId: facts[0].id, sourceType: 'ACTOR' }))
        });
    }
    assert.ok(graph.propagateFact({ fromNpcId: a, toNpcId: b, factId: id, learnedAtMsg: 4, partialOrDistortedText: rumor }));
    assert.ok(graph.grantKnowledge({ npcId: b, factId: id, learnedAtMsg: 6, sourceType: 'WITNESS', noticedCue: '亲手开箱' }));
    graph.addCommitment({ content: '记得检查暗格夹层。', createdAtMsg: 4, knowers: [b], factId: id });
    assert.ok(graph.forgetKnowledge(b, id, 8));
    return graph;
}

test('分析快照和约定按查询楼切换转述、亲见和遗忘', async () => {
    const graph = await timeline();
    const env = { graph, speaker: b, activeChat: 'c', context: { chat, chatId: 'c' }, enabled: true, access: 'npc' };
    const read = toIndex => analysisSnapshot(env, { chatId: 'c', perspective: 'npc', npcId: b, toIndex }).text;
    assert.doesNotMatch(read(3), /信封|暗格/);
    assert.match(read(4), /抽屉/);
    assert.doesNotMatch(read(5), /暗格/);
    assert.match(read(6), /暗格夹层/);
    assert.doesNotMatch(read(8), /信封|暗格/);
    assert.ok(graph.forgetKnowledge(b, 'street1', 8));
    const publicRead = toIndex => analysisSnapshot(env, { chatId:'c', toIndex, writing: true });
    assert.match(publicRead(7).text, /第1站/);
    assert.doesNotMatch(JSON.stringify(publicRead(8)), /第1站/);
    assert.ok(publicRead(8).blockedIndices.includes(1));
});

test('结晶仅接受时间截点前的版本，旧摘要不能绕过后续的遗忘或泄漏未来真相', async () => {
    const graph = await timeline();
    const chapter = currentFloor => planNpcChapterCandidates(graph, b, {
        minFactsPerChapter: 4, currentFloor, keepRecentFloors: 0
    })[0];
    const input = floor => buildChapterConsolidationMessages(b, chapter(floor))[1].content;
    assert.match(input(5), /抽屉/);
    assert.doesNotMatch(input(5), /暗格/);
    assert.match(input(7), /暗格/);
    assert.doesNotMatch(input(8), /信封/);
    const early = heuristicConsolidateChapter(b, chapter(5));
    const later = parseChapterConsolidationResponse(JSON.stringify({ summary: truth }), chapter(7));
    const select = (ch, currentMsgId) => selectRelevantNpcChapters([ch], { graph, npcId: b, currentMsgId });
    assert.equal(select(early, 5).length, 1);
    assert.equal(select(early, 7).length, 0);
    assert.equal(select(later, 7).length, 1);
    assert.equal(select(later, 8).length, 0);
    // 模拟旧版备份的最晚知情楼缺失，不能只看章节尾楼。
    const stale = { ...later, floorRange:[0, 3], maxLearnedAtMsg: 3, factIds: [id] };
    assert.equal(select(stale, 5).length, 0);
    delete stale.evidenceDigest;
    assert.equal(select(stale, 5).length, 0);
    const saved = graph.upsertNpcChapter(b, later);
    assert.equal(saved.evidenceDigest, later.evidenceDigest);
    assert.equal(select(saved, 8).length, 0);
});

test('早期动作、转述和同义摘要都不能借补缺恢复已遗忘的知情，后续独立事件不受影响', async () => {
    const graph = await timeline();
    const raw = (floor, text) => ({ key: 's' + floor, stamp: 'unit' + floor, refs: [[floor, floorStamp(chat[floor])]], text });
    const source = raw(0, truth);
    const alt = '沈星将蓝信封藏入暗格。';
    const summary = { ...source, book: '三红', key: 'book', text: b + '看见' + alt,
        refs: [0, 1].map(i => [i, floorStamp(chat[i])]) };
    const payload = JSON.parse(buildNpcRepairPrompt(graph, b, [source]));
    assert.deepEqual(payload.alreadyKnown, []);
    const repair = (s, content) => applyNpcRepair(graph, b, [{ source: s, rejected: 0,
        candidates: [{ content, quote: s.text, sourceType: 'WITNESS' }] }]);
    assert.equal((await repair(source, truth)).duplicates, 1);
    assert.equal((await repair(raw(4, rumor), rumor)).duplicates, 1);
    assert.equal((await repair(summary, alt)).duplicates, 1);
    const [item] = decodeBatch(JSON.stringify({
        participants: [b], facts: [{ id: 'f', quote: alt, content: alt }],
        grants: [{ npcId: b, factId: 'f', sourceType: 'WITNESS', quote: summary.text }],
    }), [summary], { chat });
    const merged = mergeBackfillItem(graph, item, chat);
    assert.deepEqual(merged.epistemicGrants, []);
    assert.equal(graph.knowledgeAt(b, id), null);
    assert.equal((await repair(raw(9, alt), alt)).added, 1);
});

test('遗忘标记即使带有旧版获知字段也不能成为覆盖回执或正文替代证据', async () => {
    const graph = await timeline();
    const fact = graph.facts.get('street1');
    for (const npc of [a, b]) {
        const edge = graph.knowledgeEdges.get(npc).get(fact.id);
        edge.forgotten = true;
        edge.confidence = 1;
    }
    assert.equal(allowSummaryParaphrase(fact, graph.knowledgeEdges), false);
    assert.ok(!buildFloorCoverageIndex(graph).usableEvents.has(fact.eventId));
    assert.equal(visibleKnowledge({ knowledgeEdges: graph.knowledgeEdges }, b, fact.id), null);
});

test('兼容模式过滤对应楼的三红复述及重复待决提醒，保留无关段落', async () => {
    const graph = await timeline();
    const key = 'ta_big_summary_v1';
    const rows = chat.map(row => ({ ...row }));
    const linked = '陆离曾得知密信的去向。';
    const independent = '渡口改为早班船。';
    const source = [[0, floorStamp(rows[0])]];
    Object.assign(rows[0], { is_system: true, extra: { [key]: { batch: 'a', floor: 0 } } });
    graph.events.get('turn0').coverageComplete = false;
    const ctx = {
        chat: rows, chatId: 'c', chatMetadata: { [key]: { book: 'archive', ownerChatId: 'c' } },
        loadWorldInfo: async () => ({ entries: [{ content: linked, extra: { [key]: { batch: 'a', index: 0, source } } }] })
    };
    const read = async activeNpc => {
        const data = { type: 'normal', messages: [{ role: 'system', content:
            '[TRANS-AM CHAT EVENT ARCHIVE]\nTRANS-AM\n\n' + linked + '\n\n' + independent + '\n\n【当前未决定事项】\n' + rumor }] };
        await filterConvertedArchive(data, ctx, graph, { activeNpc });
        return data.messages[0].content;
    };
    const filtered = await read(b);
    assert.ok(filtered.includes(independent));
    assert.ok(!filtered.includes(linked));
    assert.ok(!filtered.includes(rumor));
    assert.ok((await read(a)).includes(linked));
});
