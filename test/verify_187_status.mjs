import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assessFloorsRealtimeCoverage, effectiveRealtimeFloors, filterConvertedArchive, floorStamp,
    inspectTransamArchive, planTransamGapSources, updateCoverage,
} from '../backfill.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { bootHarness } from './host_fixture.mjs';

const meta = 'ta_big_summary_v1';
const bookName = 'summary';
const recap = '沈星在渡口等候。';
const quiet = { noNewFacts: true, facts: [], grants: [] };
const p29 = { present: ['沈星'], userPresent: [], facts: [], grants: [] };
const delta = data => '<ta_graph_delta>' + JSON.stringify(data) + '</ta_graph_delta>';
const assistant = (mes, payload) => ({
    name: '旁白', is_user: false, extra: {}, mes: mes + (payload ? delta(payload) : '')
});
const user = () => ({ name: '阿澈', is_user: true, extra: {}, mes: '你在哪里？' });
const claim = content => ({
    present: ['沈星'], userPresent: [],
    facts: [{ id: 'a', content, quote: content }],
    grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR', quote: content }]
});

async function fixture(chat, answer = () => quiet) {
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners } = await bootHarness({ chat });
    ctx.saveMetadata = async () => {};
    const settings = host.extension_settings['st-epistemic-graph-rag'];
    Object.assign(settings, { realtimeBuildMode: 'inline', autoHideCoveredFloors: false, summaryApi: { mode: 'tavern' } });
    const sent = [];
    // Each write must use a detached graph, not the fixture's startup singleton.
    Object.assign(host, { LongTermEpistemicGraph, structuredClone, refreshMemoryPanel() {},
        async generateSummary(_, { prompt }) {
            const items = prompt.split(/\nSOURCE \d+\n/).slice(1).map((text, source) => {
                const plain = text.replace(/\n本段原文已命中已知角色句号[\s\S]*$/u, '')
                    .replace(/^\[S\d+\]\s*/gmu, '')
                    .trim();
                sent.push(plain);
                assert.ok(sent.length < 10, '不得循环发送同一来源');
                return { source, participants: [], ...answer(plain) };
            });
            return JSON.stringify({ items });
        }
    });
    for (const [i, row] of chat.entries()) {
        if (row.mes.includes('<ta_graph_delta>')) {
            await host.parseAndApplyGraphMarkup(row.mes, i, graph, { rawChat: chat, stamp: floorStamp(row) });
        }
    }
    const floors = chat.map((_, i) => i);
    const emit = () => {
        listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b1', floors } });
        return actions.getState().inspector.transam.pendingSync;
    };
    function archive() {
        const source = chat.map((row, floor) => {
            row.is_system = true;
            row.extra[meta] = { batch: 'b1', floor };
            return [floor, floorStamp(row)];
        });
        const book = { entries: { 0: { content: recap, extra: { [meta]: { batch: 'b1', index: 0, source } } } } };
        ctx.chatMetadata[meta] = { book: bookName, ownerChatId: ctx.chatId };
        ctx.loadWorldInfo = async () => book;
        return book;
    }
    return { ctx, graph, actions, settings, sent, archive, emit, floors };
}

function states(result, completed, noFacts, partial, unbuilt) {
    assert.deepEqual([...result.completedFloors], completed);
    assert.deepEqual([...result.noFactsFloors], noFacts);
    assert.deepEqual([...result.partialFloors], partial);
    assert.deepEqual([...result.unbuiltFloors], unbuilt);
}

test('四种状态在智能补缺、三红检查、批次提示和实际请求中一致，用户输入不单列', async () => {
    const start = '沈星抵达渡口。';
    const chat = [
        assistant(start, claim(start)), user(), assistant('风声依旧。', p29),
        assistant('月色未变。', { facts: [], grants: [] }), assistant('暮色沉沉。'), assistant('云影未散。', quiet),
    ];
    const { ctx, graph, actions, sent, archive, emit, floors } = await fixture(chat);
    const book = archive();
    const preview = await actions.previewBackfill();
    states(preview, [0], [2, 5], [3], [4]);
    assert.deepEqual([...preview.plannedFloors], [3, 4]);
    assert.deepEqual([...preview.userFloors], [1]);
    for (const check of [assessFloorsRealtimeCoverage(floors, chat, graph),
        inspectTransamArchive(ctx, bookName, book, graph), emit()]) {
        states(check, [0], [2, 5], [3], [4]);
        assert.deepEqual([...check.gapFloors], [3, 4]);
    }
    assert.equal(sent.length, 0);
    await actions.syncTransam();
    assert.deepEqual(sent.splice(0), ['旁白：月色未变。', '旁白：暮色沉沉。']);
    assert.equal(emit(), null, '本批次没有黄、红楼层后应解除提醒');
    const report = await actions.syncTransam();
    assert.equal(report.syncOutcome, 'no_new_facts');
    assert.equal(report.noFactsUnits, 1);
    assert.equal(report.converted, 0);
    assert.equal(report.pending, 0);
    assert.deepEqual([...report.gapFloors], []);
    assert.deepEqual(sent, []);
    assert.deepEqual([...graph.coveredFloors.keys()], [0]);
    assert.equal(graph.facts.size, 1);
    const message = '[TRANS-AM CHAT EVENT ARCHIVE]\nSUMMARY\n\n' + recap;
    const data = { type: 'normal', messages: [{ role: 'system', content: message }] };
    const filtered = await filterConvertedArchive(data, ctx, graph);
    assert.equal(filtered.removed, 0);
    assert.equal(data.messages[0].content, message, '无新增不充当归档交接证据');
});

test('三红自动提醒排除用户输入及正文筛选未命中楼，手动检查仍能看到跳过原因', async () => {
    const { settings, archive, emit, actions, sent } = await fixture([user(), assistant('不参与建图。')]);
    settings.includeTags = 'story';
    archive();
    assert.equal(emit(), null);
    const preview = await actions.previewBackfill();
    states(preview, [], [], [], []);
    assert.deepEqual([...preview.emptyFloors], [1]);
    await actions.syncTransam();
    assert.deepEqual(sent, []);
    assert.match(actions.getState().skipSummary, /未命中正文包含规则（#1）/);
});

test('内联解析失败或过滤后才为空归入提取不完整，不能因无新增标记跳过', async () => {
    const chat = [
        assistant('夜色依旧。<ta_graph_delta>{"facts":['),
        assistant('小雨。', { ...quiet, facts: [{ id: 'a', content: '' }] }),
        assistant('细雨。', { ...quiet, grants: [{ npcId: '沈星', factId: 'lost', sourceType: 'ACTOR' }] }),
    ];
    const { actions, graph, floors } = await fixture(chat);
    const plan = await actions.previewBackfill();
    states(plan, [], [], floors, []);
    states(assessFloorsRealtimeCoverage(floors, chat, graph), [], [], floors, []);
    assert.deepEqual([...plan.plannedFloors], floors);
    assert.equal(graph.coveredFloors.size, 0);
});

test('无新增随图谱导入导出保留，改变对应用户输入或回复分支后失效', async () => {
    const chat = [user(), assistant('夜色依旧。', p29), assistant('河面平静。', quiet)];
    const { graph, floors } = await fixture(chat);
    const restored = new LongTermEpistemicGraph();
    await importGraphJson(exportGraphJson(graph), restored);
    states(assessFloorsRealtimeCoverage(floors, chat, restored), [], [1, 2], [], []);
    assert.equal(effectiveRealtimeFloors(restored, chat).size, 0);
    updateCoverage(restored, [], { chat });
    assert.equal(restored.coveredFloors.size, 0);
    chat[0].mes = '约定变了吗？';
    chat[2].swipe_id = 1;
    assert.deepEqual(assessFloorsRealtimeCoverage(floors, chat, restored).gapFloors, [1, 2]);
});

test('历史无新增回执随存档保留，选取不同原文、切换分支或改写正文需要重新核验', async () => {
    const chat = [assistant('<正文>夜色依旧。</正文><补白>河面平静。</补白>')];
    const { actions, settings, graph, sent } = await fixture(chat);
    settings.includeTags = '正文';
    await actions.start('gap');
    assert.deepEqual(sent.splice(0), ['旁白：夜色依旧。']);
    graph.deserialize(structuredClone(graph.serialize()));
    states(await actions.previewBackfill(), [], [0], [], []);
    await actions.start('gap');
    assert.deepEqual(sent, []);
    assert.equal(graph.facts.size, 0);
    assert.equal(graph.coveredFloors.size, 0);
    settings.includeTags = '补白';
    assert.deepEqual([...(await actions.previewBackfill()).plannedFloors], [0]);
    settings.includeTags = '正文';
    chat[0].swipe_id = 1;
    assert.deepEqual([...(await actions.previewBackfill()).plannedFloors], [0]);
    chat[0].swipe_id = 0;
    chat[0].mes = '<正文>沈星登船。</正文>';
    assert.deepEqual([...(await actions.previewBackfill()).plannedFloors], [0]);
});

test('仅对大总结返回的无新增不替代可读原文的核验', async () => {
    const { actions, sent, archive } = await fixture([assistant('河面平静。')]);
    archive();
    await actions.start('book');
    assert.deepEqual(sent.splice(0), [recap]);
    assert.deepEqual([...(await actions.previewBackfill()).plannedFloors], [0]);
    await actions.syncTransam();
    assert.deepEqual(sent, ['旁白：河面平静。']);
});

test('混合归档只有一楼缺少原文时，整段摘要的引用不能让已完成和无新增楼再次列入待补', async () => {
    const fact = '沈星收好船票。';
    const chat = [assistant('河面平静。', p29), assistant(fact, claim(fact)),
        assistant('<ta_record>【历史摘要】河边有动静。</ta_record>')];
    const { ctx, graph, actions, archive } = await fixture(chat);
    const book = archive();
    const plan = await actions.previewBackfill();
    states(plan, [1], [0], [], [2]);
    assert.equal(plan.archiveUnits, 1);
    assert.deepEqual([...plan.plannedFloors], [2]);
    assert.deepEqual([...plan.coveredFloors], [0, 1]);
    assert.deepEqual(inspectTransamArchive(ctx, bookName, book, graph).gapFloors, [2]);
});

test('补抽返回无新增不能覆盖此前部分成功的事实和知情边', async () => {
    const fact = '沈星推开舱门。';
    const partial = { ...claim(fact), participants: ['沈星'] };
    partial.facts.push({ id: 'b', content: '沈星取出船票。', quote: '原文没有这句话' });
    let retry = false;
    const { graph, actions } = await fixture([assistant(fact)], () => retry ? quiet : partial);
    assert.equal((await actions.start('gap')).partialCount, 1);
    const [id] = graph.facts.keys();
    retry = true;
    await actions.start('gap');
    states(await actions.previewBackfill(), [], [], [0], []);
    assert.equal(graph.facts.get(id)?.content, fact);
    assert.ok(graph.knowledgeEdges.get('沈星')?.has(id));
    assert.equal(graph.coveredFloors.size, 0);
});

test('长正文只确认部分分片时仍为提取不完整，智能补缺和三红仅补剩余分片', async () => {
    const chat = [assistant('夜'.repeat(6000) + '河面平静。')];
    let retry = false;
    const { ctx, graph, actions, sent, archive } = await fixture(chat, text =>
        text.includes('河面平静') && !retry ? { facts: [], grants: [] } : quiet);
    await actions.start('gap');
    assert.equal(sent.length, 2);
    const tail = sent[1];
    assert.match(tail, /河面平静/);
    states(await actions.previewBackfill(), [], [], [0], []);
    const book = archive();
    states(inspectTransamArchive(ctx, bookName, book, graph), [], [], [0], []);
    assert.deepEqual(planTransamGapSources(ctx, bookName, book, graph).map(s => s.text), [tail]);
    retry = true;
    sent.length = 0;
    await actions.syncTransam();
    assert.deepEqual(sent.splice(0), [tail]);
    states(await actions.previewBackfill(), [], [0], [], []);
    await actions.start('gap');
    await actions.syncTransam();
    assert.deepEqual(sent, []);
    assert.equal(graph.coveredFloors.size, 0);
});

test('长楼混合有效和无新增分片时任务完成，保留原文和归档，删楼平移后不重发', async () => {
    const fact = '沈星提起行囊。';
    const chat = [user(), assistant('雨'.repeat(6000) + fact)];
    const { graph, actions, sent, archive } = await fixture(chat, text =>
        text.includes(fact) ? { ...claim(fact), participants: ['沈星'] } : quiet);
    await actions.start('gap');
    assert.equal(sent.splice(0).length, 2);
    states(await actions.previewBackfill(), [1], [], [], []);
    chat.shift();
    graph.shiftFloorsAfterDelete(0);
    const batch = assessFloorsRealtimeCoverage([0], chat, graph);
    states(batch, [0], [], [], []);
    assert.equal(batch.reviewed, true);
    assert.equal(batch.covered, false);
    archive();
    const report = await actions.syncTransam();
    assert.equal(report.converted, 0);
    assert.deepEqual([...report.gapFloors], []);
    assert.equal(graph.coveredFloors.size, 0);
    assert.deepEqual([...graph.facts.values()].map(f => [f.messageId, f.content]), [[0, fact]]);
    assert.deepEqual(sent, []);
});
