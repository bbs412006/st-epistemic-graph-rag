import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { floorStamp } from '../floor_source.js';
import { reconcileRejectedPairs } from '../floor_evidence.js';
import { profileCandidates } from '../profile_review.js';
import * as lore from '../lore_profile_sync.js';

const tick = () => new Promise(r => setTimeout(r, 15));
const row = (mes, swipe = 0, name = '雾港故事') => ({ is_user: false, name, mes, swipe_id: swipe });
const userRow = (mes = '继续。', name = '林舟') => ({ is_user: true, name, mes, swipe_id: 0 });

async function bootLive({ chatId = 'review-pending', mode = 'hybrid', response, book = [], extraNpcs = [] } = {}) {
    const chat = [userRow()];
    const h = await bootHarness({ chatId, chat, withBridge: false });
    const { ctx, idxSandbox: env, graph, handlers } = h;
    Object.assign(ctx, {
        name1: '林舟', name2: '雾港故事', characterId: 0,
        characters: [{ name: '雾港故事', data: { character_book: { entries: book } } }],
        async saveMetadata() {}, async saveChat() {}
    });
    Object.assign(env.getSettings(), {
        enabled: true, includeTags: 'ta_zh', realtimeBuildMode: mode, autoSeedProfileFromLore: false,
        autoJudgeRecall: false, autoHideCoveredFloors: false, autoCommitments: true,
        vectorApi: { mode: 'disabled' },
        summaryApi: { mode: 'openai-compatible', model: 'test', baseUrl: 'https://invalid.example/v1' }
    });
    const calls = [];
    let handler = response;
    Object.assign(env, lore, {
        LongTermEpistemicGraph: Graph, structuredClone, clearTimeout, refreshMemoryPanel() {},
        async generateSummary(_cfg, req) {
            calls.push(req);
            if (calls.length > 6) throw Error('重复请求');
            const out = await handler?.(calls.length, req);
            return typeof out === 'string' ? out : JSON.stringify(out ?? { noNewFacts: true, facts: [], grants: [] });
        }
    });
    for (const id of extraNpcs) graph.registerNpc(id);
    const drain = async () => {
        for (let i = 0; i < 24; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', env);
            await chain;
            await tick();
            const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', env);
            if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', env)) return;
        }
        assert.fail('静默队列未收敛');
    };
    const receive = async (text, delta, swipe = 0) => {
        if (text != null) {
            chat[1] = row('<ta_zh>' + text + '</ta_zh>' + (delta ? '<ta_graph_delta>' + JSON.stringify(delta) + '</ta_graph_delta>' : ''), swipe);
        }
        await handlers.get('message_received')(1, 'normal');
        await handlers.get('generation_ended')();
        await drain();
    };
    return { ...h, env, chat, receive, drain, calls, setHandler(fn) { handler = fn; } };
}

test('reconcileRejectedPairs 清理已授权、已删除、已撤权与明确误授的拒授记录，并保留未持有事实的证据告警', async () => {
    const g = new Graph();
    for (const id of ['沈星', '顾寒', '陈岚', '周衡']) g.registerNpc(id);
    await g.ingestEvent({
        event: { id: 'evt_1', messageId: 1, participants: ['沈星', '顾寒', '陈岚'] },
        facts: [
            { id: 'f_held', content: '沈星悄悄把铜钥匙藏进砖缝。', isSecret: true, evidenceIssue: true },
            { id: 'f_zero', content: '陈岚悄悄锁上了暗门。', isSecret: true, evidenceIssue: true },
            { id: 'f_del', content: '沈星收起了便条。', evidenceIssue: true }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_held', sourceType: 'ACTOR' }]
    });
    const ev = g.events.get('evt_1');
    g.facts.get('f_held').evidenceIssue = true;
    g.facts.get('f_zero').evidenceIssue = true;
    g.facts.get('f_del').evidenceIssue = true;
    ev.rejectedPairs = [
        { npcId: '顾寒', factId: 'f_held' }, // 明确未目击
        { npcId: '周衡', factId: 'f_held' }, // 原文未提及
        { npcId: '陈岚', factId: 'f_zero' }, // 0 持有者，不能因误授被清理
        { npcId: '顾寒', factId: 'f_del' }   // 事实已删除
    ];
    ev.refusedGrantCount = 4;

    // 删除事实会即时清理对应 rejectedPairs
    g.removeFact('f_del');
    assert.equal(ev.rejectedPairs.length, 3);
    assert.equal(ev.refusedGrantCount, 3);

    const prose = '沈星悄悄把铜钥匙藏进砖缝。顾寒没有看见沈星悄悄把铜钥匙藏进砖缝。陈岚悄悄锁上了暗门。';
    const cleared = reconcileRejectedPairs(g, ev, { prose, floor: 1, pruneDenied: true });
    assert.equal(cleared, 2);
    assert.deepEqual(ev.rejectedPairs, [{ npcId: '陈岚', factId: 'f_zero' }]);
    assert.equal(ev.refusedGrantCount, 1);
    assert.equal(g.facts.get('f_held').evidenceIssue, undefined);
    assert.equal(g.facts.get('f_zero').evidenceIssue, true);

    // 已有边被作者撤权后，对应 rejectedPairs 被清理；若事实落为 0 持有者，仍保留 evidenceIssue 与缺口
    g.grantManualKnowledge('陈岚', 'f_zero', { sourceType: 'ACTOR', learnedAtMsg: 1 });
    ev.rejectedPairs = [{ npcId: '陈岚', factId: 'f_zero' }];
    ev.refusedGrantCount = 1;
    g.facts.get('f_zero').evidenceIssue = true;
    assert.equal(g.revokeKnowledge('陈岚', 'f_zero'), true);
    assert.equal(ev.rejectedPairs, undefined);
    assert.equal(ev.refusedGrantCount, undefined);
    assert.equal(g.facts.get('f_zero').evidenceIssue, true);
    assert.equal(g.floorEvidence(1).gap, true);
});

test('局部补缺修完真缺口时顺带夹带无关误授仍能结清；但补出无持有者新事实时必须保持待补', async () => {
    const a = '沈星', b = '顾寒';
    const secret = '沈星悄悄把铜钥匙藏进砖缝。';
    const f1 = { id: 'turn_1_key', content: secret, isSecret: true, entities: [a] };

    // 场景 A：补缺正确授予沈星，同时多吐一条无关的顾寒误授
    const h1 = await bootLive({
        chatId: 'repair-noise-ok',
        extraNpcs: [a, b],
        response: () => ({
            present: [a],
            grants: [
                { npcId: a, factId: 'turn_1_key', sourceType: 'ACTOR', quote: secret },
                { npcId: b, factId: 'turn_1_key', sourceType: 'WITNESS', quote: secret }
            ]
        })
    });
    await h1.receive(secret, { present: [a, b], trackedNpcs: [a, b], facts: [f1], grants: [] });
    assert.equal(h1.calls.length, 1);
    assert.equal(h1.graph.hasFactHolderAtFloor('turn_1_key'), true);
    assert.equal(h1.graph.knowledgeAt(b, 'turn_1_key'), null);
    const ev1 = h1.graph.events.get('evt_msg_1');
    assert.equal(ev1.reviewPending, undefined);
    assert.equal(h1.graph.coveredFloors.has(1), true);
    assert.equal(h1.env.window.__haroMemory__.canArchiveBatch(h1.ctx.chatId, [1]), true);

    // 场景 B：补缺新增一条事实，但其唯一授权被拒 -> 必须继续挂起且不恢复覆盖
    const missed = '顾寒在柜台前签署了航运协议。';
    const h2 = await bootLive({
        chatId: 'repair-unheld-stays',
        extraNpcs: [a, b],
        response: () => ({
            present: [a, b],
            facts: [{ id: 'new_f', content: missed, quote: missed, entities: [b] }],
            grants: [{ npcId: a, factId: 'new_f', sourceType: 'WITNESS', quote: '沈星不在场' }]
        })
    });
    await h2.receive('沈星收起了灯笼。' + missed, {
        present: [a, b], trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_done', content: '沈星收起了灯笼。', entities: [a] }],
        grants: [{ npcId: a, factId: 'turn_1_done', sourceType: 'ACTOR', quote: '沈星收起了灯笼。' }]
    });
    assert.equal(h2.calls.length, 1);
    const ev2 = h2.graph.events.get('evt_msg_1');
    assert.equal(ev2.reviewPending, true);
    assert.equal(h2.graph.coveredFloors.has(1), false);
    assert.equal(h2.env.window.__haroMemory__.canArchiveBatch(h2.ctx.chatId, [1]), false);
});

test('非线索事实的 rejectedPairs 在局部补缺授予后同步清理 rejectedPairs、refusedGrantCount 与 evidenceIssue', async () => {
    const a = '沈星', b = '陈岚', c = '周衡';
    const prose = '沈星把账本交给陈岚。周衡没有看见沈星把账本交给陈岚。';
    const h = await bootLive({
        chatId: 'repair-rejected-pairs',
        extraNpcs: [a, b, c],
        response: () => ({
            present: [a, b, c],
            grants: [{ npcId: b, factId: 'turn_1_f1', sourceType: 'ACTOR', quote: '沈星把账本交给陈岚。' }]
        })
    });
    await h.receive(prose, {
        present: [a, b, c], trackedNpcs: [a, b, c],
        facts: [{ id: 'turn_1_f1', content: '沈星把账本交给陈岚。', entities: [a, b] }],
        grants: [
            { npcId: a, factId: 'turn_1_f1', sourceType: 'ACTOR', quote: '沈星把账本交给陈岚。' },
            { npcId: b, factId: 'turn_1_f1', sourceType: 'WITNESS', quote: '不存在的改写引文' },
            { npcId: c, factId: 'turn_1_f1', sourceType: 'WITNESS', quote: '周衡没有看见沈星把账本交给陈岚。' }
        ]
    });
    const ev = h.graph.events.get('evt_msg_1');
    const fact = h.graph.facts.get('turn_1_f1');
    assert.equal(h.graph.knowledgeAt(b, 'turn_1_f1')?.sourceType, 'ACTOR');
    assert.equal(h.graph.knowledgeAt(c, 'turn_1_f1'), null);
    assert.equal(ev.rejectedPairs, undefined);
    assert.equal(ev.refusedGrantCount, undefined);
    assert.equal(ev.reviewPending, undefined);
    assert.equal(fact.evidenceIssue, undefined);
    assert.equal(h.graph.coveredFloors.has(1), true);
    assert.equal(h.env.window.__haroMemory__.canArchiveBatch(h.ctx.chatId, [1]), true);
});

test('整楼干净智能补缺可结清实时阶段残留的旁观者误授 rejectedPairs 与 reviewPending，且不再重复规划', async () => {
    const a = '林晚', b = '陈岚';
    const prose = '林晚把密信藏进了暗格。陈岚站在窗边看着外面的雨。';
    const h = await bootLive({
        chatId: 'backfill-clears-live-overgrant',
        extraNpcs: [a, b],
        response: () => ({
            items: [{
                source: 0,
                participants: [a, b],
                trackedNpcs: [a, b],
                facts: [{ id: 'bf1', content: '林晚把密信藏进了暗格。', quote: '林晚把密信藏进了暗格。', isSecret: true, entities: [a] }],
                grants: [{ npcId: a, factId: 'bf1', sourceType: 'ACTOR', quote: '林晚把密信藏进了暗格。' }]
            }]
        })
    });
    await h.receive(prose, {
        present: [a, b], trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_f1', content: '林晚把密信藏进了暗格。', isSecret: true, entities: [a] }],
        grants: [
            { npcId: a, factId: 'turn_1_f1', sourceType: 'ACTOR', quote: '林晚把密信藏进了暗格。' },
            { npcId: b, factId: 'turn_1_f1', sourceType: 'WITNESS', quote: '陈岚站在窗边看着外面的雨。' }
        ]
    });
    const live = h.graph.events.get('evt_msg_1');
    // 新版实时建图对真引文旁观者越界拦截仅拒写不误标未覆盖；再手工注入旧档残留字段，验证干净补缺能彻底结清旧档
    assert.equal(live.rejectedPairs, undefined);
    assert.equal(live.refusedGrantCount, undefined);
    assert.equal(h.graph.knowledgeAt(b, 'turn_1_f1'), null);
    live.reviewPending = true;
    live.reviewAttempted = true;
    live.incompleteExtraction = true;
    live.coverageComplete = false;
    live.coveredPairFloors = [];
    live.rejectedPairs = [{ npcId: b, factId: 'turn_1_f1' }];
    live.refusedGrantCount = 1;
    h.graph.coveredFloors.delete(1);
    assert.equal(live.rejectedPairs?.length, 1);
    assert.equal(live.refusedGrantCount, 1);
    assert.equal(h.env.window.__haroMemory__.canArchiveBatch(h.ctx.chatId, [1]), false);
    assert.deepEqual([...(await h.wandActions.previewBackfill()).plannedFloors], [1]);

    const callsBefore = h.calls.length;
    await h.wandActions.start('gap');
    const liveAfter = h.graph.events.get('evt_msg_1');
    assert.equal(h.calls.length, callsBefore + 1);
    assert.equal(liveAfter.reviewPending, undefined);
    assert.equal(liveAfter.rejectedPairs, undefined);
    assert.equal(liveAfter.refusedGrantCount, undefined);
    assert.equal(liveAfter.incompleteExtraction, undefined);
    assert.equal(liveAfter.coverageComplete, false);
    assert.equal(h.graph.knowledgeAt(b, 'turn_1_f1'), null);
    assert.equal(h.env.window.__haroMemory__.canArchiveBatch(h.ctx.chatId, [1]), true);
    assert.deepEqual([...(await h.wandActions.previewBackfill()).plannedFloors], []);

    await h.wandActions.start('gap');
    assert.equal(h.calls.length, callsBefore + 1);
});

test('作者手工授权/加约定与静默零缺口重检可结清 reviewPending；撤权 0 持有者秘密绝不放行覆盖', async () => {
    const a = '沈星', b = '陈岚';
    const prose = '沈星把账本交给陈岚。';
    const h = await bootLive({ chatId: 'manual-settle', extraNpcs: [a, b] });
    h.setHandler(() => ({ noNewFacts: true, facts: [], grants: [] }));
    await h.receive(prose, {
        present: [a, b], trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_f1', content: prose, entities: [a, b] }],
        grants: [
            { npcId: a, factId: 'turn_1_f1', sourceType: 'ACTOR', quote: prose },
            { npcId: b, factId: 'turn_1_f1', sourceType: 'WITNESS', quote: '不存在的引文' }
        ]
    });
    const ev = h.graph.events.get('evt_msg_1');
    assert.equal(ev.reviewPending, true);
    assert.equal(ev.rejectedPairs?.length, 1);
    assert.equal(h.graph.coveredFloors.has(1), false);

    // 作者手工授予陈岚 -> 清理 rejectedPairs、evidenceIssue、reviewPending 并恢复覆盖
    assert.equal(await h.wandActions.grantManualKnowledge(b, 'turn_1_f1', { sourceType: 'ACTOR', learnedAtMsg: 1 }), true);
    assert.equal(ev.rejectedPairs, undefined);
    assert.equal(ev.refusedGrantCount, undefined);
    assert.equal(ev.reviewPending, undefined);
    assert.equal(h.graph.facts.get('turn_1_f1').evidenceIssue, undefined);
    assert.equal(h.graph.coveredFloors.has(1), true);
    assert.equal(h.env.window.__haroMemory__.canArchiveBatch(h.ctx.chatId, [1]), true);

    // 场景 2：作者撤掉秘密的唯一持有者边 -> 秘密落为 0 持有者，不得清空 reviewPending 或恢复覆盖
    const secret = '沈星悄悄把铜钥匙藏进砖缝。';
    const h2 = await bootLive({ chatId: 'manual-revoke-zero-holder', extraNpcs: [a, b] });
    h2.setHandler(() => ({ noNewFacts: true, facts: [], grants: [] }));
    await h2.receive(secret, {
        present: [a, b], trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_sec', content: secret, isSecret: true, entities: [a] }],
        grants: [{ npcId: a, factId: 'turn_1_sec', sourceType: 'ACTOR', quote: secret }]
    });
    const ev2 = h2.graph.events.get('evt_msg_1');
    ev2.reviewPending = true;
    h2.graph.facts.get('turn_1_sec').evidenceIssue = true;
    h2.graph.coveredFloors.delete(1);
    ev2.coverageComplete = false;
    assert.equal(await h2.wandActions.revokeNpcFact(a, 'turn_1_sec', 'correct'), true);
    assert.equal(h2.graph.hasFactHolderAtFloor('turn_1_sec'), false);
    assert.equal(h2.graph.facts.get('turn_1_sec').evidenceIssue, true);
    assert.equal(ev2.reviewPending, true);
    assert.equal(h2.graph.coveredFloors.has(1), false);
    assert.equal(h2.env.window.__haroMemory__.canArchiveBatch(h2.ctx.chatId, [1]), false);

    // 场景 3：约定缺口经作者手动添加约定后结清 reviewPending 并恢复覆盖
    const promiseLine = '沈星答应陈岚明早交还铜钥匙。';
    const h4 = await bootLive({ chatId: 'manual-commitment-settle', extraNpcs: [a, b] });
    h4.setHandler(() => ({ noNewFacts: true, facts: [], grants: [] }));
    await h4.receive(promiseLine, {
        present: [a, b], trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_p', content: promiseLine, entities: [a, b] }],
        grants: [
            { npcId: a, factId: 'turn_1_p', sourceType: 'ACTOR', quote: promiseLine },
            { npcId: b, factId: 'turn_1_p', sourceType: 'WITNESS', quote: promiseLine }
        ]
    });
    const ev4 = h4.graph.events.get('evt_msg_1');
    assert.equal(ev4.reviewPending, true);
    assert.equal(h4.graph.coveredFloors.has(1), false);
    const added = await h4.wandActions.addCommitment({
        floor: 1, content: promiseLine, knowers: [a, b], withNpcs: [b], factId: 'turn_1_p'
    });
    assert.ok(added?.id);
    assert.equal(ev4.reviewPending, undefined);
    assert.equal(h4.graph.coveredFloors.has(1), true);

    // 场景 4：静默队列遇到已无缺口的 reviewPending 楼，零模型调用直接结清
    const h3 = await bootLive({ chatId: 'silent-zero-gap-settle', extraNpcs: [a] });
    h3.chat[1] = row('<ta_zh>沈星打开了灯。</ta_zh>');
    const stamp = floorStamp(h3.chat[1]);
    const userSt = floorStamp(h3.chat[0]);
    await h3.graph.ingestEvent({
        event: {
            id: 'evt_msg_1', messageId: 1, participants: [a],
            floorStamp: stamp, swipe: 0, userStamp: userSt, userSwipe: 0,
            reviewPending: true, coverageComplete: false
        },
        facts: [{ id: 'turn_1_light', content: '沈星打开了灯。', entities: [a] }],
        epistemicGrants: [{ npcId: a, factId: 'turn_1_light', sourceType: 'ACTOR' }]
    });
    h3.env.enqueueSilentTurnExtraction(h3.ctx.chatId, 1, stamp, h3.env.silentSource(h3.ctx, 1, false), true);
    await h3.drain();
    assert.equal(h3.calls.length, 0);
    assert.equal(h3.graph.events.get('evt_msg_1').reviewPending, undefined);
    assert.equal(h3.graph.coveredFloors.has(1), true);
});

test('世界书补齐首秀专长后同步清理 rejectedPairs、evidenceIssue 与已结清的 reviewPending，但有其他缺口时不误清', async () => {
    const a = '沈星';
    const prose = '沈星察觉茶杯边缘残留着极淡的苦杏仁味。';
    const book = [{ keys: [a], comment: a, content: '姓名：沈星\n身份：法医\n专长：辨毒' }];
    const h = await bootLive({
        chatId: 'lore-ability-settle',
        extraNpcs: [a],
        book,
        response: () => ({ role: '法医', abilities: ['辨毒'] })
    });
    h.chat[1] = row('<ta_zh>' + prose + '</ta_zh>');
    const stamp = floorStamp(h.chat[1]);
    const userSt = floorStamp(h.chat[0]);
    const pendingGrant = { npcId: a, factId: 'turn_1_poison', sourceType: 'WITNESS', quote: prose, noticedCue: '苦杏仁味' };
    await h.graph.ingestEvent({
        event: {
            id: 'evt_msg_1', messageId: 1, participants: [a], floorStamp: stamp, swipe: 0,
            userStamp: userSt, userSwipe: 0, reviewPending: true, coverageComplete: false,
            refusedGrantCount: 1, rejectedPairs: [{ npcId: a, factId: 'turn_1_poison' }]
        },
        facts: [{ id: 'turn_1_poison', content: prose, subtle: true, requiresAbilities: ['辨毒'], entities: [a] }],
        epistemicGrants: []
    });
    h.graph.facts.get('turn_1_poison').evidenceIssue = true;
    const res = await h.env.syncNpcProfileFromLore(h.ctx.chatId, a, {
        floorIndex: 1, expectedStamp: stamp, expectedProse: prose, pendingRefusedGrants: [pendingGrant]
    });
    assert.equal(res.ok, true);
    const ev = h.graph.events.get('evt_msg_1');
    assert.equal(h.graph.knowledgeAt(a, 'turn_1_poison')?.sourceType, 'WITNESS');
    assert.equal(ev.rejectedPairs, undefined);
    assert.equal(ev.refusedGrantCount, undefined);
    assert.equal(ev.reviewPending, undefined);
    assert.equal(h.graph.facts.get('turn_1_poison').evidenceIssue, undefined);
    assert.equal(h.graph.coveredFloors.has(1), true);

    // 反向场景：若同楼还存在另一个未持有秘密，补齐专长后仍不能误清 reviewPending 或恢复覆盖
    const h2 = await bootLive({
        chatId: 'lore-ability-keeps-other-gap',
        extraNpcs: [a],
        book,
        response: () => ({ role: '法医', abilities: ['辨毒'] })
    });
    const mixedProse = prose + '沈星悄悄把铜钥匙藏进砖缝。';
    h2.chat[1] = row('<ta_zh>' + mixedProse + '</ta_zh>');
    const stamp2 = floorStamp(h2.chat[1]);
    await h2.graph.ingestEvent({
        event: {
            id: 'evt_msg_1', messageId: 1, participants: [a], floorStamp: stamp2, swipe: 0,
            userStamp: userSt, userSwipe: 0, reviewPending: true, coverageComplete: false,
            refusedGrantCount: 1, rejectedPairs: [{ npcId: a, factId: 'turn_1_poison' }]
        },
        facts: [
            { id: 'turn_1_poison', content: prose, subtle: true, requiresAbilities: ['辨毒'], evidenceIssue: true, entities: [a] },
            { id: 'turn_1_sec', content: '沈星悄悄把铜钥匙藏进砖缝。', isSecret: true, entities: [a] }
        ],
        epistemicGrants: []
    });
    const res2 = await h2.env.syncNpcProfileFromLore(h2.ctx.chatId, a, {
        floorIndex: 1, expectedStamp: stamp2, expectedProse: mixedProse, pendingRefusedGrants: [pendingGrant]
    });
    assert.equal(res2.ok, true);
    const ev2 = h2.graph.events.get('evt_msg_1');
    assert.equal(h2.graph.knowledgeAt(a, 'turn_1_poison')?.sourceType, 'WITNESS');
    assert.equal(ev2.rejectedPairs, undefined);
    assert.equal(ev2.reviewPending, true);
    assert.equal(h2.graph.coveredFloors.has(1), false);
});

test('未结清的 reviewPending 楼不阻断同楼无关干净角色的档案补齐，同时严格拦截缺口句与证据告警句', async () => {
    const cleanNpc = '顾寒', gapNpc = '林晚', secretNpc = '沈星', issueNpc = '陆青';
    const cleanIntro = '顾寒是北港医院的外科医生。顾寒把一头黑发挽在脑后。';
    const gapLine = '林晚正式升任为副馆长。';
    const secretLine = '沈星悄悄把铜钥匙藏进砖缝。';
    const issueLine = '陆青在北港码头担任调度主管。';
    const prose = cleanIntro + gapLine + secretLine + issueLine;

    const h = await bootLive({
        chatId: 'profile-scope-review-pending',
        extraNpcs: [cleanNpc, gapNpc, secretNpc, issueNpc]
    });
    h.chat[1] = row('<ta_zh>' + prose + '</ta_zh>');
    const stamp = floorStamp(h.chat[1]);
    await h.graph.ingestEvent({
        event: {
            id: 'evt_msg_1', messageId: 1,
            participants: [cleanNpc, gapNpc, secretNpc, issueNpc],
            floorStamp: stamp, swipe: 0,
            reviewPending: true, reviewAttempted: true, coverageComplete: false,
            refusedGrantCount: 1, rejectedPairs: [{ npcId: issueNpc, factId: 'turn_1_issue' }]
        },
        facts: [
            { id: 'turn_1_sec', content: secretLine, isSecret: true, entities: [secretNpc] },
            { id: 'turn_1_issue', content: issueLine, entities: [issueNpc] }
        ],
        epistemicGrants: []
    });
    h.graph.facts.get('turn_1_issue').evidenceIssue = true;

    // 1) profileCandidates：顾寒的干净句入选，缺口句（林晚、沈星）与证据告警句（陆青）被拦截
    const candidates = profileCandidates(h.graph, h.ctx, () => prose);
    const cleanCand = candidates.find(c => c.id === cleanNpc);
    const gapCand = candidates.find(c => c.id === gapNpc);
    const secretCand = candidates.find(c => c.id === secretNpc);
    const issueCand = candidates.find(c => c.id === issueNpc);
    assert.ok(cleanCand?.samples.some(s => s.text.includes('外科医生')));
    assert.ok(cleanCand?.samples.some(s => s.text.includes('黑发')));
    assert.equal(gapCand?.samples.length ?? 0, 0);
    assert.equal(secretCand?.samples.length ?? 0, 0);
    assert.equal(issueCand?.samples.length ?? 0, 0);

    // 2) repairStoryRoles：顾寒的公开职业可补齐，林晚/沈星/陆青均不被写入，且不伪造授权或清除 reviewPending
    const repaired = h.graph.repairStoryRoles(() => prose);
    assert.ok(repaired.profiles >= 1);
    assert.equal(repaired.grants, 0);
    assert.equal(h.graph.getNpcProfile(cleanNpc).role, '北港医院的外科医生');
    assert.equal(h.graph.getNpcProfile(gapNpc).role, '');
    assert.equal(h.graph.getNpcProfile(issueNpc).role, '');
    assert.equal(h.graph.hasFactHolderAtFloor('turn_1_sec'), false);
    assert.equal(h.graph.events.get('evt_msg_1').reviewPending, true);
    assert.equal(h.env.window.__haroMemory__.canArchiveBatch(h.ctx.chatId, [1]), false);
});
