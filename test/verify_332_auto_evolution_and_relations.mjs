import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { characterSheet } from '../character_sheet.js';
import { buildDynamicStateAnchors } from '../turn_local.js';
import { RELATION_POLARITIES, normalizeRelationPolarity, relationPolarityLabel, mergeRelationKind, inferRelationPolarity } from '../relation_history.js';
import { verifyRelationClaimDetailed, relationSentences } from '../relation_evidence.js';
import { extractHeuristicRelationsFromLore, buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { extractionRules } from '../extraction_rules.js';
import { bootHarness } from './host_fixture.mjs';

test('1. 手改不锁死未来剧情演进，仅保护当前基准不被世界书与旧楼回填覆写', async () => {
    const g = new Graph();
    const npc = '沈星';
    g.registerNpc(npc);

    // 第 0 楼世界书初始设定
    g.updateNpcProfile(npc, { appearance: '黑色短发', role: '渡船船长' }, { floor: 0, source: 'lorebook' });
    // 第 2 楼用户手动校正基准
    g.updateNpcProfile(npc, { appearance: '天生银发、灰瞳', role: '船匠' }, { floor: 2, source: 'manual' });
    assert.deepEqual(g.getNpcProfile(npc).protectedFields, [], '手改不应再加入永久锁定 protectedFields');
    assert.ok(g.getNpcProfile(npc).manualFields.includes('appearance'));
    assert.ok(g.getNpcProfile(npc).manualFields.includes('role'));

    // 静态世界书重刷 & 更早的第 1 楼回填不能覆盖第 2 楼的手改基准
    g.updateNpcProfile(npc, { appearance: '普通黑发', role: '码头工人' }, { floor: 0, source: 'lorebook' });
    g.updateNpcProfile(npc, { appearance: '旧楼误抽', role: '旧楼误抽职业' }, { floor: 1, source: 'story' });
    assert.equal(g.getCharacterContinuity(npc, 2).stable.appearance?.value, '天生银发、灰瞳');
    assert.equal(g.getCharacterContinuity(npc, 2).stable.role?.value, '船匠');

    // 第 3~5 楼未来剧情照常自动换装、追加伤疤、接任职务、新增兼职职业（彻底无连坐锁死）
    g.updateNpcProfile(npc, { appearance: '白衬衫' }, {
        floor: 3, source: 'story', proofs: { appearance: { quote: '沈星换上了白衬衫。' } }
    });
    g.updateNpcProfile(npc, { appearance: '左眉浅疤', role: '船厂主任' }, {
        floor: 4, source: 'story', proofs: {
            appearance: { quote: '沈星左眉多了一道浅疤。' },
            role: { quote: '沈星正式接任船厂主任。' }
        }
    });
    g.updateNpcProfile(npc, { role: '炼药师' }, {
        floor: 5, source: 'story', proofs: { role: { quote: '沈星成为炼药师。' } }
    });

    const state = g.getCharacterContinuity(npc, 5);
    assert.equal(state.stable.appearance?.value, '天生银发、灰瞳；左眉浅疤');
    assert.equal(state.dynamic.outfit?.value, '白衬衫');
    assert.equal(state.stable.role?.value, '船匠；炼药师');
    assert.equal(state.dynamic.office?.value, '船厂主任');

    const promptText = g.formatNpcProfileText(npc, { maxFloor: 5 }).publicText;
    assert.match(promptText, /固有外貌：天生银发、灰瞳；左眉浅疤/);
    assert.match(promptText, /当前穿戴：白衬衫/);
    assert.match(promptText, /职业：船匠；炼药师/);
    assert.match(promptText, /职务：船厂主任/);
});

test('2. 多职业/多职务/多势力/外貌维度/穿戴叠加脱除/公开与私密印象增量演进与明确退场', async () => {
    const g = new Graph();
    const npc = '沈星';
    g.registerNpc(npc);

    const recordFact = async (floor, quote, state = null) => {
        const f = { id: `f_${floor}`, content: quote, quote, entities: [npc], ...(state && { state }) };
        await g.ingestEvent({ event: { id: `e_${floor}`, messageId: floor, participants: [npc] }, facts: [f], epistemicGrants: [] }, { skipEmbedding: true });
        g.projectProfileChanges([f], floor, quote);
    };

    // 多职务并存 -> 升任替换职务 -> 辞任移除职务
    g.updateNpcProfile(npc, { role: '船匠', affiliation: '北港公会', publicTraits: '冷静克制', privateTraits: '暗中调查父案' }, { floor: 1, source: 'story' });
    g.updateNpcProfile(npc, { role: '船厂主任', affiliation: '星火盟', publicTraits: '护短细致', privateTraits: '畏惧雷雨' }, {
        floor: 2, source: 'story', proofs: { role: { quote: '沈星正式接任船厂主任。' }, affiliation: { quote: '沈星正式加入星火盟。' } }
    });
    g.updateNpcProfile(npc, { role: '巡查顾问' }, {
        floor: 3, source: 'story', proofs: { role: { quote: '沈星兼任巡查顾问。' } }
    });
    const st3 = g.getCharacterContinuity(npc, 3);
    assert.equal(st3.stable.role?.value, '船匠');
    assert.equal(st3.dynamic.office?.value, '船厂主任；巡查顾问');
    assert.equal(st3.stable.affiliation?.value, '北港公会；星火盟');
    assert.equal(st3.stable.publicTraits?.value, '冷静克制；护短细致');
    assert.equal(st3.stable.privateTraits?.value, '暗中调查父案；畏惧雷雨');
    // 私密底细严禁进入 characterSheet 或公开注入文本
    assert.doesNotMatch(JSON.stringify(characterSheet(g, npc, 3)), /调查父案|畏惧雷雨/);
    assert.doesNotMatch(g.formatNpcProfileText(npc, { includePrivate: false, maxFloor: 3 }).publicText, /调查父案|畏惧雷雨/);

    // 明确脱离旧势力与辞去其中一个职务
    await recordFact(4, '沈星正式脱离北港公会。');
    await recordFact(5, '沈星辞去巡查顾问一职。');
    const st5 = g.getCharacterContinuity(npc, 5);
    assert.equal(st5.stable.affiliation?.value, '星火盟');
    assert.equal(st5.dynamic.office?.value, '船厂主任');

    // 外貌同维度（发色发型）替换，不同维度保留；穿戴支持配件/外套叠加与脱下移除
    g.updateNpcProfile(npc, { appearance: '黑色长发' }, { floor: 6, source: 'story', proofs: { appearance: { quote: '沈星留着黑色长发。' } } });
    g.updateNpcProfile(npc, { appearance: '左颊浅疤' }, { floor: 7, source: 'story' });
    g.updateNpcProfile(npc, { appearance: '齐耳短发' }, { floor: 8, source: 'story', proofs: { appearance: { quote: '沈星剪成了齐耳短发。' } } });
    g.updateNpcProfile(npc, { appearance: '白衬衫' }, { floor: 9, source: 'story', proofs: { appearance: { quote: '沈星换上了白衬衫。' } } });
    g.updateNpcProfile(npc, { appearance: '黑披风' }, { floor: 10, source: 'story', proofs: { appearance: { quote: '沈星披上了黑披风。' } } });
    g.updateNpcProfile(npc, { appearance: '金丝眼镜' }, { floor: 11, source: 'story', proofs: { appearance: { quote: '沈星戴着金丝眼镜。' } } });
    assert.equal(g.getCharacterContinuity(npc, 11).stable.appearance?.value, '左颊浅疤；齐耳短发');
    assert.equal(g.getCharacterContinuity(npc, 11).dynamic.outfit?.value, '白衬衫、黑披风、金丝眼镜');

    await recordFact(12, '沈星脱下了黑披风。');
    assert.equal(g.getCharacterContinuity(npc, 12).dynamic.outfit?.value, '白衬衫、金丝眼镜');
});

test('3. 当下情绪与已痊愈伤势自然退场、扩展伤势（中毒/解毒/高烧/胸口中刀）、消耗品退场与跨地远行', async () => {
    const g = new Graph();
    const npc = '沈星';
    g.registerNpc(npc);

    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, location: '雾港茶馆', timestamp: '第1天上午', participants: [npc] },
        facts: [{ id: 'f1', content: '沈星在雾港茶馆歇脚。', entities: [npc] }],
        epistemicGrants: []
    }, { skipEmbedding: true });

    g.updateNpcProfile(npc, { status: '紧张戒备', health: '胸口中刀' }, {
        floor: 2, source: 'story', proofs: { status: { quote: '沈星当下情绪紧张戒备。' }, health: { quote: '沈星胸口中刀。' } }
    });
    // 系统性毒伤 -> 解毒覆盖
    const poisonFact = { id: 'f3', content: '沈星中毒。', quote: '沈星中毒。', entities: [npc], state: { entity: npc, field: '伤势', value: '中毒' } };
    await g.ingestEvent({ event: { id: 'e3', messageId: 3, location: '雾港茶馆', timestamp: '第1天下午', participants: [npc] }, facts: [poisonFact], epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges([poisonFact], 3, '沈星中毒。');
    assert.match(g.getCharacterContinuity(npc, 3).dynamic.health?.value || '', /中毒/);

    const antidoteFact = { id: 'f4', content: '沈星已解毒。', quote: '沈星已解毒。', entities: [npc], state: { entity: npc, field: '伤势', value: '已解毒' } };
    await g.ingestEvent({ event: { id: 'e4', messageId: 4, location: '医馆', timestamp: '第2天上午', participants: [npc] }, facts: [antidoteFact], epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges([antidoteFact], 4, '沈星已解毒。');
    assert.match(g.getCharacterContinuity(npc, 4).dynamic.health?.value || '', /已解毒/);
    assert.doesNotMatch(g.getCharacterContinuity(npc, 4).dynamic.health?.value || '', /(?<!已)中毒/);

    // 物品获取与消耗/销毁退场
    const getItems = [
        { id: 'f5a', content: '沈星拿到银怀表。', quote: '沈星拿到银怀表。', entities: [npc, '银怀表'] },
        { id: 'f5b', content: '沈星拿到解药。', quote: '沈星拿到解药。', entities: [npc, '解药'] },
        { id: 'f5c', content: '沈星拿到密信。', quote: '沈星拿到密信。', entities: [npc, '密信'] }
    ];
    await g.ingestEvent({ event: { id: 'e5', messageId: 5, location: '医馆', timestamp: '第2天下午', participants: [npc] }, facts: getItems, epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges(getItems, 5, getItems.map(x => x.quote).join(''));
    assert.deepEqual(g.getCharacterContinuity(npc, 5).dynamic.heldItems.map(i => i.name).sort(), ['密信', '解药', '银怀表']);

    const consumeItems = [
        { id: 'f6a', content: '沈星一口喝下解药。', quote: '沈星一口喝下解药。', entities: [npc, '解药'] },
        { id: 'f6b', content: '沈星亲手烧毁密信。', quote: '沈星亲手烧毁密信。', entities: [npc, '密信'] }
    ];
    await g.ingestEvent({ event: { id: 'e6', messageId: 6, location: '医馆', timestamp: '第2天夜里', participants: [npc] }, facts: consumeItems, epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges(consumeItems, 6, consumeItems.map(x => x.quote).join(''));
    assert.deepEqual(g.getCharacterContinuity(npc, 6).dynamic.heldItems.map(i => i.name), ['银怀表']);

    // 明确远行离场更新当前所在（覆盖旧场景医馆）
    const travelFact = { id: 'f7', content: '沈星连夜动身前往北境。', quote: '沈星连夜动身前往北境。', entities: [npc, '北境'] };
    await g.ingestEvent({ event: { id: 'e7', messageId: 7, location: '医馆', timestamp: '第2天夜里', participants: [npc] }, facts: [travelFact], epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges([travelFact], 7, travelFact.quote);
    assert.equal(g.getCharacterContinuity(npc, 7).dynamic.location?.value, '北境');
    assert.equal(g.getCharacterContinuity(npc, 7).dynamic.location?.locationSource, 'explicit');

    // 推进到第 14 楼（距离第 2 楼情绪已 12 楼 > 8，距离第 4 楼已解毒已 10 楼 > 6）
    await g.ingestEvent({
        event: { id: 'e14', messageId: 14, location: '雾港码头', timestamp: '第5天上午', participants: ['林舟'] },
        facts: [{ id: 'f14', content: '林舟独自巡视码头。', entities: ['林舟'] }],
        epistemicGrants: []
    }, { skipEmbedding: true });

    const st14 = g.getCharacterContinuity(npc, 14);
    assert.equal(st14.dynamic.mood, null, '超过 8 楼且跨天未强化的旧情绪应自动退场');
    assert.doesNotMatch(st14.dynamic.health?.value || '', /已解毒/, '超过 6 楼过渡窗的已恢复状态应自动退出当前伤势');
    assert.match(st14.dynamic.health?.value || '', /胸口中刀/, '尚未痊愈的真实伤势必须保留');
});

test('4. 子句级校验放行真实小说写法（含尾随对白与互动），并守住否定/传闻/属格防线', () => {
    const g = new Graph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');

    // 真实 RP 高频写法：主语换装/特征 + 尾随对白或看向他人
    g.applyStoryProfiles({
        floor: 1,
        roster: ['沈星', '林舟'],
        prose: '沈星换上了黑色风衣，转头对你轻声道：“走吧。”',
        patches: [{ npc: '沈星', appearance: '黑色风衣', quote: '沈星换上了黑色风衣，转头对你轻声道：“走吧。”' }]
    });
    assert.equal(g.getCharacterContinuity('沈星', 1).dynamic.outfit?.value, '黑色风衣');

    g.applyStoryProfiles({
        floor: 2,
        roster: ['沈星', '林舟'],
        prose: '沈星穿着白衬衫，看着林舟叹了口气。',
        patches: [{ npc: '沈星', appearance: '白衬衫', quote: '沈星穿着白衬衫，看着林舟叹了口气。' }]
    });
    assert.equal(g.getCharacterContinuity('沈星', 2).dynamic.outfit?.value, '白衬衫');

    g.applyStoryProfiles({
        floor: 3,
        roster: ['沈星', '林舟'],
        prose: '沈星兼任北港商行顾问。',
        patches: [{ npc: '沈星', role: '北港商行顾问', quote: '沈星兼任北港商行顾问。' }]
    });
    assert.equal(g.getCharacterContinuity('沈星', 3).dynamic.office?.value, '北港商行顾问');

    // 安全防线依然牢不可破
    for (const bad of [
        '如果明天，沈星是总督。',
        '传闻，沈星是总督。',
        '林舟说，沈星是总督。',
        '沈星的姐姐是总督。',
        '沈星说：“我是总督。”'
    ]) {
        const h = new Graph();
        h.registerNpc('沈星');
        h.registerNpc('林舟');
        h.applyStoryProfiles({
            floor: 1,
            roster: ['沈星', '林舟'],
            prose: bad,
            patches: [{ npc: '沈星', role: '总督', quote: bad }]
        });
        assert.equal(h.getNpcProfile('沈星').role, '', bad);
    }
});

test('5. 极简在场现状锚点与完整建图模板校验（零私密泄漏、物品仅限后台抽取）', async () => {
    const g = new Graph();
    g.registerNpc('沈星');
    g.updateNpcProfile('沈星', {
        appearance: '白衬衫',
        role: '船厂主任',
        health: '左臂受伤',
        privateTraits: '皇室密探'
    }, { floor: 1, source: 'story', proofs: { appearance: { quote: '沈星换上了白衬衫。' }, role: { quote: '沈星正式接任船厂主任。' } } });
    const itemFact = { id: 'f_key', content: '沈星拿到铜钥匙。', quote: '沈星拿到铜钥匙。', entities: ['沈星', '铜钥匙'] };
    await g.ingestEvent({ event: { id: 'e1', messageId: 1, participants: ['沈星'] }, facts: [itemFact], epistemicGrants: [] }, { skipEmbedding: true });
    g.projectProfileChanges([itemFact], 1, itemFact.quote);

    const inlineAnchor = buildDynamicStateAnchors(g, { floor: 2, candidateIds: ['沈星'], includeItems: false });
    assert.match(inlineAnchor, /穿戴=白衬衫/);
    assert.match(inlineAnchor, /职务=船厂主任/);
    assert.match(inlineAnchor, /伤势=左臂受伤/);
    assert.doesNotMatch(inlineAnchor, /皇室密探|铜钥匙/, '内联现状锚点绝不可泄露私密底细或物品');

    const silentAnchor = buildDynamicStateAnchors(g, { floor: 2, prose: '沈星走进船厂。', includeItems: true });
    assert.match(silentAnchor, /持有=铜钥匙/);
    assert.doesNotMatch(silentAnchor, /皇室密探/);

    // 三套建图模板均补齐 identity / affiliation 及 state
    const { idxSandbox } = await bootHarness();
    const inlineRules = idxSandbox.buildGraphRulesText();
    const silentRules = buildSilentTurnExtractionMessages({})[0].content;
    for (const rules of [inlineRules, silentRules, extractionRules]) {
        assert.match(rules, /"identity":""/);
        assert.match(rules, /"affiliation":""/);
        assert.match(rules, /"state":\{/);
    }
});

test('6. 九类情感倾向体系、中英同义归一、自由概括复合关系演进与世界书/正文双路核验', () => {
    assert.deepEqual(RELATION_POLARITIES, [
        'intimate', 'positive', 'reverent', 'neutral', 'ambivalent', 'estranged', 'tense', 'fearful', 'hostile'
    ]);
    assert.equal(relationPolarityLabel('intimate'), '爱慕亲密');
    assert.equal(relationPolarityLabel('ambivalent'), '爱恨纠葛');
    assert.equal(relationPolarityLabel('fearful'), '畏惧受制');
    assert.equal(relationPolarityLabel('estranged'), '冷淡疏离');
    assert.equal(relationPolarityLabel('reverent'), '敬重感恩');

    // 中英文同义词容错归一化
    assert.equal(normalizeRelationPolarity('爱慕亲密'), 'intimate');
    assert.equal(normalizeRelationPolarity('romantic'), 'intimate');
    assert.equal(normalizeRelationPolarity('敬重'), 'reverent');
    assert.equal(normalizeRelationPolarity('love-hate'), 'ambivalent');
    assert.equal(normalizeRelationPolarity('冷淡疏离'), 'estranged');
    assert.equal(normalizeRelationPolarity('害怕'), 'fearful');

    // 九类情感倾向自动推断（当下态度优先于静态关系词）
    assert.equal(inferRelationPolarity({ kind: '暗恋', stance: '倾心' }), 'intimate');
    assert.equal(inferRelationPolarity({ kind: '旧爱', stance: '仍然深爱' }), 'intimate');
    assert.equal(inferRelationPolarity({ kind: '青梅竹马' }), 'positive');
    assert.equal(inferRelationPolarity({ kind: '救命恩人', stance: '十分感激' }), 'reverent');
    assert.equal(inferRelationPolarity({ stance: '口硬心软' }), 'ambivalent');
    assert.equal(inferRelationPolarity({ kind: '宿敌', stance: '又爱又恨' }), 'ambivalent');
    assert.equal(inferRelationPolarity({ stance: '失望寒心' }), 'estranged');
    assert.equal(inferRelationPolarity({ kind: '竞争对手' }), 'tense');
    assert.equal(inferRelationPolarity({ stance: '畏惧屈服' }), 'fearful');
    assert.equal(inferRelationPolarity({ kind: '弑亲仇人' }), 'hostile');
    assert.equal(inferRelationPolarity({ stance: '平淡' }), 'neutral');

    // 自由概括的复合关系自动叠加与冲突/阶段演进
    assert.equal(mergeRelationKind('同窗', '暗恋'), '同窗·暗恋');
    assert.equal(mergeRelationKind('同窗·暗恋', '恋人'), '同窗·恋人');
    assert.equal(mergeRelationKind('同窗·恋人', '前任'), '同窗·前任');
    assert.equal(mergeRelationKind('地下线人', '救命恩人'), '地下线人·救命恩人');
    assert.equal(mergeRelationKind('盟友', '仇敌'), '仇敌');
    assert.equal(mergeRelationKind('素昧平生', '同事'), '同事');

    // 图谱回放中 story 关系自动复合演进 + 9 类情感进入正文提示词（无 stance 时透出情感标签）
    const g = new Graph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');
    g.updateNpcRelation('沈星', '林舟', { kind: '室友', stance: '友善', polarity: 'positive' }, { floor: 1, source: 'story' });
    g.updateNpcRelation('沈星', '林舟', { kind: '暗恋', stance: '暗中倾心', polarity: 'intimate' }, { floor: 4, source: 'story' });
    assert.equal(g.getNpcRelationsAtFloor('沈星', 4)['林舟'].kind, '室友·暗恋');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 4)['林舟'].polarity, 'intimate');
    g.updateNpcRelation('沈星', '林舟', { kind: '恋人', stance: '又爱又恨', polarity: 'ambivalent' }, { floor: 8, source: 'story' });
    assert.equal(g.getNpcRelationsAtFloor('沈星', 8)['林舟'].kind, '室友·恋人');
    assert.equal(g.getNpcRelationsAtFloor('沈星', 8)['林舟'].polarity, 'ambivalent');

    // 仅含 kind + 强情感倾向（未填 stance）时，buildEpistemicPrompt 仍把情感倾向带给模型
    g.registerNpc('陆沉');
    g.updateNpcRelation('沈星', '陆沉', { kind: '旧主', polarity: 'fearful' }, { floor: 8, source: 'story' });
    const prompt = g.buildEpistemicPrompt({
        npcId: '沈星',
        queryText: '陆沉来了',
        queryContext: { presentNpcs: ['陆沉'], currentMsgId: 9 }
    });
    assert.match(prompt, /陆沉（旧主·畏惧受制）/);

    // 正文现代关系证据核验通过（室友/合伙人/竞争对手/暗恋）
    for (const [prose, kind, stance] of [
        ['沈星与林舟成了室友，彼此相处融洽。', '室友', '友善'],
        ['沈星把林舟视作竞争对手，暗中较劲。', '竞争对手', '戒备'],
        ['沈星和林舟成为合伙人，共同经营诊所。', '合伙人', '信任'],
        ['沈星暗恋林舟很久了。', '暗恋', '倾慕']
    ]) {
        const res = verifyRelationClaimDetailed(
            prose,
            relationSentences(prose),
            { from: '沈星', to: '林舟', kind, stance, evidence: prose },
            ['沈星'],
            ['林舟']
        );
        assert.equal(res.ok, true, `应放行现代关系句：${prose} (${res.reason})`);
        assert.equal(res.changes[0].patch.kind, kind);
    }

    // 世界书启发式关系解析覆盖现代/职场/校园/交易关系
    const lore = `【人物关系】\n室友：苏青（关系融洽）\n同事：周明（竞争对手）\n金主：陆沉（互相利用）\n线人：阿九（提供情报）`;
    const parsed = extractHeuristicRelationsFromLore('沈星', lore);
    const byTarget = Object.fromEntries(parsed.map(r => [r.target, r]));
    assert.equal(byTarget['苏青']?.kind, '室友');
    assert.equal(byTarget['周明']?.kind, '同事');
    assert.equal(byTarget['陆沉']?.kind, '金主');
    assert.equal(byTarget['阿九']?.kind, '线人');
});
