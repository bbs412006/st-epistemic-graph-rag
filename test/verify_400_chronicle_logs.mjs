import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMemoryLogStore, filterLogEntries, isChronicleLogEntry, summarizeLogs } from '../memory_logs.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { applyChronicleRerankSelection, clearChronicleRecallCache, normalizeFloorChronicle, selectFloorChroniclesForRecall } from '../floor_chronicles.js';

function createMemStorage() {
    const map = new Map();
    return {
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) { map.set(k, String(v)); },
        removeItem(k) { map.delete(k); }
    };
}

test('4.0L.1: memory_logs 完整记录、持久化恢复、筛选与搜索纪要召回明细与裁剪省字', () => {
    const storage = createMemStorage();
    const store1 = createMemoryLogStore({ storage, now: () => 1735550000000 });
    const cid = 'chat-log-400';

    const rec = store1.appendRecall(cid, {
        floor: 12,
        speaker: '林晚',
        queryText: '黄金虎符藏在哪里',
        recalledCount: 3,
        emittedCount: 2,
        promptChars: 1480,
        promptPreview: '【历史远期剧情纪要】...',
        maskedSavedChars: 3200,
        items: [{ factId: 'f1', shortId: 'f01', messageId: 2, npcId: '林晚', effectiveText: '北港码头签了公开货单', score: 0.88, emitted: true }],
        runnerUpCandidates: [{ factId: 'f9', shortId: 'f09', messageId: 1, npcId: '林晚', effectiveText: '茶馆曾听说潮汐异常', score: 0.31 }],
        chronicleCount: 2,
        chronicleChars: 920,
        chronicleFloors: [2, 4],
        chronicleExpandedDedupedFacts: 3,
        chronicleTotalEligible: 5,
        chronicleBelowThreshold: false,
        chronicleItems: [
            { floor: 2, codeIndex: 'H002 · 北港码头', storyTime: '第1天 22:15', location: '北港码头', overview: '码头清点公开货单并约定次日验船', chars: 480, score: 0.812, reason: 'scored', hasPrivate: false, hiddenPrivateCount: 1 },
            { floor: 4, codeIndex: 'H004 · 旧船厂', storyTime: '第2天 08:30', location: '北港旧船厂', overview: '复核龙骨修补记录与进港登记簿', chars: 440, score: 0.604, reason: 'scored', hasPrivate: true, hiddenPrivateCount: 0 }
        ]
    });
    assert.ok(rec.summary.includes('纪要 2 楼'), '召回日志 summary 应包含纪要楼数');
    assert.equal(rec.chronicleCount, 2);
    assert.equal(rec.chronicleItems.length, 2);
    assert.equal(rec.chronicleItems[0].hiddenPrivateCount, 1);
    assert.equal(rec.chronicleItems[1].hasPrivate, true);
    assert.equal(rec.maskedSavedChars, 3200);

    store1.appendOp(cid, { opType: 'chronicle', floor: 4, title: '每楼纪要 · 第 4 楼', summary: '已生成 #4 楼纪要（440 字）' });
    store1.appendOp(cid, { opType: 'ingest', floor: 6, title: '后台静默建图 · 第 6 楼', summary: '新增 2 条事实 · 已顺带写入每楼纪要（510 字）', stats: { chronicleSaved: true, chronicleChars: 510 } });
    store1.appendOp(cid, { opType: 'npc_alias', floor: 6, title: '别名更新', summary: '新增别名' });

    // Reload from persisted storage to ensure chronicleItems and flags survive JSON round-trip.
    const store2 = createMemoryLogStore({ storage, now: () => 1735550001000 });
    const logs = store2.getLogs(cid);
    const reloadedRecall = logs.find(e => e.kind === 'recall');
    assert.ok(reloadedRecall);
    assert.equal(reloadedRecall.chronicleItems.length, 2);
    assert.equal(reloadedRecall.chronicleItems[0].location, '北港码头');
    assert.equal(reloadedRecall.chronicleItems[0].hiddenPrivateCount, 1);
    assert.equal(reloadedRecall.chronicleTotalEligible, 5);
    assert.equal(reloadedRecall.maskedSavedChars, 3200);

    const summary = summarizeLogs(logs);
    assert.equal(summary.total, 4);
    assert.equal(summary.chronicleRecallCount, 1);
    assert.equal(summary.chronicleLogCount, 3, '纪要筛选计数应包含：纪要召回 + 独立纪要操作 + 合体带纪要建图');

    const onlyChronicle = filterLogEntries(logs, { filter: 'chronicle' });
    assert.equal(onlyChronicle.length, 3);
    assert.ok(onlyChronicle.every(isChronicleLogEntry));

    const hitByFloor = filterLogEntries(logs, { filter: 'recall', query: '#4' });
    assert.equal(hitByFloor.length, 1, '应支持按召回命中的纪要楼号搜索');
    const hitByOverview = filterLogEntries(logs, { filter: 'recall', query: '龙骨修补' });
    assert.equal(hitByOverview.length, 1, '应支持按召回命中的纪要概览搜索');

    // Timeline trace supports chronicle events and chronicles count field.
    store2.trace(cid, { code: 'recall', floor: 12, visible: 10, recalled: 3, selected: 2, chronicles: 2, ms: 18 });
    store2.trace(cid, { code: 'chronicleSaved', floor: 6, output: 510 });
    store2.trace(cid, { code: 'chronicleTruncated', floor: 7, issue: true });
    const tl = store2.timeline(cid);
    assert.ok(tl.some(r => r.code === 'recall' && r.detail.includes('纪要 2')));
    assert.ok(tl.some(r => r.code === 'chronicleSaved' && r.label === '每楼纪要已保存' && r.detail.includes('返回字数 510')));
    assert.ok(tl.some(r => r.code === 'chronicleTruncated' && r.issue === true));
});

test('4.0L.2: buildEpistemicPrompt 与 buildSceneEpistemicPrompt 均填充完整 chronicleItems 遥测', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星', '沈星', []);
    g.registerNpc('林晚', '林晚', []);
    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 2, participants: ['沈星', '林晚'], location: '北港码头' },
        facts: [
            { id: 'f_pub', shortId: 'f01', content: '沈星与林晚在北港码头签署公开货单。', entities: ['沈星', '北港码头'], isSecret: false },
            { id: 'f_sec', shortId: 'f02', content: '沈星独自把黄金虎符藏进钟楼暗格。', entities: ['沈星', '黄金虎符'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_pub', sourceType: 'ACTOR' },
            { npcId: '林晚', factId: 'f_pub', sourceType: 'WITNESS' },
            { npcId: '沈星', factId: 'f_sec', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    g.setFloorSummary(2, normalizeFloorChronicle({
        floor: 2,
        storyTime: '第1天 22:15',
        location: '北港码头',
        overview: '北港码头签署货单，沈星事后私藏虎符',
        segments: [
            { visibility: 'public', text: '沈星与林晚在北港码头签署公开货单并敲定验船时间。' },
            { visibility: 'private', participants: ['沈星'], factIds: ['f_sec'], text: '众人散去后沈星将黄金虎符藏进钟楼二层暗格。' }
        ]
    }));

    const recalledForUnknowing = selectFloorChroniclesForRecall(g, {
        queryText: '货单和黄金虎符',
        activeId: '林晚',
        isSceneMode: false,
        visibleFullFloors: new Set([8, 9]),
        cutoff: 10,
        maxCount: 6,
        maxChars: 8000
    });
    const singleMeta = {};
    g.buildEpistemicPrompt({
        npcId: '林晚',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        recalledChronicles: recalledForUnknowing,
        outMeta: singleMeta,
        visibleFullFloors: new Set([8, 9])
    });
    assert.equal(singleMeta.chronicleCount, 1);
    assert.equal(singleMeta.chronicleItems.length, 1);
    assert.equal(singleMeta.chronicleItems[0].floor, 2);
    assert.equal(singleMeta.chronicleItems[0].hasPrivate, false);
    assert.equal(singleMeta.chronicleItems[0].hiddenPrivateCount, 1, '不知情角色日志应明确记录已隐私密段数');
    assert.equal(singleMeta.chronicleBelowThreshold, true);

    const sceneMeta = {};
    await g.buildSceneEpistemicPrompt(['沈星', '林晚'], 10, '北港码头货单', {
        presentNpcs: ['沈星', '林晚'],
        visibleFullFloors: new Set([8, 9]),
        outMeta: sceneMeta,
        chronicleRecall: { enabled: true, cutoff: 10, maxCount: 6, maxChars: 8000 }
    });
    assert.equal(sceneMeta.chronicleCount, 1);
    assert.equal(sceneMeta.chronicleItems.length, 1);
    assert.equal(sceneMeta.chronicleItems[0].hasPrivate, true, '群像包含知情者沈星时日志应标记含私密段');
});

test('4.0L.3: 所有运行时 opType 均在 memory_panel.js 的 opTypeMeta 中有中文标签映射', () => {
    const jsFiles = fs.readdirSync(new URL('..', import.meta.url)).filter(f => f.endsWith('.js'));
    const used = new Set();
    for (const file of jsFiles) {
        const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        for (const m of src.matchAll(/opType\s*:\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
            used.add(m[1]);
        }
    }
    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    const start = panelSrc.indexOf('function opTypeMeta');
    const end = panelSrc.indexOf('function triggerTypeLabel', start);
    assert.ok(start > 0 && end > start, 'opTypeMeta block must exist');
    const block = panelSrc.slice(start, end);
    const mapped = new Set();
    for (const m of block.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)) {
        mapped.add(m[1]);
    }
    const missing = [...used].filter(k => !mapped.has(k));
    assert.deepEqual(missing, [], `发现未映射中文标签的 opType: ${missing.join(', ')}`);
});

test('4.0L.4: writeChronicleTelemetry 填充保底桥、精排/回退、伏笔加权、指代提升与生僻字遥测字段且日志保留 reason 标记', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星', '沈星', []);
    g.registerNpc('林晚', '林晚', []);

    await g.ingestEvent({
        event: { id: 'ev_l3', messageId: 3, participants: ['沈星', '林晚'], location: '古钟楼' },
        facts: [
            { id: 'f_l3', shortId: 'f03', content: '沈星与林晚约定在古钟楼检验翡翠螭龙玉佩。', entities: ['沈星', '林晚', '古钟楼'], isSecret: false }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_l3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '林晚', factId: 'f_l3', sourceType: 'WITNESS', learnedAtMsg: 3 }
        ]
    }, { skipEmbedding: true });
    g.addCommitment({
        id: 'cmt_l3',
        content: '在古钟楼检验玉佩并核对账册',
        knowers: ['沈星', '林晚'],
        withNpcs: ['林晚'],
        triggerLocation: '古钟楼',
        factId: 'f_l3',
        createdAtMsg: 3
    });

    // Seed 14 chronicles so totalEligible (14) > maxCount (4), enabling bridge, hook boost, rare char, coreference & rerank.
    for (let fl = 1; fl <= 14; fl++) {
        g.setFloorSummary(fl, normalizeFloorChronicle({
            floor: fl,
            storyTime: `第${fl}天`,
            location: fl === 3 ? '古钟楼' : (fl === 6 ? '典当行' : `茶馆${fl}`),
            overview: fl === 3 ? '古钟楼检验翡翠螭龙玉佩' : (fl === 6 ? '典当行查验鎏金饕餮铜匣' : `第${fl}楼普通日常`),
            segments: [{
                visibility: 'public',
                text: fl === 3
                    ? '沈星与林晚在古钟楼检验翡翠螭龙玉佩并约定次日复核。'
                    : (fl === 6
                        ? '沈星在典当行发现鎏金饕餮铜匣的暗锁与账单编号。'
                        : `第${fl}楼众人在茶馆闲聊天气、饮茶并休整行程${fl}。`)
            }]
        }));
    }

    // 1. Single-NPC buildEpistemicPrompt after select + applyChronicleRerankSelection
    const localSel = selectFloorChroniclesForRecall(g, {
        queryText: '那件事怎么样了？鎏金饕餮匣子有下文吗？',
        querySegments: {
            currentText: '那件事怎么样了？饕餮纹呢？',
            recentTexts: ['沈星在典当行查验鎏金铜匣并前往古钟楼。']
        },
        activeId: '沈星',
        isSceneMode: false,
        cutoff: 20,
        maxCount: 4,
        maxChars: 12000,
        recentBridgeCount: 1,
        locationHint: '古钟楼',
        hookBoostByFloor: new Map([[3, 0.2]])
    });
    const rerankedSel = applyChronicleRerankSelection(localSel, {
        ok: true,
        cached: true,
        submittedCount: localSel.shortlist.length,
        scoresByFloor: new Map(localSel.shortlist.map(it => [it.floor, it.floor === 6 ? 3.0 : (it.floor === 3 ? 2.4 : 0.3)]))
    }, { maxCount: 4, maxChars: 12000, minRerankScore: 1.2 });

    const singleMeta = {};
    g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        recalledChronicles: rerankedSel,
        outMeta: singleMeta
    });
    assert.equal(singleMeta.chronicleBridgeCount, 1);
    assert.equal(singleMeta.chronicleRerankUsed, true);
    assert.equal(singleMeta.chronicleRerankCached, true);
    assert.equal(singleMeta.chronicleRerankFallback, false);
    assert.ok(singleMeta.chronicleHookBoostedCount >= 1);
    assert.equal(singleMeta.chronicleCoreferenceBoosted, true);
    assert.ok(singleMeta.chronicleRareCharHits >= 1);
    assert.ok(singleMeta.chronicleItems.some(it => it.reason === 'recent_bridge'));
    assert.ok(singleMeta.chronicleItems.some(it => it.reason === 'llm_rerank'));

    // 2. Scene buildSceneEpistemicPrompt with rerank fallback records chronicleRerankFallback=true
    const sceneFallbackMeta = {};
    await g.buildSceneEpistemicPrompt(['沈星', '林晚'], 20, '我们终于来到古钟楼，那件事查清了吗？', {
        presentNpcs: ['沈星', '林晚'],
        currentLocation: '古钟楼',
        querySegments: {
            currentText: '那件事查清了吗？',
            recentTexts: ['沈星与林晚在典当行提到鎏金饕餮铜匣。']
        },
        outMeta: sceneFallbackMeta,
        chronicleRecall: {
            enabled: true,
            cutoff: 20,
            maxCount: 4,
            maxChars: 12000,
            recentBridgeCount: 1,
            rerankChronicles: async () => ({ ok: false, fallback: true, reason: 'timeout' })
        }
    });
    assert.equal(sceneFallbackMeta.chronicleBridgeCount, 1);
    assert.equal(sceneFallbackMeta.chronicleRerankUsed, false);
    assert.equal(sceneFallbackMeta.chronicleRerankCached, false);
    assert.equal(sceneFallbackMeta.chronicleRerankFallback, true);
    assert.ok(sceneFallbackMeta.chronicleHookBoostedCount >= 1);
    assert.equal(sceneFallbackMeta.chronicleCoreferenceBoosted, true);

    // 3. memory_logs preserves recent_bridge & llm_rerank reasons across persistence round-trip
    const storage = createMemStorage();
    const store1 = createMemoryLogStore({ storage, now: () => 1735560000000 });
    store1.appendRecall('chat-log-403', {
        floor: 20,
        speaker: '沈星',
        queryText: '饕餮纹铜匣',
        recalledCount: 1,
        emittedCount: 1,
        promptChars: 1200,
        items: [],
        chronicleCount: singleMeta.chronicleCount,
        chronicleChars: singleMeta.chronicleChars,
        chronicleFloors: singleMeta.chronicleFloors,
        chronicleTotalEligible: singleMeta.chronicleTotalEligible,
        chronicleBridgeCount: singleMeta.chronicleBridgeCount,
        chronicleRerankUsed: singleMeta.chronicleRerankUsed,
        chronicleRerankCached: singleMeta.chronicleRerankCached,
        chronicleItems: singleMeta.chronicleItems
    });
    const store2 = createMemoryLogStore({ storage, now: () => 1735560001000 });
    const reloaded = store2.getLogs('chat-log-403').find(e => e.kind === 'recall');
    assert.ok(reloaded);
    assert.ok(reloaded.chronicleItems.some(it => it.reason === 'recent_bridge'), 'reloaded log preserves recent_bridge reason');
    assert.ok(reloaded.chronicleItems.some(it => it.reason === 'llm_rerank'), 'reloaded log preserves llm_rerank reason');
});

