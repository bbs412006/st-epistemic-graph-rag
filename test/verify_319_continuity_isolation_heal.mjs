import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { profileForSpeaker } from '../recall_character.js';
import { buildEpistemicPrompt, _liveRecall } from '../memory_prompt.js';
import { probeRetroMissedCandidates } from '../epistemic_feedback.js';
import { computeFactKnowersSignature } from '../episode_consolidation.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { floorStamp } from '../floor_source.js';
import { bootHarness } from './host_fixture.mjs';

test('P0-1 档案展示与正文注入一致：换装保留固有外貌、职业与职务并存、历史楼层回放与伪装安全过滤', async () => {
    const g = new LongTermEpistemicGraph();
    const npc = '沈星';
    g.registerNpc(npc);

    // 初始设定：天生银发、灰瞳 + 原职业船匠
    g.updateNpcProfile(npc, {
        appearance: '天生银发、灰瞳',
        role: '船匠'
    }, { floor: 0, source: 'lorebook' });

    // 第 2 楼：剧情换上白衬衫，同时升任船厂主任
    g.updateNpcProfile(npc, {
        appearance: '白衬衫',
        role: '船厂主任'
    }, { floor: 2, source: 'story', proofs: { appearance: { quote: '沈星换上了白衬衫。' }, role: { quote: '沈星正式接任船厂主任。' } } });

    // 第 5 楼：再次换装黑色长裙
    g.updateNpcProfile(npc, {
        appearance: '黑色长裙'
    }, { floor: 5, source: 'story', proofs: { appearance: { quote: '沈星换上了黑色长裙。' } } });

    // 验证第 1 楼历史视图：只有固有外貌与原职业，无未来穿戴与未来职务
    const f1Text = g.formatNpcProfileText(npc, { maxFloor: 1 }).publicText;
    assert.match(f1Text, /天生银发、灰瞳/);
    assert.match(f1Text, /船匠/);
    assert.doesNotMatch(f1Text, /白衬衫|黑色长裙|船厂主任/);

    // 验证第 2 楼视图：固有外貌与当前穿戴、原职业与现任职务全部同步保留
    const f2Text = g.formatNpcProfileText(npc, { maxFloor: 2 }).publicText;
    assert.match(f2Text, /固有外貌：天生银发、灰瞳/);
    assert.match(f2Text, /当前穿戴：白衬衫/);
    assert.match(f2Text, /职业：船匠/);
    assert.match(f2Text, /职务：船厂主任/);
    assert.doesNotMatch(f2Text, /黑色长裙/);

    // 验证第 5 楼视图及实际注入提示词：固有外貌保留，穿戴更新为黑色长裙，不再出现旧白衬衫
    const f5Text = g.formatNpcProfileText(npc, { maxFloor: 5 }).publicText;
    assert.match(f5Text, /固有外貌：天生银发、灰瞳/);
    assert.match(f5Text, /当前穿戴：黑色长裙/);
    assert.doesNotMatch(f5Text, /白衬衫/);

    const prompt = buildEpistemicPrompt(g, {
        npcId: npc,
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        queryContext: { currentMsgId: 5 }
    });
    assert.match(prompt, /固有外貌：天生银发、灰瞳/);
    assert.match(prompt, /当前穿戴：黑色长裙/);
    assert.match(prompt, /职业：船匠/);
    assert.match(prompt, /职务：船厂主任/);

    // 混合初设（天生银发、灰瞳，常穿深蓝长裙）在换装后也必须保留天生银发、灰瞳
    const gMix = new LongTermEpistemicGraph();
    gMix.registerNpc('洛玉衡');
    gMix.updateNpcProfile('洛玉衡', { appearance: '天生银发、灰瞳，常穿深蓝长裙' }, { floor: 0, source: 'lorebook' });
    gMix.updateNpcProfile('洛玉衡', { appearance: '白衬衫' }, { floor: 2, source: 'story' });
    const mixText = gMix.formatNpcProfileText('洛玉衡', { maxFloor: 2 }).publicText;
    assert.match(mixText, /天生银发、灰瞳/);
    assert.match(mixText, /白衬衫/);
    assert.doesNotMatch(mixText, /深蓝长裙/);

    // 伪装面具角色：保留安全固有外貌与当前穿戴，但拦截泄露真实身份的条目
    const mask = '灰衣客';
    g.registerNpc(mask);
    g.updateNpcProfile(mask, { appearance: '左颊有淡疤' }, { floor: 0, source: 'story' });
    g.updateNpcProfile(mask, { appearance: '黑色风衣' }, { floor: 3, source: 'story' });
    const maskProf = profileForSpeaker(g, mask, 3);
    assert.match(maskProf.publicText, /左颊有淡疤/);
    assert.match(maskProf.publicText, /黑色风衣/);
});

test('P0-2 学习代称按角色与首次习得楼层严格隔离：银怀表复现场景、旧档迁移与中楼删除位移', async () => {
    const g = new LongTermEpistemicGraph();
    const npcA = '沈星';
    const npcB = '顾远';
    g.registerNpc(npcA);
    g.registerNpc(npcB);

    // 第 1 楼：两个角色都见过银怀表，且各有一条无关噪声记忆用于检验排名变化
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: [npcA, npcB] },
        facts: [
            { id: 'f_watch', shortId: 'f1', content: '桌面上放着一只刻有雾港徽记的银怀表。', entities: ['银怀表', '雾港徽记'] },
            { id: 'f_tea', shortId: 'f2', content: '茶馆里摆着一壶刚沏好的清茶。', entities: ['茶馆', '清茶'] }
        ],
        epistemicGrants: [
            { npcId: npcA, factId: 'f_watch', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npcA, factId: 'f_tea', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npcB, factId: 'f_watch', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npcB, factId: 'f_tea', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    const query = '那个小玩意儿还在茶馆里吗？';
    const snapshotRank = async (who, atFloor) => {
        const res = await g.retrieveContextForNpc({ npcId: who, queryText: query, currentMsgId: atFloor, topK: 5 });
        return res.activeFacts.map(f => ({ factId: f.factId, score: Number(f.score.toFixed(6)) }));
    };

    // 学习代称前的基线排名
    const beforeB_f5 = await snapshotRank(npcB, 5);
    const beforeB_f25 = await snapshotRank(npcB, 25);
    const beforeA_f5 = await snapshotRank(npcA, 5);
    const beforeA_f20 = await snapshotRank(npcA, 20);

    // 第 20 楼：仅沈星学会了「小玩意儿 → 银怀表」，并在第 25 楼再次巩固（首次习得楼层必须保持 20）
    g.applyJudgeFeedback({
        floor: 20,
        speaker: npcA,
        isSceneMode: false,
        aliasHints: [{ term: '小玩意儿', canonical: '银怀表' }]
    });
    g.applyJudgeFeedback({
        floor: 25,
        speaker: npcA,
        isSceneMode: false,
        aliasHints: [{ term: '小玩意儿', canonical: '银怀表' }]
    });

    const aAliases = g.getLearnedAliasesForNpc(npcA);
    assert.equal(aAliases.length, 1);
    assert.equal(aAliases[0].floor, 20, '再次巩固不得覆盖首次习得楼层');
    assert.equal(aAliases[0].lastFloor, 25);
    assert.equal(g.getLearnedAliasesForNpc(npcB).length, 0);

    // 关键断言 1：未学会代称的顾远，无论回放第 5 楼还是第 25 楼，排名与分数必须丝毫不变！
    const afterB_f5 = await snapshotRank(npcB, 5);
    const afterB_f25 = await snapshotRank(npcB, 25);
    assert.deepEqual(afterB_f5, beforeB_f5, '未学会该代称的角色在第 5 楼回放时绝不可受影响');
    assert.deepEqual(afterB_f25, beforeB_f25, '未学会该代称的角色在第 25 楼也绝不可受其他角色学习代称影响');

    // 关键断言 2：已学会代称的沈星，回放第 5 楼（习得前）排名也必须丝毫不变！
    const afterA_f5 = await snapshotRank(npcA, 5);
    assert.deepEqual(afterA_f5, beforeA_f5, '角色回放习得代称之前的第 5 楼时绝不可穿越时间生效');

    // 关键断言 3：沈星在第 20 楼同楼对比：学习代称后「小玩意儿 → 银怀表」精准生效，银怀表分数显著高于学习前同楼基线！
    const afterA_f20 = await snapshotRank(npcA, 20);
    const watchAt20 = afterA_f20.find(x => x.factId === 'f_watch');
    const watchBefore20 = beforeA_f20.find(x => x.factId === 'f_watch');
    assert.ok(watchAt20 && (!watchBefore20 || watchAt20.score > watchBefore20.score + 0.03), '沈星在习得楼层及之后应精准提升银怀表得分');
    const directAliasRes = await g.retrieveContextForNpc({ npcId: npcA, queryText: '小玩意儿放在哪了？', currentMsgId: 20, topK: 5 });
    assert.equal(directAliasRes.activeFacts[0]?.factId, 'f_watch', '直接以学到的代称提问时，沈星应把银怀表排在首位');

    // 关键断言 4：旧档（3.1.8 无 npcId）反序列化迁移：无法归属到单一角色的代称被标记 legacyUnscoped，绝不参与召回
    const legacySnap = JSON.parse(JSON.stringify(g.serialize()));
    legacySnap.learnedAliases = [['神秘旧称', { term: '神秘旧称', canonical: '银怀表', count: 2, floor: 1 }]];
    legacySnap.judgeFeedback = [];
    const gLegacy = new LongTermEpistemicGraph();
    gLegacy.deserialize(legacySnap);
    assert.equal(gLegacy.learnedAliases.get('神秘旧称')?.legacyUnscoped, true);
    const gNoAlias = new LongTermEpistemicGraph();
    gNoAlias.deserialize({ ...legacySnap, learnedAliases: [] });
    const resLegacyB = await gLegacy.retrieveContextForNpc({ npcId: npcB, queryText: '神秘旧称放在哪了？', currentMsgId: 25, topK: 5 });
    const resLegacyPlainB = await gNoAlias.retrieveContextForNpc({ npcId: npcB, queryText: '神秘旧称放在哪了？', currentMsgId: 25, topK: 5 });
    assert.equal(
        resLegacyB.activeFacts.find(f => f.factId === 'f_watch')?.score ?? 0,
        resLegacyPlainB.activeFacts.find(f => f.factId === 'f_watch')?.score ?? 0,
        '无法确定归属的旧档代称不得再参与任何角色的召回'
    );

    // 关键断言 5：旧档单人 judgeFeedback 里的无 npcId 代称，读档后应自动精确归属到该唯一说话人
    const legacyAttrSnap = JSON.parse(JSON.stringify(g.serialize()));
    legacyAttrSnap.learnedAliases = [['旧怀表词', { term: '旧怀表词', canonical: '银怀表', count: 1, floor: 10 }]];
    legacyAttrSnap.judgeFeedback = [['["log1","b1","s1"]', {
        floor: 10, ts: 1000, marks: { f_watch: 'hit' }, missedKeys: [],
        changes: [{ npc: npcA, id: 'f_watch', version: 'v1', mark: 'hit', terms: [], base: { noise: 0, terms: [] } }],
        aliases: [{ term: '旧怀表词', canonical: '银怀表' }]
    }]];
    const gAttr = new LongTermEpistemicGraph();
    gAttr.deserialize(legacyAttrSnap);
    assert.equal(gAttr.getLearnedAliasesForNpc(npcA, 10).some(a => a.term === '旧怀表词'), true);
    assert.equal(gAttr.getLearnedAliasesForNpc(npcB, 25).length, 0);
});

test('P0-3 越界强隔离退出召回 + 自动原文复核四分支（恢复 / 隔离 / 自动撤销+级联+一键还原 / 保护人工修改）+ 换页回退', async () => {
    const npcA = '沈星';
    const npcB = '顾远';
    const npcC = '陆离';
    const npcManual = '苏青';

    // 构造 4 类场景的聊天原文
    const chat = [
        { is_user: true, name: '林舟', mes: '说说情况。', extra: {} },
        // Floor 1: 沈星明确亲眼看见铜匣密码（证据充分 -> 应自动恢复）
        { is_user: false, name: npcA, swipe_id: 0, extra: {}, mes: '<ta_zh>沈星亲手打开雾港铜匣，看见里面刻着暗格密码。</ta_zh>' },
        // Floor 2: 沈星在码头和林舟散步（不含酒窖密道地图 -> 证据不足 -> 应保持隔离）
        { is_user: false, name: npcA, swipe_id: 0, extra: {}, mes: '<ta_zh>沈星沿着雾港长堤吹风，看着远处的灯塔。</ta_zh>' },
        // Floor 3: 顾远并不在场，未看见密道地图（确认越界 -> 自动撤销并级联清理陆离转述，但保护苏青手动授权）
        { is_user: false, name: npcA, swipe_id: 0, extra: {}, mes: '<ta_zh>沈星独自在书房摊开密道地图。顾远当时早已离开，毫不知情，没有看见密道地图。</ta_zh>' },
        // Floor 4: 沈星的手动修改记忆（人工保护 -> 裁判误标 leak 时必须受保护并恢复）
        { is_user: false, name: npcA, swipe_id: 0, extra: {}, mes: '<ta_zh>暮色渐深，潮水退去。</ta_zh>' }
    ];

    const h = await bootHarness({ chat: structuredClone(chat), chatId: 'v319-leak-heal', withBridge: false });
    const { ctx, graph, handlers, wandActions: ui, idxSandbox: env } = h;
    Object.assign(ctx, { name1: '林舟', name2: '雾港夜话', chatMetadata: {}, async saveMetadata() {} });
    Object.assign(env.getSettings(), {
        enabled: true, includeTags: 'ta_zh', realtimeBuildMode: 'inline',
        autoJudgeRecall: false, autoApplyJudgeFeedback: true, autoSeedProfileFromLore: false,
        autoHideCoveredFloors: false, llmRerank: false, topK: 8,
        analysisApi: { mode: 'openai-compatible', baseUrl: 'https://judge.invalid/v1', model: 'judge-v319', savedApiKey: 'k' }
    });
    await handlers.get('chat_changed')();

    for (const id of [npcA, npcB, npcC, npcManual]) graph.registerNpc(id);

    // 写入 4 条事实
    await graph.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: [npcA], floorStamp: floorStamp(chat[1]) },
        facts: [{ id: 'f_valid', shortId: 'f1', content: '沈星看见雾港铜匣里刻着暗格密码。', entities: [npcA, '雾港铜匣', '暗格密码'] }],
        epistemicGrants: [{
            npcId: npcA, factId: 'f_valid', sourceType: 'ACTOR', learnedAtMsg: 1,
            verifiedSource: '沈星亲手打开雾港铜匣，看见里面刻着暗格密码。'
        }]
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: { id: 'ev2', messageId: 2, participants: [npcA], floorStamp: floorStamp(chat[2]) },
        facts: [{ id: 'f_ambig', shortId: 'f2', content: '酒窖地下藏有密道地图。', entities: ['酒窖', '密道地图'] }],
        epistemicGrants: [{ npcId: npcA, factId: 'f_ambig', sourceType: 'WITNESS', learnedAtMsg: 2 }]
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: { id: 'ev3', messageId: 3, participants: [npcA], floorStamp: floorStamp(chat[3]) },
        facts: [{ id: 'f_wrong', shortId: 'f3', content: '沈星在书房摊开北港密道地图。', entities: [npcA, '书房', '北港密道地图'], isSecret: true }],
        epistemicGrants: [
            { npcId: npcA, factId: 'f_wrong', sourceType: 'ACTOR', learnedAtMsg: 3, verifiedSource: '沈星独自在书房摊开密道地图。' }
        ]
    }, { skipEmbedding: true });
    // 模拟历史旧建图遗留的错误授权：顾远不在场且正文明确否定
    graph.knowledgeEdges.get(npcB).set('f_wrong', {
        factId: 'f_wrong', sourceType: 'WITNESS', sourceNpc: null, learnedAtMsg: 3, confidence: 0.9, distortedContent: null
    });
    // 陆离通过错误来源顾远听闻了 f_wrong（衍生转述，应随顾远自动撤销级联清理）
    graph.grantKnowledge({ npcId: npcC, factId: 'f_wrong', sourceType: 'HEARSAY', sourceNpc: npcB, learnedAtMsg: 4 });
    // 苏青有作者手动授权（受人工保护，级联与自动纠正绝不可动）
    graph.grantManualKnowledge(npcManual, 'f_wrong', { sourceType: 'HEARSAY', sourceNpc: npcB, learnedAtMsg: 4, confidence: 1 });

    await graph.ingestEvent({
        event: { id: 'ev4', messageId: 4, participants: [npcA], floorStamp: floorStamp(chat[4]) },
        facts: [{ id: 'f_manual', shortId: 'f4', content: '沈星暗中藏着半块玉符。', entities: [npcA, '半块玉符'], isSecret: true }],
        epistemicGrants: []
    }, { skipEmbedding: true });
    graph.grantManualKnowledge(npcA, 'f_manual', { sourceType: 'ACTOR', learnedAtMsg: 4 });

    // 验证 1：未复核前，即使相关度 100%，被标 leak 的记忆也必须立即退出召回、_liveRecall、探针与大事件折叠
    graph.knowledgeEdges.get(npcA).get('f_ambig').leakFlag = { floor: 5, status: 'quarantined', reason: '测试隔离' };
    const rQuarantined = await graph.retrieveContextForNpc({
        npcId: npcA, queryText: '酒窖地下藏有密道地图', currentMsgId: 5, topK: 8
    });
    assert.equal(rQuarantined.activeFacts.some(f => f.factId === 'f_ambig'), false, '隔离中的记忆即使100%关键词命中也必须彻底退出召回');
    assert.equal(_liveRecall(graph, npcA, {
        factId: 'f_ambig', effectiveText: '酒窖地下藏有密道地图。', sourceType: 'WITNESS', learnedAtMsg: 2
    }, 5), false, '_liveRecall 必须拦截隔离中的越界记忆');
    const retro = probeRetroMissedCandidates(graph, {
        speaker: npcA, isSceneMode: false, floor: 5, items: [], runnerUpCandidates: [], queryText: '酒窖密道地图'
    }, '沈星提到了酒窖地下藏有密道地图。');
    assert.equal(retro.some(c => c.factId === 'f_ambig'), false, '事后探针绝不可捞起已隔离的越界记忆');
    assert.equal(computeFactKnowersSignature(graph, 'f_ambig'), null, '已隔离的记忆不得参与大事件折叠');

    // 给四条都挂上待复核标记，运行自动原文复核引擎
    graph.knowledgeEdges.get(npcA).get('f_valid').leakFlag = { floor: 5, status: 'quarantined', reason: '裁判误报' };
    graph.knowledgeEdges.get(npcB).get('f_wrong').leakFlag = { floor: 5, status: 'quarantined', reason: '顾远当时不在场' };
    graph.knowledgeEdges.get(npcA).get('f_manual').leakFlag = { floor: 5, status: 'quarantined', reason: '裁判怀疑秘密越界' };

    const review = graph.reviewFlaggedLeaks([
        { npcId: npcA, factId: 'f_valid' },
        { npcId: npcA, factId: 'f_ambig' },
        { npcId: npcB, factId: 'f_wrong' },
        { npcId: npcA, factId: 'f_manual' }
    ], { chat, storyFilter: { includeTags: 'ta_zh' } });

    assert.equal(review.reviewed, 4);
    assert.equal(review.verified, 1, 'f_valid 原楼引文与在场证据充分 -> 自动恢复');
    assert.equal(review.quarantined, 1, 'f_ambig 原楼正文未见对应内容 -> 保持隔离');
    assert.equal(review.revoked, 1, 'f_wrong 原楼明确否定且不在场 -> 自动撤销');
    assert.equal(review.cascaded, 1, 'f_wrong 衍生转述陆离同步级联清理');
    assert.equal(review.manualProtected, 1, 'f_manual 含人工修改 -> 受保护并自动恢复');

    // 验证四分支落盘状态
    assert.equal(graph.knowledgeEdges.get(npcA).get('f_valid').leakFlag, undefined);
    assert.equal(graph.knowledgeEdges.get(npcA).get('f_manual').leakFlag, undefined);
    assert.equal(graph.knowledgeEdges.get(npcA).get('f_ambig').leakFlag?.status, 'quarantined');
    assert.equal(graph.knowledgeEdges.get(npcA).get('f_ambig').leakFlag?.reviewStatus, 'insufficient');
    assert.equal(graph.knowledgeEdges.get(npcB).has('f_wrong'), false, '顾远错误授权已被自动撤销');
    assert.equal(graph.knowledgeEdges.get(npcC).has('f_wrong'), false, '陆离依赖顾远的转述已级联撤销');
    assert.equal(graph.knowledgeEdges.get(npcManual).has('f_wrong'), true, '苏青的人工手动授权必须被完整保留');
    assert.equal(graph.facts.get('f_wrong').authorRevoked?.includes(npcB), true);

    // 验证序列化 + 去向量备份 + 反序列化后，自动纠错记录完整保留，且可随时一键撤销
    for (const snap of [graph.serialize(), stripEmbeddingsFromSerialized(graph.serialize())]) {
        const gReload = new LongTermEpistemicGraph();
        gReload.deserialize(JSON.parse(JSON.stringify(snap)));
        const list = gReload.listAutoLeakCorrections(npcB);
        assert.equal(list.length, 1);
        assert.equal(list[0].factId, 'f_wrong');
        assert.equal(list[0].cascadedCount, 1);
        const undone = gReload.undoAutoLeakCorrection(npcB, 'f_wrong');
        assert.equal(undone.ok, true);
        assert.equal(undone.restoredCount, 2, '一键撤销必须同时还原顾远与级联清理的陆离');
        assert.equal(gReload.knowledgeEdges.get(npcB).has('f_wrong'), true);
        assert.equal(gReload.knowledgeEdges.get(npcC).has('f_wrong'), true);
        assert.equal(gReload.facts.get('f_wrong').authorRevoked?.includes(npcB) || false, false);
        assert.equal(gReload.listAutoLeakCorrections(npcB).length, 0);
    }

    // 验证面板动作 undoAutoLeakCorrection + 换页回退触发楼层 (flagFloor = 5) 自动还原
    const inspectedB = ui.inspectNpc(npcB);
    assert.equal(inspectedB.autoLeakCorrections.length, 1);
    const inspectedA = ui.inspectNpc(npcA);
    assert.equal(inspectedA.leakAlerts.length, 1);
    assert.equal(inspectedA.leakAlerts[0].factId, 'f_ambig');

    // 回滚触发复核的楼层 5 -> 自动还原顾远和陆离的被撤授权
    graph.rollbackFloor(5);
    assert.equal(graph.knowledgeEdges.get(npcB).has('f_wrong'), true, '回滚触发越界复核的楼层时应自动还原该轮自动撤销');
    assert.equal(graph.knowledgeEdges.get(npcC).has('f_wrong'), true);
    assert.equal(graph.listAutoLeakCorrections(npcB).length, 0);
});
