import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    filterChronicleForPerspective,
    selectFloorChroniclesForRecall,
    clearChronicleRecallCache,
    parseChronicleOutput,
    buildStandaloneChronicleMessages,
    formatChronicleInjectionBlock
} from '../floor_chronicles.js';
import { rerankChronicleShortlistWithLlm, createDeduplicatedLruCache } from '../chronicle_reranker.js';
import { PROMPT_DEFINITIONS, normalizeCustomPrompts } from '../prompt_registry.js';
import { usesStratifiedGraph } from '../transam_patch_utils.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';
import {
    checkReplyConsistency,
    storeGuardRecord,
    dismissGuardFinding,
    invalidateGuardRecords,
    collectPendingGuardCalibration
} from '../consistency_guard.js';
import { buildPersistedDataSnapshot } from '../persisted_data_view.js';
import { setFactMemoryTier } from '../memory_tiers.js';
import {
    buildBackendBackupEnvelope,
    resolveBestGraphSnapshot,
    resetOversizedBackupCache
} from '../backend_sync.js';
import {
    applyLoreRelationsToNpc,
    parseLoreStageExtractResponse
} from '../lore_profile_sync.js';
import { retractLoreStagesAbove } from '../role_profiles.js';
import { collectOpenEpistemicQuestions } from '../epistemic_evolution.js';
import { autoHealStaleMemories, diagnoseMissedRecall } from '../memory_self_heal.js';
import { rollbackAutoLeakCorrectionsAtFloor } from '../leak_review.js';
import { switchSwipeBranch, markTransamBatchInvalidated } from '../branch_recovery.js';
import { mergeNpcs } from '../identity_registry.js';
import { floorStamp } from '../floor_source.js';
import { bootHarness } from './host_fixture.mjs';

// ==================== P0-1: Off-screen Public Chronicle Isolation & Recent Bridge ====================

test('P0-1: off-screen public chronicle segments are hidden from absent NPCs, never pinned by recent_bridge, and downgrade to private_memory in scene mode', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林晚');

    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 2, location: '北港仓库', participants: ['沈星'] },
        facts: [
            {
                id: 'f_pub_2',
                shortId: 'f1',
                content: '沈星独自在北港仓库清点走私账本。',
                entities: ['沈星', '北港仓库', '走私账本'],
                isSecret: false
            }
        ],
        knowledgeGrants: [
            { npc: '沈星', factId: 'f_pub_2', sourceType: 'WITNESSED' }
        ]
    });
    g.messagePresence.set(2, new Set(['沈星']));
    g.setFloorSummary(2, {
        overview: '北港仓库清点账本',
        location: '北港仓库',
        segments: [
            {
                visibility: 'public',
                participants: ['沈星'],
                factIds: ['f_pub_2'],
                text: '沈星独自在北港仓库逐页清点走私账本并封存木箱。'
            }
        ]
    });

    // 1. Absent NPC 林晚 cannot view the off-screen public segment
    const absentFiltered = filterChronicleForPerspective(g.getFloorSummary(2), g, {
        activeId: '林晚',
        cutoff: 5
    });
    assert.equal(absentFiltered.visibleSegments.length, 0);
    assert.equal(absentFiltered.hiddenPrivateCount, 1);

    // 2. recent_bridge MUST NOT pin the absent floor for 林晚
    const absentRecall = selectFloorChroniclesForRecall(g, {
        queryText: '走私账本 北港仓库',
        activeId: '林晚',
        cutoff: 5,
        recentBridgeCount: 2,
        maxCount: 4
    });
    assert.equal(absentRecall.selected.length, 0);
    assert.equal(absentRecall.bridgeFloors.size, 0);

    // 3. Scene mode ['沈星', '林晚'] downgrades public segment to private_memory of 沈星 only
    const sceneFiltered = filterChronicleForPerspective(g.getFloorSummary(2), g, {
        isSceneMode: true,
        sceneAudience: ['沈星', '林晚'],
        cutoff: 5
    });
    assert.equal(sceneFiltered.visibleSegments.length, 1);
    assert.equal(sceneFiltered.visibleSegments[0].visibility, 'private');
    assert.deepEqual(sceneFiltered.visibleSegments[0].recipients, ['沈星']);
    const block = formatChronicleInjectionBlock([{
        floor: 2,
        codeIndex: 'H0002',
        overview: sceneFiltered.overview,
        text: sceneFiltered.text,
        visibleSegments: sceneFiltered.visibleSegments
    }]);
    assert.match(block, /<private_memory of="沈星">/);

    // 4. Distorted/RUMOR_FALSE grant does NOT unlock; valid HEARSAY at floor 4 unlocks only at cutoff >= 4
    g.grantKnowledge({ npcId: '林晚', factId: 'f_pub_2', sourceType: 'RUMOR_FALSE', distortedContent: '误传仓库着火', learnedAtMsg: 3 });
    assert.equal(
        filterChronicleForPerspective(g.getFloorSummary(2), g, { activeId: '林晚', cutoff: 5 }).visibleSegments.length,
        0,
        'RUMOR_FALSE/distorted grant must not unlock public chronicle'
    );
    g.grantKnowledge({ npcId: '林晚', factId: 'f_pub_2', sourceType: 'HEARSAY', learnedAtMsg: 4 });
    assert.equal(
        filterChronicleForPerspective(g.getFloorSummary(2), g, { activeId: '林晚', cutoff: 3 }).visibleSegments.length,
        0,
        'future HEARSAY grant must not unlock before grant floor'
    );
    assert.equal(
        filterChronicleForPerspective(g.getFloorSummary(2), g, { activeId: '林晚', cutoff: 5 }).visibleSegments.length,
        1,
        'valid HEARSAY grant unlocks at cutoff >= grant floor'
    );
});

// ==================== P0-2: idMap Remap & Fail-Closed privateAudience ====================

test('P0-2: inline/combined chronicle factIds remap through idMap on Floor 2+, and privateAudience fails closed on missing/deleted facts', async () => {
    clearChronicleRecallCache();
    const h = await bootHarness({
        chatId: 'audit-p0-2',
        chat: [
            { is_user: false, name: '沈星', mes: '第0楼开场白：雾港灯塔亮起。', swipe_id: 0 },
            { is_user: true, name: '林舟', mes: '我们去密室看看。', swipe_id: 0 },
            { is_user: false, name: '沈星', mes: '沈星悄悄把黄金虎符锁进暗格，没有让林晚看见。', swipe_id: 0 }
        ]
    });
    h.graph.bindPersona(h.ctx);
    h.graph.registerNpc('沈星');
    h.graph.registerNpc('林晚');
    h.idxSandbox.getSettings().nativeChronicle.enabled = true;

    // Seed Floor 0 with fact shortId 'f1' so Floor 2 local 'f1' collides!
    await h.graph.ingestEvent({
        event: { id: 'ev_0', messageId: 0, location: '灯塔', participants: ['沈星', '林晚'] },
        facts: [{ id: 'turn_0_1_f1', shortId: 'f1', content: '雾港灯塔在雨夜亮起信号灯。', entities: ['灯塔'], isSecret: false }],
        knowledgeGrants: [
            { npc: '沈星', factId: 'turn_0_1_f1', sourceType: 'WITNESSED' },
            { npc: '林晚', factId: 'turn_0_1_f1', sourceType: 'WITNESSED' }
        ]
    });

    // Floor 2 inline markup reuses local 'f1' for a brand-new secret fact AND references 'f1' in <haro_chronicle>
    const rawMarkup = [
        '沈星悄悄把黄金虎符锁进暗格，没有让林晚看见。',
        '<ta_graph_delta>',
        JSON.stringify({
            present: ['沈星'],
            location: '密室',
            facts: [{ id: 'f1', category: 'reveal', content: '沈星悄悄把黄金虎符锁进暗格。', entities: ['沈星', '黄金虎符'], isSecret: true }],
            grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: '沈星悄悄把黄金虎符锁进暗格' }]
        }),
        '</ta_graph_delta>',
        '<haro_chronicle>',
        'overview: 密室暗格事件',
        '---private | participants: 沈星 | facts: f1---',
        '沈星独自把黄金虎符锁进了密室暗格，确保林晚毫不知情，整件事没有任何外人知晓。',
        '</haro_chronicle>'
    ].join('\n');

    await vm.runInNewContext(
        `(async () => { await parseAndApplyGraphMarkup(${JSON.stringify(rawMarkup)}, 2, graph, { skipSave: true, rawChat: getContext().chat }); })()`,
        h.idxSandbox
    );

    const summary2 = h.graph.getFloorSummary(2);
    assert.ok(summary2, 'Floor 2 chronicle must be saved');
    const privSeg = summary2.segments.find(s => s.visibility === 'private');
    assert.ok(privSeg, 'Floor 2 private segment must exist');
    assert.ok(privSeg.factIds.length === 1 && privSeg.factIds[0] !== 'turn_0_1_f1' && privSeg.factIds[0] !== 'f1',
        `Floor 2 private segment factId must be remapped via idMap, got ${JSON.stringify(privSeg.factIds)}`);

    // Rightful knower 沈星 sees private segment; outsider 林晚 does not
    const knowerView = filterChronicleForPerspective(summary2, h.graph, { activeId: '沈星', cutoff: 5 });
    assert.equal(knowerView.visibleSegments.length, 1);
    const outsiderView = filterChronicleForPerspective(summary2, h.graph, { activeId: '林晚', cutoff: 5 });
    assert.equal(outsiderView.visibleSegments.length, 0);

    // Fail-closed: delete the secret fact -> even participant 沈星 MUST NOT bypass via missing fact!
    h.graph.removeFact(privSeg.factIds[0]);
    const afterDeleteView = filterChronicleForPerspective(summary2, h.graph, { activeId: '沈星', cutoff: 5 });
    assert.equal(afterDeleteView.visibleSegments.length, 0, 'deleted/missing secret factId must fail closed');
});

// ==================== P1-2, P1-3, P1-4: Trimming Fail-Closed, Backwards Splice & No-Hiding ====================

test('P1-2/P1-3/P1-4: native chronicle mode never legacy-trims un-chronicled floors past recentWindowSize, keeps rawChat unhidden, and syncGhostHiddenFloors returns []', async () => {
    clearChronicleRecallCache();
    const chat = [];
    for (let fl = 0; fl < 22; fl++) {
        chat.push({
            is_user: fl % 2 === 1,
            is_system: false,
            name: fl % 2 === 1 ? '林舟' : '沈星',
            swipe_id: 0,
            extra: {},
            mes: fl % 2 === 1
                ? `第${fl}楼玩家发言：继续查探北港码头。`
                : `第${fl}楼剧情正文：沈星在北港码头记录第${fl}批货箱清单。`
        });
    }
    const h = await bootHarness({ chatId: 'audit-p1-2-3-4', chat });
    Object.assign(h.ctx, { name1: '林舟', name2: '沈星', characterId: 0, async saveChat() {}, async saveMetadata() {} });
    h.graph.bindPersona(h.ctx);
    h.graph.registerNpc('沈星');
    Object.assign(h.idxSandbox.getSettings(), {
        enabled: true,
        speakerMode: 'manual',
        activeSpeaker: '沈星',
        recentWindowSize: 16,
        autoHideCoveredFloors: true,
        autoSeedProfileFromLore: false,
        autoJudgeRecall: false,
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            recentBridgeCount: 1,
            llmRerank: false
        }
    });
    h.idxSandbox.getSettings();

    // Mark floors 0..16 covered, but ONLY create valid chronicles on Floor 2 and Floor 6 (NOT Floor 4!)
    for (let fl = 0; fl <= 16; fl += 2) {
        h.graph.coveredFloors.set(fl, { stamp: floorStamp(chat[fl]), ts: Date.now() });
    }
    for (const fl of [2, 6]) {
        h.graph.setFloorSummary(fl, {
            overview: `第${fl}楼纪要`,
            sourceStamp: floorStamp(chat[fl]),
            sourceSwipeId: 0,
            segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: `第${fl}楼完整公开纪要：沈星在码头核对货箱并记录编号。` }]
        });
    }

    // P1-4: syncGhostHiddenFloors MUST be a no-op and return []
    const hidden = await vm.runInNewContext('syncGhostHiddenFloors(getContext(), { save: false })', h.idxSandbox);
    assert.deepEqual(Array.from(hidden), []);
    assert.ok(chat.every(m => !m.is_system), 'rawChat must never get is_system=true under nativeChronicle');

    // P1-2 / P1-3: Outgoing chat trims Floor 2 (+ user 1) and Floor 6 (+ user 5), but MUST KEEP Floor 4 (un-chronicled, older than recentWindowSize=16!)
    const outgoing = chat.map(m => ({ ...m }));
    await h.idxSandbox.epistemicGraphInterceptor(outgoing, 8192, () => {}, 'normal');

    const remainingMes = outgoing.map(m => String(m.mes || ''));
    assert.ok(!remainingMes.some(t => t.includes('第2楼剧情正文')), 'valid chronicled Floor 2 should be trimmed');
    assert.ok(!remainingMes.some(t => t.includes('第6楼剧情正文')), 'valid chronicled Floor 6 should be trimmed');
    assert.ok(remainingMes.some(t => t.includes('第4楼剧情正文')), 'un-chronicled Floor 4 beyond recentWindowSize MUST NOT be trimmed by trimByLegacy');
    assert.ok(chat.every(m => !m.is_system), 'interceptor must never mutate rawChat is_system');
});

// ==================== P1-5: Swipe Branch Isolation for manualEdited Chronicles ====================

test('P1-5: switching swipes isolates manualEdited chronicle to swipe 0 and restores it cleanly when switching back; swipeMismatch invalidates manualEdited', () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    const chat = [
        { is_user: true, name: '林舟', mes: '推开大门。', swipe_id: 0 },
        { is_user: false, name: '沈星', mes: '分支零正文：灯塔火光大亮。', swipe_id: 0, swipes: ['分支零正文：灯塔火光大亮。', '分支一正文：码头漆黑一片。'] }
    ];
    const stamp0 = floorStamp(chat[1]);
    g.coveredFloors.set(1, { stamp: stamp0, ts: Date.now() });
    g.setFloorSummary(1, {
        overview: '分支零手改纪要',
        manualEdited: true,
        sourceStamp: stamp0,
        swipeId: 0,
        segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: '分支零手改正文内容。' }]
    });

    // Switch from swipe 0 -> swipe 1
    chat[1].swipe_id = 1;
    chat[1].mes = chat[1].swipes[1];
    const stamp1 = floorStamp(chat[1]);
    switchSwipeBranch(g, 1, 0, 1, null, stamp0);

    assert.equal(g.getFloorSummary(1), null, 'swipe 1 must NOT inherit swipe 0 manualEdited chronicle');

    // Write swipe 1's own chronicle
    g.setFloorSummary(1, {
        overview: '分支一自动纪要',
        sourceStamp: stamp1,
        swipeId: 1,
        segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: '分支一自动生成纪要正文。' }]
    });
    assert.equal(g.getFloorSummary(1)?.overview, '分支一自动纪要');

    // Switch back from swipe 1 -> swipe 0 -> swipe 0 manualEdited chronicle restored!
    chat[1].swipe_id = 0;
    chat[1].mes = chat[1].swipes[0];
    switchSwipeBranch(g, 1, 1, 0, snap => (snap.covered?.stamp || snap.stamp) === stamp0, stamp1);

    const restored = g.getFloorSummary(1);
    assert.equal(restored?.overview, '分支零手改纪要');
    assert.equal(restored?.manualEdited, true);

    // markTransamBatchInvalidated: same-swipe edit keeps manualEdited, swipeMismatch removes it
    chat[1].mes = '分支零微调正文：灯塔火光更亮。';
    markTransamBatchInvalidated(g, 'b1', [1], floorStamp(chat[1]), chat[1].swipe_id);
    assert.equal(g.getFloorSummary(1)?.manualEdited, true, 'same-swipe edit preserves manualEdited summary');

    chat[1].swipe_id = 2;
    chat[1].mes = '全新分支二正文。';
    markTransamBatchInvalidated(g, 'b2', [1], floorStamp(chat[1]), chat[1].swipe_id);
    assert.equal(g.getFloorSummary(1), null, 'swipeMismatch must remove stale manualEdited summary from prior swipe');
});

// ==================== P1-6 & P2-2: recentNarrativeStart (historyFloors=0) & Multimodal/Prefix Delivery ====================

test('P1-6 & P2-2: recentNarrativeStart handles historyFloors=0 with active chronicles; delivery stamps multimodal & Name:-prefixed rows', async () => {
    const chat = [
        { is_user: false, name: '沈星', mes: '第0楼开场白。', swipe_id: 0 },
        { is_user: true, name: '林舟', mes: '第1楼玩家问题。', swipe_id: 0 },
        { is_user: false, name: '沈星', mes: '<ta_noise_pad>noise</ta_noise_pad>第2楼正文：潮水涨过石阶，沈星提着油灯走向栈桥。', swipe_id: 0 },
        { is_user: true, name: '林舟', mes: '第3楼玩家追问。', swipe_id: 0 },
        { is_user: false, name: '沈星', mes: '第4楼正文：栈桥尽头系着一条小舟。', swipe_id: 0 },
        { is_user: true, name: '林舟', mes: '第5楼最新输入。', swipe_id: 0 }
    ];
    const h = await bootHarness({ chatId: 'audit-p1-6-p2-2', chat, withBridge: true });
    h.graph.bindPersona(h.ctx);
    h.graph.setFloorSummary(0, {
        overview: '开场白',
        segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: '第0楼开场白摘要。' }]
    });

    // P1-6: patched Trans-AM with historyWindowEnabled=true but historyFloors=0 + active chronicles
    const startFloor = vm.runInNewContext(
        `recentNarrativeStart({ patched: true, historyWindowEnabled: true, historyFloors: 0 }, getContext().chat, 'normal', getSettings(), graph)`,
        h.idxSandbox
    );
    assert.ok(Number.isInteger(startFloor) && startFloor >= 0, `expected non-null narrative start floor, got ${startFloor}`);

    // P2-2: multimodal array content + Name: prefix with <ta_noise_pad> already stripped by ST regex
    const stamped = await vm.runInNewContext(`(async () => {
        const ctx = getContext();
        const rows = [
            { floor: 2, role: 'assistant', content: ctx.chat[2].mes },
            { floor: 3, role: 'user', content: ctx.chat[3].mes }
        ];
        const msgs = [
            { role: 'assistant', content: [{ type: 'text', text: '沈星: 第2楼正文：潮水涨过石阶，沈星提着油灯走向栈桥。' }] },
            { role: 'user', content: '林舟: 第3楼玩家追问。' }
        ];
        stampRecentNarrativeFloors(msgs, rows, ctx);
        return msgs.map(m => m.__taFloor);
    })()`, h.idxSandbox);
    assert.deepEqual(Array.from(stamped), [2, 3], 'multimodal array + Name: prefix + normalized story must stamp exact __taFloor');
});

// ==================== P1-7: Cutaway Scene queryRows Audience Scoping ====================

test('P1-7: buildSceneEpistemicPrompt filters queryRows to scene audience so off-screen dialogue never leaks into cutaway chronicle query', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林晚');
    g.registerNpc('陆青');

    // Seed 12 floors so recall threshold is active
    for (let fl = 1; fl <= 12; fl++) {
        g.setFloorSummary(fl, {
            overview: fl === 1 ? '东街古玩店翡翠印章' : `第${fl}楼普通日常`,
            location: fl === 1 ? '东街古玩店' : '茶棚',
            segments: [{
                visibility: 'public',
                participants: ['陆青'],
                factIds: [],
                text: fl === 1
                    ? '陆青在东街古玩店检验了一枚失传已久的翡翠印章。'
                    : `第${fl}楼陆青在茶棚整理账目与茶具。`
            }]
        });
    }
    // Floor 8: 沈星 & 林晚 talk about 翡翠印章, 陆青 is NOT present!
    g.messagePresence.set(8, new Set(['沈星', '林晚']));
    // Floor 9: cutaway scene to 陆青 talking about 喝茶
    g.messagePresence.set(9, new Set(['陆青']));

    let capturedQuerySegments = null;
    const outMeta = {};
    await g.buildSceneEpistemicPrompt(['陆青'], 14, '陆青独自在茶棚喝茶', {
        presentNpcs: ['陆青'],
        outMeta,
        querySegments: {
            currentText: '陆青独自在茶棚喝茶',
            recentTexts: ['沈星对林晚提起翡翠印章的秘密']
        },
        queryRows: [
            { floor: 8, text: '沈星对林晚提起翡翠印章的秘密', isUser: false },
            { floor: 9, text: '陆青独自在茶棚喝茶', isUser: true }
        ],
        chronicleRecall: {
            enabled: true,
            sceneAudience: ['陆青'],
            cutoff: 14,
            maxCount: 4,
            recentBridgeCount: 0,
            rerankChronicles: async ({ querySegments }) => {
                capturedQuerySegments = querySegments;
                return { used: false };
            }
        }
    });

    assert.ok(!(outMeta.chronicleFloors || []).includes(1), 'off-screen Floor 8 keyword 翡翠印章 must not recall Floor 1 for cutaway scene 陆青');
    if (capturedQuerySegments) {
        assert.ok(
            !(capturedQuerySegments.recentTexts || []).some(t => t.includes('翡翠印章')),
            'off-screen Floor 8 text must be stripped from cutaway scene querySegments'
        );
    }
});

// ==================== P1-8: Wide Candidate Pool, Distorted Side-Channel & Chitchat Rerank Skip ====================

test('P1-8: candidateFloorScores skips visibleFullFloors, distorted/RUMOR_FALSE/INFERRED, and non-direct isCore; chitchat skips recentTexts & rerank', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');

    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, location: '灯塔', participants: ['沈星'] },
        facts: [
            { id: 'f_core_1', content: '沈星出身江南书香门第。', entities: ['沈星', '江南'], isCore: true, importance: 'milestone' }
        ],
        knowledgeGrants: [{ npc: '沈星', factId: 'f_core_1', sourceType: 'WITNESSED' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_3', messageId: 3, location: '钟楼', participants: ['沈星'] },
        facts: [
            { id: 'f_rumor_3', content: '钟楼地窖藏着黄金虎符。', entities: ['钟楼', '黄金虎符'] }
        ],
        knowledgeGrants: [
            { npc: '沈星', factId: 'f_rumor_3', sourceType: 'RUMOR_FALSE', distortedContent: '传闻钟楼藏着黄金虎符。' }
        ]
    });
    await g.ingestEvent({
        event: { id: 'ev_5', messageId: 5, location: '码头', participants: ['沈星'] },
        facts: [
            { id: 'f_vis_5', content: '北港码头今晚停靠黑帆货轮。', entities: ['北港码头', '黑帆货轮'] }
        ],
        knowledgeGrants: [{ npc: '沈星', factId: 'f_vis_5', sourceType: 'WITNESSED' }]
    });

    const res = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '黄金虎符 黑帆货轮',
        currentMsgId: 8,
        visibleFullFloors: new Set([5])
    });
    const cfs = res.candidateFloorScores || {};
    assert.ok(!(1 in cfs), 'non-directly-relevant isCore fact on Floor 1 must not pollute candidateFloorScores');
    assert.ok(!(3 in cfs), 'RUMOR_FALSE/distorted edge on Floor 3 must not pollute candidateFloorScores');
    assert.ok(!(5 in cfs), 'visibleFullFloors (Floor 5) must be skipped in candidateFloorScores');

    // Chitchat turn skips recentTexts and skips chronicle rerank API (use 12 floors to exceed recall threshold)
    for (let fl = 1; fl <= 12; fl++) {
        g.setFloorSummary(fl, {
            overview: `第${fl}楼普通记录`,
            segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: fl === 2 ? '沈星在北港检验玄铁密匙并登记货单。' : `第${fl}楼码头巡逻记录。` }]
        });
    }
    const chitchatSel = selectFloorChroniclesForRecall(g, {
        queryText: '嗯',
        querySegments: { currentText: '嗯', recentTexts: ['玄铁密匙的来源是什么？'] },
        activeId: '沈星',
        cutoff: 15,
        recentBridgeCount: 0
    });
    assert.equal(chitchatSel.meta?.isChitchat, true, 'pure chitchat must expose meta.isChitchat=true');
    assert.ok(!chitchatSel.expandedFloors.has(2), 'chitchat must not pull recentTexts topic (玄铁密匙)');

    let rerankCalled = false;
    await g.buildEpistemicPrompt('沈星', 15, '嗯', {
        querySegments: { currentText: '嗯', recentTexts: ['玄铁密匙的来源是什么？'] },
        chronicleRecall: {
            enabled: true,
            cutoff: 15,
            recentBridgeCount: 0,
            rerankChronicles: async () => { rerankCalled = true; return { used: true }; }
        }
    });
    assert.equal(rerankCalled, false, 'chitchat turn must not invoke paid chronicle rerank callback');
});

// ==================== P1-9: clampInt null-coercion, Disguise & Tracked Fact Entity Isolation ====================

test('P1-9: null/empty params do not coerce to 0; unrevealed disguise & unauthorized tracked entities do not leak into shortlist', async () => {
    clearChronicleRecallCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星', '沈星', ['黑衣人']);
    g.registerNpc('林晚');
    g.registerNpc('旧路人');
    g.archivedNpcs.add('旧路人');

    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 2, location: '茶馆', participants: ['沈星', '林晚'] },
        facts: [
            { id: 'f_tracked_only_shen', content: '沈星持有玉麒麟印信。', entities: ['玉麒麟印信'], isSecret: false }
        ]
    });
    // Revoke/remove 林晚's grant on f_tracked_only_shen while keeping 沈星's tracked grant (林晚 was still present at Floor 2)
    g.messagePresence.set(2, new Set(['沈星', '林晚']));
    const trackedFactId = [...g.facts.values()].find(f => f.content.includes('玉麒麟印信')).id;
    g.grantKnowledge({ npcId: '沈星', factId: trackedFactId, sourceType: 'WITNESS', learnedAtMsg: 2 });
    g.knowledgeEdges.get('林晚')?.delete(trackedFactId);

    // Seed 12 floors so corpus exceeds recallThreshold (10) and builds shortlist
    for (let fl = 1; fl <= 12; fl++) {
        g.setFloorSummary(fl, {
            overview: fl === 2 ? '茶馆偶遇黑衣人' : `第${fl}楼记录`,
            segments: [{
                visibility: 'public',
                participants: ['林晚'],
                factIds: [],
                text: fl === 2
                    ? '林晚在茶馆二楼看到一名神秘黑衣人放下茶盏后迅速离开。'
                    : `第${fl}楼普通日常巡视记录。`
            }]
        });
    }

    // cutoff: null & minScore: null MUST NOT coerce to 0
    const res = selectFloorChroniclesForRecall(g, {
        queryText: '黑衣人 玉麒麟印信',
        activeId: '林晚',
        cutoff: null,
        minScore: null,
        recentBridgeCount: 0
    });
    assert.ok(res.expandedFloors.has(2), 'cutoff: null must default to Infinity (not 0) so Floor 2 is still eligible');
    const sl2 = res.shortlist.find(it => it.floor === 2);
    assert.ok(sl2, 'Floor 2 should be in shortlist');
    assert.ok(!sl2.entities.includes('沈星'), `unrevealed disguise 黑衣人 must NOT leak true name 沈星 into shortlist.entities: ${JSON.stringify(sl2.entities)}`);
    assert.ok(!sl2.entities.includes('玉麒麟印信'), `tracked fact held only by 沈星 must NOT leak entity 玉麒麟印信 to 林晚: ${JSON.stringify(sl2.entities)}`);
});

// ==================== P1-10 & P2-1: Unclosed <think>, inferenceTarget, Reranker Dedup & Prompt Registry ====================

test('P1-10 & P2-1: unclosed <think> ignored; inferenceTarget tagged private; reranker dedup respects activeSignal; chronicleRerank registered', async () => {
    // 1. Unclosed <think> containing <haro_chronicle> must be ignored
    const rawUnclosed = '<think>我先草拟一下\n<haro_chronicle>\noverview: 泄露的草稿\n---public---\n这只是未闭合的思考内容，不该被写入纪要。\n</haro_chronicle>';
    const parsed = parseChronicleOutput(rawUnclosed);
    assert.equal(parsed.chronicle, null, 'unclosed <think> must never produce a chronicle');

    // 2. inferenceTarget fact tagged as 私密/受控 in standalone chronicle prompt
    const built = buildStandaloneChronicleMessages({
        floor: 4,
        prose: '林晚注意到沈星衣角沾着灰尘。',
        facts: [{ id: 'f_inf', shortId: 'f9', content: '沈星可能去过地下密室。', inferenceTarget: true, isSecret: false }]
    });
    assert.match(built.prompt, /f9.*私密\/受控/, 'inferenceTarget fact must be tagged as 私密/受控');

    // 3. Concurrent reranker dedup: caller 1 aborting MUST NOT abort caller 2
    const cache = createDeduplicatedLruCache({ maxSize: 32, ttlMs: 60000 });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let resolveFetch;
    const shortlist = [
        { floor: 2, codeIndex: 'H0002', overview: '码头验货', text: '沈星在北港码头验货。', entities: ['沈星'] },
        { floor: 4, codeIndex: 'H0004', overview: '茶馆谈话', text: '林晚在茶馆喝茶。', entities: ['林晚'] }
    ];
    const sharedOpts = {
        chatId: 'dedup-chat',
        activeLabel: '沈星',
        queryText: '码头验货',
        shortlist,
        maxSelect: 2,
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.invalid/v1', model: 'm1' },
        cache,
        generateSummaryFn: () => new Promise(resolve => { resolveFetch = resolve; })
    };
    const p1 = rerankChronicleShortlistWithLlm({ ...sharedOpts, signal: ac1.signal });
    const p2 = rerankChronicleShortlistWithLlm({ ...sharedOpts, signal: ac2.signal });
    await new Promise(r => setImmediate(r));
    assert.equal(typeof resolveFetch, 'function', 'generateSummaryFn should be invoked once for deduplicated callers');
    ac1.abort();
    resolveFetch(JSON.stringify({ scores: [{ id: 'c0', score: 3 }, { id: 'c1', score: 0 }] }));

    await assert.rejects(() => p1, err => err?.name === 'AbortError');
    const r2 = await p2;
    assert.ok(r2 && r2.scoresByFloor instanceof Map, 'caller 2 must succeed even after caller 1 aborts');
    assert.equal(r2.scoresByFloor.get(2), 3);

    // 4. chronicleRerank registered in PROMPT_DEFINITIONS and preserved by normalizeCustomPrompts
    assert.ok(PROMPT_DEFINITIONS.some(d => d.key === 'chronicleRerank'), 'chronicleRerank must be registered in PROMPT_DEFINITIONS');
    const normalized = normalizeCustomPrompts({ chronicleRerank: 'CUSTOM RERANK RULES' });
    assert.equal(normalized.chronicleRerank, 'CUSTOM RERANK RULES');
});

// ==================== P1-11: TRANS-AM 2.2.1 Toolchain & Sync Button Guard ====================

test('P1-11: TRANS-AM 2.2.1 is supported by usesStratifiedGraph, idempotent under patchTransAmPreset, and hides dead syncTransam button', () => {
    assert.equal(usesStratifiedGraph('2.2.1'), true);
    assert.equal(usesStratifiedGraph('2.2.1.0'), true);

    const presetPath = new URL('../presets/TRANS-AM-v2.2.1-haro.json', import.meta.url);
    const preset = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
    const { report } = patchTransAmPreset(preset);
    assert.equal(report.applied.length, 0, `checked-in 2.2.1-haro preset must be idempotent, got applied: ${JSON.stringify(report.applied)}`);
    assert.ok(report.skipped.length >= 20, `expected all patches skipped on already-patched preset, got ${report.skipped.length}`);

    const scripts = preset.extensions?.tavern_helper?.scripts || [];
    for (const sc of scripts) {
        if (sc?.content) new vm.Script(sc.content, { filename: sc.name || 'ta-script.js' });
    }
    const taConsole = scripts.find(s => /console|控制台/i.test(String(s.name || s.id || '')));
    assert.ok(taConsole, 'console script should exist in 2.2.1-haro preset');
    assert.match(String(taConsole.content || ''), /typeof haro\?\.syncTransam === 'function'/,
        'console script must guard [data-ta-haro-sync] on syncTransam availability');
});

// ==================== P1-12 & P2-14: consistency_guard Quarantine, Cutoff, Colors & Dismiss Clear ====================

test('P1-12 & P2-14: consistency_guard respects isEdgeLeakQuarantined, blocks future grant fallback, distinguishes pink/orange from red, and clears dismissedKeys on all=true', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林晚');

    await g.ingestEvent({
        event: { id: 'ev_2', messageId: 2, location: '书房', participants: ['沈星'] },
        facts: [
            { id: 'f_sec_q', content: '沈星把玉玺藏在书房暗格里的青铜匣中。', entities: ['沈星', '玉玺', '青铜匣'], isSecret: true },
            { id: 'f_sec_fut', content: '沈星真实身份是北境密探代号孤雁。', entities: ['沈星', '北境密探', '孤雁'], isSecret: true }
        ],
        grants: [
            { npcId: '沈星', factId: 'f_sec_q', sourceType: 'ACTOR' },
            { npcId: '沈星', factId: 'f_sec_fut', sourceType: 'ACTOR' }
        ]
    });

    // Grant f_sec_q to 林晚 via HEARSAY from 沈星, then quarantine it via leakFlag (NOT fake edge.leakQuarantined)
    const secQId = [...g.facts.values()].find(f => f.content.includes('玉玺')).id;
    const secFutId = [...g.facts.values()].find(f => f.content.includes('孤雁')).id;
    g.grantKnowledge({ npcId: '沈星', factId: secQId, sourceType: 'ACTOR', learnedAtMsg: 2 });
    g.grantKnowledge({ npcId: '沈星', factId: secFutId, sourceType: 'ACTOR', learnedAtMsg: 2 });
    g.grantKnowledge({ npcId: '林晚', factId: secQId, sourceType: 'HEARSAY', sourceNpc: '沈星', learnedAtMsg: 2 });
    const qEdge = g.knowledgeEdges.get('林晚')?.get(secQId);
    assert.ok(qEdge, 'edge for f_sec_q should exist');
    qEdge.leakFlag = { status: 'quarantined', floor: 3 };

    // Grant f_sec_fut to 林晚 ONLY at future floor 8
    g.grantKnowledge({ npcId: '林晚', factId: secFutId, sourceType: 'HEARSAY', sourceNpc: '沈星', learnedAtMsg: 8 });

    // Check at floor 5: BOTH quarantined f_sec_q and future f_sec_fut MUST trigger secret_leak!
    const res = checkReplyConsistency(g, {
        activeNpc: '林晚',
        presentNpcs: ['林晚'],
        floor: 5,
        prose: '林晚冷笑：“我知道你把玉玺藏在书房暗格里的青铜匣中，而且你就是北境密探孤雁！”'
    });
    const leakIds = res.findings.filter(f => f.kind === 'secret_leak').map(f => f.id);
    assert.ok(leakIds.includes(`secret_leak:林晚:${secQId}`), `quarantined edge must be caught as secret_leak, got ${JSON.stringify(leakIds)}`);
    assert.ok(leakIds.includes(`secret_leak:林晚:${secFutId}`), `future grant at floor 8 must NOT mask secret_leak at floor 5, got ${JSON.stringify(leakIds)}`);

    // COLOR_BUCKETS: 粉红长发 vs 橙红长发 -> pink vs orange conflict (before fix both matched red!)
    g.updateNpcProfile('沈星', { appearance: '留着一头橙红色长发' }, { floor: 1 });
    const colorRes = checkReplyConsistency(g, {
        activeNpc: '沈星',
        presentNpcs: ['沈星'],
        floor: 4,
        prose: '沈星拂了拂肩头那缕粉红长发，慢慢走下台阶。'
    });
    assert.ok(colorRes.findings.some(f => f.kind === 'trait_conflict'), '粉红 vs 橙红 hair must classify into distinct pink/orange buckets rather than both red');

    // invalidateGuardRecords({ all: true }) clears dismissedKeys
    const guardState = { findingsByChat: new Map(), dismissedKeys: new Map(), armedRegenHint: null };
    storeGuardRecord(guardState, 'c1', { floor: 5, speakerId: '林晚', findings: res.findings });
    dismissGuardFinding(guardState, 'c1', { floor: 5 });
    assert.equal(collectPendingGuardCalibration(guardState, { chatId: 'c1', targetFloor: 6, rawChat: new Array(7).fill({ mes: 'x' }) }).lines.length, 0);
    invalidateGuardRecords(guardState, 'c1', { all: true });
    assert.equal(guardState.dismissedKeys.get('c1')?.size || 0, 0, 'invalidateGuardRecords({ all: true }) must clear dismissedKeys');
});

// ==================== P1-13 & P1-14: persisted_data_view Schema & Memory Tier Revert ====================

test('P1-13 & P1-14: persisted_data_view projects real tiers/beliefs/commitments/rumors/selfHeal; setFactMemoryTier reverts _tierSetCore; null floor does not dismiss #0', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林晚');

    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, location: '书房', participants: ['沈星'] },
        facts: [
            { id: 'f_core', content: '沈星发誓守护雾港灯塔。', entities: ['沈星', '雾港灯塔'], isCore: true, importance: 9 },
            { id: 'f_rum', content: '传闻码头已封港。', entities: ['码头'], importance: 5 }
        ]
    });
    const fRumId = [...g.facts.values()].find(f => f.content.includes('传闻码头已封港')).id;
    g.grantKnowledge({ npcId: '林晚', factId: fRumId, sourceType: 'RUMOR_FALSE', sourceNpc: '沈星', learnedAtMsg: 1 });

    // Real runtime schema for beliefObservations, commitments, autoLeakCorrections
    g.beliefObservations = [{
        id: 'b1',
        npcId: '林晚',
        targetNpcId: '沈星',
        stance: 'suspects',
        observedAtMsg: 2,
        evidence: '看见沈星深夜离港'
    }];
    g.commitments.set('cmt_1', {
        id: 'cmt_1',
        actorId: '沈星',
        content: '周五带账本回码头核对',
        status: 'open',
        createdAtMsg: 1,
        prerequisites: ['拿到钥匙']
    });
    g.autoLeakCorrections.set('["林晚","f_rum"]', {
        npcId: '林晚',
        factId: 'f_rum',
        factFloor: 1,
        kind: 'auto_revoked',
        reviewReason: '原文无依据',
        ts: 1730000000000
    });

    const snap = buildPersistedDataSnapshot({ graph: g, settings: {}, chatId: 'c1', chat: [{}, {}] });
    assert.equal(snap.factsAndEvents.tierCounts.core, 1, 'core fact must be counted via classifyMemoryTier');
    assert.equal(snap.epistemic.distortedEdgeCount, 1, 'RUMOR_FALSE without distortedContent must be counted in distortedEdgeCount');
    assert.ok(snap.epistemic.sourceCounts.some(s => s.code === 'RUMOR_FALSE' && s.label === '传闻谣言'), 'RUMOR_FALSE must map to Chinese label 传闻谣言');

    assert.equal(snap.epistemic.beliefCount, 1);
    assert.equal(snap.epistemic.beliefs[0].owner, '林晚');
    assert.equal(snap.epistemic.beliefs[0].target, '沈星');
    assert.equal(snap.epistemic.beliefs[0].floor, 2);
    assert.equal(snap.epistemic.beliefs[0].basis, '看见沈星深夜离港');

    assert.equal(snap.commitments.activeCount, 1, 'status=open must count as active commitment');
    assert.deepEqual(snap.commitments.items[0].prerequisiteFacts, ['拿到钥匙']);

    assert.equal(snap.epistemic.leakCorrectionCount, 1);
    assert.equal(snap.epistemic.leakCorrections[0].floor, 1);
    assert.equal(snap.epistemic.leakCorrections[0].reason, '原文无依据');
    assert.equal(snap.epistemic.leakCorrections[0].at, 1730000000000);

    // P1-14: setFactMemoryTier reverts _tierSetCore when reset to 'auto'
    const fRum = g.facts.get('f_rum');
    assert.equal(Boolean(fRum.isCore), false);
    setFactMemoryTier(g, 'f_rum', 'core');
    assert.equal(fRum.isCore, true);
    assert.equal(fRum._tierSetCore, true);
    setFactMemoryTier(g, 'f_rum', 'auto');
    assert.equal(fRum.isCore, false, 'reverting manual core override to auto must clear isCore');
    assert.equal(fRum.memoryTier, undefined);

    // P1-14: panel_actions dismissGuardFinding({ floor: null }) must NOT target Floor 0
    const h = await bootHarness({
        chatId: 'audit-p1-14',
        chat: [{ is_user: false, name: '沈星', mes: '第0楼。', swipe_id: 0 }]
    });
    const guardState = vm.runInNewContext('guardState', h.idxSandbox);
    storeGuardRecord(guardState, 'audit-p1-14', {
        floor: 0,
        speakerId: '沈星',
        findings: [{ id: 'f_zero', type: 'secret_leak', summary: '测试0楼守卫' }]
    });
    vm.runInNewContext(`wandActions.dismissGuardFinding({ floor: null })`, h.idxSandbox);
    const floor0Rec = guardState.findingsByChat.get('audit-p1-14')?.find(r => r.floor === 0);
    assert.equal(floor0Rec?.dismissed, false, 'null floor must not coerce to 0 and dismiss Floor 0');
});

// ==================== P2-6, P2-7, P2-15: Merge Chronicles, 8-Count Backup, Staged Lore & Self-Heal ====================

test('P2-6, P2-7 & P2-15: mergeNpcs remaps floorSummaries; backend_sync handles 8-count & legacy 7-count; staged lore writes at writeFloor & retracts; self-heal targetFloor unwinds', async () => {
    // 1. P2-6: mergeNpcs remaps floorSummaries & swipeBranches[*].floorSummary participants
    const gMerge = new LongTermEpistemicGraph();
    gMerge.registerNpc('沈星');
    gMerge.registerNpc('神秘客');
    gMerge.setFloorSummary(1, {
        overview: '现身',
        segments: [{ visibility: 'private', participants: ['神秘客'], factIds: [], text: '神秘客暗中留下记号。' }]
    });
    gMerge.swipeBranches.set(1, new Map([['1', {
        floorSummary: {
            floor: 1,
            overview: '旧分支',
            segments: [{ visibility: 'private', participants: ['神秘客'], factIds: [], text: '旧分支记号。' }]
        }
    }]]));

    mergeNpcs(gMerge, '神秘客', '沈星', { keepSourceAsAlias: false });
    assert.deepEqual(gMerge.getFloorSummary(1).segments[0].participants, ['沈星']);
    assert.deepEqual(gMerge.swipeBranches.get(1).get('1').floorSummary.segments[0].participants, ['沈星']);

    // 2. P2-7: backend_sync 8-count envelope + legacy 7-count compatibility
    resetOversizedBackupCache();
    const gSync = new LongTermEpistemicGraph();
    gSync.registerNpc('沈星');
    gSync.setFloorSummary(0, {
        overview: '序章',
        segments: [{ visibility: 'public', participants: ['沈星'], factIds: [], text: '序章内容。' }]
    });
    const serialized = gSync.serialize({ includeEmbeddings: false });
    const built8 = buildBackendBackupEnvelope(serialized, { ownerChatId: 'sync-1', uid: 'u1', revision: 2 });
    assert.equal(built8.ok, true);
    assert.equal(built8.envelope.counts.length, 8, 'new envelope counts should include floorSummaries as 8th element');
    assert.equal(built8.envelope.counts[7], 1);

    const legacyEnv7 = {
        ...built8.envelope,
        counts: built8.envelope.counts.slice(0, 7)
    };
    const resolved7 = resolveBestGraphSnapshot(null, legacyEnv7, { chatId: 'sync-1', uid: 'u1' });
    assert.equal(resolved7.source, 'backend', 'legacy 7-element counts must remain valid for backward compatibility');

    // 3. P2-15: staged lore relations write at unlock floor with stageId/stageOrder & retract cleanly
    const gLore = new LongTermEpistemicGraph();
    gLore.registerNpc('沈星');
    gLore.registerNpc('林晚');

    // parseLoreStageExtractResponse preserves stage-gated relations
    const parsedStage = parseLoreStageExtractResponse(JSON.stringify({
        relations: [{ target: '林晚', kind: '秘密盟友（二阶段解锁后）', polarity: 'positive', stance: '信任' }]
    }), '沈星');
    assert.equal(parsedStage.relations.length, 1, 'stage extraction must NOT filter out relations containing 解锁后');

    const applied = applyLoreRelationsToNpc(gLore, '沈星', [
        { target: '林晚', kind: '秘密盟友', polarity: 'positive', stance: '高度信任' }
    ], { floor: 50, writeFloor: 50, stageId: 'stage_2', stageOrder: 2 });
    assert.equal(applied, 1);
    const relHist = gLore.npcs.get('沈星').relations?.['林晚']?.revisions || [];
    assert.ok(relHist.some(r => r.floor === 50 && r.stageId === 'stage_2' && r.stageOrder === 2),
        'staged lore relation must record writeFloor=50, stageId, and stageOrder');

    // Polarity-only patch is applied (not skipped!)
    const polApplied = applyLoreRelationsToNpc(gLore, '沈星', [
        { target: '林晚', polarity: 'hostile' }
    ], { floor: 55, writeFloor: 55, stageId: 'stage_3', stageOrder: 3 });
    assert.equal(polApplied, 1, 'polarity-only lore relation update must not be skipped');

    // Retracting stages above order 1 rolls back stage_2 (order 2) and stage_3 (order 3) relations!
    const retracted = retractLoreStagesAbove(gLore, '沈星', 1);
    assert.equal(retracted.changed, true, 'retractLoreStagesAbove must roll back stage-tagged lore relations unlocked above order 1');
    assert.equal(gLore.npcs.get('沈星').relations?.['林晚'], undefined);

    // 4. P2-15: collectOpenEpistemicQuestions works with default maxFloor = Infinity
    await gLore.ingestEvent({
        event: { id: 'ev_10', messageId: 10, location: '港口', participants: ['林晚'] },
        facts: [{ id: 'f_clue', content: '港口仓库地下藏有密道入口。', entities: ['港口仓库', '密道'] }]
    });
    const fClueId = [...gLore.facts.values()].find(f => f.content.includes('密道入口')).id;
    gLore.grantKnowledge({ npcId: '林晚', factId: fClueId, sourceType: 'ACTOR', learnedAtMsg: 10 });
    gLore.grantKnowledge({ npcId: '沈星', factId: fClueId, sourceType: 'HEARSAY', sourceNpc: '林晚', learnedAtMsg: 10, confidence: 0.5 });
    const questions = collectOpenEpistemicQuestions(gLore, '沈星', [{ factId: fClueId }]);
    assert.ok(Array.isArray(questions) && questions.length >= 1, 'collectOpenEpistemicQuestions must work with default maxFloor=Infinity');

    // 5. P2-15: self-heal stale_link records targetFloor and unwinds supersededBy on targetFloor rollback; diagnoseMissedRecall reads diagnosis/suggestion
    await gLore.ingestEvent({
        event: { id: 'ev_11', messageId: 11, location: '书房', participants: ['沈星'] },
        facts: [{ id: 'f_old', content: '沈星把青铜密钥放在书房书桌抽屉里。', entities: ['沈星', '青铜密钥', '书房'] }]
    });
    await gLore.ingestEvent({
        event: { id: 'ev_15', messageId: 15, location: '书房', participants: ['沈星'] },
        facts: [{ id: 'f_new', content: '沈星把青铜密钥从书房书桌抽屉里取走藏入暗格。', entities: ['沈星', '青铜密钥', '书房'] }]
    });
    gLore.grantKnowledge({ npcId: '沈星', factId: 'f_old', sourceType: 'ACTOR', learnedAtMsg: 11 });
    gLore.grantKnowledge({ npcId: '沈星', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 15 });
    const healRes = autoHealStaleMemories(gLore, [{ npcId: '沈星', factId: 'f_old', reason: '已被新位置取代' }], { flagFloor: 16 });
    assert.equal(healRes.linked, 1);
    assert.equal(gLore.facts.get('f_old').supersededBy, 'f_new');

    // Rolling back Floor 15 (the targetFact's floor!) MUST unwind supersededBy on f_old!
    rollbackAutoLeakCorrectionsAtFloor(gLore, 15);
    assert.equal(gLore.facts.get('f_old').supersededBy, null, 'rolling back targetFloor must unwind supersededBy');

    const missed = diagnoseMissedRecall(gLore, {
        speaker: '沈星',
        floor: 16,
        aiEval: { diagnosis: '关键剧情未录入图谱', suggestion: '建议补建楼层' }
    }, '');
    assert.ok(missed.extractionMisses.length >= 1, 'diagnoseMissedRecall must inspect aiEval.diagnosis/suggestion');
});
