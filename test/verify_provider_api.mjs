import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';

const {
    embedText, generateSummary, setSessionApiKey, testProviderApi,
    detectTransAmKernel, buildBackfillSystemPrompt, normalizeProviderConfig
} = providerApi;

const requests = [];
const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
    res.setHeader('Content-Type', 'application/json');
    if (!req.headers.authorization) { res.statusCode = 401; res.end('{}'); return; }
    if (req.url.endsWith('/fail/chat/completions')) {
        res.statusCode = 500; res.end('private-upstream-response');
    } else if (['/v1/embeddings', '/openai/embeddings'].includes(req.url)) {
        const dimension = requests.at(-1).body.model === 'model-a' ? [1, 0] : [0, 1];
        res.end(JSON.stringify({ data: [{ embedding: dimension }] }));
    } else if (req.url === '/reasoning-only/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: '', reasoning_content: 'thinking only' } }] }));
    } else if (req.url === '/slow/chat/completions') {
        setTimeout(() => {
            if (!res.writableEnded) res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }));
        }, 250);
    } else if (req.url === '/v1/chat/completions') {
        res.end(JSON.stringify({ choices: [{ message: { content: 'SYNTHETIC_LOCAL_TEST' } }] }));
    } else { res.statusCode = 404; res.end('{}'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const configA = { mode: 'openai-compatible', baseUrl, model: 'model-a' };
    const configB = { ...configA, model: 'model-b' };
    setSessionApiKey('vector', configA, 'synthetic-secret');
    const service = new EmbeddingService({ getConfig: () => configA });
    assert.equal(service.spaceId.includes('synthetic-secret'), false);
    const graph = new LongTermEpistemicGraph(service);
    await graph.ingestEvent({
        event: { id: 'event', messageId: 1, participants: ['NPC'] },
        facts: [{ id: 'fact', content: '小王在仓库藏了钥匙', keywords: ['仓库', '钥匙'] }],
        epistemicGrants: [{ npcId: 'NPC', factId: 'fact', sourceType: 'ACTOR' }]
    });
    const oldSpace = graph.facts.get('fact').embeddingSpace;
    assert.equal(oldSpace, service.spaceId);
    service.getConfig = () => configB;
    assert.notEqual(service.spaceId, oldSpace);
    const result = await graph.retrieveContextForNpc({ npcId: 'NPC', queryText: '仓库 钥匙', currentMsgId: 2 });
    assert(result.activeFacts.some(x => x.factId === 'fact'), 'sparse search still recalls facts from a different embedding space');
    assert.equal(requests.length, 1, 'do not request query vectors when the visible facts use a different model');
    assert.equal((await testProviderApi('vector', configB)).startsWith('连接成功'), true);
    assert(requests.some(x => x.auth === 'Bearer synthetic-secret'));
    assert.equal(requests.some(x => JSON.stringify(x.body).includes('synthetic-secret')), false);
    await assert.rejects(() => embedText(configB, 'anonymous override', null), /401/);
    const summaryConfig = { mode: 'openai-compatible', baseUrl, model: 'summary-model' };
    assert.equal(await testProviderApi('summary', summaryConfig, {}, 'synthetic-summary-key'), '连接成功');
    const prefixed = { ...configA, baseUrl: baseUrl + '/openai' };
    setSessionApiKey('vector', prefixed, 'synthetic-prefix-key');
    await embedText(prefixed, 'prefix-path');
    assert(requests.some(x => x.url === '/openai/embeddings'));
    const failing = { mode: 'openai-compatible', baseUrl: baseUrl + '/fail', model: 'summary-model' };
    await assert.rejects(() => testProviderApi('summary', failing, {}, 'synthetic-key'), error => !error.message.includes('private-upstream-response'));
    setSessionApiKey('vector', configA, null);
    assert.equal(await embedText({ mode: 'disabled' }, 'synthetic'), null);
    await assert.rejects(() => service.embedText('synthetic', { strict: true }), /向量请求失败/);

    // 1. tavern mode: omits responseLength by default, rejects empty return, timeout, and abort
    let capturedRawOpts = null;
    const rawOut = await generateSummary({ mode: 'tavern' }, { systemPrompt: 'sys', prompt: 'usr' }, {
        async generateRaw(opts) { capturedRawOpts = opts; return 'ok-json'; }
    });
    assert.equal(rawOut, 'ok-json');
    assert.equal('responseLength' in capturedRawOpts, false, 'tavern mode omits responseLength to inherit preset max_tokens');
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr' }, { async generateRaw() { return '   '; } }), /返回为空/);
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr', timeoutMs: 30 }, {
        generateRaw: () => new Promise(() => {})
    }), /超时/);
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 15);
    await assert.rejects(() => generateSummary({ mode: 'tavern' }, { prompt: 'usr', signal: abortCtrl.signal, timeoutMs: 5000 }, {
        generateRaw: () => new Promise(() => {})
    }), err => err.name === 'AbortError');

    // 2. profile mode: passes undefined maxTokens by default and forwards AbortSignal
    let profileCall = null;
    const profileOut = await generateSummary({ mode: 'profile', profileId: 'prof-1' }, { systemPrompt: 'sys', prompt: 'usr' }, {
        ConnectionManagerRequestService: {
            async sendRequest(id, messages, maxTokens, custom, signal) {
                profileCall = { id, messages, maxTokens, custom, signal };
                return { content: 'profile-ok' };
            }
        }
    });
    assert.equal(profileOut, 'profile-ok');
    assert.equal(profileCall.maxTokens, undefined, 'profile mode passes undefined so createRequestData deletes max_tokens');
    assert.ok(profileCall.signal instanceof AbortSignal, 'profile mode forwards AbortSignal');

    // 3. openai-compatible mode: omits max_tokens by default, diagnoses reasoning-only output, enforces timeout
    const beforeCount = requests.length;
    const compatOut = await generateSummary(summaryConfig, { systemPrompt: 'sys', prompt: 'usr' }, {}, 'synthetic-summary-key');
    assert.equal(compatOut, 'SYNTHETIC_LOCAL_TEST');
    assert.equal('max_tokens' in requests[beforeCount].body, false, 'openai-compatible omits max_tokens when responseLength is unset');
    const reasoningOnlyCfg = { mode: 'openai-compatible', baseUrl: baseUrl + '/reasoning-only', model: 'summary-model' };
    await assert.rejects(() => generateSummary(reasoningOnlyCfg, { prompt: 'usr' }, {}, 'synthetic-summary-key'), /仅返回思考过程/);
    const slowCfg = { mode: 'openai-compatible', baseUrl: baseUrl + '/slow', model: 'summary-model' };
    await assert.rejects(() => generateSummary(slowCfg, { prompt: 'usr', timeoutMs: 30 }, {}, 'synthetic-summary-key'), /超时/);
} finally {
    server.close();
}

// 4. detectTransAmKernel, normalizeProviderConfig(customSystemPrefix), and buildBackfillSystemPrompt
{
    assert.equal(detectTransAmKernel({ __taCoreKernel__: { installed: true } }), true);
    assert.equal(detectTransAmKernel({ window: { __taCoreKernel__: {} } }), true);
    assert.equal(detectTransAmKernel({ window: { get top() { throw new Error('cross-origin'); } } }), false);

    const cfg = normalizeProviderConfig('summary', { mode: 'tavern', customSystemPrefix: '  自定义前缀  ' });
    assert.equal(cfg.customSystemPrefix, '自定义前缀');

    const withKernel = buildBackfillSystemPrompt('RULES', { mode: 'tavern', customSystemPrefix: 'PREFIX', kernelDetected: true });
    assert.equal(withKernel, '[TRANS-AM BIG SUMMARY REQUEST]\nPREFIX\nRULES');

    const withProfile = buildBackfillSystemPrompt('RULES', { mode: 'profile', kernelDetected: true });
    assert.equal(withProfile, '[TRANS-AM BIG SUMMARY REQUEST]\nRULES');

    const compatWithKernel = buildBackfillSystemPrompt('RULES', { mode: 'openai-compatible', customSystemPrefix: 'PREFIX', kernelDetected: true });
    assert.equal(compatWithKernel, 'PREFIX\nRULES');

    const noKernel = buildBackfillSystemPrompt('RULES', { mode: 'tavern', kernelDetected: false });
    assert.equal(noKernel, 'RULES');
}

// 5. Integration: startBackfill auto-escaped retry, split-to-single fallback, and skipRefusedSources
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const makeChat = () => [
        { is_user: true, name: 'Player', mes: '小王走进东侧仓库。' },
        { is_user: false, name: 'Alice', mes: '小李锁上了大门。' },
        // Keep >= 16 tail messages so floor 0 and 1 are outside tailReserve=16
        ...Array.from({ length: 16 }, (_, i) => ({ is_user: i % 2 === 0, name: i % 2 === 0 ? 'Player' : 'Alice', mes: `后续日常 ${i}` }))
    ];

    const runBackfillScenario = async ({ skipRefusedSources, handler }) => {
        const chat = makeChat();
        const calls = [];
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                recentWindowSize: 16,
                autoHideCoveredFloors: false,
                skipRefusedSources,
                summaryApi: { mode: 'tavern' }
            }
        };
        const context = {
            chatId: 'bf-retry-chat',
            name2: 'Alice',
            characters: [{ name: 'Alice' }],
            chat,
            chatMetadata: {},
            saveMetadata: async () => {},
            saveChat: async () => {}
        };
        const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        let readyPromise;
        function jquery(arg) {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        }
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            generateSummary: async (_cfg, opts) => {
                calls.push(opts);
                return handler(opts, calls.length);
            },
            mountMemoryWand: () => true,
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            ensureDisplayHideRegex: () => false,
            importGraphJson: async () => ({}),
            exportGraphJson: () => '{}',
            console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
            setTimeout: () => 0,
            clearTimeout: () => {},
            toastr: undefined,
            document: { getElementById: () => null, querySelector: () => null },
            jQuery: jquery,
            extension_settings: settings,
            eventSource: { on: () => {} },
            event_types: { CHAT_CHANGED: 'chat_changed' },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: () => {},
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class {
                async loadGraph() { return null; }
                async saveGraph() {}
                async saveGraphWithUid() {}
                async loadGraphByMeta() { return null; }
                async deleteGraph() {}
            },
            EmbeddingService,
            LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
                constructor() { return graphInstance; }
            }
        };
        vm.createContext(sandbox);
        vm.runInContext(source, sandbox);
        await readyPromise;
        await sandbox.startBackfill('gap');
        return { calls, graphInstance };
    };

    // 5a. Batch refuses on raw prompt -> auto-retries with buildEscapedBackfillPrompt and succeeds
    const res5a = await runBackfillScenario({
        skipRefusedSources: false,
        handler: async (opts, n) => {
            if (n === 1) return 'Sorry, I cannot assist with this request.';
            assert.ok(opts.prompt.includes('ARCHIVE ENCODING NOTICE'), 'retry must use escaped prompt');
            return JSON.stringify({
                items: [
                    { source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] },
                    { source: 1, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }
                ]
            });
        }
    });
    assert.equal(res5a.calls.length, 2);
    assert.equal(res5a.graphInstance.facts.size, 2);

    // 5b. Batch fails even on escaped retry -> splits to single [batch[0]] and succeeds, then processes batch[1]
    const res5b = await runBackfillScenario({
        skipRefusedSources: false,
        handler: async (opts, n) => {
            if (n <= 2) return 'I cannot fulfill this request.';
            if (opts.prompt.includes('小王走进东侧仓库')) {
                return JSON.stringify({
                    items: [{ source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] }]
                });
            }
            return JSON.stringify({
                items: [{ source: 0, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }]
            });
        }
    });
    assert.equal(res5b.graphInstance.facts.size, 2);

    // 5c. skipRefusedSources: true skips persistently refused source 0 (does NOT mark coveredFloors[0]) and still extracts source 1
    const res5c = await runBackfillScenario({
        skipRefusedSources: true,
        handler: async (opts) => {
            if (opts.prompt.includes('SOURCE 1') || opts.prompt.includes('小王走进东侧仓库') || opts.prompt.includes('\\u5c0f\\u738b')) {
                return 'Sorry, I cannot assist with this request.';
            }
            return JSON.stringify({
                items: [{ source: 0, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }]
            });
        }
    });
    assert.equal(res5c.graphInstance.coveredFloors.has(0), false, 'skipped refused floor 0 must NOT be marked covered');
    assert.equal(res5c.graphInstance.coveredFloors.has(1), true, 'subsequent floor 1 must still be extracted and covered');
    assert.equal(res5c.graphInstance.facts.size, 1);

    // 5d. With __taCoreKernel__ active in tavern mode, retry keeps [TRANS-AM BIG SUMMARY REQUEST] and does NOT double-escape with buildEscapedBackfillPrompt
    const prevKernel = globalThis.__taCoreKernel__;
    globalThis.__taCoreKernel__ = { installed: true };
    try {
        const res5d = await runBackfillScenario({
            skipRefusedSources: false,
            handler: async (opts, n) => {
                assert.ok(opts.systemPrompt.startsWith('[TRANS-AM BIG SUMMARY REQUEST]\n'));
                if (n === 1) return 'Sorry, I cannot assist with this request.';
                assert.ok(opts.systemPrompt.includes('RETRY NOTE:'));
                assert.equal(opts.prompt.includes('ARCHIVE ENCODING NOTICE'), false, 'must NOT double-escape when __taCoreKernel__ is active');
                assert.ok(opts.prompt.includes('小王走进东侧仓库'), 'raw Chinese text preserved for 8f4a4500 single-pass escape');
                return JSON.stringify({
                    items: [
                        { source: 0, facts: [{ id: 'f0', content: '小王走进东侧仓库。', quote: '小王走进东侧仓库。' }], participants: ['小王'], grants: [{ npcId: '小王', factId: 'f0', sourceType: 'ACTOR', quote: '小王走进东侧仓库。' }] },
                        { source: 1, facts: [{ id: 'f1', content: '小李锁上了大门。', quote: '小李锁上了大门。' }], participants: ['小李'], grants: [{ npcId: '小李', factId: 'f1', sourceType: 'ACTOR', quote: '小李锁上了大门。' }] }
                    ]
                });
            }
        });
        assert.equal(res5d.calls.length, 2);
        assert.equal(res5d.graphInstance.facts.size, 2);
    } finally {
        if (prevKernel === undefined) delete globalThis.__taCoreKernel__;
        else globalThis.__taCoreKernel__ = prevKernel;
    }
}
