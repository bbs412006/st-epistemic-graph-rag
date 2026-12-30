import test from 'node:test';
import assert from 'node:assert/strict';

import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { diagnoseFactRecall } from '../recall_explain.js';
import { computeReunionAnchor } from '../reunion_anchor.js';
import {
    cleanAddressForm,
    extractVerifiedAddressForms,
    applyVerifiedAddressForms
} from '../relation_evidence.js';
import { extractHeuristicRelationsFromLore, applyLoreRelationsToNpc } from '../lore_profile_sync.js';
import { inspectRelationPair } from '../persona_link.js';
import {
    checkReplyConsistency,
    buildGuardCalibrationLines,
    storeGuardRecord,
    invalidateGuardRecords,
    collectPendingGuardCalibration,
    dismissGuardFinding,
    armGuardRegeneration
} from '../consistency_guard.js';

function createEmptyGuardState() {
    return {
        findingsByChat: new Map(),
        dismissedKeys: new Map(),
        armedRegenHint: null
    };
}

// =========================================================================
// 1. Reverse Recall Explainer: all 11 diagnostic codes
// =========================================================================
test('Phase 1 · recall_explain.js covers all 11 diagnostic reason codes accurately', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');

    // (a) Deleted source fact
    await g.ingestEvent({
        event: { id: 'ev_del', messageId: 1, participants: ['沈星'], backfill: { book: 'b', stamp: 's', sourceDeleted: true } },
        facts: [{ id: 'f_del', shortId: 'f1', content: '沈星销毁旧账本', entities: ['旧账本'], keywords: ['旧账本'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_del', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    // (b) Secret known only by 陆离 (not known by 沈星)
    await g.ingestEvent({
        event: { id: 'ev_unk', messageId: 2, participants: ['陆离'] },
        facts: [{ id: 'f_unk', shortId: 'f2', content: '陆离深夜潜入档案室偷看卷宗', entities: ['档案室', '卷宗'], keywords: ['档案室', '卷宗'], isSecret: true }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_unk', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    }, { skipEmbedding: true });

    // (c) Leak-quarantined fact
    await g.ingestEvent({
        event: { id: 'ev_leak', messageId: 3, participants: ['沈星'] },
        facts: [{ id: 'f_leak', shortId: 'f3', content: '沈星听到密道机关密码', entities: ['密道', '密码'], keywords: ['密道', '密码'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_leak', sourceType: 'HEARSAY', learnedAtMsg: 3 }]
    }, { skipEmbedding: true });
    const leakEdge = g.knowledgeEdges.get('沈星').get('f_leak');
    leakEdge.leakFlag = { floor: 3, status: 'quarantined', reason: '疑似越界传闻待核查' };

    // (d) Compacted transient fact
    await g.ingestEvent({
        event: { id: 'ev_comp', messageId: 4, participants: ['沈星'] },
        facts: [{ id: 'f_comp', shortId: 'f4', content: '沈星路过码头买了杯热豆浆', entities: ['热豆浆'], keywords: ['热豆浆'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_comp', sourceType: 'ACTOR', learnedAtMsg: 4 }]
    }, { skipEmbedding: true });
    const fComp = g.facts.get('f_comp');
    fComp.memoryTier = 'transient';
    fComp.compacted = true;
    fComp.compactedAt = 40;

    // (e) Merged noise fact
    await g.ingestEvent({
        event: { id: 'ev_noise', messageId: 5, participants: ['沈星'] },
        facts: [
            { id: 'f_master', shortId: 'f5', content: '沈星在北闸捡到铜钥匙并藏进衣袋', entities: ['北闸', '铜钥匙'], keywords: ['北闸', '铜钥匙'] },
            { id: 'f_noise', shortId: 'f6', content: '沈星碰到了铜钥匙', entities: ['铜钥匙'], keywords: ['铜钥匙'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_master', sourceType: 'ACTOR', learnedAtMsg: 5 },
            { npcId: '沈星', factId: 'f_noise', sourceType: 'ACTOR', learnedAtMsg: 5 }
        ]
    }, { skipEmbedding: true });
    g.knowledgeEdges.get('沈星').get('f_noise').mergedInto = 'f_master';

    // (f) Superseded fact
    await g.ingestEvent({
        event: { id: 'ev_sup1', messageId: 6, participants: ['沈星'] },
        facts: [{ id: 'f_old_loc', shortId: 'f7', content: '沈星把怀表放在书桌抽屉里', entities: ['怀表', '抽屉'], keywords: ['怀表', '抽屉'], state: { entity: '怀表', field: '位置', value: '书桌抽屉' } }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_old_loc', sourceType: 'ACTOR', learnedAtMsg: 6 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_sup2', messageId: 8, participants: ['沈星'] },
        facts: [{ id: 'f_new_loc', shortId: 'f8', content: '沈星将怀表移到保险箱', entities: ['怀表', '保险箱'], keywords: ['怀表', '保险箱'], supersedesFactId: 'f_old_loc', state: { entity: '怀表', field: '位置', value: '保险箱' } }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_new_loc', sourceType: 'ACTOR', learnedAtMsg: 8 }]
    }, { skipEmbedding: true });

    // (g) Recent window fact
    await g.ingestEvent({
        event: { id: 'ev_rec', messageId: 49, participants: ['沈星'] },
        facts: [{ id: 'f_recent', shortId: 'f9', content: '沈星刚递来一封加急火漆信', entities: ['火漆信'], keywords: ['火漆信'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_recent', sourceType: 'ACTOR', learnedAtMsg: 49 }]
    }, { skipEmbedding: true });

    // (h) Facts for selected / below_topk_or_gate / budget_trimmed
    await g.ingestEvent({
        event: { id: 'ev_sel', messageId: 10, participants: ['沈星'] },
        facts: [
            { id: 'f_hit', shortId: 'f10', content: '沈星和主角约定午夜在灯塔塔顶核对灯塔密电码本', entities: ['灯塔', '密电码本'], keywords: ['灯塔', '密电码本'] },
            { id: 'f_low', shortId: 'f11', content: '沈星顺手修好了码头旁的一盏路灯', entities: ['路灯'], keywords: ['路灯'] },
            { id: 'f_trim', shortId: 'f12', content: '沈星在灯塔地下室发现了一叠长达数十页的旧港务灯塔电报抄本与密码对照表记录', entities: ['灯塔', '电报抄本'], keywords: ['灯塔', '电报抄本'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_hit', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '沈星', factId: 'f_low', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '沈星', factId: 'f_trim', sourceType: 'ACTOR', learnedAtMsg: 10 }
        ]
    }, { skipEmbedding: true });

    const run = (target, extra = {}) => diagnoseFactRecall(g, {
        npcId: '沈星',
        target,
        turnQuery: '灯塔密电码本在哪里？',
        currentMsgId: 50,
        topK: 4,
        maxPromptChars: 3200,
        visibleFullFloors: new Set([49]),
        ...extra
    });

    assert.equal(run('绝不存在的龙珠').results[0].code, 'not_in_graph');
    assert.equal(run('f1').results[0].code, 'source_deleted');
    const unk = run('f2').results[0];
    assert.equal(unk.code, 'not_known_by_npc');
    assert.match(`${unk.detail} ${unk.hint}`, /知情隔离/);
    assert.equal(run('f3').results[0].code, 'leak_quarantined');
    const comp = run('f4').results[0];
    assert.equal(comp.code, 'compacted_transient');
    assert.equal(comp.canRestore, true);
    assert.equal(run('f6').results[0].code, 'merged_noise');
    assert.equal(run('f7').results[0].code, 'superseded');
    assert.equal(run('f9').results[0].code, 'in_recent_window');
    assert.equal(run('f10').results[0].code, 'selected');
    assert.equal(run('f11', { topK: 1 }).results[0].code, 'below_topk_or_gate');
    assert.equal(run('f12', { topK: 6, maxPromptChars: 240 }).results[0].code, 'budget_trimmed');
});

// =========================================================================
// 2. Reunion Absence Anchor: deterministic, idempotent, zero secret leaks
// =========================================================================
test('Phase 2 · reunion_anchor.js triggers cleanly on floor/day gaps without leaking secrets', async () => {
    const g = new LongTermEpistemicGraph();
    g.bindPersona({ name1: '林舟', user_avatar: 'lz.png' });
    const protagId = g.activePersonaId;
    g.registerNpc('沈星');
    g.registerNpc('陆离');

    // First appearance never triggers reunion anchor
    assert.equal(computeReunionAnchor(g, '沈星', 20), null);
    // Protagonist never triggers reunion anchor
    assert.equal(computeReunionAnchor(g, protagId, 40), null);

    // Floor 10: 沈星 appears at 北港码头 on 第1天·夜
    await g.ingestEvent({
        event: { id: 'ev10', messageId: 10, timestamp: '第1天·夜', location: '北港码头', participants: ['沈星', protagId] },
        facts: [{ id: 'f10', content: '沈星与林舟在北港码头道别。' }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f10', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: protagId, factId: 'f10', sourceType: 'ACTOR', learnedAtMsg: 10 }
        ]
    }, { skipEmbedding: true });

    // Floor 15 (gap = 5 < 12, same day): should NOT trigger
    await g.ingestEvent({
        event: { id: 'ev15', messageId: 15, timestamp: '第1天·深夜', location: '旅店', participants: [protagId] },
        facts: [{ id: 'f15', content: '林舟回到旅店。' }],
        epistemicGrants: [{ npcId: protagId, factId: 'f15', sourceType: 'ACTOR', learnedAtMsg: 15 }]
    }, { skipEmbedding: true });
    assert.equal(computeReunionAnchor(g, '沈星', 16), null);

    // Floor 18 (gap = 8 < 12, BUT day 5 - day 1 = 4 >= 3 days): MUST trigger via story-day gap!
    await g.ingestEvent({
        event: { id: 'ev17', messageId: 17, timestamp: '第5天·清晨', location: '老茶馆', participants: [protagId] },
        facts: [{ id: 'f17', content: '林舟在老茶馆等候。' }],
        epistemicGrants: [{ npcId: protagId, factId: 'f17', sourceType: 'ACTOR', learnedAtMsg: 17 }]
    }, { skipEmbedding: true });
    const dayAnchor = computeReunionAnchor(g, '沈星', 18, { presentNpcs: [protagId] });
    assert.ok(dayAnchor, 'story day gap >= 3 should trigger reunion anchor');
    assert.equal(dayAnchor.lastPresentFloor, 10);
    assert.equal(dayAnchor.gapDays, 4);
    assert.match(dayAnchor.line, /#10/);
    assert.match(dayAnchor.line, /北港码头/);
    assert.match(dayAnchor.line, /间隔 4 天/);

    // During absence, protagonist gets a PUBLIC visible injury + a PRIVATE secret
    g.updateNpcProfile(protagId, {
        health: '左臂缠着渗血绷带',
        privateTraits: '暗藏皇室密诏印章'
    }, { floor: 22, source: 'story', recordRevision: true });
    await g.ingestEvent({
        event: { id: 'ev23', messageId: 23, timestamp: '第6天·夜', location: '地牢', participants: [protagId, '陆离'] },
        facts: [{ id: 'f23_sec', content: '林舟在地牢里拿走了黑铁密令。', isSecret: true }],
        epistemicGrants: [
            { npcId: protagId, factId: 'f23_sec', sourceType: 'ACTOR', learnedAtMsg: 23 },
            { npcId: '陆离', factId: 'f23_sec', sourceType: 'WITNESS', learnedAtMsg: 23 }
        ]
    }, { skipEmbedding: true });

    // Floor 30: gap = 20 >= 12 -> triggers with public injury cue, ZERO secrets/privateTraits!
    const reunion30 = computeReunionAnchor(g, '沈星', 30, { presentNpcs: ['沈星', protagId] });
    assert.ok(reunion30);
    assert.equal(reunion30.gapFloors, 20);
    assert.match(reunion30.line, /左臂缠着渗血绷带/);
    assert.ok(!reunion30.line.includes('黑铁密令'), 'must NEVER leak absent secret');
    assert.ok(!reunion30.line.includes('皇室密诏'), 'must NEVER leak privateTraits');

    // Swipe idempotency at floor 30 (returns identical anchor)
    const reunion30Swipe = computeReunionAnchor(g, '沈星', 30, { presentNpcs: ['沈星', protagId] });
    assert.equal(reunion30Swipe.line, reunion30.line);

    // Prompt injection & tightBudget / toggle-off checks
    const emittedAnchors = [];
    const promptNormal = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        maxPromptChars: 3200,
        recallOptions: { reunionAnchor: true },
        outReunionAnchors: emittedAnchors,
        queryContext: { presentNpcs: ['沈星', protagId], currentMsgId: 30 }
    });
    assert.match(promptNormal, /久别重逢锚定/);
    assert.equal(emittedAnchors.length, 1);

    const promptDisabled = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        maxPromptChars: 3200,
        recallOptions: { reunionAnchor: false },
        queryContext: { presentNpcs: ['沈星', protagId], currentMsgId: 30 }
    });
    assert.ok(!promptDisabled.includes('久别重逢锚定'));

    const promptTight = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        maxPromptChars: 420,
        recallOptions: { reunionAnchor: true },
        queryContext: { presentNpcs: ['沈星', protagId], currentMsgId: 30 }
    });
    assert.ok(!promptTight.includes('久别重逢锚定'));

    // Scene mode also emits private reunion anchor for 沈星 without leaking to 陆离
    const sceneAnchors = [];
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陆离'], 30, '重逢', {
        maxPromptChars: 3200,
        presentNpcs: ['沈星', '陆离', protagId],
        outReunionAnchors: sceneAnchors
    });
    assert.match(scenePrompt, /久别重逢锚定/);
    assert.equal(sceneAnchors.some(a => a.npcId === '沈星'), true);
    assert.equal(sceneAnchors.some(a => a.npcId === '陆离'), false, '陆离 appeared at floor 23 (gap=7) so no reunion anchor');

    // Once 沈星 appears at floor 30, next turn (floor 31) automatically clears!
    await g.ingestEvent({
        event: { id: 'ev30', messageId: 30, timestamp: '第6天·夜', location: '北港码头', participants: ['沈星', protagId] },
        facts: [{ id: 'f30', content: '沈星与林舟重逢。' }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f30', sourceType: 'ACTOR', learnedAtMsg: 30 }]
    }, { skipEmbedding: true });
    assert.equal(computeReunionAnchor(g, '沈星', 31, { presentNpcs: ['沈星', protagId] }), null);
});

// =========================================================================
// 3. Relation addressAs: extraction, anti-noise, manual lock, rollback, merge
// =========================================================================
test('Phase 3 · relation addressAs extraction, stabilization, manual lock, prompt, rollback and merge', async () => {
    assert.equal(cleanAddressForm('“阿昭”'), '阿昭');
    assert.equal(cleanAddressForm('你'), '');
    assert.equal(cleanAddressForm('对方'), '');
    assert.equal(cleanAddressForm('喂'), '');
    assert.equal(cleanAddressForm('沈公子！'), '');
    assert.equal(cleanAddressForm('<b>bad</b>'), '');

    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');

    // Lorebook seeding works as baseline
    const loreRels = extractHeuristicRelationsFromLore('沈星', '性格冷静。对陆离称呼：陆先生。', ['沈星', '陆离']);
    assert.equal(loreRels.some(r => r.target === '陆离' && r.addressAs === '陆先生'), true);
    applyLoreRelationsToNpc(g, '沈星', loreRels, { floor: 0 });
    assert.equal(g.getNpcRelationsAtFloor('沈星', 0)['陆离']?.addressAs, '陆先生');

    // Dialogue filler blacklist rejected
    const badForms = extractVerifiedAddressForms('沈星看着陆离：“喂，算了，其实我没事。”', g, 5, ['沈星', '陆离']);
    assert.equal(badForms.length, 0);

    // Irony / joking explicit rename rejected
    const ironyForms = extractVerifiedAddressForms('沈星开玩笑地喊陆离为“大笨蛋”。', g, 6, ['沈星', '陆离']);
    assert.equal(ironyForms.length, 0);

    // Overwriting existing addressAs ('陆先生') via dialogue vocative requires >= 2 distinct floors
    const applied1 = applyVerifiedAddressForms(g, '沈星看着陆离：“陆公子，请留步。”', 10, ['沈星', '陆离']);
    assert.equal(applied1, 0, 'first vocative occurrence must stay pending candidate, not overwrite immediately');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 10)['陆离']?.addressAs, '陆先生');

    const applied2 = applyVerifiedAddressForms(g, '沈星看着陆离：“陆公子，小心台阶。”', 12, ['沈星', '陆离']);
    assert.equal(applied2, 1, 'second distinct floor vocative promotes addressAs');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 12)['陆离']?.addressAs, '陆公子');

    // Explicit rename succeeds on 1 hit
    const appliedExplicit = applyVerifiedAddressForms(g, '从那天起，沈星改口称陆离为“阿离”。', 20, ['沈星', '陆离']);
    assert.equal(appliedExplicit, 1);
    assert.equal(g.getNpcRelationsAtFloor('沈星', 20)['陆离']?.addressAs, '阿离');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 12)['陆离']?.addressAs, '陆公子', 'historical floor lookup preserves prior addressAs');

    // Pair inspection exposes addressHistory evolution trail
    const pairInfo = inspectRelationPair(g, '沈星', '陆离');
    assert.ok(pairInfo.addressHistory.length >= 1);
    const steps = pairInfo.addressHistory.find(r => r.from === '沈星' && r.to === '陆离')?.steps || [];
    assert.deepEqual(steps.map(s => s.addressAs), ['陆先生', '陆公子', '阿离']);

    // Prompt injection includes ·称呼「阿离」
    const prompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        coreFacts: [],
        historicalFacts: [],
        maxPromptChars: 3200,
        queryContext: { presentNpcs: ['沈星', '陆离'], currentMsgId: 20 }
    });
    assert.match(prompt, /称呼「阿离」/);

    // Rollback floor 20 reverts addressAs back to 陆公子
    g.rollbackFloor(20);
    assert.equal(g.getNpcRelationsAtFloor('沈星', 20)['陆离']?.addressAs, '陆公子');

    // Manual edit acts as high-weight baseline: single casual vocative stays variant, while explicit rename evolves naturally
    g.updateNpcRelation('沈星', '陆离', { addressAs: '小陆' }, { floor: 25, source: 'manual', recordRevision: true });
    assert.equal(g.getNpcRelationsAtFloor('沈星', 25)['陆离']?.addressAs, '小陆');
    const casualOverwritten = applyVerifiedAddressForms(g, '沈星看着陆离：“陆公子，走吧。”', 26, ['沈星', '陆离']);
    assert.equal(casualOverwritten, 0, 'single casual vocative must not overwrite manual addressAs');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 26)['陆离']?.addressAs, '小陆');
    assert.ok(g.getNpcRelationsAtFloor('沈星', 26)['陆离']?.addressVariants?.includes('陆公子'), 'casual vocative recorded as occasional variant');
    const explicitEvolved = applyVerifiedAddressForms(g, '沈星改口称陆离为“离哥”。', 28, ['沈星', '陆离']);
    assert.equal(explicitEvolved, 1, 'explicit rename on a later floor naturally evolves past manual baseline');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 28)['陆离']?.addressAs, '离哥');

    // Serialization round-trip preserves addressAs and addressLog
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(g.serialize());
    assert.equal(restored.getNpcRelationsAtFloor('沈星', 28)['陆离']?.addressAs, '离哥');
    assert.equal(restored.getNpcRelationsAtFloor('沈星', 26)['陆离']?.addressAs, '小陆');
    assert.ok(restored.getNpcRelationsAtFloor('沈星', 26)['陆离']?.addressVariants?.includes('陆公子'));

    // NPC merge migrates addressAs cleanly
    restored.registerNpc('阿离旧名');
    restored.updateNpcRelation('阿离旧名', '沈星', { addressAs: '星姐', stance: '信任' }, { floor: 15, source: 'story', evidence: '原句' });
    restored.mergeNpcs('阿离旧名', '陆离');
    assert.equal(restored.getNpcRelationsAtFloor('陆离', 28)['沈星']?.addressAs, '星姐');
});

// =========================================================================
// 4. Local Zero-Cost Consistency Guard & Anti-Leak Calibration Iron Rule
// =========================================================================
test('Phase 4 · consistency_guard.js detects 4 conflict types, honors exemptions, and NEVER leaks secrets', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');
    g.registerNpc('顾老');

    // Baseline floor 1-5: stable appearance, item transfer, deceased NPC, and secret fact
    g.updateNpcProfile('沈星', {
        appearance: '天生银发、灰瞳',
        items: '北闸铜钥匙、旧怀表'
    }, { floor: 1, source: 'story', recordRevision: true });
    g.updateNpcProfile('沈星', {
        items: '旧怀表'
    }, { floor: 4, source: 'story', recordRevision: true });
    g.updateNpcProfile('顾老', {
        health: '在北港大火中已身亡'
    }, { floor: 5, source: 'story', recordRevision: true });

    await g.ingestEvent({
        event: { id: 'ev_sec', messageId: 6, participants: ['陆离'] },
        facts: [{
            id: 'f_secret_code',
            shortId: 'f99',
            content: '陆离把皇室血玉令牌藏在钟楼暗格的青铜匣内',
            entities: ['血玉令牌', '钟楼暗格', '青铜匣'],
            keywords: ['血玉令牌', '钟楼暗格', '青铜匣'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_secret_code', sourceType: 'ACTOR', learnedAtMsg: 6 }]
    }, { skipEmbedding: true });

    // (1) Trait conflict: 银发/灰瞳 vs 黑发/褐瞳
    const traitHit = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星拨开垂落的乌黑长发，用一双褐瞳冷冷地看着门口。',
        activeNpc: '沈星'
    });
    assert.equal(traitHit.findings.filter(f => f.kind === 'trait_conflict').length, 2);
    assert.ok(traitHit.elapsedMs < 50, 'guard scan should be ultra-fast');

    // Trait exemptions: dye / wig / lighting / compatible shade (白发 vs 银发)
    const traitExempt = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星戴着黑色假发，在昏暗灯光下眼眸映成深褐色，仿佛染成墨色。她的白发微扬。',
        activeNpc: '沈星'
    });
    assert.equal(traitExempt.findings.filter(f => f.kind === 'trait_conflict').length, 0);

    // (2) Lost item used out of thin air
    const itemHit = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星从口袋掏出北闸铜钥匙，顺手插进锁孔。',
        activeNpc: '沈星'
    });
    assert.equal(itemHit.findings.some(f => f.kind === 'item_conflict' && f.detail.item === '北闸铜钥匙'), true);

    // Item exemption: retrieving or noting it's missing
    const itemExempt = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星找回了北闸铜钥匙后，从怀里掏出北闸铜钥匙打开铁门。',
        activeNpc: '沈星'
    });
    assert.equal(itemExempt.findings.filter(f => f.kind === 'item_conflict').length, 0);
    const itemMissingNote = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星下意识伸手摸向口袋，却想起北闸铜钥匙早就不见了。',
        activeNpc: '沈星'
    });
    assert.equal(itemMissingNote.findings.filter(f => f.kind === 'item_conflict').length, 0);

    // (3) Deceased character appearing in present tense
    const deadHit = checkReplyConsistency(g, {
        floor: 10,
        prose: '顾老推门走进茶馆，笑着说道：“你们来得正好。”',
        activeNpc: '沈星'
    });
    assert.equal(deadHit.findings.some(f => f.kind === 'presence_conflict' && f.npcId === '顾老'), true);

    // Deceased exemption: memory / dream / photo
    const deadExempt = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星在回忆中仿佛看见顾老推门走进茶馆，那是生前最后一次见面。',
        activeNpc: '沈星'
    });
    assert.equal(deadExempt.findings.filter(f => f.kind === 'presence_conflict').length, 0);

    // (4) Secret leak in unauthorized direct speech + ZERO SECRET LEAKAGE IRON RULE
    const secretHit = checkReplyConsistency(g, {
        floor: 10,
        prose: '沈星压低声音道：“我知道你把血玉令牌藏在钟楼暗格里的青铜匣内了！”',
        activeNpc: '沈星'
    });
    const leakFinding = secretHit.findings.find(f => f.kind === 'secret_leak');
    assert.ok(leakFinding, 'unauthorized secret direct speech must be flagged');
    for (const forbidden of ['血玉令牌', '钟楼暗格', '青铜匣', '皇室', 'f99']) {
        assert.ok(!leakFinding.calibrationHint.includes(forbidden), `calibrationHint MUST NOT leak secret token "${forbidden}"`);
    }

    // Authorized speaker (陆离) speaking the secret is NOT a leak
    const authOk = checkReplyConsistency(g, {
        floor: 10,
        prose: '陆离说道：“血玉令牌还在钟楼暗格的青铜匣里。”',
        activeNpc: '陆离',
        isSceneMode: true,
        sceneNpcs: ['陆离', '沈星']
    });
    assert.equal(authOk.findings.filter(f => f.kind === 'secret_leak').length, 0);

    // Perspective isolation & one-shot consumption & edit/swipe invalidation
    const gs = createEmptyGuardState();
    const rawChat = Array.from({ length: 12 }, (_, i) => ({ is_user: i % 2 === 1, mes: `第${i}楼`, swipe_id: 0 }));
    const stampFn = row => `st:${row.mes}`;
    const stored = storeGuardRecord(gs, 'chat1', {
        floor: 10,
        stamp: stampFn(rawChat[10]),
        swipe: 0,
        findings: [leakFinding]
    });
    assert.ok(stored);

    // Wrong NPC perspective must NOT receive 沈星's secret_leak calibration
    const wrongNpcCal = buildGuardCalibrationLines(stored.findings, { npcId: '陆离', isSceneMode: false });
    assert.equal(wrongNpcCal.text, '');

    // Correct NPC receives safe generic calibration ONCE (one-shot!)
    const cal1 = collectPendingGuardCalibration(gs, {
        chatId: 'chat1',
        rawChat,
        targetFloor: 11,
        isSceneMode: false,
        resolvedNpc: '沈星',
        floorStampFn: stampFn
    });
    assert.match(cal1.text, /【视角校准】沈星对未亲历的隐秘事项不知情/);
    for (const forbidden of ['血玉令牌', '钟楼暗格', '青铜匣']) {
        assert.ok(!cal1.text.includes(forbidden));
    }
    const cal2 = collectPendingGuardCalibration(gs, {
        chatId: 'chat1',
        rawChat,
        targetFloor: 12,
        isSceneMode: false,
        resolvedNpc: '沈星',
        floorStampFn: stampFn
    });
    assert.equal(cal2.text, '', 'calibration must be one-shot and not nag repeatedly');

    // Editing floor stamp auto-dismisses pending alert
    storeGuardRecord(gs, 'chat1', {
        floor: 10,
        stamp: 'st:old-text',
        swipe: 0,
        findings: traitHit.findings
    });
    const calEdited = collectPendingGuardCalibration(gs, {
        chatId: 'chat1',
        rawChat,
        targetFloor: 11,
        isSceneMode: false,
        resolvedNpc: '沈星',
        floorStampFn: stampFn
    });
    assert.equal(calEdited.text, '', 'edited floor stamp must invalidate pending guard calibration');

    // Dismiss & armGuardRegeneration flows
    const rec2 = storeGuardRecord(gs, 'chat1', {
        floor: 11,
        stamp: stampFn(rawChat[11]),
        swipe: 0,
        findings: traitHit.findings
    });
    const armed = armGuardRegeneration(gs, 'chat1', { floor: 11, recordId: rec2.id });
    assert.equal(armed.ok, true);
    const regenCal = collectPendingGuardCalibration(gs, {
        chatId: 'chat1',
        rawChat,
        targetFloor: 11,
        isSceneMode: false,
        resolvedNpc: '沈星',
        isRegen: true,
        floorStampFn: stampFn
    });
    assert.equal(regenCal.source, 'regen');
    assert.match(regenCal.text, /【状态校准】/);

    dismissGuardFinding(gs, 'chat1', { floor: 11, recordId: rec2.id });
    // Dismissed finding IDs stay suppressed in current session
    const repeatBlocked = storeGuardRecord(gs, 'chat1', {
        floor: 12,
        stamp: 'st:x',
        swipe: 0,
        findings: traitHit.findings
    });
    assert.equal(repeatBlocked, null, 'dismissed finding IDs should be suppressed in current session');

    // invalidateGuardRecords clears floor cleanly
    const gs2 = createEmptyGuardState();
    storeGuardRecord(gs2, 'chat1', { floor: 8, stamp: 's8', swipe: 0, findings: traitHit.findings });
    assert.equal(invalidateGuardRecords(gs2, 'chat1', { floor: 8 }), 1);
    assert.equal(gs2.findingsByChat.has('chat1'), false);
});
