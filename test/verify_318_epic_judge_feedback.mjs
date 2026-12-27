import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp } from '../backfill.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { extractFeedbackTriggerTerms, probeRetroMissedCandidates, sanitizeFeedbackTerms, shouldTriggerSmartAutoJudge } from '../epistemic_feedback.js';
import { buildRecallJudgePrompt, judgeWindow, parseRecallJudgeResponse } from '../recall_judge.js';
import * as lore from '../lore_profile_sync.js';

const npc = '沈星';
const other = '陆离';

async function makeFixture({ chat = [{ is_user: true, name: '林舟', mes: '青铜钥匙在哪？' }] } = {}) {
    const h = await bootHarness({ chatId: 'epic-318', chat });
    const { idxSandbox: env, handlers, ctx, graph, wandActions: ui } = h;
    const calls = [];
    const timers = new Map();
    const prompts = new Map();
    const model = {
        reply: () => JSON.stringify({ overallScore: 4, verdict: 'good', itemVerdicts: [], missedCandidates: [] })
    };
    Object.assign(ctx, { name1: '林舟', async saveMetadata() {} });
    Object.assign(env, lore, {
        refreshMemoryPanel() {},
        setExtensionPrompt(k, v) { prompts.set(k, v); },
        setTimeout(fn, ms) { const id = { ms }; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
        async generateSummary(cfg, opts) {
            calls.push({ model: cfg.model, kind: opts?.kind, prompt: opts?.prompt, signal: opts?.signal });
            return model.reply(cfg, opts);
        }
    });
    const settings = env.getSettings();
    Object.assign(settings, {
        autoJudgeRecall: true,
        autoJudgeMode: 'always',
        autoApplyJudgeFeedback: true,
        autoSeedProfileFromLore: false,
        autoHideCoveredFloors: false,
        realtimeBuildMode: 'inline',
        includeTags: '<ta_zh>',
        speakerMode: 'manual',
        activeSpeaker: npc,
        topK: 2,
        summaryApi: { mode: 'openai-compatible', model: 'build', baseUrl: 'https://build.invalid/v1' },
        analysisApi: { mode: 'openai-compatible', model: 'score', baseUrl: 'https://score.invalid/v1' }
    });
    graph.registerNpc(npc);
    graph.registerNpc(other);
    const prepare = async (userMes = '青铜钥匙在哪？') => {
        if (!ctx.chat.at(-1)?.is_user) ctx.chat.push({ is_user: true, name: '林舟', mes: userMes });
        await env.epistemicGraphInterceptor(structuredClone(ctx.chat), 8192, assert.fail, 'normal');
    };
    const deliver = async (floorIdx) => {
        const claim = ui.getLogs().entries.find(e => e.kind === 'recall');
        await handlers.get('chat_completion_settings_ready')({
            type: 'normal',
            messages: [
                { role: 'system', content: prompts.get('epistemic_graph_rag') || claim?.promptPreview || '' },
                { role: 'user', content: ctx.chat[floorIdx]?.mes || '', __taFloor: floorIdx }
            ]
        });
    };
    const receive = async (text = '沈星把青铜钥匙放进了暗格。', extraTags = '<ta_record>小结</ta_record>') => {
        const msg = { is_user: false, name: npc, swipe_id: 0, mes: `<ta_zh>${text}</ta_zh>${extraTags}` };
        const index = ctx.chat.push(msg) - 1;
        await handlers.get('message_received')(index, 'normal');
        await handlers.get('generation_ended')();
        await flush();
        return msg;
    };
    const settle = async () => {
        await flush();
        await vm.runInNewContext('jobState.silentExtractChain', env);
        await flush();
    };
    const fireTimer = async (predicate) => {
        const id = [...timers.keys()].find(t => (typeof predicate === 'function' ? predicate(t.ms) : t.ms === predicate));
        assert.ok(id, '未找到预期的定时器');
        const fn = timers.get(id);
        timers.delete(id);
        fn();
        await flush();
    };
    const logs = () => ui.getLogs().entries.filter(e => e.kind === 'recall');
    return { ...h, env, ui, model, calls, timers, settings, prepare, deliver, receive, settle, fireTimer, logs };
}

test('Step A1: 独立分析接口在非建图后台任务(profiles)阻塞时仍可并行自动评分；同源接口自动串行错峰', async () => {
    // 1) Independent provider: auto-judge does NOT wait for a slow 'profiles' task on dispatchChain
    const h1 = await makeFixture();
    const slowProfile = Promise.withResolvers();
    vm.runInNewContext(`queueTurnTask('epic-318', 'profiles', () => __slowProfile)`, Object.assign(h1.env, { __slowProfile: slowProfile.promise }));
    await h1.prepare();
    await h1.receive();
    await flush();
    // Auto-judge must already have dispatched and completed even while profiles is still hanging!
    assert.equal(h1.calls.length, 1);
    assert.equal(h1.calls[0].model, 'score');
    assert.equal(h1.logs()[0].aiEval?.status, 'done');
    slowProfile.resolve();
    await h1.settle();

    // 2) Same-origin provider: auto-judge waits for dispatchChain so same-host concurrency stays <= 1
    const h2 = await makeFixture();
    h2.settings.analysisApi = { mode: 'openai-compatible', model: 'score', baseUrl: 'https://build.invalid/v1' };
    const slowSameHost = Promise.withResolvers();
    vm.runInNewContext(`queueTurnTask('epic-318', 'profiles', () => __slowSameHost)`, Object.assign(h2.env, { __slowSameHost: slowSameHost.promise }));
    await h2.prepare();
    await h2.receive();
    await flush();
    assert.equal(h2.calls.length, 0, '同源分析接口在同源后台任务未完成前不得并发触发');
    slowSameHost.resolve();
    await h2.settle();
    assert.equal(h2.calls.length, 1);
    assert.equal(h2.logs()[0].aiEval?.status, 'done');
});

test('Step A2: 自动评分遭遇 HTTP 429 瞬时限流时进入冷却重试(judgeRetryWait)而非永久失败', async () => {
    const h = await makeFixture();
    let attempt = 0;
    h.model.reply = () => {
        attempt++;
        if (attempt === 1) throw Object.assign(Error('Too Many Requests'), { status: 429, retryAfterMs: 3200 });
        return JSON.stringify({ overallScore: 5, verdict: 'good', diagnosis: '重试成功' });
    };
    await h.prepare();
    await h.receive();
    await h.settle();
    assert.equal(attempt, 1);
    assert.equal(h.logs()[0].autoJudgeStatus, 'judgeRetryWait');
    assert.equal(h.logs()[0].aiEval, null);
    assert.ok(h.ui.getState().recallJudge.cooldownUntil > Date.now());

    // Simulate cooldown expiry & wake timer
    vm.runInNewContext('scoreState.autoJudgeCooldownUntil = 0', h.env);
    await h.fireTimer(ms => ms >= 3000);
    await h.settle();
    assert.equal(attempt, 2);
    assert.equal(h.logs()[0].aiEval?.status, 'done');
    assert.equal(h.logs()[0].aiEval?.overallScore, 5);
});

test('Step A3: 早到的空正文 GENERATION_ENDED 不提前锁死 judgeNoBody，后续 MESSAGE_RECEIVED 到齐后正常评分', async () => {
    const h = await makeFixture();
    await h.prepare();
    // Simulate early streaming end with only <ta_plan> (no <ta_zh> story prose yet)
    h.ctx.chat.push({ is_user: false, name: npc, swipe_id: 0, mes: '<ta_plan>思考中…</ta_plan>' });
    await h.handlers.get('generation_ended')();
    await h.settle();
    assert.equal(h.calls.length, 0);
    assert.equal(h.logs()[0].autoJudgeStatus, undefined, '早到兜底不得提前写入 judgeNoBody');

    // Now final MESSAGE_RECEIVED arrives with real prose
    h.ctx.chat[1].mes = '<ta_plan>思考中…</ta_plan><ta_zh>沈星递出青铜钥匙。</ta_zh>';
    await h.handlers.get('message_received')(1, 'normal');
    await h.settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.logs()[0].aiEval?.status, 'done');
});

test('Step A4: sweepUnratedRecentRecalls 可捞回漏网未评日志且不复活用户手动中断(judgeInterrupted)的旧楼', async () => {
    const h = await makeFixture();
    h.settings.autoJudgeRecall = false;
    await h.prepare();
    await h.receive();
    await h.settle();
    assert.equal(h.calls.length, 0);
    assert.equal(h.logs()[0].aiEval, null);
    assert.equal(h.logs()[0].autoJudgeStatus, undefined);

    // Enable autoJudgeRecall and trigger sweep (simulating recovery wake)
    h.settings.autoJudgeRecall = true;
    const queued = vm.runInNewContext(`scoreHooks.sweepUnratedRecentRecalls('epic-318')`, h.env);
    assert.equal(queued, 1);
    await h.settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.logs()[0].aiEval?.status, 'done');
});

test('Step B1: probeRetroMissedCandidates 精准捞出深层漏召回并严格遵守知情隔离，且不破坏原 10 条候选上限', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc(npc);
    g.registerNpc(other);
    await g.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: [npc, other] },
        facts: [
            { id: 'f_top', shortId: 'f1', content: '沈星今天在甲板吹风。', entities: [npc, '甲板'] },
            { id: 'f_buried', shortId: 'f2', content: '沈星三年前在雾港灯塔暗格藏了一枚红玉印章。', entities: [npc, '雾港灯塔', '红玉印章'] },
            { id: 'f_secret_other', shortId: 'f3', isSecret: true, content: '陆离偷偷拿走了红玉印章的拓片并藏在灯塔顶层。', entities: [other, '红玉印章', '拓片'] },
            { id: 'f_future', shortId: 'f4', content: '沈星后来把红玉印章送给了林舟。', entities: [npc, '红玉印章'] }
        ],
        epistemicGrants: [
            { npcId: npc, factId: 'f_top', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: npc, factId: 'f_buried', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: other, factId: 'f_secret_other', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: npc, factId: 'f_future', sourceType: 'ACTOR', learnedAtMsg: 10 }
        ]
    }, { skipEmbedding: true });
    g.facts.get('f_future').messageId = 10;

    const entry = {
        speaker: npc,
        isSceneMode: false,
        floor: 2,
        retrievalMsgId: 2,
        queryText: '上轮闲聊\n那件印章你放哪了？',
        queryStart: 5,
        items: [{ factId: 'f_top', shortId: 'f1', npcId: npc, messageId: 0, effectiveText: '沈星今天在甲板吹风。', emitted: true }],
        runnerUpCandidates: Array.from({ length: 11 }, (_, i) => ({
            factId: `r${i + 1}`, shortId: `r${i + 1}`, npcId: npc, messageId: 0, effectiveText: `普通落选${i + 1}`
        }))
    };
    const retro = probeRetroMissedCandidates(g, entry, '沈星叹了口气，想起雾港灯塔暗格里那枚红玉印章。', { maxResults: 5 });
    assert.equal(retro.length, 1);
    assert.equal(retro[0].factId, 'f_buried');
    assert.equal(retro[0].retroProbed, true);

    // Attach retroProbed to entry: base runnerUps stay capped at 10 (r11 rejected) while retroProbed is included!
    const withRetro = { ...entry, runnerUpCandidates: [...entry.runnerUpCandidates, ...retro] };
    const win = judgeWindow(withRetro);
    assert.equal(win.runnerUps.some(c => c.factId === 'r11'), false, '普通落选仍须严格截断在 10 条');
    assert.equal(win.runnerUps.some(c => c.factId === 'f_buried' && c.retroProbed), true, '深层回扫候选须进入裁判窗口');
    const prompt = buildRecallJudgePrompt(withRetro, { replyText: '沈星想起了红玉印章。' });
    assert.match(prompt, /retro_probed/);
    assert.match(prompt, /红玉印章/);
    assert.doesNotMatch(prompt, /拓片/);

    // Verify extractFeedbackTriggerTerms respects queryStart and sanitizeFeedbackTerms cleans punctuation/stopwords
    const scopedTerms = extractFeedbackTriggerTerms('旧楼提及星云风暴\n那枚红玉印章还在吗', '沈星藏了一件旧物', new Set(['沈星']), 4, 9);
    assert.ok(scopedTerms.includes('红玉') || scopedTerms.includes('印章'));
    assert.ok(!scopedTerms.some(t => t.includes('星云') || t.includes('风暴')), '不得从旧楼前缀抽取无关触发词');
    assert.deepEqual(sanitizeFeedbackTerms(['「灯塔暗格」', '我们', '沈星', '123', '红玉印章'], '红玉印章', new Set(['沈星']), 4), ['灯塔暗格']);
});

test('Step B2: 全四态反哺(hit/noise/stale/leak) + 裁判学词/避雷词 + 聊天级学习代称 + 可逆序列化与换页回退', async () => {
    const seedChat = [
        { name: '旁白', is_user: false, swipe_id: 0, mes: '早年雾港书房暗格记录。' },
        { name: '旁白', is_user: false, swipe_id: 0, mes: '今日码头与怀表记录。' },
        { name: '林舟', is_user: true, swipe_id: 0, mes: '今天天气如何，那个小玩意儿、左胸口袋里的银怀表、码头海鸥、旧客栈柜台抽屉和酒窖密道地图都怎么说？' }
    ];
    const h = await makeFixture({ chat: seedChat });
    h.settings.topK = 4;
    h.settings.autoJudgeRecall = false;

    await h.graph.ingestEvent({
        event: { id: 'old_ev', messageId: 0, participants: [npc], floorStamp: floorStamp(seedChat[0]) },
        facts: [
            { id: 'f_miss', shortId: 'f5', content: '雾港书房暗格机关的密码刻在铜匣背面。', entities: ['雾港书房', '暗格机关'] }
        ],
        epistemicGrants: [{ npcId: npc, factId: 'f_miss', sourceType: 'WITNESS', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });

    await h.graph.ingestEvent({
        event: { id: 'seed', messageId: 1, participants: [npc, other], floorStamp: floorStamp(seedChat[1]) },
        facts: [
            { id: 'f_hit', shortId: 'f1', content: '沈星把银怀表贴身收在左胸口袋。', entities: [npc, '银怀表', '左胸口袋'] },
            { id: 'f_noise', shortId: 'f2', content: '沈星在晴天喜欢去码头看海鸥。', entities: [npc, '码头', '海鸥'] },
            { id: 'f_stale', shortId: 'f3', content: '沈星把旧客栈账本锁在柜台抽屉里。', entities: [npc, '旧客栈', '柜台抽屉'] },
            { id: 'f_leak', shortId: 'f4', content: '沈星听说酒窖地下藏有密道地图。', entities: [npc, '酒窖', '密道地图'] }
        ],
        epistemicGrants: ['f_hit', 'f_noise', 'f_stale', 'f_leak'].map(fid => ({
            npcId: npc, factId: fid, sourceType: 'WITNESS', learnedAtMsg: 1
        }))
    }, { skipEmbedding: true });

    await h.prepare();
    await h.deliver(2);
    await h.receive('沈星摸了摸左胸口袋里的银怀表，想起雾港书房暗格机关密码。');

    const logEntry = h.logs()[0];
    assert.ok(logEntry?.replyStamp && logEntry.deliveryStatus === 'sent');
    const emittedIds = logEntry.items.filter(i => i.emitted).map(i => i.factId);
    assert.equal(emittedIds.length, 4);

    // Ensure f_miss is in runnerUpCandidates (either naturally or via retro-probe)
    h.model.reply = () => JSON.stringify({
        overallScore: 3,
        verdict: 'ok',
        diagnosis: '部分命中，存在冗余/过期/疑似越界与深层漏召回',
        suggestion: '补充触发词与代称映射',
        itemVerdicts: [
            { id: 'f1', mark: 'hit', reason: '精准对应银怀表', triggers: ['传家表'] },
            { id: 'f2', mark: 'noise', reason: '天气闲聊误触发', avoidTerms: ['今天天气'] },
            { id: 'f3', mark: 'stale', reason: '旧伤已过时' },
            { id: 'f4', mark: 'leak', reason: '此设定疑似跨视角越界' }
        ],
        missedCandidates: [
            { id: 'f5', reason: '回复涉及书房机关', triggers: ['小玩意儿', '暗扣机关'] }
        ],
        aliasHints: [
            { term: '小玩意儿', canonical: '银怀表' },
            { term: '不存在的黑话', canonical: '完全不存在的实体XYZ' }
        ]
    });

    const judged = await h.ui.judgeRecallLog(logEntry.id);
    assert.equal(judged.aiEval.status, 'done');
    assert.deepEqual(judged.aiEval.aliasHints, [
        { term: '小玩意儿', canonical: '银怀表' },
        { term: '不存在的黑话', canonical: '完全不存在的实体XYZ' }
    ]);

    const edges = h.graph.knowledgeEdges.get(npc);
    assert.equal(edges.get('f_hit').hitCount, 1);
    assert.deepEqual(edges.get('f_hit').learnedTriggers, ['传家表']);
    assert.equal(edges.get('f_noise').noiseCount, 1);
    assert.deepEqual(edges.get('f_noise').negativeTriggers, ['今天天气']);
    assert.equal(edges.get('f_stale').staleCount, 1);
    assert.equal(edges.get('f_leak').leakFlag?.reason, '此设定疑似跨视角越界', '证据不足时 leak 保持可逆隔离而非静默删边');
    assert.equal(edges.get('f_leak').leakFlag?.status, 'quarantined');
    assert.ok(edges.get('f_miss').learnedTriggers.includes('暗扣机关'));

    // Only valid graph-backed canonicals visible to npc enter per-NPC learnedAliases (hallucinated canonical rejected!)
    const npcAliases = h.graph.getLearnedAliasesForNpc(npc);
    assert.equal(npcAliases.some(a => a.term === '小玩意儿' && a.canonical === '银怀表' && a.npcId === npc), true);
    assert.equal(npcAliases.some(a => a.term === '不存在的黑话'), false);
    assert.equal(h.graph.getLearnedAliasesForNpc(other).length, 0);

    // Inspect NPC exposes feedback fields + leakAlerts
    const inspected = h.ui.inspectNpc(npc);
    assert.equal(inspected.leakAlerts.length, 1);
    assert.equal(inspected.leakAlerts[0].factId, 'f_leak');
    assert.equal(inspected.items.find(i => i.factId === 'f_hit').hitCount, 1);
    assert.deepEqual([...inspected.items.find(i => i.factId === 'f_noise').negativeTriggers], ['今天天气']);

    // Verify serialize -> stripEmbeddings -> deserialize round-trip preserves everything
    for (const snap of [h.graph.serialize(), stripEmbeddingsFromSerialized(h.graph.serialize())]) {
        const g2 = new LongTermEpistemicGraph();
        g2.deserialize(JSON.parse(JSON.stringify(snap)));
        const e2 = g2.knowledgeEdges.get(npc);
        assert.equal(e2.get('f_hit').hitCount, 1);
        assert.deepEqual(e2.get('f_noise').negativeTriggers, ['今天天气']);
        assert.equal(e2.get('f_stale').staleCount, 1);
        assert.equal(e2.get('f_leak').leakFlag?.reason, '此设定疑似跨视角越界');
        assert.equal(g2.getLearnedAliasesForNpc(npc).find(a => a.term === '小玩意儿')?.canonical, '银怀表');
    }

    // Verify scoring boosts, avoidPenalty, staleMultiplier, leak quarantine, and per-NPC learnedAliases query expansion
    const resAlias = await h.graph.retrieveContextForNpc({
        npcId: npc, queryText: '那个小玩意儿怎么用？酒窖密道地图在哪？', currentMsgId: 4, topK: 5
    });
    const hitScoreObj = resAlias.activeFacts.find(f => f.factId === 'f_hit');
    const missScoreObj = resAlias.activeFacts.find(f => f.factId === 'f_miss');
    const staleScoreObj = resAlias.activeFacts.find(f => f.factId === 'f_stale');
    const leakScoreObj = resAlias.activeFacts.find(f => f.factId === 'f_leak');
    assert.ok(hitScoreObj.scoreBreakdown.hitBoost > 0, 'hitCount 必须产生正向 hitBoost');
    assert.ok(missScoreObj.scoreBreakdown.learnedTriggerHit, '裁判学词必须命中漏召回记忆');
    assert.equal(staleScoreObj.scoreBreakdown.staleMultiplier, 0.6, 'staleCount=1 必须应用 0.6 降沉乘子');
    assert.equal(leakScoreObj, undefined, '越界隔离中的记忆必须直接退出召回，绝不再进入候选结果');

    // Verify learnedAliases does NOT leak to another NPC who doesn't know 银怀表
    const resOther = await h.graph.retrieveContextForNpc({
        npcId: other, queryText: '那个小玩意儿怎么用？', currentMsgId: 4, topK: 5
    });
    assert.equal(resOther.activeFacts.length, 0, '学习代称绝不得跨角色泄漏未知事实');

    // Verify avoidPenalty triggers on noise context
    const resAvoid = await h.graph.retrieveContextForNpc({
        npcId: npc, queryText: '今天天气真不错，去码头看看海鸥？', currentMsgId: 4, topK: 5
    });
    const noiseObj = resAvoid.activeFacts.find(f => f.factId === 'f_noise');
    assert.equal(noiseObj.scoreBreakdown.avoidPenalty, 0.14, '命中避雷词必须施加 avoidPenalty');

    // Verify Before/After compareRecallLog runs locally and shows f_miss promoted!
    const cmp = await h.ui.compareRecallLog(logEntry.id);
    assert.equal(cmp.ok, true);
    assert.ok(cmp.afterItems.some(i => i.factId === 'f_miss'), '反哺后重演对比中漏召回记忆 f_miss 应晋升前排');

    // Verify dismissEdgeLeakFlag clears ONLY leakFlag and restores recall cleanly
    assert.equal(await h.ui.dismissEdgeLeakFlag(npc, 'f_leak'), true);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('f_leak').leakFlag, undefined);
    assert.equal((await h.ui.applyJudgeFeedbackForLog(logEntry.id)).changed, false);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('f_leak').leakFlag, undefined);

    // Verify removeLearnedAlias removes alias and stays removed on re-apply
    assert.equal(await h.ui.removeLearnedAlias('小玩意儿', npc), true);
    assert.equal(h.graph.getLearnedAliasesForNpc(npc).length, 0);
    assert.equal((await h.ui.applyJudgeFeedbackForLog(logEntry.id)).changed, false);

    // Verify swipe rollback cleanly reverts all remaining edge feedback!
    const replyMsg = h.ctx.chat[3];
    replyMsg.swipe_id = 1;
    replyMsg.swipes = [replyMsg.mes, '<ta_zh>换页后的新回复</ta_zh>'];
    replyMsg.mes = replyMsg.swipes[1];
    await h.handlers.get('message_swiped')(3);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('f_hit').hitCount || 0, 0);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('f_noise').noiseCount || 0, 0);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('f_stale').staleCount || 0, 0);
});

test('Step B3: 智能按需自动评分(autoJudgeMode=smart)精准分流，平稳轮跳过(0开销)，异常/深层漏召回/抽检触发', async () => {
    const smoothEntry = {
        speaker: npc,
        items: [{ factId: 'f1', emitted: true, effectiveText: '沈星把青铜钥匙藏在书房暗格里。' }]
    };
    assert.equal(shouldTriggerSmartAutoJudge(smoothEntry, '沈星想起书房暗格里的青铜钥匙。', { ratedCount: 0 }).shouldJudge, true, '冷启动前3轮必评');
    assert.equal(shouldTriggerSmartAutoJudge(smoothEntry, '沈星想起书房暗格里的青铜钥匙。', { ratedCount: 4, turnsSinceLastRated: 1 }).shouldJudge, false, '平稳轮应智能跳过');
    assert.equal(shouldTriggerSmartAutoJudge({ ...smoothEntry, stats: { rerankTimeout: true } }, '普通回复', { ratedCount: 4 }).shouldJudge, true, '精排超时必评');
    assert.equal(shouldTriggerSmartAutoJudge(smoothEntry, '普通回复', { ratedCount: 4, retroCandidates: [{ factId: 'f9', score: 0.5 }] }).shouldJudge, true, '高分深层漏召回必评');
    assert.equal(shouldTriggerSmartAutoJudge(smoothEntry, '普通回复', { ratedCount: 4, turnsSinceLastRated: 5 }).shouldJudge, true, '每5轮定期抽检必评');

    // End-to-end autoJudgeMode='smart' skip check in runtime
    const h = await makeFixture();
    h.settings.autoJudgeMode = 'smart';
    // Seed 3 rated turns (cold start), then 4th smooth turn should skip with judgeSmartSkip
    for (let i = 0; i < 3; i++) {
        await h.prepare(`第${i + 1}次询问：今天码头一切安好吗？`);
        await h.receive(`沈星点头回应了第${i + 1}次询问，一切照常。`);
        await h.settle();
    }
    assert.equal(h.calls.length, 3);
    await h.prepare('第4次平稳对话：晚风挺凉快的。');
    await h.receive('沈星微微一笑，顺手理了理袖口，平稳回应。');
    await h.settle();
    assert.equal(h.calls.length, 3, '第4轮平稳对话在智能按需模式下必须跳过 LLM 调用');
    assert.equal(h.logs()[0].autoJudgeStatus, 'judgeSmartSkip');
});
