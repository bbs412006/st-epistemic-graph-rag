import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    normalizeFloorChronicle,
    selectFloorChroniclesForRecall,
    clearChronicleRecallCache
} from '../floor_chronicles.js';
import { buildFactScoreByFloor } from '../memory_prompt.js';
import { createMemoryLogStore } from '../memory_logs.js';
import { floorStamp } from '../floor_source.js';
import { bootHarness } from './host_fixture.mjs';

function makeFact(id, content, messageId, extra = {}) {
    return {
        id,
        content,
        messageId,
        entities: [],
        keywords: [],
        timestamp: extra.timestamp ?? `第${Math.max(1, messageId)}天`,
        isSecret: false,
        subtle: false,
        requiresAbilities: [],
        ...extra
    };
}

function makeChronicleRecord(floor, {
    storyTime = '',
    location = '',
    overview = '',
    publicText = '',
    privateSegments = [],
    sourceStamp = '',
    source = 'combined'
} = {}) {
    const segments = [];
    if (publicText) {
        segments.push({ visibility: 'public', participants: [], factIds: [], text: publicText });
    }
    for (const priv of privateSegments) {
        segments.push({
            visibility: 'private',
            participants: priv.participants || [],
            factIds: priv.factIds || [],
            text: priv.text
        });
    }
    return normalizeFloorChronicle({
        floor,
        storyTime,
        location,
        overview,
        segments,
        sourceStamp,
        source
    });
}

// =========================================================================
// (a) Empty floorSummaries produces byte-identical prompt & behavior to v3.3.8
// =========================================================================
test('4.0-W2(a): empty floorSummaries produces byte-identical single, scene, and live interceptor prompts', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');
    g.updateNpcProfile('沈星', { role: '古籍修复师', publicTraits: '冷静细致' }, { floor: 0 });
    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, participants: ['沈星', '陈默'], location: '城南书局' },
        facts: [makeFact('f_1', '沈星与陈默在城南书局核对账本。', 1, { entities: ['沈星', '陈默', '城南书局'] })],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '陈默', factId: 'f_1', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    const rSingle = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '城南书局账本', currentMsgId: 5 });
    const promptLegacy = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: rSingle.activeFacts,
        coreFacts: rSingle.coreFacts || [],
        historicalFacts: rSingle.historicalFacts,
        maxPromptChars: 3200,
        queryText: '城南书局账本',
        queryContext: { presentNpcs: ['陈默'], queryText: '城南书局账本', currentMsgId: 5 }
    });
    const promptWithEmptyChronicle = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: rSingle.activeFacts,
        coreFacts: rSingle.coreFacts || [],
        historicalFacts: rSingle.historicalFacts,
        maxPromptChars: 3200,
        recalledChronicles: selectFloorChroniclesForRecall(g, { queryText: '城南书局账本', activeId: '沈星', cutoff: 6 }),
        queryText: '城南书局账本',
        queryContext: { presentNpcs: ['陈默'], queryText: '城南书局账本', currentMsgId: 5 }
    });
    assert.equal(promptWithEmptyChronicle, promptLegacy, 'single-speaker prompt byte-identical when floorSummaries empty');

    const sceneLegacy = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 5, '城南书局账本', { maxPromptChars: 3600 });
    const sceneWithChronicleFlag = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 5, '城南书局账本', {
        maxPromptChars: 3600,
        chronicleRecall: { enabled: true, maxCount: 6, maxChars: 16000 }
    });
    assert.equal(sceneWithChronicleFlag, sceneLegacy, 'scene prompt byte-identical when floorSummaries empty');

    // Live interceptor via bootHarness: nativeChronicle enabled vs disabled with empty floorSummaries
    const chat = Array.from({ length: 8 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 7 ? '你还记得城南书局的账本吗？' : `第${i}楼剧情推进。`
    }));
    const h = await bootHarness({ chat: structuredClone(chat), withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    await h.graph.ingestEvent({
        event: { id: 'ev_h1', messageId: 1, participants: ['沈星'], location: '城南书局' },
        facts: [makeFact('fh_1', '沈星在城南书局核对账本。', 1, { entities: ['沈星', '城南书局'] })],
        epistemicGrants: [{ npcId: '沈星', factId: 'fh_1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        recentWindowSize: 16,
        nativeChronicle: { enabled: false, writeMode: 'combined', keepRecentRawFloors: 5, recallMaxCount: 6, recallMaxChars: 16000, targetMinChars: 500, autoRetryMissing: true }
    });
    const outDisabled = structuredClone(chat);
    await env.epistemicGraphInterceptor(outDisabled, 8192, () => {}, 'normal');
    const promptDisabled = prompts.get('epistemic_graph_rag') || '';

    s.nativeChronicle.enabled = true;
    const outEnabledEmpty = structuredClone(chat);
    await env.epistemicGraphInterceptor(outEnabledEmpty, 8192, () => {}, 'normal');
    const promptEnabledEmpty = prompts.get('epistemic_graph_rag') || '';

    assert.equal(promptEnabledEmpty, promptDisabled, 'interceptor prompt byte-identical when floorSummaries empty');
    assert.equal(outEnabledEmpty.length, outDisabled.length, 'outbound chat length identical when floorSummaries empty');
});

// =========================================================================
// (b) & (c) Non-hiding keepRecentRawFloors=5 + fail-closed missing/stale chronicle
// =========================================================================
test('4.0-W2(b)(c): keepRecentRawFloors=5 trims only valid older chronicles without mutating is_system, fail-closed on missing/stale chronicles', async () => {
    clearChronicleRecallCache();
    const rawChat = Array.from({ length: 10 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 9
            ? '我们回顾一下前面几楼发生的事吧。'
            : `第${i}楼原文正文：沈星在旧城区第${i}号站点调查线索并记录了目击证词。`
    }));

    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        recentWindowSize: 16,
        autoHideCoveredFloors: true, // MUST NOT hide/mutate is_system when nativeChronicle is active!
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            targetMinChars: 500,
            autoRetryMissing: true
        }
    });

    // Populate valid chronicles for floors 0..4 (matching sourceStamp) AND also floor 6 (inside keepRecentRaw=5!)
    for (const fl of [0, 1, 2, 3, 4, 6]) {
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月1${fl}日`,
            location: `站点${fl}`,
            overview: `第${fl}楼调查纪要`,
            publicText: `第${fl}楼完整纪要正文：沈星在站点${fl}收集了关键物证与目击口供。`,
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }

    // Case (b): all older floors 0..4 have valid chronicles -> trimmed from outbound chat[], rawChat untouched, recalled in prompt!
    const outboundAllValid = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outboundAllValid, 8192, () => {}, 'normal');

    assert.ok(rawChat.every(m => m.is_system === false), 'rawChat msg.is_system MUST NEVER be mutated by native chronicles');
    assert.equal(outboundAllValid.length, 5, 'outbound chat keeps latest keepRecentRawFloors=5 raw messages');
    assert.ok(outboundAllValid.every(m => /第[5-9]楼|回顾一下前面/.test(m.mes)), 'kept messages are floors 5..9');

    const memPrompt = prompts.get('epistemic_graph_rag') || '';
    assert.ok(memPrompt.includes('<haro_chronicles'), 'recalled chronicles injected into memory prompt');
    for (const fl of [0, 1, 2, 3, 4]) {
        assert.ok(memPrompt.includes(`[H000${fl}] #${fl}`), `older trimmed floor #${fl} appears in chronicles block`);
    }
    assert.ok(!memPrompt.includes('[H0006] #6'), 'recent raw floor #6 inside keepRecentRaw=5 is NOT duplicated as chronicle');

    // Verify telemetry recorded in memory_logs store
    const logs = vm.runInContext('memoryLogStore.getLogs(getContext().chatId)', env) || [];
    const lastLog = logs.find(e => e.kind === 'recall');
    assert.ok(lastLog, 'recall log recorded');
    assert.equal(lastLog.chronicleCount, 5);
    assert.deepEqual(lastLog.chronicleFloors, [0, 1, 2, 3, 4]);
    assert.ok(lastLog.chronicleChars > 0);

    // Case (c): fail-closed when floor 2 chronicle is missing and floor 1 has stale sourceStamp!
    h.graph.deleteFloorSummary(2);
    h.graph.setFloorSummary(1, makeChronicleRecord(1, {
        overview: '过期纪要',
        publicText: '这是旧版本文本生成的过期纪要，与当前楼层指纹不一致。',
        sourceStamp: 'stale:00000000'
    }), { force: true });

    const outboundFailClosed = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outboundFailClosed, 8192, () => {}, 'normal');

    assert.ok(rawChat.every(m => m.is_system === false), 'rawChat still 100% visible (no hiding)');
    // Floors 0, 3, 4 trimmed (valid chronicles); floors 1 (stale), 2 (missing), and 5..9 (recent 5) KEPT!
    assert.equal(outboundFailClosed.length, 7, 'fail-closed keeps missing floor #2, stale floor #1, plus recent 5 floors #5..9');
    assert.ok(outboundFailClosed.some(m => m.mes.includes('第1楼原文正文')), 'stale chronicle floor #1 preserved fail-closed');
    assert.ok(outboundFailClosed.some(m => m.mes.includes('第2楼原文正文')), 'missing chronicle floor #2 preserved fail-closed');
    assert.ok(!outboundFailClosed.some(m => m.mes.includes('第0楼原文正文')), 'valid floor #0 trimmed');
    assert.ok(!outboundFailClosed.some(m => m.mes.includes('第3楼原文正文')), 'valid floor #3 trimmed');
    assert.ok(!outboundFailClosed.some(m => m.mes.includes('第4楼原文正文')), 'valid floor #4 trimmed');
});

// =========================================================================
// (d) Up to 20 chronicles pass-through & independent recallMaxChars budget
// =========================================================================
test('4.0-W2(d): up to 20 chronicles pass through with independent recallMaxChars without starving profiles, relations, or secrets', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');
    g.updateNpcProfile('沈星', {
        identity: '前档案官',
        role: '调查员',
        publicTraits: '沉稳克制、善于推理',
        privateTraits: '暗中掌握密库备用钥匙'
    }, { floor: 0 });
    g.updateNpcRelation('沈星', '陈默', {
        kind: '搭档',
        stance: '信任但保留底牌',
        polarity: 'positive',
        note: '共同经历港口事件'
    }, { floor: 1 });
    g.addCommitment({
        id: 'cmt_1',
        content: '明晚在钟楼与陈默核对账本',
        knowers: ['沈星'],
        withNpcs: ['陈默'],
        triggerLocation: '钟楼',
        createdAtMsg: 2
    });

    // Populate 20 chronicles (~500 chars each -> ~10,000 chars total!)
    for (let fl = 1; fl <= 20; fl++) {
        const body = `第${fl}楼详细剧情纪要：10月${fl}日沈星在城南各处实地走访并核验旧案卷宗，详尽记录当事人的口头陈述、物证流向、时间节点与后续推进结果。`.repeat(8);
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: `地点${fl}`,
            overview: `第${fl}楼调查推进`,
            publicText: body
        }));
    }
    await g.ingestEvent({
        event: { id: 'ev_25', messageId: 25, participants: ['沈星'], location: '钟楼' },
        facts: [makeFact('f_sec_25', '沈星暗中发现钟楼暗门开关。', 25, { entities: ['沈星', '钟楼', '暗门'], isSecret: true })],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_sec_25', sourceType: 'ACTOR', learnedAtMsg: 25 }]
    }, { skipEmbedding: true });

    const recalled = selectFloorChroniclesForRecall(g, {
        queryText: '钟楼账本旧案',
        activeId: '沈星',
        cutoff: 25,
        maxCount: 20,
        maxChars: 16000
    });
    assert.equal(recalled.belowThreshold, true);
    assert.equal(recalled.selected.length, 20, 'all 20 eligible chronicles pass through');
    assert.ok(recalled.totalChars > 9000, `expected >9000 chars of chronicles, got ${recalled.totalChars}`);

    const rSingle = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '钟楼暗门', currentMsgId: 26 });
    const outMeta = {};
    // Small maxPromptChars = 1500, while chronicles alone are > 10,000 chars!
    const prompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: rSingle.activeFacts,
        coreFacts: rSingle.coreFacts || [],
        historicalFacts: rSingle.historicalFacts,
        maxPromptChars: 1500,
        recalledChronicles: recalled,
        outMeta,
        queryText: '钟楼暗门',
        queryContext: { presentNpcs: ['陈默'], queryText: '钟楼暗门', currentLocation: '钟楼', currentMsgId: 26 }
    });

    assert.equal(outMeta.chronicleCount, 20);
    assert.ok(outMeta.chronicleChars > 9000);
    assert.ok(prompt.includes('[H0001] #1') && prompt.includes('[H0020] #20'), 'all 20 chronicles rendered');
    assert.ok(prompt.indexOf('[H0001] #1') < prompt.indexOf('[H0020] #20'), 'chronicles ordered chronologically');
    assert.ok(prompt.includes('【当前角色固有档案】'), 'character public profile NOT starved by chronicles');
    assert.ok(prompt.includes('【当前角色内在底细（仅本人可见）】'), 'character private traits NOT starved');
    assert.ok(prompt.includes('单向主观关系印象'), 'relations NOT starved by chronicles');
    assert.ok(prompt.includes('钟楼暗门开关'), 'secret atomic fact NOT starved by chronicles');

    // Exact section ordering: profiles/relations -> <haro_chronicles> -> commitments & atomic facts/secrets
    const idxProfile = prompt.indexOf('【当前角色固有档案】');
    const idxRel = prompt.indexOf('单向主观关系印象');
    const idxChronicles = prompt.indexOf('<haro_chronicles');
    const idxChroniclesEnd = prompt.indexOf('</haro_chronicles>');
    const idxSecret = prompt.indexOf('钟楼暗门开关');
    assert.ok(idxProfile < idxChronicles, 'profile appears BEFORE <haro_chronicles>');
    assert.ok(idxRel < idxChronicles, 'relations appear BEFORE <haro_chronicles>');
    assert.ok(idxChroniclesEnd < idxSecret, '<haro_chronicles> appears BEFORE atomic facts/secrets');

    // Same independent budget guarantee in scene mode!
    const sceneMeta = {};
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 26, '钟楼暗门', {
        maxPromptChars: 1800,
        chronicleRecall: { enabled: true, cutoff: 25, maxCount: 20, maxChars: 16000 },
        outMeta: sceneMeta
    });
    assert.equal(sceneMeta.chronicleCount, 20);
    assert.ok(scenePrompt.includes('[H0001] #1') && scenePrompt.includes('[H0020] #20'));
    assert.ok(scenePrompt.includes('前档案官'), 'scene profile NOT starved by 20 chronicles');
    assert.ok(scenePrompt.includes('钟楼暗门开关'), 'scene secret NOT starved by 20 chronicles');
    assert.ok(scenePrompt.indexOf('</haro_chronicles>') < scenePrompt.indexOf('钟楼暗门开关'));
});

// =========================================================================
// (e) Same-floor ordinary fact dedup (single + scene) preserving secrets/core/distorted/commitments/non-expanded
// =========================================================================
test('4.0-W2(e): same-floor ordinary facts are deduped while secrets, core, distorted beliefs, commitments, and non-expanded floors stay intact', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');

    // Floor 3 (WILL be expanded as chronicle)
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 3, participants: ['沈星', '陈默'], location: '南港码头' },
        facts: [
            makeFact('f_ord_3', '沈星与陈默在南港码头喝热茶聊天。', 3, { entities: ['沈星', '陈默', '南港码头'] }),
            makeFact('f_sec_3', '沈星暗中把加密铜牌缝进大衣内衬。', 3, { entities: ['沈星', '加密铜牌'], isSecret: true }),
            makeFact('f_core_3', '沈星立誓追查十年前商船沉没真相。', 3, { entities: ['沈星', '商船'], importance: 'milestone' }),
            makeFact('f_dist_3', '港务官实际已连夜辞职逃离南港。', 3, { entities: ['港务官', '南港'] }),
            makeFact('f_cmt_3', '沈星答应周五午时带账本回南港码头核对。', 3, { entities: ['沈星', '账本', '南港码头'] })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_ord_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '陈默', factId: 'f_ord_3', sourceType: 'WITNESS', learnedAtMsg: 3 },
            { npcId: '沈星', factId: 'f_sec_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '沈星', factId: 'f_core_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '陈默', factId: 'f_core_3', sourceType: 'WITNESS', learnedAtMsg: 3 },
            { npcId: '沈星', factId: 'f_dist_3', sourceType: 'HEARSAY', sourceNpc: '船夫', learnedAtMsg: 3, distortedContent: '船夫说港务官只是请了三天病假。' },
            { npcId: '沈星', factId: 'f_cmt_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '陈默', factId: 'f_cmt_3', sourceType: 'WITNESS', learnedAtMsg: 3 }
        ]
    }, { skipEmbedding: true });

    g.addCommitment({
        id: 'cmt_3',
        content: '周五午时带账本回南港码头核对',
        knowers: ['沈星', '陈默'],
        withNpcs: ['陈默'],
        factId: 'f_cmt_3',
        createdAtMsg: 3
    });

    // Floor 9 (NOT expanded as chronicle)
    await g.ingestEvent({
        event: { id: 'ev_9', messageId: 9, participants: ['沈星', '陈默'], location: '城东茶馆' },
        facts: [
            makeFact('f_ord_9', '沈星在城东茶馆拿到南港码头的最新潮汐表。', 9, { entities: ['沈星', '南港码头', '潮汐表'] })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_ord_9', sourceType: 'ACTOR', learnedAtMsg: 9 },
            { npcId: '陈默', factId: 'f_ord_9', sourceType: 'WITNESS', learnedAtMsg: 9 }
        ]
    }, { skipEmbedding: true });

    // Only floor 3 has a floor chronicle
    g.setFloorSummary(3, makeChronicleRecord(3, {
        storyTime: '10月3日',
        location: '南港码头',
        overview: '南港码头茶叙与约定',
        publicText: '10月3日，沈星与陈默在南港码头喝热茶聊天，聊起商船往事并约定周五午时带账本核对。'
    }));

    const rSingle = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '南港码头 加密铜牌 港务官 账本 潮汐表 商船', currentMsgId: 12, topK: 12 });
    const factScores = buildFactScoreByFloor(g, [rSingle.activeFacts, rSingle.coreFacts || []]);
    const recalled = selectFloorChroniclesForRecall(g, {
        queryText: '南港码头',
        activeId: '沈星',
        cutoff: 12,
        factScoreByFloor: factScores,
        maxCount: 6
    });
    assert.ok(recalled.expandedFloors.has(3));
    assert.ok(!recalled.expandedFloors.has(9));

    const singleMeta = {};
    const singlePrompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: rSingle.activeFacts,
        coreFacts: rSingle.coreFacts || [],
        historicalFacts: rSingle.historicalFacts,
        maxPromptChars: 4000,
        recalledChronicles: recalled,
        outMeta: singleMeta,
        queryText: '南港码头',
        queryContext: { presentNpcs: ['陈默'], queryText: '南港码头', currentMsgId: 12 }
    });

    const afterChroniclesSingle = singlePrompt.slice(singlePrompt.indexOf('</haro_chronicles>'));
    assert.equal(singleMeta.chronicleCount, 1);
    assert.ok(singleMeta.chronicleExpandedDedupedFacts >= 1, 'ordinary floor #3 fact deduped');
    assert.ok(!afterChroniclesSingle.includes('id=' + g.facts.get('f_ord_3').shortId + ']'), 'ordinary floor #3 fact suppressed from atomic bullets');
    assert.ok(afterChroniclesSingle.includes('加密铜牌'), 'secret fact on expanded floor #3 KEPT');
    assert.ok(afterChroniclesSingle.includes('商船沉没真相'), 'core/milestone fact on expanded floor #3 KEPT');
    assert.ok(afterChroniclesSingle.includes('请了三天病假'), 'distorted belief on expanded floor #3 KEPT');
    assert.ok(afterChroniclesSingle.includes('带账本回南港码头核对'), 'commitment-linked fact on expanded floor #3 KEPT');
    assert.ok(afterChroniclesSingle.includes('最新潮汐表'), 'ordinary fact on non-expanded floor #9 KEPT');

    // Scene mode same-floor dedup check
    const sceneMeta = {};
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 12, '南港码头 加密铜牌 港务官 账本 潮汐表 商船', {
        topK: 12,
        maxPromptChars: 4800,
        chronicleRecall: { enabled: true, cutoff: 12, maxCount: 6, maxChars: 16000 },
        outMeta: sceneMeta
    });
    const afterChroniclesScene = scenePrompt.slice(scenePrompt.indexOf('</haro_chronicles>'));
    assert.equal(sceneMeta.chronicleCount, 1);
    assert.ok(sceneMeta.chronicleExpandedDedupedFacts >= 1, 'scene mode dedups ordinary floor #3 fact');
    assert.ok(!afterChroniclesScene.includes('id=' + g.facts.get('f_ord_3').shortId + ']'), 'scene mode suppresses ordinary floor #3 fact');
    assert.ok(afterChroniclesScene.includes('加密铜牌'), 'scene mode preserves secret fact on expanded floor #3');
    assert.ok(afterChroniclesScene.includes('最新潮汐表'), 'scene mode preserves ordinary fact on non-expanded floor #9');
});

// =========================================================================
// (f) Zero-spoiler isolation for private segments in single-speaker & scene modes
// =========================================================================
test('4.0-W2(f): zero-spoiler isolation for private chronicle segments in both single-speaker and scene interceptor paths', async () => {
    clearChronicleRecallCache();
    const rawChat = Array.from({ length: 9 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '陈默',
        mes: i === 8
            ? '我们聊聊之前发生的事，有没有什么隐情？'
            : `第${i}楼日常剧情。`
    }));

    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);

    h.graph.registerNpc('沈星');
    h.graph.registerNpc('陈默');
    h.graph.registerNpc('林晚');

    await h.graph.ingestEvent({
        event: { id: 'ev_z2', messageId: 2, participants: ['沈星', '陈默'], location: '旧书库' },
        facts: [
            makeFact('f_z2_pub', '沈星与陈默在旧书库整理目录。', 2, { entities: ['沈星', '陈默', '旧书库'] }),
            makeFact('f_z2_sec', '沈星在旧书库抄下密码青鸾九号。', 2, { entities: ['沈星', '青鸾九号'], isSecret: true })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_z2_pub', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '陈默', factId: 'f_z2_pub', sourceType: 'WITNESS', learnedAtMsg: 2 },
            { npcId: '沈星', factId: 'f_z2_sec', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    }, { skipEmbedding: true });

    await h.graph.ingestEvent({
        event: { id: 'ev_z3', messageId: 3, participants: ['沈星'], location: '地下密室' },
        facts: [
            makeFact('f_z3_sec', '沈星独自在地下密室藏匿火药箱。', 3, { entities: ['沈星', '火药箱'], isSecret: true })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_z3_sec', sourceType: 'ACTOR', learnedAtMsg: 3 }
        ]
    }, { skipEmbedding: true });

    // Floor 2: mixed public + private chronicle
    h.graph.setFloorSummary(2, makeChronicleRecord(2, {
        storyTime: '10月2日',
        location: '旧书库',
        overview: '旧书库整理目录',
        publicText: '沈星与陈默在旧书库共同整理地方志目录。',
        privateSegments: [
            { participants: ['沈星'], factIds: ['f_z2_sec'], text: '趁陈默搬书时，沈星独自抄下密码青鸾九号。' }
        ],
        sourceStamp: floorStamp(rawChat[2])
    }));
    // Floor 3: all-private chronicle (MUST NOT leak overview or body to outsiders!)
    h.graph.setFloorSummary(3, makeChronicleRecord(3, {
        storyTime: '10月3日 深夜',
        location: '地下密室',
        overview: '沈星密室藏匿火药箱',
        privateSegments: [
            { participants: ['沈星'], factIds: ['f_z3_sec'], text: '沈星独自在地下密室藏匿了两箱火药。' }
        ],
        sourceStamp: floorStamp(rawChat[3])
    }));

    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '陈默',
        recentWindowSize: 16,
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            targetMinChars: 500,
            autoRetryMissing: true
        }
    });

    // 1. Single-speaker outsider 陈默 -> zero spoiler!
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    const promptChen = prompts.get('epistemic_graph_rag') || '';
    assert.ok(promptChen.includes('共同整理地方志目录'), 'outsider sees public segment of floor #2');
    assert.ok(!promptChen.includes('青鸾九号'), 'outsider NEVER sees private segment of floor #2');
    assert.ok(!promptChen.includes('火药'), 'outsider NEVER sees all-private floor #3 body or overview');
    assert.ok(!promptChen.includes('[H0003] #3'), 'all-private floor #3 completely excluded for outsider');

    // 2. Single-speaker insider 沈星 -> sees both private segments!
    s.activeSpeaker = '沈星';
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    const promptShen = prompts.get('epistemic_graph_rag') || '';
    assert.ok(promptShen.includes('青鸾九号'), 'insider sees own private segment on floor #2');
    assert.ok(promptShen.includes('藏匿了两箱火药'), 'insider sees own all-private floor #3');

    // 3. Scene mode with unauthorized audience [陈默, 林晚] -> zero spoiler!
    const sceneOutsider = await h.graph.buildSceneEpistemicPrompt(['陈默', '林晚'], 8, '旧书库密室隐情', {
        visibleFullFloors: new Set([4, 5, 6, 7, 8]),
        chronicleRecall: { enabled: true, cutoff: 9, maxCount: 6, maxChars: 16000 }
    });
    assert.ok(sceneOutsider.includes('共同整理地方志目录'));
    assert.ok(!sceneOutsider.includes('青鸾九号'), 'scene outsiders NEVER see floor #2 private segment');
    assert.ok(!sceneOutsider.includes('火药'), 'scene outsiders NEVER see all-private floor #3');

    // 4. Scene mode with authorized audience [陈默, 沈星] -> authorized private segment visible!
    const sceneWithInsider = await h.graph.buildSceneEpistemicPrompt(['陈默', '沈星'], 8, '旧书库密室隐情', {
        visibleFullFloors: new Set([4, 5, 6, 7, 8]),
        chronicleRecall: { enabled: true, cutoff: 9, maxCount: 6, maxChars: 16000 }
    });
    assert.ok(sceneWithInsider.includes('青鸾九号'), 'scene including authorized 沈星 sees floor #2 private segment');
    assert.ok(sceneWithInsider.includes('藏匿了两箱火药'), 'scene including authorized 沈星 sees floor #3');

    // 4b. Live scene-mode epistemicGraphInterceptor end-to-end check
    s.speakerMode = 'scene';
    const outSceneChat = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outSceneChat, 8192, () => {}, 'normal');
    const liveScenePrompt = prompts.get('epistemic_graph_rag') || '';
    assert.ok(rawChat.every(m => m.is_system === false), 'scene mode never mutates rawChat is_system');
    assert.ok(liveScenePrompt.includes('<haro_chronicles'), 'live scene interceptor injects <haro_chronicles>');
    assert.ok(!outSceneChat.some(m => m.mes === rawChat[2].mes), 'valid older floor #2 trimmed in scene outbound chat');
    const sceneLogs = vm.runInContext('memoryLogStore.getLogs(getContext().chatId)', env) || [];
    const latestSceneLog = sceneLogs.find(e => e.kind === 'recall' && e.isSceneMode);
    assert.ok(latestSceneLog && latestSceneLog.chronicleCount >= 1, 'scene recall log captures additive chronicle telemetry');

    // 5. Additive memory_logs telemetry unit check (zero breaking changes when omitted)
    const store = createMemoryLogStore({ storage: null });
    const legacyLog = store.appendRecall('chat_1', { floor: 5, items: [] });
    assert.equal('chronicleCount' in legacyLog, false, 'legacy log omits chronicle fields when absent');
    const chronLog = store.appendRecall('chat_1', {
        floor: 6,
        items: [],
        chronicleCount: 3,
        chronicleChars: 2400,
        chronicleFloors: [1, 2, 3],
        chronicleExpandedDedupedFacts: 2
    });
    assert.equal(chronLog.chronicleCount, 3);
    assert.equal(chronLog.chronicleChars, 2400);
    assert.deepEqual(chronLog.chronicleFloors, [1, 2, 3]);
    assert.equal(chronLog.chronicleExpandedDedupedFacts, 2);
});

// =========================================================================
// (g) Paired older user floor trimming in alternating SillyTavern chats
// =========================================================================
test('4.0-W2(g): alternating chat trims paired older user floors covered by valid assistant chronicles without orphaning user rows', async () => {
    clearChronicleRecallCache();
    // 12-floor alternating chat: 0=asst, 1=user, 2=asst, 3=user, ..., 10=asst, 11=user
    const rawChat = Array.from({ length: 12 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 11
            ? '我们回顾一下之前几场查访吧。'
            : (i % 2 === 1 ? `玩家第${i}楼发言：询问线索${i}的去向。` : `助手第${i}楼正文：沈星回应并记录线索${i}。`)
    }));

    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        recentWindowSize: 16,
        autoHideCoveredFloors: true,
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            targetMinChars: 500,
            autoRetryMissing: true
        }
    });

    // Chronicles ONLY on assistant floors 0, 2, 4, 6 (real SillyTavern behavior; each embeds preceding user input)
    for (const fl of [0, 2, 4, 6]) {
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月1${fl}日`,
            location: `站点${fl}`,
            overview: `第${fl}楼回合纪要`,
            publicText: `第${fl}楼纪要正文：记录玩家上条输入及沈星在站点${fl}的完整行动与回应。`,
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }

    // 1. All older assistant floors 0, 2, 4, 6 valid -> trims 0..6 (including paired user floors 1, 3, 5), keeping exact 5 recent rows [7..11]
    const outAll = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outAll, 8192, () => {}, 'normal');
    assert.ok(rawChat.every(m => m.is_system === false), 'never mutates rawChat is_system');
    assert.equal(outAll.length, 5, 'keeps exact keepRecentRawFloors=5 rows without orphaned user rows');
    assert.deepEqual(
        outAll.map(m => m.mes),
        rawChat.slice(7).map(m => m.mes),
        'kept rows are strictly floors 7..11'
    );

    // 2. Delete assistant floor #4 chronicle -> fail-closed keeps BOTH paired user floor #3 AND assistant floor #4!
    h.graph.deleteFloorSummary(4);
    const outMissingPair = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outMissingPair, 8192, () => {}, 'normal');
    assert.equal(outMissingPair.length, 7, 'keeps pair [3, 4] plus recent 5 [7..11]');
    assert.ok(outMissingPair.some(m => m.mes === rawChat[3].mes), 'user floor #3 kept fail-closed when assistant floor #4 lacks chronicle');
    assert.ok(outMissingPair.some(m => m.mes === rawChat[4].mes), 'assistant floor #4 kept fail-closed');
    assert.ok(!outMissingPair.some(m => m.mes === rawChat[1].mes), 'paired user floor #1 still trimmed');
    assert.ok(!outMissingPair.some(m => m.mes === rawChat[5].mes), 'paired user floor #5 still trimmed');

    // 3. Mismatched coveredFloors stamp on user floor #1 -> fail-closed preserves user floor #1!
    h.graph.coveredFloors.set(1, 'stale:deadbeef');
    const outEditedUser = structuredClone(rawChat);
    await env.epistemicGraphInterceptor(outEditedUser, 8192, () => {}, 'normal');
    assert.ok(outEditedUser.some(m => m.mes === rawChat[1].mes), 'edited user floor #1 preserved fail-closed on coveredFloors stamp mismatch');
});

