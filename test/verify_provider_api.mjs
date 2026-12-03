import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { embedText, generateSummary, setSessionApiKey, testProviderApi } from '../provider_api.js';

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
