import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSummary, normalizeProviderConfig, testProviderApi } from '../provider_api.js';
import { analysisProvider, evaluateRecall } from '../judge_tasks.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { buildInlineConsolidationPrompt } from '../episode_consolidation.js';
import { buildLoreProfileMessages, buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { buildChapterConsolidationMessages } from '../chapter_consolidation.js';
import { rerankCandidatesWithLlm, createDeduplicatedLruCache } from '../recall_reranker.js';
import { PROMPT_DEFINITIONS, normalizeCustomPrompts, interpolatePromptTemplate } from '../prompt_registry.js';
import { bootHarness } from './host_fixture.mjs';

function sseResponse(chunks, { status = 200, contentType = 'text/event-stream; charset=utf-8' } = {}) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
        }
    });
    return new Response(stream, { status, headers: { 'Content-Type': contentType } });
}

test('OpenAI 兼容 SSE 流式传输：多块拼接、用量/诊断、JSON 降级、纯思考拦截与截断拦截', async t => {
    const calls = [];
    let mode = 'sse';
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const headers = new Headers(init.headers);
        const body = JSON.parse(init.body || '{}');
        calls.push({ url, accept: headers.get('Accept'), body });
        if (mode === 'sse') {
            return sseResponse([
                'data: {"choices":[{"delta":{"role":"assistant","content":"{\\"ok\\":"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"true}"}}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}\n\n',
                'data: [DONE]\n\n'
            ]);
        }
        if (mode === 'json-fallback') {
            return Response.json({ choices: [{ message: { content: '{"fallback":1}' }, finish_reason: 'stop' }] });
        }
        if (mode === 'reasoning-only') {
            return sseResponse([
                'data: {"choices":[{"delta":{"reasoning_content":"先分析一下"}}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
                'data: [DONE]\n\n'
            ]);
        }
        if (mode === 'truncated') {
            return sseResponse([
                'data: {"choices":[{"delta":{"content":"{\\"partial\\":1"}}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
                'data: [DONE]\n\n'
            ]);
        }
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
    });

    const cfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://stream.invalid/v1',
        apiFormat: 'openai',
        model: 'gpt-5-mini',
        stream: true,
        savedApiKey: 'test-key'
    };

    const diag = {};
    const out = await generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi', diagnostics: diag, requireComplete: true });
    assert.equal(out, '{"ok":true}');
    assert.equal(calls[0].body.stream, true);
    assert.match(calls[0].accept || '', /text\/event-stream/i);
    assert.equal(diag.stream, true);
    assert.equal(diag.output, 5);

    const probeMsg = await testProviderApi('summary', cfg);
    assert.equal(probeMsg, '连接成功 · 流式传输');

    mode = 'json-fallback';
    assert.equal(await generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi' }), '{"fallback":1}');

    mode = 'reasoning-only';
    await assert.rejects(
        () => generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_REASONING_ONLY'
    );

    mode = 'truncated';
    await assert.rejects(
        () => generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_OUTPUT_LIMIT'
    );
});

test('Google Gemini 原生 SSE 流式传输：端点切换、thought 过滤、数组回退与 MAX_TOKENS 拦截', async t => {
    const urls = [];
    let mode = 'sse';
    t.mock.method(globalThis, 'fetch', async (url) => {
        urls.push(String(url));
        if (mode === 'sse') {
            return sseResponse([
                'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"草稿思路"}]}}]}\n\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"{\\"sum\\":"}]}}]}\n\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"42}"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":4,"thoughtsTokenCount":3,"totalTokenCount":17}}\n\n'
            ]);
        }
        if (mode === 'json-array') {
            return Response.json([
                { candidates: [{ content: { parts: [{ text: 'hello ' }] } }] },
                { candidates: [{ content: { parts: [{ text: 'world' }] }, finishReason: 'STOP' }] }
            ]);
        }
        return sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"cut"}]},"finishReason":"MAX_TOKENS"}]}\n\n'
        ]);
    });

    const cfg = {
        mode: 'openai-compatible',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiFormat: 'google',
        model: 'gemini-2.5-flash',
        stream: true,
        savedApiKey: 'goog-key'
    };

    const diag = {};
    const out = await generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi', diagnostics: diag, requireComplete: true });
    assert.equal(out, '{"sum":42}');
    assert.ok(urls[0].endsWith('/models/gemini-2.5-flash:streamGenerateContent?alt=sse'));
    assert.equal(diag.stream, true);
    assert.equal(diag.reasoning, 3);

    mode = 'json-array';
    assert.equal(await generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi' }), 'hello world');

    mode = 'max-tokens';
    await assert.rejects(
        () => generateSummary(cfg, { systemPrompt: 'sys', prompt: 'hi', requireComplete: true }),
        err => err?.code === 'MODEL_OUTPUT_LIMIT'
    );
});

test('酒馆连接档 stream=true：兼容累计文本块与增量 delta 块，且 vector 与 analysis 继承保持隔离', async () => {
    const receivedOpts = [];
    const cumulativeCtx = {
        ConnectionManagerRequestService: {
            async sendRequest(_id, _msgs, _max, opts) {
                receivedOpts.push(opts);
                return async function* () {
                    yield { text: '第' };
                    yield { text: '第一段' };
                    yield { text: '第一段完成', finish_reason: 'stop' };
                };
            }
        }
    };
    const outCum = await generateSummary(
        { mode: 'profile', profileId: 'p1', stream: true },
        { systemPrompt: 's', prompt: 'u', requireComplete: true },
        cumulativeCtx
    );
    assert.equal(outCum, '第一段完成');
    assert.equal(receivedOpts[0].stream, true);

    const deltaCtx = {
        ConnectionManagerRequestService: {
            async sendRequest() {
                return (async function* () {
                    yield { delta: { content: '甲' } };
                    yield { delta: { content: '乙' }, finish_reason: 'stop' };
                })();
            }
        }
    };
    const outDelta = await generateSummary(
        { mode: 'profile', profileId: 'p1', stream: true },
        { systemPrompt: 's', prompt: 'u' },
        deltaCtx
    );
    assert.equal(outDelta, '甲乙');

    // Normalization & isolation invariants
    const vecCfg = normalizeProviderConfig('vector', {
        mode: 'openai-compatible',
        baseUrl: 'https://vec.invalid/v1',
        model: 'embed-1',
        stream: true
    });
    assert.equal(vecCfg.stream, undefined);
    const sumOff = normalizeProviderConfig('summary', {
        mode: 'openai-compatible',
        baseUrl: 'https://sum.invalid/v1',
        model: 'chat-1',
        stream: false
    });
    assert.equal(sumOff.stream, undefined);
    const resolvedInheritOff = analysisProvider({
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://sum.invalid/v1', model: 'chat-1', stream: true },
        analysisApi: { mode: 'inherit' }
    });
    assert.equal(resolvedInheritOff.config.stream, undefined);
    const resolvedInheritOn = analysisProvider({
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://sum.invalid/v1', model: 'chat-1' },
        analysisApi: { mode: 'inherit', stream: true }
    });
    assert.equal(resolvedInheritOn.config.stream, true);
});

test('全部 18 个提示词模板注册完整，自定义覆盖与变量插值正确生效且缓存自动隔离', async () => {
    const expectedKeys = [
        'inlineGraph', 'inlineGraphLight', 'silentExtract',
        'perspectiveGuard', 'recallSingleRules', 'recallSceneRules',
        'episodeConsolidate', 'llmRerank',
        'backfillExtract', 'grantReview', 'relationReview', 'profileReview',
        'loreProfileSync', 'chapterConsolidate', 'npcRepair', 'recallJudge',
        'floorChronicle', 'chronicleRerank'
    ];
    assert.deepEqual(PROMPT_DEFINITIONS.map(d => d.key), expectedKeys);
    assert.deepEqual(normalizeCustomPrompts({ inlineGraph: '  abc  ', unknownKey: 'x', recallJudge: '   ' }), { inlineGraph: 'abc' });
    assert.equal(interpolatePromptTemplate('{{a}}-$&-{{b}}', { a: '林$1舟', b: '沈星' }), '林$1舟-$&-沈星');

    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.npcs.get('沈星').abilities = ['识毒'];
    g.registerNpc('林舟');
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, location: '港口', participants: ['沈星', '林舟'], timestamp: '第1天·夜' },
        facts: [{ id: 'f1', content: '沈星与林舟在港口核对旧船票。', entities: ['沈星', '林舟', '船票'], keywords: ['船票'] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '林舟', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    const f = [...g.facts.values()][0];

    // perspectiveGuard
    const customPersp = g.perspectiveFor('沈星', { perspectiveGuard: '视角={{npcName}}|技能={{abilities}}' });
    assert.equal(customPersp, '视角=沈星|技能=识毒');

    // recallSingleRules
    const singlePrompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [{ factId: f.id, shortId: f.shortId, messageId: 1, learnedAtMsg: 1, sourceType: 'ACTOR', effectiveText: f.content, score: 1 }],
        customPrompts: { recallSingleRules: '自定义单人守则：{{npcName}} 仅知自身子图。' }
    });
    assert.match(singlePrompt, /自定义单人守则：沈星 仅知自身子图。/);

    // recallSceneRules
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '林舟'], 1, '船票', {
        customPrompts: { recallSceneRules: '自定义群像守则：严禁越界共享。' }
    });
    assert.match(scenePrompt, /自定义群像守则：严禁越界共享。/);

    // episodeConsolidate (with and without {{facts}})
    const epGroup = {
        knowers: ['沈星', '林舟'],
        timeRangeLabel: '第1天·夜',
        facts: [
            { id: 'f1', shortId: 'f1', messageId: 1, content: '事实甲' },
            { id: 'f2', shortId: 'f2', messageId: 2, content: '事实乙' }
        ]
    };
    const epWithVars = buildInlineConsolidationPrompt(epGroup, '整理({{knowers}}|{{timeRange}}):\n{{facts}}');
    assert.match(epWithVars, /整理\(沈星、林舟\|第1天·夜\):\n- id=f1/);
    const epAutoFacts = buildInlineConsolidationPrompt(epGroup, '仅自定义说明');
    assert.match(epAutoFacts, /仅自定义说明[\s\S]*- id=f1/);

    // loreProfileSync & silentExtract & chapterConsolidate
    assert.equal(buildLoreProfileMessages('沈星', [], '登场', '设定', '自定义世界书建档规则')[0].content, '自定义世界书建档规则');
    assert.equal(buildSilentTurnExtractionMessages({ personaName: '林舟', customSystemRules: '静默抽取({{personaName}})' })[0].content, '静默抽取(林舟)');
    assert.equal(buildChapterConsolidationMessages('沈星', { floorRange: [1, 20], items: [] }, '结晶:{{npcName}}#{{startFloor}}-{{endFloor}}')[0].content, '结晶:沈星#1-20');

    // llmRerank custom prompt & cache key differentiation
    const rerankSysSeen = [];
    const rerankCache = createDeduplicatedLruCache({ maxEntries: 16 });
    const rerankArgs = {
        chatId: 'c1',
        npcId: '沈星',
        queryText: '船票',
        candidates: [{ factId: 'f1', messageId: 1, effectiveText: '旧船票', score: 0.9 }],
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://r.invalid/v1', model: 'm1' },
        cache: rerankCache,
        generateSummaryFn: async (_api, req) => {
            rerankSysSeen.push(req.systemPrompt);
            return JSON.stringify({ scores: [{ id: 'c1', score: 3 }] });
        }
    };
    await rerankCandidatesWithLlm({ ...rerankArgs, customSystemRules: '精排规则A' });
    await rerankCandidatesWithLlm({ ...rerankArgs, customSystemRules: '精排规则B' });
    assert.deepEqual(rerankSysSeen, ['精排规则A', '精排规则B']);

    // recallJudge custom prompt & cache key differentiation
    const judgeSysSeen = [];
    const judgeCache = createDeduplicatedLruCache({ maxEntries: 16 });
    const judgeEntry = {
        id: 'log1', chatId: 'c1', floor: 2, speaker: '沈星', queryText: '船票',
        items: [{ factId: 'f1', shortId: 'f1', effectiveText: '旧船票', messageId: 1, learnedAtMsg: 1, emitted: true }],
        runnerUpCandidates: []
    };
    const sendJudge = async (_cfg, opts) => {
        judgeSysSeen.push(opts.systemPrompt);
        return JSON.stringify({
            overallScore: 5, verdict: 'good',
            dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
            diagnosis: '良好', suggestion: '无需调整', itemVerdicts: [], missedCandidates: []
        });
    };
    await evaluateRecall({
        entry: judgeEntry, replyText: '好的', config: { mode: 'openai-compatible', baseUrl: 'https://j.invalid/v1', model: 'm1' },
        kind: 'analysis', model: 'm1', cache: judgeCache, send: sendJudge, customSystemRules: '评分规则A'
    });
    await evaluateRecall({
        entry: judgeEntry, replyText: '好的', config: { mode: 'openai-compatible', baseUrl: 'https://j.invalid/v1', model: 'm1' },
        kind: 'analysis', model: 'm1', cache: judgeCache, send: sendJudge, customSystemRules: '评分规则B'
    });
    assert.equal(judgeSysSeen.length, 2);
    assert.ok(judgeSysSeen[0].includes('评分规则A'));
    assert.ok(judgeSysSeen[1].includes('评分规则B'));
});

test('面板集成：18 处提示词编辑器全量挂载且可编辑/保存/重置，API 流式传输勾选框可持久化', async () => {
    const h = await bootHarness({
        chat: [{ name: '林舟', is_user: true, mes: '你好' }, { name: '沈星', is_user: false, mes: '我在港口。' }]
    });
    let disk;
    h.idxSandbox.saveSettings = async () => { disk = structuredClone(h.idxSandbox.extension_settings); };
    h.idxSandbox.AbortSignal = AbortSignal;
    h.idxSandbox.fetch = async url => {
        if (url === '/api/settings/get') return Response.json({ settings: { extension_settings: disk } });
        throw Error('unexpected fetch ' + url);
    };
    const catalog = h.wandActions.getPromptCatalog();
    assert.equal(catalog.length, 18);
    assert.ok(catalog.every(item => item.key && item.label && typeof item.defaultText === 'string'));

    // Verify all 18 prompt editors and both API stream checkboxes exist in h.panel
    const panel = h.panel;
    assert.ok(panel, '应挂载记忆中心面板');

    for (const def of PROMPT_DEFINITIONS) {
        const editor = panel.querySelector(`[data-prompt-editor="${def.key}"]`);
        assert.ok(editor, `应在对应界面位置找到提示词编辑器：${def.key}`);
    }
    assert.ok(panel.querySelector('[data-api="summary"] [data-field="stream"]'), '建图接口应有流式传输勾选框');
    assert.ok(panel.querySelector('[data-api="analysis"] [data-field="stream"]'), '分析接口应有流式传输勾选框');
    assert.equal(panel.querySelector('[data-api="vector"] [data-field="stream"]'), null, '向量接口不应有流式传输勾选框');

    // Interactive DOM edit -> save -> reset cycle on recallJudge prompt
    const judgeEditor = panel.querySelector('[data-prompt-editor="recallJudge"]');
    judgeEditor.value = '自定义评分提示词（面板保存）';
    await panel.dispatch('input', judgeEditor);
    assert.equal(panel.querySelector('[data-prompt-status="recallJudge"]').textContent, '未保存');
    const saveBtn = panel.querySelector('[data-action="savePrompt"][data-prompt-key="recallJudge"]');
    await panel.dispatch('click', saveBtn);
    assert.equal(h.idxSandbox.getSettings().customPrompts.recallJudge, '自定义评分提示词（面板保存）');
    assert.equal(panel.querySelector('[data-prompt-status="recallJudge"]').textContent, '已自定义');
    const resetBtn = panel.querySelector('[data-action="resetPrompt"][data-prompt-key="recallJudge"]');
    await panel.dispatch('click', resetBtn);
    assert.equal(h.idxSandbox.getSettings().customPrompts.recallJudge, undefined);
    assert.equal(panel.querySelector('[data-prompt-status="recallJudge"]').textContent, '默认');

    // Save custom prompt via wandActions and verify buildGraphRulesText uses it immediately
    const savedRes = await h.wandActions.savePrompt('inlineGraph', '自定义伴随规则：主角={{protagonistName}}');
    assert.equal(savedRes.isCustom, true);
    const liveBuildRules = h.idxSandbox.buildGraphRulesText(h.idxSandbox.getSettings(), false, { protagonistName: '萧既白' });
    assert.ok(liveBuildRules.includes('自定义伴随规则：主角=萧既白'));

    // Reset restores default and cleans customPrompts
    const resetRes = await h.wandActions.resetPrompt('inlineGraph');
    assert.equal(resetRes.isCustom, false);
    assert.equal(h.idxSandbox.getSettings().customPrompts.inlineGraph, undefined);
    const defaultBuildRules = h.idxSandbox.buildGraphRulesText(h.idxSandbox.getSettings(), false, { protagonistName: '萧既白' });
    assert.ok(defaultBuildRules.includes('<ta_graph_delta>'));

    // Save streaming flag on summary & analysis APIs via saveApis
    await h.wandActions.saveApis({
        summary: { mode: 'openai-compatible', baseUrl: 'https://api.invalid/v1', model: 'm-sum', apiFormat: 'openai', stream: true },
        analysis: { mode: 'inherit', stream: true }
    });
    assert.equal(h.idxSandbox.getSettings().summaryApi.stream, true);
    assert.equal(h.idxSandbox.getSettings().analysisApi.stream, true);
    assert.match(h.idxSandbox.apiDiagnosticLines({ protocol: 'openai', stream: true, model: 'm-sum', elapsed: 42 }), /流式传输/);
});
