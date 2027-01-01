import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    normalizeFloorChronicle,
    selectFloorChroniclesForRecall,
    clearChronicleRecallCache
} from '../floor_chronicles.js';
import { buildCommitmentHookBoostByFloor, buildFactScoreByFloor } from '../memory_prompt.js';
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

// =========================================================================
// (W3-a) Wide-pool candidateFloorScores (0.85 damped) wakes chronicles beyond topK=8
// =========================================================================
test('4.0-W3(a): buildFactScoreByFloor 0.85 damping and wide-pool candidateFloorScores wake chronicle outside topK=8', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');

    // 1. Unit check on buildFactScoreByFloor(graph, factGroups, wideCandidateFloorMaps)
    const unitScores = buildFactScoreByFloor(
        g,
        [[{ factId: 'f_top', messageId: 2, score: 0.9 }, { factId: 'f_low', messageId: 3, score: 0.4 }]],
        [{ 2: 0.95, 3: 0.9, 12: 0.8, '': 0.99, '-1': 0.9, bad: 0.9 }, new Map([[12, 0.92], [15, 0.7]])]
    );
    assert.equal(unitScores.get(2), 0.9, 'topK fact score (0.9) must not be overridden by damped 0.95*0.85=0.8075');
    assert.ok(Math.abs(unitScores.get(3) - 0.765) < 1e-6, 'higher damped wide score (0.9*0.85=0.765) lifts lower floor score');
    assert.ok(Math.abs(unitScores.get(12) - 0.782) < 1e-6, 'max across multiple wide maps with 0.85 damping (0.92*0.85=0.782)');
    assert.ok(Math.abs(unitScores.get(15) - 0.595) < 1e-6, 'wide-only runner-up floor gets 0.85 damped score');
    assert.equal(unitScores.has(0), false, 'empty string key must NOT parse as floor 0');

    // 2. Scene mode: 9 distinct higher-scoring facts on floors 2..10 fill topK=8, while older floor 1 lands
    //    beyond topK=8 in pre-truncation candidateFloorScores, and floor 1's chronicle uses paraphrased wording
    //    (zero lexical overlap with query) so it wakes STRICTLY via wide-pool candidateFloorScores.
    const places = ['钟楼顶层', '北港灯塔', '旧船坞', '城南书局', '天文台', '修道院', '档案馆', '海关阁楼', '古桥亭'];
    const actions = ['拆解', '校准', '测绘', '拓印', '比对', '封印', '清理', '复原', '记录'];
    const objects = ['红漆木盒', '铜铃刻纹', '黄铜游标', '暗格图纸', '铁链锁扣', '石阶记号', '灯油铜壶', '象牙刻度', '银质指针'];
    for (let fl = 1; fl <= 14; fl++) {
        if (fl === 1) {
            await g.ingestEvent({
                event: { id: 'ev_w_1', messageId: 1, participants: ['沈星', '陈默'], location: '修船厂' },
                facts: [makeFact('fw_1', '沈星核对星象罗盘底盖的刻字编号，确认源自旧港工坊。', 1, {
                    entities: ['沈星', '星象罗盘'],
                    keywords: ['星象罗盘'],
                    importance: 'normal'
                })],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'fw_1', sourceType: 'ACTOR', learnedAtMsg: 1 },
                    { npcId: '陈默', factId: 'fw_1', sourceType: 'WITNESS', learnedAtMsg: 1 }
                ]
            }, { skipEmbedding: true });
        } else if (fl >= 2 && fl <= 10) {
            const idx = fl - 2;
            await g.ingestEvent({
                event: { id: `ev_w_${fl}`, messageId: fl, participants: ['沈星', '陈默'], location: places[idx] },
                facts: [makeFact(`fw_${fl}`, `沈星在${places[idx]}${actions[idx]}星象罗盘与秘银齿轮，并核验${objects[idx]}。`, fl, {
                    entities: ['沈星', places[idx], objects[idx], '星象罗盘', '秘银齿轮'],
                    keywords: ['星象罗盘', '秘银齿轮', places[idx], objects[idx]],
                    importance: 'high'
                })],
                epistemicGrants: [
                    { npcId: '沈星', factId: `fw_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl },
                    { npcId: '陈默', factId: `fw_${fl}`, sourceType: 'WITNESS', learnedAtMsg: fl }
                ]
            }, { skipEmbedding: true });
        }
        // Floor 1 has paraphrased prose (zero query tokens!); others are generic distractors.
        const publicText = fl === 1
            ? '沈星与陈默在旧港工坊翻查木箱与铜牌账册，听老工匠讲述早年造船规矩。'
            : `第${fl}楼例行巡查，在街巷茶摊购置干粮、擦拭油灯并核对常规驿站文书编号${fl}。`;
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: fl === 1 ? '旧港工坊' : `常规站点${fl}`,
            overview: fl === 1 ? '旧港工坊查阅老工匠账册' : `第${fl}楼日常巡查`,
            publicText
        }));
    }

    // Confirm floor 1 is genuinely outside topK=8 activeFacts yet present in candidateFloorScores!
    const probe = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '星象罗盘与秘银齿轮的线索在哪里？',
        currentMsgId: 20,
        topK: 8
    });
    const topKFloors = new Set([...(probe.coreFacts || []), ...probe.activeFacts].map(f => g.facts.get(f.factId)?.messageId));
    assert.equal(topKFloors.has(1), false, 'floor 1 must be outside topK=8 activeFacts for this test to prove wide-pool wake-up');
    assert.ok(Number(probe.candidateFloorScores?.[1]) > 0, 'floor 1 must be present in pre-truncation candidateFloorScores');

    // In scene mode with maxCount=10 & recentBridgeCount=0, floors 2..10 + floor 1 wake up; floor 1 wakes ONLY via wide candidateFloorScores!
    const sceneMeta = {};
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '星象罗盘与秘银齿轮的线索在哪里？', {
        topK: 8,
        maxPromptChars: 3600,
        outMeta: sceneMeta,
        chronicleRecall: { enabled: true, cutoff: 20, maxCount: 10, maxChars: 16000, recentBridgeCount: 0 }
    });
    assert.ok(sceneMeta.chronicleFloors.includes(1), `scene wide-pool candidateFloorScores must wake floor #1 beyond topK=8, got [${sceneMeta.chronicleFloors}]`);
    assert.ok(scenePrompt.includes('[H0001] #1'), 'floor #1 chronicle injected into scene prompt');

    // 3. Single-NPC live interceptor (writing_turn.js) with topK=2: older floor 0 outside topK=2 wakes via candidateFloorScores!
    const rawChat = Array.from({ length: 16 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 15 ? '星象罗盘与秘银齿轮到底来自哪？' : `第${i}楼常规记录。`
    }));
    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');

    for (let fl = 0; fl <= 9; fl++) {
        if (fl === 0) {
            await h.graph.ingestEvent({
                event: { id: 'ev_wt_0', messageId: 0, participants: ['沈星'] },
                facts: [makeFact('fwt_0', '沈星核对星象罗盘底盖刻字，确认出自旧港船坞。', 0, {
                    entities: ['沈星', '星象罗盘'],
                    keywords: ['星象罗盘'],
                    importance: 'normal'
                })],
                epistemicGrants: [{ npcId: '沈星', factId: 'fwt_0', sourceType: 'ACTOR', learnedAtMsg: 0 }]
            }, { skipEmbedding: true });
        } else if (fl === 1 || fl === 2) {
            await h.graph.ingestEvent({
                event: { id: `ev_wt_${fl}`, messageId: fl, participants: ['沈星'] },
                facts: [makeFact(`fwt_${fl}`, `沈星在${places[fl]}${actions[fl]}星象罗盘与秘银齿轮，并登记${objects[fl]}。`, fl, {
                    entities: ['沈星', places[fl], objects[fl], '星象罗盘', '秘银齿轮'],
                    keywords: ['星象罗盘', '秘银齿轮', places[fl], objects[fl]],
                    importance: 'high'
                })],
                epistemicGrants: [{ npcId: '沈星', factId: `fwt_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
            }, { skipEmbedding: true });
        }
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl + 1}日`,
            location: fl === 0 ? '旧港船坞' : `驿站${fl}`,
            overview: fl === 0 ? '旧港船坞老匠人口述' : `第${fl}楼常规过场`,
            publicText: fl === 0
                ? '沈星在旧港船坞听老匠人讲述木料烘干与旧账登记细节。'
                : `第${fl}楼平稳赶路、采购草料并整理常规行囊清单${fl}。`,
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }
    const singleProbe = await h.graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '星象罗盘与秘银齿轮到底来自哪？',
        currentMsgId: 15,
        topK: 2
    });
    const singleTopKFloors = new Set([...(singleProbe.coreFacts || []), ...singleProbe.activeFacts].map(f => h.graph.facts.get(f.factId)?.messageId));
    assert.equal(singleTopKFloors.has(0), false, 'floor 0 must be outside topK=2 in single-NPC probe');
    assert.ok(Number(singleProbe.candidateFloorScores?.[0]) > 0, 'floor 0 must exist in single-NPC candidateFloorScores');

    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        topK: 2,
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 6,
            recallMaxCount: 3,
            recallMaxChars: 16000,
            recentBridgeCount: 0,
            llmRerank: false
        }
    });
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    const singlePrompt = prompts.get('epistemic_graph_rag') || '';
    const snap = vm.runInContext('promptState.lastInterceptorSnapshot', env);
    assert.ok(snap?.chronicleFloors?.includes(0), `single-NPC interceptor wide-pool candidateFloorScores must wake floor #0 beyond topK=2, got [${snap?.chronicleFloors}]`);
    assert.ok(singlePrompt.includes('[H0000] #0'), 'floor #0 chronicle injected into single-NPC prompt');
});

// =========================================================================
// (W3-b) Woken commitments boost their origin floor via hookBoostByFloor (epistemic-safe, no double call)
// =========================================================================
test('4.0-W3(b): woken commitments boost origin floor via hookBoostByFloor without double evaluation or secret leaks', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');
    g.registerNpc('林晚');

    // Origin fact on floor 3 for 沈星's commitment, plus secret commitment on floor 4 known ONLY to 林晚.
    await g.ingestEvent({
        event: { id: 'ev_h3', messageId: 3, participants: ['沈星', '陈默'], location: '钟楼' },
        facts: [makeFact('f_cmt_origin_3', '沈星答应在黑曜钟楼交接旧账单。', 3, { entities: ['沈星', '黑曜钟楼'] })],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_cmt_origin_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '陈默', factId: 'f_cmt_origin_3', sourceType: 'WITNESS', learnedAtMsg: 3 }
        ]
    }, { skipEmbedding: true });
    g.addCommitment({
        id: 'cmt_hook_3',
        content: '到达黑曜钟楼时向陈默交接旧账单',
        knowers: ['沈星'],
        withNpcs: ['陈默'],
        triggerLocation: '黑曜钟楼',
        factId: 'f_cmt_origin_3',
        createdAtMsg: 3
    });

    await g.ingestEvent({
        event: { id: 'ev_h4', messageId: 4, participants: ['林晚'], location: '黑曜钟楼' },
        facts: [makeFact('f_cmt_secret_4', '林晚暗中定下在黑曜钟楼引爆密室机关的计划。', 4, { entities: ['林晚', '黑曜钟楼'], isSecret: true })],
        epistemicGrants: [
            { npcId: '林晚', factId: 'f_cmt_secret_4', sourceType: 'ACTOR', learnedAtMsg: 4 }
        ]
    }, { skipEmbedding: true });
    g.addCommitment({
        id: 'cmt_hook_4_secret',
        content: '在黑曜钟楼启动暗格机关',
        knowers: ['林晚'],
        triggerLocation: '黑曜钟楼',
        factId: 'f_cmt_secret_4',
        createdAtMsg: 4
    });

    // 14 eligible chronicles with maxCount=3, recentBridgeCount=0.
    // Floor 3 chronicle has paraphrased wording (no direct mention of '黑曜钟楼'), so hookBoostByFloor wakes it!
    for (let fl = 1; fl <= 14; fl++) {
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: fl === 3 ? '高塔东侧' : (fl === 4 ? '地下密室' : `街道${fl}`),
            overview: fl === 3 ? '高塔东侧低声约定交接' : `第${fl}楼常规行程`,
            publicText: fl === 3
                ? '沈星在高塔东侧廊下低声敲定日后重逢时移交卷宗的暗号。'
                : (fl === 4 ? '' : `第${fl}楼众人沿河道巡查并清点补给箱编号${fl}。`),
            privateSegments: fl === 4
                ? [{ participants: ['林晚'], factIds: ['f_cmt_secret_4'], text: '林晚独自调试暗格机关引信。' }]
                : []
        }));
    }

    // Spy on getProactiveCommitmentsForNpc to ensure scene mode invokes it ONCE per NPC (not twice!)
    let cmtCallCount = 0;
    const origGetCmt = g.getProactiveCommitmentsForNpc.bind(g);
    g.getProactiveCommitmentsForNpc = (...args) => {
        cmtCallCount++;
        return origGetCmt(...args);
    };

    const sceneMeta = {};
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '我们终于来到了黑曜钟楼。', {
        presentNpcs: ['沈星', '陈默'],
        currentLocation: '黑曜钟楼',
        outMeta: sceneMeta,
        chronicleRecall: { enabled: true, cutoff: 20, maxCount: 3, maxChars: 16000, recentBridgeCount: 0 }
    });
    assert.equal(cmtCallCount, 2, 'buildSceneEpistemicPrompt must call getProactiveCommitmentsForNpc exactly once per NPC (2 NPCs = 2 calls)');
    assert.ok(sceneMeta.chronicleHookBoostedCount >= 1, 'hookBoostByFloor must register at least 1 hook-boosted chronicle floor');
    assert.ok(sceneMeta.chronicleFloors.includes(3), `woken commitment must boost origin floor #3 into chronicles, got [${sceneMeta.chronicleFloors}]`);
    assert.ok(scenePrompt.includes('[H0003] #3'), 'origin floor #3 chronicle rendered in prompt');
    assert.ok(!sceneMeta.chronicleFloors.includes(4) && !scenePrompt.includes('暗格机关'), 'secret commitment of absent 林晚 must NEVER leak or boost floor #4');

    // Single-NPC live interceptor check: commitment wakes floor #3 and getProactiveCommitmentsForNpc called only ONCE!
    const rawChat = Array.from({ length: 16 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 15 ? '我们终于来到了黑曜钟楼。' : `第${i}楼常规过场。`
    }));
    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    h.graph.registerNpc('陈默');
    await h.graph.ingestEvent({
        event: { id: 'ev_s3', messageId: 3, participants: ['沈星', '陈默'], location: '黑曜钟楼' },
        facts: [makeFact('f_s_cmt_3', '沈星答应在黑曜钟楼交接旧账单。', 3, { entities: ['沈星', '黑曜钟楼'] })],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_s_cmt_3', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    }, { skipEmbedding: true });
    h.graph.addCommitment({
        id: 'cmt_s_hook_3',
        content: '到达黑曜钟楼时向陈默交接旧账单',
        knowers: ['沈星'],
        withNpcs: ['陈默'],
        triggerLocation: '黑曜钟楼',
        factId: 'f_s_cmt_3',
        createdAtMsg: 3
    });
    for (let fl = 0; fl <= 9; fl++) {
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl + 1}日`,
            location: fl === 3 ? '高塔东侧' : `街区${fl}`,
            overview: fl === 3 ? '高塔东侧约定交接' : `第${fl}楼常规行程`,
            publicText: fl === 3
                ? '沈星在高塔东侧低声敲定日后移交卷宗的暗语。'
                : `第${fl}楼按日常路线巡街并补充干粮清水${fl}。`,
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }
    let singleCmtCalls = 0;
    const origSingleCmt = h.graph.getProactiveCommitmentsForNpc.bind(h.graph);
    h.graph.getProactiveCommitmentsForNpc = (...args) => {
        singleCmtCalls++;
        return origSingleCmt(...args);
    };
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        autoCommitments: true,
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 6,
            recallMaxCount: 3,
            recallMaxChars: 16000,
            recentBridgeCount: 0,
            llmRerank: false
        }
    });
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    assert.equal(singleCmtCalls, 1, 'single-NPC interceptor must compute wokenCommitments once and reuse in buildEpistemicPrompt');
    const snap = vm.runInContext('promptState.lastInterceptorSnapshot', env);
    assert.ok(snap?.chronicleFloors?.includes(3), `single-NPC hookBoostByFloor must wake floor #3, got [${snap?.chronicleFloors}]`);
    assert.ok(snap?.chronicleHookBoostedCount >= 1, 'single-NPC snapshot records chronicleHookBoostedCount');
});

// =========================================================================
// (W3-c) recentBridgeCount pins newest bridge floor(s) in scene & interceptor prompts
// =========================================================================
test('4.0-W3(c): recentBridgeCount pins newest eligible bridge floor(s) in buildSceneEpistemicPrompt and live interceptor', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');

    // 15 eligible chronicles (floors 1..15); floors 2 & 5 match query '青铜星盘密纹',
    // while newest floors 14 & 15 are completely unrelated domestic prose.
    for (let fl = 1; fl <= 15; fl++) {
        const matched = fl === 2 || fl === 5;
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: matched ? '旧天文台' : `客栈${fl}`,
            overview: matched ? `旧天文台破译青铜星盘密纹${fl}` : `第${fl}楼夜间修整喝粥`,
            publicText: matched
                ? `沈星与陈默在旧天文台反复对照青铜星盘密纹，记录下第${fl}号星图坐标。`
                : `第${fl}楼夜雨绵绵，众人在客栈堂屋喝热粥休息，未提任何旧案线索${fl}。`
        }));
    }

    // With recentBridgeCount = 2 -> floors 14 & 15 MUST be pinned as recent_bridge!
    const metaBridge2 = {};
    const promptBridge2 = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '青铜星盘密纹的坐标是多少？', {
        outMeta: metaBridge2,
        chronicleRecall: { enabled: true, cutoff: 16, maxCount: 4, maxChars: 16000, recentBridgeCount: 2 }
    });
    assert.equal(metaBridge2.chronicleBridgeCount, 2, 'chronicleBridgeCount should equal 2');
    assert.ok(metaBridge2.chronicleFloors.includes(14) && metaBridge2.chronicleFloors.includes(15), 'newest eligible floors 14 & 15 pinned');
    assert.ok(promptBridge2.includes('[H0014] #14') && promptBridge2.includes('[H0015] #15'), 'bridge floors rendered in <haro_chronicles>');
    assert.equal(metaBridge2.chronicleItems.filter(it => it.reason === 'recent_bridge').length, 2, 'chronicleItems marks both bridge floors as recent_bridge');

    // With recentBridgeCount = 0 -> unrelated floor 15 is NOT pinned!
    const metaBridge0 = {};
    await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '青铜星盘密纹的坐标是多少？', {
        outMeta: metaBridge0,
        chronicleRecall: { enabled: true, cutoff: 16, maxCount: 4, maxChars: 16000, recentBridgeCount: 0 }
    });
    assert.equal(metaBridge0.chronicleBridgeCount, 0, 'chronicleBridgeCount should be 0 when disabled');
    assert.ok(!metaBridge0.chronicleFloors.includes(15), 'unrelated floor 15 not pinned when recentBridgeCount=0');

    // Live interceptor check with nativeChronicle.recentBridgeCount = 1
    const rawChat = Array.from({ length: 16 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 15 ? '青铜星盘密纹的坐标是多少？' : `第${i}楼原文。`
    }));
    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    for (let fl = 0; fl <= 10; fl++) {
        const matched = fl === 1 || fl === 3;
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl + 1}日`,
            location: matched ? '旧天文台' : `客栈${fl}`,
            overview: matched ? `旧天文台青铜星盘密纹${fl}` : `第${fl}楼喝茶歇脚`,
            publicText: matched
                ? `沈星在旧天文台解析青铜星盘密纹并抄录星图坐标${fl}。`
                : `第${fl}楼在路边客栈喝茶歇脚，闲聊天气与菜肴${fl}。`,
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 4,
            recallMaxChars: 16000,
            recentBridgeCount: 1,
            llmRerank: false
        }
    });
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    const snap = vm.runInContext('promptState.lastInterceptorSnapshot', env);
    assert.equal(snap.chronicleBridgeCount, 1, 'live interceptor records chronicleBridgeCount=1');
    assert.ok(snap.chronicleFloors.includes(10), 'newest trimmed floor #10 pinned right outside keepRecentRawFloors=5');
    assert.ok((prompts.get('epistemic_graph_rag') || '').includes('[H0010] #10'), 'bridge floor #10 injected in prompt');
});

// =========================================================================
// (W3-d) Optional rerankChronicles callback re-ranks shortlisted chronicles + graceful fallback
// =========================================================================
test('4.0-W3(d): optional rerankChronicles callback re-ranks shortlist, records telemetry, and falls back gracefully (direct & live interceptor)', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('陈默');

    // Seed 14 chronicles so totalEligible (14) > maxCount (3); floor 14 is bridge, floors 1..13 compete in shortlist.
    // Floors 1..4 all mention '港务密档', with floor 1 & 2 lexically denser than floor 4.
    for (let fl = 1; fl <= 14; fl++) {
        const denseMatch = fl === 1 || fl === 2;
        const subtleMatch = fl === 4;
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: denseMatch ? '港务局档案馆' : (subtleMatch ? '北岸旧茶楼' : `路途${fl}`),
            overview: denseMatch ? `港务局核查港务密档封条${fl}` : (subtleMatch ? '茶楼暗提港务密档真正的藏匿暗语' : `第${fl}楼普通赶路`),
            publicText: denseMatch
                ? `沈星与陈默在港务局档案馆逐页翻阅港务密档目录，登记港务密档封条与编号${fl}。`
                : (subtleMatch
                    ? '北岸旧茶楼掌柜随口提起港务密档其实藏在钟楼阁楼夹层。'
                    : `第${fl}楼在城郊驿站整顿车马、添置灯油与草料${fl}。`)
        }));
    }

    // 1. Direct buildSceneEpistemicPrompt with rerankChronicles callback promoting floor 4 over floor 1 & 2
    let capturedArgs = null;
    const rerankMeta = {};
    const rerankPrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '港务密档藏在哪里？', {
        outMeta: rerankMeta,
        chronicleRecall: {
            enabled: true,
            cutoff: 20,
            maxCount: 3,
            maxChars: 16000,
            recentBridgeCount: 1,
            minRerankScore: 1.2,
            rerankChronicles: async (args) => {
                capturedArgs = args;
                const scoresByFloor = new Map();
                for (const item of args.shortlist) {
                    scoresByFloor.set(item.floor, item.floor === 4 ? 3.0 : (item.floor === 2 ? 1.8 : 0.4));
                }
                return { ok: true, scoresByFloor, cached: true, submittedCount: args.shortlist.length };
            }
        }
    });
    assert.ok(capturedArgs && capturedArgs.shortlist.length > 1, 'rerankChronicles invoked with multi-item shortlist');
    assert.equal(capturedArgs.activeLabel, '沈星、陈默');
    assert.equal(capturedArgs.maxSelect, 3);
    assert.equal(typeof capturedArgs.isAuthorized, 'function');
    assert.equal(rerankMeta.chronicleRerankUsed, true);
    assert.equal(rerankMeta.chronicleRerankCached, true);
    assert.equal(rerankMeta.chronicleRerankFallback, false);
    assert.equal(rerankMeta.chronicleBridgeCount, 1);
    assert.ok(rerankMeta.chronicleFloors.includes(14), 'bridge floor #14 preserved after rerank');
    assert.ok(rerankMeta.chronicleFloors.includes(4), 'rerank-promoted floor #4 selected');
    assert.ok(!rerankMeta.chronicleFloors.includes(1), 'rerank-demoted floor #1 excluded');
    assert.ok(rerankPrompt.includes('[H0004] #4') && rerankPrompt.includes('[H0014] #14'));
    assert.equal(rerankMeta.chronicleItems.find(it => it.floor === 4)?.reason, 'llm_rerank');
    assert.equal(rerankMeta.chronicleItems.find(it => it.floor === 14)?.reason, 'recent_bridge');

    // 2. Direct buildSceneEpistemicPrompt graceful fallback on { fallback: true }
    const fallbackMeta = {};
    const fallbackPrompt = await g.buildSceneEpistemicPrompt(['沈星', '陈默'], 20, '港务密档藏在哪里？', {
        outMeta: fallbackMeta,
        chronicleRecall: {
            enabled: true,
            cutoff: 20,
            maxCount: 3,
            maxChars: 16000,
            recentBridgeCount: 1,
            rerankChronicles: async () => ({ ok: false, fallback: true, reason: 'timeout' })
        }
    });
    assert.equal(fallbackMeta.chronicleRerankUsed, false);
    assert.equal(fallbackMeta.chronicleRerankFallback, true);
    assert.equal(fallbackMeta.chronicleBridgeCount, 1);
    assert.ok(fallbackMeta.chronicleCount >= 2, 'local selection preserved intact on rerank fallback');
    assert.ok(fallbackPrompt.includes('<haro_chronicles'), 'prompt still renders local chronicles on fallback');

    // 3. Live single-NPC & scene interceptor via bootHarness (verifies test/runtime_modules.mjs + rerank_turn.js + writing_turn.js)
    const rawChat = Array.from({ length: 16 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 === 1 ? '林舟' : '沈星',
        mes: i === 15 ? '港务密档藏在哪里？' : `第${i}楼剧情推进。`
    }));
    const h = await bootHarness({ chat: rawChat, withBridge: false });
    const env = h.idxSandbox;
    Object.assign(env, { setTimeout, clearTimeout, AbortController, structuredClone });
    const s = env.getSettings();
    const prompts = new Map();
    env.setExtensionPrompt = (tag, text) => prompts.set(tag, text);
    h.graph.registerNpc('沈星');
    h.graph.registerNpc('陈默');
    for (let fl = 0; fl <= 10; fl++) {
        const denseMatch = fl === 1 || fl === 2;
        const subtleMatch = fl === 4;
        h.graph.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl + 1}日`,
            location: denseMatch ? '港务局档案馆' : (subtleMatch ? '北岸旧茶楼' : `路途${fl}`),
            overview: denseMatch ? `港务局核查港务密档封条${fl}` : (subtleMatch ? '茶楼暗提港务密档真正藏匿暗语' : `第${fl}楼普通赶路`),
            publicText: denseMatch
                ? `沈星在港务局档案馆翻阅港务密档目录并记录港务密档编号${fl}。`
                : (subtleMatch
                    ? '北岸旧茶楼掌柜暗示港务密档藏在钟楼阁楼夹层。'
                    : `第${fl}楼常规出行与补给记录${fl}。`),
            sourceStamp: floorStamp(rawChat[fl])
        }));
    }
    Object.assign(s, {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        llmRerank: false,
        llmRerankMinScore: 1.5,
        llmRerankTimeoutMs: 5000,
        analysisApi: { mode: 'openai-compatible', apiFormat: 'openai', baseUrl: 'https://chronicle-wire.invalid/v1', model: 'fast-rerank' },
        summaryApi: { mode: 'tavern' },
        rerankApi: { mode: 'rerank-api', baseUrl: '', model: '' },
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 3,
            recallMaxChars: 16000,
            recentBridgeCount: 1,
            llmRerank: true
        }
    });

    // Mock generateSummary: promote the candidate mentioning '钟楼阁楼夹层' (floor 4), demote others!
    let liveRerankCalls = 0;
    env.generateSummary = async (_cfg, req) => {
        liveRerankCalls++;
        const scores = [];
        for (const line of String(req.prompt || '').split('\n')) {
            const m = line.match(/^- id=(c\d+)\b/);
            if (!m) continue;
            scores.push({ id: m[1], score: line.includes('钟楼阁楼夹层') ? 3.0 : 0.4 });
        }
        return JSON.stringify({ scores });
    };

    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    assert.equal(liveRerankCalls, 1, 'live single-NPC interceptor must invoke chronicle rerank once via runtime_modules.mjs');
    const singleSnap = vm.runInContext('promptState.lastInterceptorSnapshot', env);
    assert.equal(singleSnap.chronicleRerankUsed, true, 'single-NPC snapshot records chronicleRerankUsed=true');
    assert.equal(singleSnap.chronicleBridgeCount, 1, 'single-NPC snapshot records chronicleBridgeCount=1');
    assert.ok(singleSnap.chronicleFloors.includes(4) && singleSnap.chronicleFloors.includes(10), 'reranked floor #4 and bridge #10 both selected');
    assert.ok((prompts.get('epistemic_graph_rag') || '').includes('[H0004] #4'), 'reranked floor #4 rendered in single-NPC prompt');
    const singleLogs = vm.runInContext('memoryLogStore.getLogs(getContext().chatId)', env) || [];
    const latestSingleLog = singleLogs.find(e => e.kind === 'recall');
    assert.match(latestSingleLog?.stats?.diagnostics || '', /纪要精排/, 'recall log diagnostics includes chronicle rerank timing note');

    // Scene mode live interceptor with provider failure -> graceful fallback to local order
    s.speakerMode = 'scene';
    env.generateSummary = async () => {
        throw Object.assign(new Error('upstream 502'), { status: 502 });
    };
    await env.epistemicGraphInterceptor(structuredClone(rawChat), 8192, () => {}, 'normal');
    const sceneSnap = vm.runInContext('promptState.lastInterceptorSnapshot', env);
    assert.equal(sceneSnap.chronicleRerankFallback, true, 'scene snapshot records chronicleRerankFallback=true on provider error');
    assert.ok(!sceneSnap.chronicleRerankUsed, 'scene snapshot does not claim chronicleRerankUsed on fallback');
    assert.ok(sceneSnap.chronicleCount >= 2, 'scene local chronicles preserved on fallback');
    assert.ok((prompts.get('epistemic_graph_rag') || '').includes('<haro_chronicles'), 'scene prompt still injects local chronicles on fallback');
});

// =========================================================================
// (W3-e) Epistemic isolation: sceneAudience factScoreByFloor restriction + hookBoostByFloor defense-in-depth
// =========================================================================
test('4.0-W3(e): sceneAudience isolates factScoreByFloor from non-audience NPCs and hookBoostByFloor rejects conflictRumor, distorted/rumor/inferred secrets, and post-cutoff floors', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph(null);
    g.registerNpc('沈星');
    g.registerNpc('林晚');
    g.registerNpc('陈默');

    // 1. sceneAudience side-channel repro: sceneNpcs=['沈星','林晚','陈默'], chronicleRecall.sceneAudience=['沈星'].
    //    Floor #5 is a mixed chronicle (generic public segment + 林晚's secret fact f_sec_5).
    //    Floor #6 is a mixed chronicle (generic public segment + shared secret fact f_shared_6 held ONLY by 林晚 & 陈默).
    //    Querying those secrets MUST NOT wake floor #5 or #6 into 沈星's chronicles via factScoreByFloor!
    await g.ingestEvent({
        event: { id: 'ev_sc5', messageId: 5, participants: ['林晚'], location: '南街客栈' },
        facts: [
            makeFact('f_sec_5', '林晚趁夜把血玉密诏藏进青铜古钟内壁夹层。', 5, { entities: ['林晚', '血玉密诏', '青铜古钟'], keywords: ['血玉密诏', '青铜古钟'], isSecret: true })
        ],
        epistemicGrants: [
            { npcId: '林晚', factId: 'f_sec_5', sourceType: 'ACTOR', learnedAtMsg: 5 }
        ]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_sc6', messageId: 6, participants: ['林晚', '陈默'], location: '北岸旧仓' },
        facts: [
            makeFact('f_shared_6', '林晚与陈默在北岸旧仓核对血玉密诏与青铜古钟暗格图纸。', 6, { entities: ['林晚', '陈默', '血玉密诏', '青铜古钟'], keywords: ['血玉密诏', '青铜古钟'], isSecret: true })
        ],
        epistemicGrants: [
            { npcId: '林晚', factId: 'f_shared_6', sourceType: 'ACTOR', learnedAtMsg: 6 },
            { npcId: '陈默', factId: 'f_shared_6', sourceType: 'WITNESS', learnedAtMsg: 6 }
        ]
    }, { skipEmbedding: true });

    for (let fl = 1; fl <= 14; fl++) {
        g.setFloorSummary(fl, makeChronicleRecord(fl, {
            storyTime: `10月${fl}日`,
            location: fl === 5 ? '南街客栈' : (fl === 6 ? '北岸旧仓' : `驿站${fl}`),
            overview: fl === 5 ? '南街早市采购蔬果' : (fl === 6 ? '北岸码头修补缆绳' : `第${fl}楼常规赶路`),
            publicText: fl === 5
                ? '城门早市人来人往，街市商贩叫卖蔬果布匹并清点日常货车。'
                : (fl === 6
                    ? '码头工人在岸边修补麻绳与木板，记录常规船只靠泊时间。'
                    : `第${fl}楼沿官道平稳行进、喂马修车并登记日常开支${fl}。`),
            privateSegments: fl === 5
                ? [{ participants: ['林晚'], factIds: ['f_sec_5'], text: '林晚独自将血玉密诏藏进青铜古钟内壁夹层。' }]
                : (fl === 6
                    ? [{ participants: ['林晚', '陈默'], factIds: ['f_shared_6'], text: '林晚与陈默密议血玉密诏与青铜古钟暗格图纸。' }]
                    : [])
        }));
    }

    const restrictedMeta = {};
    const restrictedPrompt = await g.buildSceneEpistemicPrompt(['沈星', '林晚', '陈默'], 20, '血玉密诏藏在青铜古钟哪里？', {
        presentNpcs: ['沈星', '林晚', '陈默'],
        outMeta: restrictedMeta,
        chronicleRecall: {
            enabled: true,
            sceneAudience: ['沈星'],
            cutoff: 20,
            maxCount: 3,
            maxChars: 16000,
            recentBridgeCount: 0
        }
    });
    assert.ok(!restrictedMeta.chronicleFloors.includes(5), `restricted sceneAudience=['沈星'] must NOT wake mixed floor #5 via 林晚's secret, got [${restrictedMeta.chronicleFloors}]`);
    assert.ok(!restrictedMeta.chronicleFloors.includes(6), `restricted sceneAudience=['沈星'] must NOT wake mixed floor #6 via 林晚+陈默 shared secret, got [${restrictedMeta.chronicleFloors}]`);
    assert.ok(!restrictedPrompt.includes('[H0005] #5') && !restrictedPrompt.includes('[H0006] #6'), 'mixed floors #5/#6 must not be woken by non-audience secret side-channel');

    // Positive control: when sceneAudience includes 林晚, floors #5 and #6 legitimately wake up!
    const authorizedMeta = {};
    await g.buildSceneEpistemicPrompt(['沈星', '林晚', '陈默'], 20, '血玉密诏藏在青铜古钟哪里？', {
        presentNpcs: ['沈星', '林晚', '陈默'],
        outMeta: authorizedMeta,
        chronicleRecall: {
            enabled: true,
            sceneAudience: ['沈星', '林晚'],
            cutoff: 20,
            maxCount: 3,
            maxChars: 16000,
            recentBridgeCount: 0
        }
    });
    assert.ok(authorizedMeta.chronicleFloors.includes(5) && authorizedMeta.chronicleFloors.includes(6), 'authorized sceneAudience including 林晚 wakes floors #5 & #6');

    // 2. Cutoff clamping in buildSceneEpistemicPrompt: commitment on floor #12 must NOT boost when chronicleRecall.cutoff=10
    await g.ingestEvent({
        event: { id: 'ev_cut12', messageId: 12, participants: ['沈星'], location: '北城钟楼' },
        facts: [makeFact('f_cut_12', '沈星答应在北城钟楼核对密信。', 12, { entities: ['沈星', '北城钟楼'] })],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_cut_12', sourceType: 'ACTOR', learnedAtMsg: 12 }]
    }, { skipEmbedding: true });
    g.addCommitment({
        id: 'cmt_cut_12',
        content: '在北城钟楼核对密信',
        knowers: ['沈星'],
        triggerLocation: '北城钟楼',
        factId: 'f_cut_12',
        createdAtMsg: 12
    });
    const cutoffMeta = {};
    await g.buildSceneEpistemicPrompt(['沈星'], 20, '我们终于来到北城钟楼。', {
        presentNpcs: ['沈星'],
        currentLocation: '北城钟楼',
        outMeta: cutoffMeta,
        chronicleRecall: {
            enabled: true,
            cutoff: 10,
            maxCount: 3,
            maxChars: 16000,
            recentBridgeCount: 0
        }
    });
    assert.equal(cutoffMeta.chronicleHookBoostedCount, 0, 'commitment on floor #12 must not boost when chronicleRecall.cutoff=10');

    // 3. Defense-in-depth on BOTH buildCommitmentHookBoostByFloor (memory_prompt.js) and _wtBuildHookBoostByFloor (writing_turn.js)
    const g2 = new LongTermEpistemicGraph(null);
    g2.registerNpc('沈星');
    await g2.ingestEvent({
        event: { id: 'ev_d1', messageId: 1, participants: ['沈星'] },
        facts: [
            makeFact('f_conflict', '码头仓库实为官府粮仓。', 1, { entities: ['沈星'] }),
            makeFact('f_sec_distorted', '暗格内藏有皇室密诏。', 2, { entities: ['沈星'], isSecret: true }),
            makeFact('f_sec_rumor', '密道通向城外废井。', 3, { entities: ['沈星'], isSecret: true }),
            makeFact('f_sec_inferred', '地窖钥匙由账房掌管。', 4, { entities: ['沈星'], subtle: true }),
            makeFact('f_sec_valid', '沈星亲手锁好钟楼密盒。', 5, { entities: ['沈星'], isSecret: true }),
            makeFact('f_future', '沈星约定次月回港交接。', 12, { entities: ['沈星'] })
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_conflict', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_sec_distorted', sourceType: 'HEARSAY', sourceNpc: '路人', learnedAtMsg: 2, distortedContent: '听说暗格里只是旧账本' },
            { npcId: '沈星', factId: 'f_sec_rumor', sourceType: 'RUMOR_FALSE', sourceNpc: '路人', learnedAtMsg: 3 },
            { npcId: '沈星', factId: 'f_sec_inferred', sourceType: 'INFERRED', learnedAtMsg: 4 },
            { npcId: '沈星', factId: 'f_sec_valid', sourceType: 'ACTOR', learnedAtMsg: 5 },
            { npcId: '沈星', factId: 'f_future', sourceType: 'ACTOR', learnedAtMsg: 12 }
        ]
    }, { skipEmbedding: true });
    // Add a conflicting distorted hearsay on f_conflict so edge.conflictRumor is populated via real graph semantics.
    await g2.ingestEvent({
        event: { id: 'ev_d1_rumor', messageId: 2, participants: ['沈星'] },
        facts: [],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_conflict', sourceType: 'HEARSAY', sourceNpc: '船夫', learnedAtMsg: 2, distortedContent: '传言那是私盐库' }
        ]
    }, { skipEmbedding: true });
    assert.ok(g2._evidenceAt('沈星', 'f_conflict', 10)?.conflictRumor, 'precondition: f_conflict edge has conflictRumor');

    const syntheticHits = [
        { commitment: { factId: 'f_conflict' }, score: 6 },
        { commitment: { factId: 'f_sec_distorted' }, score: 6 },
        { commitment: { factId: 'f_sec_rumor' }, score: 6 },
        { commitment: { factId: 'f_sec_inferred' }, score: 6 },
        { commitment: { factId: 'f_sec_valid' }, score: 6 },
        { commitment: { factId: 'f_future' }, score: 6 }
    ];

    const mpHooks = buildCommitmentHookBoostByFloor(
        g2,
        syntheticHits.map(hit => ({ npcId: '沈星', hit })),
        10,
        new Map([[11, 0.2], [7, 0.19]])
    );
    assert.equal(mpHooks.has(1), false, 'memory_prompt hookBoost must reject edge.conflictRumor');
    assert.equal(mpHooks.has(2), false, 'memory_prompt hookBoost must reject distorted HEARSAY on secret fact');
    assert.equal(mpHooks.has(3), false, 'memory_prompt hookBoost must reject RUMOR_FALSE on secret fact');
    assert.equal(mpHooks.has(4), false, 'memory_prompt hookBoost must reject INFERRED on subtle/restricted fact');
    assert.equal(mpHooks.has(12), false, 'memory_prompt hookBoost must reject fact beyond cutoff');
    assert.equal(mpHooks.has(11), false, 'memory_prompt hookBoost must clamp baseHookMap beyond cutoff');
    assert.equal(mpHooks.get(7), 0.19, 'memory_prompt hookBoost preserves valid baseHookMap entry within cutoff');
    assert.ok(mpHooks.get(5) >= 0.18 && mpHooks.get(5) <= 0.22, 'memory_prompt hookBoost accepts true ACTOR secret grant');

    // Mirror check on _wtBuildHookBoostByFloor inside writing_turn.js VM sandbox!
    const h = await bootHarness({ chat: [{ is_user: true, is_system: false, name: '林舟', mes: '检查' }], withBridge: false });
    const wtHooks = h.idxSandbox._wtBuildHookBoostByFloor(g2, '沈星', syntheticHits, 10);
    assert.equal(wtHooks.has(1), false, 'writing_turn hookBoost must reject edge.conflictRumor');
    assert.equal(wtHooks.has(2), false, 'writing_turn hookBoost must reject distorted HEARSAY on secret fact');
    assert.equal(wtHooks.has(3), false, 'writing_turn hookBoost must reject RUMOR_FALSE on secret fact');
    assert.equal(wtHooks.has(4), false, 'writing_turn hookBoost must reject INFERRED on subtle/restricted fact');
    assert.equal(wtHooks.has(12), false, 'writing_turn hookBoost must reject fact beyond cutoff');
    assert.ok(wtHooks.get(5) >= 0.18 && wtHooks.get(5) <= 0.22, 'writing_turn hookBoost accepts true ACTOR secret grant');
});



