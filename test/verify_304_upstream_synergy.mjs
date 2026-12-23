import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import { salvageTruncatedDeltaJson } from '../model_json.js';
import { readTurnDeltas, ingestGraphDelta } from '../graph_ingest.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { decodeBatch, planSources, extractionRules, calendarExtractionRules } from '../backfill.js';
import { extractCompoundTail } from '../recall_candidates.js';
import { buildInlineConsolidationPrompt, parseEpisodeConsolidationResponse } from '../episode_consolidation.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { mergeTurnResponses } from '../turn_chunks.js';
import { applyCommitmentChanges } from '../commitment_extraction.js';
import { missingKnowledge, completePlayerEvidence } from '../grant_review.js';
import { applyTurnPatch } from '../turn_patch.js';
import { buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';

function makeFact(id, content, messageId, extra = {}) {
    return {
        id,
        content,
        messageId,
        entities: [],
        keywords: [],
        timestamp: extra.timestamp ?? `第1天·夜`,
        isSecret: false,
        subtle: false,
        requiresAbilities: [],
        ...extra
    };
}

function makeIngestAdapter() {
    return {
        taPresence: { live: false, patched: false },
        presetCalendar: false,
        autoCommitments: true,
        currentStoryFilter: () => null,
        turnEvidence: (text) => ({ prose: String(text || '') }),
        inlineSignature: () => '',
        proseSignature: () => '',
        canReadRealtimeReply: () => true,
        looksLikeCardTitleLabel: () => false,
        skipEmbedding: true,
        log: () => {}
    };
}

// ----------------------------------------------------------------------------
// 1. 未闭合 <ta_graph_delta> 括号栈截断抢救
// ----------------------------------------------------------------------------
test('1. salvageTruncatedDeltaJson 与 readTurnDeltas 精准抢救被 max_tokens 截断的未闭合 delta', () => {
    const truncated = `她合上木盒，抬头看了沈星一眼。
<ta_graph_delta>
{"present":["沈星","陈默"],"earlierPresent":["林晚"],"storyTime":"第2天·雨夜","location":"钟楼二层","facts":[{"id":"f1","content":"沈星把铜钥匙藏进了钟楼二层的砖缝里。","entities":["沈星","铜钥匙","钟楼"],"keywords":["铜钥匙","砖缝"],"isSecret":true},{"id":"f2","content":"陈默递给沈星一张残缺的海图。","entities":["陈默","沈星","海图"],"keywords":["海图"]}],"grants":[{"npcId":"沈星","factId":"f1","sourceType":"ACTOR","quote":"沈星把铜钥匙藏进了钟楼二层的砖缝里"},{"npcId":"陈默","factId":"f2","sourceType":"ACTOR","quote":"陈默递给沈星一张残缺的海`;

    const salvaged = salvageTruncatedDeltaJson(truncated.slice(truncated.indexOf('{')));
    assert.ok(salvaged, '应通过括号栈抢救出结构化对象');
    assert.deepEqual(salvaged.present, ['沈星', '陈默']);
    assert.deepEqual(salvaged.earlierPresent, ['林晚']);
    assert.equal(salvaged.location, '钟楼二层');
    assert.equal(salvaged.facts.length, 2, '两条完整 fact 必须全部保留');
    assert.equal(salvaged.grants.length, 1, '已闭合的 grant 保留，截断的半条自动舍弃');
    assert.equal(salvaged.grants[0].npcId, '沈星');

    const read = readTurnDeltas(truncated);
    assert.equal(read.partial, true, '截断抢救必须标记 partial=true');
    assert.equal(read.parts.length, 1);
    assert.equal(read.parts[0].salvaged, true);
    assert.equal(read.parts[0].payload.facts.length, 2);
    assert.equal(read.parts[0].payload.grants.length, 1);

    // 闭合但内部截断损坏的 delta 同样支持兜底抢救
    const brokenClosed = `正文。<ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f1","content":"沈星点燃了油灯。"}],"grants":[{"npcId":"沈星","factId":"f1","sourceType":"ACT</ta_graph_delta>`;
    const readBroken = readTurnDeltas(brokenClosed);
    assert.equal(readBroken.partial, true);
    assert.equal(readBroken.parts.length, 1);
    assert.equal(readBroken.parts[0].payload.facts.length, 1);

    // 毫无建图字段的残片不得误救
    assert.equal(salvageTruncatedDeltaJson('{"foo":"bar"'), null);
});

// ----------------------------------------------------------------------------
// 2. 单回合多场景切换（earlierPresent）与远程通讯 ACTOR 放行
// ----------------------------------------------------------------------------
test('2. earlierPresent 切场放行、远程通讯 ACTOR 放行与严格缺席拦截、导入导出保真', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    graph.registerNpc('林晚');
    graph.registerNpc('陈默');
    graph.registerNpc('陆离');
    graph.registerNpc('路人甲');

    const prose = '上半场在码头，林晚把加密电报交给了沈星。随后沈星独自赶到旧书店与陈默会合，陆离打来加密电话告知沈星仓库已被封锁。';
    const payload = {
        present: ['沈星', '陈默'],
        earlierPresent: ['林晚'],
        storyTime: '第2天·夜',
        location: '旧书店',
        facts: [
            { id: 't1_1', content: '林晚在码头把加密电报交给了沈星。', entities: ['林晚', '沈星', '加密电报'], quote: '林晚把加密电报交给了沈星。' },
            { id: 't1_2', content: '陆离致电沈星告知仓库已被封锁。', entities: ['陆离', '沈星', '仓库'], quote: '陆离打来加密电话告知沈星仓库已被封锁。' }
        ],
        grants: [
            { npcId: '林晚', factId: 't1_1', sourceType: 'ACTOR', quote: '林晚把加密电报交给了沈星。' },
            { npcId: '沈星', factId: 't1_1', sourceType: 'ACTOR', quote: '林晚把加密电报交给了沈星。' },
            // 路人甲既不在 present 也不在 earlierPresent，也无远程通讯 -> 必须拦截
            { npcId: '路人甲', factId: 't1_1', sourceType: 'WITNESS', quote: '林晚把加密电报交给了沈星。' },
            // 陆离不在物理现场，但通过电话远程通讯参与 ACTOR -> 必须放行
            { npcId: '陆离', factId: 't1_2', sourceType: 'ACTOR', remote: true, quote: '陆离打来加密电话告知沈星仓库已被封锁。' },
            { npcId: '沈星', factId: 't1_2', sourceType: 'ACTOR', quote: '陆离打来加密电话告知沈星仓库已被封锁。' },
            // 路人甲远程标 WITNESS 且非通讯方 -> 依然拦截
            { npcId: '路人甲', factId: 't1_2', sourceType: 'WITNESS', remote: true, quote: '陆离打来加密电话告知沈星仓库已被封锁。' }
        ]
    };

    const ok = await ingestGraphDelta(payload, 3, graph, { sourceText: prose }, makeIngestAdapter());
    assert.equal(ok, true);
    const ev = graph.events.get('evt_msg_3');
    assert.ok(ev.participants.includes('沈星') && ev.participants.includes('陈默'));
    assert.deepEqual(ev.earlierParticipants, ['林晚'], 'earlierParticipants 应独立落盘，不污染本轮结尾 participants');
    assert.equal(ev.participants.includes('林晚'), false);

    const f1 = [...graph.facts.values()].find(f => f.content.includes('加密电报'));
    const f2 = [...graph.facts.values()].find(f => f.content.includes('仓库已被封锁'));
    assert.ok(graph.knowledgeEdges.get('林晚')?.has(f1.id), 'earlierPresent 角色林晚应获得切场前 ACTOR 授权');
    assert.ok(graph.knowledgeEdges.get('陆离')?.has(f2.id), '远程通讯方陆离应获得 remote ACTOR 授权');
    assert.equal(graph.knowledgeEdges.get('路人甲')?.has(f1.id) || false, false, '不在场且非切场人物严禁误授');
    assert.equal(graph.knowledgeEdges.get('路人甲')?.has(f2.id) || false, false, '非当事人的远程 WITNESS 严禁误授');

    // 导入导出保真 earlierParticipants
    const exported = exportGraphJson(graph);
    const restored = new LongTermEpistemicGraph(null);
    await importGraphJson(exported, restored);
    assert.deepEqual(restored.events.get('evt_msg_3')?.earlierParticipants, ['林晚']);

    // 回填解码也支持 earlierPresent 与 remote ACTOR
    const chat = [{ is_user: false, name: 'Narrator', mes: prose }];
    const [unit] = planSources({ chat }, '', null);
    const [decoded] = decodeBatch(JSON.stringify({ items: [{ source: 0, participants: ['沈星', '陈默'], earlierPresent: ['林晚'], facts: payload.facts, grants: payload.grants }] }), [unit], { chat, graph });
    assert.deepEqual(decoded.event.earlierParticipants, ['林晚']);
    const bfF1 = decoded.facts.find(f => f.content.includes('加密电报'));
    const bfF2 = decoded.facts.find(f => f.content.includes('仓库已被封锁'));
    assert.ok(decoded.epistemicGrants.some(g => g.npcId === '林晚' && g.factId === bfF1.id));
    assert.ok(decoded.epistemicGrants.some(g => g.npcId === '陆离' && g.factId === bfF2.id && g.remote === true));
});

// ----------------------------------------------------------------------------
// 3. 同场景同知情组“大事件折叠（Episode Consolidation）”及全生命周期保护
// ----------------------------------------------------------------------------
test('3. 大事件折叠筛选禁区、可逆拆回、全生命周期自动拆回与 2 次未响应冷却', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    graph.registerNpc('陈默');

    // 第 1~5 楼：旧仓库同场景同知情组 5 条普通原子事实
    for (let fl = 1; fl <= 5; fl++) {
        await graph.ingestEvent({
            event: { id: `e_${fl}`, messageId: fl, participants: ['沈星', '陈默'], location: '旧仓库' },
            facts: [makeFact(`f_${fl}`, `沈星和陈默在旧仓库清点第${fl}排货架并记下箱号 B-0${fl}。`, fl, {
                timestamp: '第1天·夜',
                entities: ['沈星', '陈默', '旧仓库', `B-0${fl}`],
                keywords: [`货架${fl}`, `B-0${fl}`]
            })],
            epistemicGrants: [
                { npcId: '沈星', factId: `f_${fl}`, sourceType: 'ACTOR' },
                { npcId: '陈默', factId: `f_${fl}`, sourceType: 'WITNESS' }
            ]
        }, { skipEmbedding: true });
    }
    // 插入禁区事实：核心记忆 / 未结伏笔 / 失真转述 -> 绝不可纳入折叠候选
    await graph.ingestEvent({
        event: { id: 'e_guard', messageId: 6, participants: ['沈星', '陈默'], location: '旧仓库' },
        facts: [
            makeFact('f_core', '沈星在旧仓库向陈默立誓共进退。', 6, { isCore: true, timestamp: '第1天·夜' }),
            makeFact('f_clue', '旧仓库地板下发现刻着鹰徽的铁环。', 6, { timestamp: '第1天·夜', narrative: { key: '鹰徽铁环', status: 'open', importance: 2 } }),
            makeFact('f_rumor', '有人传说旧仓库半夜有黑影。', 6, { timestamp: '第1天·夜' })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_core', sourceType: 'ACTOR' },
            { npcId: '陈默', factId: 'f_core', sourceType: 'WITNESS' },
            { npcId: '沈星', factId: 'f_clue', sourceType: 'ACTOR' },
            { npcId: '陈默', factId: 'f_clue', sourceType: 'WITNESS' },
            { npcId: '沈星', factId: 'f_rumor', sourceType: 'HEARSAY', sourceNpc: '陈默', distortedContent: '半夜黑影' },
            { npcId: '陈默', factId: 'f_rumor', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    const groups = graph.findPendingConsolidationGroups({ visibleFullFloors: new Set([10, 11, 12]), currentMsgId: 12 });
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].facts.map(f => f.id), ['f_1', 'f_2', 'f_3', 'f_4', 'f_5'], '核心/未结伏笔/失真转述不得进入折叠组');

    const promptXml = buildInlineConsolidationPrompt(groups[0]);
    assert.match(promptXml, /<ta_consolidate_task>/);
    assert.ok(parseEpisodeConsolidationResponse('{"summary":"第1天夜晚两人在旧仓库清点五排货架并登记箱号。","timeRange":"第1天·夜","location":"旧仓库"}'));

    // 执行折叠
    const ep = graph.applyEpisodeConsolidation({
        childIds: ['f_1', 'f_2', 'f_3', 'f_4', 'f_5'],
        summary: '第1天夜晚沈星和陈默在旧仓库系统清点了五排货架并登记了全部箱号。',
        timeRange: '第1天·夜',
        location: '旧仓库',
        createdAtMsgId: 12
    });
    assert.ok(ep?.isEpisode);
    assert.equal(ep.isCore, false, '折叠大事件不可为 core');
    assert.equal(graph.setFactCore(ep.id, true), false, '禁止把折叠大事件置顶为核心记忆');
    for (let fl = 1; fl <= 5; fl++) {
        assert.equal(graph.facts.get(`f_${fl}`).consolidatedInto, ep.id);
    }

    // 导出导入保真折叠状态
    const portable = exportGraphJson(graph);
    const cloned = new LongTermEpistemicGraph(null);
    await importGraphJson(portable, cloned);
    assert.ok(cloned.facts.get(ep.id)?.isEpisode);
    assert.equal(cloned.facts.get('f_1')?.consolidatedInto, ep.id);

    // 撤销其中一条子事实权限 -> 自动拆回大事件，剩余子事实全部恢复独立可见
    cloned.revokeKnowledge('陈默', 'f_3');
    assert.equal(cloned.facts.has(ep.id), false, '子事实权限变动必须自动拆回父大事件');
    assert.ok(!cloned.facts.get('f_1')?.consolidatedInto);

    // 遗忘 / 编辑 / 回滚 均自动拆回
    const cloned2 = new LongTermEpistemicGraph(null);
    await importGraphJson(portable, cloned2);
    cloned2.updateFact('f_2', { content: '沈星在旧仓库修改了第二排货架记录。' });
    assert.equal(cloned2.facts.has(ep.id), false, '编辑子事实正文必须自动拆回');

    const cloned3 = new LongTermEpistemicGraph(null);
    await importGraphJson(portable, cloned3);
    cloned3.rollbackFloor(5);
    assert.equal(cloned3.facts.has(ep.id), false, '回滚子楼层必须自动拆回');
    assert.ok(!cloned3.facts.get('f_1')?.consolidatedInto);

    // 2 次未响应触发冷却并随快照持久化
    const gCool = new LongTermEpistemicGraph(null);
    gCool.deserialize(graph.serialize());
    gCool.unconsolidateEpisode(ep.id);
    const pendingBefore = gCool.findPendingConsolidationGroups({ visibleFullFloors: new Set([12]), currentMsgId: 12 });
    assert.equal(pendingBefore.length, 1);
    const groupKey = pendingBefore[0].key;
    for (const fl of [13, 14]) {
        gCool._lastPromptedConsolidationKey = groupKey;
        await ingestGraphDelta({ present: ['沈星'], facts: [], grants: [], noNewFacts: true }, fl, gCool, { sourceText: '平静无事。' }, makeIngestAdapter());
    }
    assert.ok(gCool.consolidationCooldownKeys.has(groupKey), '连续 2 轮忽略折叠任务后应自动进入冷却');
    assert.equal(gCool.findPendingConsolidationGroups({ visibleFullFloors: new Set([14]), currentMsgId: 14 }).length, 0);
    const snapGraph = new LongTermEpistemicGraph(null);
    snapGraph.deserialize(gCool.serialize());
    assert.ok(snapGraph.consolidationCooldownKeys.has(groupKey), '冷却集合应随快照持久化');
});

// ----------------------------------------------------------------------------
// 4. 相对时间词定向加权（timeBoost）
// ----------------------------------------------------------------------------
test('4. 相对时间词定向加权（昨天/昨晚/前天/今天）生效且不污染闲聊与失真', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    graph.timeAnchor = { baseLabel: '第1天·早', baseFloor: 1, currentLabel: '第5天·晚', currentFloor: 20 };

    const entries = [
        ['f_old', '第1天·早', 1, '沈星清点了门廊的油灯。'],
        ['f_2ago', '第3天·午', 6, '沈星修好了书房的挂钟。'],
        ['f_yest', '第4天·夜', 11, '沈星整理了港口的货单。'],
        ['f_today', '第5天·清晨', 16, '沈星泡了一壶红茶。']
    ];
    for (const [id, ts, fl, content] of entries) {
        await graph.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, participants: ['沈星'], storyTime: ts },
            facts: [makeFact(id, content, fl, { timestamp: ts, entities: ['沈星'] })],
            epistemicGrants: [{ npcId: '沈星', factId: id, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }

    // 查询“昨天晚上到底发生了什么事？”：无字面实体重合，纯靠相对时间定向加权命中第4天·夜！
    const resYest = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '昨天晚上到底发生了什么事？',
        currentMsgId: 20,
        topK: 4
    });
    const yestHit = resYest.activeFacts.find(f => f.factId === 'f_yest');
    assert.ok(yestHit, '“昨天晚上”应定向召回第4天·夜事实');
    assert.ok((yestHit.scoreBreakdown?.timeBoost || 0) >= 0.30, `昨天+昨晚应叠加定向时间加权（实际 ${yestHit.scoreBreakdown?.timeBoost}）`);

    // 查询“前天”命中第3天
    const res2Ago = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '前天下午你做了什么？',
        currentMsgId: 20,
        topK: 4
    });
    const twoAgoHit = res2Ago.activeFacts.find(f => f.factId === 'f_2ago');
    assert.ok(twoAgoHit && (twoAgoHit.scoreBreakdown?.timeBoost || 0) >= 0.24, '“前天”应定向加权第3天事实');

    // 查询“今天”命中第5天
    const resToday = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '今天早些时候你忙了些什么？',
        currentMsgId: 20,
        topK: 4
    });
    const todayHit = resToday.activeFacts.find(f => f.factId === 'f_today');
    assert.ok(todayHit && (todayHit.scoreBreakdown?.timeBoost || 0) >= 0.14, '“今天”应定向加权第5天事实');
});

// ----------------------------------------------------------------------------
// 5. 大事件折叠后的按需精准下钻（单人 + 群像隐私隔离）
// ----------------------------------------------------------------------------
test('5. 折叠大事件按需精准下钻（Drilled Details）兼顾单人渲染、topK 守恒与群像隐私分权', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    graph.registerNpc('陈默');

    const childTexts = [
        ['c1', 1, '沈星和陈默在灯塔底层翻查旧木箱。', ['沈星', '陈默', '灯塔', '木箱'], ['木箱']],
        ['c2', 2, '沈星在夹层里找到一枚刻着 K-8842 编号的青铜怀表。', ['沈星', '陈默', 'K-8842', '青铜怀表'], ['K-8842', '青铜怀表']],
        ['c3', 3, '两人在灯塔记下了潮汐时刻表。', ['沈星', '陈默', '灯塔', '潮汐时刻表'], ['潮汐']],
        ['c4', 4, '两人锁上灯塔铁门离开了现场。', ['沈星', '陈默', '灯塔'], ['铁门']]
    ];
    for (const [id, fl, content, entities, keywords] of childTexts) {
        await graph.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, participants: ['沈星', '陈默'], location: '灯塔' },
            facts: [makeFact(id, content, fl, { timestamp: '第1天·夜', entities, keywords })],
            epistemicGrants: [
                { npcId: '沈星', factId: id, sourceType: 'ACTOR' },
                { npcId: '陈默', factId: id, sourceType: 'WITNESS' }
            ]
        }, { skipEmbedding: true });
    }

    const ep = graph.applyEpisodeConsolidation({
        childIds: ['c1', 'c2', 'c3', 'c4'],
        summary: '第1天夜晚沈星和陈默在灯塔底层搜查旧木箱并核对记录后离开。',
        timeRange: '第1天·夜',
        location: '灯塔',
        createdAtMsgId: 10
    });
    assert.ok(ep);

    // 泛查询：仅召回大事件父总览，不触发无谓下钻
    const broadRes = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '灯塔那晚搜查顺利吗？',
        currentMsgId: 12,
        topK: 4
    });
    const broadEp = broadRes.activeFacts.find(f => f.factId === ep.id);
    assert.ok(broadEp, '大事件父总览应被召回');
    assert.equal(broadRes.activeFacts.some(f => ['c1', 'c2', 'c3', 'c4'].includes(f.factId)), false, '已折叠子事实不应重复挤占主列表');
    assert.equal(broadEp.drilledDetails?.length || 0, 0, '未追问子细节时不盲目下钻');

    // 精准细节查询：命中父总览未提的编号 K-8842 / 青铜怀表 -> 自动挂载 drilledDetails 且非核心总数 <= topK
    const drillRes = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '那个刻着 K-8842 的青铜怀表是在哪找到的？',
        currentMsgId: 12,
        topK: 2
    });
    assert.ok(drillRes.activeFacts.filter(f => !f.isCore).length <= 2, '下钻挂接绝不可突破 topK 上限');
    const drillEp = drillRes.activeFacts.find(f => f.factId === ep.id);
    assert.ok(drillEp?.drilledDetails?.some(d => d.factId === 'c2'), '应精准下钻挂接 c2 子事实');

    const singlePrompt = graph.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: drillRes.activeFacts,
        coreFacts: drillRes.coreFacts,
        historicalFacts: drillRes.historicalFacts,
        maxPromptChars: 2400,
        queryContext: { queryText: '那个刻着 K-8842 的青铜怀表是在哪找到的？', currentMsgId: 12 }
    });
    assert.match(singlePrompt, /↳ \[细节补充 · 第2楼 \| id=f\d+\] .*青铜怀表/);

    // 群像安全校验：人为把陈默对 c2 的边改为失真传闻后，共享大事件绝不可把精确原文泄漏到共知块
    const chenEdge = graph.knowledgeEdges.get('陈默').get('c2');
    chenEdge.sourceType = 'HEARSAY';
    chenEdge.sourceNpc = '路人';
    chenEdge.distortedContent = '听说里面只有一块生锈铁片';
    const scenePrompt = await graph.buildSceneEpistemicPrompt(
        ['沈星', '陈默'],
        12,
        '那个刻着 K-8842 的青铜怀表是在哪找到的？',
        { presentNpcs: ['沈星', '陈默'], topK: 4, maxPromptChars: 3200 }
    );
    assert.ok(scenePrompt.includes('青铜怀表'), '沈星仍应看到青铜怀表细节');
    const sharedIdx = scenePrompt.indexOf('【同场角色共有事实');
    const privShenIdx = scenePrompt.indexOf('<private_memory of="沈星">');
    assert.ok(privShenIdx > -1, '失真分歧的下钻细节必须回落到沈星私有块');
    const sharedSlice = scenePrompt.slice(sharedIdx, privShenIdx > sharedIdx ? privShenIdx : undefined);
    assert.equal(sharedSlice.includes('↳ [细节补充'), false, '陈默存在失真时，共享大事件下严禁渲染该条未对齐细节');
});

// ----------------------------------------------------------------------------
// 6. 复合实体尾词提取（extractCompoundTail）
// ----------------------------------------------------------------------------
test('6. extractCompoundTail 提取复合实体尾词并在词法与 1-Hop 召回中生效', async () => {
    assert.equal(extractCompoundTail('北城区废弃灯塔'), '灯塔');
    assert.equal(extractCompoundTail('林家老宅阁楼'), '阁楼');
    assert.equal(extractCompoundTail('陌生的大叔'), null, '常见停用泛称尾词必须过滤');
    assert.equal(extractCompoundTail('灯塔'), null, '短词不拆尾词');

    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    await graph.ingestEvent({
        event: { id: 'ev_1', messageId: 1, participants: ['沈星'] },
        facts: [makeFact('f_tower', '沈星在北城区废弃灯塔藏了信号弹。', 1, {
            entities: ['沈星', '北城区废弃灯塔', '信号弹'],
            keywords: ['信号弹']
        })],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_tower', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const res = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '那座灯塔里是不是藏过什么东西？',
        currentMsgId: 10,
        topK: 4
    });
    assert.ok(res.activeFacts.some(f => f.factId === 'f_tower'), '仅提及尾词“灯塔”应能召回实体为“北城区废弃灯塔”的事实');
});

// ----------------------------------------------------------------------------
// 7. EmbeddingService 429 自适应降速节流与平滑衰减
// ----------------------------------------------------------------------------
test('7. EmbeddingService 429 保持即时熔断同时启用自适应分片节流，4 批无错后衰减并支持配置重置', async () => {
    const slept = [];
    let callIdx = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
        callIdx++;
        if (callIdx === 1) {
            return { ok: false, status: 429, headers: new Headers({ 'retry-after': '1' }), text: async () => 'rate limit' };
        }
        const body = JSON.parse(init.body);
        return {
            ok: true,
            status: 200,
            json: async () => ({ data: body.input.map((_, i) => ({ index: i, embedding: [1, 0, i * 0.01] })) })
        };
    };
    try {
        const svc = new EmbeddingService({
            config: {
                mode: 'openai-compatible',
                baseUrl: 'https://example.test/v1',
                apiKey: 'test-key',
                model: 'text-embedding-3-small'
            },
            sleep: async (ms) => { slept.push(ms); }
        });

        // 第 1 次遇到 429：即时熔断返回 [null]，同时开启 1200ms 节流步频
        const first = await svc.embedTexts(['第一条']);
        assert.deepEqual(first, [null]);
        assert.equal(svc.rateLimitPaceMs, 1200);

        // 等待冷却到期后执行 2 个分片（18 条 > 16），中间必须触发节流等待
        svc._retryAt = 0;
        svc._lastRequestAt = Date.now();
        const batch1 = await svc.embedTexts(Array.from({ length: 18 }, (_, i) => `文本${i}`));
        assert.equal(batch1?.length, 18);
        assert.ok(slept.some(ms => ms > 0), '429 后跨分片请求应自动降速等待');

        // 累计 4 批连续成功 -> 1200ms 衰减为 600ms
        await svc.embedTexts(['批2']);
        await svc.embedTexts(['批3']);
        await svc.embedTexts(['批4']);
        assert.equal(svc.rateLimitPaceMs, 600, '连续 4 批无 429 应减半节流步频');

        // 再成功 4 批 -> 彻底归零
        for (let i = 0; i < 4; i++) await svc.embedTexts([`恢复${i}`]);
        assert.equal(svc.rateLimitPaceMs, 0, '持续稳定后应自动恢复 0ms 无节流');

        // 再次触发 429 后切换配置 -> 立即清零
        callIdx = 0;
        await svc.embedTexts(['触发429']);
        assert.equal(svc.rateLimitPaceMs, 1200);
        svc.invalidateConfig();
        assert.equal(svc.rateLimitPaceMs, 0, '切换配置必须重置 429 节流状态');
    } finally {
        globalThis.fetch = origFetch;
    }
});

// ----------------------------------------------------------------------------
// 8. 召回提示词去重 + 群像超预算行合并（隐私与回执保真）
// ----------------------------------------------------------------------------
test('8. 单人 perspectiveFor/Footer 去重 & 群像超预算同日同地行合并保真回执且不混并异权', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    graph.registerNpc('陈默');

    // perspectiveFor 不再重复长篇认知边界铁律
    const persp = graph.perspectiveFor('沈星');
    assert.ok(persp.includes('沈星'));
    assert.equal(persp.includes('双界认知边界铁律'), false);

    // 写入 6 条同日同地点共知事实 + 1 条沈星独知事实
    for (let fl = 1; fl <= 6; fl++) {
        await graph.ingestEvent({
            event: { id: `e_s_${fl}`, messageId: fl, participants: ['沈星', '陈默'], location: '海港酒馆', storyTime: '第2天·夜' },
            facts: [makeFact(`sf_${fl}`, `第${fl}轮他们在海港酒馆核对了船运清单第${fl}页并记下编号 S0${fl}。`, fl, {
                timestamp: '第2天·夜',
                entities: ['沈星', '陈默', '海港酒馆', '船运清单']
            })],
            epistemicGrants: [
                { npcId: '沈星', factId: `sf_${fl}`, sourceType: 'ACTOR' },
                { npcId: '陈默', factId: `sf_${fl}`, sourceType: 'WITNESS' }
            ]
        }, { skipEmbedding: true });
    }
    await graph.ingestEvent({
        event: { id: 'e_priv', messageId: 7, participants: ['沈星'], location: '海港酒馆', storyTime: '第2天·夜' },
        facts: [makeFact('pf_1', '沈星暗中把假印章藏进靴筒。', 7, { timestamp: '第2天·夜', isSecret: true, entities: ['沈星', '假印章'] })],
        epistemicGrants: [{ npcId: '沈星', factId: 'pf_1', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 紧预算（760 字符，严格小于原始未合并总长，触发超预算行合并）
    const outInjected = new Map();
    const outMerged = [];
    const prompt = await graph.buildSceneEpistemicPrompt(
        ['沈星', '陈默'],
        10,
        '海港酒馆的船运清单和假印章',
        {
            presentNpcs: ['沈星', '陈默'],
            topK: 8,
            maxPromptChars: 760,
            outInjectedByNpc: outInjected,
            outSceneMerged: outMerged
        }
    );
    assert.ok(prompt.length <= 760, `超预算合并后应严格控制在 maxPromptChars 内（实际 ${prompt.length}）`);
    assert.match(prompt, /海港酒馆 \| 沈星、陈默 共知\].*（id=f\d+）；.*（id=f\d+）/, '超预算时同日同地同权限事实应紧凑合并为单行');
    assert.ok(prompt.includes('<private_memory of="沈星">'), '沈星私有秘密不得混入共知合并行');
    // 合并后的所有成员事实均必须完整记录在 outInjectedByNpc 回执中
    const shenIds = new Set((outInjected.get('沈星') || []).map(x => x.factId));
    assert.ok(shenIds.size >= 3, '合并行内的每一条成员事实都应写入 outInjectedByNpc 回执');
    assert.ok(outMerged.filter(x => x.emitted).length >= 3, 'outSceneMerged 必须把合并行的所有成员标记为 emitted=true');
});

// ----------------------------------------------------------------------------
// 9. 建图提示词统一纯中文、大幅瘦身、hybridLight 轻量模式、主角真名注入与隐私安全的随正文整理任务
// ----------------------------------------------------------------------------
test('9. 建图提示词纯中文瘦身、hybridLight 双轨减负、主角真名注入及观众安全的 <ta_consolidate_task>', async () => {
    const h = await bootHarness({
        chatId: 'synergy-prompt-chat',
        name1: '林舟',
        chat: [
            { is_user: false, name: '沈星', mes: '开场。' },
            { is_user: true, name: '林舟', mes: '我们继续调查吧。' }
        ]
    });
    const env = h.idxSandbox;
    const s = env.getSettings();

    // 1. 完整建图规则：纯中文、相比旧版 ~8,332 字砍掉 >43%（纯规则体砍掉 ~49%）、收进高频字段、支持主角真名、支持关闭 beliefs
    const fullRules = env.buildGraphRulesText(s, false, { protagonistName: '林舟' });
    assert.ok(fullRules.length < 4800, `统一纯中文建图规则（含正文范围说明）应较旧版 ~8332 字砍掉 >43%（实际 ${fullRules.length} 字）`);
    assert.equal(fullRules.includes('After the narrative prose'), false, '不再残留英文长段落混拼');
    for (const key of ['earlierPresent', 'remote', 'profilePatches', 'commitments', 'relations', 'aliases', 'state', '林舟']) {
        assert.ok(fullRules.includes(key), `顶部 Schema 与规则应包含高频字段/主角名: ${key}`);
    }
    assert.equal(env.buildGraphRulesText({ ...s, recallV2: { theoryOfMind: false } }, false).includes('beliefs:['), false);

    // 2. hybridLight 轻量模式：极度精简（纯规则 ~1520 字，含正文范围说明 < 2600 字，较旧版砍掉 ~70%），卸下档案/关系/约定规则负担
    const lightRules = env.buildGraphRulesText(s, false, { hybridLight: true, protagonistName: '林舟' });
    assert.ok(lightRules.length < 2600, `hybridLight 应大幅减负（实际 ${lightRules.length} 字）`);
    assert.ok(lightRules.length < fullRules.length * 0.65);
    assert.equal(lightRules.includes('profilePatches'), false, 'hybridLight 不应让主模型背负 profilePatches 规则');
    assert.equal(lightRules.includes('commitments'), false, 'hybridLight 不应让主模型背负 commitments 规则');
    assert.ok(lightRules.includes('林舟'), 'hybridLight 同样注入主角真名');

    // 3. extractionRules / calendarExtractionRules 纯中文统一瘦身（相比旧版 ~7254 字砍掉 >50%）
    assert.ok(extractionRules.length < 3600, `extractionRules 应大幅精简（实际 ${extractionRules.length} 字）`);
    assert.equal(extractionRules.includes('Extract retrospective memories'), false);
    assert.ok(calendarExtractionRules.includes('earlierPresent'));

    // 4. writing_turn.js 标准分支：关闭三红固定规则缓存以验证标准伴随分支的主角真名、hybridLight 与观众安全 <ta_consolidate_task>
    if (h.taBridgeObj?.modules) h.taBridgeObj.modules.haroMemory = false;
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    h.graph.registerNpc('陈默');
    h.graph.registerNpc('林舟');
    h.ctx.name1 = '林舟';
    h.graph.activePersonaId = '林舟';

    // 给陈默独自造 4 条远离窗口的同地事实（沈星不知情） -> 沈星回合严禁泄漏 <ta_consolidate_task>！
    for (let fl = 1; fl <= 4; fl++) {
        await h.graph.ingestEvent({
            event: { id: `ec_${fl}`, messageId: fl, participants: ['陈默'], location: '地下室', storyTime: '第1天·夜' },
            facts: [makeFact(`cf_${fl}`, `陈默在地下室秘密烧毁了第${fl}份密信。`, fl, { timestamp: '第1天·夜', isSecret: true })],
            epistemicGrants: [{ npcId: '陈默', factId: `cf_${fl}`, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }
    const longChat = Array.from({ length: 26 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: i >= 1 && i <= 4,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 25 ? '我们走吧。' : `第${i}轮对话。`
    }));
    h.ctx.chat = longChat;
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        realtimeBuildMode: 'hybrid',
        summaryApi: { mode: 'profile', profileId: 'sub-api' },
        inlineConsolidateEnabled: true
    });
    await env.epistemicGraphInterceptor(structuredClone(longChat), 8192, () => {}, 'normal');
    const buildForShen = prompts.get('epistemic_graph_rag_build') || '';
    assert.ok(buildForShen.includes('当前主角「林舟」'), '标准伴随模式必须注入当前主角真名');
    assert.ok(buildForShen.includes('本回合已启用后台双轨深度补抽'), 'hybrid + 可用副 API 时自动启用 hybridLight 轻量化伴随规则');
    assert.equal(buildForShen.includes('<ta_consolidate_task>'), false, '陈默独知的秘密整理组严禁泄漏到沈星的回合提示词');

    // 切换到陈默作为发言者 -> 陈默是该组知情者，安全附加 <ta_consolidate_task>
    s.activeSpeaker = '陈默';
    await env.epistemicGraphInterceptor(structuredClone(longChat), 8192, () => {}, 'normal');
    const buildForChen = prompts.get('epistemic_graph_rag_build') || '';
    assert.ok(buildForChen.includes('<ta_consolidate_task>'), '知情者本人的回合应安全下发 <ta_consolidate_task>');
    assert.ok(buildForChen.includes('地下室秘密烧毁'), '整理任务应列出陈默本人已知的待折叠子事实');
});

// ----------------------------------------------------------------------------
// 10. 大事件折叠防泄漏加固：拒绝未下发任务、混合知情组、生成中途撤权与脏摘要夹带私密暗号
// ----------------------------------------------------------------------------
test('10. 大事件折叠加固：严拒未下发折叠、混合知情组、生成中途撤权与脏摘要夹带私密暗号', async () => {
    const seed = async ({ shareSecret = false } = {}) => {
        const g = new LongTermEpistemicGraph(null);
        g.registerNpc('林澈');
        g.registerNpc('苏晴');
        const rows = [
            ['a1', '林澈和苏晴一起走进北港仓库。', false, ['林澈', '苏晴', '北港仓库']],
            ['a2', '林澈和苏晴在木箱夹层发现一枚编号为 H-2836 的珐琅胸针。', false, ['林澈', '苏晴', 'H-2836', '珐琅胸针']],
            ['a3', '两人核对仓库的装运清单。', false, ['林澈', '苏晴', '北港仓库']],
            ['a4', '林澈与苏晴一同从仓库返回渡口。', false, ['林澈', '苏晴', '北港仓库']],
            ['a5', '林澈独自在仓库读到暗号紫鹭731。', true, ['林澈', '北港仓库', '紫鹭731']]
        ];
        for (let i = 0; i < rows.length; i++) {
            const [id, content, isSecret, entities] = rows[i];
            const members = (i === 4 && !shareSecret) ? ['林澈'] : ['林澈', '苏晴'];
            await g.ingestEvent({
                event: { id: `ev_${i + 1}`, messageId: i + 1, participants: members, location: '北港仓库' },
                facts: [makeFact(id, content, i + 1, { entities, keywords: isSecret ? ['紫鹭731'] : ['仓库'], isSecret })],
                epistemicGrants: members.map((npcId, j) => ({ npcId, factId: id, sourceType: j ? 'WITNESS' : 'ACTOR' }))
            }, { skipEmbedding: true });
        }
        return g;
    };

    const cleanSummary = '第1天夜里，林澈和苏晴在北港仓库木箱夹层发现了编号 H-2836 的珐琅胸针，核对装运清单后一同返回渡口。';
    const dirtySummary = cleanSummary + '林澈又独自读到了暗号紫鹭731。';

    // 10a. 未下发 <ta_consolidate_task>（未设置 _lastPromptedConsolidation*）时，主动塞入 consolidations 必须被拒绝
    const gUnsolicited = await seed();
    await ingestGraphDelta({
        present: ['林澈', '苏晴'], facts: [], grants: [], noNewFacts: true,
        consolidations: [{ childIds: ['f1', 'f2', 'f3', 'f4'], summary: cleanSummary, location: '北港仓库', timeRange: '第1天·夜' }]
    }, 15, gUnsolicited, { sourceText: '渡口风平浪静。' }, makeIngestAdapter());
    assert.equal([...gUnsolicited.facts.values()].some(f => f.isEpisode), false, '未下发折叠任务时绝不能接受模型主动塞入的 consolidations');

    // 10b. 混合知情编号（f1..f4 共同 + f5 独知）必须整组原子拒绝，不可静默踢掉 f5 却保留含私密暗号的摘要
    const gMixed = await seed();
    const [mixedGroup] = gMixed.findPendingConsolidationGroups({ currentMsgId: 15 });
    gMixed._lastPromptedConsolidationKey = mixedGroup.key;
    await ingestGraphDelta({
        present: ['林澈', '苏晴'], facts: [], grants: [], noNewFacts: true,
        consolidations: [{ childIds: ['f1', 'f2', 'f3', 'f4', 'f5'], summary: dirtySummary, location: '北港仓库', timeRange: '第1天·夜' }]
    }, 15, gMixed, { sourceText: '渡口风平浪静。' }, makeIngestAdapter());
    assert.equal([...gMixed.facts.values()].some(f => f.isEpisode), false, '混合知情组的折叠请求必须整组原子拒绝');

    // 10c. 即使 childIds 完全干净（仅 f1..f4），摘要夹带私密暗号（紫鹭731）也必须被摘要防泄漏门控拦截
    const gDirtyCleanIds = await seed();
    const [cleanGroup] = gDirtyCleanIds.findPendingConsolidationGroups({ currentMsgId: 15 });
    gDirtyCleanIds._lastPromptedConsolidationKey = cleanGroup.key;
    await ingestGraphDelta({
        present: ['林澈', '苏晴'], facts: [], grants: [], noNewFacts: true,
        consolidations: [{ childIds: ['f1', 'f2', 'f3', 'f4'], summary: dirtySummary, location: '北港仓库', timeRange: '第1天·夜' }]
    }, 15, gDirtyCleanIds, { sourceText: '渡口风平浪静。' }, makeIngestAdapter());
    assert.equal([...gDirtyCleanIds.facts.values()].some(f => f.isEpisode), false, '子项编号干净但摘要夹带未共享私密暗号时必须拦截');

    // 10d. 生成中途撤权（stale）：任务发出时 5 条同组，写入前撤销苏晴对 a5 的知情 -> 必须拒绝写入
    const gStale = await seed({ shareSecret: true });
    const [allGroup] = gStale.findPendingConsolidationGroups({ currentMsgId: 15 });
    gStale._lastPromptedConsolidationKey = allGroup.key;
    gStale.revokeKnowledge('苏晴', 'a5');
    await ingestGraphDelta({
        present: ['林澈', '苏晴'], facts: [], grants: [], noNewFacts: true,
        consolidations: [{ childIds: ['f1', 'f2', 'f3', 'f4', 'f5'], summary: dirtySummary, location: '北港仓库', timeRange: '第1天·夜' }]
    }, 15, gStale, { sourceText: '渡口风平浪静。' }, makeIngestAdapter());
    assert.equal([...gStale.facts.values()].some(f => f.isEpisode), false, '生成途中发生撤权时必须拒绝过期的折叠任务');

    // 10e. 合法同组 + 干净摘要（含所有子项共同知晓的编号 H-2836）正常落库
    const gOk = await seed();
    const [okGroup] = gOk.findPendingConsolidationGroups({ currentMsgId: 15 });
    gOk._lastPromptedConsolidationKey = okGroup.key;
    await ingestGraphDelta({
        present: ['林澈', '苏晴'], facts: [], grants: [], noNewFacts: true,
        consolidations: [{ childIds: ['f1', 'f2', 'f3', 'f4'], summary: cleanSummary, location: '北港仓库', timeRange: '第1天·夜' }]
    }, 15, gOk, { sourceText: '渡口风平浪静。' }, makeIngestAdapter());
    const savedEp = [...gOk.facts.values()].find(f => f.isEpisode);
    assert.ok(savedEp, '合法同组且干净的摘要应正常折叠');
    assert.deepEqual(savedEp.childFactIds, ['a1', 'a2', 'a3', 'a4']);
});

// ----------------------------------------------------------------------------
// 11. 授权提示词去陷阱 + 同句缺名截句安全核验 + 空 facts[].quote 兼容
// ----------------------------------------------------------------------------
test('11. 同句缺名截句安全核验（T03/T08 模式）、拒绝越权截句、授权提示词模板防空授权与空 facts[].quote 容错', async () => {
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('顾河');
    g.registerNpc('苏晴');
    g.registerNpc('林澈');

    // 11a. 同句无冲突主语截句应安全通过（T08 / T03）
    const t08Prose = '顾河独自在仓库发现一张写着“七号柜”的纸条，纸条的来历尚未查明。';
    assert.equal(
        npcGrantVerifier(t08Prose, g)({ npcId: '顾河', sourceType: 'ACTOR', quote: '一张写着“七号柜”的纸条' }, { content: '纸条上写着的字样为“七号柜”。', isSecret: false }),
        '',
        '同句唯一主语顾河的 ACTOR 截句应安全通过核验'
    );
    const t03Prose = '顾河把银色罗盘交给苏晴保管。苏晴接过银色罗盘，所有权仍归顾河。';
    assert.equal(
        npcGrantVerifier(t03Prose, g)({ npcId: '苏晴', sourceType: 'WITNESS', quote: '所有权仍归顾河' }, { content: '银色罗盘所有权仍归顾河。', isSecret: false }),
        '',
        '同句无冲突主语苏晴的非私密续句应安全通过核验'
    );

    // 11b. 越权边界必须继续严格拒绝：跨句、否定/未看见、睡着、他人在中间、跨逗号私密动作、对话内
    assert.ok(npcGrantVerifier('苏晴在客厅喝茶，林澈独自把铜钥匙藏进蓝色花盆。', g)({ npcId: '苏晴', sourceType: 'WITNESS', quote: '林澈独自把铜钥匙藏进蓝色花盆' }, { content: '林澈把铜钥匙藏进蓝色花盆。', isSecret: true }));
    assert.ok(npcGrantVerifier('苏晴没看见林澈把账本递给顾河。', g)({ npcId: '苏晴', sourceType: 'WITNESS', quote: '林澈把账本递给顾河' }, { content: '林澈把账本递给顾河。', isSecret: false }));
    assert.ok(npcGrantVerifier('苏晴进了门。账本放在桌上。', g)({ npcId: '苏晴', sourceType: 'WITNESS', quote: '账本放在桌上' }, { content: '账本放在桌上。', isSecret: false }));
    assert.ok(npcGrantVerifier('林澈说：“去查七号柜的纸条。”', g)({ npcId: '林澈', sourceType: 'WITNESS', quote: '去查七号柜的纸条' }, { content: '去查七号柜的纸条。', isSecret: false }));
    assert.ok(npcGrantVerifier('林澈：我看见苏晴藏起信封。', g)({ npcId: '林澈', sourceType: 'WITNESS', quote: '我看见苏晴藏起信封。' }, { content: '苏晴藏起信封。', isSecret: false }));

    // 11c. 提示词契约：内联 facts[] 不再塞 quote 陷阱；grants[] 使用“角色真名”且不含空可选字段污染；强制授权规则在标准与三红紧凑分支均存在
    const h = await bootHarness({
        chatId: 'grant-prompt-check',
        name1: '沈岚',
        chat: [{ is_user: false, name: '林澈', mes: '开场。' }, { is_user: true, name: '沈岚', mes: '继续。' }]
    });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const fullRules = env.buildGraphRulesText(s, false, { protagonistName: '沈岚' });
    const lightRules = env.buildGraphRulesText(s, false, { hybridLight: true, protagonistName: '沈岚' });
    for (const rules of [fullRules, lightRules]) {
        assert.equal(rules.includes('"quote":"正文原句"'), false, '内联 facts[] 模板不应塞入 quote 陷阱导致改写丢事实');
        assert.ok(rules.includes('"npcId":"角色真名"'), 'grants[] 模板必须给出清晰的“角色真名”占位而非空串');
        assert.equal(rules.includes('"distortedContent":null'), false, 'grants[] 默认模板不应塞入 null 可选字段诱发模型误填');
        assert.ok(rules.includes('严禁把 grants 留空'), '规则必须明确禁止 facts 非空时把 grants 留空');
    }

    // 11d. validateTurnClaims 遇到模型留空的 facts[].quote:"" 时不应误杀事实与授权
    const rawMsg = '林澈在渡口买了一张船票。<ta_graph_delta>{"present":["林澈"],"trackedNpcs":["林澈"],"facts":[{"id":"f1","content":"林澈在渡口买了一张船票。","quote":""}],"grants":[{"npcId":"林澈","factId":"f1","sourceType":"ACTOR","quote":"林澈在渡口买了一张船票。"}]}</ta_graph_delta>';
    const chat = [{ is_user: false, name: '林澈', mes: rawMsg, swipe_id: 0 }];
    const ok = await env.parseAndApplyGraphMarkup(rawMsg, 0, h.graph, { rawChat: chat, report: {} });
    assert.equal(ok, true);
    assert.equal(h.graph.facts.size, 1, '空字符串 facts[].quote 不应误杀事实');
    assert.ok(h.graph.knowledgeAt('林澈', [...h.graph.facts.keys()][0]), '空字符串 facts[].quote 不应连带清空有效授权');
});

// ----------------------------------------------------------------------------
// 12. 约定履约交付对象核验：交付给错误接收者不可核销指向他人的约定
// ----------------------------------------------------------------------------
test('12. 约定履约核验同时校对 origin.content 与 withNpcs 接收对象，交付给他人绝不误核销', async () => {
    const runCase = (targetName, deliverTo) => {
        const g = new LongTermEpistemicGraph(null);
        for (const n of ['林澈', '苏晴', '顾河', '沈岚']) g.registerNpc(n);
        const resolvePerson = name => (g.npcs.has(name) ? name : '');
        const addQuote = '林澈当着苏晴的面向她承诺明天正午在北码头交付白色账本。';
        const added = applyCommitmentChanges(g, [{
            action: 'add',
            content: `林澈承诺明天正午在北码头向${targetName}交付白色账本`,
            knowers: ['林澈', '苏晴'],
            withNpcs: [targetName],
            triggerLocation: '北码头',
            triggerTime: '明天正午',
            triggerItems: ['白色账本'],
            quote: addQuote
        }], { floor: 7, storyTime: '第1天·夜晚', contextNpcs: ['林澈', '苏晴', '沈岚'], resolvePerson, prose: addQuote });
        assert.equal(added, 1);
        const cid = g.listCommitments()[0].id;
        const fulfillQuote = `正午，林澈在北码头把白色账本交给${deliverTo}。${deliverTo}接过白色账本，确认林澈已经履约。`;
        applyCommitmentChanges(g, [{
            action: 'fulfill',
            id: cid,
            content: `林澈在北码头把白色账本交给${deliverTo}`,
            knowers: ['林澈', deliverTo],
            withNpcs: ['林澈', deliverTo],
            triggerItems: ['白色账本'],
            quote: fulfillQuote
        }], { floor: 19, storyTime: '第2天·正午', contextNpcs: ['林澈', deliverTo], resolvePerson, prose: fulfillQuote });
        return g.listCommitments()[0].status;
    };

    assert.equal(runCase('沈岚', '苏晴'), 'open', '原约写明向沈岚交付时，交给苏晴绝不可核销');
    assert.equal(runCase('顾河', '苏晴'), 'open', '原约写明向顾河交付时，交给苏晴绝不可核销');
    assert.equal(runCase('苏晴', '苏晴'), 'fulfilled', '原约对象、引文与实际交付对象一致时应正常核销');
});

// ----------------------------------------------------------------------------
// 13. 老存档回填“矩阵有角色却无角色记忆”全链路修复与反泄漏安全回归
// ----------------------------------------------------------------------------
test('13. 回填模板 participants 占位、NPC 别名/简称、主角统一授权、省略号/跨段代词/无损目击与安全底线', () => {
    // 13a. 回填模板不得再留 participants:[] 空数组陷阱，且长度保持紧凑
    for (const rules of [extractionRules, calendarExtractionRules]) {
        assert.ok(rules.includes('"participants":["本段在场角色真名"]'), '回填模板应给出明确 participants 占位');
        assert.equal(rules.includes('"participants":[]'), false, '回填模板禁止留空数组 participants:[] 误导模型');
        assert.ok(rules.includes('严禁留空数组'), '规则 4 应明确禁止 participants 留空');
        assert.ok(rules.length < 3600, `回填规则长度应保持 < 3600，实际=${rules.length}`);
    }

    // 13b. NPC 别名、分隔符全名简称与统一主角 grants[] 自动补入在场名单
    const g = new LongTermEpistemicGraph(null);
    const prose = '清婉在长廊拦住了艾莉丝，你听见她们提起了旧塔楼的钟声。';
    const chat = [{ is_user: false, name: '旁白', mes: prose, swipe_id: 0 }];
    g.bindPersona({ name1: '沈岚', chat });
    g.registerNpc('林清婉', '林清婉', ['清婉']);
    g.registerNpc('艾莉丝·温莎', '艾莉丝·温莎', []);
    const [unit] = planSources({ chat }, '', null);
    const decoded = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['清婉', '艾莉丝·温莎'],
            trackedNpcs: ['林清婉', '艾莉丝·温莎', '沈岚'],
            facts: [
                { id: 'a', content: '林清婉在长廊拦住了艾莉丝·温莎。', quote: '清婉在长廊拦住了艾莉丝' },
                { id: 'b', content: '沈岚听见她们提起了旧塔楼的钟声。', quote: '你听见她们提起了旧塔楼的钟声。' }
            ],
            grants: [
                { npcId: '清婉', factId: 'a', sourceType: 'ACTOR', quote: '清婉在长廊拦住了艾莉丝' },
                { npcId: '艾莉丝·温莎', factId: 'a', sourceType: 'ACTOR', quote: '清婉在长廊拦住了艾莉丝' },
                { npcId: '沈岚', factId: 'b', sourceType: 'WITNESS', quote: '你听见她们提起了旧塔楼的钟声。' }
            ]
        }]
    }), [unit], { chat, graph: g });

    assert.equal(decoded[0].epistemicGrants.length, 3, 'NPC 别名、分隔符全名简称与统一主角授权均应全部通过');
    assert.deepEqual(
        decoded[0].epistemicGrants.map(x => x.npcId),
        ['林清婉', '艾莉丝·温莎', '沈岚'],
        '别名应归一到规范 NPC ID，主角在 unified grants[] 中应自动补入 participants'
    );
    assert.ok(decoded[0].event.participants.includes('沈岚'), '主角验证通过后应自动补入 participants');

    // 非主角 NPC 在 participants:[] 显式为空时仍必须保持拒绝（守住 verify_240_scope 契约）
    const emptyPart = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: [],
            trackedNpcs: ['林清婉'],
            facts: [{ id: 'a', content: '林清婉在长廊拦住了艾莉丝·温莎。', quote: '清婉在长廊拦住了艾莉丝' }],
            grants: [{ npcId: '林清婉', factId: 'a', sourceType: 'ACTOR', quote: '清婉在长廊拦住了艾莉丝' }]
        }]
    }), [unit], { chat, graph: g });
    assert.equal(emptyPart[0].epistemicGrants.length, 0, '非主角在 participants:[] 时仍须被拒绝');
    assert.ok(emptyPart[0].warnings.some(w => w.includes('not in participants')), '应记录清晰的 not in participants 诊断告警');

    // 13c. 省略号引文自动展开回原文真实跨度：正常放行，企图省略否定词仍被拦截
    const ellProse = '林澈沉默片刻，借着廊灯昏暗的影子，把铜钥匙放进第三块砖后。';
    const vEll = npcGrantVerifier(ellProse, null, ['林澈']);
    assert.equal(
        vEll({ npcId: '林澈', sourceType: 'ACTOR', quote: '林澈沉默片刻……把铜钥匙放进第三块砖后' }, { content: '林澈把铜钥匙放进第三块砖后。', isSecret: true }),
        '',
        '省略中间描写但未改变语义的引文应展开核验并放行'
    );
    const negEllProse = '林澈沉默片刻，最终并没有把铜钥匙放进第三块砖后。';
    const vNegEll = npcGrantVerifier(negEllProse, null, ['林澈']);
    assert.notEqual(
        vNegEll({ npcId: '林澈', sourceType: 'ACTOR', quote: '林澈沉默片刻……把铜钥匙放进第三块砖后' }, { content: '林澈把铜钥匙放进第三块砖后。', isSecret: true }),
        '',
        '安全底线：用省略号跳过“并没有”等否定词必须展开原文后被 contradiction 拦截'
    );

    // 13d. 单主体跨段代词安全放行；遇换人/切场/离场仍严格拦截
    const multiPara = '苏晴推开沉重的木门走了进来，掸掉肩上的雪。\n\n她走到窗边，把那封旧信放到了桌角。';
    const vMulti = npcGrantVerifier(multiPara, null, ['苏晴']);
    assert.equal(
        vMulti({ npcId: '苏晴', sourceType: 'ACTOR', quote: '她走到窗边，把那封旧信放到了桌角。' }, { content: '苏晴把旧信放到桌角。' }),
        '',
        '同场景单主体跨段代词应正确追溯前段主语'
    );
    const multiOther = '苏晴推开门走了进来。林澈随后跟上。\n\n她把那封旧信放到了桌角。';
    const vMultiOther = npcGrantVerifier(multiOther, null, ['苏晴', '林澈']);
    assert.notEqual(
        vMultiOther({ npcId: '苏晴', sourceType: 'ACTOR', quote: '她把那封旧信放到了桌角。' }, { content: '苏晴把旧信放到桌角。' }),
        '',
        '安全底线：中间出现其他角色名时跨段代词禁止猜测归属'
    );
    const multiTimeSkip = '苏晴推开门走了进来。\n\n次日清晨，她把那封旧信放到了桌角。';
    const vMultiSkip = npcGrantVerifier(multiTimeSkip, null, ['苏晴']);
    assert.notEqual(
        vMultiSkip({ npcId: '苏晴', sourceType: 'ACTOR', quote: '她把那封旧信放到了桌角。' }, { content: '苏晴把旧信放到桌角。' }),
        '',
        '安全底线：跨段经过切场/次日时间跳跃时禁止跨段绑定代词'
    );

    // 13e. 隐秘事实目击的无损修饰语压缩 + 瞥见直觉动词放行；错位物件与否定仍拒绝
    const obsProse = '苏晴从门缝瞥见林澈悄悄把那封泛黄的旧信塞进了外套内袋。';
    const vObs = npcGrantVerifier(obsProse, null, ['苏晴', '林澈']);
    assert.equal(
        vObs({ npcId: '苏晴', sourceType: 'WITNESS', quote: obsProse }, { content: '林澈悄悄把旧信塞进外套内袋。', isSecret: true }),
        '',
        '省略“那封泛黄的”修饰语且使用“瞥见”的真实目击应通过 witnessed 校验'
    );
    assert.notEqual(
        vObs({ npcId: '苏晴', sourceType: 'WITNESS', quote: obsProse }, { content: '林澈悄悄把仓库钥匙塞进外套内袋。', isSecret: true }),
        '',
        '安全底线：核心物件不一致的目击必须继续拒绝'
    );

    // 13f. 主角同句第二人称分句承接（正常放行，否定拦截）
    const pProse = '你推开木门，看见桌上放着一封没有署名的火漆信。';
    const vProtag = npcGrantVerifier(pProse, g, ['沈岚']);
    assert.equal(
        vProtag({ npcId: '沈岚', sourceType: 'WITNESS', quote: '看见桌上放着一封没有署名的火漆信。' }, { content: '桌上放着一封没有署名的火漆信。' }),
        '',
        '主角同句第二人称分句应可正常承接主语“你”'
    );
    const pNegProse = '你推开木门，没有看见桌上放着一封没有署名的火漆信。';
    const vProtagNeg = npcGrantVerifier(pNegProse, g, ['沈岚']);
    assert.notEqual(
        vProtagNeg({ npcId: '沈岚', sourceType: 'WITNESS', quote: '看见桌上放着一封没有署名的火漆信。' }, { content: '桌上放着一封没有署名的火漆信。' }),
        '',
        '安全底线：主角前序分句含“没有”否定词时绝不可误授'
    );
});

// ----------------------------------------------------------------------------
// 14. 回填部分成功重试保留新增知情边 + 进度文案暴露可读中文拒因（主因）
// ----------------------------------------------------------------------------
test('14. 回填重试新增有效角色记忆时不再被整体回滚清零，且汇总清晰报告被拒主因', async () => {
    const prose = '林澈推开书房门，把青铜徽章交给苏晴，随后在窗台放下一张纸条。';
    const h = await bootHarness({
        chatId: 'chat-backfill-partial-retain',
        withBridge: false,
        chat: [
            { is_user: false, name: '旁白', mes: prose, swipe_id: 0, extra: {} }
        ]
    });
    const env = h.idxSandbox;
    const s = env.getSettings();
    s.recentWindowSize = 0;
    s.autoHideCoveredFloors = false;
    s.autoSeedProfileFromLore = false;
    s.summaryApi = { mode: 'tavern' };
    s.vectorApi = { mode: 'disabled' };

    let callNum = 0;
    Object.assign(env, {
        refreshMemoryPanel() {},
        async generateSummary() {
            callNum++;
            if (callNum === 1) {
                // 首次回填：模拟旧版模型漏填 participants:[] -> 事实进入矩阵但所有授权被拒（0 角色记忆）
                return JSON.stringify({
                    items: [{
                        source: 0,
                        participants: [],
                        trackedNpcs: ['林澈', '苏晴'],
                        facts: [{ id: 'a', content: '林澈把青铜徽章交给苏晴。', quote: '林澈推开书房门，把青铜徽章交给苏晴' }],
                        grants: [{ npcId: '林澈', factId: 'a', sourceType: 'ACTOR', quote: '林澈推开书房门，把青铜徽章交给苏晴' }]
                    }]
                });
            }
            // 第二次回填（重跑同一部分失败楼层）：1 条授权核验通过，另 1 条引文错误被跳过 -> 仍为 partial，但必须保留已新增的 1 条角色记忆
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['林澈', '苏晴'],
                    trackedNpcs: ['林澈', '苏晴'],
                    facts: [
                        { id: 'a', content: '林澈把青铜徽章交给苏晴。', quote: '林澈推开书房门，把青铜徽章交给苏晴' },
                        { id: 'b', content: '林澈在窗台放下一张纸条。', quote: '随后在窗台放下一张纸条。' }
                    ],
                    grants: [
                        { npcId: '林澈', factId: 'a', sourceType: 'ACTOR', quote: '林澈推开书房门，把青铜徽章交给苏晴' },
                        { npcId: '苏晴', factId: 'b', sourceType: 'WITNESS', quote: '苏晴亲眼盯着窗台上的纸条' }
                    ]
                }]
            });
        }
    });

    const first = await h.wandActions.start('gap');
    const firstLogs = h.wandActions.getLogs().entries || [];
    assert.equal(first.partialCount, 1, '首次因 participants 为空应记为 1 个未完整验证');
    assert.ok(Array.isArray(first.grantWarnings) && first.grantWarnings.some(w => w.includes('角色不在 participants 在场名单')), '首次返回值应携带可读中文主因');
    assert.ok(firstLogs.some(l => String(l.summary || '').includes('主因：') && String(l.summary || '').includes('角色不在 participants 在场名单')), '运行日志汇总应向用户展示可读中文主因');
    assert.equal(h.graph.knowledgeEdges.get('林澈')?.size || 0, 0, '首次未通过核验时林澈应为 0 条记忆');

    const second = await h.wandActions.start('gap');
    assert.equal(second.partialCount, 1, '二次仍有 1 条坏引文时保持未完整验证状态以便继续补缺');
    assert.ok((h.graph.knowledgeEdges.get('林澈')?.size || 0) >= 1, '重试已核验出有效角色记忆时绝不可被旧 0 边快照回滚清零');
    assert.ok(second.writtenGrantsCount >= 1, '新增写入的角色记忆条数应计入 writtenGrantsCount');
    assert.ok(Array.isArray(second.grantWarnings) && second.grantWarnings.some(w => w.includes('本段正文没有这句引文')), '二次返回值应精确暴露剩余拒因');
    const secondLogs = h.wandActions.getLogs().entries || [];
    assert.ok(secondLogs.some(l => String(l.summary || '').includes('写入角色记忆 1 条')), '日志摘要应清晰展示实际写入角色记忆条数');
});

// ----------------------------------------------------------------------------
// 15. 「引文未包含获知者」全场景修复：同场公开目击、中文名简称/别名、第一人称角色卡、对话归属与安全底线
// ----------------------------------------------------------------------------
test('15. 同场公开目击、唯一简称/同楼别名、第一人称角色卡与对话说话人归属均精准通过且守住全部隐私底线', () => {
    // 15a. 同场公开事件 WITNESS（引文是发言者原句，未重复点名旁听者）
    const g = new LongTermEpistemicGraph(null);
    const roomProse = '客厅里灯火通明，苏晴靠在沙发上翻着杂志，你坐在茶几对面。\n陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”';
    const chat = [{ is_user: false, name: '旁白', mes: roomProse, swipe_id: 0 }];
    g.bindPersona({ name1: '沈岚', chat });
    g.registerNpc('陈墨');
    g.registerNpc('苏晴');
    const [unit] = planSources({ chat }, '', null);
    const decodedRoom = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['陈墨', '苏晴', '沈岚'],
            trackedNpcs: ['陈墨', '苏晴', '沈岚'],
            facts: [{ id: 'a', content: '陈墨通知明天下午两点在市政厅开会。', quote: '陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”' }],
            grants: [
                { npcId: '陈墨', factId: 'a', sourceType: 'ACTOR', quote: '陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”' },
                { npcId: '苏晴', factId: 'a', sourceType: 'WITNESS', quote: '陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”' },
                { npcId: '沈岚', factId: 'a', sourceType: 'WITNESS', quote: '陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”' }
            ]
        }]
    }), [unit], { chat, graph: g });
    assert.equal(decodedRoom[0].epistemicGrants.length, 3, '同场公开宣布应同时通过发言者 ACTOR 与在场旁听者 WITNESS');

    // 安全底线：隐秘/藏匿、离场、熟睡、否定听见、不在场者均严禁借同场规则获知
    const badCases = [
        ['秘密事件不可同场自动目击', roomProse, { content: '陈墨把仓库钥匙藏进蓝色信封。', isSecret: true }, '陈墨推门走了进来：“刚收到通知，明天下午两点在市政厅开会。”'],
        ['离开现场后不可同场目击', '苏晴喝完咖啡离开了客厅。陈墨推门进来：“明天下午两点在市政厅开会。”', { content: '陈墨通知明天下午两点在市政厅开会。', isSecret: false }, '陈墨推门进来：“明天下午两点在市政厅开会。”'],
        ['熟睡中不可同场目击', '苏晴靠在沙发上熟睡着。陈墨推门进来：“明天下午两点在市政厅开会。”', { content: '陈墨通知明天下午两点在市政厅开会。', isSecret: false }, '陈墨推门进来：“明天下午两点在市政厅开会。”'],
        ['次日切场后不可同场目击', '苏晴靠在沙发上翻着杂志。\n\n次日清晨，陈墨宣布明天下午两点在市政厅开会。', { content: '陈墨宣布明天下午两点在市政厅开会。', isSecret: false }, '陈墨宣布明天下午两点在市政厅开会。'],
        ['明确没听见不可同场目击', '苏晴靠在沙发上翻着杂志，却没有听见陈墨说开会。陈墨宣布明天下午两点在市政厅开会。', { content: '陈墨宣布明天下午两点在市政厅开会。', isSecret: false }, '陈墨宣布明天下午两点在市政厅开会。']
    ];
    for (const [label, body, fact, quote] of badCases) {
        const v = npcGrantVerifier(body, g, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
        assert.notEqual(v({ npcId: '苏晴', sourceType: 'WITNESS', quote }, fact), '', label);
    }

    // 15b. 唯一三字中文名简称（林清婉 -> 清婉）与安全同楼别名（小婉），且防同名冲突与冒充他人别名
    const aliasProse = '清婉把邀请函递给小宁，林清婉随后转身离开。';
    const aliasChat = [{ is_user: false, name: '旁白', mes: aliasProse, swipe_id: 0 }];
    const [aliasUnit] = planSources({ chat: aliasChat }, '', null);
    const decodedAlias = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['林清婉', '唐宁'],
            trackedNpcs: ['林清婉', '唐宁'],
            aliases: { '唐宁': ['小宁'], '顾河': ['清婉'] },
            facts: [{ id: 'a', content: '林清婉把邀请函递给唐宁。', quote: '清婉把邀请函递给小宁' }],
            grants: [
                { npcId: '林清婉', factId: 'a', sourceType: 'ACTOR', quote: '清婉把邀请函递给小宁' },
                { npcId: '唐宁', factId: 'a', sourceType: 'ACTOR', quote: '清婉把邀请函递给小宁' },
                { npcId: '顾河', factId: 'a', sourceType: 'ACTOR', quote: '清婉把邀请函递给小宁' }
            ]
        }]
    }), [aliasUnit], { chat: aliasChat, graph: new LongTermEpistemicGraph(null) });
    assert.deepEqual(
        decodedAlias[0].epistemicGrants.map(x => x.npcId),
        ['林清婉', '唐宁'],
        '唯一简称与安全同楼别名应通过，企图冒充他人别名的顾河必须被拦截'
    );
    // 重名后缀冲突（林清婉 + 苏清婉）绝不可盲目用“清婉”归属任意一方
    const vCollide = npcGrantVerifier('清婉在走廊点亮了油灯。', null, ['林清婉', '苏清婉']);
    assert.notEqual(vCollide({ npcId: '林清婉', sourceType: 'ACTOR', quote: '清婉在走廊点亮了油灯。' }, { content: '林清婉在走廊点亮了油灯。' }), '', '两人共享相同名字后缀时禁止自动简称归属');

    // 15c. 第一人称 1v1 角色卡（非对话“我”归属当前角色卡说话人）
    const cardProse = '“你回来啦？”我放下手里的咖啡杯，把热汤端到了茶几上。';
    const cardChat = [{ is_user: false, name: '苏晴', mes: cardProse, swipe_id: 0 }];
    const [cardUnit] = planSources({ chat: cardChat }, '', null);
    const decodedCard = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['苏晴'],
            trackedNpcs: ['苏晴'],
            facts: [{ id: 'a', content: '苏晴把热汤端到了茶几上。', quote: '我放下手里的咖啡杯，把热汤端到了茶几上。' }],
            grants: [{ npcId: '苏晴', factId: 'a', sourceType: 'ACTOR', quote: '我放下手里的咖啡杯，把热汤端到了茶几上。' }]
        }]
    }), [cardUnit], { chat: cardChat, graph: new LongTermEpistemicGraph(null) });
    assert.equal(decodedCard[0].epistemicGrants.length, 1, '第一人称角色卡回复中的非对话“我”应正确核验给该角色');

    // 15d. 纯对话引文的前置/后置说话人归属（ACTOR 放行，听话对象与秘密拒绝）
    const speechProse = '陈墨冷笑一声：“明天下午两点，市政厅见。”\n“我会准时到场。”苏晴低声说道。\n沈星对陆离说：“今晚把旧档案整理好。”';
    const vSpeech = npcGrantVerifier(speechProse, null, ['陈墨', '苏晴', '沈星', '陆离']);
    assert.equal(vSpeech({ npcId: '陈墨', sourceType: 'ACTOR', quote: '“明天下午两点，市政厅见。”' }, { content: '陈墨约明天下午两点在市政厅见面。' }), '', '前置说话人标注的纯对话应归属说话人 ACTOR');
    assert.equal(vSpeech({ npcId: '苏晴', sourceType: 'ACTOR', quote: '“我会准时到场。”' }, { content: '苏晴表示会准时到场。' }), '', '后置说话人标注的纯对话应归属说话人 ACTOR');
    assert.notEqual(vSpeech({ npcId: '陆离', sourceType: 'ACTOR', quote: '“今晚把旧档案整理好。”' }, { content: '陆离说今晚把旧档案整理好。' }), '', '安全底线：“沈星对陆离说”的听话对象绝不可误判为说话人 ACTOR');
});

// ----------------------------------------------------------------------------
// 16. 「本段正文没有这句引文」容错匹配：去内引号/标点差异/良性HTML/去中间描写/说话人冒号压缩与安全底线
// ----------------------------------------------------------------------------
test('16. 授权引文支持无损标点/内引号/良性HTML/去中间描写与冒号压缩定位，同时严拒否定省略与隐藏标签', () => {
    // 16a. 省略内引号、顿号换逗号、良性 HTML 标签
    const styledProse = '林澈<br>推开<i>沉重的</i>木门，把钥匙、账本和火漆放到桌上，低声说：“明天去北码头。”';
    const vStyled = npcGrantVerifier(styledProse, null, ['林澈']);
    assert.equal(
        vStyled({ npcId: '林澈', sourceType: 'ACTOR', quote: '林澈推开沉重的木门，把钥匙，账本和火漆放到桌上，低声说：明天去北码头。' }, { content: '林澈把钥匙和账本放到桌上并说明天去北码头。' }),
        '',
        '良性 HTML、顿号与省略内引号的逐字引文应精准回溯正文原句'
    );
    // 隐藏标签 <ta_record> 绝不可被良性 HTML 清洗误剥离
    const vHiddenTag = npcGrantVerifier('林澈在客厅喝茶。<ta_record>林澈把仓库钥匙藏进暗格。</ta_record>', null, ['林澈']);
    assert.notEqual(
        vHiddenTag({ npcId: '林澈', sourceType: 'ACTOR', quote: '<ta_record>林澈把仓库钥匙藏进暗格。</ta_record>' }, { content: '林澈把仓库钥匙藏进暗格。', isSecret: true }),
        '',
        '安全底线：含 <ta_record> 尖括号的引文必须继续严格拒绝'
    );

    // 16b. 逗号分句略去中间描写（正常放行；略去否定词拦截）
    const clauseProse = '林澈皱着眉头沉默了半晌，抬头看了看阴沉的天色，把铜钥匙放进木盒里。';
    assert.equal(
        npcGrantVerifier(clauseProse, null, ['林澈'])({ npcId: '林澈', sourceType: 'ACTOR', quote: '林澈皱着眉头，把铜钥匙放进木盒里。' }, { content: '林澈把铜钥匙放进木盒里。' }),
        '',
        '逗号分句略去中间无害描写应展开原文核验并通过'
    );
    const negClauseProse = '林澈皱着眉头沉默了半晌，最终没有把铜钥匙放进木盒里。';
    assert.notEqual(
        npcGrantVerifier(negClauseProse, null, ['林澈'])({ npcId: '林澈', sourceType: 'ACTOR', quote: '林澈皱着眉头，把铜钥匙放进木盒里。' }, { content: '林澈把铜钥匙放进木盒里。' }),
        '',
        '安全底线：逗号分句跳过“没有”等否定词必须被拒绝'
    );

    // 16c. 说话人冒号压缩引文（正常放行；中间含否认词拦截）
    const colonProse = '陈墨推门走了进来：“明天下午两点在市政厅开会。”';
    assert.equal(
        npcGrantVerifier(colonProse, null, ['陈墨'])({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨：明天下午两点在市政厅开会。' }, { content: '陈墨说明天下午两点在市政厅开会。' }),
        '',
        '说话人冒号压缩引文应安全展开到原文真实跨度'
    );
    const denyColonProse = '陈墨否认道：“明天下午两点在市政厅开会。”';
    assert.notEqual(
        npcGrantVerifier(denyColonProse, null, ['陈墨'])({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨：明天下午两点在市政厅开会。' }, { content: '陈墨说明天下午两点在市政厅开会。' }),
        '',
        '安全底线：冒号压缩跳过“否认”等词必须被拦截'
    );
});

// ----------------------------------------------------------------------------
// 17. 分层核验（Stratified Epistemic Verification）：Tier-1 公开剧情全面贯通 + Tier-2 隐私/反泄密 100% 严守
// ----------------------------------------------------------------------------
test('17. 分层核验：常规动作/后置反应/绑定主语感知阻断/在场称呼/轻度改写/零主语续句/1v1主角对话/分片实时全面贯通且守住全部隐私底线', async () => {
    // 17a. 非白名单日常文学动作 + 发言后即时反应（迟到仍严拒）
    const actionProse = '苏晴笑着端起咖啡抿了一口，你接过茶杯轻轻吹气。陈墨宣布：“明天下午两点在市政厅开会。”';
    const gA = new LongTermEpistemicGraph(null);
    gA.bindPersona({ name1: '林澈', chat: [{ is_user: false, name: '旁白', mes: actionProse }] });
    gA.registerNpc('苏晴');
    gA.registerNpc('陈墨');
    const vAction = npcGrantVerifier(actionProse, gA, ['陈墨', '苏晴', '林澈'], { presentRoster: ['陈墨', '苏晴', '林澈'] });
    assert.equal(
        vAction({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        '',
        '常规文学动作（笑着端起咖啡）应被认定为有效在场证据，不再被死板动词白名单误杀'
    );
    assert.equal(
        vAction({ npcId: '林澈', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        '',
        '主角常规动作（你接过茶杯）应正常通过同场目击'
    );

    const reactProse = '陈墨宣布：“明天下午两点在市政厅开会。”\n苏晴合上账本问：“怎么临时改时间了？”';
    const vReact = npcGrantVerifier(reactProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.equal(
        vReact({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        '',
        '紧随发言后的即时现场反应应证明同场目击'
    );
    const lateProse = '陈墨宣布：“明天下午两点在市政厅开会。”\n十分钟后苏晴才赶到会议室。';
    const vLate = npcGrantVerifier(lateProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.notEqual(
        vLate({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        '',
        '安全底线：事后才赶到的迟到者绝不可借后置窗口越权目击'
    );

    // 17b. 主语绑定感知受阻：景物/他人“看不清/不知道”不得误杀在场者，本人戴耳机听不见仍精确定位
    const sceneryProse = '苏晴靠在窗边整理卷宗。窗外夜雾浓得看不清远处的钟楼，陆离也不知道今晚的安排。陈墨宣布：“明天下午两点在市政厅开会。”';
    const vScenery = npcGrantVerifier(sceneryProse, null, ['陈墨', '苏晴', '陆离'], { presentRoster: ['陈墨', '苏晴', '陆离'] });
    assert.equal(
        vScenery({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        '',
        '景物描写“看不清”与他人“不知道”绝不可错误阻断苏晴的同场目击'
    );
    const blockedProse = '苏晴坐在第一排，戴着降噪耳机什么都听不见。陈墨宣布：“明天下午两点在市政厅开会。”';
    const vBlocked = npcGrantVerifier(blockedProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.match(
        vBlocked({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }, { content: '陈墨宣布明天下午两点在市政厅开会。' }),
        /感知受阻/,
        '安全底线：本人戴降噪耳机听不见必须继续精确拦截并定位感知受阻'
    );

    // 17c. 当面对话点名（在场者放行；场外提及仍精确拒回“仅在对白中提及”）
    const vocativeProse = '苏晴笑着端起咖啡。陈墨对她说：“苏晴，明天下午两点在市政厅开会。”';
    const vVoc = npcGrantVerifier(vocativeProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.equal(
        vVoc({ npcId: '苏晴', sourceType: 'WITNESS', quote: '陈墨对她说：“苏晴，明天下午两点在市政厅开会。”' }, { content: '陈墨通知苏晴明天下午两点在市政厅开会。' }),
        '',
        '同场当面对话点名应结合在场锚点放行，不再被早期对白一票否决误杀'
    );
    const offscreenProse = '“谁知道苏晴去哪了？”有人问。';
    const vOff = npcGrantVerifier(offscreenProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.equal(
        vOff({ npcId: '苏晴', sourceType: 'WITNESS', quote: '“谁知道苏晴去哪了？”有人问。' }, { content: '有人打听苏晴去了哪里。' }),
        '仅在对白中提及，无法证实目击',
        '安全底线：不在场仅在对白中被提及仍须拒绝并返回精确原因'
    );

    // 17d. Tier-1 公开事件引文轻度改写定位 + 严格拦截否定省略、捏造感知、伪造句号与秘密改写
    const paraProse = '陈墨把那份沾满灰尘的旧档案推到了苏晴面前的木桌上。';
    const vPara = npcGrantVerifier(paraProse, null, ['陈墨', '苏晴'], { presentRoster: ['陈墨', '苏晴'] });
    assert.equal(
        vPara({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨把旧档案推到苏晴面前' }, { content: '陈墨把旧档案推到苏晴面前。' }),
        '',
        'Tier-1 公开事件允许模型轻度精简修饰词的引文回溯到真实原句'
    );
    const negParaProse = '陈墨最终并没有把那份沾满灰尘的旧档案推到苏晴面前的木桌上。';
    assert.notEqual(
        npcGrantVerifier(negParaProse, null, ['陈墨', '苏晴'])({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨把旧档案推到苏晴面前' }, { content: '陈墨把旧档案推到苏晴面前。' }),
        '',
        '安全底线：改写引文略去否定词必须被拦截'
    );
    assert.notEqual(
        vPara({ npcId: '苏晴', sourceType: 'WITNESS', quote: '苏晴亲眼盯着那份旧档案' }, { content: '陈墨把旧档案推到苏晴面前。' }),
        '',
        '安全底线：改写引文凭空捏造“亲眼盯着”等感知动词必须被拦截'
    );
    assert.notEqual(
        npcGrantVerifier('陈墨把那份沾满灰尘的旧档案推到了苏晴面前的木桌上，随即锁进暗格。', null, ['陈墨'])({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨把那份沾满灰尘的旧档案推到了苏晴面前的木桌上。' }, { content: '陈墨把旧档案推到木桌上。' }),
        '',
        '安全底线：将原文续接逗号篡改为句号以截断后半句必须继续拦截'
    );
    assert.notEqual(
        npcGrantVerifier('陈墨趁人不备把沾满灰尘的密信塞进了壁炉后的暗格。', null, ['陈墨'])({ npcId: '陈墨', sourceType: 'ACTOR', quote: '陈墨把密信塞进暗格' }, { content: '陈墨把密信塞进壁炉后的暗格。', isSecret: true }),
        '',
        '安全底线：Tier-2 秘密/暗藏事件严禁放宽为模糊改写匹配'
    );

    // 17e. 中文零主语（pro-drop）同段续句 ACTOR 归属（中间插入他人必须拦截）
    const proDropProse = '苏晴推开茶室的门，掸掉肩上的雪。放下伞后，顺手把那封请柬放到了桌角。';
    const vDrop = npcGrantVerifier(proDropProse, null, ['苏晴', '陈墨'], { presentRoster: ['苏晴', '陈墨'] });
    assert.equal(
        vDrop({ npcId: '苏晴', sourceType: 'ACTOR', quote: '放下伞后，顺手把那封请柬放到了桌角。' }, { content: '苏晴把那封请柬放到了桌角。' }),
        '',
        '单主语同段零主语续句应正确归属行为人 ACTOR'
    );
    const interleaveProse = '苏晴推开茶室的门，陈墨迎了上来。放下伞后，顺手把那封请柬放到了桌角。';
    assert.notEqual(
        npcGrantVerifier(interleaveProse, null, ['苏晴', '陈墨'], { presentRoster: ['苏晴', '陈墨'] })({ npcId: '苏晴', sourceType: 'ACTOR', quote: '放下伞后，顺手把那封请柬放到了桌角。' }, { content: '苏晴把那封请柬放到了桌角。' }),
        '',
        '安全底线：两句之间穿插其他角色时禁止零主语跨人归属'
    );

    // 17f. 1v1 纯对话称呼主角“你” + 公开直接授权省略 grant.quote 自动继承已核验 fact.quote（秘密/藏匿绝不继承）
    const oneOnOneProse = '苏晴推开门，把手里的外卖放在桌上：“你终于下班啦，我顺便把水电费结清了。”';
    const oneOnOneChat = [{ is_user: false, name: '苏晴', mes: oneOnOneProse, swipe_id: 0 }];
    const g1v1 = new LongTermEpistemicGraph(null);
    g1v1.bindPersona({ name1: '林澈', chat: oneOnOneChat });
    g1v1.registerNpc('苏晴');
    const [unit1v1] = planSources({ chat: oneOnOneChat }, '', null);
    const dec1v1 = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['苏晴', '林澈'],
            trackedNpcs: ['苏晴', '林澈'],
            facts: [{ id: 'a', content: '苏晴把水电费结清了。', quote: oneOnOneProse }],
            grants: [
                { npcId: '苏晴', factId: 'a', sourceType: 'ACTOR', quote: '' },
                { npcId: '林澈', factId: 'a', sourceType: 'WITNESS', quote: '' }
            ]
        }]
    }), [unit1v1], { chat: oneOnOneChat, graph: g1v1 });
    assert.deepEqual(
        dec1v1[0].epistemicGrants.map(x => x.npcId),
        ['苏晴', '林澈'],
        '1v1 纯对话称呼“你”且省略公开 grant.quote 时，双方均应成功写入角色记忆'
    );
    // 安全底线：对他人说“你”绝不可泄露给主角；秘密事件省略 grant.quote 绝不可自动放行
    const toOtherProse = '苏晴对陈墨说：“你帮我把水电费结清了。”';
    const gToOther = new LongTermEpistemicGraph(null);
    gToOther.bindPersona({ name1: '林澈', chat: [{ is_user: false, name: '旁白', mes: toOtherProse }] });
    gToOther.registerNpc('苏晴');
    gToOther.registerNpc('陈墨');
    const vToOther = npcGrantVerifier(toOtherProse, gToOther, ['苏晴', '陈墨', '林澈'], { presentRoster: ['苏晴', '陈墨', '林澈'] });
    assert.notEqual(
        vToOther({ npcId: '林澈', sourceType: 'WITNESS', quote: toOtherProse }, { content: '陈墨帮苏晴结清了水电费。' }),
        '',
        '安全底线：“苏晴对陈墨说：你…”的对话对象是陈墨，不可误授给未出镜的主角'
    );

    // 17g. 分片合并 turn_chunks 同样传递 presentRoster 支持同场公开 WITNESS + 实时 validateTurnClaims 放行公开改写事实引文但严拒排除面板
    const chunkMerged = mergeTurnResponses([
        {
            partIndex: 0, partCount: 2,
            assistantText: '苏晴笑着端起咖啡。陈墨宣布：“明天下午两点在市政厅开会。”',
            payload: {
                present: ['陈墨', '苏晴'], userPresent: [],
                facts: [{ id: 'f1', content: '陈墨宣布明天下午两点在市政厅开会。', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }],
                grants: [
                    { npcId: '陈墨', factId: 'f1', sourceType: 'ACTOR', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' },
                    { npcId: '苏晴', factId: 'f1', sourceType: 'WITNESS', quote: '陈墨宣布：“明天下午两点在市政厅开会。”' }
                ]
            }
        },
        {
            partIndex: 1, partCount: 2,
            assistantText: '窗外雨停了。',
            payload: { present: ['陈墨', '苏晴'], userPresent: [], facts: [], grants: [] }
        }
    ]);
    assert.equal(chunkMerged.incompleteExtraction, undefined, '分片合并的同场公开 WITNESS 应通过且不标 incompleteExtraction');
    assert.deepEqual(chunkMerged.grants.map(g => g.npcId), ['陈墨', '苏晴'], '分片后台建图应保留同场公开目击者授权');

    // 实时管线 validateTurnClaims：允许事实引文省略内引号/轻度改写，但严拒仅存在于被排除面板中的内容
    const liveMsg = '<ta_record>陈墨把密室密码改成了9527。</ta_record>陈墨把那份沾满灰尘的旧档案推到了苏晴面前的木桌上。\n<ta_graph_delta>{"present":["陈墨","苏晴"],"trackedNpcs":["陈墨","苏晴"],"facts":[{"id":"f1","content":"陈墨把旧档案推到苏晴面前。","quote":"陈墨把旧档案推到了苏晴面前的木桌上"},{"id":"f2","content":"陈墨把密室密码改成了9527。","quote":"陈墨把密室密码改成了9527。","isSecret":true}],"grants":[{"npcId":"陈墨","factId":"f1","sourceType":"ACTOR","quote":"陈墨把旧档案推到苏晴面前"},{"npcId":"苏晴","factId":"f1","sourceType":"WITNESS","quote":"陈墨把旧档案推到苏晴面前"},{"npcId":"陈墨","factId":"f2","sourceType":"ACTOR","quote":"陈墨把密室密码改成了9527。"}]}</ta_graph_delta>';
    const hLive = await bootHarness({
        chatId: 'chat-stratified-live',
        withBridge: false,
        chat: [{ is_user: false, name: '旁白', mes: liveMsg, swipe_id: 0, extra: {} }]
    });
    await hLive.idxSandbox.parseAndApplyGraphMarkup(liveMsg, 0, hLive.graph, { rawChat: hLive.chat });
    const liveFacts = [...hLive.graph.facts.values()].map(f => f.content);
    assert.ok(liveFacts.includes('陈墨把旧档案推到苏晴面前。'), '实时管线应对轻度精简的公开事实引文正常放行并落库');
    assert.ok(!liveFacts.some(c => c.includes('9527')), '安全底线：仅存在于被排除 <ta_record> 面板中的事实必须继续被彻底拦截');
    assert.ok((hLive.graph.knowledgeEdges.get('陈墨')?.size || 0) >= 1, '实时建图应写入陈墨的角色记忆');
    assert.ok((hLive.graph.knowledgeEdges.get('苏晴')?.size || 0) >= 1, '实时建图应写入同场苏晴的角色记忆');
});

// ----------------------------------------------------------------------------
// 18. 主角三种人称（第一人称“我”/第二人称“你”/第三人称“他/她”）+ 性别区分代词跨段/对话/转述归属与反泄密底线
// ----------------------------------------------------------------------------
test('18. 主角第一/二/三人称全识别、性别区分代词（她/他）跨段与对白说话人/转述归属，且严守同性消歧与休眠离场反泄密底线', () => {
    // 18a. 主角第一人称（“我”）在助手正文中的 ACTOR / WITNESS / HEARSAY（同时保持第一人称 NPC 角色卡不串位）
    const firstPersonProse = '洛玉衡身着素白长裙进入房间，将我从床上抱起。我自行脱下寝衣。\n她轻笑道：“今日轮到我照顾你，我要带你回昆仑。”';
    const firstChat = [{ is_user: false, name: '旁白', mes: firstPersonProse, swipe_id: 0 }];
    const gFirst = new LongTermEpistemicGraph(null);
    gFirst.bindPersona({ name1: '萧既白', chat: firstChat });
    gFirst.registerNpc('洛玉衡');
    const [unitFirst] = planSources({ chat: firstChat }, '', null);
    const decFirst = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'f1', content: '洛玉衡进入房间将萧既白从床上抱起。', quote: '洛玉衡身着素白长裙进入房间，将我从床上抱起。' },
                { id: 'f2', content: '萧既白自行脱下寝衣。', quote: '我自行脱下寝衣。' },
                { id: 'f3', content: '洛玉衡称今日轮到她照顾萧既白并要带他回昆仑。', quote: '她轻笑道：“今日轮到我照顾你，我要带你回昆仑。”' }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', quote: '洛玉衡身着素白长裙进入房间，将我从床上抱起。' },
                { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', quote: '洛玉衡身着素白长裙进入房间，将我从床上抱起。' },
                { npcId: '萧既白', factId: 'f2', sourceType: 'ACTOR', quote: '我自行脱下寝衣。' },
                { npcId: '洛玉衡', factId: 'f3', sourceType: 'ACTOR', quote: '她轻笑道：“今日轮到我照顾你，我要带你回昆仑。”' },
                { npcId: '萧既白', factId: 'f3', sourceType: 'HEARSAY', sourceNpc: '洛玉衡', distortedContent: '今日轮到我照顾你，我要带你回昆仑。', quote: '她轻笑道：“今日轮到我照顾你，我要带你回昆仑。”' }
            ]
        }]
    }), [unitFirst], { chat: firstChat, graph: gFirst });
    assert.equal(decFirst[0].epistemicGrants.length, 5, '第一人称主角正文中的 ACTOR / WITNESS / HEARSAY 与洛玉衡“她”说话均应全部写入');

    // 18b. 主角第三人称（“他”）+ 唯一女角（“她”）全程无重复全名的双人连续楼层（复现真实线上日志 f2~f19 模式）
    const thirdPersonProse = [
        '洛玉衡身着素白长裙进入房间，将他从床上抱起。',
        '“今日轮到我照顾你，我要带你回昆仑。”她垂眸看着他轻声说道。',
        '随后她游近他，以替他揉出魔气为由将他抵在池壁玉阶上。',
        '他主动亲吻洛玉衡，二人水下纠缠。',
        '她微喘着低声道：\n\n“后殿灵泉已经温好，你自己脱掉脏衣裳随我入池。”'
    ].join('\n');
    const thirdChat = [{ is_user: false, name: '旁白', mes: thirdPersonProse, swipe_id: 0 }];
    const gThird = new LongTermEpistemicGraph(null);
    gThird.bindPersona({ name1: '萧既白', chat: thirdChat });
    gThird.registerNpc('洛玉衡');
    const [unitThird] = planSources({ chat: thirdChat }, '', null);
    const decThird = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'a', content: '洛玉衡身着素白长裙进入房间，将萧既白从床上抱起。', quote: '洛玉衡身着素白长裙进入房间，将他从床上抱起。' },
                { id: 'b', content: '洛玉衡称今日轮到她照顾萧既白并要带他回昆仑。', quote: '“今日轮到我照顾你，我要带你回昆仑。”她垂眸看着他轻声说道。' },
                { id: 'c', content: '洛玉衡游近萧既白并将他抵在池壁玉阶上。', quote: '随后她游近他，以替他揉出魔气为由将他抵在池壁玉阶上。' },
                { id: 'd', content: '萧既白主动亲吻洛玉衡。', quote: '他主动亲吻洛玉衡，二人水下纠缠。' },
                { id: 'e', content: '洛玉衡称后殿灵泉已经温好并要求萧既白入池。', quote: '“后殿灵泉已经温好，你自己脱掉脏衣裳随我入池。”' }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'a', sourceType: 'ACTOR', quote: '洛玉衡身着素白长裙进入房间，将他从床上抱起。' },
                { npcId: '萧既白', factId: 'a', sourceType: 'WITNESS', quote: '洛玉衡身着素白长裙进入房间，将他从床上抱起。' },
                { npcId: '洛玉衡', factId: 'b', sourceType: 'ACTOR', quote: '“今日轮到我照顾你，我要带你回昆仑。”她垂眸看着他轻声说道。' },
                { npcId: '萧既白', factId: 'b', sourceType: 'HEARSAY', sourceNpc: '洛玉衡', distortedContent: '今日轮到我照顾你，我要带你回昆仑。', quote: '“今日轮到我照顾你，我要带你回昆仑。”她垂眸看着他轻声说道。' },
                { npcId: '洛玉衡', factId: 'c', sourceType: 'ACTOR', quote: '随后她游近他，以替他揉出魔气为由将他抵在池壁玉阶上。' },
                { npcId: '萧既白', factId: 'c', sourceType: 'WITNESS', quote: '随后她游近他，以替他揉出魔气为由将他抵在池壁玉阶上。' },
                { npcId: '萧既白', factId: 'd', sourceType: 'ACTOR', quote: '他主动亲吻洛玉衡，二人水下纠缠。' },
                { npcId: '洛玉衡', factId: 'd', sourceType: 'WITNESS', quote: '他主动亲吻洛玉衡，二人水下纠缠。' },
                { npcId: '洛玉衡', factId: 'e', sourceType: 'ACTOR', quote: '“后殿灵泉已经温好，你自己脱掉脏衣裳随我入池。”' },
                { npcId: '萧既白', factId: 'e', sourceType: 'WITNESS', quote: '“后殿灵泉已经温好，你自己脱掉脏衣裳随我入池。”' }
            ]
        }]
    }), [unitThird], { chat: thirdChat, graph: gThird });
    assert.equal(decThird[0].epistemicGrants.length, 10, '第三人称主角“他”与唯一女角“她”在全楼无重复主角名时，10 条跨段/对白/转述授权应全部写入');

    // 18c. 主角第二人称（“你”）+ 洛玉衡“她”交互（“她抱着你低声说”）
    const secondPersonProse = '洛玉衡身着素白长裙走近，抱着你轻声道：“今夜留在昆仑吧。”';
    const gSecond = new LongTermEpistemicGraph(null);
    gSecond.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: secondPersonProse }] });
    gSecond.registerNpc('洛玉衡');
    const vSecond = npcGrantVerifier(secondPersonProse, gSecond, ['洛玉衡', '萧既白'], { presentRoster: ['洛玉衡', '萧既白'] });
    assert.equal(
        vSecond({ npcId: '洛玉衡', sourceType: 'ACTOR', quote: '“今夜留在昆仑吧。”' }, { content: '洛玉衡邀请萧既白今夜留在昆仑。' }),
        '',
        '“洛玉衡抱着你轻声道”中宾语“你”不应误判为新说话人主语'
    );
    assert.equal(
        vSecond({ npcId: '萧既白', sourceType: 'WITNESS', quote: '“今夜留在昆仑吧。”' }, { content: '洛玉衡邀请萧既白今夜留在昆仑。' }),
        '',
        '第二人称主角“你”在场时应正常通过目击核验'
    );

    // 18d. 安全底线：同性双人不得盲目绑定“她”、第三人称“他”熟睡/离场/趁着他严禁越权、HEARSAY 绝不授给无关旁人
    const twoWomenProse = '洛玉衡身着素白长裙进入大殿，血玲珑穿着红裙紧随其后。她突然拔剑斩断了灯柱。';
    const gTwoWomen = new LongTermEpistemicGraph(null);
    gTwoWomen.registerNpc('洛玉衡');
    gTwoWomen.registerNpc('血玲珑');
    const vTwoWomen = npcGrantVerifier(twoWomenProse, gTwoWomen, ['洛玉衡', '血玲珑'], { presentRoster: ['洛玉衡', '血玲珑'] });
    assert.notEqual(
        vTwoWomen({ npcId: '洛玉衡', sourceType: 'ACTOR', quote: '她突然拔剑斩断了灯柱。' }, { content: '洛玉衡拔剑斩断灯柱。' }),
        '',
        '安全底线：两名女性同场且血玲珑紧邻在前时，严禁将“她”错归属给洛玉衡'
    );

    const asleepThirdProse = '他靠在云榻上熟睡着。洛玉衡身着素白长裙进入房间，趁着他熟睡收走了玉佩。';
    const gAsleep = new LongTermEpistemicGraph(null);
    gAsleep.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: asleepThirdProse }] });
    gAsleep.registerNpc('洛玉衡');
    const vAsleep = npcGrantVerifier(asleepThirdProse, gAsleep, ['洛玉衡', '萧既白'], { presentRoster: ['洛玉衡', '萧既白'] });
    assert.notEqual(
        vAsleep({ npcId: '萧既白', sourceType: 'WITNESS', quote: '洛玉衡身着素白长裙进入房间，趁着他熟睡收走了玉佩。' }, { content: '洛玉衡趁着萧既白熟睡收走了玉佩。' }),
        '',
        '安全底线：第三人称“趁着他熟睡”必须被严格拦截，绝不因唯一性别代词泄露'
    );

    const hearsayBystanderProse = '洛玉衡对萧既白说道：“明日去昆仑。”血玲珑在远处的回廊外。';
    const gHearsay = new LongTermEpistemicGraph(null);
    gHearsay.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: hearsayBystanderProse }] });
    gHearsay.registerNpc('洛玉衡');
    gHearsay.registerNpc('血玲珑');
    const vHearsay = npcGrantVerifier(hearsayBystanderProse, gHearsay, ['洛玉衡', '萧既白', '血玲珑'], { presentRoster: ['洛玉衡', '萧既白', '血玲珑'] });
    assert.notEqual(
        vHearsay({ npcId: '血玲珑', sourceType: 'HEARSAY', sourceNpc: '洛玉衡', distortedContent: '明日去昆仑。', quote: '洛玉衡对萧既白说道：“明日去昆仑。”' }, { content: '洛玉衡说明日去昆仑。' }),
        '',
        '安全底线：HEARSAY 绝不可授予引文中未被告知的第三方旁人'
    );
});

// ----------------------------------------------------------------------------
// 19. 16:13:17 线上日志回归：同场公开互动 ACTOR、无全名续场 1v1 唯代词+sceneFacts、同源 fact.quote 文学同义改写、非秘密 HEARSAY 轻度措辞匹配与反泄密底线
// ----------------------------------------------------------------------------
test('19. 16:13:17 线上回归：同场公开互动 ACTOR、无全名续场 1v1 代词绑定、文学同义 fact.quote 与非秘密 HEARSAY 容错，且严守反泄密与极性底线', () => {
    // 19a. Tier-1 公开双人互动同场 ACTOR（引文用别称/泛指未写全名，但双方在场且事实明确涉及双方）
    const interactProse = [
        '洛玉衡推开房门，见萧既白正倚在榻上，便俯身将人从床上公主抱起来，低声笑道：“今日轮到我照顾帮主大人了。”',
        '窗外风声渐紧，远在魔教总坛的血玲珑此刻浑然不知。'
    ].join('\n');
    const gInteract = new LongTermEpistemicGraph(null);
    gInteract.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: interactProse }] });
    gInteract.registerNpc('洛玉衡');
    gInteract.registerNpc('血玲珑');
    const vInteract = npcGrantVerifier(interactProse, gInteract, ['洛玉衡', '萧既白', '血玲珑'], { presentRoster: ['洛玉衡', '萧既白'] });
    assert.equal(
        vInteract(
            { npcId: '萧既白', sourceType: 'ACTOR', quote: '俯身将人从床上公主抱起来，低声笑道：“今日轮到我照顾帮主大人了。”' },
            { content: '洛玉衡将萧既白从床上公主抱起来，并称今日轮到她照顾他。' }
        ),
        '',
        'Tier-1 公开双人互动中，引文以“人/帮主大人”泛指在场主角且事实明确涉及主角时，同场 ACTOR 应放行'
    );
    // 安全底线：秘密事件、场外角色、与事实无关的旁观者均不可通过同场 ACTOR 越权
    assert.notEqual(
        vInteract(
            { npcId: '萧既白', sourceType: 'ACTOR', quote: '俯身将人从床上公主抱起来，低声笑道：“今日轮到我照顾帮主大人了。”' },
            { content: '洛玉衡暗中将萧既白的玉佩调包。', isSecret: true }
        ),
        '',
        '安全底线：isSecret 事实严禁通过同场 ACTOR 回退放行'
    );
    assert.notEqual(
        vInteract(
            { npcId: '血玲珑', sourceType: 'ACTOR', quote: '俯身将人从床上公主抱起来，低声笑道：“今日轮到我照顾帮主大人了。”' },
            { content: '洛玉衡和血玲珑将萧既白抱起来。' }
        ),
        '',
        '安全底线：不在本场名单的场外角色血玲珑绝不可通过同场 ACTOR 越权'
    );
    assert.notEqual(
        npcGrantVerifier('苏晴在旁泡茶。洛玉衡把茶杯递给萧既白。', gInteract, ['洛玉衡', '萧既白', '苏晴'], { presentRoster: ['洛玉衡', '萧既白', '苏晴'] })(
            { npcId: '苏晴', sourceType: 'ACTOR', quote: '洛玉衡把茶杯递给萧既白。' },
            { content: '洛玉衡把茶杯递给萧既白。' }
        ),
        '',
        '安全底线：未参与该事实的在场旁观者不得被授予 ACTOR'
    );

    // 19b. 无全名续场 1v1（#6/#10 模式）：仅用“她”+“你”（或“她”+“他”+sceneFacts 性别线索），双方均为已知图谱成员
    const cont2ndProse = '她俯身贴近，水波轻晃，低声笑道：“不松口可不许起来。”你伸手按住她的肩头，反问她意欲何为。';
    const cont2ndChat = [{ is_user: false, name: '旁白', mes: cont2ndProse, swipe_id: 0 }];
    const gCont2nd = new LongTermEpistemicGraph(null);
    gCont2nd.bindPersona({ name1: '萧既白', chat: cont2ndChat });
    gCont2nd.registerNpc('洛玉衡');
    const [unitCont2nd] = planSources({ chat: cont2ndChat }, '', null);
    const decCont2nd = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'f1', content: '洛玉衡俯身贴近并笑道不松口不许萧既白起来。', quote: '她俯身贴近，水波轻晃，低声笑道：“不松口可不许起来。”' },
                { id: 'f2', content: '萧既白伸手按住洛玉衡的肩头并反问她意欲何为。', quote: '你伸手按住她的肩头，反问她意欲何为。' }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', quote: '她俯身贴近，水波轻晃，低声笑道：“不松口可不许起来。”' },
                { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', quote: '她俯身贴近，水波轻晃，低声笑道：“不松口可不许起来。”' },
                { npcId: '萧既白', factId: 'f2', sourceType: 'ACTOR', quote: '你伸手按住她的肩头，反问她意欲何为。' },
                { npcId: '洛玉衡', factId: 'f2', sourceType: 'WITNESS', quote: '你伸手按住她的肩头，反问她意欲何为。' }
            ]
        }]
    }), [unitCont2nd], { chat: cont2ndChat, graph: gCont2nd });
    assert.equal(decCont2nd[0].epistemicGrants.length, 4, '无全名 1v1 续场（你+她）中已建档搭档与主角的 4 条 ACTOR/WITNESS 应全部写入');

    // 无全名 1v1 第三人称续场（他+她），通过 sceneFacts 性别线索稳定绑定
    const cont3rdProse = '她靠在池边玉阶上轻声调笑，指尖拂过他的下颌。他没有退让，反手扣住她的腰身。';
    const cont3rdChat = [{ is_user: false, name: '旁白', mes: cont3rdProse, swipe_id: 0 }];
    const gCont3rd = new LongTermEpistemicGraph(null);
    gCont3rd.bindPersona({ name1: '萧既白', chat: cont3rdChat });
    gCont3rd.registerNpc('洛玉衡');
    const [unitCont3rd] = planSources({ chat: cont3rdChat }, '', null);
    const decCont3rd = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'g1', content: '洛玉衡称她只是在替萧既白驱散寒气，指尖拂过他的下颌。', quote: '她靠在池边玉阶上轻声调笑，指尖拂过他的下颌。' },
                { id: 'g2', content: '萧既白没有退让，反手扣住洛玉衡的腰身。', quote: '他没有退让，反手扣住她的腰身。' }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'g1', sourceType: 'ACTOR', quote: '她靠在池边玉阶上轻声调笑，指尖拂过他的下颌。' },
                { npcId: '萧既白', factId: 'g1', sourceType: 'WITNESS', quote: '她靠在池边玉阶上轻声调笑，指尖拂过他的下颌。' },
                { npcId: '萧既白', factId: 'g2', sourceType: 'ACTOR', quote: '他没有退让，反手扣住她的腰身。' },
                { npcId: '洛玉衡', factId: 'g2', sourceType: 'WITNESS', quote: '他没有退让，反手扣住她的腰身。' }
            ]
        }]
    }), [unitCont3rd], { chat: cont3rdChat, graph: gCont3rd });
    assert.equal(decCont3rd[0].epistemicGrants.length, 4, '无全名 1v1 第三人称续场（他+她）结合 sceneFacts 性别线索后双方授权应全部写入');

    // 安全底线：若叙事中出现了未入名单的第三人全名，绝不可盲目做 1v1 唯代词绑定
    const thirdNamedProse = '血玲珑靠在门外冷笑。她转身关上了木门。你皱眉看向门口。';
    const gThirdNamed = new LongTermEpistemicGraph(null);
    gThirdNamed.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: thirdNamedProse }] });
    gThirdNamed.registerNpc('洛玉衡');
    gThirdNamed.registerNpc('血玲珑');
    const vThirdNamed = npcGrantVerifier(thirdNamedProse, gThirdNamed, ['洛玉衡', '萧既白', '血玲珑'], { presentRoster: ['洛玉衡', '萧既白'] });
    assert.notEqual(
        vThirdNamed({ npcId: '洛玉衡', sourceType: 'ACTOR', quote: '她转身关上了木门。' }, { content: '洛玉衡转身关上了木门。' }),
        '',
        '安全底线：叙事出现未入 presentRoster 的第三人（血玲珑）时，严禁把“她”盲目绑定给洛玉衡'
    );

    // 19c. #8 · f22 文学同义摘要：grant.quote 与 fact.quote 同源时放行，但错贴无关句仍拦截
    const synProse = '洛玉衡立在灵泉池畔，微眯双眸。萧既白倾身迎上，两人唇齿相缠，寸步不让。窗外山风掠过竹林。';
    const gSyn = new LongTermEpistemicGraph(null);
    gSyn.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: synProse }] });
    gSyn.registerNpc('洛玉衡');
    const vSyn = npcGrantVerifier(synProse, gSyn, ['洛玉衡', '萧既白'], { presentRoster: ['洛玉衡', '萧既白'] });
    const synFact = {
        content: '萧既白主动封住洛玉衡的嘴深吻，二人唇舌纠缠争强。',
        quote: '萧既白倾身迎上，两人唇齿相缠，寸步不让。'
    };
    assert.equal(
        vSyn({ npcId: '洛玉衡', sourceType: 'WITNESS', quote: '萧既白倾身迎上，两人唇齿相缠，寸步不让。' }, synFact),
        '',
        'grant.quote 与已核验 fact.quote 一致时，文学同义改写（唇齿相缠 vs 唇舌纠缠）不应被 2 字重合误杀'
    );
    assert.equal(
        vSyn({ npcId: '洛玉衡', sourceType: 'WITNESS', quote: '窗外山风掠过竹林。' }, synFact),
        '同场引文未覆盖该事实的内容',
        '安全底线：错贴同楼无关景物句作为引文仍须返回“同场引文未覆盖该事实的内容”'
    );

    // 19d. #2 · f7/f12 非秘密 HEARSAY 轻度措辞微调放行 + 严拒否定极性翻转与秘密转述改写
    const hsProse = '洛玉衡皱眉对萧既白说道：“昨日血玲珑在你房里折腾一宿，寝衣都沾着她的血腥甜腻味。”\n洛玉衡低声对萧既白道：“我昨晚并没有把密室钥匙交给血玲珑。”';
    const gHs = new LongTermEpistemicGraph(null);
    gHs.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: hsProse }] });
    gHs.registerNpc('洛玉衡');
    gHs.registerNpc('血玲珑');
    const vHs = npcGrantVerifier(hsProse, gHs, ['洛玉衡', '萧既白', '血玲珑'], { presentRoster: ['洛玉衡', '萧既白'] });
    assert.equal(
        vHs(
            {
                npcId: '萧既白',
                sourceType: 'HEARSAY',
                sourceNpc: '洛玉衡',
                distortedContent: '昨日血玲珑在你房里折腾了一宿，寝衣都沾了血腥甜腻味',
                quote: '洛玉衡皱眉对萧既白说道：“昨日血玲珑在你房里折腾一宿，寝衣都沾着她的血腥甜腻味。”'
            },
            { content: '洛玉衡说昨日血玲珑在萧既白房里折腾一宿，寝衣沾了她的血腥甜腻味。' }
        ),
        '',
        '非秘密 HEARSAY 在否定极性完全一致且核心词高度重合时，允许助词/轻度措辞微调'
    );
    // decodeBatch 端到端同样放行非秘密 HEARSAY 轻度微调，且继续拦截否定极性翻转
    const hsChat = [{ is_user: false, name: '旁白', mes: hsProse, swipe_id: 0 }];
    const [unitHs] = planSources({ chat: hsChat }, '', null);
    const decHs = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'h1', content: '洛玉衡说昨日血玲珑在萧既白房里折腾一宿，寝衣沾了血腥甜腻味。', quote: '洛玉衡皱眉对萧既白说道：“昨日血玲珑在你房里折腾一宿，寝衣都沾着她的血腥甜腻味。”' },
                { id: 'h2', content: '洛玉衡说昨晚并没有把密室钥匙交给血玲珑。', quote: '洛玉衡低声对萧既白道：“我昨晚并没有把密室钥匙交给血玲珑。”' }
            ],
            grants: [
                { npcId: '萧既白', factId: 'h1', sourceType: 'HEARSAY', sourceNpc: '洛玉衡', distortedContent: '昨日血玲珑在你房里折腾了一宿，寝衣都沾了血腥甜腻味', quote: '洛玉衡皱眉对萧既白说道：“昨日血玲珑在你房里折腾一宿，寝衣都沾着她的血腥甜腻味。”' },
                { npcId: '萧既白', factId: 'h2', sourceType: 'HEARSAY', sourceNpc: '洛玉衡', distortedContent: '我昨晚把密室钥匙交给血玲珑了', quote: '洛玉衡低声对萧既白道：“我昨晚并没有把密室钥匙交给血玲珑。”' }
            ]
        }]
    }), [unitHs], { chat: hsChat, graph: gHs });
    assert.deepEqual(
        decHs[0].epistemicGrants.map(x => x.factId),
        [decHs[0].facts[0].id],
        'decodeBatch 应放行极性一致的非秘密 HEARSAY 轻度措辞微调（h1），同时严拒略去“并没有”的极性翻转（h2）'
    );
    // 安全底线：isSecret:true 的 HEARSAY 仍要求严格逐字包含，严禁模糊改写
    assert.equal(
        vHs(
            {
                npcId: '萧既白',
                sourceType: 'HEARSAY',
                sourceNpc: '洛玉衡',
                distortedContent: '昨日血玲珑在你房里折腾了一宿，寝衣都沾了血腥甜腻味',
                quote: '洛玉衡皱眉对萧既白说道：“昨日血玲珑在你房里折腾一宿，寝衣都沾着她的血腥甜腻味。”'
            },
            { content: '洛玉衡私下透露血玲珑昨夜在房里留下的痕迹。', isSecret: true }
        ),
        '引文缺少传话者或实际听到的内容',
        '安全底线：Tier-2 秘密 HEARSAY 严禁放宽为模糊措辞匹配'
    );
});

// ----------------------------------------------------------------------------
// 20. 关键事件粒度、0 知情人在场孤立事实过滤与主语漏授/第一人称主角补齐回归
// ----------------------------------------------------------------------------
test('20. 关键事件粒度提示词收紧、0 知情人在场孤立事实不污染矩阵、漏授主语与第一人称主角自动识别补齐', async () => {
    // 20a. 三处抽取提示词均明确“关键事件 + 常规 0~2 条 + 合并同场互动”且守住字数预算
    const hPrompt = await bootHarness({
        chatId: 'key-event-granularity-prompt',
        withBridge: false,
        chat: [{ is_user: false, name: '旁白', mes: '开场。' }]
    });
    const fullRules = hPrompt.idxSandbox.buildGraphRulesText(hPrompt.idxSandbox.getSettings(), false, { protagonistName: '萧既白' });
    const lightRules = hPrompt.idxSandbox.buildGraphRulesText(hPrompt.idxSandbox.getSettings(), false, { hybridLight: true, protagonistName: '萧既白' });
    const silentSys = buildSilentTurnExtractionMessages({ floor: 2, userText: '继续', assistantText: '正文', personaName: '萧既白' })[0].content;
    for (const [label, text] of [
        ['extractionRules', extractionRules],
        ['calendarExtractionRules', calendarExtractionRules],
        ['fullRules', fullRules],
        ['lightRules', lightRules],
        ['silentSys', silentSys]
    ]) {
        assert.ok(text.includes('关键事件'), `${label} 应明确强调只记关键事件`);
        assert.ok(text.includes('0~2 条'), `${label} 应明确常规单楼 0~2 条的粒度约束`);
    }

    // 20b. backfill_decode：普通在场事实若全部授权均未通过核验，不写入矩阵；幕后/秘密/公告/未提授权待补缺项保持不受影响
    const orphanProse = '洛玉衡立在昆仑内殿窗前看着风雪，萧既白靠在云榻上闭目养神。北港即日起全面停航。远在魔教总坛的血玲珑暗中下令封锁山门。';
    const orphanChat = [{ is_user: false, name: '旁白', mes: orphanProse, swipe_id: 0 }];
    const gOrphan = new LongTermEpistemicGraph(null);
    gOrphan.bindPersona({ name1: '萧既白', chat: orphanChat });
    gOrphan.registerNpc('洛玉衡');
    gOrphan.registerNpc('血玲珑');
    const [unitOrphan] = planSources({ chat: orphanChat }, '', null);
    const decOrphan = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白', '血玲珑'],
            facts: [
                { id: 'f_dead', content: '洛玉衡在窗前看着风雪。', quote: '洛玉衡立在昆仑内殿窗前看着风雪' },
                { id: 'f_notice', content: '北港即日起全面停航。', quote: '北港即日起全面停航。' },
                { id: 'f_secret', content: '血玲珑暗中下令封锁山门。', quote: '远在魔教总坛的血玲珑暗中下令封锁山门。', isSecret: true },
                { id: 'f_omit', content: '洛玉衡立在昆仑内殿窗前看着风雪。', quote: '洛玉衡立在昆仑内殿窗前看着风雪' }
            ],
            grants: [
                // f_dead 尝试给不在场的血玲珑授 WITNESS -> 失败且 0 人持有 -> 普通在场孤立条必须被过滤不进矩阵
                { npcId: '血玲珑', factId: 'f_dead', sourceType: 'WITNESS', quote: '洛玉衡立在昆仑内殿窗前看着风雪' },
                // f_notice / f_secret 也给错误对象，但因分别是公开世界公告与秘密事实，仍须保留
                { npcId: '血玲珑', factId: 'f_notice', sourceType: 'WITNESS', quote: '北港即日起全面停航。' },
                { npcId: '萧既白', factId: 'f_secret', sourceType: 'WITNESS', quote: '远在魔教总坛的血玲珑暗中下令封锁山门。' }
                // f_omit 故意未提任何授权 -> 保留供后续 HARO_GRANT_REVIEW 补缺
            ]
        }]
    }), [unitOrphan], { chat: orphanChat, graph: gOrphan });
    const keptContents = decOrphan[0].facts.map(f => f.content);
    assert.equal(keptContents.includes('洛玉衡在窗前看着风雪。'), false, '普通在场事实在全部授权失败导致 0 知情人时不应再写入矩阵');
    assert.equal(keptContents.includes('北港即日起全面停航。'), true, '公开世界公告（serviceNotice）即使无个人目击也应保留');
    assert.equal(keptContents.includes('血玲珑暗中下令封锁山门。'), true, 'isSecret 秘密事实在旁观者误授被拒后仍应保留');
    assert.equal(keptContents.includes('洛玉衡立在昆仑内殿窗前看着风雪。'), true, '未提授权（0 次尝试）的事实应保留供 HARO_GRANT_REVIEW 补齐');
    assert.ok(
        decOrphan[0].writeAudit.rows.some(r => r.stage === '事实筛选' && r.result === '未入图' && r.reason.includes('未写入矩阵')),
        '写入明细应清楚记录 0 知情人在场孤立事实未写入矩阵'
    );

    // 20c. 第一人称主角“我”漏授本地补齐 + 非秘密在场主语代词句漏授检测（#0 f5 / #2 f8 模式）与完整名单补齐
    const repairProse = '洛玉衡身着素白长裙站在内殿。随后她打开内殿东侧紫檀立柜，取出了半年前遗失的暖玉扳指。\n我自行脱下寝衣。';
    const gRep = new LongTermEpistemicGraph(null);
    gRep.bindPersona({ name1: '萧既白', chat: [{ is_user: false, name: '旁白', mes: repairProse }] });
    gRep.registerNpc('洛玉衡');
    gRep.registerNpc('血玲珑');
    // 第一人称主角“我”在 completePlayerEvidence 中自动恢复
    const completedFirst = completePlayerEvidence(gRep, {
        participants: ['洛玉衡'],
        facts: [{ id: 'p1', content: '萧既白自行脱下寝衣。', quote: '我自行脱下寝衣。' }],
        grants: []
    }, repairProse, 0, { backfill: true });
    assert.equal(completedFirst.grants.length, 1, 'completePlayerEvidence 应支持第一人称主角“我”并补齐缺失授权');
    assert.equal(completedFirst.grants[0].npcId, '萧既白');
    assert.equal(completedFirst.grants[0].sourceType, 'ACTOR');

    // 模型忘记给句首主语“洛玉衡”写 grant，且正文该句以“随后她……”开头 -> missingKnowledge 检出 + applyTurnPatch 传入完整名单与 sceneFacts 成功补齐
    await gRep.ingestEvent({
        event: { id: 'evt_msg_0', messageId: 0, participants: ['洛玉衡', '萧既白'], trackedNpcs: ['洛玉衡', '萧既白'] },
        facts: [
            { id: 'f_cab', content: '洛玉衡打开内殿东侧紫檀立柜，取出半年前遗失的暖玉扳指。', anchor: '随后她打开内殿东侧紫檀立柜，取出了半年前遗失的暖玉扳指。', entities: ['洛玉衡', '萧既白'] },
            { id: 'f_hid', content: '洛玉衡私下把密信藏进袖袋。', isSecret: true, entities: ['洛玉衡'] }
        ],
        epistemicGrants: [
            { npcId: '萧既白', factId: 'f_cab', sourceType: 'WITNESS', learnedAtMsg: 0 }
        ]
    }, { skipEmbedding: true });
    const evRep = gRep.events.get('evt_msg_0');
    const gaps = missingKnowledge(gRep, evRep, repairProse, [gRep.facts.get('f_cab'), gRep.facts.get('f_hid')]);
    assert.equal(gaps.length, 1, 'missingKnowledge 应精准检出公开事实漏授主语洛玉衡，且不触发秘密事实 f_hid');
    assert.equal(gaps[0].npcId, '洛玉衡');
    assert.equal(gaps[0].factId, 'f_cab');
    assert.equal(gaps[0].sourceType, 'ACTOR');

    const patchRes = await applyTurnPatch(gRep, {
        event: evRep,
        floor: 0,
        prose: repairProse,
        gaps,
        grantsOnly: true,
        payload: {
            present: ['洛玉衡', '萧既白'],
            grants: [{ npcId: '洛玉衡', factId: 'f_cab', sourceType: 'ACTOR', quote: '随后她打开内殿东侧紫檀立柜，取出了半年前遗失的暖玉扳指。' }]
        }
    });
    assert.equal(patchRes.addedGrants, 1, 'applyTurnPatch 携带完整名单与 sceneFacts 应成功补齐代词续句主语洛玉衡的 ACTOR 授权');
    assert.equal(gRep.knowledgeAt('洛玉衡', 'f_cab')?.sourceType, 'ACTOR');
    assert.equal(gRep.knowledgeAt('血玲珑', 'f_cab'), null, '安全底线：场外角色绝不获授');
});





