import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import {
    PROFILE_FIELDS,
    emptyNpcProfile,
    sanitizeSelfTitle,
    sanitizeProfileField
} from '../graph_primitives.js';
import { characterContinuityState, effectiveProfileProjection, characterProfile } from '../character_sheet.js';
import { formatNpcProfileText } from '../role_profiles.js';
import { profileForSpeaker } from '../recall_character.js';
import { buildEpistemicPrompt, buildSceneEpistemicPrompt } from '../memory_prompt.js';
import { relationView, listAddressFormsForNpc } from '../persona_link.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { buildPersistedDataSnapshot } from '../persisted_data_view.js';
import { EXTRACTION_SCHEMA_FIELDS, renderPipelineSchema } from '../schema_registry.js';
import {
    heuristicExtractProfileFromLore,
    extractHeuristicRelationsFromLore,
    applyLoreRelationsToNpc,
    matchLoreEntriesForNpc,
    extractStageLocalFields,
    parseLoreProfileResponse
} from '../lore_profile_sync.js';
import {
    normalizeSelfTitle,
    extractVerifiedSelfTitle,
    applyVerifiedSelfTitle,
    applyVerifiedAddressForms,
    isAddressLikeAliasTerm,
    isManualAddressLocked
} from '../relation_evidence.js';
import { recordAliasCandidate } from '../identity_registry.js';
import { ingestGraphDelta } from '../graph_ingest.js';
import * as runtimeModules from './runtime_modules.mjs';
import { bootHarness } from './host_fixture.mjs';

const tick = () => new Promise(r => setTimeout(r, 15));
const userRow = (mes = '继续。', name = '林舟') => ({ is_user: true, name, mes, swipe_id: 0 });
const aiRow = (mes, swipe = 0, name = '雾港故事', swipes = null) => ({
    is_user: false,
    name,
    mes,
    swipe_id: swipe,
    ...(swipes ? { swipes } : {})
});

test('1. Core model & round-trip: profile.selfTitle across graph_primitives, role_profiles, character_sheet, graph_snapshot, graph_io, persisted_data_view & schema_registry', async () => {
    assert.ok(PROFILE_FIELDS.includes('selfTitle'), 'PROFILE_FIELDS must include selfTitle');
    assert.equal(emptyNpcProfile().selfTitle, '');

    // Sanitizer rules: reject ordinary pronouns & invalid punctuation, preserve 1-char imperial/archaic & <=16 chars
    for (const trivial of ['我', '我们', '本人', '自己', '主角', '玩家', '他', '她', '它', '你', '您', 'i', 'I', ' 「我」 ']) {
        assert.equal(sanitizeSelfTitle(trivial), '', `ordinary pronoun "${trivial}" must normalize to empty`);
    }
    assert.equal(sanitizeSelfTitle('「本座」'), '本座');
    assert.equal(sanitizeSelfTitle('朕'), '朕');
    assert.equal(sanitizeSelfTitle('孤'), '孤');
    assert.equal(sanitizeSelfTitle('<script>本座</script>'), '');
    assert.equal(sanitizeSelfTitle('本座。'), '');
    assert.equal(sanitizeSelfTitle('一二三四五六七八九十一二三四五六七八九十').length, 16);
    assert.equal(sanitizeProfileField('selfTitle', '“在下”'), '在下');

    // Schema registry exposes selfTitle & addressAs
    assert.ok(EXTRACTION_SCHEMA_FIELDS.profilePatch.some(f => f.key === 'selfTitle'));
    assert.ok(EXTRACTION_SCHEMA_FIELDS.relation.some(f => f.key === 'addressAs'));
    assert.ok(renderPipelineSchema('loreProfile').includes('"selfTitle"'));
    assert.ok(renderPipelineSchema('relationReview').includes('"addressAs"'));
    assert.ok(renderPipelineSchema('silent').includes('"selfTitle"'));
    assert.ok(renderPipelineSchema('silent').includes('"addressAs"'));

    // Graph setup with selfTitle-only NPC + evolved NPC + persona
    const g = new Graph();
    g.chatId = 'chat-337-roundtrip';
    g.bindPersona({ name1: '林舟', user_avatar: 'lz.png', chat: [userRow('开场')] });
    const protagId = g.activePersonaId;
    g.registerNpc('沈星');
    g.registerNpc('苏晚');

    g.updateNpcProfile(protagId, { selfTitle: '在下' }, { source: 'manual', floor: 0, recordRevision: true });
    g.updateNpcProfile('沈星', { selfTitle: '本王', identity: '北境亲王' }, { source: 'lorebook', floor: 0, recordRevision: true });
    g.updateNpcProfile('沈星', { selfTitle: '朕' }, { source: 'story', floor: 4, recordRevision: true });
    // selfTitle-only profile must still export cleanly
    g.updateNpcProfile('苏晚', { selfTitle: '妾身' }, { source: 'lorebook', floor: 0, recordRevision: true });
    // Ordinary "我" patch must NOT overwrite existing selfTitle via non-manual source
    g.updateNpcProfile('沈星', { selfTitle: '我' }, { source: 'story', floor: 5, recordRevision: true });
    assert.equal(g.getNpcProfile('沈星').selfTitle, '朕');

    // Character sheet / continuity / formatNpcProfileText
    assert.equal(g.getNpcProfileAtFloor('沈星', 1).selfTitle, '本王');
    assert.equal(g.getNpcProfileAtFloor('沈星', 4).selfTitle, '朕');
    const cont1 = characterContinuityState(g, '沈星', 1);
    const cont4 = characterContinuityState(g, '沈星', 4);
    assert.equal(cont1.stable.selfTitle.value, '本王');
    assert.equal(cont4.stable.selfTitle.value, '朕');
    assert.equal(effectiveProfileProjection(g, '沈星', 4).selfTitle, '朕');
    assert.match(formatNpcProfileText(g, '沈星', { maxFloor: 4 }).publicText, /自称「朕」/);
    const sheet = characterProfile(g, '沈星', 4);
    assert.equal(sheet.fields.selfTitle, '朕');
    assert.ok(!sheet.details.some(d => d.field === 'selfTitle'), 'selfTitle must not leak into stray details');

    // graph_snapshot serialize / deserialize round-trip (including old-save compatibility + swipeBranches selfTitle sanitization)
    const serialized = g.serialize();
    serialized.swipeBranches = [[4, [
        ['0', {
            stamp: 'st-0',
            profileOps: [['沈星', { floor: 4, source: 'story', prev: { selfTitle: '本王' }, next: { selfTitle: '「孤」' } }]],
            npcMetaOps: [['苏晚', { origin: 'auto' }]]
        }],
        ['1', {
            stamp: 'st-1',
            profileOps: [['沈星', { floor: 4, source: 'story', prev: { selfTitle: '我' }, next: { selfTitle: '我' } }]]
        }]
    ]]];
    const g2 = new Graph();
    g2.deserialize(serialized);
    assert.equal(g2.getNpcProfile('沈星').selfTitle, '朕');
    assert.equal(g2.getNpcProfileAtFloor('沈星', 1).selfTitle, '本王');
    assert.equal(g2.getNpcProfile('苏晚').selfTitle, '妾身');
    const b0 = g2.swipeBranches.get(4)?.get('0');
    const b1 = g2.swipeBranches.get(4)?.get('1');
    assert.equal(b0?.profileOps?.[0]?.[1]?.next?.selfTitle, '孤', 'swipe branch profileOps.selfTitle should sanitize quotes');
    assert.equal(b0?.npcMetaOps?.[0]?.[0], '苏晚', 'swipe branch npcMetaOps should round-trip');
    assert.equal(b1?.profileOps?.[0]?.[1]?.next?.selfTitle, '', 'swipe branch ordinary 我 must sanitize to empty');

    // Legacy save without selfTitle loads cleanly with empty selfTitle
    const legacyData = structuredClone(g.serialize());
    for (const [, npc] of legacyData.npcs) {
        if (npc?.profile) delete npc.profile.selfTitle;
    }
    const gLegacy = new Graph();
    gLegacy.deserialize(legacyData);
    assert.equal(gLegacy.getNpcProfile('沈星').selfTitle, '');

    // graph_io export / import round-trip (including selfTitle-only NPC 苏晚)
    const exportedJson = exportGraphJson(g);
    const gImported = new Graph();
    await importGraphJson(exportedJson, gImported);
    assert.equal(gImported.getNpcProfile('沈星').selfTitle, '朕');
    assert.equal(gImported.getNpcProfileAtFloor('沈星', 1).selfTitle, '本王');
    assert.equal(gImported.getNpcProfile('苏晚').selfTitle, '妾身', 'selfTitle-only profile must survive graph_io round-trip');
    assert.equal(gImported.getNpcProfile(gImported.activePersonaId).selfTitle, '在下');

    // persisted_data_view projection
    const snap = buildPersistedDataSnapshot({ graph: g, chatId: g.chatId, settings: {} });
    const shenData = snap.actors.npcs.find(n => n.id === '沈星');
    const protagData = snap.actors.personas.find(p => p.id === protagId);
    assert.equal(shenData?.selfTitle, '朕');
    assert.ok(shenData?.profilePairs.some(p => p.key === 'selfTitle' && p.label === '自我称谓' && p.value === '朕'));
    assert.equal(protagData?.selfTitle, '在下');
});

test('2. Lorebook extraction & staged selfTitle evolution + rollback without phantom NPCs', () => {
    // 2a. Heuristic extraction: selfTitle (1-char 朕/孤, reject 我), 称呼 excluded from aliases, outgoing & incoming addressAs
    const lore1 = [
        '身份：玄渊教主',
        '自称：朕',
        '别名：黑猫、沈师兄',
        '称呼：沈大人、老沈',
        '对林舟称呼：阿舟',
        '林舟称其为：阿星',
        '对路人甲称呼：小卒',
        '无名氏称其为：煞星'
    ].join('\n');
    const extracted = heuristicExtractProfileFromLore('沈星', lore1);
    assert.equal(extracted.selfTitle, '朕', '1-char 朕 must extract cleanly');
    assert.deepEqual(extracted.aliases, ['黑猫'], '称呼 must NOT leak into aliases and address-like 沈师兄 must be filtered');
    assert.ok(extracted.relations.some(r => r.target === '林舟' && r.direction !== 'incoming' && r.addressAs === '阿舟'));
    assert.ok(extracted.relations.some(r => r.target === '林舟' && r.direction === 'incoming' && r.addressAs === '阿星'), '林舟称其为：阿星 must not leak leading colon');

    // Same-line outgoing + incoming & colon variants
    const sameLineRels = extractHeuristicRelationsFromLore('沈星', '对林舟称呼：阿舟；林舟称其为：阿星');
    assert.ok(sameLineRels.some(r => r.target === '林舟' && r.direction !== 'incoming' && r.addressAs === '阿舟'));
    assert.ok(sameLineRels.some(r => r.target === '林舟' && r.direction === 'incoming' && r.addressAs === '阿星'));
    assert.equal(extractHeuristicRelationsFromLore('沈星', '称林舟为：阿舟')[0]?.addressAs, '阿舟');
    assert.equal(extractHeuristicRelationsFromLore('沈星', '被林舟称作：阿星')[0]?.addressAs, '阿星');

    // Reject ordinary 我, allow 1-char 孤
    assert.equal(heuristicExtractProfileFromLore('苏晚', '自称：我').selfTitle, '');
    assert.equal(heuristicExtractProfileFromLore('苏晚', '自称：孤').selfTitle, '孤');
    const llmParsed = parseLoreProfileResponse(JSON.stringify({
        selfTitle: '我',
        aliases: ['沈师兄', '黑猫'],
        relations: [{ target: '林舟', addressAs: '阿舟', kind: '旧友' }]
    }), '沈星');
    assert.equal(llmParsed.selfTitle, '');
    assert.deepEqual(llmParsed.aliases, ['黑猫']);
    assert.equal(llmParsed.relations[0].addressAs, '阿舟');

    // Applying lore relations writes outgoing + incoming to existing NPCs ONLY, zero phantom NPCs!
    const g = new Graph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');
    const applied = applyLoreRelationsToNpc(g, '沈星', extracted.relations, { floor: 0 });
    assert.equal(applied, 2);
    assert.equal(g.npcs.has('路人甲'), false, 'outgoing lore relation must NOT spawn phantom NPC');
    assert.equal(g.npcs.has('无名氏'), false, 'incoming lore relation must NOT spawn phantom NPC');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 0)['林舟']?.addressAs, '阿舟');
    assert.equal(g.getNpcRelationsAtFloor('林舟', 0)['沈星']?.addressAs, '阿星');

    // 2b. Stage worldbook evolution of selfTitle (Stage 1 在下 -> Stage 2 本座) + floor rollback restoration
    const stageBook = [{
        uid: 'shen-stages',
        keys: ['沈星'],
        comment: '沈星',
        content: [
            '身份：隐世剑客',
            '【阶段一：初入江湖】',
            '自称：在下',
            '职业：落魄游侠',
            '【阶段二：登临魔教】',
            '触发：沈星正式接掌魔教教主之位',
            '自称：本座',
            '职业：魔教教主'
        ].join('\n')
    }];
    const matched = matchLoreEntriesForNpc(stageBook, '沈星', []);
    assert.equal(matched.stageCatalog.length, 2);
    const st1 = extractStageLocalFields('沈星', matched.stageCatalog[0].rawText);
    const st2 = extractStageLocalFields('沈星', matched.stageCatalog[1].rawText);
    assert.equal(st1.selfTitle, '在下');
    assert.equal(st2.selfTitle, '本座');
    assert.ok(!matched.combinedText.includes('本座'), 'locked Stage 2 selfTitle must not leak into initial combinedText');

    const gStage = new Graph();
    gStage.registerNpc('沈星');
    gStage.syncNpcLoreStages('沈星', matched.stageCatalog);
    gStage.updateNpcProfile('沈星', { identity: '隐世剑客', ...st1 }, {
        source: 'lorebook', floor: 0, recordRevision: true, loreSeeded: true,
        stageId: matched.stageCatalog[0].id, stageLabel: matched.stageCatalog[0].label, stageOrder: matched.stageCatalog[0].order
    });
    assert.equal(gStage.getNpcProfile('沈星').selfTitle, '在下');

    // Unlock Stage 2 at floor 3
    const st2Meta = matched.stageCatalog[1];
    gStage.updateNpcProfile('沈星', st2, {
        source: 'lorebook', floor: 3, recordRevision: true,
        stageId: st2Meta.id, stageLabel: st2Meta.label, stageOrder: st2Meta.order
    });
    const profRef = gStage.npcs.get('沈星').profile;
    profRef.loreStages = profRef.loreStages.map(st => st.id === st2Meta.id ? {
        ...st, unlocked: true, unlockedFloor: 3, unlockedBy: 'milestone', fields: { ...st2 }
    } : st);
    profRef.activeLoreStageId = st2Meta.id;
    assert.equal(gStage.getNpcProfileAtFloor('沈星', 1).selfTitle, '在下');
    assert.equal(gStage.getNpcProfileAtFloor('沈星', 3).selfTitle, '本座');

    // Floor rollback restores Stage 1 selfTitle cleanly
    gStage.rollbackFloor(3);
    assert.equal(gStage.getNpcProfile('沈星').selfTitle, '在下', 'floor rollback must restore Stage 1 selfTitle');
    assert.equal(gStage.getNpcProfile('沈星').loreStages[1].unlocked, false, 'floor rollback must re-lock Stage 2');
});

test('3. Zero-API applyVerifiedSelfTitle: explicit narration, >=2 floor dialogue promotion, filler-turn guard, manual protection, rollback & swipe branch switch', async () => {
    assert.equal(normalizeSelfTitle('我'), '');
    assert.equal(normalizeSelfTitle('「本座」'), '本座');
    assert.equal(normalizeSelfTitle('朕'), '朕');

    // 3a. Explicit narration writes immediately; rejects irony/hypothetical/denial/third-party quote
    const g = new Graph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');

    assert.equal(extractVerifiedSelfTitle('沈星开玩笑说自己自称「本座」。', g, 1, ['沈星']).length, 0);
    assert.equal(extractVerifiedSelfTitle('沈星从此不再自称「本座」。', g, 1, ['沈星']).length, 0);
    assert.equal(extractVerifiedSelfTitle('林舟说：「沈星平时自称‘本座’。」', g, 1, ['沈星', '林舟']).length, 0);

    const explicitApplied = applyVerifiedSelfTitle(g, '沈星平素自称「本座」。林舟一向以「老夫」自称。', 1, ['沈星', '林舟'], 'ev1');
    assert.equal(explicitApplied, 2);
    assert.equal(g.getNpcProfile('沈星').selfTitle, '本座');
    assert.equal(g.getNpcProfile('林舟').selfTitle, '老夫');

    // 3b. Dialogue-observed curated self-title requires >= 2 distinct substantive floors
    const gDiag = new Graph();
    gDiag.registerNpc('沈星');
    assert.equal(applyVerifiedSelfTitle(gDiag, '沈星笑道：「在下不过是个过客。」', 2, ['沈星'], 'ev2', { allowDialogue: true }), 0, '1st floor dialogue alone must NOT commit');
    assert.equal(gDiag.getNpcProfile('沈星').selfTitle, '');

    // Same floor repeated does NOT count as 2 distinct floors
    assert.equal(applyVerifiedSelfTitle(gDiag, '沈星又道：「在下并无恶意。」', 2, ['沈星'], 'ev2b', { allowDialogue: true }), 0);
    assert.equal(gDiag.getNpcProfile('沈星').selfTitle, '');

    // Rollback floor 2 -> candidate must be pruned so floor 3 alone cannot promote!
    gDiag.rollbackFloor(2);
    assert.equal(applyVerifiedSelfTitle(gDiag, '沈星淡声道：「在下略懂医术。」', 3, ['沈星'], 'ev3', { allowDialogue: true }), 0, 'after rollback of floor 2, floor 3 is only 1st surviving floor');
    assert.equal(gDiag.getNpcProfile('沈星').selfTitle, '');

    // 2nd distinct surviving floor (floor 4) promotes cleanly!
    assert.equal(applyVerifiedSelfTitle(gDiag, '沈星拱手道：「在下告辞了。」', 4, ['沈星'], 'ev4', { allowDialogue: true }), 1);
    assert.equal(gDiag.getNpcProfile('沈星').selfTitle, '在下');

    // Rollback floor 4 restores empty selfTitle
    gDiag.rollbackFloor(4);
    assert.equal(gDiag.getNpcProfile('沈星').selfTitle, '');

    // 3c. Filler turns (noNewFacts: true / metadataOnly: true) MUST NOT scrape dialogue selfTitle in real runtime pipeline
    const h = await bootHarness({ chatId: 'v337-filler-guard', chat: [userRow('开始')], withBridge: false });
    Object.assign(h.ctx, { name1: '林舟', name2: '雾港故事', chatMetadata: {}, characters: [{ name: '雾港故事', data: {} }] });
    Object.assign(h.idxSandbox.getSettings(), { enabled: true, includeTags: 'ta_zh', realtimeBuildMode: 'inline', autoSeedProfileFromLore: false, vectorApi: { mode: 'disabled' } });
    h.graph.registerNpc('沈星');
    const drain = async () => {
        for (let i = 0; i < 20; i++) {
            await vm.runInNewContext('jobState.silentExtractChain', h.idxSandbox);
            await tick();
            if (!vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', h.idxSandbox)) return;
        }
    };
    const sendInline = async (text, delta) => {
        if (!h.ctx.chat.at(-1)?.is_user) h.ctx.chat.push(userRow());
        const idx = h.ctx.chat.push(aiRow(`<ta_zh>${text}</ta_zh><ta_graph_delta>${JSON.stringify(delta)}</ta_graph_delta>`)) - 1;
        await h.handlers.get('message_received')(idx, 'normal');
        await h.handlers.get('generation_ended')();
        await drain();
        return idx;
    };

    // 2 filler turns with noNewFacts: true -> MUST NOT commit dialogue selfTitle
    await sendInline('沈星笑道：「在下只是路过。」', { present: ['林舟', '沈星'], noNewFacts: true, facts: [], grants: [] });
    await sendInline('沈星又道：「在下随便逛逛。」', { present: ['林舟', '沈星'], noNewFacts: true, facts: [], grants: [] });
    assert.equal(h.graph.getNpcProfile('沈星').selfTitle, '', 'noNewFacts filler turns must NOT promote dialogue selfTitle');

    // 2 substantive turns with real facts -> promotes dialogue selfTitle cleanly
    const sub1 = await sendInline('沈星递过密信，沉声道：「在下已查清账册去向。」', {
        present: ['林舟', '沈星'],
        facts: [{ id: 'f_s1', category: 'reveal', content: '沈星查清账册去向并递出密信。', entities: ['沈星', '账册'] }],
        grants: [{ npcId: '沈星', factId: 'f_s1', sourceType: 'ACTOR', quote: '沈星递过密信，沉声道：「在下已查清账册去向。」' }]
    });
    assert.equal(h.graph.getNpcProfile('沈星').selfTitle, '', '1st substantive floor holds candidate');
    const sub2 = await sendInline('沈星收起印信，拱手道：「在下这就启程前往北港。」', {
        present: ['林舟', '沈星'],
        facts: [{ id: 'f_s2', category: 'decision', content: '沈星决定启程前往北港。', entities: ['沈星', '北港'] }],
        grants: [{ npcId: '沈星', factId: 'f_s2', sourceType: 'ACTOR', quote: '沈星收起印信，拱手道：「在下这就启程前往北港。」' }]
    });
    assert.equal(h.graph.getNpcProfile('沈星').selfTitle, '在下', '2nd substantive floor promotes dialogue selfTitle');
    assert.ok(sub2 > sub1);

    // 3d. Manual selfTitle protection & swipe branch switch restoration
    const gMan = new Graph();
    gMan.registerNpc('沈星');
    gMan.updateNpcProfile('沈星', { selfTitle: '孤' }, { source: 'manual', floor: 1, recordRevision: true });
    assert.equal(applyVerifiedSelfTitle(gMan, '沈星平素自称「本座」。', 2, ['沈星'], 'ev2'), 0, 'manual selfTitle must be protected against story overwrite');
    assert.equal(gMan.getNpcProfile('沈星').selfTitle, '孤');

    // Swipe branch switch on floor 2: swipe 0 has 本座, swipe 1 has 老夫 -> switch back restores 本座
    const gSw = new Graph();
    gSw.registerNpc('沈星');
    gSw.updateNpcProfile('沈星', { selfTitle: '在下' }, { source: 'lorebook', floor: 0, recordRevision: true });
    applyVerifiedSelfTitle(gSw, '沈星从此自称「本座」。', 2, ['沈星'], 'ev_sw0');
    assert.equal(gSw.getNpcProfile('沈星').selfTitle, '本座');
    gSw.switchSwipeBranch(2, 0, 1, () => true, 'stamp-sw0');
    assert.equal(gSw.getNpcProfile('沈星').selfTitle, '在下', 'switching to fresh swipe 1 rolls back swipe 0 selfTitle');
    applyVerifiedSelfTitle(gSw, '沈星从此自称「老夫」。', 2, ['沈星'], 'ev_sw1');
    assert.equal(gSw.getNpcProfile('沈星').selfTitle, '老夫');
    gSw.switchSwipeBranch(2, 1, 0, () => true, 'stamp-sw1');
    assert.equal(gSw.getNpcProfile('沈星').selfTitle, '本座', 'switching back to swipe 0 restores 本座');
});

test('4. Strict alias-vs-address diversion: mutual address forms never enter aliasCandidates, verified A->B lands in addressAs, global nicknames still work', async () => {
    const g = new Graph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');

    // 4a. Interpersonal titles, honorifics, pet names -> address_skipped (and generic titles blocked by generic_skipped)
    for (const term of ['沈师兄', '沈大人', '主人', '沈公子', '小笨蛋', '沈姑娘', '亲爱的']) {
        assert.equal(isAddressLikeAliasTerm(term, g, '沈星'), true, `"${term}" should be flagged as address-like`);
        const res = recordAliasCandidate(g, '沈星', term, 1, { prose: `林舟喊道：「${term}，等等我！」` });
        assert.equal(res.status, 'address_skipped', `"${term}" must return address_skipped`);
    }
    for (const genericPet of ['笨蛋', '傻瓜', '丫头']) {
        assert.equal(isAddressLikeAliasTerm(genericPet, g, '沈星'), true);
        const res = recordAliasCandidate(g, '沈星', genericPet, 1, { prose: `林舟喊道：「${genericPet}，等等我！」` });
        assert.ok(['generic_skipped', 'address_skipped'].includes(res.status), `"${genericPet}" must be skipped`);
    }

    // 4b. Direct dialogue vocative without global nickname cue -> address_skipped
    const vocProse = '林舟笑着朝走廊喊道：「阿星，过来！」';
    assert.equal(isAddressLikeAliasTerm('阿星', g, '沈星', vocProse), true);
    assert.equal(recordAliasCandidate(g, '沈星', '阿星', 2, { prose: vocProse }).status, 'address_skipped');
    assert.equal(Object.keys(g.npcs.get('沈星').aliasCandidates || {}).length, 0, 'NONE of the address-like terms may enter aliasCandidates');

    // 4c. Verified A -> B address form lands cleanly in relations[B].addressAs
    const addrApplied = applyVerifiedAddressForms(g, vocProse, 2, ['林舟', '沈星'], 'ev2');
    assert.equal(addrApplied, 1);
    assert.equal(g.getNpcRelationsAtFloor('林舟', 2)['沈星']?.addressAs, '阿星');

    // Existing addressAs term is also blocked from aliasCandidates even without vocative prose
    assert.equal(isAddressLikeAliasTerm('阿星', g, '沈星', ''), true);
    assert.equal(recordAliasCandidate(g, '沈星', '阿星', 3, { prose: '沈星被称为阿星。' }).status, 'address_skipped');

    // Manual addressAs lock shields against automated overwrite via ingestGraphDelta & applyVerifiedAddressForms
    g.updateNpcRelation('林舟', '沈星', { addressAs: '星兄' }, { floor: 3, source: 'manual' });
    assert.equal(isManualAddressLocked(g, '林舟', '沈星', 4), true);
    assert.equal(applyVerifiedAddressForms(g, '林舟改口称沈星为「老沈」。', 4, ['林舟', '沈星'], 'ev4'), 0);
    assert.equal(g.getNpcRelationsAtFloor('林舟', 4)['沈星']?.addressAs, '星兄');

    // Real runtime ingestGraphDelta pipeline skips address_skipped aliases and writes evidenced relations[].addressAs (respecting manual lock)
    const hIng = await bootHarness({ chatId: 'v337-ingest-diversion', chat: [userRow('开始')], withBridge: false });
    Object.assign(hIng.ctx, { name1: '林舟', name2: '雾港故事', chatMetadata: {}, characters: [{ name: '雾港故事', data: {} }] });
    Object.assign(hIng.idxSandbox.getSettings(), { enabled: true, includeTags: 'ta_zh', realtimeBuildMode: 'inline', autoSeedProfileFromLore: false, vectorApi: { mode: 'disabled' } });
    hIng.graph.bindPersona(hIng.ctx);
    hIng.graph.registerNpc('沈星');
    hIng.graph.updateNpcRelation(hIng.graph.activePersonaId, '沈星', { addressAs: '星兄' }, { floor: 0, source: 'manual' });
    const inlineDelta = {
        present: ['林舟', '沈星'],
        aliases: { 沈星: ['沈师兄', '笨蛋'] },
        relations: [
            { from: '林舟', to: '沈星', addressAs: '老沈', evidence: '林舟改口称沈星为「老沈」。' },
            { from: '沈星', to: '林舟', addressAs: '阿舟', evidence: '沈星改口称林舟为「阿舟」。' }
        ],
        facts: [],
        grants: []
    };
    const ingFloor = hIng.ctx.chat.push(aiRow(`<ta_zh>林舟改口称沈星为「老沈」。沈星改口称林舟为「阿舟」。</ta_zh><ta_graph_delta>${JSON.stringify(inlineDelta)}</ta_graph_delta>`)) - 1;
    await hIng.handlers.get('message_received')(ingFloor, 'normal');
    await hIng.handlers.get('generation_ended')();
    for (let i = 0; i < 20; i++) {
        await vm.runInNewContext('jobState.silentExtractChain', hIng.idxSandbox);
        await tick();
        if (!vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', hIng.idxSandbox)) break;
    }
    assert.equal(Object.keys(hIng.graph.npcs.get('沈星').aliasCandidates || {}).length, 0, 'ingestGraphDelta must not add address-like aliases to aliasCandidates');
    assert.equal(hIng.graph.getNpcRelationsAtFloor(hIng.graph.activePersonaId, ingFloor)['沈星']?.addressAs, '星兄', 'manual lock preserved');
    assert.equal(hIng.graph.getNpcRelationsAtFloor('沈星', ingFloor)[hIng.graph.activePersonaId]?.addressAs, '阿舟', 'evidenced unlocked addressAs written');

    // 4d. Genuine global nicknames (小名/外号/人称) STILL work cleanly!
    const gNick = new Graph();
    gNick.registerNpc('沈星');
    const r1 = recordAliasCandidate(gNick, '沈星', '黑猫', 1, { prose: '江湖人称「黑猫」的沈星推门而入。' });
    assert.equal(r1.status, 'candidate', 'preposed 人称 global nickname must enter candidates');
    const r2 = recordAliasCandidate(gNick, '沈星', '黑猫', 2, { prose: '沈星外号黑猫，身法极快。' });
    assert.equal(r2.status, 'promoted', 'global nickname promotes after >=2 floors');
    assert.ok(gNick.npcs.get('沈星').aliases.includes('黑猫'));

    const rSmall1 = recordAliasCandidate(gNick, '沈星', '星儿', 3, { prose: '沈星小名星儿，幼时住在北港。' });
    assert.equal(rSmall1.status, 'candidate', '小名 global nickname must be accepted');
});

test('5. Epistemic-safe prompt injection (memory_prompt.js & recall_character.js): selfTitle, outgoing addressAs, and leak-proof incoming addressAs', async () => {
    const g = new Graph();
    g.bindPersona({ name1: '林舟', user_avatar: 'lz.png', chat: [userRow('开场')] });
    const protagId = g.activePersonaId;
    g.registerNpc('沈星');
    g.registerNpc('苏晚');
    g.registerNpc('暗影客'); // stranger never met by 沈星
    g.registerNpc('老周');
    g.npcs.get('老周').archived = true;
    g.archivedNpcs.add('老周');

    g.updateNpcProfile('沈星', { selfTitle: '本座', role: '教主', appearance: '黑袍银发' }, { source: 'lorebook', floor: 0 });
    g.updateNpcProfile('老周', { selfTitle: '老朽' }, { source: 'lorebook', floor: 0 });

    // Floor 1: 沈星 & 林舟 meet publicly
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['沈星', protagId] },
        facts: [{ id: 'f1', content: '沈星与林舟在茶楼会面。', entities: ['沈星', protagId] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: protagId, factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    g.messagePresence.set(1, new Set(['沈星', protagId]));

    // Outgoing 沈星 -> 林舟 ('阿舟') and public incoming 林舟 -> 沈星 ('阿星')
    g.updateNpcRelation('沈星', protagId, { kind: '旧识', stance: '赏识', addressAs: '阿舟' }, { floor: 1, source: 'story', evidence: '沈星唤林舟阿舟', originEvent: 'ev1' });
    g.updateNpcRelation(protagId, '沈星', { kind: '旧识', stance: '熟识', addressAs: '阿星' }, { floor: 1, source: 'story', evidence: '林舟称沈星阿星', originEvent: 'ev1' });
    // Archived 老周 -> 沈星 (must be excluded)
    g.updateNpcRelation('老周', '沈星', { addressAs: '少爷' }, { floor: 0, source: 'lorebook' });
    // Stranger 暗影客 -> 沈星 behind the back (must be blocked)
    g.updateNpcRelation('暗影客', '沈星', { addressAs: '肥羊' }, { floor: 1, source: 'story' });

    // Floor 2: 沈星 & 苏晚 co-present in a MIXED event with a public fact + a SECRET behind-the-back nickname fact ONLY 苏晚 knows!
    await g.ingestEvent({
        event: { id: 'ev2', messageId: 2, participants: ['沈星', '苏晚'] },
        facts: [
            { id: 'f2_pub', content: '沈星与苏晚在大厅饮茶。', entities: ['沈星', '苏晚'], isSecret: false },
            { id: 'f2_sec', content: '苏晚在心中暗骂沈星是蠢货。', entities: ['苏晚', '沈星'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f2_pub', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '苏晚', factId: 'f2_pub', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '苏晚', factId: 'f2_sec', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    }, { skipEmbedding: true });
    g.messagePresence.set(2, new Set(['沈星', '苏晚']));
    g.updateNpcRelation('苏晚', '沈星', { addressAs: '蠢货', evidenceFactId: 'f2_sec' }, {
        floor: 2, source: 'story', evidence: '苏晚在心中暗骂沈星是蠢货。', originEvent: 'ev2'
    });

    // Single-speaker prompt for 沈星 at floor 2
    const singlePrompt = buildEpistemicPrompt(g, {
        npcId: '沈星',
        activeFacts: [],
        queryContext: { currentMsgId: 2, presentNpcs: ['沈星', protagId, '苏晚'], queryText: '林舟和苏晚' }
    });
    assert.match(singlePrompt, /自称「本座」/, 'speaker prompt must emit selfTitle');
    assert.match(singlePrompt, /称呼「阿舟」/, 'speaker prompt must emit outgoing addressAs');
    assert.match(singlePrompt, /【他人称呼】：.*林舟称你「阿星」/, 'known co-present incoming addressAs must appear');
    assert.ok(!singlePrompt.includes('肥羊'), 'stranger incoming address must NEVER leak');
    assert.ok(!singlePrompt.includes('蠢货'), 'behind-the-back secret nickname on mixed public+secret event must NEVER leak');
    assert.ok(!singlePrompt.includes('少爷'), 'archived NPC incoming address must NEVER leak');

    // Scene prompt at floor 2
    const scenePrompt = await buildSceneEpistemicPrompt(g, ['沈星', protagId], 2, {
        presentNpcs: ['沈星', protagId, '苏晚'],
        queryText: '林舟和苏晚'
    });
    assert.match(scenePrompt, /自称「本座」/);
    assert.match(scenePrompt, /\[他人称呼\] 林舟称沈星「阿星」/);
    assert.ok(!scenePrompt.includes('肥羊'));
    assert.ok(!scenePrompt.includes('蠢货'));

    // Once 沈星 learns f2_sec at floor 3 (HEARSAY from 苏晚 who knows it), 苏晚's incoming address becomes known!
    g.grantKnowledge({ npcId: '沈星', factId: 'f2_sec', sourceType: 'HEARSAY', sourceNpc: '苏晚', learnedAtMsg: 3, distortedContent: '苏晚酒后说漏嘴，透露自己私下叫沈星蠢货。' });
    const promptAfterLearn = buildEpistemicPrompt(g, {
        npcId: '沈星',
        activeFacts: [],
        queryContext: { currentMsgId: 3, presentNpcs: ['沈星', protagId, '苏晚'], queryText: '苏晚' }
    });
    assert.match(promptAfterLearn, /苏晚称你「蠢货」/, 'once speaker learns the evidence fact, incoming address becomes visible');

    // Disguised speaker (recall_character.js profileForSpeaker) safely filters selfTitle
    g.registerNpc('黑衣人');
    g.updateNpcProfile('黑衣人', { selfTitle: '本尊', appearance: '黑斗篷' }, { source: 'story', floor: 1 });
    assert.match(profileForSpeaker(g, '黑衣人', 1).publicText, /自称「本尊」/);
});

test('6. Relation graph projection (persona_link.js) & runtime_modules.mjs contract', () => {
    // Verify runtime_modules.mjs exports all new runtime-imported symbols
    for (const sym of ['listAddressFormsForNpc', 'applyVerifiedSelfTitle', 'extractVerifiedSelfTitle', 'normalizeSelfTitle', 'isAddressLikeAliasTerm', 'cleanAddressForm', 'isManualAddressLocked']) {
        assert.equal(typeof runtimeModules[sym], 'function', `test/runtime_modules.mjs must export ${sym}`);
    }

    const g = new Graph();
    g.bindPersona({ name1: '林舟', user_avatar: 'lz.png', chat: [userRow('开场')] });
    const protagId = g.activePersonaId;
    g.registerNpc('沈星');
    g.registerNpc('苏晚');
    g.registerNpc('老周');
    g.npcs.get('老周').archived = true;
    g.archivedNpcs.add('老周');
    g.excludedNpcs.set('路人甲', { id: '路人甲', name: '路人甲' });

    g.updateNpcProfile('沈星', { selfTitle: '本王' }, { source: 'lorebook', floor: 1, recordRevision: true });
    g.updateNpcProfile('沈星', { selfTitle: '朕' }, { source: 'story', floor: 4, recordRevision: true });
    g.updateNpcRelation('沈星', protagId, { kind: '盟友', addressAs: '林兄' }, { floor: 1, source: 'story' });
    g.updateNpcRelation('沈星', protagId, { addressAs: '阿舟' }, { floor: 4, source: 'story' });
    g.updateNpcRelation(protagId, '沈星', { addressAs: '沈王爷' }, { floor: 1, source: 'story' });
    g.updateNpcRelation(protagId, '沈星', { addressAs: '陛下' }, { floor: 4, source: 'story' });
    g.updateNpcRelation('苏晚', '沈星', { addressAs: '星主' }, { floor: 2, source: 'story' });
    g.updateNpcRelation('老周', '沈星', { addressAs: '少主' }, { floor: 1, source: 'story' });
    g.updateNpcRelation('沈星', '老周', { addressAs: '老周头' }, { floor: 1, source: 'story' });

    // relationView asOf floor replay
    const view1 = relationView(g, { chatId: 'c1', maxFloor: 4, asOf: 1, stamp: 's1' });
    const view4 = relationView(g, { chatId: 'c1', maxFloor: 4, asOf: 4, stamp: 's4' });
    const viewLive = relationView(g, { chatId: 'c1', maxFloor: 4, asOf: null, stamp: 's4' });
    assert.equal(view1.people.find(p => p.id === '沈星')?.selfTitle, '本王');
    assert.equal(view4.people.find(p => p.id === '沈星')?.selfTitle, '朕');
    assert.equal(viewLive.people.find(p => p.id === '沈星')?.selfTitle, '朕');
    assert.equal('selfTitle' in viewLive.people.find(p => p.id === '苏晚'), false, 'empty selfTitle omitted from relationView people');

    // listAddressFormsForNpc single-source projection (live & asOf floor, filtering archived/excluded)
    const formsAt1 = listAddressFormsForNpc(g, '沈星', 1);
    assert.equal(formsAt1.selfTitle, '本王');
    assert.deepEqual(formsAt1.outgoing.map(r => [r.target, r.addressAs]), [[protagId, '林兄']]);
    assert.deepEqual(formsAt1.incoming.map(r => [r.from, r.addressAs]), [[protagId, '沈王爷']]);

    const formsLive = listAddressFormsForNpc(g, '沈星');
    assert.equal(formsLive.selfTitle, '朕');
    assert.deepEqual(formsLive.outgoing.map(r => [r.target, r.addressAs]), [[protagId, '阿舟']]);
    assert.equal(formsLive.incoming.length, 2);
    assert.ok(formsLive.incoming.some(r => r.from === protagId && r.addressAs === '陛下'));
    assert.ok(formsLive.incoming.some(r => r.from === '苏晚' && r.addressAs === '星主'));
    assert.ok(!formsLive.incoming.some(r => r.from === '老周'), 'archived NPC must be excluded from incoming');
    assert.ok(!formsLive.outgoing.some(r => r.target === '老周'), 'archived NPC must be excluded from outgoing');
});
