import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { createDeduplicatedLruCache, rerankCandidatesWithLlm } from '../recall_reranker.js';

const api = { mode: 'openai-compatible', apiFormat: 'openai', baseUrl: 'https://test.invalid/v1', model: 'test-llm' };
const npc = '沈星';
const challenge = '灯塔里的钥匙和线索是什么？';
const player = mes => ({ name: '林舟', is_user: true, mes });
const score = prompt => JSON.stringify({ scores: [...prompt.matchAll(/^- id=(c\d+) /gm)].map(([,id]) => ({id,score:3})) });
async function seed(g, name, n) {
    g.registerNpc(name);
    for (let i = 0; i < n; i++) {
        const id = name + '-' + i;
        const content = `${name}在灯塔发现第${i}种线索：${String.fromCharCode(0x4e20+i).repeat(4)}独特信物${i}，关联钥匙。`;
        await g.ingestEvent({
            event: { id: 'e'+id, messageId: 0, participants: [name] },
            facts: [{ id, content, entities: ['灯塔','钥匙'], keywords: ['线索','信物'+i] }],
            epistemicGrants: [{ npcId: name, factId: id, sourceType: 'ACTOR', learnedAtMsg: 0 }]
        }, { skipEmbedding: true });
    }
}

async function host(n = 2, chat = [player(challenge)]) {
    const h = await bootHarness({chat,chatId:'review'});
    const e = h.idxSandbox;
    Object.assign(e,{setTimeout, clearTimeout, AbortController, structuredClone});
    const settings = Object.assign(e.getSettings(), {
        analysisApi: {...api}, enabled: true, llmRerank: true, llmRerankSmart: false, topK: n > 24 ? 12 : 8,
        maskAbsentHistory: false, autoHideCoveredFloors: false, realtimeBuildMode: 'inline',
        speakerMode: 'manual', activeSpeaker: npc, includeTags: 'ta_zh'
    });
    await seed(h.graph, npc, n);
    if (n > 24) h.ctx.chat[0].mes = '关于' + h.graph.facts.get(npc+'-0').content + '的那些独特信物0，是什么？';
    const run = () => e.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, () => assert.fail('不应停止正文'), 'normal');
    const log = () => h.wandActions.getLogs().entries.find(x => x.kind === 'recall');
    return {...h, e, settings, run, log};
}

test('新入场者不收到上一幕，原在场者保留上一幕，角色候选不混发', async () => {
    const prev = '沈星独自看完保险柜的记录，记住了暗号紫杉木。';
    const turn = '我叫来陆离和沈星，一起检查灯塔钥匙的线索。';
    const h = await host(2, [{ name:'旁白', is_user:false, mes:'<ta_zh>'+prev+'</ta_zh>' }, player(turn)]);
    h.settings.speakerMode = 'scene';
    h.ctx.name2 = '群像世界卡';
    h.ctx.characters = [{name:h.ctx.name2}];
    await seed(h.graph, '陆离', 3);
    h.graph.messagePresence.set(0, new Set([npc]));
    const calls = new Map();
    h.e.generateSummary = async (_,{prompt}) => {
        calls.set(prompt.match(/ActiveCharacter: (.*)/)[1], prompt);
        return score(prompt);
    };
    await h.run();
    assert.equal(calls.size, 2);
    assert.match(calls.get(npc), /紫杉木/);
    assert.match(calls.get('陆离'), /一起检查灯塔钥匙/);
    assert.doesNotMatch(calls.get('陆离'), /紫杉木|PreviousContext|沈星在灯塔/);
    assert.doesNotMatch(calls.get(npc), /陆离在灯塔/);
});

test('粗排中撤权后不调细排，旧候选不进日志，下一轮重新按权限查询', async () => {
    const h = await host(38);
    let revoked;
    const calls = [];
    h.e.generateSummary = async (_, {prompt}) => {
        calls.push(prompt);
        if (!revoked) {
            const text = [...prompt.matchAll(/^- id=\w+ .*?: (.+)$/gm)][1][1];
            revoked = [...h.graph.facts.values()].find(f => f.content === text);
            assert.ok(h.graph.revokeKnowledge(npc, revoked.id));
        }
        return score(prompt);
    };
    await h.run();
    assert.match(calls[0], /COARSE_SCREEN/);
    assert.ok(revoked && calls.length === 1);
    assert.ok(h.log().items.length);
    assert.ok(!JSON.stringify(h.log()).includes(revoked.content));
    assert.match(h.log().stats.diagnostics, /按最新权限在本地重算/);
    await h.run();
    assert.ok(calls.length >= 2);
    assert.ok(calls.slice(1).every(p => !p.includes(revoked.content)));
});

test('切换模型或关闭精排后不转发旧候选，禁用时立即取消在途请求', async () => {
    const h = await host(38);
    const calls = [];
    h.e.generateSummary = async (cfg, opts) => {
        calls.push(cfg.model);
        h.settings.analysisApi.model = 'different';
        return score(opts.prompt);
    };
    await h.run();
    assert.deepEqual(calls, [api.model]);
    assert.match(h.log().stats.diagnostics, /配置变化/);
    assert.ok(h.log().items.length);
    const started = Promise.withResolvers();
    h.e.generateSummary = async (_, opts) => { started.resolve(opts.signal); return new Promise(()=>{}); };
    const job = h.run();
    const signal = await started.promise;
    await h.wandActions.saveConfig({llmRerank:false});
    await job;
    assert.ok(signal.aborted);
});

test('酒馆停止事件中断不响应的请求，不写迟到的注入和缓存', async () => {
    const h = await host();
    const started = Promise.withResolvers(), late = Promise.withResolvers();
    h.e.generateSummary = async (_, opts) => {
        started.resolve(opts.signal);
        await late.promise;
        return score(opts.prompt);
    };
    const job = h.run();
    const signal = await started.promise;
    h.handlers.get('generation_stopped')();
    assert.equal(signal.aborted, true);
    await job;
    late.resolve();
    await tick();
    assert.equal(h.log(), undefined);
    h.e.generateSummary = async (_, opts) => score(opts.prompt);
    await h.run();
    assert.match(h.log().stats.diagnostics, /细排 1 次.*缓存 0 次/);
});

test('智能模式、沙盒与主接口不增加调用，命中缓存复用，日志只记排名和数字', async () => {
    const h = await host();
    const calls = [];
    h.e.generateSummary = async (cfg, opts) => {
        calls.push(cfg.model);
        return score(opts.prompt);
    };
    await h.wandActions.saveConfig({llmRerankSmart:true, llmRerankTimeoutMs: 60000});
    assert.equal(h.settings.llmRerankTimeoutMs, 60000);
    await h.wandActions.saveConfig({llmRerankSmart:true, llmRerankTimeoutMs: 200000});
    assert.equal(h.settings.llmRerankTimeoutMs, 120000);
    await h.run();
    assert.match(h.log().stats.diagnostics, /候选可全部容纳/);
    await h.wandActions.saveConfig({llmRerankSmart:false});
    const simulated = await h.wandActions.runRecallPlayground({speaker:npc,queryText:challenge});
    assert.ok(simulated.ok && simulated.items.length);
    assert.equal(calls.length, 0);
    await h.run();
    await h.run();
    assert.deepEqual(calls,[api.model]);
    assert.match(h.log().stats.diagnostics, /缓存 1 次.*重合 2 条/);
    assert.doesNotMatch(h.log().stats.diagnostics, /test\.invalid|灯塔|test-llm/);
    assert.ok(h.log().items.some(it => it.scoreBreakdown.llmRank === 1 && it.scoreBreakdown.localRank));
    h.settings.analysisApi = {mode:'tavern'};
    await h.run();
    assert.equal(calls.length, 1);
});

test('前台等待有上限，模拟接口忽略取消时仍回到本地排序并记录时间线', async () => {
    const h = await host();
    h.settings.llmRerankTimeoutMs = 300;
    let signal;
    h.e.generateSummary = async (_, opts) => { signal = opts.signal; return new Promise(()=>{}); };
    const start = performance.now();
    await h.run();
    assert.ok(performance.now() - start < 1400);
    assert.ok(signal?.aborted && h.log().items.length);
    assert.match(h.log().stats.diagnostics, /精排超时/);
    const timeoutRow = h.wandActions.getLogs().timeline.find(r => r.code === 'rerankTimeout');
    assert.equal(timeoutRow?.issue, true);
    assert.match(timeoutRow?.detail || '', /等待上限 0\.3 秒/);
    assert.match(timeoutRow?.detail || '', /耗时 [\d.]+ 秒/);
});

test('精排接口失败写入时间线，宿主主动停止不误记精排异常', async () => {
    const h = await host();
    h.settings.llmRerankTimeoutMs = 1500;
    h.e.generateSummary = async () => {
        throw Object.assign(new Error('upstream 502'), { status: 502 });
    };
    await h.run();
    assert.match(h.log().stats.diagnostics, /精排接口失败/);
    const failedRow = h.wandActions.getLogs().timeline.find(r => r.code === 'rerankFailed');
    assert.equal(failedRow?.issue, true);
    assert.match(failedRow?.detail || '', /HTTP 502/);
    assert.match(failedRow?.detail || '', /等待上限 1\.5 秒/);

    const h2 = await host();
    h2.settings.llmRerankTimeoutMs = 1500;
    const started = Promise.withResolvers();
    h2.e.generateSummary = async (_, opts) => {
        started.resolve();
        return new Promise((_, reject) => {
            opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
    };
    const job = h2.run();
    await started.promise;
    h2.handlers.get('generation_stopped')();
    await job;
    const issues = h2.wandActions.getLogs().timeline.filter(r => r.code === 'rerankTimeout' || r.code === 'rerankFailed');
    assert.equal(issues.length, 0);
});

test('多角色共用两个并发名额，最后一个角色不会重置等待额度，且前置检索耗时不扣除精排时限', async () => {
    const h = await host();
    assert.equal(h.e.normalizeRerankTimeoutMs(''), 5000);
    h.settings.llmRerankTimeoutMs = 300;
    const opts = { settings:h.settings, context:h.ctx, chatId:h.ctx.chatId, epoch:0,
        isCurrent:()=>true, maxPromptChars:3200 };
    const controller = h.e.createRerankTurn(opts);
    // 模拟前置向量查询和本地召回耗时 220ms：不应吞掉 300ms 的精排时限
    await wait(220);
    const limits = [];
    let active = 0, peak = 0;
    h.e.generateSummary = async (_, req) => {
        limits.push(req.timeoutMs);
        peak = Math.max(peak, ++active);
        await wait(30);
        active--;
        return score(req.prompt);
    };
    try {
        const results = await Promise.all(['沈星','陆离','商行','王一'].map(npcId => controller.callback({
            npcId, queryText:challenge, topK:2, isAuthorized:()=>true, localIds:['a','b'],
            candidates:['a','b'].map(factId => ({factId,effectiveText:'钥匙线索'+factId}))
        })));
        assert.equal(peak,2);
        assert.ok(results.every(r => r.ok));
        assert.equal(limits.length,4);
        assert.ok(limits[0] >= 250, `前置检索耗时不应扣减精排首请求时限，实际 ${limits[0]}ms`);
        assert.ok(limits[2] < limits[0]);
    } finally { controller.release(); }
});

test('缓存按聊天撤销正在计算的条目，包括手动刷新，晚到结果不得覆盖新值', async () => {
    const cache = createDeduplicatedLruCache();
    const gate = Promise.withResolvers();
    const work = [false,true].map(forceRefresh => cache.run('a::k', () => gate.promise, {forceRefresh}));
    const other = cache.run('b::k', () => gate.promise);
    cache.clear('a::');
    await Promise.all(work.map(p => assert.rejects(p,/Expired/)));
    await cache.run('a::k', async () => 'new');
    gate.resolve('late');
    assert.equal((await other).value, 'late');
    assert.equal((await cache.run('a::k', assert.fail)).value, 'new');
});

test('两阶段确认时检查仍有权限，大 Top K 不受 16 条细排窗口限制', async () => {
    const candidates = Array.from({length:32},(_,i)=>({factId:String(i),effectiveText:'线索'+i}));
    const opts = {candidates,summaryApi:api,topK:24};
    let valid = true, calls = 0;
    const stale = await rerankCandidatesWithLlm({...opts,isCurrent:()=>valid,generateSummaryFn:async (_,{prompt})=>{
        calls++; valid = false; return score(prompt);
    }});
    assert.equal(stale.fallback,true);
    assert.equal(calls,1);
    const result = await rerankCandidatesWithLlm({...opts,generateSummaryFn:async (_,{prompt})=>score(prompt)});
    assert.equal(result.items.length,24);
});

test('等待向量时停止，释放本轮前台且不再精排',async()=>{
    const h=await host();
    const started=Promise.withResolvers(), pending=Promise.withResolvers();
    const g=h.graph;
    g.embedder={spaceId:'demo',revision:1,dimension:3,
        startQueries(texts) {
            started.resolve();
            return texts.map(()=>({source:'request',promise:pending.promise}));
        }};
    for(const fact of g.facts.values()){
        fact.embeddingSpace='demo';
        fact.embedding=new Float32Array([1,0,1]);
    }
    let calls=0;
    h.e.generateSummary=async()=>{calls++;return '{}';};
    const job=h.run();
    await started.promise;
    h.handlers.get('generation_stopped')();
    const stopped=await Promise.race([job.then(()=>true),wait(350).then(()=>false)]);
    pending.resolve({vector:null});
    assert.equal(stopped,true);
    assert.equal(calls,0);
    assert.equal(h.log(),undefined);
});

test('沙盒沿用极速向量策略，切换聊天后丢弃迟到的预演结果', async()=>{
    const h=await host();
    const requests=[], pending=Promise.withResolvers(), started=Promise.withResolvers();
    h.graph.embedder={spaceId:'demo',revision:1,dimension:3,
        startQueries(texts,options) {
            requests.push(options.cacheOnly);
            if (!options.cacheOnly) started.resolve();
            return texts.map(()=>options.cacheOnly ? {source:'local'} : {source:'request',promise:pending.promise});
        }};
    for (const fact of h.graph.facts.values()) {
        fact.embeddingSpace='demo';
        fact.embedding=new Float32Array([1,0,1]);
    }
    h.settings.vectorWaitMode='fast';
    const preview=()=>h.wandActions.runRecallPlayground({speaker:npc,queryText:challenge});
    const res=await preview();
    assert.deepEqual(requests,[true]);
    assert.ok(res.items.some(c=>c.emitted));
    h.settings.vectorWaitMode='fixed';
    const job=preview();
    await started.promise;
    h.ctx.chatId='another';
    pending.resolve({vector:null});
    await assert.rejects(job,/聊天或图谱/);
    assert.equal(h.log(),undefined);
});

test('独立专业精排接口（rerank-api）单阶段打分、×3 标尺映射、缓存复用且不受主模型分析接口阻断', async () => {
    const h = await host(2);
    // 分析接口切回 tavern（若无独立精排接口则无法精排）
    h.settings.analysisApi = { mode: 'inherit' };
    h.settings.summaryApi = { mode: 'tavern' };
    h.settings.rerankApi = {
        mode: 'rerank-api',
        baseUrl: 'https://rerank.invalid/v1',
        model: 'BAAI/bge-reranker-v2-m3',
        rememberDirect: true,
        savedApiKey: 'rk-cross'
    };
    let llmCalls = 0;
    const rerankCalls = [];
    h.e.generateSummary = async () => { llmCalls++; return '{}'; };
    h.e.rerankDocuments = async (cfg, req) => {
        rerankCalls.push({ cfg, req });
        assert.equal(req.documents.length, 2);
        return [
            { index: 1, score: 0.9, rawScore: 0.9 },
            { index: 0, score: 0.2, rawScore: 0.2 }
        ];
    };
    await h.run();
    assert.equal(llmCalls, 0);
    assert.equal(rerankCalls.length, 1);
    assert.equal(rerankCalls[0].cfg.model, 'BAAI/bge-reranker-v2-m3');
    const log1 = h.log();
    assert.match(log1.stats.diagnostics, /专业精排/);
    assert.equal(log1.items.length, 1);
    assert.equal(log1.items[0].scoreBreakdown.llmScore, 2.7);
    assert.equal(log1.items[0].scoreBreakdown.rerankScore, 0.9);

    // 降低阈值到 0.5（对应 0.2 * 3 = 0.6）：零请求命中缓存并放出第 2 条
    await h.wandActions.saveConfig({ llmRerankMinScore: 0.5 });
    await h.run();
    assert.equal(rerankCalls.length, 1);
    const log2 = h.log();
    assert.match(log2.stats.diagnostics, /缓存 1 次/);
    assert.equal(log2.items.length, 2);
});

test('独立自定义 LLM 精排覆盖记忆分析接口，清空地址与模型后恢复沿用分析接口', async () => {
    const h = await host(2);
    let disk;
    h.e.saveSettings = async () => {
        disk = structuredClone(h.e.extension_settings);
        h.handlers.get('settings_updated')?.();
    };
    h.e.AbortSignal = AbortSignal;
    h.e.fetch = async () => Response.json({ settings: { extension_settings: disk } });
    // 首次空配置直接保存应拦截提示
    await assert.rejects(
        h.wandActions.saveApis({ onlyKind: 'rerank', rerank: { mode: 'rerank-api', baseUrl: '', model: '' } }),
        /API 地址无效/
    );
    await h.wandActions.saveApis({
        onlyKind: 'rerank',
        rerank: {
            mode: 'openai-compatible',
            apiFormat: 'openai',
            baseUrl: 'https://fast-rerank.invalid/v1',
            model: 'gemini-flash-lite',
            disableThinking: true,
            rememberDirect: true,
            apiKey: 'rk-llm-key'
        }
    });
    const seen = [];
    h.e.generateSummary = async (cfg, opts) => {
        seen.push({ model: cfg.model, kind: opts.kind, allowTwinTail: opts.allowTwinTail });
        return score(opts.prompt);
    };
    await h.run();
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], { model: 'gemini-flash-lite', kind: 'rerank', allowTwinTail: false });

    // 清空已配置的独立精排接口并保存 -> 恢复沿用 analysisApi
    await h.wandActions.saveApis({ onlyKind: 'rerank', rerank: { mode: 'rerank-api', baseUrl: '', model: '' } });
    assert.equal(h.settings.rerankApi.baseUrl, '');
    assert.equal(h.settings.rerankApi.model, '');
    await h.run();
    assert.equal(seen.length, 2);
    assert.equal(seen[1].model, api.model);
    assert.equal(seen[1].kind, 'analysis');
});

