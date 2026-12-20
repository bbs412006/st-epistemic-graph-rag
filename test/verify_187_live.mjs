import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { assessFloorsRealtimeCoverage } from '../backfill.js';
import * as lore from '../lore_profile_sync.js';

const quiet = '<ta_zh>沈星点点头。</ta_zh>';
const changed = '<ta_zh>沈星交出了钥匙。</ta_zh>';
const empty = { facts: [], grants: [] };
const explicit = { ...empty, noNewFacts: true };
const p29 = { ...empty, present: ['沈星'], userPresent: ['沈星'] };
const delta = payload => '<ta_graph_delta>' + JSON.stringify(payload) + '</ta_graph_delta>';
const keyPayload = {
    present: ['沈星'], facts: [{ id: 'a', content: '沈星交出了钥匙。' }],
    grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR' }]
};
const keyTurn = changed + delta(keyPayload);
const user = mes => ({ is_user: true, name: '林舟', mes });
const event = graph => [...graph.events.values()].find(e => e.messageId === 1 && !e.segmentOf && !e.backfill);

// Exercise the host handlers in a new chat for each case and drain the actual
// extraction queue so unnecessary provider calls are observable in requests.
const { ctx, graph, handlers, idxSandbox: env, taBridgeObj } = await bootHarness();
taBridgeObj.presetVersion = '1.5.0.9';
ctx.saveMetadata = async () => {};
Object.assign(env, lore, { refreshMemoryPanel() {} });
const requests = [];
let chatId = 0;
async function setup({ mode = 'inline', reply = empty, input = '你好。', includeTags = '' } = {}) {
    Object.assign(ctx, { chatId: 'quiet-' + ++chatId, chatMetadata: {}, chat: [user(input)] });
    requests.length = 0;
    env.generateSummary = async (_api, request) => {
        requests.push(request);
        return JSON.stringify(reply);
    };
    Object.assign(env.getSettings(), {
        autoSeedProfileFromLore: false, autoHideCoveredFloors: false, realtimeBuildMode: mode, includeTags,
        summaryApi: { mode: 'profile', profileId: 'fixture' }
    });
    await handlers.get('chat_changed')();
}

async function deliver(mes, action = 'received', swipe_id = 0) {
    ctx.chat[1] = { name: '沈星', is_user: false, mes, swipe_id };
    await handlers.get('message_' + action)(1);
    await vm.runInNewContext('jobState.silentExtractChain', env);
}

function assertQuiet(graph) {
    assert.equal(event(graph)?.noNewFacts, true);
    assert.equal(event(graph).coverageComplete, false);
    assert.deepEqual([...event(graph).coveredPairFloors], []);
    assert.equal(graph.facts.size, 0);
    assert.equal(graph.coveredFloors.size, 0);
}

test('无标签开局的原文可用于实时授权和后台提取，不能把小总结当作证据', async () => {
    const mes = '沈星交出了钥匙。<ta_record>整理的小总结</ta_record>';
    const claim = { ...keyPayload, grants: [{ ...keyPayload.grants[0], quote: '沈星交出了钥匙。' }] };
    for (const inline of [true, false]) {
        await setup({ mode: 'hybrid', includeTags: 'ta_zh', reply: claim });
        ctx.chat[0] = { name: '沈星', is_user: false, mes: mes + (inline ? delta(claim) : '') };
        await handlers.get('message_received')(0, 'first_message');
        assert.equal(graph.events.size, 0);
        assert.equal(requests.length, 0);
        ctx.chat.push(user('你好。'));
        await handlers.get('message_sent')(1);
        await vm.runInNewContext('jobState.silentExtractChain', env);
        assert.equal(requests.length, 0);
        assert.equal(graph.events.size, 0);
        ctx.chat.push({ name:'沈星', is_user:false, mes:quiet + delta(explicit) });
        await handlers.get('message_received')(2);
        await vm.runInNewContext('jobState.silentExtractChain', env);
        assert.equal(requests.length, inline ? 0 : 1);
        if (!inline) {
            assert.match(requests[0].prompt, /沈星交出了钥匙/);
            assert.doesNotMatch(requests[0].prompt, /整理的小总结/);
        }
        const status = assessFloorsRealtimeCoverage([0], ctx.chat, graph, { storyFilter: { includeTags: 'ta_zh' } });
        assert.deepEqual(status.completedFloors, [0]);
        assert.equal(graph.knowledgeEdges.get('沈星').size, 1);
    }
});

test('完整三红空回合保存出场信息，重载和 JSON 备份保留无新增标记，未产生可隐藏楼层', async () => {
    await setup();
    await deliver(quiet + delta(p29));
    assertQuiet(graph);
    assert.ok(graph.messagePresence.get(1).has('沈星'));
    assert.deepEqual([...event(graph).userMsgPresent], ['沈星']);
    const restored = new Graph();
    restored.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    assertQuiet(restored);
    const imported = new Graph();
    await importGraphJson(exportGraphJson(restored), imported);
    assertQuiet(imported);
});

test('明确声明无新增免补抽，重复收到同一楼也不请求后台', async () => {
    await setup({ mode: 'hybrid' });
    await deliver(quiet + delta(explicit));
    await deliver(quiet + delta(explicit));
    assert.equal(requests.length, 0);
    assertQuiet(graph);
});

test('旧式空数组和仅在场的回合允许后台确认一次，重复事件不再补抽', async () => {
    for (const payload of [empty, { present: ['沈星'] }]) {
        await setup({ mode: 'hybrid' });
        await deliver(quiet + delta(payload));
        await deliver(quiet + delta(payload));
        assert.equal(requests.length, 1, JSON.stringify(payload));
        assertQuiet(graph);
        if (payload.present) assert.ok(graph.messagePresence.get(1).has('沈星'));
    }
});

test('缺字段、坏事实、未闭合标签或未处理的续写都不能被当作无新增', async () => {
    for (const markup of [
        delta(empty), delta({ noNewFacts: true, facts: [] }), delta({ ...explicit, grants: null }),
        delta({ ...p29, noNewFacts: false }), delta({ ...explicit, present: [null] }),
        delta({ ...explicit, facts: [{ text: '坏事实' }] }), delta(explicit).replace('</ta_graph_delta>', ''),
        delta(explicit) + changed, '<ta_graph_delta>{bad}</ta_graph_delta>' + delta(explicit)
    ]) {
        await setup();
        await deliver(quiet + markup);
        assert.notEqual(event(graph)?.noNewFacts, true, markup);
    }
});

test('部分授权失败时保留已通过的知情边，导出再导入仍列为提取不完整', async () => {
    for (const invalid of [
        { npcId: '沈星', factId: 'missing', sourceType: 'WITNESS' },
        { npcId: '陆离', factId: 'a', sourceType: 'WITNESS', quote: '陆离看见了钥匙。' }
    ]) {
        await setup();
        await deliver(changed + delta({ ...keyPayload, grants: [...keyPayload.grants, invalid] }));
        assert.equal(graph.coveredFloors.has(1), false);
        const restored = new Graph();
        await importGraphJson(exportGraphJson(graph), restored);
        for (const current of [graph, restored]) {
            assert.equal(current.knowledgeEdges.get('沈星').size, 1);
            const status = assessFloorsRealtimeCoverage([1], ctx.chat, current);
            assert.deepEqual(status.partialFloors, [1]);
            assert.deepEqual(status.gapFloors, [1]);
        }
    }
});

test('长用户输入或助手正文分片全部明确无新增，保留原文且无需再补', async () => {
    for (const [input, text] of [['你好。', '静'.repeat(4300)], ['听'.repeat(1500), quiet]]) {
        await setup({ mode: 'hybrid', input, reply: explicit });
        await deliver(text);
        assert.equal(requests.length, 2);
        assertQuiet(graph);
        assert.deepEqual(assessFloorsRealtimeCoverage([1], ctx.chat, graph).gapFloors, []);
    }
});

test('扩大正文提取范围后，后台只读过旧范围的无新增结论不能阻止补缺', async () => {
    const storyFilter = { includeTags: 'story' };
    await setup({ mode: 'hybrid', ...storyFilter });
    await deliver('<story>沈星点点头。</story>随后交出了钥匙。');
    assert.match(requests[0].prompt, /沈星点点头/);
    assert.doesNotMatch(requests[0].prompt, /交出了钥匙/);
    const restored = new Graph();
    await importGraphJson(exportGraphJson(graph), restored);
    assert.deepEqual(assessFloorsRealtimeCoverage([1], ctx.chat, restored, { storyFilter }).noFactsFloors, [1]);
    assert.deepEqual(assessFloorsRealtimeCoverage([1], ctx.chat, restored).gapFloors, [1]);
});

test('改写正文、追加续写或编辑配对用户输入后，原无新增结论立即失效', async () => {
    for (const action of ['edited', 'received', 'user']) {
        await setup();
        await deliver(quiet + delta(explicit));
        assertQuiet(graph);
        if (action === 'user') {
            ctx.chat[0] = user('交出钥匙。');
            await handlers.get('message_edited')(0);
        } else {
            await deliver(action === 'edited' ? changed + delta(explicit) : quiet + delta(explicit) + changed, action);
        }
        assert.notEqual(event(graph)?.noNewFacts, true, action);
    }
});

test('后台无新增只对原回复生效，切回原分支无需重发请求', async () => {
    await setup({ mode: 'hybrid' });
    await deliver(quiet);
    assertQuiet(graph);
    await deliver(keyTurn, 'swiped', 1);
    assert.equal(graph.facts.size, 1);
    assert.notEqual(event(graph)?.noNewFacts, true);
    await deliver(quiet, 'swiped');
    assertQuiet(graph);
    assert.equal(requests.length, 1);
});

test('同楼续写每段均已明确无新增，合并后仍免补抽', async () => {
    await setup({ mode: 'hybrid' });
    const first = quiet + delta(explicit);
    await deliver(first);
    await deliver(first + '<ta_zh>沈星沉默了一会儿。</ta_zh>' + delta(explicit));
    assert.equal(requests.length, 0);
    assertQuiet(graph);
});

test('同楼续写换场后确认无新增，前一场完整记录仍计入本楼', async () => {
    await setup();
    await deliver(keyTurn);
    await deliver(keyTurn + quiet + delta({ ...explicit, location: '内院', present: ['沈星'] }));
    assert.equal(graph.facts.size, 1);
    assert.notEqual(event(graph)?.noNewFacts, true);
    const status = assessFloorsRealtimeCoverage([1], ctx.chat, graph);
    assert.deepEqual(status.completedFloors, [1]);
    assert.deepEqual(status.gapFloors, []);
    const first = graph.events.get([...graph.facts.values()][0].eventId);
    assert.equal(first.segmentOf, event(graph).id);
    first.swipe = 1;
    assert.deepEqual(assessFloorsRealtimeCoverage([1], ctx.chat, graph).gapFloors, [1],
        '其他回复中的片段不能作本分支的完整证据');
});
