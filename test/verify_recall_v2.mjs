import * as runtimeModules from './runtime_modules.mjs';
/**
 * Recall v2（阶段 1–4）专项单元与边界隔离测试
 *
 * 覆盖：
 * - 阶段 1：场景查询扩展隔离（不在场他人/他人秘密绝不进入扩展词）、MMR 同事件抑制、v1 开关回退
 * - 阶段 2：recallLog 隔离守门、删楼/换页/回滚/截断/排除角色/序列化往返、currentMsgId 前向隔离、MESSAGE_RECEIVED 与 TELL 自动记次
 * - 阶段 3：角色视角事件段不含客观参与者/扭曲真相词、缓存失效、400 条阈值切换、补充事实不反超锚点、episodeHeaders 预算控制
 * - 阶段 4：二阶认知三条正例 + 四条反例（特殊能力/第三方私传/扭曲防反泄/不在场拒推）、最多 3 条标注配额、群像私有标注、UI 开关与 Token 拆分契约
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    DEFAULT_RECALL_V2_OPTIONS,
    normalizeRecallV2Options,
    buildNpcEpisodes,
    scoreNpcEpisodes,
    selectWithMMR,
    deriveSecondOrderAwareness
} from '../recall_signals.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { loadReplayGraphPayload } from './verify_recall_quality.mjs';
import { generateSyntheticLongStory } from './recall_eval/story_generator.mjs';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as providerApi from '../provider_api.js';
import * as npcRepair from '../npc_repair.js';
import * as transamBridge from '../transam_bridge.js';

// 1. 阶段 1：查询扩展隔离 + MMR 同事件抑制 + 全关回退 v1
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    g.registerNpc('沈星');
    g.registerNpc('白霜');

    // 沈星独知的绝密事实
    await g.ingestEvent({
        event: { id: 'e_sec_s', messageId: 10, participants: ['沈星'] },
        facts: [{
            id: 'f_sec_s',
            content: '沈星把金库密码9472藏进钢琴踏板。',
            entities: ['沈星', '金库密码9472', '钢琴踏板'],
            keywords: ['金库密码9472', '钢琴踏板'],
            isSecret: true,
            narrative: { key: '沈星密档', status: 'open', importance: 3 }
        }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_sec_s', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 陆离已知的公开工作记忆（与白霜）
    await g.ingestEvent({
        event: { id: 'e_pub_l', messageId: 12, participants: ['陆离', '白霜'] },
        facts: [{
            id: 'f_pub_l',
            content: '陆离与白霜约定明晚去旧船坞取回铁箱。',
            entities: ['陆离', '白霜', '旧船坞', '铁箱'],
            keywords: ['旧船坞', '铁箱'],
            narrative: { key: '旧船坞约定', status: 'open', importance: 3 }
        }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_pub_l', sourceType: 'ACTOR' },
            { npcId: '白霜', factId: 'f_pub_l', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    // 隔离校验 1：陆离不在 presentNpcs（['沈星', '白霜']）中，查指代句绝不能借到沈星的秘密
    const resIsolated = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '上次那件事的密码是多少？',
        currentMsgId: 20,
        topK: 8,
        queryContext: { presentNpcs: ['沈星', '白霜'] }
    });
    assert.ok(!resIsolated.activeFacts.some(f => f.factId === 'f_sec_s'), '阶段1隔离：陆离绝不能通过查询扩展召回沈星的绝密事实');

    // 补充少量普通日常背景，模拟真实词频分布
    for (let b = 0; b < 12; b++) {
        const bId = `f_bg_s1_${b}`;
        await g.ingestEvent({
            event: { id: `ev_bg_s1_${b}`, messageId: 14 + b, participants: ['陆离'] },
            facts: [{ id: bId, content: `日常巡检记录${b}：陆离在南门茶铺核对货单。`, entities: ['陆离', '南门茶铺'], keywords: ['南门茶铺', '货单'] }],
            epistemicGrants: [{ npcId: '陆离', factId: bId, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }

    // 同一事件 8 条近义事实 + 另一事件关联事实 -> MMR 必须保住另一事件
    const clusterFacts = [];
    const clusterGrants = [];
    for (let i = 0; i < 8; i++) {
        const fid = `f_dup_${i}`;
        clusterFacts.push({
            id: fid,
            content: `钟楼失火勘查记录${i}：陆离检查焦木与铁锁，确认钟楼失火现场痕迹与异常线索。`,
            entities: ['陆离', '钟楼失火'],
            keywords: ['钟楼失火', '焦木', '铁锁', '异常线索']
        });
        clusterGrants.push({ npcId: '陆离', factId: fid, sourceType: 'ACTOR' });
    }
    await g.ingestEvent({
        event: { id: 'ev_dup_cluster', messageId: 30, participants: ['陆离'] },
        facts: clusterFacts,
        epistemicGrants: clusterGrants
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_distinct_clue', messageId: 28, participants: ['陆离'] },
        facts: [{
            id: 'f_distinct_clue',
            content: '钟楼失火前十分钟，有人看见蒙面人提着煤油桶在钟楼失火现场外徘徊，留下异常线索。',
            entities: ['钟楼失火', '蒙面人'],
            keywords: ['钟楼失火', '异常线索', '煤油桶']
        }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_distinct_clue', sourceType: 'WITNESS' }]
    }, { skipEmbedding: true });

    const resMmr = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '钟楼失火现场焦木铁锁的异常线索是什么？',
        currentMsgId: 35,
        topK: 4,
        recallOptions: { queryExpansion: true, mmr: true, strength: false, salience: false, episodes: false, theoryOfMind: false }
    });
    assert.ok(resMmr.activeFacts.some(f => f.factId === 'f_distinct_clue'), '阶段1 MMR：另一事件的独立线索必须进入 Top-4，不被同事件 8 条近义事实挤出');
    const dupInTop4 = resMmr.activeFacts.filter(f => !f.isHopExpanded && f.factId.startsWith('f_dup_')).length;
    assert.ok(dupInTop4 < 4, '阶段1 MMR：同事件重复事实不得霸占全部 Top-4 名额');

    // 全关回退 v1 检查
    const resV1 = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '钟楼失火现场焦木铁锁',
        currentMsgId: 35,
        topK: 4,
        recallOptions: { queryExpansion: false, mmr: false, strength: false, salience: false, episodes: false, episodeHeaders: false, theoryOfMind: false }
    });
    assert.equal(resV1.activeFacts[0].scoreBreakdown.salience, 0, '阶段1回退：关闭 salience/strength 时分项必须归 0');
    assert.equal(resV1.activeFacts[0].scoreBreakdown.strength, 0);
}

// 2. 阶段 2：recallLog 隔离守门、前向隔离、全生命周期一致性（删楼/换页/回滚/截断/排除/序列化）
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    g.registerNpc('沈星');

    await g.ingestEvent({
        event: { id: 'ev_2_0', messageId: 1, participants: ['陆离'] },
        facts: [{ id: 'f_s1', content: '陆离藏起青铜怀表。', entities: ['陆离', '青铜怀表'], keywords: ['青铜怀表'], isSecret: true }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_s1', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_2_4', messageId: 4, participants: ['陆离'] },
        facts: [{ id: 'f_s4', content: '第4楼实时事件。', entities: ['陆离'], keywords: ['实时'] }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_s4', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 隔离守门：沈星没有 f_s1 的认知边，绝不可写入 recallLog，也绝不创建新边
    assert.equal(g.recordRecallUsage(5, '沈星', ['f_s1']), 0, '阶段2隔离：未知情角色绝不可记录 recallLog');
    assert.equal(g.knowledgeEdges.get('沈星')?.has('f_s1') || false, false, '阶段2隔离：recordRecallUsage 绝不创建新边');
    // 未来楼层事件不可在更早楼层被记录
    assert.equal(g.recordRecallUsage(2, '陆离', ['f_s4']), 0, '阶段2隔离：不可在事实发生前的楼层记录提及');

    // 在楼 4 和楼 10 记录陆离对 f_s1 的提及
    assert.equal(g.recordRecallUsage(4, '陆离', ['f_s1']), 1);
    assert.equal(g.recordRecallUsage(10, '陆离', ['f_s1']), 1);

    // 前向隔离：在 currentMsgId = 3 检索时，楼 4 和楼 10 的提及绝不可生效
    const rEarly = await g.retrieveContextForNpc({ npcId: '陆离', queryText: '青铜怀表', currentMsgId: 3, topK: 4 });
    const itemEarly = rEarly.activeFacts.find(f => f.factId === 'f_s1');
    assert.equal(itemEarly?.scoreBreakdown?.mentionCount, 0, '阶段2前向隔离：currentMsgId=3 时绝不可偷看第 4、10 楼的提及');
    assert.equal(itemEarly?.scoreBreakdown?.strength, 0);

    // 在 currentMsgId = 12 检索时，两次提及均生效
    const rLate = await g.retrieveContextForNpc({ npcId: '陆离', queryText: '青铜怀表', currentMsgId: 12, topK: 4 });
    const itemLate = rLate.activeFacts.find(f => f.factId === 'f_s1');
    assert.equal(itemLate?.scoreBreakdown?.mentionCount, 2, '阶段2：currentMsgId=12 时应统计到 2 次历史提及');
    assert.ok(itemLate.scoreBreakdown.strength > 0.5);

    // 换页快照 + 序列化往返保留 recallLog
    g.switchSwipeBranch(4, 0, 1);
    assert.equal(g.recallLog.has(4), false, '阶段2换页：切走 swipe 0 后第 4 楼 recallLog 应暂清');
    const serialized = JSON.parse(JSON.stringify(g.serialize({ includeEmbeddings: false })));
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(serialized);
    assert.equal(restored.recallLog.get(10)?.get('陆离')?.has('f_s1'), true, '阶段2序列化：活跃 recallLog 必须往返保留');
    assert.equal(restored.switchSwipeBranch(4, 1, 0), true);
    assert.equal(restored.recallLog.get(4)?.get('陆离')?.has('f_s1'), true, '阶段2换页序列化：切回 swipe 0 后第 4 楼 recallLog 必须完整恢复');

    // 删楼平移：删除第 2 楼 -> 原楼 4 移至楼 3，原楼 10 移至楼 9
    restored.shiftFloorsAfterDelete(2);
    assert.equal(restored.recallLog.get(3)?.get('陆离')?.has('f_s1'), true, '阶段2删楼：原楼 4 的 recallLog 必须平移到楼 3');
    assert.equal(restored.recallLog.get(9)?.get('陆离')?.has('f_s1'), true, '阶段2删楼：原楼 10 的 recallLog 必须平移到楼 9');
    assert.equal(restored.recallLog.has(10), false);

    // 截断：truncateFromFloor(5) 必须清除楼 9 但保留楼 3
    restored.truncateFromFloor(5);
    assert.equal(restored.recallLog.has(9), false, '阶段2截断：>=5 楼的 recallLog 必须清除');
    assert.equal(restored.recallLog.get(3)?.get('陆离')?.has('f_s1'), true, '阶段2截断：<5 楼的 recallLog 应保留');

    // 撤销知识 / 排除角色同步清理 recallLog
    restored.revokeKnowledge('陆离', 'f_s1');
    assert.equal(restored.recallLog.has(3), false, '阶段2撤销：撤销认知边后对应 recallLog 必须清理');

    // 旧存档无 recallLog 字段向后兼容
    delete serialized.recallLog;
    const legacy = new LongTermEpistemicGraph();
    legacy.deserialize(serialized);
    assert.equal(legacy.recallLog.size, 0, '阶段2向后兼容：旧存档缺失 recallLog 时视为空 Map');
}

// 3. 阶段 3：角色视角事件段隔离（绝不含客观参与者/扭曲真相词）、缓存失效、400 条阈值与段标题预算
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    g.registerNpc('隐藏刺客');
    g.registerNpc('沈星');

    // 客观 participants 包含 隐藏刺客，但扭曲传话给陆离时绝不含 隐藏刺客 和 真相暗语
    await g.ingestEvent({
        event: { id: 'ev_ep_iso', messageId: 10, timestamp: '第1天 夜里', participants: ['沈星', '隐藏刺客'] },
        facts: [{
            id: 'f_ep_truth',
            content: '沈星看见隐藏刺客在码头藏匿炸药密码9988。',
            entities: ['沈星', '隐藏刺客', '炸药密码9988'],
            keywords: ['隐藏刺客', '炸药密码9988']
        }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_ep_truth', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.propagateFact({
        fromNpcId: '沈星',
        toNpcId: '陆离',
        factId: 'f_ep_truth',
        learnedAtMsg: 12,
        partialOrDistortedText: '沈星告诉陆离，码头夜里只是货箱翻倒了。'
    });

    const visibleForLu = new Map();
    const edgeLu = g.knowledgeEdges.get('陆离').get('f_ep_truth');
    const factObj = g.facts.get('f_ep_truth');
    visibleForLu.set('f_ep_truth', {
        fact: factObj,
        edge: edgeLu,
        text: edgeLu.distortedContent,
        terms: new Set(['沈星', '码头', '货箱', '翻倒']),
        entities: []
    });
    const eps = buildNpcEpisodes({ visible: visibleForLu, selfNames: new Set(['陆离']) });
    assert.equal(eps.length, 1);
    assert.equal(eps[0].visibleEntities.has('隐藏刺客'), false, '阶段3隔离：事件段可见实体绝不可泄漏客观 participants');
    assert.equal(eps[0].visibleEntities.has('炸药密码9988'), false, '阶段3隔离：事件段可见实体绝不可泄漏扭曲传话背后的真相实体');
    assert.ok(!eps[0].title.includes('隐藏刺客') && !eps[0].title.includes('9988'));

    // 400 条阈值测试：当前仅 1 条可见事实，不得触发事件段两阶段加权
    const rSmall = await g.retrieveContextForNpc({ npcId: '陆离', queryText: '货箱翻倒', currentMsgId: 20, topK: 4 });
    assert.equal(rSmall.activeFacts[0]?.scoreBreakdown?.fromEpisode || false, false, '阶段3阈值：可见事实 <= 400 条时不触发事件段两阶段召回');

    // 超过 400 条后触发事件段并校验缓存失效 + episodeHeaders 字符预算
    const bulkFacts = [];
    const bulkGrants = [];
    for (let i = 0; i < 420; i++) {
        const fid = `f_bulk_${i}`;
        bulkFacts.push({
            id: fid,
            messageId: 20 + Math.floor(i / 2),
            content: `第${i}项巡查记录，陆离核对灯塔物资编号M${i}。`,
            entities: ['陆离', '灯塔', `编号M${i}`],
            keywords: ['灯塔', `编号M${i}`]
        });
        bulkGrants.push({ npcId: '陆离', factId: fid, sourceType: 'ACTOR', learnedAtMsg: 20 + Math.floor(i / 2) });
    }
    await g.ingestEvent({
        event: { id: 'ev_bulk_ep', messageId: 20, participants: ['陆离'] },
        facts: bulkFacts,
        epistemicGrants: bulkGrants
    }, { skipEmbedding: true });

    const verBefore = g.graphVersion;
    const rLarge = await g.retrieveContextForNpc({ npcId: '陆离', queryText: '编号M410', currentMsgId: 300, topK: 6 });
    assert.ok(g._episodeCache.size > 0, '阶段3缓存：可见事实 > 400 时应建立事件段缓存');
    assert.ok(rLarge.activeFacts.some(f => Boolean(f.episodeId && f.episodeTitle)), '阶段3：>400 条可见事实时返回候选应带 episodeId 与 episodeTitle');

    g.rollbackFloor(220);
    assert.ok(g.graphVersion > verBefore, '阶段3缓存失效：rollbackFloor 必须递增 graphVersion');
    assert.equal(g._episodeCache.size, 0, '阶段3缓存失效：图谱变更必须清空旧事件段缓存');

    // episodeHeaders 预算校验：严格不超过 maxPromptChars
    const promptWithHeaders = g.buildEpistemicPrompt({
        npcId: '陆离',
        activeFacts: rLarge.activeFacts,
        historicalFacts: [],
        maxPromptChars: 900,
        recallOptions: { episodeHeaders: true }
    });
    assert.ok(promptWithHeaders.length <= 900, `阶段3预算：含事件段标题的注入长度(${promptWithHeaders.length})不得超过 maxPromptChars(900)`);
}

// 4. 阶段 4：二阶认知（3 条正例 + 4 条反例 + 最多 3 条配额 + 群像私有标注）
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    g.registerNpc('白霜');
    g.setAbilities('白霜', ['唇语']);
    g.registerNpc('沈星');

    // 正例 1a：A 如实告诉过 B（未扭曲）-> told_by_self + 共知措辞
    await g.ingestEvent({
        event: { id: 'ev_t1_exact', messageId: 9, participants: ['陆离'] },
        facts: [{ id: 'f_t1_exact', content: '陆离查到北塔顶层挂着黄铜警钟。', entities: ['陆离', '黄铜警钟'], keywords: ['黄铜警钟'] }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_t1_exact', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.propagateFact({ fromNpcId: '陆离', toNpcId: '白霜', factId: 'f_t1_exact', learnedAtMsg: 11 });

    // 正例 1b（Codex #2 P1）：A 告诉过 B 一个扭曲/删节版本 -> told_distorted_by_self，绝不标"白霜也知道"，也绝不反泄 B 的扭曲词
    await g.ingestEvent({
        event: { id: 'ev_t1', messageId: 10, participants: ['陆离'] },
        facts: [{ id: 'f_t1', content: '陆离发现真正暗道在礼拜堂地下。', entities: ['陆离', '礼拜堂'], keywords: ['礼拜堂', '暗道'] }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_t1', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.propagateFact({
        fromNpcId: '陆离',
        toNpcId: '白霜',
        factId: 'f_t1',
        learnedAtMsg: 12,
        partialOrDistortedText: '陆离随口对白霜谎称暗道在西门枯井（白霜独有扭曲词XYZ）。'
    });

    // 正例 2：B 告诉过 A
    await g.ingestEvent({
        event: { id: 'ev_t2', messageId: 14, participants: ['白霜'] },
        facts: [{ id: 'f_t2', content: '白霜查出港口守卫子时换班。', entities: ['白霜', '港口守卫'], keywords: ['港口守卫', '换班'] }],
        epistemicGrants: [{ npcId: '白霜', factId: 'f_t2', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.propagateFact({ fromNpcId: '白霜', toNpcId: '陆离', factId: 'f_t2', learnedAtMsg: 15 });

    // 正例 3：A 与 B 共同公开亲历
    await g.ingestEvent({
        event: { id: 'ev_t3', messageId: 18, participants: ['陆离', '白霜'] },
        facts: [{ id: 'f_t3', content: '陆离与白霜在广场共同签收了公函。', entities: ['陆离', '白霜', '公函'], keywords: ['广场', '公函'] }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_t3', sourceType: 'ACTOR' },
            { npcId: '白霜', factId: 'f_t3', sourceType: 'WITNESS' }
        ]
    }, { skipEmbedding: true });

    // 正例 4（用于检验最多 3 条配额）：再加一条共同公开亲历
    await g.ingestEvent({
        event: { id: 'ev_t4', messageId: 19, participants: ['陆离', '白霜'] },
        facts: [{ id: 'f_t4', content: '陆离与白霜在广场看到了红色信号弹。', entities: ['陆离', '白霜', '红色信号弹'], keywords: ['红色信号弹'] }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_t4', sourceType: 'ACTOR' },
            { npcId: '白霜', factId: 'f_t4', sourceType: 'WITNESS' }
        ]
    }, { skipEmbedding: true });

    // 反例 1：同场但白霜靠唇语察觉细微事实 -> 绝不可给陆离标注"白霜也知道"
    await g.ingestEvent({
        event: { id: 'ev_neg1', messageId: 20, participants: ['陆离', '白霜'] },
        facts: [{
            id: 'f_neg1',
            content: '陆离在喧闹大厅低声自语暗格口令7788。',
            entities: ['陆离', '暗格口令7788'],
            keywords: ['暗格口令7788'],
            subtle: true,
            requiresAbilities: ['唇语'],
            isSecret: true
        }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_neg1', sourceType: 'ACTOR' },
            { npcId: '白霜', factId: 'f_neg1', sourceType: 'WITNESS', noticedCue: '远距离唇语读出' }
        ]
    }, { skipEmbedding: true });

    // 反例 2：第三方沈星私下转告白霜，陆离不知情 -> 绝不可标注"白霜也知道"
    await g.ingestEvent({
        event: { id: 'ev_neg2', messageId: 22, participants: ['陆离', '沈星'] },
        facts: [{ id: 'f_neg2', content: '陆离私下交给沈星一把红铜钥匙。', entities: ['陆离', '沈星', '红铜钥匙'], keywords: ['红铜钥匙'], isSecret: true }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_neg2', sourceType: 'ACTOR' },
            { npcId: '沈星', factId: 'f_neg2', sourceType: 'WITNESS' }
        ]
    }, { skipEmbedding: true });
    g.propagateFact({ fromNpcId: '沈星', toNpcId: '白霜', factId: 'f_neg2', learnedAtMsg: 24 });

    // 反例 5（Codex #4 P2）：同场暗中偷看 isSecret 事实 -> 绝不可推导为公开共同在场
    await g.ingestEvent({
        event: { id: 'ev_neg_secret', messageId: 25, participants: ['陆离', '白霜'] },
        facts: [{
            id: 'f_neg_secret',
            content: '陆离私下把暗号纸条塞进鞋跟，白霜在门缝后暗中目击了全过程。',
            entities: ['陆离', '暗号纸条'],
            keywords: ['暗号纸条'],
            isSecret: true
        }],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_neg_secret', sourceType: 'ACTOR' },
            { npcId: '白霜', factId: 'f_neg_secret', sourceType: 'WITNESS' }
        ]
    }, { skipEmbedding: true });

    const { byFactId, totalAnnotated } = deriveSecondOrderAwareness({
        graph: g,
        resolvedNpc: '陆离',
        selectedFacts: [
            { factId: 'f_t1_exact', score: 0.96 },
            { factId: 'f_t1', score: 0.95 },
            { factId: 'f_t2', score: 0.90 },
            { factId: 'f_t3', score: 0.85 },
            { factId: 'f_t4', score: 0.80 },
            { factId: 'f_neg1', score: 0.99 },
            { factId: 'f_neg2', score: 0.98 },
            { factId: 'f_neg_secret', score: 0.97 }
        ],
        presentNpcs: ['陆离', '白霜'],
        currentMsgId: 30,
        maxAnnotations: 3
    });

    assert.equal(byFactId.get('f_t1_exact')?.entries?.[0]?.relation, 'told_by_self', '阶段4正例1a：如实告知必须识别为 told_by_self');
    assert.ok(byFactId.get('f_t1_exact')?.entries?.[0]?.label.includes('白霜也知道：你告诉过白霜'));
    assert.equal(byFactId.get('f_t1')?.entries?.[0]?.relation, 'told_distorted_by_self', 'Codex #2 (P1)：扭曲转述必须识别为 told_distorted_by_self');
    assert.ok(!byFactId.get('f_t1')?.entries?.[0]?.label.includes('白霜也知道'), 'Codex #2 (P1)：扭曲转述绝不可标为"白霜也知道"共知措辞');
    assert.equal(byFactId.get('f_t2')?.entries?.[0]?.relation, 'told_by_other', '阶段4正例2：B 告诉过 A 必须识别为 told_by_other');
    assert.equal(byFactId.get('f_t3')?.entries?.[0]?.relation, 'co_present', '阶段4正例3：共同公开亲历必须识别为 co_present');
    assert.equal(byFactId.has('f_neg1'), false, '阶段4反例1：细微+唇语事实绝不可标注共同在场知情');
    assert.equal(byFactId.has('f_neg2'), false, '阶段4反例2：第三人私下传播绝不可标注对方知情');
    assert.equal(byFactId.has('f_neg_secret'), false, 'Codex #4 (P2)：isSecret 暗中目击绝不可标注公开共同在场');
    assert.equal(totalAnnotated, 3, '阶段4配额：最多注入 3 条二阶认知标注');
    assert.equal(byFactId.get('f_t4')?.inject, false, '阶段4配额：第 4 条得分较低事实的 inject 应为 false');

    // 反例 3：陆离不在 presentNpcs 中时绝不推导
    const absentTom = deriveSecondOrderAwareness({
        graph: g,
        resolvedNpc: '陆离',
        selectedFacts: [{ factId: 'f_t1', score: 1 }],
        presentNpcs: ['白霜', '沈星'],
        currentMsgId: 30
    });
    assert.equal(absentTom.byFactId.size, 0, '阶段4反例3：当前角色不在 presentNpcs 时绝不推导二阶认知');

    // 反例 4：A 的提示词中扭曲转述给出非共知提示，绝不标"也知道"也绝不泄漏 B 听到的扭曲文本
    const rLu = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '礼拜堂地下暗道',
        currentMsgId: 30,
        topK: 4,
        queryContext: { presentNpcs: ['陆离', '白霜'] }
    });
    const promptLu = g.buildEpistemicPrompt({ npcId: '陆离', activeFacts: rLu.activeFacts, historicalFacts: [] });
    assert.ok(promptLu.includes('你曾向白霜转述过删节或不同版本'), 'Codex #2 (P1)：扭曲转述应使用非共知转述提示');
    assert.ok(!promptLu.includes('白霜也知道：你告诉过白霜'), 'Codex #2 (P1)：扭曲转述绝不可标为共享已知');
    assert.ok(!promptLu.includes('白霜独有扭曲词XYZ'), '阶段4反例4：二阶标注绝不可反向泄漏对方听到的扭曲文本');

    // 群像模式：私有条目（例如双方看到的版本不同）同样附加非共知转述标注
    const scenePrompt = await g.buildSceneEpistemicPrompt(['陆离', '白霜'], 30, '礼拜堂暗道', { topK: 4 });
    assert.ok(scenePrompt.includes('你曾向白霜转述过删节或不同版本'), '阶段4群像：私有条目必须附带准确的非共知转述标注');
}

// 5. 端到端沙箱：MESSAGE_RECEIVED 回复落定自动写 recallLog + TELL 记次 + saveConfig recallV2 + UI 开关契约
{
    let source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const handlers = new Map();
    let readyPromise;
    let mountedActions = null;
    let graphInstance = null;
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'manual',
            activeSpeaker: '陆离',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            recallV2: {}
        }
    };
    const context = {
        chatId: 'rv2-e2e',
        getCurrentChatId: () => 'rv2-e2e',
        name2: '陆离',
        characters: [{ name: '陆离' }],
        chat: [
            { is_user: true, name: '玩家', mes: '那枚翡翠袖扣还在吗？' }
        ],
        chatMetadata: {},
        saveChat: async () => {},
        saveMetadata: async () => {}
    };
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        ...npcRepair,
        ...transamBridge,
        auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
        encryptProviderKey: async () => ({}),
        decryptProviderKey: async () => '',
        sameVaultBinding: () => true,
        validVault: () => false,
        confirmProviderSettingsSave: async () => ({ ok: true }),
        enqueueProviderSave: async (fn) => fn(),
        ensureDisplayHideRegex: () => false,
        createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        mountMemoryWand: (a) => { mountedActions = a; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        console,
        URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
        toastr: { info() {}, warning() {}, error() {}, success() {} },
        jQuery: (arg) => {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
        },
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: () => {},
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
        EmbeddingService: class { async embedText() { return null; } },
        LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(); return graphInstance; } },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;
    await handlers.get('chat_changed')();

    graphInstance.registerNpc('陆离');
    graphInstance.registerNpc('白霜');
    await graphInstance.ingestEvent({
        event: { id: 'ev_cuff', messageId: 0, participants: ['陆离'] },
        facts: [{ id: 'f_cuff', content: '陆离把翡翠袖扣缝进了大衣内衬。', entities: ['陆离', '翡翠袖扣', '大衣内衬'], keywords: ['翡翠袖扣', '大衣内衬'] }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_cuff', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 1) 拦截器运行后，recallLog 仍应为空（绝不在召回期写图谱）
    await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    assert.equal(graphInstance.recallLog.size, 0, '阶段2落定原则：拦截器召回期绝不可写 recallLog');

    // 2) 收到助手回复（提及翡翠袖扣），落定后自动写入 recallLog[1]
    context.chat.push({ is_user: false, name: '陆离', mes: '陆离摸了摸大衣内衬，确认那枚翡翠袖扣还在。' });
    await handlers.get('message_received')(1);
    assert.equal(graphInstance.recallLog.get(1)?.get('陆离')?.has('f_cuff'), true, '阶段2落定：回复正文提及注入事实时必须写入对应楼层 recallLog');

    // 3) saveConfig 正确保存 recallV2 开关
    await mountedActions.saveConfig({ recallV2: { mmr: false, theoryOfMind: false } });
    assert.equal(settings['st-epistemic-graph-rag'].recallV2.mmr, false);
    assert.equal(settings['st-epistemic-graph-rag'].recallV2.theoryOfMind, false);
    assert.deepEqual(normalizeRecallV2Options(settings['st-epistemic-graph-rag'].recallV2).queryExpansion, DEFAULT_RECALL_V2_OPTIONS.queryExpansion);

    // 4) 核对 memory_panel.js 具备全部 7 个 Recall v2 开关与概览 Token 拆分
    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    for (const k of ['queryExpansion', 'mmr', 'strength', 'salience', 'episodes', 'episodeHeaders', 'theoryOfMind']) {
        assert.ok(panelSrc.includes(`data-config-field="recallV2.${k}"`), `面板必须包含 recallV2.${k} 独立开关`);
    }
    assert.ok(panelSrc.includes('episodeHeaderTokens') && panelSrc.includes('tomAnnotationTokens'), '概览页 Token 拆分必须展示段标题与二阶认知标注占比');
}

// 6. Codex Recall v2 审查 17 项专项回归测试（#1, #3, #5–#17；#2 和 #4 已在第 4 节覆盖）
{
    // Codex #1 [P1]: 超过 400 条可见事实时，grantKnowledge 替换已有认知边必须失效事件段缓存，绝不残留旧标题词
    {
        const g1 = new LongTermEpistemicGraph();
        g1.registerNpc('陆离');
        g1.registerNpc('沈星');
        const facts = [];
        const grants = [];
        for (let i = 0; i < 405; i++) {
            const fid = `f_c1_${i}`;
            facts.push({
                id: fid,
                messageId: i + 1,
                content: `日常记录${i}，在旧仓库盘点货箱${i}。`,
                entities: ['陆离', `货箱${i}`],
                keywords: [`货箱${i}`]
            });
            grants.push({ npcId: '陆离', factId: fid, sourceType: 'ACTOR', learnedAtMsg: i + 1 });
        }
        await g1.ingestEvent({ event: { id: 'ev_c1_bulk', messageId: 1, participants: ['陆离'] }, facts, epistemicGrants: grants }, { skipEmbedding: true });
        await g1.ingestEvent({
            event: { id: 'ev_c1_target', messageId: 500, participants: ['沈星', '陆离'] },
            facts: [{
                id: 'f_c1_target',
                content: '沈星查明8877的来源。',
                entities: ['8877'],
                keywords: ['8877']
            }],
            epistemicGrants: [
                { npcId: '沈星', factId: 'f_c1_target', sourceType: 'ACTOR' },
                { npcId: '陆离', factId: 'f_c1_target', sourceType: 'HEARSAY', sourceNpc: '沈星', distortedContent: '8877 8877 秘密' }
            ]
        }, { skipEmbedding: true });
        const rBefore = await g1.retrieveContextForNpc({ npcId: '陆离', queryText: '8877', currentMsgId: 505, topK: 4 });
        const beforeTitle = rBefore.activeFacts.find(f => f.factId === 'f_c1_target')?.episodeTitle || '';
        assert.ok(beforeTitle.includes('8877'), `Codex #1 前置：初次缓存的事件段标题应含旧词项 8877，实际=${beforeTitle}`);
        const verBefore = g1.graphVersion;

        // 替换已有认知边为新扭曲内容（可见数与 factSeq 均不变！）
        g1.grantKnowledge({
            npcId: '陆离',
            factId: 'f_c1_target',
            sourceType: 'HEARSAY',
            sourceNpc: '沈星',
            learnedAtMsg: 500,
            distortedContent: '红木茶盒 9966'
        });
        assert.ok(g1.graphVersion > verBefore, 'Codex #1 (P1)：grantKnowledge 替换边后必须递增 graphVersion');
        assert.equal(g1._episodeCache.size, 0, 'Codex #1 (P1)：grantKnowledge 替换边后必须清空事件段缓存');
        const rAfter = await g1.retrieveContextForNpc({ npcId: '陆离', queryText: '9966', currentMsgId: 505, topK: 4 });
        const afterTitle = rAfter.activeFacts.find(f => f.factId === 'f_c1_target')?.episodeTitle || '';
        assert.ok(!afterTitle.includes('8877'), `Codex #1 (P1)：边替换后同楼层再次召回，事件段标题绝不可残留旧词项 8877，实际=${afterTitle}`);
        assert.ok(afterTitle.includes('9966'), `Codex #1 (P1)：新事件段标题应反映替换后的新词项 9966，实际=${afterTitle}`);
    }

    // Codex #5 [P2] & #15 [P3]: backend_sync.stripEmbeddingsFromSerialized 与 graph_io export/import + --replay-graph 公开备份加载均保留 recallLog
    {
        const g5 = new LongTermEpistemicGraph();
        g5.registerNpc('陆离');
        await g5.ingestEvent({
            event: { id: 'ev_c5', messageId: 2, participants: ['陆离'] },
            facts: [{ id: 'f_c5', content: '陆离记下钟楼密码。', entities: ['陆离', '钟楼密码'], keywords: ['钟楼密码'] }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f_c5', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        await g5.ingestEvent({
            event: { id: 'ev_c5_live', messageId: 3, participants: ['陆离'] },
            facts: [{ id: 'f_c5_live', content: '陆离在港口留下一封密信。', entities: ['陆离', '密信'], keywords: ['密信'] }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f_c5_live', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        g5.recordRecallUsage(2, '陆离', ['f_c5']);
        g5.recordRecallUsage(6, '陆离', ['f_c5_live']);
        g5.switchSwipeBranch(2, 0, 1);

        // backend_sync 往返同时保留顶层 recallLog 与 swipeBranches[].recallLog
        const stripped = backendSync.stripEmbeddingsFromSerialized(g5.serialize({ includeEmbeddings: false }));
        assert.ok(Array.isArray(stripped.recallLog) && stripped.recallLog.length === 1, 'Codex #5: stripEmbeddingsFromSerialized 必须保留顶层 recallLog');
        const g5Backend = new LongTermEpistemicGraph();
        g5Backend.deserialize(stripped);
        assert.equal(g5Backend.recallLog.get(6)?.get('陆离')?.has('f_c5_live'), true, 'Codex #5: 从后端轻量备份恢复后顶层 recallLog 必须完整保留');
        assert.equal(g5Backend.switchSwipeBranch(2, 1, 0), true);
        assert.equal(g5Backend.recallLog.get(2)?.get('陆离')?.has('f_c5'), true, 'Codex #5: 从后端轻量备份恢复后换页快照中的 recallLog 也必须保留');

        // 切回 swipe 0，测 graph_io 公开导出/导入 + verify_recall_quality 的 loadReplayGraphPayload
        g5.switchSwipeBranch(2, 1, 0);
        const exportedJson = exportGraphJson(g5);
        const g5Imported = new LongTermEpistemicGraph();
        await importGraphJson(exportedJson, g5Imported);
        assert.equal(g5Imported.recallLog.get(6)?.get('陆离')?.has('f_c5_live'), true, 'Codex #5: exportGraphJson/importGraphJson 必须保留 recallLog');

        const replayedGraph = await loadReplayGraphPayload(JSON.parse(exportedJson));
        assert.equal(replayedGraph.facts.has('f_c5_live'), true, 'Codex #15: loadReplayGraphPayload 必须支持加载设置页 exportGraphJson 公开备份');
        assert.equal(replayedGraph.recallLog.get(6)?.get('陆离')?.has('f_c5_live'), true, 'Codex #15: 回放公开备份时必须保留 recallLog');
    }

    // Codex #6 [P2]: 同楼新建事实被同楼 TELL 记入 recallLog -> switchSwipeBranch 切走再切回，提及记录不得被 rollbackFloor 误删
    {
        const g6 = new LongTermEpistemicGraph();
        g6.registerNpc('陆离');
        g6.registerNpc('沈星');
        await g6.ingestEvent({
            event: { id: 'ev_c6', messageId: 10, participants: ['陆离', '沈星'] },
            facts: [{ id: 'f_c6', content: '楼10新发现的红漆匣子。', entities: ['陆离', '红漆匣子'], keywords: ['红漆匣子'] }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f_c6', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        g6.propagateFact({ fromNpcId: '陆离', toNpcId: '沈星', factId: 'f_c6', learnedAtMsg: 10 });
        g6.recordRecallUsage(10, '陆离', ['f_c6']);

        g6.switchSwipeBranch(10, 0, 1);
        assert.equal(g6.facts.has('f_c6'), false);
        assert.equal(g6.switchSwipeBranch(10, 1, 0), true);
        assert.equal(g6.facts.has('f_c6'), true);
        assert.equal(g6.recallLog.get(10)?.get('陆离')?.has('f_c6'), true, 'Codex #6: 切回保存的换页分支后，本楼新建事实的 recallLog 提及必须完整保留');
    }

    // Codex #7 [P2]: 回滚某角色习得旧事实的楼层后，必须按 (npcId, factId) 清理该角色的旧 recallLog；重新习得后绝不计入早于新边的旧提及
    {
        const g7 = new LongTermEpistemicGraph();
        g7.registerNpc('陆离');
        g7.registerNpc('沈星');
        await g7.ingestEvent({
            event: { id: 'ev_c7_origin', messageId: 2, participants: ['陆离'] },
            facts: [{ id: 'f_c7', content: '陆离在钟楼藏了黄铜钥匙。', entities: ['陆离', '黄铜钥匙'], keywords: ['黄铜钥匙'] }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f_c7', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        // 楼 5 传给沈星，楼 8 沈星提及 f_c7
        g7.propagateFact({ fromNpcId: '陆离', toNpcId: '沈星', factId: 'f_c7', learnedAtMsg: 5 });
        g7.recordRecallUsage(8, '沈星', ['f_c7']);
        g7.recordRecallUsage(8, '陆离', ['f_c7']);

        // 回滚楼 5（撤回沈星在楼 5 的认知边，但 f_c7 与陆离的边依然存活）
        g7.rollbackFloor(5);
        assert.equal(g7.recallLog.get(8)?.has('沈星') || false, false, 'Codex #7: 回滚楼 5 撤回沈星的认知边后，楼 8 沈星对 f_c7 的旧 recallLog 必须清理');
        assert.equal(g7.recallLog.get(8)?.get('陆离')?.has('f_c7'), true, 'Codex #7: 陆离自己的认知边未被撤回，陆离的 recallLog 应保留');

        // 楼 12 沈星重新获知 f_c7 -> 楼 15 检索时 mentionCount 必须为 0
        g7.propagateFact({ fromNpcId: '陆离', toNpcId: '沈星', factId: 'f_c7', learnedAtMsg: 12 });
        const rShen = await g7.retrieveContextForNpc({ npcId: '沈星', queryText: '黄铜钥匙', currentMsgId: 15, topK: 4 });
        assert.equal(rShen.activeFacts.find(f => f.factId === 'f_c7')?.scoreBreakdown?.mentionCount, 0, 'Codex #7: 重新习得后绝不可把早于新认知边的旧提及计入强度');
    }

    // Codex #12 [P2]: 提及检测必须排除普通角色名（哪怕 >= 3 字符），避免“Alexia 去散步”误强化无关事实
    {
        const g12 = new LongTermEpistemicGraph();
        g12.registerNpc('Alexia', 'Alexia', ['艾莉西亚']);
        const injected = [{
            factId: 'f_alexia_compass',
            entities: ['Alexia', '黄铜罗盘'],
            rareTerms: ['alexia', '黄铜罗盘', '壁炉']
        }];
        const falseHits = g12.detectMentionedFactIds('Alexia 今天下午出门散步了，天气不错。', injected);
        assert.deepEqual(falseHits, [], 'Codex #12: 仅提到普通角色名 Alexia 绝不可判为提及藏罗盘事实');
        const trueHits = g12.detectMentionedFactIds('Alexia 想起了壁炉里的黄铜罗盘。', injected);
        assert.deepEqual(trueHits, ['f_alexia_compass'], 'Codex #12: 命中区分度专有实体黄铜罗盘时应正常识别提及');
    }

    // Codex #13 [P2]: scoreNpcEpisodes 提权上限必须以真实直接锚点 anchorFactId 的得分计算，而非另一成员的 maxMemberScore
    {
        const episodes = [{
            id: 'ep_0',
            floorStart: 10,
            floorEnd: 12,
            factIds: ['f_high_recency', 'f_direct_anchor', 'f_companion'],
            visibleEntities: new Set(['旧港口']),
            termSet: new Set(['旧港口', '暗号']),
            centroidVec: null,
            title: '第10–12楼 · 旧港口'
        }];
        const candidateMap = new Map([
            // f_high_recency 总分高(0.90)，但不是直接查询锚点(direct=0.10)
            ['f_high_recency', { factId: 'f_high_recency', score: 0.90, isSupersededInNpcMind: false, scoreBreakdown: { vector: 0.10, lexical: 0.10, salience: 0.40 } }],
            // f_direct_anchor 是真正的直接查询锚点(direct=0.80)，但总分 0.55
            ['f_direct_anchor', { factId: 'f_direct_anchor', score: 0.55, isSupersededInNpcMind: false, scoreBreakdown: { vector: 0.80, lexical: 0.80, salience: 0.50 } }],
            // f_companion 为高重要度补充事实，初始分 0.40
            ['f_companion', { factId: 'f_companion', score: 0.40, isSupersededInNpcMind: false, scoreBreakdown: { vector: 0.25, lexical: 0.25, salience: 0.90 } }]
        ]);
        const visible = new Map([
            ['f_high_recency', { fact: { eventId: 'ev_a' } }],
            ['f_direct_anchor', { fact: { eventId: 'ev_b' } }],
            ['f_companion', { fact: { eventId: 'ev_c' } }]
        ]);
        const { memberBoosts } = scoreNpcEpisodes({
            episodes,
            candidateMap,
            visible,
            weightedTerms: new Map([['暗号', 1.0]]),
            rarityFn: () => 5.0
        });
        const compBoost = memberBoosts.get('f_companion') || 0;
        assert.ok(0.40 + compBoost < 0.55, `Codex #13: 补充事实提权后(${(0.40 + compBoost).toFixed(4)})必须严格低于真实锚点得分(0.55)，不得借 maxMemberScore(0.90) 反超锚点`);
    }

    // Codex #14 [P3]: MMR 跨轮复用基础相似度，在 topK=24、pool=96 下余弦调用次数应为 O(pool * K)（<= 2500），远低于旧版 ~22,000 次
    {
        let cosCalls = 0;
        const fakeEmbedder = {
            cosineSimilarity(a, b) {
                cosCalls++;
                let dot = 0;
                for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
                return dot;
            }
        };
        const visible = new Map();
        const cands = [];
        for (let i = 0; i < 96; i++) {
            const fid = `f_mmr_${i}`;
            const vec = new Float32Array(16);
            vec[i % 16] = 1;
            visible.set(fid, {
                fact: { id: fid, eventId: `ev_${Math.floor(i / 4)}`, embedding: vec, embeddingSpace: 'sp1' },
                edge: {},
                terms: new Set([`t${i}`])
            });
            cands.push({ factId: fid, score: 1 - i * 0.005 });
        }
        const picked = selectWithMMR(cands, { topK: 24, visible, embedder: fakeEmbedder, space: 'sp1' });
        assert.equal(picked.length, 24);
        assert.ok(cosCalls <= 2500, `Codex #14: MMR 增量相似度在 topK=24/pool=96 下余弦调用应 <= 2500 次，实际 ${cosCalls} 次`);
    }

    // Codex #3, #8, #9, #10, #11: index.js 沙箱端到端验证（实测同场、预算追踪、取消/禁用清空、群像发言人归因、排除 <ta_choices>）
    {
        let source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        const handlers = new Map();
        let readyPromise;
        let mountedActions = null;
        let graphInstance = null;
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '陆离',
                recentWindowSize: 16,
                topK: 8,
                maxPromptChars: 3200,
                maskAbsentHistory: true,
                recallV2: {}
            }
        };
        const context = {
            chatId: 'rv2-codex-e2e',
            getCurrentChatId: () => 'rv2-codex-e2e',
            name2: '陆离',
            characters: [{ name: '陆离' }],
            chat: [],
            chatMetadata: {},
            saveChat: async () => {},
            saveMetadata: async () => {}
        };
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            ...npcRepair,
            ...transamBridge,
            auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
            encryptProviderKey: async () => ({}),
            decryptProviderKey: async () => '',
            sameVaultBinding: () => true,
            validVault: () => false,
            confirmProviderSettingsSave: async () => ({ ok: true }),
            enqueueProviderSave: async (fn) => fn(),
            ensureDisplayHideRegex: () => false,
            createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
            mountMemoryWand: (a) => { mountedActions = a; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            console,
            URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
            toastr: { info() {}, warning() {}, error() {}, success() {} },
            jQuery: (arg) => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
            event_types: {
                CHAT_CHANGED: 'chat_changed',
                MESSAGE_RECEIVED: 'message_received',
                GENERATION_STOPPED: 'generation_stopped',
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
            },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: () => {},
            getRequestHeaders: () => ({}),
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
            EmbeddingService: class { async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(); return graphInstance; } },
            importGraphJsonImpl: async () => ({}),
            exportGraphJsonImpl: () => '{}',
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            globalThis: null
        };
        sandbox.globalThis = sandbox;
        Object.assign(sandbox,runtimeModules);
        vm.runInNewContext(source, sandbox, { filename: 'index.js' });
        await readyPromise;
        await handlers.get('chat_changed')();

        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('白霜');
        graphInstance.registerNpc('沈星');

        // Codex #3: 楼 0 为 [陆离, 白霜]，楼 1（最新场景）为 [沈星] -> 陆离不在最新场景中，绝不回溯把白霜当成同场人物
        context.chat = [
            { is_user: false, name: '陆离', mes: '楼0场' },
            { is_user: false, name: '沈星', mes: '楼1新场' }
        ];
        graphInstance.messagePresence.set(0, new Set(['陆离', '白霜']));
        graphInstance.messagePresence.set(1, new Set(['沈星']));
        assert.deepEqual(Array.from(sandbox.resolveVisiblePresentNpcsForNpc(context.chat, '陆离', 1)), ['陆离'], 'Codex #3: 最新场景不含发言人时绝不可回溯旧场景带入已离场的白霜');

        // Codex #8: 极小 maxPromptChars 下，被裁剪未发给模型的事实绝不可进入 recallLog
        await graphInstance.ingestEvent({
            event: { id: 'ev_budget', messageId: 0, participants: ['陆离', '白霜'] },
            facts: [
                { id: 'f_fit', content: '陆离在钟楼保留了第一件证物银纹火漆印。' + '详细背景描述'.repeat(18), entities: ['陆离', '银纹火漆印'], keywords: ['银纹火漆印'] },
                { id: 'f_dropped', content: '陆离还在仓库见过第二件证物黑曜石扳指。' + '详细背景描述'.repeat(18), entities: ['陆离', '黑曜石扳指'], keywords: ['黑曜石扳指'] }
            ],
            epistemicGrants: [
                { npcId: '陆离', factId: 'f_fit', sourceType: 'ACTOR' },
                { npcId: '白霜', factId: 'f_fit', sourceType: 'WITNESS' },
                { npcId: '陆离', factId: 'f_dropped', sourceType: 'ACTOR' }
            ]
        }, { skipEmbedding: true });
        settings['st-epistemic-graph-rag'].maxPromptChars = 560; // 仅够放 1 条事实（含 header/footer 后预算极小）
        context.chat = [{ is_user: true, name: '玩家', mes: '银纹火漆印和黑曜石扳指都在哪？' }];
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        context.chat.push({ is_user: false, name: '陆离', mes: '银纹火漆印和黑曜石扳指我都想起来了。' });
        await handlers.get('message_received')(1);
        assert.equal(graphInstance.recallLog.get(1)?.get('陆离')?.has('f_dropped') || false, false, 'Codex #8: 被字符预算截断未注入模型的 f_dropped 绝不可写入 recallLog');
        settings['st-epistemic-graph-rag'].maxPromptChars = 3200;

        // Codex #9: 生成被中止（GENERATION_STOPPED）后，后续回复绝不可消费取消生成的快照
        context.chat = [{ is_user: true, name: '玩家', mes: '银纹火漆印在哪？' }];
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        handlers.get('generation_stopped')();
        context.chat.push({ is_user: false, name: '陆离', mes: '银纹火漆印在钟楼。' });
        await handlers.get('message_received')(1);
        assert.equal(graphInstance.recallLog.get(1)?.get('陆离')?.has('f_fit') || false, false, 'Codex #9: GENERATION_STOPPED 取消生成后不得消费残留快照');

        // Codex #11: 回复仅在 <ta_choices> 选项栏里提到事实（正文未提）绝不可写入 recallLog
        context.chat = [{ is_user: true, name: '玩家', mes: '银纹火漆印呢？' }];
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        context.chat.push({ is_user: false, name: '陆离', mes: '<ta_zh>他只是喝了口热茶，什么也没提。</ta_zh><ta_choices>1. 主动追问银纹火漆印的下落</ta_choices>' });
        await handlers.get('message_received')(1);
        assert.equal(graphInstance.recallLog.get(1)?.get('陆离')?.has('f_fit') || false, false, 'Codex #11: 仅出现在 <ta_choices> 未选选项中的事实绝不可写入 recallLog');

        // Codex #10: 群像模式下，回复无法确定唯一发言人（群像世界卡）时不记正文强化；明确唯一发言人（陆离）时只记陆离，绝不记旁听者白霜
        settings['st-epistemic-graph-rag'].speakerMode = 'scene';
        graphInstance.messagePresence.set(0, new Set(['陆离', '白霜']));
        context.chat = [{ is_user: true, name: '玩家', mes: '银纹火漆印还在吗？' }];
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        context.chat.push({ is_user: false, name: '雾港世界卡 v1.0', mes: '陆离拿出银纹火漆印给众人看，白霜在一旁沉默注视。' });
        await handlers.get('message_received')(1);
        assert.equal(graphInstance.recallLog.has(1), false, 'Codex #10: 群像模式无法确定唯一发言人时必须跳过正文自动强化');

        context.chat = [{ is_user: true, name: '玩家', mes: '银纹火漆印还在吗？' }];
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        context.chat.push({ is_user: false, name: '陆离', mes: '我把银纹火漆印收在钟楼夹层里了。' });
        await handlers.get('message_received')(1);
        assert.equal(graphInstance.recallLog.get(1)?.get('陆离')?.has('f_fit'), true, 'Codex #10: 群像模式明确唯一发言人陆离时应记入陆离');
        assert.equal(graphInstance.recallLog.get(1)?.has('白霜') || false, false, 'Codex #10: 群像模式绝不可把陆离的发言同时记到旁听者白霜身上');
    }

    // Codex #16 & #17 [P3]: 评测闸门断言 staleViolationsCount === 0，且 state_update 夹具正确写入 state.{entity,field,value}
    {
        const evalSrc = fs.readFileSync(new URL('./verify_recall_quality.mjs', import.meta.url), 'utf8');
        assert.ok(evalSrc.includes('assert.equal(report.staleViolationsCount, 0'), 'Codex #16: 评测闸门必须断言 staleViolationsCount === 0');
        const { graph: evalG } = await generateSyntheticLongStory({ totalFloors: 1500, usePseudoVectors: false });
        const suFact = evalG.facts.get('su_0_v1');
        assert.ok(suFact?.state && suFact.state.entity && suFact.state.field === 'location', 'Codex #17: state_update 合成夹具必须使用合法的 entity/field 保留结构化 state');
    }
}

console.log('[PASS] verify_recall_v2: Phase 1-4 and all 17 Codex review fixes passed');
