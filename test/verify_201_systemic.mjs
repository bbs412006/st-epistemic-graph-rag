import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { normalizeQuoteText, findQuoteSpan, includesQuote } from '../quote_match.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { mergeTurnResponses } from '../turn_chunks.js';
import { applyTurnPatch } from '../turn_patch.js';
import { applyCommitmentChanges } from '../commitment_extraction.js';
import { decodeNpcRepair } from '../npc_repair.js';
import { recordBelief } from '../perspective_beliefs.js';
import { archiveEvidenceLocator, floorStamp, supportedPersonaGrant } from '../backfill.js';
import { parseLoreProfileResponse, parseSilentTurnDeltaResponse } from '../lore_profile_sync.js';
import * as lore from '../lore_profile_sync.js';
import { createMemoryLogStore } from '../memory_logs.js';

const player = (mes = '继续。') => ({ is_user: true, name: '林舟', mes });
const row = (mes, swipe_id = 0) => ({ name: '沈星', is_user: false, mes, swipe_id });
const ok = (content, finish_reason = 'stop') =>
    Response.json({ choices: [{ finish_reason, message: { content } }] });
const deltaPayload = (line, npc = '沈星') => ({
    present: [npc],
    userPresent: [],
    facts: [{ id: 'f1', content: line, quote: line }],
    grants: [{ npcId: npc, factId: 'f1', sourceType: 'ACTOR', quote: line }]
});

async function setupLive(t, respond, { withLore = false } = {}) {
    const { ctx, graph, idxSandbox: env, handlers, wandActions, taBridgeObj } = await bootHarness();
    Object.assign(env, lore, { LongTermEpistemicGraph, structuredClone, clearTimeout, refreshMemoryPanel() {} });
    taBridgeObj.presetVersion = '1.5.1.16';
    const requests = [];
    Object.assign(ctx, {
        chatId: 'systemic-' + Math.random().toString(36).slice(2, 8),
        name1: '林舟',
        name2: '沈星',
        chatMetadata: {},
        async saveMetadata() {},
        chat: [
            { ...row('<ta_zh>沈星走进院门。</ta_zh>'), gen_finished: 1 },
            player('你带什么来了？')
        ]
    });
    Object.assign(env.getSettings(), {
        includeTags: 'ta_zh',
        realtimeBuildMode: 'hybrid',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: withLore,
        summaryApi: {
            mode: 'openai-compatible',
            apiFormat: 'auto',
            baseUrl: 'https://provider.invalid/v1',
            model: 'fixture',
            savedApiKey: 'private-test-key'
        }
    });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, 'https://provider.invalid/v1/chat/completions');
        const body = JSON.parse(init.body);
        requests.push(body);
        return respond(body, requests.length, init.signal);
    });
    await handlers.get('chat_changed')();
    const drain = async () => {
        for (let i = 0; i < 16; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', env);
            await chain;
            await flush();
            if (chain === vm.runInNewContext('jobState.silentExtractChain', env)) return;
        }
        assert.fail('后台任务队列未收敛');
    };
    const flowEntries = () => wandActions.getLogs()?.timeline || [];
    const facts = () => [...graph.facts.values()].sort((a, b) => a.messageId - b.messageId).map(f => f.content);
    return { ctx, graph, env, handlers, wandActions, taBridgeObj, requests, drain, flowEntries, facts };
}

test('统一引文定位层：全模块支持 Markdown/标点/换行归一化，且严格守住否定词与私密面板防线', async () => {
    const prose = '**武玄霜**冷笑道：「你手里那柄`玄霜剑`……\n本座早已记下。」';
    const stripped = '武玄霜冷笑道：“你手里那柄玄霜剑...本座早已记下。”';
    const span = findQuoteSpan(prose, stripped);
    assert.ok(span && !span.exact);
    assert.equal(prose.slice(span.start, span.end), span.matched);
    assert.equal(includesQuote(prose, stripped), true);
    assert.equal(normalizeQuoteText('**Haro**……'), normalizeQuoteText('haro...'));
    // 否定词或纯标点绝不能误过
    assert.equal(includesQuote('武玄霜没有收下玄霜剑。', '武玄霜收下玄霜剑。'), false);
    assert.equal(includesQuote('武玄霜冷笑道……', '...'), false);

    // 1. npc_evidence.js：支持跨换行 + Markdown/引号变体，同时拦截否定与假设
    const grantProse = '**武玄霜**亲眼看见林舟藏起`血玉`。\n如果林舟没来，唐筝并未看见血玉。';
    const verify = npcGrantVerifier(grantProse);
    assert.equal(verify({
        npcId: '武玄霜', sourceType: 'WITNESS',
        quote: '武玄霜亲眼看见林舟藏起血玉。'
    }, { content: '林舟藏起血玉' }), '');
    assert.notEqual(verify({
        npcId: '唐筝', sourceType: 'WITNESS',
        quote: '唐筝并未看见血玉。'
    }, { content: '林舟藏起血玉' }), '');

    // 2. turn_chunks.js（多分片合并）：Markdown/引号变体归位为原文切片，编造引文仍判不完整
    const merged = mergeTurnResponses([
        {
            partIndex: 0, partCount: 2,
            assistantText: '**沈星**在檐下收起了「铜钥匙」……',
            payload: {
                present: ['沈星'], userPresent: [],
                facts: [{ id: 'a1', content: '沈星收起铜钥匙', quote: '沈星在檐下收起了“铜钥匙”...' }],
                grants: [{ npcId: '沈星', factId: 'a1', sourceType: 'ACTOR', quote: '沈星在檐下收起了“铜钥匙”...' }]
            }
        },
        {
            partIndex: 1, partCount: 2,
            assistantText: '沈星随后离开走廊。',
            payload: {
                present: ['沈星'], userPresent: [],
                facts: [{ id: 'b1', content: '沈星离开走廊', quote: '沈星随后离开走廊。' }],
                grants: [{ npcId: '沈星', factId: 'b1', sourceType: 'ACTOR', quote: '沈星随后离开走廊。' }]
            }
        }
    ]);
    assert.equal(merged.incompleteExtraction, undefined);
    assert.equal(merged.facts.length, 2);
    assert.equal(merged.facts[0].quote, '沈星**在檐下收起了「铜钥匙」……');
    assert.equal(merged.grants[0].quote, '沈星**在檐下收起了「铜钥匙」……');
    const fabricated = mergeTurnResponses([
        {
            partIndex: 0, partCount: 2,
            assistantText: '沈星站在门外。',
            payload: {
                present: ['沈星'], userPresent: [],
                facts: [{ id: 'a1', content: '沈星拿走了金印', quote: '沈星拿走了金印' }],
                grants: []
            }
        },
        { partIndex: 1, partCount: 2, assistantText: '雨还在下。', payload: { present: [], userPresent: [], facts: [], grants: [] } }
    ]);
    assert.equal(fabricated.facts.length, 0);
    assert.equal(fabricated.incompleteExtraction, true);

    // 3. turn_patch.js：Markdown/引号变体包裹的正文可由无星号引文补齐，条件句仍拦截
    const gPatch = new LongTermEpistemicGraph({ async embedText() { return null; } });
    const patchProse = '**沈星**把**铜钥匙**交给了林舟。如果明日下雨，沈星不会出门。';
    const patchEvent = { id: 'evt_msg_2', messageId: 2, participants: ['沈星'], floorStamp: 's2', swipe: 0, userStamp: null, userSwipe: null };
    await gPatch.ingestEvent({
        event: patchEvent,
        facts: []
    });
    const patched = await applyTurnPatch(gPatch, {
        event: patchEvent,
        floor: 2,
        prose: patchProse,
        gaps: [{ kind: 'fact', text: '**沈星**把**铜钥匙**交给了林舟。' }],
        payload: {
            present: ['沈星'],
            facts: [
                { id: 'p1', content: '沈星把铜钥匙交给了林舟', quote: '沈星把铜钥匙交给了林舟。' },
                { id: 'p2', content: '沈星不会出门', quote: '如果明日下雨，沈星不会出门。' }
            ],
            grants: [{ npcId: '沈星', factId: 'p1', sourceType: 'ACTOR', quote: '沈星把铜钥匙交给了林舟。' }]
        }
    });
    assert.equal(patched.addedFacts, 1);
    assert.equal(patched.addedGrants, 1);

    // 4. commitment_extraction.js：Markdown 履约引文通过，假设句拦截
    const gCommit = new LongTermEpistemicGraph({ async embedText() { return null; } });
    const pLin = gCommit.bindPersona({ name1: '林舟', user_avatar: 'lin.png', chat: [] });
    gCommit.registerNpc('沈星');
    const resolveP = floor => n => gCommit.resolvePersonaId(n, floor) || (gCommit.npcs.has(n) ? n : '');
    const added = applyCommitmentChanges(gCommit, [{
        id: 'c_key', action: 'add', content: '明早把铜钥匙还给林舟',
        knowers: ['沈星', pLin], withNpcs: [pLin],
        triggerItems: ['铜钥匙'], triggerTime: '明早',
        quote: '沈星与林舟约定明早把“铜钥匙”还给林舟。'
    }], {
        floor: 1, contextNpcs: ['沈星', pLin],
        prose: '**沈星**与**林舟**约定明早把「铜钥匙」还给林舟。',
        resolvePerson: resolveP(1)
    });
    assert.equal(added, 1);
    const rejectedHyp = applyCommitmentChanges(gCommit, [{
        id: 'c_key', action: 'fulfill', knowers: ['沈星'],
        quote: '如果沈星把铜钥匙还给了林舟。'
    }], {
        floor: 2, contextNpcs: ['沈星', pLin],
        prose: '如果**沈星**把**铜钥匙**还给了林舟。',
        resolvePerson: resolveP(2)
    });
    assert.equal(rejectedHyp, 0);
    const fulfilled = applyCommitmentChanges(gCommit, [{
        id: 'c_key', action: 'fulfill', knowers: ['沈星'],
        quote: '沈星把铜钥匙还给了林舟。'
    }], {
        floor: 2, contextNpcs: ['沈星', pLin],
        prose: '**沈星**把**铜钥匙**还给了林舟。',
        resolvePerson: resolveP(2)
    });
    assert.equal(fulfilled, 1);
    assert.equal(gCommit.listCommitments().find(c => c.id === 'c_key')?.status, 'fulfilled');

    // 5. npc_repair.js + perspective_beliefs.js + backfill.js（archiveEvidenceLocator / supportedPersonaGrant）
    const gOther = new LongTermEpistemicGraph({ async embedText() { return null; } });
    gOther.registerNpc('沈星');
    gOther.registerNpc('唐筝');
    await gOther.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星', '唐筝'] },
        facts: [{ id: 'f_jade', content: '沈星藏起了血玉', isSecret: false }]
    });
    gOther.applyGrants([{ npcId: '沈星', factId: 'f_jade', learnedAtMsg: 1, sourceType: 'ACTOR' }]);
    const repaired = decodeNpcRepair(JSON.stringify({
        items: [{
            source: 0,
            memories: [{
                content: '沈星藏起了血玉', sourceType: 'WITNESS',
                quote: '唐筝亲眼看见沈星藏起了血玉。'
            }]
        }]
    }), [{ text: '**唐筝**亲眼看见**沈星**藏起了`血玉`。', refs: [[1, 's1']] }], { id: '唐筝', name: '唐筝', aliases: [], abilities: [] });
    assert.equal(repaired[0].candidates.length, 1);
    assert.equal(recordBelief(gOther, {
        npcId: '沈星', targetNpcId: '唐筝', factId: 'f_jade',
        stance: 'unaware', observedAtMsg: 1,
        evidence: '沈星以为唐筝不知道血玉的事。'
    }, { participants: ['沈星', '唐筝'], text: '**沈星**以为**唐筝**不知道`血玉`的事。' }), true);
    const chatRows = [
        { is_user: false, mes: '**武玄霜**拾起了「玉简」。' },
        { is_user: false, mes: '殿外起了风。' }
    ];
    const locator = archiveEvidenceLocator({
        book: true,
        refs: [[0, floorStamp(chatRows[0])], [1, floorStamp(chatRows[1])]]
    }, chatRows);
    assert.equal(locator('武玄霜拾起了“玉简”。'), 0);
    assert.equal(supportedPersonaGrant({ name: '林舟', aliases: [] }, {
        sourceType: 'WITNESS', quote: '林舟亲眼看见沈星藏起玉简。'
    }, '**林舟**亲眼看见沈星藏起玉简。', { content: '沈星藏起玉简' }), true);
    assert.equal(supportedPersonaGrant({ name: '林舟', aliases: [] }, {
        sourceType: 'WITNESS', quote: '林舟看见沈星藏起玉简。'
    }, '如果**林舟**看见沈星藏起玉简。', { content: '沈星藏起玉简' }), false);
});

test('lore_profile_sync JSON 提取容错：跳过前导花括号说明，优先采纳最后有效 JSON 块', () => {
    const noisyDelta = [
        '提示：请按 {角色名} 的格式输出，下面先起草一版：',
        '```json',
        '{"present":["草稿人物"],"facts":[{"id":"d1","content":"草稿"}],"grants":[]}',
        '```',
        '修正后的最终结果如下：',
        '```json',
        '{"present":["武玄霜"],"facts":[{"id":"f1","content":"武玄霜拔剑出鞘","quote":"武玄霜拔剑出鞘"}],"grants":[{"npcId":"武玄霜","factId":"f1","sourceType":"ACTOR","quote":"武玄霜拔剑出鞘"}]}',
        '```'
    ].join('\n');
    const parsedDelta = parseSilentTurnDeltaResponse(noisyDelta);
    assert.ok(parsedDelta);
    assert.deepEqual(parsedDelta.present, ['武玄霜']);
    assert.equal(parsedDelta.facts[0].content, '武玄霜拔剑出鞘');

    const noisyProfile = '说明：{注意不要留空}\n初稿：{"role":"误判"}\n最终：{"role":"寒霜宗主","publicTraits":"冷傲","abilities":["剑道洞察"]}';
    const parsedProfile = parseLoreProfileResponse(noisyProfile, '武玄霜');
    assert.ok(parsedProfile);
    assert.equal(parsedProfile.role, '寒霜宗主');
    assert.deepEqual(parsedProfile.abilities, ['剑道洞察']);
    assert.equal(parseSilentTurnDeltaResponse('只有 {未闭合的花括号'), null);
});

test('实时生命周期统一容错：对象替换、保存期 MVU 改写与私密面板防泄漏 + rejectedFacts 可观测性', async t => {
    const prose2 = '**沈星**在案前翻开了「旧账本」……';
    const h = await setupLive(t, () => ok(JSON.stringify({
        present: ['沈星'],
        userPresent: [],
        facts: [
            { id: 'f1', content: '沈星在案前翻开了旧账本', quote: '沈星在案前翻开了“旧账本”...' },
            { id: 'f2', content: '私密暗号绝密计划' }
        ],
        grants: [
            { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: '沈星在案前翻开了“旧账本”...' }
        ]
    })));
    // 模拟 persistCurrentGraph 异步保存窗口内 MVU 原地写入 <UpdateVariable> 并克隆替换对象
    const origSave = h.ctx.saveMetadata;
    let mutatedDuringSave = false;
    h.ctx.saveMetadata = async (...args) => {
        const res = await origSave.apply(h.ctx, args);
        if (!mutatedDuringSave && h.ctx.chat[2]) {
            mutatedDuringSave = true;
            h.ctx.chat[2] = {
                ...h.ctx.chat[2],
                mes: h.ctx.chat[2].mes + '<UpdateVariable>{"step":1}</UpdateVariable>'
            };
        }
        return res;
    };
    h.ctx.chat.push(row(`<ta_zh>${prose2}</ta_zh><ta_inner>**私密暗号**绝密计划</ta_inner>`));
    await h.handlers.get('message_received')(2);
    await h.drain();

    assert.deepEqual(h.facts(), ['沈星在案前翻开了旧账本'], 'Markdown/标点引文正常入库，私密面板 Markdown 泄漏被过滤');
    const codes = h.flowEntries().map(e => e.code);
    assert.ok(codes.includes('rebound'), 'MVU 原地改写后必须记录 rebound 续接轨迹');
    const built = h.flowEntries().find(e => e.code === 'built' && e.floor === 2);
    assert.ok(built, '第 2 楼必须完成后台静默建图');
    assert.match(built.detail, /过滤事实 1/, '被过滤的私密事实数应暴露在流程时间线');
    assert.equal(h.flowEntries().find(e => e.code === 'rebound')?.label, '脚本改写后自动续接');

    // 验证 memory_logs 原始 timeline 接口格式化包含新标签
    const store = createMemoryLogStore({ maxEntriesPerChat: 20 });
    store.trace('c1', { floor: 2, code: 'rebound' });
    store.trace('c1', { floor: 2, code: 'built', facts: 1, rejectedFacts: 1 });
    const tl = store.timeline('c1');
    assert.ok(tl.some(e => e.label === '脚本改写后自动续接'));
    assert.ok(tl.some(e => /过滤事实 1/.test(e.detail)));
});

test('后台提取途中原地改写正文：拒写过期事实，自动重抽一次且绝不死循环', async t => {
    const proseA = '沈星锁上了木箱。';
    const proseB = '沈星点燃了密信。';
    const proseC = '沈星推开了窗扉。';
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    let mode = 'once';
    const h = await setupLive(t, async (_body, n) => {
        if (n === 1) {
            await gate.promise;
            return ok(JSON.stringify(deltaPayload(proseA)));
        }
        if (n === 2 && mode === 'loop') {
            h.ctx.chat[2].mes = `<ta_zh>${proseC}</ta_zh>`;
            return ok(JSON.stringify(deltaPayload(proseB)));
        }
        return ok(JSON.stringify(deltaPayload(proseB)));
    });
    h.ctx.chat.push(row(`<ta_zh>${proseA}</ta_zh>`));
    await h.handlers.get('message_received')(2);
    for (let i = 0; i < 40 && h.requests.length < 1; i++) await flush();
    assert.equal(h.requests.length, 1);
    // API 尚未返回期间，脚本无 MESSAGE_EDITED 原地改写可见正文
    h.ctx.chat[2].mes = `<ta_zh>${proseB}</ta_zh>`;
    gate.resolve();
    await h.drain();
    assert.equal(h.requests.length, 2, '正文原地改写后应自动重抽 1 次');
    assert.deepEqual(h.facts(), [proseB], '绝不提交旧正文事实，只写入最新正文事实');
    assert.ok(h.flowEntries().some(e => e.code === 'rebound' && e.floor === 2));

    // 二次改写上限验证：即使重抽途中再次原地篡改，也只重抽一次绝不死循环
    mode = 'loop';
    const gate2 = Promise.withResolvers();
    t.after(() => gate2.resolve());
    let calls = 0;
    const h2 = await setupLive(t, async () => {
        calls++;
        if (calls === 1) {
            await gate2.promise;
            return ok(JSON.stringify(deltaPayload(proseA)));
        }
        h2.ctx.chat[2].mes = `<ta_zh>${proseC}</ta_zh>`;
        return ok(JSON.stringify(deltaPayload(proseB)));
    });
    h2.ctx.chat.push(row(`<ta_zh>${proseA}</ta_zh>`));
    await h2.handlers.get('message_received')(2);
    for (let i = 0; i < 40 && calls < 1; i++) await flush();
    h2.ctx.chat[2].mes = `<ta_zh>${proseB}</ta_zh>`;
    gate2.resolve();
    await h2.drain();
    assert.equal(calls, 2, '自动续抽严格限 1 次，防止恶意脚本触发死循环');
    assert.deepEqual(h2.facts(), [], '二次篡改后的过期结果同样不得落库');
});

test('世界书建档与延迟队列：MVU 元信息改写自动续接，真实正文改写严格拒绝', async t => {
    const loreBook = {
        entries: {
            0: { key: ['沈星'], comment: '沈星人物卡', content: '身份：密探\n专长：微表情洞察', disable: false }
        }
    };
    const loreGate = Promise.withResolvers();
    t.after(() => loreGate.resolve());
    const h = await setupLive(t, async (body) => {
        const prompt = body.messages.map(m => m.content).join('\n');
        if (prompt.includes('密探')) {
            await loreGate.promise;
            return ok(JSON.stringify({ role: '密探', abilities: ['微表情洞察'] }));
        }
        return ok(JSON.stringify(deltaPayload('沈星收起了铜钥匙。')));
    }, { withLore: true });
    h.env.collectCharacterLoreEntries = async () => [{ book: 'charbook', uid: '0', comment: '沈星人物卡', keys: ['沈星'], content: loreBook.entries[0].content }];
    // 1. 先测试 deferredSilentJobs：三红忙碌期间 MVU 改写元信息，解除忙碌后仍自动续接完成建图与建档
    h.taBridgeObj.busy = true;
    h.ctx.chat.push(row('<ta_zh>沈星收起了铜钥匙。</ta_zh>'));
    await h.handlers.get('message_received')(2);
    await h.drain();
    assert.equal(h.requests.length, 0, '三红忙碌期间应进入延迟队列');
    h.ctx.chat[2].mes += '<UpdateVariable>{"turn":2}</UpdateVariable>';
    h.taBridgeObj.busy = false;
    h.env.drainDeferredSilentJobs();
    // 等建图完成进入世界书建档等待窗口
    for (let i = 0; i < 80 && h.requests.length < 2; i++) await flush();
    assert.equal(h.requests.length, 2, '解除忙碌后应先建图再触发世界书建档');
    // 在世界书建档 API 等待期间，MVU 再次原地改写非正文元信息
    h.ctx.chat[2].mes += '<ta_status>{"mood":"calm"}</ta_status>';
    loreGate.resolve();
    await h.drain();
    assert.deepEqual(h.facts(), ['沈星收起了铜钥匙。']);
    assert.equal(h.graph.npcs.get('沈星')?.profile?.role, '密探', '建档期间 MVU 改写元信息不得丢弃 5 秒建档结果');
    assert.ok(h.flowEntries().some(e => e.code === 'rebound' && e.floor === 2));

    // 2. 对照验证：若建档等待期间实际正文被篡改，必须拒绝落库并记录 rejected
    const rejectGate = Promise.withResolvers();
    t.after(() => rejectGate.resolve());
    const hReject = await setupLive(t, async (body) => {
        const prompt = body.messages.map(m => m.content).join('\n');
        if (prompt.includes('密探')) {
            await rejectGate.promise;
            return ok(JSON.stringify({ role: '密探', abilities: ['微表情洞察'] }));
        }
        return ok(JSON.stringify(deltaPayload('沈星收起了铜钥匙。')));
    }, { withLore: true });
    hReject.env.collectCharacterLoreEntries = async () => [{ book: 'charbook', uid: '0', comment: '沈星人物卡', keys: ['沈星'], content: loreBook.entries[0].content }];
    hReject.ctx.chat.push(row('<ta_zh>沈星收起了铜钥匙。</ta_zh>'));
    await hReject.handlers.get('message_received')(2);
    for (let i = 0; i < 80 && hReject.requests.length < 2; i++) await flush();
    assert.equal(hReject.requests.length, 2, '应触发世界书建档请求');
    hReject.ctx.chat[2].mes = '<ta_zh>完全不同的另一段剧情。</ta_zh>';
    rejectGate.resolve();
    await hReject.drain();
    assert.notEqual(hReject.graph.npcs.get('沈星')?.profile?.role, '密探', '正文被篡改时世界书建档必须拒绝提交');
    assert.ok(hReject.flowEntries().some(e => e.code === 'rejected' && e.floor === 2));
});

test('profileBacklog 与 receiveTurn 对象克隆替换：脚本改写后均自动续接不丢楼', async t => {
    const loreBook = [{ book: 'charbook', uid: '0', comment: '沈星人物卡', keys: ['沈星'], content: '身份：暗哨\n专长：听声辨位' }];
    const h = await setupLive(t, async (body) => {
        const prompt = body.messages.map(m => m.content).join('\n');
        if (prompt.includes('暗哨')) {
            return ok(JSON.stringify({ role: '暗哨', abilities: ['听声辨位'] }));
        }
        return ok(JSON.stringify(deltaPayload('沈星在门外听见脚步声。')));
    }, { withLore: true });
    h.env.collectCharacterLoreEntries = async () => loreBook;

    // 1. 模拟 receiveTurn 期间同步图谱/对象替换：先正常建图，然后在 profileBacklog 排队期间 MVU 改写元信息
    h.ctx.chat.push(row('<ta_zh>沈星在门外听见脚步声。</ta_zh>'));
    await h.handlers.get('message_received')(2);
    await h.drain();
    assert.deepEqual(h.facts(), ['沈星在门外听见脚步声。']);
    assert.equal(h.graph.npcs.get('沈星')?.profile?.role, '暗哨');

    // 2. 模拟 profileBacklog 在三红忙碌期间积压、期间 MVU 改写元信息、恢复后通过 drainProfileBacklog 自动续接
    h.graph.npcs.get('沈星').profile = { role: '', loreSeeded: false, loreStatus: 'pending', loreEntryHash: '' };
    const src = vm.runInNewContext('silentSource(getContext(), 2)', h.env);
    h.taBridgeObj.busy = true;
    h.env.enqueueNpcLoreProfileSync(h.ctx.chatId, ['沈星'], 2, {
        expectedStamp: src.stamp,
        source: src,
        expectedProse: '沈星在门外听见脚步声。',
        refusedGrants: []
    });
    await h.drain();
    assert.equal(h.graph.npcs.get('沈星').profile.role, '', '三红忙碌期间建档应转入 profileBacklog');
    h.ctx.chat[2] = { ...h.ctx.chat[2], mes: h.ctx.chat[2].mes + '<UpdateVariable>{"backlog":1}</UpdateVariable>' };
    h.taBridgeObj.busy = false;
    h.env.drainProfileBacklog();
    await h.drain();
    assert.equal(h.graph.npcs.get('沈星')?.profile?.role, '暗哨', 'profileBacklog 解除忙碌后遇到 MVU 改写应自动续接');
});

test('开局首轮（#2 生成前）跳过召回，#2 到达后后台依次建完 #0 与 #2，后续楼正常召回', async t => {
    const openingProse = '沈星在庭院里收起了铜钥匙。';
    const reply2Prose = '沈星将旧账本递给了林舟。';
    const extractedFloors = [];
    const h = await setupLive(t, (body) => {
        const prompt = body.messages.map(m => m.content).join('\n');
        if (prompt.includes('铜钥匙')) {
            extractedFloors.push(0);
            return ok(JSON.stringify(deltaPayload(openingProse)));
        }
        extractedFloors.push(2);
        return ok(JSON.stringify(deltaPayload(reply2Prose)));
    });
    // 重置为全新开局（#0 为卡片开场白，无 gen_finished，#1 为玩家首条消息）
    h.ctx.chat = [row(`<ta_zh>${openingProse}</ta_zh>`), player('你拿着什么？')];
    await h.handlers.get('chat_changed')();

    let retrieveCalls = 0;
    const origSingle = h.graph.retrieveContextForNpc.bind(h.graph);
    const origScene = h.graph.buildSceneEpistemicPrompt.bind(h.graph);
    h.graph.retrieveContextForNpc = async (...args) => { retrieveCalls++; return origSingle(...args); };
    h.graph.buildSceneEpistemicPrompt = async (...args) => { retrieveCalls++; return origScene(...args); };

    // 1. 生成 #2 前：不做召回，流程日志明确标记首轮跳过召回；日志页仅保留请求校验记录（recallSkipped: true，不计入未评分）
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, assert.fail, 'normal');
    assert.equal(retrieveCalls, 0, '#2 生成前不应执行任何图谱召回');
    const tlBefore2 = h.flowEntries();
    assert.ok(tlBefore2.some(e => e.code === 'skipRecall' && e.floor === 2), '时间线应记录首轮跳过召回');
    assert.equal(tlBefore2.some(e => e.code === 'recall' && e.floor === 2), false, '#2 不应输出常规召回记录');
    const logsAfter2 = h.wandActions.getLogs();
    const rec2 = logsAfter2.entries.filter(e => e.kind === 'recall' && e.floor === 2);
    assert.equal(rec2.length, 1, '#2 应保留请求核对与生成诊断记录');
    assert.equal(rec2[0].recallSkipped, true, '#2 诊断记录应标记 recallSkipped: true');
    assert.equal(rec2[0].recalledCount, 0);
    assert.equal(logsAfter2.summary.unratedRecallCount, 0, '首轮免召回记录不得计入批量评分待评数');
    assert.equal(h.requests.length, 0, '#2 到达前不应提前建 #0');

    // 2. #2 到达后：后台依次建完 #0 与 #2
    h.ctx.chat.push(row(`<ta_zh>${reply2Prose}</ta_zh>`));
    await h.handlers.get('message_received')(2);
    await h.drain();
    assert.deepEqual(extractedFloors, [0, 2], '#2 到达后应按顺序连续建完 #0 与 #2');
    assert.deepEqual(h.facts(), [openingProse, reply2Prose]);

    // 3. 下一轮（#4 生成前）：正常恢复召回并写入召回日志
    h.ctx.chat.push(player('刚才那把铜钥匙呢？'));
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, assert.fail, 'normal');
    assert.equal(retrieveCalls, 1, '首轮之后（#4 生成前）必须正常恢复召回');
    assert.ok(h.flowEntries().some(e => e.code === 'recall' && e.floor === 4));
    const logsAfter4 = h.wandActions.getLogs();
    const rec4 = logsAfter4.entries.filter(e => e.kind === 'recall' && e.floor === 4);
    assert.equal(rec4.length, 1);
    assert.equal(Boolean(rec4[0].recallSkipped), false, '#4 正常召回不应标记 recallSkipped');
    assert.equal(logsAfter4.summary.unratedRecallCount, 1, '仅 #4 正常召回计入待评数');
});

test('宿主宏展开（{{user}}）同源对齐、世界书建档清宏与未能核对诊断细化', async t => {
    const h = await setupLive(t, (body) => {
        const prompt = body.messages.map(m => m.content).join('\n');
        // 断言发给副模型的世界书建档提示词已把 {{user}} 替换成真实主角名，不残留原始宏
        if (prompt.includes('固有属性骨架整理器')) {
            assert.ok(prompt.includes('萧既白曾经的任课老师'), '世界书建档输入应展开 {{user}}');
            assert.equal(prompt.includes('{{user}}'), false, '世界书建档输入不应残留 {{user}}');
            // 故意让模型仍回显一次 {{user}}，验证解析后置兜底清洗同样生效
            return ok(JSON.stringify({
                role: '向阳中学高三英语教师，{{user}}曾经的任课老师',
                appearance: '白衬衫配黑色短裙',
                status: '来到客厅庆生',
                publicTraits: '开朗直率',
                privateTraits: '暗中替父母还债'
            }));
        }
        return ok(JSON.stringify({
            present: ['苏晴'],
            userPresent: ['苏晴'],
            facts: [{ id: 'f1', content: '苏晴把黑色丝绒礼盒放在客厅茶几上。', quote: '苏晴把黑色丝绒礼盒放在客厅茶几上。' }],
            grants: [{ npcId: '苏晴', factId: 'f1', sourceType: 'ACTOR', quote: '苏晴把黑色丝绒礼盒放在客厅茶几上。' }]
        }));
    }, { withLore: true });

    const sub = text => String(text ?? '')
        .replace(/\{\{\s*user\s*\}\}|<USER>/gi, '萧既白')
        .replace(/\{\{\s*char\s*\}\}|<(?:CHAR|BOT)>/gi, '苏晴');

    const prompts = new Map();
    h.env.setExtensionPrompt = (key, val) => prompts.set(key, val);
    h.ctx.name1 = '萧既白';
    h.ctx.name2 = '苏晴';
    h.ctx.substituteParams = sub;
    h.ctx.characterId = 0;
    h.ctx.characters = [{
        name: '苏晴',
        data: {
            character_book: {
                entries: [{
                    uid: 1,
                    key: ['苏晴'],
                    comment: '苏晴',
                    content: '身份：向阳中学高三英语教师，{{user}}曾经的任课老师。\n外貌：白衬衫配黑色短裙。'
                }]
            }
        }
    }];
    h.env.getSettings().speakerMode = 'scene';
    h.ctx.chat = [
        { name: '苏晴', is_user: false, mes: '<ta_zh>苏晴把黑色丝绒礼盒放在客厅茶几上。</ta_zh>', gen_finished: 1 },
        { is_user: true, name: '萧既白', mes: '苏老师，盒子里面是什么？' }
    ];
    await h.handlers.get('chat_changed')();

    // 1. 验证世界书建档源头清理 {{user}}
    h.ctx.chat.push({ name: '苏晴', is_user: false, mes: '<ta_zh>苏晴笑着把礼盒推到茶几中央，苏晴把黑色丝绒礼盒放在客厅茶几上。</ta_zh>' });
    await h.handlers.get('message_received')(2);
    await h.drain();
    const seededProfile = h.graph.npcs.get('苏晴')?.profile;
    assert.ok(seededProfile?.role?.includes('萧既白曾经的任课老师'), '世界书建档结果应将 {{user}} 落为真实主角名');
    assert.equal(seededProfile?.role?.includes('{{user}}'), false, '建档结果不应残留 {{user}}');

    // 2. 模拟“已有旧存档”中人物档案和约定里仍残留原始 {{user}} 宏的场景
    h.graph.npcs.get('苏晴').profile.role = '向阳中学高三英语教师，{{user}}曾经的任课老师';
    h.graph.addCommitment({
        content: '向{{user}}说明礼盒来历',
        knowers: ['苏晴'],
        withNpcs: ['萧既白'],
        createdAtMsg: 2
    });
    h.ctx.chat.push({ is_user: true, name: '萧既白', mes: '礼盒里装着什么？' });
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, assert.fail, 'normal');

    const injected = prompts.get('epistemic_graph_rag') || '';
    assert.ok(injected.includes('萧既白曾经的任课老师'), '注入记忆块前应同源展开 {{user}}');
    assert.equal(injected.includes('{{user}}'), false, '注入与日志预览不应残留未展开的 {{user}}');

    // 模拟 SillyTavern getExtensionPrompt 的 trim() + substituteParams() 行为后再触发 CHAT_COMPLETION_SETTINGS_READY
    const stAssembledMemory = sub(injected.trim());
    const outgoing = {
        type: 'normal',
        messages: [
            { role: 'system', content: stAssembledMemory },
            { role: 'user', content: '礼盒里装着什么？' }
        ]
    };
    await h.handlers.get('chat_completion_settings_ready')(outgoing);
    const latestRecall = () => h.wandActions.getLogs().entries.find(e => e.kind === 'recall');
    assert.equal(latestRecall().deliveryStatus, 'sent', '含 {{user}} 旧档案在展开后必须核对成功（sent），不再误报未能核对');
    assert.ok(latestRecall().finalMemory.includes('萧既白曾经的任课老师'));
    assert.doesNotMatch(latestRecall().stats?.diagnostics || '', /未能核对原因/);

    // 3. 验证 4 种真实未能核对场景的精准安全诊断，以及恢复后自动清除
    const cases = [
        {
            name: 'modified',
            messages: [{ role: 'system', content: stAssembledMemory.replace('礼盒', '木盒') }, { role: 'user', content: '礼盒里装着什么？' }],
            expect: /内容与注入原文不一致/
        },
        {
            name: 'non_system',
            messages: [{ role: 'user', content: stAssembledMemory }, { role: 'user', content: '礼盒里装着什么？' }],
            expect: /位于非 system 消息中/
        },
        {
            name: 'duplicate',
            messages: [
                { role: 'system', content: stAssembledMemory },
                { role: 'system', content: stAssembledMemory },
                { role: 'user', content: '礼盒里装着什么？' }
            ],
            expect: /检测到多份相同记忆块/
        },
        {
            name: 'missing',
            messages: [{ role: 'system', content: '外部系统提示' }, { role: 'user', content: '礼盒里装着什么？' }],
            expect: /未找到哈罗记忆块/
        }
    ];
    for (const c of cases) {
        const req = { type: 'normal', messages: structuredClone(c.messages) };
        await h.handlers.get('chat_completion_settings_ready')(req);
        const entry = latestRecall();
        assert.equal(entry.deliveryStatus, 'unverified', c.name);
        assert.match(entry.stats?.diagnostics || '', c.expect, c.name);
        assert.doesNotMatch(entry.stats?.diagnostics || '', /丝绒礼盒|苏晴|萧既白|木盒/, `${c.name}: 诊断不得泄露剧情正文`);
    }

    // 恢复原样再次校验 -> 重新回到 sent 且清除未能核对原因
    await h.handlers.get('chat_completion_settings_ready')({
        type: 'normal',
        messages: [
            { role: 'system', content: stAssembledMemory },
            { role: 'user', content: '礼盒里装着什么？' }
        ]
    });
    assert.equal(latestRecall().deliveryStatus, 'sent');
    assert.doesNotMatch(latestRecall().stats?.diagnostics || '', /未能核对原因/);
});
