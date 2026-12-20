import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    extractJsonPayload,
    decodeBatch,
    extractionRules
} from '../backfill.js';
import {
    generateSummary,
    resolveDirectFetch,
    withTransAmFetchBypass,
    isTransAmPluginToolDisabled
} from '../provider_api.js';
import {
    exportGraphJson,
    importGraphJson,
    buildExportFilename,
    sanitizeFilenameSegment
} from '../graph_io.js';
import { bootHarness } from './host_fixture.mjs';

function makeFact(id, content, messageId, extra = {}) {
    return {
        id,
        content,
        messageId,
        entities: [],
        keywords: [],
        ...extra
    };
}

// ============================================================================
// Batch 1 (P0-A): Single-card follow speaker, callback/phone/solo, user-floor
// preservation in restrictSceneDetails, and 1-Hop zero-hit seed guard
// ============================================================================

test('P0-A: 单卡 follow 动态跟随在场角色、回拨/通话续接、挂断独处与引用防误触发', async () => {
    const h = await bootHarness({
        chatId: 'single-card-follow',
        chat: [
            { is_user: false, name: '林晚', mes: '林晚在画室整理素描本。' },
            { is_user: true, name: '林舟', mes: '林晚，今天画什么？' }
        ]
    });
    const { graph, ctx, idxSandbox } = h;
    ctx.name2 = '林晚';
    ctx.characters = [{ name: '林晚' }];
    const prompts = new Map();
    idxSandbox.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    Object.assign(idxSandbox.getSettings(), {
        enabled: true,
        speakerMode: 'follow',
        autoSeedProfileFromLore: false,
        autoHideCoveredFloors: false,
        maskAbsentHistory: true
    });

    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['林晚'], location: '画室', timestamp: '第1天·上午' },
        facts: [makeFact('f_lw', '林晚在画室藏了一幅未完成的油画。', 0, { entities: ['林晚', '画室', '油画'], keywords: ['油画'] })],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_lw', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'e2', messageId: 2, participants: ['陈默'], location: '走廊', timestamp: '第1天·中午' },
        facts: [makeFact('f_cm', '陈默在走廊拾到了一把银色怀表。', 2, { entities: ['陈默', '走廊', '怀表'], keywords: ['怀表'] })],
        epistemicGrants: [{ npcId: '陈默', factId: 'f_cm', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'e3', messageId: 3, participants: ['苏晴'], location: '天台', timestamp: '第1天·下午' },
        facts: [makeFact('f_sq', '苏晴在天台留下了一张红色便签。', 3, { entities: ['苏晴', '天台', '便签'], keywords: ['便签'] })],
        epistemicGrants: [{ npcId: '苏晴', factId: 'f_sq', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    }, { skipEmbedding: true });

    // 1. 卡片角色林晚在场 -> 锁定林晚单人视角
    const state1 = idxSandbox.resolveFollowState(ctx, ctx.chat, 2);
    assert.equal(state1.activeNpc, '林晚');
    assert.equal(state1.isSceneMode, false);

    // 2. 林晚离场、仅陈默在场 -> 动态切换至陈默
    ctx.chat.push(
        { is_user: false, name: '林晚', mes: '林晚离开后，走廊里只有陈默站在窗边。' },
        { is_user: true, name: '林舟', mes: '陈默，怀表修好了吗？' }
    );
    graph.messagePresence.set(2, new Set(['陈默']));
    const state2 = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(state2.activeNpc, '陈默');
    assert.equal(state2.isSceneMode, false);

    // 3. 林晚离场、陈默与苏晴同场 -> 自动切换为二人群像模式
    ctx.chat.push(
        { is_user: false, name: '林晚', mes: '走廊里陈默和苏晴并肩站着。' },
        { is_user: true, name: '林舟', mes: '你们都在聊什么？' }
    );
    graph.messagePresence.set(4, new Set(['陈默', '苏晴']));
    const state3 = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(state3.isSceneMode, true);
    assert.deepEqual([...state3.targetNpcs], ['陈默', '苏晴']);

    // 4. 引号内对话提及电话 -> 绝不误触发离场回拨切换
    ctx.chat[ctx.chat.length - 1] = { is_user: true, name: '林舟', mes: '我说：“刚才陈默提到林晚给我回拨电话了。”' };
    const stateQuoted = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(stateQuoted.isSceneMode, true, 'quoted phone phrase must not switch away from current scene');

    // 5. 显式回拨离场角色林晚 -> 切换到林晚
    ctx.chat[ctx.chat.length - 1] = { is_user: true, name: '林舟', mes: '我看到林晚的未接来电，立刻回拨过去。' };
    const stateCallback = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(stateCallback.activeNpc, '林晚');
    assert.equal(stateCallback.isSceneMode, false);

    // 6. 玩家独处房间、上一楼正在和苏晴通话（participants=['林舟'], userMsgPresent=['苏晴']）-> 延续通话对象苏晴
    const phoneFloor = ctx.chat.length;
    ctx.chat.push(
        { is_user: false, name: '林晚', mes: '电话那头传来苏晴略显沙哑的声音，话筒里能听到风声。' },
        { is_user: true, name: '林舟', mes: '“嗯，听清了，别着凉。”' }
    );
    await graph.ingestEvent({
        event: { id: 'e_phone', messageId: phoneFloor, participants: ['林舟'], userMsgPresent: ['苏晴'], location: '卧室' },
        facts: [],
        epistemicGrants: []
    }, { skipEmbedding: true });
    const statePhoneCont = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(statePhoneCont.activeNpc, '苏晴');
    assert.equal(statePhoneCont.isSceneMode, false);

    // 7. 挂断电话独自休息 -> targetNpcs: []，不注入任何 NPC 记忆
    ctx.chat[ctx.chat.length - 1] = { is_user: true, name: '林舟', mes: '我挂断电话，关上房门独自睡觉休息。' };
    const stateSolo = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(stateSolo.isSceneMode, true);
    assert.deepEqual([...stateSolo.targetNpcs], []);

    prompts.clear();
    const outbound = ctx.chat.map(m => ({ ...m }));
    await idxSandbox.epistemicGraphInterceptor(outbound, 4096, () => {}, 'normal');
    assert.equal(prompts.get('epistemic_memory') || '', '', 'solo/hangup turn must not inject NPC memory');

    // 8. 切换到世界/群像卡名（不在 graph.npcs 中）：保留 2.0.1 群像模式，同时支持显式独处与离场回拨
    ctx.name2 = '沈仁县·多角色世界卡';
    ctx.characters = [{ name: '沈仁县·多角色世界卡' }];
    ctx.chat[ctx.chat.length - 1] = { is_user: true, name: '林舟', mes: '陈默，我们去看看仓库。' };
    graph.messagePresence.set(phoneFloor, new Set(['陈默', '苏晴']));
    const worldNormal = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(worldNormal.isSceneMode, true);
    assert.equal(worldNormal.targetNpcs, undefined, 'world card preserves 2.0.1 resolveSceneNpcs for normal on-stage turn');
    ctx.chat[ctx.chat.length - 1] = { is_user: true, name: '林舟', mes: '我看到林晚的未接来电，立刻回拨过去。' };
    const worldCallback = idxSandbox.resolveFollowState(ctx, ctx.chat, ctx.chat.length);
    assert.equal(worldCallback.activeNpc, '林晚', 'world card still honors off-stage explicit callback');
    assert.equal(worldCallback.isSceneMode, false);
});

test('P0-A: restrictSceneDetails 保留已覆盖在场用户楼层，同时 maskAbsentHistory 仍隔离不在场用户楼层', async () => {
    const graph = new LongTermEpistemicGraph(null);
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['沈星'], userMsgPresent: ['沈星'] },
        facts: [makeFact('f0', '沈星收到了一封信。', 0)],
        epistemicGrants: [{ npcId: '沈星', factId: 'f0', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'e3', messageId: 3, participants: ['陈默'], userMsgPresent: ['陈默'] },
        facts: [makeFact('f3', '陈默暗中藏起账本。', 3, { isSecret: true, anchor: '暗中藏起' })],
        epistemicGrants: [{ npcId: '陈默', factId: 'f3', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    }, { skipEmbedding: true });
    graph.coveredFloors.set(0, 's0');
    graph.coveredFloors.set(1, 's1');
    graph.coveredFloors.set(2, 's2');
    graph.coveredFloors.set(3, 's3');

    const rawChat = [
        { is_user: true, name: '林舟', mes: '沈星，信里写了什么？' },
        { is_user: false, name: '沈星', mes: '沈星展开信纸。' },
        { is_user: true, name: '林舟', mes: '陈默，你暗中藏起账本了吗？' },
        { is_user: false, name: '陈默', mes: '陈默点点头，把账本暗中藏起。' },
        { is_user: true, name: '林舟', mes: '现在我们去码头吧。' }
    ];
    const chatCopy = rawChat.map(m => ({ ...m }));
    graph.restrictSceneDetails(chatCopy, '沈星', {
        originalChat: rawChat,
        floors: [0, 1, 2, 3, 4],
        recentWindowSize: 16,
        isolationMode: 'strict'
    });
    assert.equal(chatCopy[0].mes, '沈星，信里写了什么？', 'covered present user floor must not be replaced by detail mask');
    assert.equal(chatCopy[2].mes, '陈默，你暗中藏起账本了吗？', 'restrictSceneDetails leaves user floor masking to maskAbsentHistory');
    assert.match(chatCopy[3].mes, /未察觉细节|未注意到该段细节/, 'secret assistant floor unknown to 沈星 is still masked');
    assert.doesNotMatch(chatCopy[3].mes, /暗中藏起/);
});

test('P0-A: 1-Hop 零命中种子守卫防止无关查询扩散噪声', async () => {
    const graph = new LongTermEpistemicGraph(null);
    await graph.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: ['沈星'] },
        facts: [
            makeFact('f_a', '沈星在灯塔检修了旧发报机。', 1, { entities: ['灯塔', '发报机'], keywords: ['灯塔'] }),
            makeFact('f_b', '灯塔管理员记录了潮汐时刻表。', 1, { entities: ['灯塔', '潮汐时刻表'], keywords: ['潮汐'] })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_a', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_b', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    // 加入 8 条不同楼层的其他事实，把 topK=1 限制到仅选中 1 条零命中种子
    const res = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '完全无关的草莓蛋糕食谱',
        currentMsgId: 10,
        topK: 1
    });
    const hopFacts = res.activeFacts.filter(f => f.isHopExpanded && !f.isSiblingPulled);
    assert.equal(hopFacts.length, 0, 'zero-signal seed must not trigger 1-hop entity expansion');
});

// ============================================================================
// Batch 2 (P0-B + P1 Rule #11): Provider resilience, JSON salvage, retries, #11
// ============================================================================

test('P0-B: resolveDirectFetch / withTransAmFetchBypass / isTransAmPluginToolDisabled', async () => {
    const calls = [];
    const baseFetch = async (url) => { calls.push(url); return { ok: true }; };
    const wrapped1 = async (url) => baseFetch(url);
    wrapped1.__twintailPlugin_fetch_v1__ = { original: baseFetch, bypass: false };
    const wrapped2 = async (url) => wrapped1(url);
    wrapped2.__twintailPlugin_fetch_v1__ = { original: wrapped1, bypass: false };

    assert.equal(resolveDirectFetch(wrapped2), baseFetch, 'unwraps nested __twintailPlugin_fetch_v1__');

    const fakeEnv = { fetch: wrapped2 };
    let seenDuring = null;
    await withTransAmFetchBypass(async () => {
        seenDuring = [wrapped2.__twintailPlugin_fetch_v1__.bypass, wrapped1.__twintailPlugin_fetch_v1__.bypass];
    }, fakeEnv);
    assert.deepEqual(seenDuring, [true, true]);
    assert.equal(wrapped2.__twintailPlugin_fetch_v1__.bypass, false);
    assert.equal(wrapped1.__twintailPlugin_fetch_v1__.bypass, false);

    // 抛异常时也必须恢复原 bypass 状态
    await assert.rejects(() => withTransAmFetchBypass(async () => {
        assert.equal(wrapped2.__twintailPlugin_fetch_v1__.bypass, true);
        throw new Error('boom');
    }, fakeEnv), /boom/);
    assert.equal(wrapped2.__twintailPlugin_fetch_v1__.bypass, false);

    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { pluginEnabled: false } }) } }), true);
    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { transAmMode: 'off' } }) } }), true);
    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { externalPluginPolicyMode: 'custom', pluginToolTransport: 'off' } }) } }), true);
    assert.equal(isTransAmPluginToolDisabled({ __taCoreKernel__: { getStatus: () => ({ settings: { pluginEnabled: true, transAmMode: 'on' } }) } }), false);
});

test('P0-B: extractChoiceText tool_calls 兜底、No message generated -> EMPTY_OUTPUT 与 TIMEOUT 错误码', async () => {
    const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/tool/chat/completions') {
            res.end(JSON.stringify({
                choices: [{
                    message: {
                        content: '',
                        tool_calls: [{ function: { arguments: JSON.stringify({ items: [{ source: 0, facts: [] }] }) } }]
                    }
                }]
            }));
        } else if (req.url === '/tool-resp/chat/completions') {
            res.end(JSON.stringify({
                choices: [{
                    message: {
                        content: null,
                        tool_calls: [{ function: { arguments: JSON.stringify({ response: 'TOOL_FALLBACK_TEXT' }) } }]
                    }
                }]
            }));
        } else {
            res.statusCode = 404;
            res.end('{}');
        }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const toolJson = await generateSummary(
            { mode: 'openai-compatible', baseUrl: `${base}/tool`, model: 'm1' },
            { prompt: 'hi' }, {}, 'sk-test'
        );
        assert.deepEqual(JSON.parse(toolJson), { items: [{ source: 0, facts: [] }] });

        const toolResp = await generateSummary(
            { mode: 'openai-compatible', baseUrl: `${base}/tool-resp`, model: 'm1' },
            { prompt: 'hi' }, {}, 'sk-test'
        );
        assert.equal(toolResp, 'TOOL_FALLBACK_TEXT');

        // tavern: No message generated -> code === 'EMPTY_OUTPUT'
        await assert.rejects(
            () => generateSummary({ mode: 'tavern' }, { prompt: 'hi' }, {
                async generateRaw() { throw new Error('No message generated'); }
            }),
            err => err.code === 'EMPTY_OUTPUT' && /No message generated/.test(err.message)
        );

        // profile: empty response -> code === 'EMPTY_OUTPUT'
        await assert.rejects(
            () => generateSummary({ mode: 'profile', profileId: 'p1' }, { prompt: 'hi' }, {
                ConnectionManagerRequestService: {
                    async sendRequest() { throw new Error('Empty completion from upstream'); }
                }
            }),
            err => err.code === 'EMPTY_OUTPUT'
        );

        // timeout -> code === 'TIMEOUT'
        await assert.rejects(
            () => generateSummary({ mode: 'tavern' }, { prompt: 'hi', timeoutMs: 25 }, {
                generateRaw: () => new Promise(() => {})
            }),
            err => err.code === 'TIMEOUT'
        );
    } finally {
        server.close();
    }
});

test('P0-B + Rule #11: decodeBatch 截断 JSON 抢救、外层别名包装、数字ID、标签源索引、可空字段与 #11 规则', () => {
    const batch = [
        { key: 'eg-backfill:["chat",0]:0', partIndex: 0, refs: [[0, 's0']], stamp: 's0', book: false, text: '沈星在书房锁上了铁箱。' },
        { key: 'eg-backfill:["chat",1]:0', partIndex: 0, refs: [[1, 's1']], stamp: 's1', book: false, text: '陈默离开码头去了诊所。' }
    ];

    // 1. 未闭合代码围栏 + 截断第二条 item -> 成功抢救完整的第一条
    const truncated = '```json\n{"items":[{"source":"SOURCE 0","facts":[{"id":1,"content":"沈星在书房锁上了铁箱。","quote":"沈星在书房锁上了铁箱。","core":true}],"participants":["沈星"],"grants":[{"npcId":"沈星","factId":1,"sourceType":"ACTOR","quote":"沈星在书房锁上了铁箱。"}]},{"source":"SOURCE 1","facts":[{"id":2,"content":"截断了...';
    const extracted = extractJsonPayload(truncated);
    assert.equal(extracted.items.length, 1);
    const decodedTrunc = decodeBatch(truncated, batch);
    assert.equal(decodedTrunc.length, 1);
    assert.equal(decodedTrunc[0].facts[0].isCore, true);
    assert.equal(decodedTrunc[0].epistemicGrants.length, 1);

    // 2. results 包装键 + 省略 participants/grants + 中文「楼层1」源索引
    const wrappedRaw = JSON.stringify({
        results: [
            { source: '楼层 0', facts: [{ id: 10, content: '沈星在书房锁上了铁箱。', quote: '沈星在书房锁上了铁箱。' }] },
            { source: '楼层 1', facts: [{ id: 20, content: '陈默离开码头去了诊所。', quote: '陈默离开码头去了诊所。' }], participants: ['陈默'], grants: [{ npcId: '陈默', factId: 20, sourceType: 'ACTOR', quote: '陈默离开码头去了诊所。' }] }
        ]
    });
    const decodedWrapped = decodeBatch(wrappedRaw, batch);
    assert.equal(decodedWrapped.length, 2);
    assert.equal(decodedWrapped[0].event.participants.length, 0);
    assert.equal(decodedWrapped[0].epistemicGrants.length, 0);
    assert.equal(decodedWrapped[1].epistemicGrants.length, 1);

    // 3. Rule #11 校验
    assert.match(extractionRules, /"isSecret":true ONLY for deliberate secrets/);
    assert.match(extractionRules, /never treat a place merely mentioned in dialogue as current/);
    assert.match(extractionRules, /Optional "core":true on a fact ONLY for lasting turning points/);
});

test('P0-B: startBackfill 502/EMPTY_OUTPUT 自动切换直通重试 + 429 退避 + TIMEOUT 拆批单条恢复', async () => {
    let callCount = 0;
    const seenOpts = [];
    const sleptMs = [];
    const h = await bootHarness({
        chatId: 'bf-resilience-chat',
        chat: [
            { is_user: false, name: '沈星', mes: '沈星打开了仓库暗门。' },
            { is_user: false, name: '沈星', mes: '陈默交出了旧账本。' },
            { is_user: true, name: '林舟', mes: '接下来怎么办？' }
        ]
    });
    h.idxSandbox.LongTermEpistemicGraph = LongTermEpistemicGraph;
    h.idxSandbox.setTimeout = (fn, ms = 0) => { sleptMs.push(ms); fn(); return 0; };
    h.idxSandbox.clearTimeout = () => {};
    h.idxSandbox.generateSummary = async (_cfg, opts) => {
        callCount++;
        seenOpts.push({ bypassTransAmFetch: opts.bypassTransAmFetch, prompt: opts.prompt });
        // 第 1 次：502 -> 立即触发 bypassTransAmFetch=true 重试
        if (callCount === 1) throw Object.assign(new Error('HTTP 502 Bad Gateway'), { status: 502 });
        // 第 2 次（已开启 bypass）：429 -> 触发退避等待重试
        if (callCount === 2) throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, retryAfterMs: 1200 });
        // 第 3 次：双条批次持续 TIMEOUT -> 耗尽瞬时重试后触发拆分为单条
        if (opts.prompt.includes('SOURCE 1')) throw Object.assign(new Error('等待超时'), { code: 'TIMEOUT' });
        if (opts.prompt.includes('沈星打开了仓库暗门')) {
            return JSON.stringify({
                items: [{ source: 0, facts: [{ id: 'a', content: '沈星打开了仓库暗门。', quote: '沈星打开了仓库暗门。', core: true }], participants: ['沈星'], grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR', quote: '沈星打开了仓库暗门。' }] }]
            });
        }
        return JSON.stringify({
            items: [{ source: 0, facts: [{ id: 'b', content: '陈默交出了旧账本。', quote: '陈默交出了旧账本。' }], participants: ['陈默'], grants: [{ npcId: '陈默', factId: 'b', sourceType: 'ACTOR', quote: '陈默交出了旧账本。' }] }]
        });
    };
    Object.assign(h.idxSandbox.getSettings(), {
        enabled: true,
        autoHideCoveredFloors: false,
        summaryApi: { mode: 'tavern' }
    });
    await h.idxSandbox.startBackfill('gap');
    assert.equal(seenOpts[0].bypassTransAmFetch, undefined);
    assert.equal(seenOpts[1].bypassTransAmFetch, true, '502 triggers bypassTransAmFetch retry');
    assert.ok(sleptMs.includes(1200), '429 respects retryAfterMs backoff');
    assert.equal(h.graph.facts.size, 2, 'split-to-single recovers both floors');
    assert.equal([...h.graph.facts.values()].some(f => f.isCore), true, 'backfill core flag persisted');
    assert.match(h.idxSandbox.buildGraphRulesText(h.idxSandbox.getSettings(), false), /Set "isSecret":true ONLY/);
});

// ============================================================================
// Batch 3 (P1-A): Core Memory Pinning + Recent Hidden Spine + 45% Soft-Cap + Sibling
// ============================================================================

test('P1-A: 核心记忆完整生命周期、置顶预算、零泄密/失真隔离、被取代自动退场与 UI 联动', async () => {
    const graph = new LongTermEpistemicGraph(null);
    await graph.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: ['沈星', '陈默'] },
        facts: [
            makeFact('f_core_secret', '沈星立誓绝不把密匣交给教会。', 1, { isSecret: true, isCore: true, entities: ['沈星', '密匣'] }),
            makeFact('f_normal', '沈星和陈默在茶馆喝了乌龙茶。', 1, { entities: ['沈星', '陈默', '茶馆'] }),
            makeFact('f_old_vow', '沈星曾发誓永不离开港口。', 1, { isCore: true, state: { entity: '沈星', field: '去留', value: '留在港口' } })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_core_secret', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_normal', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '陈默', factId: 'f_normal', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_old_vow', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    // 路人甲仅听闻关于核心事实的失真传言
    graph.ensureNpc('路人甲');
    graph.grantKnowledge({
        npcId: '路人甲',
        factId: 'f_core_secret',
        sourceType: 'HEARSAY',
        sourceNpc: '沈星',
        distortedContent: '沈星好像打算把一只普通木盒卖给商行。',
        learnedAtMsg: 2
    });

    // 1. 零泄密：陈默不知道 f_core_secret，检索与提示词绝不能出现
    const resChen = await graph.retrieveContextForNpc({ npcId: '陈默', queryText: '密匣 教会', currentMsgId: 5, topK: 4 });
    assert.equal(resChen.coreFacts.length, 0);
    const promptChen = graph.buildEpistemicPrompt({ npcId: '陈默', ...resChen });
    assert.doesNotMatch(promptChen, /密匣|教会|核心记忆/);

    // 2. 失真隔离：路人甲即使该事实是 core，也只能看到失真版本，绝不泄漏原秘密
    const resRumored = await graph.retrieveContextForNpc({ npcId: '路人甲', queryText: '今天天气不错', currentMsgId: 5, topK: 4 });
    const promptRumored = graph.buildEpistemicPrompt({ npcId: '路人甲', ...resRumored });
    assert.match(promptRumored, /普通木盒卖给商行/);
    assert.doesNotMatch(promptRumored, /密匣|教会/);

    // 3. 沈星单人提示词置顶核心记忆，即使查询完全无关
    const resShen = await graph.retrieveContextForNpc({ npcId: '沈星', queryText: '今天天气不错', currentMsgId: 5, topK: 4 });
    assert.equal(resShen.coreFacts.length, 2);
    const promptShen = graph.buildEpistemicPrompt({ npcId: '沈星', ...resShen, maxPromptChars: 2400 });
    assert.match(promptShen, /【⭐ 核心记忆（常驻置顶）】/);
    assert.match(promptShen, /⭐ 1\./);
    assert.match(promptShen, /密匣/);

    // 4. 被新事实取代后，旧核心记忆自动退出核心置顶
    await graph.ingestEvent({
        event: { id: 'e3', messageId: 3, participants: ['沈星'] },
        facts: [makeFact('f_new_vow', '沈星决定明日启程离开港口。', 3, { supersedesFactId: 'f_old_vow', state: { entity: '沈星', field: '去留', value: '离开港口' } })],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_new_vow', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    }, { skipEmbedding: true });
    const resAfterSup = await graph.retrieveContextForNpc({ npcId: '沈星', queryText: '天气', currentMsgId: 5, topK: 4 });
    assert.deepEqual(resAfterSup.coreFacts.map(f => f.factId), ['f_core_secret'], 'superseded core fact must exit coreFacts');

    // 5. shortId 切换 + serialize/deserialize + export/import 完整往返
    const shortNormal = graph.facts.get('f_normal').shortId;
    assert.equal(graph.setFactCore(shortNormal, true), true);
    assert.equal(graph.facts.get('f_normal').isCore, true);

    const g2 = new LongTermEpistemicGraph(null);
    g2.deserialize(graph.serialize());
    assert.equal(g2.facts.get('f_normal').isCore, true);
    assert.equal(g2.facts.get('f_core_secret').isCore, true);

    const exported = exportGraphJson(g2);
    const g3 = new LongTermEpistemicGraph(null);
    await importGraphJson(exported, g3);
    assert.equal(g3.facts.get('f_normal').isCore, true);
    assert.equal(g3.facts.get('f_core_secret').isCore, true);

    // 6. 群像模式：沈星私有核心记忆严格留在 <private_memory of="沈星">，陈默共知核心标 ⭐
    const scenePrompt = await graph.buildSceneEpistemicPrompt(['沈星', '陈默'], 6, '随便聊聊', {
        presentNpcs: ['沈星', '陈默'],
        focusNpcs: ['陈默'],
        maxPromptChars: 2800
    });
    assert.match(scenePrompt, /⭐.*乌龙茶/);
    assert.match(scenePrompt, /<private_memory of="沈星">[\s\S]*⭐[\s\S]*密匣[\s\S]*<\/private_memory>/);
    assert.doesNotMatch(scenePrompt, /<private_memory of="陈默">[\s\S]*密匣/);

    // 7. 上限 4 条与 25% 预算帽检查
    const capGraph = new LongTermEpistemicGraph(null);
    for (let i = 0; i < 6; i++) {
        await capGraph.ingestEvent({
            event: { id: `ce_${i}`, messageId: i + 1, participants: ['沈星'] },
            facts: [makeFact(`cf_${i}`, `核心誓言第${i}条：一段用来测试预算上限与条数上限的详细约定内容。`, i + 1, { isCore: true })],
            epistemicGrants: [{ npcId: '沈星', factId: `cf_${i}`, sourceType: 'ACTOR', learnedAtMsg: i + 1 }]
        }, { skipEmbedding: true });
    }
    const capRes = await capGraph.retrieveContextForNpc({ npcId: '沈星', queryText: '无关', currentMsgId: 20, topK: 8 });
    assert.equal(capRes.coreFacts.length, 4, 'at most 4 core facts returned');
    const capPrompt = capGraph.buildEpistemicPrompt({ npcId: '沈星', ...capRes, maxPromptChars: 1600 });
    const starLines = capPrompt.split('\n').filter(l => l.startsWith('⭐ '));
    assert.ok(starLines.length >= 1 && starLines.length <= 4);
    assert.ok(starLines.join('\n').length <= 600);
});

test('P1-A: 近期隐藏主线保底 (Recent Hidden Spine)、45% 远古软上限 + Pass-2 回填、同楼兄弟事实拉齐 (零泄密)', async () => {
    // 1. Recent Hidden Spine + 45% Ancient Soft-Cap + Pass-2 Backfill
    const g = new LongTermEpistemicGraph(null);
    for (let fl = 1; fl <= 12; fl++) {
        await g.ingestEvent({
            event: { id: `old_${fl}`, messageId: fl, participants: ['沈星'] },
            facts: [makeFact(`old_${fl}`, `第${fl}楼远古案件：港口青铜钥匙线索记录第${fl}段补充说明文本。`, fl, { entities: ['港口', '青铜钥匙'], keywords: ['青铜钥匙'] })],
            epistemicGrants: [{ npcId: '沈星', factId: `old_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
        }, { skipEmbedding: true });
    }
    for (let fl = 36; fl <= 46; fl++) {
        await g.ingestEvent({
            event: { id: `mid_${fl}`, messageId: fl, participants: ['沈星'] },
            facts: [makeFact(`mid_${fl}`, `第${fl}楼近期主线进展：沈星在旧书店核对新账单第${fl}页。`, fl, { entities: ['旧书店', '账单'] })],
            epistemicGrants: [{ npcId: '沈星', factId: `mid_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
        }, { skipEmbedding: true });
    }
    const visibleFull = new Set([47, 48, 49, 50]);
    const spineRes = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '港口青铜钥匙的线索',
        currentMsgId: 51,
        topK: 8,
        visibleFullFloors: visibleFull
    });
    const seeds = spineRes.activeFacts.filter(f => !f.isHopExpanded);
    assert.ok(seeds.length <= 8);
    // Top-3 必须是高相关远古青铜钥匙事实，不得被 spine 顶掉
    assert.ok(seeds.slice(0, 3).every(f => f.factId.startsWith('old_')), 'Top-3 high-relevance seeds preserved');
    // 必须至少有 1 条近期隐藏主线事实（floor >= 46 - 22 = 24）
    assert.ok(seeds.some(f => f.messageId >= 24 && f.messageId <= 46), 'Recent hidden spine fact guaranteed');

    // 紧预算下 45% 软上限保留近中期主线；宽预算下 Pass-2 回填远古记忆
    const tightPrompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        ...spineRes,
        maxPromptChars: 1350,
        visibleFullFloors: visibleFull
    });
    assert.match(tightPrompt, /近期主线进展/, '45% ancient soft-cap ensures recent/mid spine survives tight budget');

    const onlyAncientRes = {
        activeFacts: spineRes.activeFacts.filter(f => f.factId.startsWith('old_')),
        coreFacts: [],
        historicalFacts: []
    };
    const wideAncientPrompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        ...onlyAncientRes,
        maxPromptChars: 2400,
        hiddenFloorCeiling: 46
    });
    const ancientMatches = wideAncientPrompt.match(/远古案件/g) || [];
    assert.ok(ancientMatches.length >= 6, 'Pass-2 backfills deferred ancient facts when remaining budget allows');

    // 2. Same-Floor Sibling Fact Pull-in（含零泄密验证）
    const sg = new LongTermEpistemicGraph(null);
    await sg.ingestEvent({
        event: { id: 'ev_sib', messageId: 10, participants: ['沈星', '陈默'] },
        facts: [
            makeFact('sib_0', '沈星在灯塔找到了金色怀表。', 10, { orderIndex: 0, entities: ['金色怀表'], keywords: ['金色怀表'] }),
            makeFact('sib_1', '怀表背面刻着十三号船坞坐标。', 10, { orderIndex: 1, entities: ['船坞'] }),
            makeFact('sib_secret', '沈星悄悄撕下了船坞地图的一角。', 10, { orderIndex: 2, isSecret: true })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'sib_0', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '沈星', factId: 'sib_1', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '沈星', factId: 'sib_secret', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '陈默', factId: 'sib_0', sourceType: 'WITNESS', learnedAtMsg: 10 }
            // 故意不给陈默 sib_1 和 sib_secret 的知情权！
        ]
    }, { skipEmbedding: true });
    // 添加若干干扰事实把 topK=3 填满（只命中 sib_0，未直接命中 sib_1）
    for (let i = 0; i < 4; i++) {
        await sg.ingestEvent({
            event: { id: `pad_${i}`, messageId: 12 + i, participants: ['沈星', '陈默'] },
            facts: [makeFact(`pad_${i}`, `金色怀表讨论记录第${i}条。`, 12 + i, { entities: ['金色怀表'] })],
            epistemicGrants: [
                { npcId: '沈星', factId: `pad_${i}`, sourceType: 'ACTOR', learnedAtMsg: 12 + i },
                { npcId: '陈默', factId: `pad_${i}`, sourceType: 'ACTOR', learnedAtMsg: 12 + i }
            ]
        }, { skipEmbedding: true });
    }

    const resSibShen = await sg.retrieveContextForNpc({ npcId: '沈星', queryText: '金色怀表', currentMsgId: 20, topK: 3 });
    assert.ok(resSibShen.activeFacts.filter(f => !f.isHopExpanded).length <= 3, 'primary count stays <= topK');
    assert.ok(resSibShen.activeFacts.some(f => f.factId === 'sib_1' && f.isSiblingPulled === true), 'same-floor sibling sib_1 pulled in for 沈星');

    const resSibChen = await sg.retrieveContextForNpc({ npcId: '陈默', queryText: '金色怀表', currentMsgId: 20, topK: 3 });
    assert.equal(resSibChen.activeFacts.some(f => f.factId === 'sib_1' || f.factId === 'sib_secret'), false, 'zero leak: unauthorized siblings never pulled for 陈默');
});

// ============================================================================
// Batch 4 (P1-B): Chinese Export Filename + Inline Entities/Keywords Editing
// ============================================================================

test('P1-B: buildExportFilename 中文友好导出文件名、前缀去重与非法/保留名清洗', () => {
    const fixedNow = new Date(2026, 11, 19, 10, 5);
    assert.equal(
        buildExportFilename({ chatId: '沈星 - 2026-12-19@10h05m', characterName: '沈星', now: fixedNow }),
        '哈罗记忆库_沈星_2026-12-19_10h05m.json'
    );
    assert.equal(
        buildExportFilename({ chatId: '茶话会存档:01*?', groupName: '反差修仙/群聊', isGroup: true, now: fixedNow }),
        '哈罗记忆库_反差修仙_群聊_茶话会存档_01.json'
    );
    assert.equal(
        buildExportFilename({ chatId: '', characterName: '', now: fixedNow }),
        '哈罗记忆库_备份_2026-12-19_1005.json'
    );
    assert.equal(sanitizeFilenameSegment('CON'), '_CON');
    assert.equal(sanitizeFilenameSegment('NUL'), '_NUL');
});

test('P1-B: 实体与关键词内联编辑（核心引擎 + 别名归一 + 召回/1-Hop即时生效 + 2.0.1 UI 面板端到端）', async () => {
    const h = await bootHarness({
        chatId: '沈星 - 2026-12-19@11h00m',
        chat: [{ is_user: false, name: '沈星', mes: '沈星收起了一枚铜币。' }]
    });
    const { graph, wandActions, panel, uiSandbox } = h;
    graph.ensureNpc('沈星', '沈星', ['阿星']);
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['沈星'] },
        facts: [
            makeFact('f_coin', '沈星把那枚旧物放进了暗袋。', 0, { entities: ['沈星'], keywords: ['暗袋'] }),
            makeFact('f_dock', '南港旧钟楼的地下门需要密匙才能开启。', 0, { entities: ['旧钟楼'], keywords: ['地下门'] })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_coin', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '沈星', factId: 'f_dock', sourceType: 'ACTOR', learnedAtMsg: 0 }
        ]
    }, { skipEmbedding: true });

    // 1. 导出文件名检查
    const exp = wandActions.exportGraphFile();
    assert.equal(exp.filename, '哈罗记忆库_沈星_2026-12-19_11h00m.json');

    // 2. 通过 editFactAndNpcEdge 修改 entities & keywords（含别名「阿星」自动归一为「沈星」）
    const editRes = await wandActions.editFactAndNpcEdge('f_coin', '沈星', {
        entities: '阿星，旧钟楼，青铜信物',
        keywords: '密匙，暗语信物'
    });
    assert.equal(editRes.ok, true);
    assert.equal(editRes.changed, true);
    assert.deepEqual(graph.facts.get('f_coin').entities, ['沈星', '旧钟楼', '青铜信物']);
    assert.deepEqual(graph.facts.get('f_coin').keywords, ['密匙', '暗语信物']);
    assert.ok(graph.entities.get('青铜信物')?.has('f_coin'), 'derived entities index rebuilt');

    // 新关键词未出现在正文里，因 authorTags=true 仍可直接触发召回并经「旧钟楼」1-Hop 关联到 f_dock
    const meta = {};
    const recallRes = await graph.retrieveContextForNpc({
        npcId: '沈星', outMeta:meta,
        queryText: '暗语信物在哪里',
        currentMsgId: 2,
        topK: 1
    });
    assert.equal(recallRes.activeFacts[0].factId, 'f_coin', 'custom edited keyword recalls f_coin immediately');
    assert.equal(recallRes.activeFacts.length, 1, 'K=1 时关联项不能突破上限');
    assert.ok(meta.linkedFactIds.includes('f_dock'), '作者补入的旧钟楼仍可从种子关联到码头');
    const linked = await graph.retrieveContextForNpc({
        npcId: '沈星', queryText: '暗语信物在哪里', currentMsgId: 2, topK: 2
    });
    assert.deepEqual(linked.activeFacts.map(f => f.factId), ['f_coin', 'f_dock']);
    assert.equal(linked.activeFacts[1].entities.includes('旧钟楼'), true);

    // 3. 2.0.1 面板 UI 联动：核心置顶按钮 + 仅核心筛选 + 内联编辑 entities/keywords
    const click = async (el) => {
        assert.ok(el, 'expected UI button to exist');
        await panel.dispatch('click', el);
        await new Promise(r => setTimeout(r, 0));
    };
    uiSandbox.openMemoryCenter('memories');
    await new Promise(r => setTimeout(r, 0));
    const coreBtn = panel.querySelector('[data-action="toggleFactCore"][data-fact-id="f_coin"]');
    await click(coreBtn);
    assert.equal(graph.facts.get('f_coin').isCore, true, 'clicking core button persists isCore=true');

    const coreFilterBtn = panel.querySelector('[data-action="setFilter"][data-filter="core"]');
    await click(coreFilterBtn);
    const visibleCards = panel.querySelectorAll('[data-wb="memoryList"] [data-fact-card]');
    assert.equal(visibleCards.length, 1);
    assert.equal(visibleCards[0].dataset.factCard, 'f_coin');

    // 打开编辑表单并保存修改后的 entities & keywords
    const editBtn = panel.querySelector('[data-action="editFact"][data-fact-id="f_coin"]');
    await click(editBtn);
    const entInput = panel.querySelector('[data-edit-field="entities"]');
    const kwInput = panel.querySelector('[data-edit-field="keywords"]');
    assert.ok(entInput && kwInput, 'entities & keywords inputs rendered in 2.0.1 inline editor');
    assert.match(entInput.value, /青铜信物/);
    assert.match(kwInput.value, /暗语信物/);
    entInput.value = '沈星，银色密匣';
    kwInput.value = '夜航暗号';
    await click(panel.querySelector('[data-action="saveEditFact"]'));
    assert.deepEqual(graph.facts.get('f_coin').entities, ['沈星', '银色密匣']);
    assert.deepEqual(graph.facts.get('f_coin').keywords, ['夜航暗号']);
});
