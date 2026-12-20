import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as nextTick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { assessFloorsRealtimeCoverage } from '../backfill.js';
import * as lore from '../lore_profile_sync.js';

// Exercise the real handlers, graph, and extraction queue on the offline host.
// Each mock provider request yields once to expose concurrent calls.
const { ctx, graph, handlers, idxSandbox: env, taBridgeObj } = await bootHarness();
taBridgeObj.presetVersion = '1.5.0.9';
ctx.saveMetadata = async () => {};
Object.assign(env, lore, { LongTermEpistemicGraph, structuredClone, clearTimeout, refreshMemoryPanel() {} });
const filter = { includeTags: 'ta_zh' };
const p29 = { present: ['沈星'], userPresent: [], facts: [], grants: [] };
const quiet = { ...p29, noNewFacts: true };
const key = '沈星交出了钥匙。';
const ledger = '陆离收好了账本。';
const promise = '陆离答应明天把账本交给林舟。';
const fact = (id, content) => ({ id, content, quote: content, anchor: content });
const grant = (npcId, factId, quote) => ({ npcId, factId, sourceType: 'ACTOR', quote });
const keyOnly = {
    ...p29, present: ['沈星', '陆离'],
    facts: [fact('a', key)], grants: [grant('沈星', 'a', key)]
};
const addPromise = {
    ...p29, present: ['陆离'],
    facts: [fact('b', promise)], grants: [grant('陆离', 'b', promise)],
    commitments: [{ action: 'add', content: '明天把账本交给林舟', quote: promise, factId: 'b',
        knowers: ['陆离'], triggerItems: ['账本'], triggerTime: '明天' }]
};
const prose = text => '<ta_zh>' + text + '</ta_zh>';
const delta = payload => '<ta_graph_delta>' + JSON.stringify(payload) + '</ta_graph_delta>';
const findFact = content => [...graph.facts.values()].find(f => f.content === content);
const status = () => assessFloorsRealtimeCoverage([1], ctx.chat, graph, { storyFilter: filter });
const calls = [];
let chatId = 0, peakCalls = 0, activeCalls = 0;
async function setup(answer = () => quiet, { mode = 'hybrid', input = '你好。' } = {}) {
    assert.equal(activeCalls, 0);
    calls.length = 0;
    peakCalls = 0;
    ctx.chatId = 'live190-' + ++chatId;
    ctx.chatMetadata = {};
    ctx.chat = [{ is_user: true, name: '林舟', mes: input }];
    env.generateSummary = async (_api, request) => {
        const index = calls.push(request) - 1;
        peakCalls = Math.max(peakCalls, ++activeCalls);
        try {
            await nextTick();
            const value = await answer(request, index);
            return typeof value === 'string' ? value : JSON.stringify(value);
        } finally {
            activeCalls--;
        }
    };
    Object.assign(env.getSettings(), {
        ...filter, autoSeedProfileFromLore: false, autoHideCoveredFloors: false,
        realtimeBuildMode: mode, autoCommitments: true, autoJudgeRecall: false,
        summaryApi: { mode: 'profile', profileId: 'fixture' }
    });
    await handlers.get('chat_changed')();
}

async function deliver(mes, action = 'received', swipe_id = 0) {
    ctx.chat[1] = { name: '沈星', is_user: false, mes, swipe_id };
    await handlers.get('message_' + action)(1);
    await vm.runInNewContext('jobState.silentExtractChain', env);
    assert.equal(activeCalls, 0);
}

test('正常内联和完整 P29 空回合无需副请求，裸双空只补一次', async () => {
    await setup();
    await deliver(prose(key) + delta(keyOnly));
    assert.deepEqual(status().completedFloors, [1]);
    assert.equal(calls.length, 0);
    for (const [payload, expected] of [[p29, 0], [quiet, 0], [{ facts: [], grants: [] }, 1]]) {
        await setup();
        const row = prose('沈星点点头。') + delta(payload);
        await deliver(row);
        await deliver(row);
        assert.equal(calls.length, expected);
        assert.deepEqual(status().noFactsFloors, [1]);
        assert.equal(graph.coveredFloors.size, 0);
    }
});

test('同一消息在宿主同一轮并发通知两次，排队时合并，不先发出再取消', async () => {
    await setup(() => keyOnly);
    ctx.chat[1] = { name: '沈星', is_user: false, mes: prose(key), swipe_id: 0 };
    const receive = handlers.get('message_received');
    await Promise.all([receive(1), receive(1)]);
    await vm.runInNewContext('jobState.silentExtractChain', env);
    assert.equal(calls.length, 1);
    assert.ok(findFact(key));
    assert.deepEqual(status().completedFloors, [1]);
});

test('原文明确订立约定时兼容新旧空回执，核实后再判断有无新增', async () => {
    for (const payload of [p29, quiet]) {
        await setup(() => addPromise);
        await deliver(prose(promise) + delta({ ...payload, present: ['陆离'] }));
        assert.equal(calls.length, 1);
        assert.equal(graph.commitments.size, 1);
        assert.ok(graph.knowledgeAt('陆离', findFact(promise).id));
        assert.deepEqual(status().completedFloors, [1]);
        assert.deepEqual(status().noFactsFloors, []);
    }
});

test('仅修复原文漏记的约定，保留原事实及知情边，重复接收或切回原分支均不重发', async () => {
    const summaryOnly = '摘要独有的密码是海风。';
    const prefix = '远处的钟停在七点。' + '细雨打在窗沿。'.repeat(230);
    for (const record of ['', '<ta_record>' + promise + summaryOnly + '</ta_record>']) {
        let keyId;
        await setup(() => {
            keyId = findFact(key)?.id;
            return addPromise;
        });
        const row = prose(prefix + key + promise) + record + delta(keyOnly);
        await deliver(row);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].prompt.includes(promise));
        assert.doesNotMatch(calls[0].prompt, /摘要独有|海风|远处的钟|<ta_record>/);
        assert.match(calls[0].systemPrompt, /JSON/);
        assert.doesNotMatch(calls[0].prompt, /single-pass contract|emit exactly one <ta_graph_delta>/i);
        assert.ok(keyId);
        assert.equal(findFact(key)?.id, keyId);
        assert.ok(graph.knowledgeAt('沈星', keyId));
        const promiseId = findFact(promise)?.id;
        assert.ok(promiseId);
        assert.ok(graph.knowledgeAt('陆离', promiseId));
        assert.ok(!graph.knowledgeAt('沈星', promiseId));
        assert.deepEqual(status().completedFloors, [1]);
        await deliver(row);
        await deliver(prose('沈星点点头。') + delta(quiet), 'swiped', 1);
        assert.equal(graph.facts.size, 0);
        assert.equal(graph.commitments.size, 0);
        await deliver(row, 'swiped', 0);
        assert.equal(calls.length, 1);
        assert.equal(graph.facts.size, 2);
        assert.equal(graph.commitments.size, 1);
        assert.equal(findFact(promise)?.id, promiseId);
        assert.deepEqual([...graph.commitments.values()][0].knowers, ['陆离']);
    }
});

test('默认正文范围下，方括号和中文括号的小总结均不得进入局部补抽上下文', async () => {
    await setup(() => addPromise);
    env.getSettings().includeTags = '';
    const left = '[ta_record]摘要应剔除。[ta_user_record]未公开的计划。[/ta_user_record][/ta_record]';
    const right = '【tw_record】内心独白是月光。陈岚得知真相。【/tw_record】';
    await deliver(key + left + promise + right + delta(keyOnly));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(promise));
    assert.doesNotMatch(calls[0].prompt, /ta_record|tw_record|摘要应剔除|未公开的计划|内心独白是月光|陈岚/);
    assert.equal(graph.facts.size, 2);
    assert.equal(graph.commitments.size, 1);
});

test('小总结不能单独证明事件，正文明确否定的承诺不补抽也不登记', async () => {
    await setup();
    await deliver(prose(key + '陆离没有答应明天把账本交给林舟。') +
        '<ta_record>' + promise + '沈星把铜币交给陈岚。</ta_record>' + delta(keyOnly));
    assert.equal(calls.length, 0);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.commitments.size, 0);
});

test('小总结交叉检查仅定位原文中的次要变化，排除小总结独有的人名、隐情和玩家记录', async () => {
    for (const summary of ['', '陆离收好账本。陈岚知道密室口令。<ta_user_record>林舟打算离开。</ta_user_record>']) {
        await setup(() => ({ ...p29, present: ['陆离'], facts: [fact('b', ledger)], grants: [grant('陆离', 'b', ledger)] }));
        await deliver(prose(key + ledger) + '<ta_record>' + summary + '</ta_record>' + delta(keyOnly));
        assert.equal(calls.length, summary ? 1 : 0);
        if (summary) {
            assert.ok(calls[0].prompt.includes(ledger));
            assert.doesNotMatch(calls[0].prompt, /陈岚|密室口令|打算离开/);
            assert.ok(graph.knowledgeAt('陆离', findFact(ledger).id));
        }
        assert.equal(graph.npcs.has('陈岚'), false);
        assert.equal(graph.facts.size, summary ? 2 : 1);
    }
});

test('事实存在但缺知情时，只向原事实补一条有效授权', async () => {
    for (const fields of [{ ...p29, present: ['陆离'] }, {}]) {
        let before;
        await setup(() => {
            before = findFact(ledger)?.id;
            return { ...fields, grants: [grant('陆离', before, ledger)] };
        });
        const row = prose(key + ledger) + delta({ ...keyOnly, facts: [...keyOnly.facts, fact('b', ledger)] });
        await deliver(row);
        await deliver(row);
        assert.equal(calls.length, 1);
        assert.ok(before);
        assert.ok(calls[0].prompt.includes(before), '副模型必须能看到待补事实的实际编号');
        assert.equal(graph.facts.size, 2);
        assert.equal(findFact(ledger)?.id, before);
        assert.ok(graph.knowledgeAt('陆离', before));
        assert.ok(!graph.knowledgeAt('沈星', before));
        assert.deepEqual(status().completedFloors, [1]);
    }
});

test('能由原句唯一定位的错误编号先在本地纠正，内联模式下仍然生效', async () => {
    await setup(undefined, { mode: 'inline' });
    await deliver(prose(key + ledger) + delta({
        ...keyOnly, facts: [...keyOnly.facts, fact('b', ledger)],
        grants: [...keyOnly.grants, grant('陆离', 'bad_id', ledger)]
    }));
    assert.equal(calls.length, 0);
    assert.ok(graph.knowledgeAt('陆离', findFact(ledger).id));
    assert.ok(!graph.knowledgeAt('陆离', findFact(key).id));
    assert.deepEqual(status().completedFloors, [1]);
});

test('下一轮的建图前情带回本人已知的旧事实编号，不携带另一角色的独有内容', async () => {
    await setup();
    await deliver(prose(key + ledger) + delta({
        ...keyOnly, facts: [...keyOnly.facts, fact('b', ledger)],
        grants: [...keyOnly.grants, grant('陆离', 'b', ledger)]
    }));
    ctx.chat.push({ is_user: true, name: '林舟', mes: '钥匙和账本现在都在哪里？' });
    const prompts = new Map();
    const previous = env.setExtensionPrompt;
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    try {
        await env.epistemicGraphInterceptor(structuredClone(ctx.chat), 8192, () => {}, 'normal');
        const build = prompts.get('epistemic_graph_rag_build');
        assert.ok(build.includes(findFact(key).shortId));
        assert.ok(build.includes(key));
        assert.ok(!build.includes(ledger));
        assert.equal(calls.length, 0);
    } finally {
        env.setExtensionPrompt = previous;
        handlers.get('generation_stopped')();
    }
});

test('未开启副模型补抽或无法补齐时保留已验事实和缺口，避免反复请求', async () => {
    for (const mode of ['inline', 'hybrid']) {
        await setup(() => quiet, { mode });
        const row = prose(key + promise) + delta(keyOnly);
        await deliver(row);
        await deliver(row);
        assert.equal(calls.length, mode === 'inline' ? 0 : 1);
        assert.deepEqual(status().partialFloors, [1]);
        assert.equal(graph.coveredFloors.has(1), false);
        assert.equal(graph.facts.size, 1);
        assert.ok(graph.knowledgeAt('沈星', findFact(key).id));
    }
});

test('补抽过程中发生人工撤销，迟到的同句事实和授权不能将其恢复', async () => {
    let keyId;
    await setup(() => {
        keyId = findFact(key)?.id;
        graph.revokeKnowledge('沈星', keyId);
        return { ...addPromise, present: keyOnly.present, facts: [...keyOnly.facts, ...addPromise.facts],
            grants: [...keyOnly.grants, ...addPromise.grants] };
    });
    const row = prose(key + promise) + delta(keyOnly);
    await deliver(row);
    await deliver(row);
    assert.equal(calls.length, 1);
    assert.ok(keyId);
    assert.ok(graph.facts.get(keyId)?.authorRevoked?.includes('沈星'));
    assert.ok(!graph.knowledgeAt('沈星', keyId));
    assert.equal([...graph.facts.values()].filter(f => f.content === key).length, 1);
});

const longReply = prose(key + '细雨打在窗沿。'.repeat(1400) + ledger);
function segmentAnswer({ prompt }) {
    if (prompt.includes(key)) return keyOnly;
    if (prompt.includes(ledger)) return {
        ...p29, present: ['陆离'], facts: [fact('a', ledger)], grants: [grant('陆离', 'a', ledger)]
    };
    return quiet;
}

test('长玩家输入和长正文依次分片，尾部不会丢失，局部同名事实编号不串授', async () => {
    await setup(segmentAnswer, { input: '起首的问候。' + '我在听。'.repeat(600) + '结尾的道别。' });
    await deliver(longReply);
    const sent = calls.length;
    assert.ok(sent >= 3);
    assert.equal(peakCalls, 1);
    for (const marker of ['起首的问候。', '结尾的道别。', key, ledger]) {
        assert.equal(calls.filter(r => r.prompt.includes(marker)).length, 1, marker);
    }
    assert.deepEqual([...graph.facts.values()].map(f => f.content), [key, ledger]);
    assert.ok(graph.knowledgeAt('沈星', findFact(key).id));
    assert.ok(graph.knowledgeAt('陆离', findFact(ledger).id));
    assert.ok(!graph.knowledgeAt('沈星', findFact(ledger).id));
    assert.ok(!graph.knowledgeAt('陆离', findFact(key).id));
    assert.deepEqual(status().completedFloors, [1]);
    await deliver(longReply);
    assert.equal(calls.length, sent);
});

test('中间分片响应损坏时保留首尾已核验的事实，不签发全楼覆盖', async () => {
    await setup((request, i) => i === 1 ? '{broken' : segmentAnswer(request));
    await deliver(longReply);
    assert.equal(peakCalls, 1);
    assert.ok(findFact(key));
    assert.ok(findFact(ledger));
    assert.deepEqual(status().partialFloors, [1]);
    assert.equal(graph.coveredFloors.has(1), false);
});

test('末片断网后保留首片已核验的事实，原文仍可补缺', async () => {
    await setup(request => {
        if (request.prompt.includes(ledger)) throw Error('network disconnected');
        return segmentAnswer(request);
    });
    await deliver(longReply);
    assert.ok(calls.some(r => r.prompt.includes(ledger)));
    assert.equal(peakCalls, 1);
    assert.ok(graph.knowledgeAt('沈星', findFact(key)?.id));
    assert.ok(!findFact(ledger));
    assert.deepEqual(status().partialFloors, [1]);
    assert.equal(graph.coveredFloors.has(1), false);
});

test('修复被拒的授权后，仅在全部有据缺口处理完毕时恢复完整状态', async () => {
    for (const extra of [[], [grant('沈星', 'missing', '沈星把另一把钥匙藏好。')]]) {
        await setup(() => ({
            ...p29, present: ['陆离'], grants: [grant('陆离', findFact(ledger).id, ledger)]
        }));
        const bad = grant('陆离', 'b', '陆离收起了密信。');
        const row = prose(key + ledger) + delta({ ...keyOnly, facts: [...keyOnly.facts, fact('b', ledger)],
            grants: [...keyOnly.grants, bad, ...extra] });
        await deliver(row);
        assert.equal(calls.length, 1);
        assert.ok(graph.knowledgeAt('陆离', findFact(ledger).id));
        assert.deepEqual(extra.length ? status().partialFloors : status().completedFloors, [1]);
        assert.equal(graph.coveredFloors.has(1), !extra.length);
    }
});

test('小总结内独有的事实引文不能冒充正文，已成功的同楼记录继续保留', async () => {
    await setup();
    const row = prose(key) + '<ta_record>' + ledger + '</ta_record>' + delta({
        ...keyOnly, facts:[...keyOnly.facts, fact('b',ledger)],
        grants:[...keyOnly.grants, grant('陆离','b',ledger)]
    });
    await deliver(row);
    assert.equal(calls.length,0);
    assert.deepEqual([...graph.facts.values()].map(item => item.content),[key]);
    assert.ok(graph.knowledgeAt('沈星',findFact(key).id));
    assert.deepEqual(status().partialFloors,[1]);
});

test('纯后台完整提取仍漏掉末尾约定时，只追加一次局部复核，失败也不会递归', async () => {
    for (const fixed of [true,false]) {
        await setup((_,n) => n === 0 ? keyOnly : fixed ? addPromise : quiet, {mode:'background'});
        const row = prose('窗外风很大。' + '夜色朦胧。'.repeat(110) + key + promise);
        await deliver(row);
        await deliver(row);
        assert.equal(calls.length, 2);
        assert.equal(peakCalls, 1);
        assert.ok(calls[0].prompt.includes('窗外风很大'));
        assert.doesNotMatch(calls[1].prompt, /窗外风很大/);
        assert.equal(graph.facts.size, fixed ? 2 : 1);
        assert.equal(graph.commitments.size, fixed ? 1 : 0);
        assert.deepEqual(status().partialFloors, fixed ? [] : [1]);
    }
});
