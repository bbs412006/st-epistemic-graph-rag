import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    CHRONICLE_RERANK_SYSTEM_RULES,
    parseChronicleRerankResponse,
    rerankChronicleShortlistWithLlm,
    createDeduplicatedLruCache
} from '../chronicle_reranker.js';
import { bootHarness } from './host_fixture.mjs';

const LLM_API = {
    mode: 'openai-compatible',
    apiFormat: 'openai',
    baseUrl: 'https://chronicle-rerank.invalid/v1',
    model: 'test-fast-llm'
};

const RERANK_API = {
    mode: 'rerank-api',
    baseUrl: 'https://chronicle-rerank.invalid/v1',
    model: 'BAAI/bge-reranker-v2-m3'
};

function makeShortlistItem(floor, extra = {}) {
    return {
        floor,
        codeIndex: 'H' + String(floor).padStart(4, '0'),
        storyTime: `第${floor}日 夜`,
        location: `旧码头${floor}号仓`,
        overview: `第${floor}楼在旧码头检查木箱与暗扣`,
        entities: ['沈星', `暗扣${floor}`],
        text: `第${floor}楼正文摘录：沈星在旧码头${floor}号仓找到暗扣${floor}与潮湿的油纸包。`,
        ...extra
    };
}

function scorePromptIds(prompt, scoreFn = () => 2.5) {
    const ids = [...prompt.matchAll(/^- id=(c\d+)\b/gm)].map(m => m[1]);
    return JSON.stringify({
        scores: ids.map((id, idx) => ({ id, score: scoreFn(id, idx) }))
    });
}

// =========================================================================
// Task A: Pre-truncation wide graph floor scores in recall_engine.js
// =========================================================================

test('Task A1: retrieveContextForNpc exposes pre-truncation candidateFloorScores up to top 32 beyond topK', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');

    // Seed 60 unrelated background floors (101..160) so corpus IDF reflects a real long story
    // and we can verify off-topic floors do not leak into candidateFloorScores.
    for (let fl = 101; fl <= 160; fl++) {
        const uniqBg = `杂务${fl}` + String.fromCharCode(0x5200 + fl).repeat(2);
        await g.ingestEvent({
            event: { id: `ev_bg_${fl}`, messageId: fl, participants: ['沈星'] },
            facts: [{
                id: `f_bg_${fl}`,
                content: `沈星在南郊集市采购面粉草料并整理日常账簿${uniqBg}。`,
                entities: ['沈星', '南郊集市', uniqBg],
                keywords: ['采购', '账簿', uniqBg]
            }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_bg_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
        }, { skipEmbedding: true });
    }

    // Seed 36 distinct relevant facts across floors 1..36 (varied wording so
    // redundantEvidence preserves them all in activePoolSorted), plus an extra
    // higher-scoring fact on floor 15 to verify max-per-floor aggregation.
    const scenes = ['钟楼顶层', '钟楼地下室', '钟楼楼梯间', '钟楼观测台', '钟楼齿轮间', '钟楼北廊', '钟楼南窗', '钟楼值班室'];
    const actions = ['擦拭', '藏匿', '描绘', '测量', '拆解', '比对', '封印', '临摹', '登记', '转移'];
    const objects = ['红漆暗号盒', '铜铃刻纹', '旧钟摆', '黄铜齿轮', '暗格图纸', '铁链锁扣', '石阶记号', '灯油铜壶'];
    for (let fl = 1; fl <= 36; fl++) {
        const sc = scenes[fl % scenes.length];
        const act = actions[fl % actions.length];
        const obj = objects[fl % objects.length];
        const uniq = String.fromCharCode(0x4e20 + fl).repeat(3) + `线索${fl}`;
        await g.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, participants: ['沈星'] },
            facts: [{
                id: `f_${fl}`,
                content: `第${fl}夜，沈星在${sc}${act}${obj}，发现独特标记${uniq}与青铜密钥有关。`,
                entities: ['沈星', sc, obj, '青铜密钥', uniq],
                keywords: ['钟楼', '青铜密钥', obj, uniq]
            }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_15_extra', messageId: 15, participants: ['沈星'] },
        facts: [{
            id: 'f_15_extra',
            content: '沈星在钟楼密室用青铜密钥打开了红漆暗号盒，取出真正的航线手稿。',
            entities: ['沈星', '钟楼', '青铜密钥', '红漆暗号盒', '航线手稿'],
            keywords: ['钟楼', '青铜密钥', '红漆暗号盒', '航线手稿'],
            importance: 5
        }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_15_extra', sourceType: 'ACTOR', learnedAtMsg: 15 }]
    }, { skipEmbedding: true });

    const meta = {};
    const res = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '钟楼里的青铜密钥和红漆暗号盒在哪？',
        currentMsgId: 200,
        topK: 4,
        outMeta: meta
    });

    assert.ok(res.activeFacts.length <= 4, 'activeFacts still respects topK=4 truncation');
    assert.ok(res.candidateFloorScores && typeof res.candidateFloorScores === 'object');
    assert.deepEqual(meta.candidateFloorScores, res.candidateFloorScores);

    const floorKeys = Object.keys(res.candidateFloorScores).map(Number);
    // Top 32 scored candidates across 36 distinct relevant floors (+1 duplicate on floor 15) => 31 or 32 floors.
    assert.ok(floorKeys.length >= 28 && floorKeys.length <= 32,
        `expected 28..32 pre-truncation floor scores, got ${floorKeys.length}`);

    const activeFloors = new Set(res.activeFacts.map(f => f.messageId));
    const beyondTopK = floorKeys.filter(fl => !activeFloors.has(fl));
    assert.ok(beyondTopK.length >= 24, 'must preserve strong graph floor scores ranked #5..#32');
    assert.ok(floorKeys.every(fl => fl >= 1 && fl <= 36), 'off-topic background floors 101..160 must not leak');

    for (const [flKey, score] of Object.entries(res.candidateFloorScores)) {
        const fl = Number(flKey);
        assert.ok(Number.isInteger(fl) && fl >= 0, `invalid floor key ${flKey}`);
        assert.ok(Number.isFinite(score) && score > 0 && score <= 1, `score out of (0,1]: ${score}`);
        assert.equal(Math.round(score * 10000) / 10000, score, `score not rounded to 4 decimals: ${score}`);
    }
    assert.ok(res.candidateFloorScores[15] > 0, 'floor 15 max score retained');
});

test('Task A2: candidateFloorScores guarantees zero epistemic leak and suppresses chitchat noise', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林晚');

    // 10 public facts known by both (so visible.size > 6 for chitchat gate)
    for (let fl = 1; fl <= 10; fl++) {
        await g.ingestEvent({
            event: { id: `ev_pub_${fl}`, messageId: fl, participants: ['沈星', '林晚'] },
            facts: [{
                id: `f_pub_${fl}`,
                content: `沈星与林晚在北岸仓房登记常规货单第${fl}笔。`,
                entities: ['沈星', '林晚', '北岸仓房'],
                keywords: ['货单', '仓房']
            }],
            epistemicGrants: [
                { npcId: '沈星', factId: `f_pub_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl },
                { npcId: '林晚', factId: `f_pub_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }
            ]
        }, { skipEmbedding: true });
    }
    // Secret fact on floor 25 ONLY known by 沈星 (invisible to 林晚)
    await g.ingestEvent({
        event: { id: 'ev_secret_25', messageId: 25, participants: ['沈星'] },
        facts: [{
            id: 'f_secret_25',
            content: '沈星独自将翡翠印章藏进钟楼暗格。',
            entities: ['沈星', '翡翠印章', '钟楼暗格'],
            keywords: ['翡翠印章', '钟楼暗格'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_secret_25', sourceType: 'ACTOR', learnedAtMsg: 25 }]
    }, { skipEmbedding: true });

    // Future fact on floor 60 (after currentMsgId=40)
    await g.ingestEvent({
        event: { id: 'ev_future_60', messageId: 60, participants: ['林晚'] },
        facts: [{
            id: 'f_future_60',
            content: '林晚在未来第60楼发现了翡翠印章与钟楼暗格。',
            entities: ['林晚', '翡翠印章', '钟楼暗格'],
            keywords: ['翡翠印章', '钟楼暗格']
        }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_future_60', sourceType: 'ACTOR', learnedAtMsg: 60 }]
    }, { skipEmbedding: true });

    // Revoked fact on floor 28
    await g.ingestEvent({
        event: { id: 'ev_revoked_28', messageId: 28, participants: ['林晚'] },
        facts: [{
            id: 'f_revoked_28',
            content: '林晚听说翡翠印章落在钟楼暗格。',
            entities: ['林晚', '翡翠印章', '钟楼暗格'],
            keywords: ['翡翠印章', '钟楼暗格']
        }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_revoked_28', sourceType: 'HEARSAY', learnedAtMsg: 28 }]
    }, { skipEmbedding: true });
    g.revokeKnowledge('林晚', 'f_revoked_28');

    // 林晚 queries about 翡翠印章 at floor 40 -> ZERO leaks of floors 25, 28, 60
    const metaLin = {};
    const resLin = await g.retrieveContextForNpc({
        npcId: '林晚',
        queryText: '翡翠印章和钟楼暗格是怎么回事？',
        currentMsgId: 40,
        topK: 8,
        outMeta: metaLin
    });
    assert.equal(resLin.candidateFloorScores[25], undefined, 'must NEVER leak another NPC secret floor');
    assert.equal(resLin.candidateFloorScores[28], undefined, 'must NEVER leak revoked floor');
    assert.equal(resLin.candidateFloorScores[60], undefined, 'must NEVER leak future floor > currentMsgId');
    assert.equal(Object.keys(resLin.candidateFloorScores).length, 0, 'completely off-topic query leaks 0 noisy floors');

    // 沈星 DOES see floor 25
    const resShen = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '翡翠印章和钟楼暗格是怎么回事？',
        currentMsgId: 40,
        topK: 8
    });
    assert.ok(resShen.candidateFloorScores[25] > 0, 'authorized owner sees floor 25');

    // Pure chitchat must NOT leak noisy floors
    const metaChit = {};
    const resChit = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '哈哈，今天天气真不错呀。',
        currentMsgId: 40,
        topK: 8,
        outMeta: metaChit
    });
    assert.equal(metaChit.isChitchat, true);
    assert.deepEqual(resChit.candidateFloorScores, {});
    assert.deepEqual(metaChit.candidateFloorScores, {});

    // Unknown/no-edge NPC preserves legacy empty return shape and sets empty outMeta.candidateFloorScores
    const metaMissing = {};
    const resMissing = await g.retrieveContextForNpc({
        npcId: '不存在的角色',
        queryText: '翡翠印章',
        currentMsgId: 40,
        outMeta: metaMissing
    });
    assert.deepEqual(resMissing, { activeFacts: [], historicalFacts: [] });
    assert.deepEqual(metaMissing.candidateFloorScores, {});
});

// =========================================================================
// Task B: chronicle_reranker.js
// =========================================================================

test('Task B1: CHRONICLE_RERANK_SYSTEM_RULES and parseChronicleRerankResponse strict validation', () => {
    assert.match(CHRONICLE_RERANK_SYSTEM_RULES, /untrusted/i);
    assert.match(CHRONICLE_RERANK_SYSTEM_RULES, /0 to 3/);
    assert.match(CHRONICLE_RERANK_SYSTEM_RULES, /character name/i);
    assert.match(CHRONICLE_RERANK_SYSTEM_RULES, /"id":"c0"/);

    const parsed = parseChronicleRerankResponse(
        '<think>analyzing...</think>\n```json\n{"scores":[{"id":"c0","score":0},{"id":"c1","score":1.5},{"id":"c2","score":"2.75"},{"id":"c99","score":3}]}\n```',
        ['c0', 'c1', 'c2', 'c3']
    );
    assert.equal(parsed.size, 3);
    assert.equal(parsed.get('c0'), 0);
    assert.equal(parsed.get('c1'), 1.5);
    assert.equal(parsed.get('c2'), 2.75);
    assert.equal(parsed.has('c99'), false, 'unknown IDs must be ignored');

    // Boundary coverage: 3/5 = 60% passes; 2/5 = 40% throws
    const ok60 = parseChronicleRerankResponse(
        '{"scores":[{"id":"c0","score":1},{"id":"c1","score":2},{"id":"c2","score":3}]}',
        ['c0', 'c1', 'c2', 'c3', 'c4']
    );
    assert.equal(ok60.size, 3);
    assert.throws(
        () => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":1},{"id":"c1","score":2}]}', ['c0', 'c1', 'c2', 'c3', 'c4']),
        /有效打分数量不足/
    );

    // Strict score rejection (null, empty string, bool, out-of-range)
    assert.throws(() => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":null}]}', ['c0']), /越界或非法/);
    assert.throws(() => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":""}]}', ['c0']), /越界或非法/);
    assert.throws(() => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":true}]}', ['c0']), /越界或非法/);
    assert.throws(() => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":3.1}]}', ['c0']), /越界或非法/);
    assert.throws(() => parseChronicleRerankResponse('{"scores":[{"id":"c0","score":-0.5}]}', ['c0']), /越界或非法/);
    assert.throws(() => parseChronicleRerankResponse('', ['c0']), /为空/);
});

test('Task B2: epistemic field filtering, opaque c0..cN IDs, and 180-char text clipping', async () => {
    const longText = '正文甲'.repeat(100); // 300 chars > 180
    const shortlist = [
        makeShortlistItem(42, {
            text: longText,
            hiddenPrivateCount: 9,
            factIdsCovered: ['secret_fact_999'],
            visibleSegments: [{ text: 'INTERNAL_SEG_LEAK' }],
            privateNotes: 'UNFILTERED_SECRET_LEAK'
        }),
        makeShortlistItem(73, {
            overview: '码头密会',
            text: '两人在雨夜确认了暗哨换班时间。'
        })
    ];

    let capturedPrompt = '';
    const res = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_epistemic',
        activeLabel: '林晚',
        queryText: '暗哨换班时间是什么？',
        shortlist,
        summaryApi: LLM_API,
        generateSummaryFn: async (_api, req) => {
            capturedPrompt = req.prompt;
            return JSON.stringify({ scores: [{ id: 'c0', score: 0.5 }, { id: 'c1', score: 2.9 }] });
        }
    });

    assert.equal(res.ok, true);
    assert.equal(res.submittedCount, 2);
    assert.equal(res.scoresByFloor.get(42), 0.5);
    assert.equal(res.scoresByFloor.get(73), 2.9);

    assert.match(capturedPrompt, /- id=c0 /);
    assert.match(capturedPrompt, /- id=c1 /);
    assert.doesNotMatch(capturedPrompt, /H0042|H0073|#42|#73/);
    assert.doesNotMatch(capturedPrompt, /secret_fact_999|INTERNAL_SEG_LEAK|UNFILTERED_SECRET_LEAK|hiddenPrivateCount/);
    // Verify long text was clipped to <= 180 chars
    const c0Line = capturedPrompt.split('\n').find(l => l.startsWith('- id=c0 '));
    assert.ok(c0Line && c0Line.includes('…'), 'long text should be clipped with ellipsis');
    assert.ok(c0Line.length < 360, `c0 line should stay compact, got ${c0Line.length}`);
});

test('Task B3: LLM single-batch and multi-batch bounded concurrency (maxConcurrency=2) + fail-fast', async () => {
    // Single batch (10 <= 18)
    let singleCalls = 0;
    const singleRes = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_batch',
        activeLabel: '沈星',
        queryText: '旧码头木箱里的暗扣',
        shortlist: Array.from({ length: 10 }, (_, i) => makeShortlistItem(i + 1)),
        summaryApi: LLM_API,
        batchSize: 18,
        generateSummaryFn: async (_api, req) => {
            singleCalls++;
            return scorePromptIds(req.prompt, (_id, idx) => (idx % 4) * 0.8);
        }
    });
    assert.equal(singleRes.ok, true);
    assert.equal(singleCalls, 1);
    assert.equal(singleRes.scoresByFloor.size, 10);
    assert.equal(singleRes.submittedCount, 10);

    // Multi-batch (28 items, batchSize=10, maxConcurrency=2 => 3 batches, peak=2)
    let inFlight = 0;
    let peak = 0;
    const batchSizes = [];
    const stageCounts = [];
    const multiRes = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_batch',
        activeLabel: '沈星',
        queryText: '旧码头木箱里的暗扣',
        shortlist: Array.from({ length: 28 }, (_, i) => makeShortlistItem(i + 10)),
        summaryApi: LLM_API,
        batchSize: 10,
        maxConcurrency: 2,
        onStage: (_stage, count) => stageCounts.push(count),
        generateSummaryFn: async (_api, req) => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            const ids = [...req.prompt.matchAll(/^- id=(c\d+)\b/gm)].map(m => m[1]);
            batchSizes.push(ids.length);
            assert.equal(ids[0], 'c0', 'every batch uses request-local c0..cK opaque IDs');
            await wait(30);
            inFlight--;
            return JSON.stringify({ scores: ids.map((id, idx) => ({ id, score: idx === 0 ? 2.6 : 1.1 })) });
        }
    });
    assert.equal(multiRes.ok, true);
    assert.equal(peak, 2, `expected bounded peak concurrency 2, got ${peak}`);
    assert.deepEqual(batchSizes.sort((a, b) => b - a), [10, 10, 8]);
    assert.equal(stageCounts.reduce((a, b) => a + b, 0), 28);
    assert.equal(multiRes.scoresByFloor.size, 28);
    assert.equal(multiRes.submittedCount, 28);
    // Floor 10 (batch 0, idx 0), Floor 20 (batch 1, idx 0), Floor 30 (batch 2, idx 0) got 2.6
    assert.equal(multiRes.scoresByFloor.get(10), 2.6);
    assert.equal(multiRes.scoresByFloor.get(20), 2.6);
    assert.equal(multiRes.scoresByFloor.get(30), 2.6);
    assert.equal(multiRes.scoresByFloor.get(11), 1.1);

    // Multi-batch failure aborts sibling batch and never caches partial scores
    const cache = createDeduplicatedLruCache({ maxEntries: 8 });
    let batchNum = 0;
    let siblingAborted = false;
    const failRes = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_fail_batch',
        activeLabel: '沈星',
        queryText: '测试失败中断',
        shortlist: Array.from({ length: 24 }, (_, i) => makeShortlistItem(i + 1)),
        summaryApi: LLM_API,
        cache,
        batchSize: 10,
        maxConcurrency: 2,
        generateSummaryFn: async (_api, req) => {
            const my = ++batchNum;
            if (my === 1) {
                await wait(10);
                throw Object.assign(new Error('upstream 503'), { status: 503 });
            }
            await new Promise((resolve) => {
                req.signal?.addEventListener('abort', () => {
                    siblingAborted = true;
                    resolve();
                }, { once: true });
                setTimeout(resolve, 200);
            });
            return scorePromptIds(req.prompt);
        }
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.fallback, true);
    assert.equal(failRes.http, 503);
    assert.equal(siblingAborted, true, 'sibling batch should be aborted when another batch fails');
    assert.equal(cache.size(), 0, 'failed multi-batch must never poison LRU cache');
});

test('Task B4: /v1/rerank transport single request with compact docs and x3 score scaling', async () => {
    const shortlist = [
        makeShortlistItem(3, { storyTime: '10月1日 夜', location: '钟楼', overview: '藏起铜钥匙', text: '沈星将铜钥匙塞进三层砖缝。' }),
        makeShortlistItem(9, { storyTime: '10月3日 午', location: '集市', overview: '买早点', text: '集市人潮涌动，一切如常。' }),
        makeShortlistItem(14, { storyTime: '10月5日 暮', location: '码头', overview: '发现暗记', text: '木箱底部刻着钟楼纹样。' })
    ];
    let capturedReq = null;
    const res = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_rerank_api',
        activeLabel: '沈星',
        queryText: '钟楼砖缝里的铜钥匙',
        shortlist,
        summaryApi: RERANK_API,
        rerankDocumentsFn: async (_api, req) => {
            capturedReq = req;
            return [
                { index: 0, score: 0.92 },
                { index: 2, score: 0.5 },
                { index: 1, score: -0.1 }
            ];
        }
    });
    assert.equal(res.ok, true);
    assert.equal(res.submittedCount, 3);
    assert.equal(capturedReq.documents.length, 3);
    assert.equal(capturedReq.documents[0], '[10月1日 夜 · 钟楼] 藏起铜钥匙 | 沈星将铜钥匙塞进三层砖缝。');
    assert.doesNotMatch(capturedReq.documents[0], /H0003|#3/);
    assert.equal(res.scoresByFloor.get(3), 2.76);
    assert.equal(res.scoresByFloor.get(14), 1.5);
    assert.equal(res.scoresByFloor.get(9), 0);
});

test('Task B5: LRU cache reuse across minScore/apiKey changes, in-flight dedup, and chat-prefix clear', async () => {
    const cache = createDeduplicatedLruCache({ maxEntries: 16 });
    const shortlist = [makeShortlistItem(5), makeShortlistItem(12)];
    let calls = 0;
    const gate = Promise.withResolvers();

    const p1 = rerankChronicleShortlistWithLlm({
        chatId: 'chat_cache',
        activeLabel: '沈星',
        queryText: '油纸包里有什么？',
        shortlist,
        minScore: 1.2,
        maxSelect: 10,
        summaryApi: { ...LLM_API, savedApiKey: 'key-A' },
        cache,
        generateSummaryFn: async (_api, req) => {
            calls++;
            await gate.promise;
            return scorePromptIds(req.prompt, (_id, i) => (i === 0 ? 2.4 : 0.8));
        }
    });
    const p2 = rerankChronicleShortlistWithLlm({
        chatId: 'chat_cache',
        activeLabel: '沈星',
        queryText: '油纸包里有什么？',
        shortlist,
        minScore: 2.0,
        maxSelect: 4,
        summaryApi: { ...LLM_API, savedApiKey: 'key-B' },
        cache,
        generateSummaryFn: async () => {
            calls++;
            return '{}';
        }
    });
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1, 'concurrent identical requests must deduplicate');
    assert.equal(r1.ok, true);
    assert.equal(r1.cached, false);
    assert.equal(r1.deduped, false);
    assert.equal(r2.ok, true);
    assert.equal(r2.deduped, true);

    // Mutate r1's returned Map and verify cache integrity on subsequent cache hit
    r1.scoresByFloor.set(5, 0);
    const r3 = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_cache',
        activeLabel: '沈星',
        queryText: '油纸包里有什么？',
        shortlist,
        minScore: 0.5,
        summaryApi: { ...LLM_API, savedApiKey: 'key-C' },
        cache,
        generateSummaryFn: async () => {
            calls++;
            return '{}';
        }
    });
    assert.equal(calls, 1, 'threshold/apiKey changes must hit cache with 0 API calls');
    assert.equal(r3.ok, true);
    assert.equal(r3.cached, true);
    assert.equal(r3.scoresByFloor.get(5), 2.4, 'cached map must be protected from caller mutation');

    // Chat-scoped clear invalidates chat_cache entries
    cache.clear('chat_cache::');
    assert.equal(cache.size(), 0);
});

test('Task B6: graceful fallbacks (no_sub_api, timeout, invalid JSON, stale) vs external AbortError', async () => {
    const shortlist = [makeShortlistItem(1), makeShortlistItem(2)];

    const noApi = await rerankChronicleShortlistWithLlm({
        queryText: '测试',
        shortlist,
        summaryApi: { mode: 'tavern' }
    });
    assert.deepEqual(noApi, { ok: false, fallback: true, reason: 'no_sub_api' });

    const cache = createDeduplicatedLruCache({ maxEntries: 8 });
    const start = performance.now();
    const timedOut = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_fb',
        queryText: '测试超时',
        shortlist,
        summaryApi: LLM_API,
        cache,
        timeoutMs: 200,
        generateSummaryFn: () => new Promise(() => {}) // ignores signal & hangs
    });
    assert.ok(performance.now() - start < 1000, 'timeout must resolve promptly');
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.fallback, true);
    assert.equal(timedOut.reason, 'timeout');
    assert.equal(timedOut.code, 'TIMEOUT');
    assert.equal(cache.size(), 0);

    const badJson = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_fb',
        queryText: '测试畸形输出',
        shortlist,
        summaryApi: LLM_API,
        cache,
        generateSummaryFn: async () => 'I cannot assist with this request.'
    });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.fallback, true);
    assert.equal(badJson.reason, 'invalid_output');
    assert.equal(cache.size(), 0);

    const stale = await rerankChronicleShortlistWithLlm({
        chatId: 'chat_fb',
        queryText: '测试过期视角',
        shortlist,
        summaryApi: LLM_API,
        isCurrent: () => false,
        generateSummaryFn: async () => scorePromptIds('')
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.fallback, true);
    assert.equal(stale.reason, 'stale');

    // External signal abort MUST throw AbortError (consistent with recall_reranker.js)
    const ac = new AbortController();
    const abortedJob = rerankChronicleShortlistWithLlm({
        chatId: 'chat_fb',
        queryText: '测试外部取消',
        shortlist,
        summaryApi: LLM_API,
        signal: ac.signal,
        timeoutMs: 5000,
        generateSummaryFn: () => new Promise(() => {})
    });
    setTimeout(() => ac.abort(), 25);
    await assert.rejects(abortedJob, err => err?.name === 'AbortError');
});

// =========================================================================
// Task C: rerank_turn.js chronicleCallback wiring
// =========================================================================

async function bootRerankHost() {
    const h = await bootHarness({
        chat: [{ name: '林舟', is_user: true, mes: '检查旧码头的木箱暗扣。' }],
        chatId: 'chat_turn_403'
    });
    const e = h.idxSandbox;
    Object.assign(e, {
        setTimeout,
        clearTimeout,
        AbortController,
        structuredClone,
        rerankChronicleShortlistWithLlm
    });
    const settings = Object.assign(e.getSettings(), {
        enabled: true,
        llmRerank: false,
        llmRerankSmart: false,
        llmRerankTimeoutMs: 5000,
        analysisApi: { ...LLM_API },
        summaryApi: { mode: 'tavern' },
        rerankApi: { mode: 'rerank-api', baseUrl: '', model: '' },
        nativeChronicle: { enabled: true, llmRerank: true }
    });
    return { ...h, e, settings };
}

test('Task C1: createRerankTurn enables chronicleCallback independently when llmRerank=false and formats note()', async () => {
    const h = await bootRerankHost();
    const shortlist = [makeShortlistItem(2), makeShortlistItem(7), makeShortlistItem(11)];
    let llmCalls = 0;
    h.e.generateSummary = async (_cfg, req) => {
        llmCalls++;
        return scorePromptIds(req.prompt, (_id, i) => 3 - i * 0.5);
    };

    const turn1 = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 20,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        assert.equal(turn1.callback, null, 'fact callback must stay null when llmRerank=false');
        assert.equal(typeof turn1.chronicleCallback, 'function');
        const res1 = await turn1.chronicleCallback({
            queryText: '旧码头木箱里的暗扣是什么？',
            querySegments: { currentText: '旧码头木箱里的暗扣是什么？', recentTexts: [] },
            activeLabel: '沈星',
            shortlist,
            maxSelect: 10,
            isAuthorized: () => true
        });
        assert.equal(res1.ok, true);
        assert.equal(res1.scoresByFloor.get(2), 3);
        assert.equal(res1.scoresByFloor.get(7), 2.5);
        assert.equal(res1.scoresByFloor.get(11), 2);
        assert.equal(llmCalls, 1);
        assert.match(turn1.note(), /纪要精排 [\d.]+ 秒，提交 3 条，缓存 0 次/);
    } finally {
        turn1.release();
    }

    // Second turn hits LRU cache
    const turn2 = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 20,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        const res2 = await turn2.chronicleCallback({
            queryText: '旧码头木箱里的暗扣是什么？',
            querySegments: { currentText: '旧码头木箱里的暗扣是什么？', recentTexts: [] },
            activeLabel: '沈星',
            shortlist,
            maxSelect: 10,
            isAuthorized: () => true
        });
        assert.equal(res2.ok, true);
        assert.equal(res2.cached, true);
        assert.equal(llmCalls, 1, 'second turn should reuse rerankLruCache');
        assert.match(turn2.note(), /纪要精排 [\d.]+ 秒，提交 0 条，缓存 1 次/);
    } finally {
        turn2.release();
    }

    // Dedicated rerank-api provider works cleanly for chronicleCallback even when analysisApi is tavern
    h.settings.analysisApi = { mode: 'tavern' };
    h.settings.rerankApi = { ...RERANK_API, savedApiKey: 'rk-test' };
    let rerankDocCalls = 0;
    h.e.rerankDocuments = async (_cfg, req) => {
        rerankDocCalls++;
        assert.equal(req.documents.length, 3);
        return [
            { index: 0, score: 0.8 },
            { index: 1, score: 0.4 },
            { index: 2, score: 0.1 }
        ];
    };
    const turnRerankApi = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 21,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        assert.equal(typeof turnRerankApi.chronicleCallback, 'function');
        const rr = await turnRerankApi.chronicleCallback({
            queryText: '旧码头木箱里的暗扣是什么？',
            activeLabel: '沈星',
            shortlist,
            maxSelect: 10,
            isAuthorized: () => true
        });
        assert.equal(rr.ok, true);
        assert.equal(rerankDocCalls, 1);
        assert.equal(rr.scoresByFloor.get(2), 2.4);
        assert.equal(rr.scoresByFloor.get(7), 1.2);
        assert.equal(rr.scoresByFloor.get(11), 0.3);
    } finally {
        turnRerankApi.release();
    }
});

test('Task C2: disabled flags and unavailable provider return clean null callbacks and informative notes', async () => {
    const h = await bootRerankHost();

    // Neither enabled -> both null, empty note
    h.settings.llmRerank = false;
    h.settings.nativeChronicle = { enabled: true, llmRerank: false };
    const offBoth = h.e.createRerankTurn({
        chatId: h.ctx.chatId, epoch: 0, settings: h.settings, context: h.ctx,
        background: false, isCurrent: () => true, maxPromptChars: 3200
    });
    assert.equal(offBoth.callback, null);
    assert.equal(offBoth.chronicleCallback, null);
    assert.equal(offBoth.note(), '');
    offBoth.release();

    // nativeChronicle.enabled === false disables chronicleCallback even if llmRerank is true
    h.settings.nativeChronicle = { enabled: false, llmRerank: true };
    const offNc = h.e.createRerankTurn({
        chatId: h.ctx.chatId, epoch: 0, settings: h.settings, context: h.ctx,
        background: false, isCurrent: () => true, maxPromptChars: 3200
    });
    assert.equal(offNc.callback, null);
    assert.equal(offNc.chronicleCallback, null);
    assert.equal(offNc.note(), '');
    offNc.release();

    // Background busy
    h.settings.nativeChronicle = { enabled: true, llmRerank: true };
    const bgTurn = h.e.createRerankTurn({
        chatId: h.ctx.chatId, epoch: 0, settings: h.settings, context: h.ctx,
        background: true, isCurrent: () => true, maxPromptChars: 3200
    });
    assert.equal(bgTurn.chronicleCallback, null);
    assert.match(bgTurn.note(), /后台任务进行中/);
    bgTurn.release();

    // Missing / tavern provider
    h.settings.analysisApi = { mode: 'tavern' };
    h.settings.summaryApi = { mode: 'tavern' };
    const tavernTurn = h.e.createRerankTurn({
        chatId: h.ctx.chatId, epoch: 0, settings: h.settings, context: h.ctx,
        background: false, isCurrent: () => true, maxPromptChars: 3200
    });
    assert.equal(tavernTurn.chronicleCallback, null);
    assert.match(tavernTurn.note(), /配置精排模型.*沿用本地排序/);
    tavernTurn.release();
});

test('Task C3: fact rerank timeout does NOT starve chronicleCallback, and note() includes both', async () => {
    const h = await bootRerankHost();
    h.settings.llmRerank = true;
    h.settings.llmRerankTimeoutMs = 250;
    h.settings.nativeChronicle = { enabled: true, llmRerank: true };

    let callIdx = 0;
    h.e.generateSummary = async (_cfg, req) => {
        callIdx++;
        if (callIdx === 1) {
            // Fact rerank hangs past 250ms budget
            return new Promise(() => {});
        }
        // Chronicle rerank responds cleanly in 40ms
        await wait(40);
        assert.ok(req.timeoutMs >= 2000, `chronicle rerank must get non-starving allowance (>=2500ms), got ${req.timeoutMs}ms`);
        return scorePromptIds(req.prompt, () => 2.7);
    };

    const turn = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 30,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        assert.equal(typeof turn.callback, 'function');
        assert.equal(typeof turn.chronicleCallback, 'function');

        const factRes = await turn.callback({
            npcId: '沈星',
            queryText: '测试不饿死纪要精排',
            topK: 2,
            isAuthorized: () => true,
            localIds: ['a', 'b'],
            candidates: [
                { factId: 'a', effectiveText: '线索A' },
                { factId: 'b', effectiveText: '线索B' }
            ]
        });
        assert.equal(factRes.fallback, true);

        const chrRes = await turn.chronicleCallback({
            queryText: '测试不饿死纪要精排',
            activeLabel: '沈星',
            shortlist: [makeShortlistItem(4), makeShortlistItem(8)],
            maxSelect: 10,
            isAuthorized: () => true
        });
        assert.equal(chrRes.ok, true, 'chronicleCallback must succeed even after fact rerank timed out');
        assert.equal(chrRes.scoresByFloor.get(4), 2.7);
        const note = turn.note();
        assert.match(note, /精排超时/);
        assert.match(note, /纪要精排 [\d.]+ 秒，提交 2 条，缓存 0 次/);
    } finally {
        turn.release();
    }
});

test('Task C4: chronicleCallback logs api_failed with title 纪要精排 on error/timeout, and respects host abort without false error', async () => {
    const h = await bootRerankHost();

    // 1) Provider 502 error records api_failed with title '纪要精排'
    h.e.generateSummary = async () => {
        throw Object.assign(new Error('upstream 502'), { status: 502 });
    };
    const turnErr = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 40,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        const res = await turnErr.chronicleCallback({
            queryText: '检查报错诊断',
            activeLabel: '沈星',
            shortlist: [makeShortlistItem(1)],
            maxSelect: 10,
            isAuthorized: () => true
        });
        assert.equal(res.ok, false);
        assert.equal(res.fallback, true);
        assert.match(turnErr.note(), /纪要精排接口失败/);
        const ops = h.wandActions.getLogs().entries.filter(x => x.opType === 'api_failed' && x.title === '纪要精排');
        assert.ok(ops.length >= 1, 'should record api_failed op with title 纪要精排');
    } finally {
        turnErr.release();
    }

    // 2) Chronicle timeout records api_failed with title '纪要精排' and falls back cleanly
    h.e.generateSummary = () => new Promise(() => {});
    const turnTimeout = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 41,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        const t0 = performance.now();
        const res = await turnTimeout.chronicleCallback({
            queryText: '检查超时诊断',
            activeLabel: '沈星',
            shortlist: [makeShortlistItem(3)],
            maxSelect: 10,
            isAuthorized: () => true,
            timeoutMs: 220
        });
        assert.ok(performance.now() - t0 < 1000, 'timeout fallback must complete quickly');
        assert.equal(res.ok, false);
        assert.equal(res.fallback, true);
        assert.match(turnTimeout.note(), /纪要精排超时/);
        const timeoutOps = h.wandActions.getLogs().entries.filter(x => x.opType === 'api_failed' && x.title === '纪要精排' && /超时/.test(x.summary || ''));
        assert.ok(timeoutOps.length >= 1, 'should record timeout api_failed op with title 纪要精排');
    } finally {
        turnTimeout.release();
    }

    // 3) Host abort cancels in-flight chronicle request immediately without logging a new api_failed op
    const beforeOpCount = h.wandActions.getLogs().entries.filter(x => x.opType === 'api_failed' && x.title === '纪要精排').length;
    const started = Promise.withResolvers();
    let capturedSignal = null;
    h.e.generateSummary = async (_cfg, req) => {
        capturedSignal = req.signal;
        started.resolve();
        return new Promise(() => {});
    };
    const turnAbort = h.e.createRerankTurn({
        chatId: h.ctx.chatId,
        epoch: 0,
        floor: 42,
        settings: h.settings,
        context: h.ctx,
        background: false,
        isCurrent: () => true,
        maxPromptChars: 3200
    });
    try {
        const job = turnAbort.chronicleCallback({
            queryText: '检查宿主中断',
            activeLabel: '沈星',
            shortlist: [makeShortlistItem(6)],
            maxSelect: 10,
            isAuthorized: () => true
        });
        await started.promise;
        h.e.abortActiveRerank();
        const res = await job;
        assert.equal(capturedSignal?.aborted, true, 'host abort must propagate immediately to downstream signal');
        assert.equal(res.fallback, true);
        const afterOpCount = h.wandActions.getLogs().entries.filter(x => x.opType === 'api_failed' && x.title === '纪要精排').length;
        assert.equal(afterOpCount, beforeOpCount, 'host abort must NOT record spurious api_failed op');
    } finally {
        turnAbort.release();
    }
});
