import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildRerankEndpointUrl,
    fetchProviderModels,
    generateSummary,
    rerankDocuments,
    testProviderApi,
    clearStructuredConstraintCache,
    STRUCTURED_EXTRACTION_OPTIONS
} from '../provider_api.js';
import { twinTailResult } from '../twintail_compat.js';
import { EmbeddingService } from '../embedding_service.js';
import { rerankCandidatesWithLlm } from '../recall_reranker.js';
import { mergeTurnResponses } from '../turn_chunks.js';
import { applyTurnPatch } from '../turn_patch.js';
import * as lore from '../lore_profile_sync.js';
const {
    matchLoreEntriesForNpc,
    parseLoreProfileResponse,
    buildSilentTurnExtractionMessages
} = lore;
import { validRelationRevision } from '../role_relations.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { GraphStorage } from '../db_store.js';
import { bootHarness } from './host_fixture.mjs';

function sseResponse(chunks, { status = 200 } = {}) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
        }
    });
    return new Response(stream, { status, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

test('Batch 1: isTimeoutError、createLinkedAbort、诊断归因、配置档切换清退避与向量超时分类', async t => {
    const h = await bootHarness({
        chat: [{ name: '萧既白', is_user: true, mes: '你好' }]
    });
    const env = h.idxSandbox;
    let disk;
    env.saveSettings = async () => {
        disk = structuredClone(env.extension_settings);
        h.handlers.get('settings_updated')?.();
    };
    env.AbortSignal = AbortSignal;
    env.fetch = async () => Response.json({ settings: { extension_settings: disk } });
    const { isTimeoutError, createLinkedAbort, silentFailureReason, apiDiagnosticLines } = env;

    assert.equal(isTimeoutError({ code: 'TIMEOUT' }), true);
    assert.equal(isTimeoutError({ code: 'TURN_TIMEOUT' }), true);
    assert.equal(isTimeoutError({ name: 'TimeoutError' }), true);
    assert.equal(isTimeoutError({ name: 'AbortError' }), false);

    // 子取消不污染父信号，父取消向下传播且 cleanup 释放监听
    const parent = new AbortController();
    const childA = createLinkedAbort(parent.signal);
    childA.abort();
    assert.equal(childA.signal.aborted, true);
    assert.equal(parent.signal.aborted, false);
    childA.cleanup();

    const childB = createLinkedAbort(parent.signal);
    const childC = createLinkedAbort(parent.signal);
    childC.cleanup();
    parent.abort();
    assert.equal(childB.signal.aborted, true);
    assert.equal(childC.signal.aborted, false);
    childB.cleanup();

    // 诊断理由区分 TIMEOUT / INVALID_JSON 与 twinTail bypass
    assert.match(silentFailureReason({ code: 'TIMEOUT' }, 'model'), /超时/);
    assert.match(silentFailureReason({ code: 'INVALID_JSON' }, 'model'), /无法解析|校验/);
    assert.match(apiDiagnosticLines({ twinTail: 'bypass' }), /绕过|直连|跳过|bypass/i);

    // 切换 summary 配置档应清除 connectionHold（即使无待补任务）
    await h.wandActions.saveApis({
        summary: { mode: 'openai-compatible', baseUrl: 'https://a.invalid/v1', model: 'm1', apiFormat: 'openai', apiKey: 'k1', rememberDirect: true },
        analysis: { mode: 'inherit' }
    });
    await h.wandActions.manageProviderProfile('summary', 'save', 'prof-a');
    env.recordSilentFailure(
        { chatId: h.ctx.chatId, floor: 0, stamp: 's0', swipe: 0 },
        '请求过于频繁',
        '',
        { http: 429 },
        { status: 429 }
    );
    assert.equal(env.inheritPaused(env.getSettings()), true, '429 后 summary 进入退避暂停');
    await h.wandActions.manageProviderProfile('summary', 'load', 'prof-a');
    assert.equal(env.inheritPaused(env.getSettings()), false, '切换 summary 配置档应立即清除 connectionHold');

    // 向量服务遇到超时归类为 deadline 而非 network
    const svc = new EmbeddingService({
        config: {
            mode: 'openai-compatible',
            baseUrl: 'https://vec.invalid/v1',
            model: 'text-embedding-3-small',
            savedApiKey: 'test-key'
        }
    });
    t.mock.method(globalThis, 'fetch', async () => {
        throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    });
    let caught = null;
    try {
        await svc.embedTexts(['测试向量'], { strict: true, timeoutMs: 20 });
    } catch (err) {
        caught = err;
    }
    assert.ok(caught);
    assert.equal(svc.lastFailure?.kind, 'deadline');
});

test('Batch 1: IndexedDB saveGraphWithUid 在校验失效主动 abort 时返回 false 而非抛错', async () => {
    const store = new GraphStorage();
    let txAborted = false;
    let validCalls = 0;
    store.db = {
        transaction() {
            const tx = {
                oncomplete: null,
                onabort: null,
                onerror: null,
                error: null,
                abort() {
                    txAborted = true;
                    queueMicrotask(() => tx.onabort?.());
                },
                objectStore() {
                    return {
                        get() {
                            const req = { result: null, onsuccess: null, onerror: null };
                            queueMicrotask(() => req.onsuccess?.());
                            return req;
                        },
                        put() {
                            const req = { onsuccess: null, onerror: null };
                            queueMicrotask(() => req.onsuccess?.());
                            return req;
                        }
                    };
                }
            };
            return tx;
        }
    };
    const res = await store.saveGraphWithUid('chat-1', 'uid-1', { version: 1 }, {
        valid: () => (++validCalls) === 1
    });
    assert.equal(txAborted, true);
    assert.equal(res, false);
});

test('Batch 1 & 2 (B4): 前台精排跳过双马尾插件注入、响应预算 >=1024，且 twinTailResult 正确解包', async t => {
    const hits = [];
    const directCalls = [];
    const baseFetch = async (url, init) => {
        const body = JSON.parse(init.body || '{}');
        directCalls.push({ url, body });
        return Response.json({
            choices: [{ message: { content: JSON.stringify({ scores: [{ id: 'c1', score: 3 }, { id: 'c2', score: 1 }] }) }, finish_reason: 'stop' }]
        });
    };
    const wrappedFetch = async (url, init) => {
        hits.push({ url, body: JSON.parse(init.body || '{}') });
        return baseFetch(url, init);
    };
    wrappedFetch.__twintailPlugin_fetch_v1__ = { original: baseFetch, instanceId: 'external', entry: { bypass: false } };

    const origFetch = globalThis.fetch;
    const origTt = globalThis.__twintailPlugin__;
    t.after(() => {
        globalThis.fetch = origFetch;
        if (origTt === undefined) delete globalThis.__twintailPlugin__;
        else globalThis.__twintailPlugin__ = origTt;
    });
    globalThis.fetch = wrappedFetch;
    globalThis.__twintailPlugin__ = {
        instanceId: 'external',
        version: '5.6.7',
        getStatus: () => ({ installed: true, settings: { pluginEnabled: true, externalPluginEnabled: true, externalPluginOnly: true } })
    };

    const apiCfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://rerank.invalid/v1',
        apiFormat: 'openai',
        model: 'gpt-4o-mini',
        savedApiKey: 'test-key'
    };

    // 1. allowTwinTail: false 跳过双马尾注入，并记录 diagnostics.twinTail = 'bypass'
    const diag = {};
    const out = await generateSummary(apiCfg, {
        ...STRUCTURED_EXTRACTION_OPTIONS,
        allowTwinTail: false,
        systemPrompt: 'sys',
        prompt: 'prompt',
        responseLength: 1024,
        diagnostics: diag
    });
    assert.match(out, /"scores"/);
    assert.equal(hits.length, 0, 'allowTwinTail: false 必须绕过双马尾 wrapper');
    assert.equal(directCalls.length, 1);
    assert.equal(diag.twinTail, 'bypass');

    // 2. rerankCandidatesWithLlm 动态计算 responseLength >= 1024 并透传超时 code
    const seenLimits = [];
    const reranked = await rerankCandidatesWithLlm({
        queryText: '钥匙在哪里',
        npcId: '沈星',
        summaryApi: apiCfg,
        candidates: [
            { factId: 'f1', messageId: 1, effectiveText: '沈星把铜钥匙藏在柜子里。', score: 0.7 },
            { factId: 'f2', messageId: 2, effectiveText: '码头昨晚下了小雨。', score: 0.65 }
        ],
        minScore: 1.5,
        timeoutMs: 2500,
        generateSummaryFn: async (_cfg, opts) => {
            seenLimits.push(opts.responseLength);
            return JSON.stringify({ scores: [{ id: 'c1', score: 3 }, { id: 'c2', score: 0 }] });
        }
    });
    assert.ok(seenLimits[0] >= 1024, `精排 responseLength 应 >= 1024，实际 ${seenLimits[0]}`);
    assert.equal(reranked.ok, true);
    assert.deepEqual(reranked.items.map(c => c.factId), ['f1']);

    const timedOut = await rerankCandidatesWithLlm({
        queryText: '钥匙',
        npcId: '沈星',
        summaryApi: apiCfg,
        candidates: [
            { factId: 'f1', messageId: 1, effectiveText: '测试', score: 0.7 },
            { factId: 'f2', messageId: 2, effectiveText: '测试2', score: 0.6 }
        ],
        generateSummaryFn: async () => { throw Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }); }
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, 'TIMEOUT');
    assert.equal(timedOut.reason, 'timeout');

    // 3. twinTailResult: 剥离代码围栏、不误拆精排单条评分对象
    assert.deepEqual(
        JSON.parse(twinTailResult('```json\n{"items":[{"role":"医生"}]}\n```')),
        { role: '医生' }
    );
    const rerankSingle = '{"items":[{"id":"f1","score":3}]}';
    assert.equal(twinTailResult(rerankSingle), rerankSingle);
});

test('Batch 2 (B1/B3/B5/B6): max_completion_tokens 400 回退、思考等级钳制、Google 预算/数组错误/截断与流式健壮性', async t => {
    clearStructuredConstraintCache();
    const calls = [];
    let mode = 'fallback-max-tokens';
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const body = JSON.parse(init.body || '{}');
        calls.push({ url: String(url), body });
        if (mode === 'fallback-max-tokens') {
            if (body.max_completion_tokens !== undefined) {
                return Response.json({
                    error: { param: 'max_completion_tokens', message: 'Unknown parameter: max_completion_tokens' }
                }, { status: 400 });
            }
            return Response.json({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }] });
        }
        if (mode === 'clamp-check') {
            return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
        }
        if (mode === 'google-headroom') {
            return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] });
        }
        if (mode === 'google-array-err') {
            return Response.json([{ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'secret-prompt-leak' } }], { status: 400 });
        }
        if (mode === 'google-partial-max') {
            return Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"cut":' }] } }] });
        }
        if (mode === 'google-thought-only') {
            return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: '仅思考内容' }] } }] });
        }
        if (mode === 'sse-empty-finish-then-length') {
            return sseResponse([
                'data: {"choices":[{"delta":{"content":"{\\"a\\":1"},"finish_reason":""}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
                'data: [DONE]\n\n'
            ]);
        }
        if (mode === 'sse-multi-tool') {
            return sseResponse([
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"submit_story_output","arguments":"{\\"response\\":\\"hi"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"other_tool","arguments":"{\\"ignored\\":1}"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
                'data: [DONE]\n\n'
            ]);
        }
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    });

    // B1: o3-mini 首次发 max_completion_tokens，遇代理 400 自动回退 max_tokens 并缓存
    const o3Cfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://legacy-proxy.invalid/v1',
        apiFormat: 'openai',
        model: 'o3-mini',
        savedApiKey: 'key'
    };
    const r1 = await generateSummary(o3Cfg, { prompt: 'hi', responseLength: 1024 });
    assert.equal(r1, '{"ok":1}');
    assert.equal(calls[0].body.max_completion_tokens, 1024);
    assert.equal(calls[1].body.max_tokens, 1024);
    // 命中缓存后第三次直接发 max_tokens（不再触发 400）
    await generateSummary(o3Cfg, { prompt: 'hi2', responseLength: 1024 });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.max_tokens, 1024);

    // B1: reasoning_effort 钳制：o3/gemini-2.5-pro -> low，旧 gpt-5 -> minimal，gpt-5.1 -> none
    mode = 'clamp-check';
    for (const [model, expectedEffort] of [
        ['o3', 'low'],
        ['gemini-2.5-pro', 'low'],
        ['gpt-5', 'minimal'],
        ['gpt-5.1', 'none']
    ]) {
        await generateSummary({
            mode: 'openai-compatible',
            baseUrl: 'https://clamp.invalid/v1',
            apiFormat: 'openai',
            model,
            disableThinking: true,
            savedApiKey: 'key'
        }, { graphBuild: true, prompt: 'hi' });
        assert.equal(calls.at(-1).body.reasoning_effort, expectedEffort, model);
    }

    // B1: Google 原生 thinkingBudget >= responseLength（如 flash-lite 最小 512 对 512）且未手动钉死上限时，自动补足 maxOutputTokens 余量
    mode = 'google-headroom';
    const gCfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiFormat: 'google',
        model: 'gemini-2.5-flash-lite',
        thinkingLevel: 'high',
        savedApiKey: 'gkey'
    };
    await generateSummary(gCfg, { kind: 'analysis', prompt: 'hi', responseLength: 512 });
    const gGen = calls.at(-1).body.generationConfig;
    assert.equal(gGen.thinkingConfig.thinkingBudget, 512);
    assert.ok(gGen.maxOutputTokens > gGen.thinkingConfig.thinkingBudget, '应为输出预留余量');

    // 用户显式指定 maxOutputTokens 时严格遵守用户值
    await generateSummary({ ...gCfg, maxOutputTokens: 512 }, { kind: 'analysis', prompt: 'hi', responseLength: 512 });
    assert.equal(calls.at(-1).body.generationConfig.maxOutputTokens, 512);

    // B3: Google JSON 数组错误体安全解包（不泄漏正文）
    mode = 'google-array-err';
    const errDiag = {};
    await assert.rejects(
        () => generateSummary(gCfg, { prompt: 'hi', diagnostics: errDiag }),
        err => err?.status === 400
    );
    assert.equal(errDiag.providerCode, 'INVALID_ARGUMENT');
    assert.doesNotMatch(JSON.stringify(errDiag), /secret-prompt-leak/);

    // B3: Google MAX_TOKENS 截断在 requireComplete=true 下必须报 MODEL_OUTPUT_LIMIT
    mode = 'google-partial-max';
    await assert.rejects(
        () => generateSummary(gCfg, { prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_OUTPUT_LIMIT'
    );

    // B3: Google 仅含 thought 块必须报 MODEL_REASONING_ONLY
    mode = 'google-thought-only';
    await assert.rejects(
        () => generateSummary(gCfg, { prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_REASONING_ONLY'
    );

    // B5: OpenAI SSE 空 finish_reason:"" 之后出现 "length" 仍能触发 MODEL_OUTPUT_LIMIT
    mode = 'sse-empty-finish-then-length';
    const sseCfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://sse.invalid/v1',
        apiFormat: 'openai',
        model: 'gpt-4o-mini',
        stream: true,
        savedApiKey: 'key'
    };
    await assert.rejects(
        () => generateSummary(sseCfg, { prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_OUTPUT_LIMIT'
    );

    // B5: 多 index tool_calls 按 index 独立拼接不串扰
    mode = 'sse-multi-tool';
    const toolOut = await generateSummary(sseCfg, { prompt: 'hi', requireComplete: true });
    assert.equal(toolOut, 'hi');

    // B6: profile 流式兼容相同 token 重复 delta、reasoning_content 拦截与 error 字段检测
    const repeatDeltaCtx = {
        ConnectionManagerRequestService: {
            async sendRequest() {
                return (async function* () {
                    yield { delta: { content: 'aa' } };
                    yield { delta: { content: 'aa' }, finish_reason: 'stop' };
                })();
            }
        }
    };
    assert.equal(
        await generateSummary({ mode: 'profile', profileId: 'p', stream: true }, { prompt: 'u' }, repeatDeltaCtx),
        'aaaa'
    );
    const reasoningProfileCtx = {
        ConnectionManagerRequestService: {
            async sendRequest() {
                return { reasoning_content: '只思考不输出', finish_reason: 'stop' };
            }
        }
    };
    await assert.rejects(
        () => generateSummary({ mode: 'profile', profileId: 'p' }, { prompt: 'u', requireComplete: true }, reasoningProfileCtx),
        err => err?.code === 'MODEL_REASONING_ONLY'
    );
    const errorProfileCtx = {
        ConnectionManagerRequestService: {
            async sendRequest() {
                return { error: { message: 'upstream failed' } };
            }
        }
    };
    await assert.rejects(
        () => generateSummary({ mode: 'profile', profileId: 'p' }, { prompt: 'u' }, errorProfileCtx),
        err => err?.code === 'PROVIDER_ERROR'
    );
});

test('Batch 3 (C2/C3/C5/C6): 秒级 3 位小数精度、配置归一化边界与模板占位符保真', async () => {
    const h = await bootHarness({
        chat: [{ name: '萧既白', is_user: true, mes: '你好' }]
    });
    const {
        formatSeconds,
        normalizeRerankMinScore,
        normalizeRecentWindowSize,
        normalizeMaxPromptChars,
        normalizeCommitmentCooldown
    } = h.idxSandbox;

    // C5: 小于 10ms 正耗时保留 3 位小数，0 保持 0 秒
    assert.equal(formatSeconds(0), '0 秒');
    assert.equal(formatSeconds(4), '0.004 秒');
    assert.equal(formatSeconds(0.2), '0.001 秒');
    assert.equal(formatSeconds(50), '0.05 秒');
    assert.equal(formatSeconds(1500), '1.5 秒');

    // C6: 归一化函数与上限统一（精排阈值 0.1~3，空值/<=0 回退 1.5）
    assert.equal(normalizeRerankMinScore(''), 1.5);
    assert.equal(normalizeRerankMinScore(0), 1.5);
    assert.equal(normalizeRerankMinScore(0.5), 0.5);
    assert.equal(normalizeRerankMinScore(9), 3);
    assert.equal(normalizeRecentWindowSize(64), 64);
    assert.equal(normalizeMaxPromptChars(32000), 32000);
    assert.equal(normalizeCommitmentCooldown(12), 12);

    // C3: 空白主角名不残留空书名号「」
    const silentMsgs = buildSilentTurnExtractionMessages({ assistantText: '林晚关上了门。', protagonistName: '' });
    assert.doesNotMatch(silentMsgs[0].content, /「」/);

    // C3: 宿主提示词目录保持占位符原样（不固化当前存档主角名）
    const catalog = h.wandActions.getPromptCatalog();
    const inlineDef = catalog.find(item => item.key === 'inlineGraph');
    assert.ok(inlineDef?.defaultText.includes('{{protagonistName}}'), '默认提示词目录不应固化当前存档主角名');
    assert.doesNotMatch(inlineDef?.defaultText || '', /萧既白/);
});

test('Batch 4 (D1/D2/D3/D5): 关系延时回绑、分片切场与远程 ACTOR、世界书占位符与删楼/截断完整性', async () => {
    const h = await bootHarness({ chat: [{ name: '萧既白', is_user: true, mes: '开始' }] });
    const { retroBindRelationKeyFacts } = h.idxSandbox;

    // D1: 延时听闻关系（楼 2 事实 -> 楼 4 听闻 -> 楼 5 关系）合法且可被 retroBindRelationKeyFacts 绑定
    const gRel = new LongTermEpistemicGraph();
    await gRel.ingestEvent({
        event: { id: 'ev2', messageId: 2, participants: ['林晚'] },
        facts: [{ id: 'f2', content: '林晚偷偷把账本烧掉了。', isSecret: true, entities: ['林晚', '账本'] }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f2', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await gRel.ingestEvent({
        event: { id: 'ev4', messageId: 4, participants: ['林晚', '沈星'] },
        facts: [{ id: 'f4', content: '林晚向沈星坦白自己烧掉了账本。', entities: ['林晚', '沈星'] }],
        epistemicGrants: [
            { npcId: '林晚', factId: 'f4', sourceType: 'ACTOR' },
            { npcId: '沈星', factId: 'f4', sourceType: 'WITNESS' },
            { npcId: '沈星', factId: 'f2', sourceType: 'HEARSAY', sourceNpc: '林晚', distortedContent: '林晚烧掉了账本' }
        ]
    }, { skipEmbedding: true });
    gRel._writeRelation('沈星', '林晚', { kind: '搭档', stance: '失望', keyFactIds: ['f2'] }, { floor: 5, source: 'story' });
    const relRec = gRel.npcs.get('沈星').relations['林晚'];
    assert.equal(validRelationRevision(gRel, '沈星', relRec.revisions.at(-1), 5), true);

    gRel._writeRelation('沈星', '林晚', { kind: '搭档', stance: '怀疑', note: '林晚烧掉了账本' }, { floor: 5, source: 'story' });
    const bound = retroBindRelationKeyFacts(gRel);
    assert.ok(bound >= 0);

    // D5: removeFact 同步清理关系中的 keyFactIds 与 evidenceFactId
    gRel._writeRelation('沈星', '林晚', { kind: '搭档', stance: '戒备', keyFactIds: ['f2'], evidenceFactId: 'f2' }, { floor: 6, source: 'story' });
    gRel.removeFact('f2');
    const afterRemoveRel = gRel.npcs.get('沈星').relations['林晚'];
    for (const rev of afterRemoveRel?.revisions || []) {
        assert.ok(!(rev.next?.keyFactIds || []).includes('f2'));
        assert.notEqual(rev.next?.evidenceFactId, 'f2');
    }

    // D2: turn_chunks 多分片切场分离 present vs earlierPresent，且放行 remote:true 的 ACTOR
    const p0Text = '林晚把密信交给了沈星，随后起身离开了书房。';
    const p1Text = '陆离在电话那头告知沈星码头戒严了。';
    const merged = mergeTurnResponses([
        {
            partIndex: 0,
            partCount: 2,
            assistantStart: 0,
            assistantText: p0Text,
            payload: {
                present: ['林晚', '沈星'],
                userPresent: ['林晚', '沈星'],
                facts: [{ id: 'f1', content: '林晚把密信交给了沈星。', quote: '林晚把密信交给了沈星' }],
                grants: [
                    { npcId: '林晚', factId: 'f1', sourceType: 'ACTOR', quote: '林晚把密信交给了沈星' },
                    { npcId: '沈星', factId: 'f1', sourceType: 'WITNESS', quote: '林晚把密信交给了沈星' }
                ]
            }
        },
        {
            partIndex: 1,
            partCount: 2,
            assistantStart: p0Text.length,
            assistantText: p1Text,
            payload: {
                present: ['沈星'],
                facts: [{ id: 'f1', content: '陆离在电话那头告知沈星码头戒严了。', quote: p1Text }],
                grants: [
                    { npcId: '陆离', factId: 'f1', sourceType: 'ACTOR', remote: true, quote: p1Text },
                    { npcId: '沈星', factId: 'f1', sourceType: 'WITNESS', quote: p1Text }
                ]
            }
        }
    ]);
    assert.ok(!merged.incompleteExtraction, '切场分片与远程 ACTOR 应合并完整');
    assert.deepEqual(merged.present, ['沈星']);
    assert.deepEqual(merged.earlierPresent, ['林晚']);
    assert.ok(merged.grants.some(g => g.npcId === '陆离' && g.remote === true));
    assert.ok(merged.grants.some(g => g.npcId === '林晚'));

    // D2: applyTurnPatch 接受 earlierParticipants 的补授而不污染 scene.participants 或 messagePresence
    const gPatch = new LongTermEpistemicGraph();
    await gPatch.ingestEvent({
        event: { id: 'ev10', messageId: 10, participants: ['沈星'], earlierParticipants: ['林晚'], floorStamp: 'st10', swipe: 0 },
        facts: [{ id: 'f10', content: '林晚把密信塞进抽屉。', anchor: '林晚把密信塞进抽屉。' }],
        epistemicGrants: []
    }, { skipEmbedding: true });
    const patchRes = await applyTurnPatch(gPatch, {
        event: gPatch.events.get('ev10'),
        floor: 10,
        prose: '林晚把密信塞进抽屉，随后离开。',
        gaps: [{ kind: 'grant', factId: 'f10', npcId: '林晚', sourceType: 'ACTOR', text: '林晚把密信塞进抽屉' }],
        payload: {
            present: ['沈星'],
            earlierPresent: ['林晚'],
            grants: [{ npcId: '林晚', factId: 'f10', sourceType: 'ACTOR', quote: '林晚把密信塞进抽屉' }]
        },
        grantsOnly: true
    });
    assert.equal(patchRes.addedGrants, 1);
    assert.deepEqual(gPatch.events.get('ev10').participants, ['沈星'], '不得把 earlierParticipants 污染进结尾 participants');
    assert.ok(!gPatch.messagePresence.get(10)?.has('林晚'));

    // D3: 世界书大小写不敏感匹配、预算含头不溢出、{{user}} 关系目标先插值后校验
    const loreMatch = matchLoreEntriesForNpc(
        [{ uid: 1, comment: 'alice', key: ['alice'], content: 'Alice is a navigator.\n' + 'x'.repeat(200) }],
        'Alice',
        [],
        { maxChars: 120 }
    );
    assert.equal(loreMatch.matched.length, 1);
    assert.equal(loreMatch.matched[0].own, true);
    assert.ok(loreMatch.combinedText.length <= 120, `combinedText 含标题不应超预算，实际 ${loreMatch.combinedText.length}`);

    const parsedLore = parseLoreProfileResponse(
        JSON.stringify({
            role: '{{char}}的护卫',
            relations: [{ target: '{{user}}', kind: '师兄', stance: '护短', note: '照料{{user}}' }]
        }),
        '洛玉衡',
        { userName: '萧既白', charName: '昆仑剑门' }
    );
    assert.equal(parsedLore.role, '昆仑剑门的护卫');
    assert.equal(parsedLore.relations.length, 1);
    assert.equal(parsedLore.relations[0].target, '萧既白');
    assert.equal(parsedLore.relations[0].note, '照料萧既白');

    // D5: truncateFromFloor 释放被删多楼回填事件覆盖的前序楼层、撤回对应档案修订并清理 swipeBranches 残留
    const gTrunc = new LongTermEpistemicGraph();
    await gTrunc.ingestEvent({
        event: { id: 'ev_bf', messageId: 5, participants: ['林晚'], backfill: { refs: [[2, 's2'], [5, 's5']] } },
        facts: [{ id: 'f_bf', content: '林晚在渡口换了船。' }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_bf', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    gTrunc.coveredFloors.set(2, 's2');
    gTrunc.coveredFloors.set(5, 's5');
    gTrunc.updateNpcProfile('林晚', { status: '在船上' }, { floor: 2, source: 'story', originEvent: 'ev_bf' });
    await gTrunc.ingestEvent({
        event: { id: 'ev3', messageId: 3, participants: ['林晚', '沈星'] },
        facts: [{ id: 'f3', content: '沈星收到密信。' }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f3', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    gTrunc.switchSwipeBranch(3, 0, 1);
    const snap3 = gTrunc.swipeBranches.get(3).get('0');
    snap3.edges.push(['林晚', 'f_bf', { factId: 'f_bf', learnedAtMsg: 2, sourceType: 'ACTOR' }]);
    snap3.beliefObservations = [{ npcId: '沈星', factId: 'f_bf', targetNpcId: '林晚', stance: 'thinks_knows', observedAtMsg: 2, viewStamp: 'x' }];

    gTrunc.truncateFromFloor(4);
    assert.equal(gTrunc.coveredFloors.has(2), false, '跨楼回填事件被截断删除后，前序楼层覆盖标记应释放');
    assert.equal(gTrunc.getNpcProfile('林晚').status, '', '被删回填事件写入的档案修订应撤回');
    assert.equal(snap3.edges.some(([, id]) => id === 'f_bf'), false, 'swipeBranches 不应残留被截断删除的事实边');
    assert.equal(snap3.beliefObservations.some(r => r.factId === 'f_bf'), false, 'swipeBranches 不应残留被截断删除的 belief');
});

test('Batch 4 (D3): 本地世界书建档在启用外部副 API 后自动升级，而空回包不重复请求', async () => {
    const h = await bootHarness({
        chat: [
            { name: '萧既白', is_user: true, mes: '进门吧。' }
        ]
    });
    Object.assign(h.idxSandbox, lore);
    const npc = '洛玉衡';
    const ctx = h.ctx;
    ctx.characterId = 0;
    ctx.characters[0].data = {
        character_book: {
            entries: [{ uid: 1, key: [npc], comment: npc, content: `${npc}\n身份：昆仑掌门\n外貌：素白长裙` }]
        }
    };
    h.graph.registerNpc(npc);

    // 1. 先在 tavern 模式下做本地建档 -> loreStatus='local'，未记录 loreLlmTriedHash
    h.idxSandbox.getSettings().analysisApi = { mode: 'tavern' };
    h.idxSandbox.getSettings().summaryApi = { mode: 'tavern' };
    const rLocal = await h.wandActions.seedNpcProfileFromLore(npc);
    assert.equal(rLocal.ok, true);
    assert.equal(h.graph.getNpcProfile(npc).loreStatus, 'local');
    assert.equal(h.graph.getNpcProfile(npc).loreLlmTriedHash, undefined);

    // 2. 切换到外部副 API 后再次自动对齐（force=false）-> 应触发 LLM 升级并变为 ready
    let llmCalls = 0;
    ctx.ConnectionManagerRequestService = {
        async sendRequest() {
            llmCalls++;
            return { content: JSON.stringify({ role: '昆仑剑门掌门', appearance: '素白长裙、清冷如霜' }) };
        }
    };
    h.idxSandbox.getSettings().analysisApi = { mode: 'profile', profileId: 'analysis-p1' };
    const rUpgrade = await h.idxSandbox.syncNpcProfileFromLore(ctx.chatId, npc, { floorIndex: 0, force: false });
    assert.equal(rUpgrade.ok, true);
    assert.equal(llmCalls, 1, '从本地核对切到副 API 后应自动升级一次');
    assert.equal(h.graph.getNpcProfile(npc).loreStatus, 'ready');
    assert.equal(h.graph.getNpcProfile(npc).role, '昆仑剑门掌门');

    // 3. 相同 hash 再次自动对齐（force=false）-> 不重复请求
    const rSkip = await h.idxSandbox.syncNpcProfileFromLore(ctx.chatId, npc, { floorIndex: 0, force: false });
    assert.equal(rSkip.skipped, true);
    assert.equal(llmCalls, 1);
});

test('rerank-api 协议：端点拼接、标准分数与原始 logit sigmoid 归一化、模型拉取与连接测试', async t => {
    assert.equal(buildRerankEndpointUrl('https://api.siliconflow.cn/v1'), 'https://api.siliconflow.cn/v1/rerank');
    assert.equal(buildRerankEndpointUrl('https://api.siliconflow.cn/v1/rerank'), 'https://api.siliconflow.cn/v1/rerank');
    assert.equal(buildRerankEndpointUrl('https://api.siliconflow.cn'), 'https://api.siliconflow.cn/v1/rerank');
    assert.equal(buildRerankEndpointUrl('https://dashscope.aliyuncs.com/compatible-api/v1/reranks'), 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks');

    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    const seen = [];
    globalThis.fetch = async (url, init) => {
        seen.push({ url, method: init.method, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
        if (url === 'https://rerank.invalid/v1/models') {
            return Response.json({ data: [{ id: 'BAAI/bge-reranker-v2-m3' }, { id: 'Qwen/Qwen3-Reranker-8B' }] });
        }
        if (url === 'https://rerank.invalid/v1/rerank') {
            return Response.json({
                results: [
                    { index: 1, relevance_score: 0.14 },
                    { index: 0, relevance_score: 0.91 }
                ],
                usage: { prompt_tokens: 42, total_tokens: 42 }
            });
        }
        if (url === 'https://logits.invalid/v1/rerank') {
            return Response.json({
                output: {
                    results: [
                        { index: 0, score: 3.5 },
                        { index: 1, score: -2.0 }
                    ]
                }
            });
        }
        throw new Error('unexpected url: ' + url);
    };

    const cfg = {
        mode: 'rerank-api',
        baseUrl: 'https://rerank.invalid/v1/rerank',
        model: 'BAAI/bge-reranker-v2-m3',
        savedApiKey: 'rk-secret'
    };

    // 1. 拉取模型自动剥离 /rerank 后缀
    const modelsRes = await fetchProviderModels('rerank', cfg);
    assert.equal(modelsRes.format, 'openai');
    assert.deepEqual(modelsRes.ids, ['BAAI/bge-reranker-v2-m3', 'Qwen/Qwen3-Reranker-8B']);

    // 2. 标准 [0, 1] 精排响应与诊断字段
    const diag = {};
    const rows = await rerankDocuments(cfg, {
        query: '港口渡船钥匙',
        documents: ['沈星藏起了渡船铜钥匙。', '今天晴朗。'],
        diagnostics: diag
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].index, 0);
    assert.equal(rows[0].score, 0.91);
    assert.equal(diag.protocol, 'rerank-api');
    assert.equal(diag.rerankDocs, 2);
    assert.equal(diag.http, 200);
    assert.equal(diag.input, 42);

    // 3. 原始无界 logit 分数自动 sigmoid 归一化到 [0, 1]
    const logitRows = await rerankDocuments({
        mode: 'rerank-api',
        baseUrl: 'https://logits.invalid/v1',
        model: 'local-bge'
    }, {
        query: '测试',
        documents: ['高相关文档', '低相关文档']
    });
    assert.equal(logitRows[0].index, 0);
    assert.ok(logitRows[0].score > 0.95 && logitRows[0].score < 1);
    assert.ok(logitRows[1].score > 0 && logitRows[1].score < 0.2);

    // 4. testProviderApi('rerank') 走真实 /v1/rerank 探针
    const testMsg = await testProviderApi('rerank', cfg, {}, undefined, {});
    assert.match(testMsg, /连接成功（专业精排 · 返回 2 条）/);
});

test('SSE 流式超时保留已收帧数/思考字数诊断，且缺少 [DONE] 但已 finish_reason 时优雅完成', async t => {
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    const encoder = new TextEncoder();
    const apiCfg = {
        mode: 'openai-compatible',
        apiFormat: 'openai',
        baseUrl: 'https://sse-diag.invalid/v1',
        model: 'thinking-model',
        stream: true,
        savedApiKey: 'sk-sse'
    };

    // 1. 流式仅输出思考链后挂起直到超时：diagnostics 必须记录 streamEvents / streamReasoningChars / streamContentChars
    globalThis.fetch = async (_url, init) => {
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"思考片段一"}}]}\n\n'));
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"思考片段二"}}]}\n\n'));
                init.signal?.addEventListener('abort', () => {
                    try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* ignore */ }
                }, { once: true });
            }
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    };
    const timeoutDiag = {};
    await assert.rejects(
        generateSummary(apiCfg, { systemPrompt: 's', prompt: 'p', timeoutMs: 180, diagnostics: timeoutDiag }),
        err => err?.code === 'TIMEOUT'
    );
    assert.equal(timeoutDiag.http, 200);
    assert.equal(timeoutDiag.stream, true);
    assert.equal(timeoutDiag.streamEvents, 2);
    assert.equal(timeoutDiag.streamReasoningChars, '思考片段一思考片段二'.length);
    assert.equal(timeoutDiag.streamContentChars, 0);
    assert.equal(timeoutDiag.responseChars, undefined);

    // 2. 反代发送完正文与 finish_reason:"stop" 后遗漏 data:[DONE] 且不断开连接：1.5s 空闲后优雅收尾而非卡死超时
    globalThis.fetch = async () => {
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"{\\"scores\\":[{\\"id\\":\\"c1\\",\\"score\\":3}]}"}}]}\n\n'));
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
                // 故意不 close 也不发 [DONE]
            }
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    };
    const idleDiag = {};
    const out = await generateSummary(apiCfg, { systemPrompt: 's', prompt: 'p', timeoutMs: 8000, diagnostics: idleDiag });
    assert.deepEqual(JSON.parse(out), { scores: [{ id: 'c1', score: 3 }] });
    assert.equal(idleDiag.finish, 'stop');
});

