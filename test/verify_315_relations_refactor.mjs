import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { normalizeRelationPolarity, inferRelationPolarity } from '../relation_history.js';
import { verifyRelationClaimDetailed, relationLabels, verifiedAttitude } from '../relation_evidence.js';
import { applyNpcRelations, applyTurnRoles } from '../role_turn.js';
import { inspectRelationPair, relationView } from '../persona_link.js';
import { extractHeuristicRelationsFromLore, parseLoreProfileResponse, extractLocalLoreSeed, applyLoreRelationsToNpc } from '../lore_profile_sync.js';
import { createWriteAudit } from '../write_audit.js';
import { auditSchemaConsistency, renderPipelineSchema } from '../schema_registry.js';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp } from '../floor_source.js';
import * as lore from '../lore_profile_sync.js';

function makeGraph() {
    const g = new LongTermEpistemicGraph();
    g.bindPersona({ name1: '萧既白', user_avatar: 'xiao.png', chat: [] });
    g.registerNpc('萧既白', '萧既白', ['帮主']);
    g.registerNpc('洛玉衡', '洛玉衡', ['玉衡']);
    g.registerNpc('血玲珑', '血玲珑', ['玲珑']);
    return g;
}

test('阶段 1A：关系语义字段(kind/polarity/keyFactIds)、世界书优先级、旧版兼容及导入导出往返', () => {
    assert.equal(normalizeRelationPolarity('HOSTILE'), 'hostile');
    assert.equal(normalizeRelationPolarity('invalid'), '');
    assert.equal(inferRelationPolarity({ kind: '死敌', stance: '冷笑' }), 'hostile');
    assert.equal(inferRelationPolarity({ kind: '情敌', stance: '暗中戒备' }), 'tense');
    assert.equal(inferRelationPolarity({ kind: '挚友', stance: '十分信赖' }), 'positive');
    assert.equal(inferRelationPolarity({ stance: '平淡' }), 'neutral');

    // Legacy shape compatibility when optional fields are absent
    const legacy = makeGraph();
    legacy.updateNpcRelation('洛玉衡', '萧既白', { stance: '戒备' }, { floor: 1, source: 'manual' });
    assert.deepEqual(
        legacy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白'],
        { stance: '戒备', trust: '', note: '', updatedAtMsg: 1 }
    );

    // Source ordering at same floor: lorebook < story < manual
    const g = makeGraph();
    g._writeRelation('洛玉衡', '萧既白', {
        kind: '旧主', stance: '克制', polarity: 'tense', note: '世界书初始定位'
    }, { floor: 0, source: 'lorebook' });
    let rel0 = g.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白'];
    assert.equal(rel0.kind, '旧主');
    assert.equal(rel0.stance, '克制');
    assert.equal(rel0.polarity, 'tense');

    g._writeRelation('洛玉衡', '萧既白', {
        stance: '口硬心软', note: '剧情中态度软化', keyFactIds: ['f_key_1']
    }, { floor: 0, source: 'story', evidence: '洛玉衡口硬心软' });
    let relStory = g.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白'];
    assert.equal(relStory.kind, '旧主', 'story update preserves lorebook kind when not overwritten');
    assert.equal(relStory.stance, '口硬心软');
    assert.deepEqual(relStory.keyFactIds, ['f_key_1']);

    g.updateNpcRelation('洛玉衡', '萧既白', { stance: '深藏关切', polarity: 'positive' }, { floor: 0, source: 'manual' });
    let relManual = g.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白'];
    assert.equal(relManual.stance, '深藏关切');
    assert.equal(relManual.polarity, 'positive');

    // Export / import roundtrip preserves kind, polarity, keyFactIds, and lorebook source
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(g.serialize());
    const relRestored = restored.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白'];
    assert.equal(relRestored.kind, '旧主');
    assert.equal(relRestored.stance, '深藏关切');
    assert.equal(relRestored.polarity, 'positive');
    assert.deepEqual(relRestored.keyFactIds, ['f_key_1']);
});

test('阶段 1B：自然正文关系双轨核验、自动绑定 relation 事实、安全红线防伪与写入审计明细', async () => {
    const g = makeGraph();
    const prose = '洛玉衡冷声笑道：“当年萧既白拿天材地宝吊着我，如今落难了，我自要好好报恩。”';
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['洛玉衡', '萧既白'] },
        facts: [{
            id: 'f1',
            category: 'relation',
            content: '洛玉衡提及当年萧既白拿天材地宝吊着她的旧账，称如今要以报恩之名带走他。',
            entities: ['洛玉衡', '萧既白']
        }],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    });

    const audit = createWriteAudit('测试建图');
    const relCount = applyNpcRelations(g, {
        prose,
        floor: 1,
        contextNpcs: ['洛玉衡', '萧既白'],
        originEvent: 'ev1',
        idMap: new Map([['f1', 'f1']]),
        audit,
        relations: [
            {
                from: '洛玉衡',
                to: '萧既白',
                kind: '旧主',
                stance: '口硬心软',
                polarity: 'tense',
                note: '念着当年旧账，嘴上冷硬却仍要报恩',
                evidence: '当年萧既白拿天材地宝吊着我，如今落难了，我自要好好报恩。',
                factId: 'f1'
            },
            // Redline: reversed direction should be rejected and logged to audit
            {
                from: '萧既白',
                to: '洛玉衡',
                stance: '信任',
                evidence: '洛玉衡信任萧既白。'
            }
        ]
    });

    assert.equal(relCount, 1);
    const rel = g.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白'];
    assert.equal(rel.kind, '旧主');
    assert.equal(rel.stance, '口硬心软');
    assert.equal(rel.polarity, 'tense');
    assert.ok(rel.keyFactIds.includes('f1'), 'bound factId must be recorded in keyFactIds');
    assert.ok(audit.rows.some(r => r.stage === '关系更新' && r.result === '已写入' && r.character.includes('洛玉衡')));
    assert.ok(audit.rows.some(r => r.stage === '关系核验' && r.result === '未写入' && r.character.includes('萧既白')));

    // Auto-binding a later category:'relation' fact onto an existing edge via applyTurnRoles
    await g.ingestEvent({
        event: { id: 'ev2', messageId: 2, participants: ['洛玉衡', '萧既白'] },
        facts: [{
            id: 'f2',
            category: 'relation',
            content: '洛玉衡在灵泉中替萧既白护住心脉，彻底放下了掌门架子。',
            entities: ['洛玉衡', '萧既白']
        }],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f2', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '萧既白', factId: 'f2', sourceType: 'WITNESS', learnedAtMsg: 2 }
        ]
    });
    applyTurnRoles(g, 2, {
        payload: {},
        normalizedFacts: [g.facts.get('f2')],
        sourceText: '洛玉衡在灵泉中替萧既白护住心脉。',
        turnEvidence: t => ({ prose: t }),
        deltaContext: ['洛玉衡', '萧既白'],
        parts: [{ text: '洛玉衡在灵泉中替萧既白护住心脉。', payload: {} }],
        idMap: new Map([['f2', 'f2']]),
        eventId: 'ev2',
        audit
    });
    const relAfter = g.getNpcRelationsAtFloor('洛玉衡', 2)['萧既白'];
    assert.ok(relAfter.keyFactIds.includes('f2'), 'new relation-category fact must auto-bind to existing edge');

    // Safety redlines: hypothetical, question, third-party speech, reversed, possessive-other, contradiction, neutral action, cross-clause secret leak
    const badCases = [
        ['如果洛玉衡深爱萧既白。', { from: '洛玉衡', to: '萧既白', stance: '深爱', evidence: '如果洛玉衡深爱萧既白。' }],
        ['洛玉衡真的喜欢萧既白吗？', { from: '洛玉衡', to: '萧既白', stance: '喜欢', evidence: '洛玉衡真的喜欢萧既白吗？' }],
        ['血玲珑冷笑道：“是吗？洛玉衡深爱萧既白。”', { from: '洛玉衡', to: '萧既白', stance: '深爱', evidence: '洛玉衡深爱萧既白。' }],
        ['萧既白一直敬重洛玉衡。', { from: '洛玉衡', to: '萧既白', stance: '敬重', evidence: '萧既白一直敬重洛玉衡。' }],
        ['洛玉衡只信任萧既白的师兄。', { from: '洛玉衡', to: '萧既白', stance: '信任', evidence: '洛玉衡只信任萧既白' }],
        ['洛玉衡早已不再信任萧既白。', { from: '洛玉衡', to: '萧既白', stance: '信任', evidence: '洛玉衡早已不再信任萧既白。' }],
        ['洛玉衡把茶杯放到萧既白面前。', { from: '洛玉衡', to: '萧既白', stance: '暗恋', evidence: '洛玉衡把茶杯放到萧既白面前。' }]
    ];
    for (const [text, badRel] of badCases) {
        const gBad = makeGraph();
        const cnt = applyNpcRelations(gBad, { prose: text, floor: 1, contextNpcs: ['洛玉衡', '萧既白', '血玲珑'], relations: [badRel] });
        assert.equal(cnt, 0, `must reject unsafe relation: ${text}`);
    }

    // Cross-clause secret leak in note must be stripped
    const gSecret = makeGraph();
    const secretProse = '洛玉衡冷眼盯住萧既白，心中对他满是戒备。暗室里血玲珑悄悄藏起了玄阴玉简。';
    const secApplied = applyNpcRelations(gSecret, {
        prose: secretProse,
        floor: 1,
        contextNpcs: ['洛玉衡', '萧既白'],
        relations: [{
            from: '洛玉衡',
            to: '萧既白',
            stance: '戒备',
            note: '血玲珑悄悄藏起了玄阴玉简所以戒备',
            evidence: '洛玉衡冷眼盯住萧既白，心中对他满是戒备。'
        }]
    });
    assert.equal(secApplied, 1);
    const cleanRel = gSecret.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白'];
    assert.equal(cleanRel.note, '', 'note leaking another NPC or secret outside quote must be stripped');
    assert.doesNotMatch(JSON.stringify(cleanRel), /玄阴玉简|血玲珑/);
});

test('阶段 1C：世界书初始关系抽取/冷启动不覆盖手改或剧情，且不凭空创建幽灵角色；提示注入带定位与已授权关联编号', async () => {
    const loreText = [
        '姓名：洛玉衡',
        '身份：昆仑剑门掌门',
        '与{{user}}的关系：旧主，表面冷淡实则护短',
        '## 人物关系',
        '- 死敌：血玲珑（正邪势不两立，针锋相对）',
        '- 师尊：玄尘子（敬重有加）',
        '## 阶段二（好感度>=80）',
        '- 与{{user}}的关系：道侣，彻底倾心'
    ].join('\n');

    const local = extractLocalLoreSeed(
        { name1: '萧既白', characters: {}, characterId: null },
        '洛玉衡',
        [],
        [{ book: 'cast', uid: '1', comment: '洛玉衡', keys: ['洛玉衡'], content: loreText }]
    );
    assert.ok(local.extracted.relations.length >= 2);
    const toProtag = local.extracted.relations.find(r => r.target === '萧既白');
    assert.equal(toProtag?.kind, '旧主');
    assert.ok(!local.extracted.relations.some(r => /道侣|倾心/.test(`${r.kind}${r.stance}${r.note}`)), 'must strip stage-gated future relation spoilers');

    const llmParsed = parseLoreProfileResponse(JSON.stringify({
        identity: '昆仑掌门',
        relations: [
            { target: '萧既白', kind: '旧主', stance: '口硬心软', polarity: 'tense', note: '受过提拔' },
            { target: '众人', kind: '陌生人', stance: '冷漠' },
            { target: '洛玉衡', kind: '自己', stance: '自信' }
        ]
    }), '洛玉衡');
    assert.equal(llmParsed.relations.length, 1);
    assert.equal(llmParsed.relations[0].target, '萧既白');

    const g = makeGraph();
    // 玄尘子 is NOT in g.npcs, so applyLoreRelationsToNpc must NOT create phantom NPC 玄尘子
    const written = applyLoreRelationsToNpc(g, '洛玉衡', local.extracted.relations, { floor: 0 });
    assert.equal(written, 2, 'should seed relations for 萧既白 and 血玲珑 only');
    assert.equal(g.npcs.has('玄尘子'), false, 'must never spawn phantom NPC from lorebook relation');
    assert.equal(g.getNpcRelationsAtFloor('洛玉衡', 0)['血玲珑'].kind, '死敌');

    // Story / manual edit must NOT be overwritten by a subsequent lorebook sync
    g.updateNpcRelation('洛玉衡', '萧既白', { stance: '暗自倾心', polarity: 'positive' }, { floor: 3, source: 'manual' });
    const reapplied = applyLoreRelationsToNpc(g, '洛玉衡', local.extracted.relations, { floor: 3 });
    assert.equal(reapplied, 0);
    assert.equal(g.getNpcRelationsAtFloor('洛玉衡', 3)['萧既白'].stance, '暗自倾心');

    // Prompt injection includes kind, stance, and verified [关联 f#], while stripping unauthorized secret fact IDs
    await g.ingestEvent({
        event: { id: 'ev_pub', messageId: 4, participants: ['洛玉衡', '萧既白'] },
        facts: [
            { id: 'f_pub', shortId: 'f4', content: '洛玉衡将暖玉扳指收在紫檀立柜的封灵盒中。', entities: ['洛玉衡', '萧既白'] },
            { id: 'f_sec', shortId: 'f5', content: '萧既白暗中藏了玄阴玉简。', entities: ['萧既白'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f_pub', sourceType: 'ACTOR', learnedAtMsg: 4 },
            { npcId: '萧既白', factId: 'f_pub', sourceType: 'WITNESS', learnedAtMsg: 4 },
            { npcId: '萧既白', factId: 'f_sec', sourceType: 'ACTOR', learnedAtMsg: 4 }
        ]
    });
    g._writeRelation('洛玉衡', '萧既白', {
        kind: '旧主', stance: '口硬心软', polarity: 'tense', note: '暗中珍藏扳指', keyFactIds: ['f_pub', 'f_sec']
    }, { floor: 4, source: 'story', evidence: '洛玉衡将暖玉扳指收在封灵盒中', originEvent: 'ev_pub' });

    const promptRels = g.getPromptRelationsAtFloor('洛玉衡', 4);
    assert.deepEqual(promptRels['萧既白'].keyFactIds, ['f_pub'], 'unauthorized secret fact f_sec must be stripped from prompt relations');

    const prompt = g.buildEpistemicPrompt({
        npcId: '洛玉衡',
        activeFacts: [],
        queryContext: { currentMsgId: 5, presentNpcs: ['洛玉衡', '萧既白'], queryText: '萧既白走近' }
    });
    assert.match(prompt, /萧既白（旧主·口硬心软：暗中珍藏扳指） \[关联 f4\]/);
    assert.doesNotMatch(prompt, /f5|玄阴玉简/);

    // Schema consistency audit still passes
    assert.equal(auditSchemaConsistency().ok, true);
    assert.doesNotThrow(() => JSON.parse(renderPipelineSchema('loreProfile')));
    assert.doesNotThrow(() => JSON.parse(renderPipelineSchema('silent', { includeQuoteIds: true })));
});

test('阶段 2：关系感知召回加权(relationBoost) + 1 槽关系锚点扩展，严格遵守知情隔离与闲聊豁免', async () => {
    const g = makeGraph();
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['洛玉衡', '萧既白'] },
        facts: [
            {
                id: 'f_old_bond',
                shortId: 'f1',
                category: 'relation',
                content: '三年前落魄时，对方在雪夜赠予昆仑冰莲助洛玉衡突破渡劫瓶颈。',
                entities: ['洛玉衡', '昆仑冰莲'],
                keywords: ['冰莲', '突破']
            },
            {
                id: 'f_secret_unauth',
                shortId: 'f2',
                category: 'reveal',
                isSecret: true,
                content: '萧既白私下在密室炼制破界符。',
                entities: ['萧既白', '破界符']
            }
        ],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f_old_bond', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '萧既白', factId: 'f_old_bond', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '萧既白', factId: 'f_secret_unauth', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    // Add 10 newer unrelated facts for 洛玉衡 so f_old_bond would otherwise fall out of topK=3
    for (let i = 2; i <= 11; i++) {
        await g.ingestEvent({
            event: { id: `ev_${i}`, messageId: i, participants: ['洛玉衡'] },
            facts: [{
                id: `f_noise_${i}`,
                shortId: `f${i + 1}`,
                category: 'plot',
                content: `洛玉衡在第${i}日巡查昆仑外山剑阵并记录灵脉波动第${i}号。`,
                entities: ['洛玉衡', '昆仑剑阵']
            }],
            epistemicGrants: [{ npcId: '洛玉衡', factId: `f_noise_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        });
    }

    // Bind BOTH f_old_bond (authorized) and f_secret_unauth (NOT authorized for 洛玉衡) to 洛玉衡 -> 萧既白
    g._writeRelation('洛玉衡', '萧既白', {
        kind: '恩人',
        stance: '暗自记挂',
        polarity: 'hostile',
        note: '心绪复杂',
        keyFactIds: ['f_old_bond', 'f_secret_unauth']
    }, { floor: 1, source: 'story' });

    // 1. When 萧既白 is present/mentioned, f_old_bond MUST receive relationBoost and enter recalled activeFacts
    const hitRes = await g.retrieveContextForNpc({
        npcId: '洛玉衡',
        queryText: '萧既白推门而入，问道：“今日外山剑阵灵脉波动可还平稳？”',
        currentMsgId: 12,
        topK: 4,
        queryContext: { presentNpcs: ['洛玉衡', '萧既白'] }
    });
    const bondFact = hitRes.activeFacts.find(f => f.factId === 'f_old_bond');
    assert.ok(bondFact, 'authorized relation anchor fact must be recalled when target is active');
    assert.ok((bondFact.scoreBreakdown?.relationBoost || 0) > 0, 'bound fact must receive positive relationBoost');
    assert.equal(hitRes.activeFacts.some(f => f.factId === 'f_secret_unauth'), false, 'unauthorized secret fact must NEVER leak via relation keyFactIds');

    // 2. When 萧既白 is neither present nor mentioned, relationBoost must be 0
    const offRes = await g.retrieveContextForNpc({
        npcId: '洛玉衡',
        queryText: '巡查昆仑外山剑阵的灵脉波动情况如何？',
        currentMsgId: 12,
        topK: 8,
        queryContext: { presentNpcs: ['洛玉衡'] }
    });
    for (const f of offRes.activeFacts) {
        assert.equal(f.scoreBreakdown?.relationBoost || 0, 0, 'inactive target must produce zero relationBoost');
    }

    // 3. Chitchat turns must NOT fire relationBoost or relationLink
    const chatRes = await g.retrieveContextForNpc({
        npcId: '洛玉衡',
        queryText: '嗯。',
        currentMsgId: 12,
        topK: 4,
        queryContext: { presentNpcs: ['洛玉衡', '萧既白'] }
    });
    assert.equal(chatRes.activeFacts.some(f => f.isRelationLink || (f.scoreBreakdown?.relationBoost || 0) > 0), false);
});

test('阶段 3 数据层：relationView 扩展字段 + inspectRelationPair 双人共知/信息差与历史回看隔离', async () => {
    const g = makeGraph();
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['洛玉衡', '萧既白'] },
        facts: [
            { id: 'f_shared', shortId: 'f1', category: 'reveal', content: '两人于昆仑内殿核对暖玉扳指去向。', entities: ['洛玉衡', '萧既白'] },
            { id: 'f_a_sec', shortId: 'f2', category: 'reveal', isSecret: true, content: '洛玉衡暗中收藏了萧既白旧发带。', entities: ['洛玉衡'] },
            { id: 'f_b_sec', shortId: 'f3', category: 'state', isSecret: true, content: '萧既白已悄然恢复一成内息。', entities: ['萧既白'] }
        ],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f_shared', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '萧既白', factId: 'f_shared', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: '洛玉衡', factId: 'f_a_sec', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '萧既白', factId: 'f_b_sec', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    await g.ingestEvent({
        event: { id: 'ev3', messageId: 3, participants: ['洛玉衡', '萧既白'] },
        facts: [
            { id: 'f_future', shortId: 'f4', category: 'relation', content: '两人在灵泉冰释前嫌。', entities: ['洛玉衡', '萧既白'] }
        ],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'f_future', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '萧既白', factId: 'f_future', sourceType: 'ACTOR', learnedAtMsg: 3 }
        ]
    });
    g._writeRelation('洛玉衡', '萧既白', {
        kind: '旧主', stance: '口硬心软', polarity: 'tense', note: '心有牵挂', keyFactIds: ['f_shared', 'f_future']
    }, { floor: 3, source: 'story' });

    const view = relationView(g, { chatId: 'c1', maxFloor: 3, asOf: null, stamp: 's1' });
    const edge = view.relations.find(r => r.from === '洛玉衡' && r.to === '萧既白');
    assert.equal(edge.kind, '旧主');
    assert.equal(edge.polarity, 'tense');
    assert.deepEqual(edge.keyFactIds, ['f_shared', 'f_future']);
    assert.equal(edge.source, 'story');

    const pairLive = inspectRelationPair(g, '洛玉衡', '萧既白', null);
    assert.equal(pairLive.sharedTotal, 2);
    assert.equal(pairLive.keyFacts.length, 2);
    assert.equal(pairLive.infoGap.aOnlyCount, 1);
    assert.equal(pairLive.infoGap.aOnlySecretCount, 1);
    assert.equal(pairLive.infoGap.bOnlyCount, 1);
    assert.equal(pairLive.infoGap.bOnlySecretCount, 1);

    // Historical snapshot asOf=1 must exclude floor-3 fact f_future
    const pairAt1 = inspectRelationPair(g, '洛玉衡', '萧既白', 1);
    assert.equal(pairAt1.sharedTotal, 1);
    assert.equal(pairAt1.sharedFacts.some(f => f.factId === 'f_future'), false);
    assert.equal(pairAt1.keyFacts.some(f => f.factId === 'f_future'), false);
});

test('阶段 4A：智能补缺旧档关系补漏（0 待补楼层）+ 世界书散文补抽 + 本地 keyFactIds 回溯 + 幂等防重跑', async () => {
    const protag = '萧既白', luo = '洛玉衡', xue = '血玲珑';
    const storyLine1 = '洛玉衡冷声笑道：“当年萧既白拿天材地宝吊着我，如今落难了，我自要好好报恩。”';
    const neutralLine3 = '洛玉衡和萧既白在院子里静静喝了一杯清茶。';
    const chat = [
        { is_user: true, name: protag, mes: '继续。', swipe_id: 0, force_avatar: '/thumbnail?type=persona&file=xiao.png' },
        { is_user: false, name: '修仙录', mes: `<ta_zh>${storyLine1}</ta_zh>`, swipe_id: 0 },
        { is_user: true, name: protag, mes: '喝茶。', swipe_id: 0, force_avatar: '/thumbnail?type=persona&file=xiao.png' },
        { is_user: false, name: '修仙录', mes: `<ta_zh>${neutralLine3}</ta_zh>`, swipe_id: 0 }
    ];
    const book = {
        entries: {
            0: {
                comment: xue,
                key: [xue],
                content: [
                    '姓名：血玲珑',
                    '身份：魔教妖女',
                    '血玲珑与洛玉衡正邪势不两立，两人历来针锋相对，视彼此为宿敌。',
                    '## 阶段二（好感度>=80）',
                    '未来血玲珑会与洛玉衡结为盟友。'
                ].join('\n')
            }
        }
    };
    const { ctx, graph: g, idxSandbox: e, wandActions: ui } = await bootHarness({ chatId: 'rel-backfill-qa', chat });
    Object.assign(ctx, {
        name1: protag,
        name2: '修仙录',
        user_avatar: 'xiao.png',
        characterId: 0,
        characters: [{ name: '修仙录', data: { extensions: { world: '仙侠设定' } } }],
        async saveMetadata() {},
        async saveChat() {},
        async loadWorldInfo() { return book; }
    });
    Object.assign(e.getSettings(), {
        includeTags: 'ta_zh',
        enabled: true,
        autoSeedProfileFromLore: true,
        autoJudgeRecall: false,
        autoHideCoveredFloors: false,
        realtimeBuildMode: 'silent',
        summaryApi: { mode: 'profile', profileId: 'graph' },
        analysisApi: { mode: 'profile', profileId: 'analysis' },
        vectorApi: { mode: 'disabled' }
    });

    // Simulate a pre-3.1.5 old save: all floors already covered, NO relationReviewStamp, NO category on f1
    g.bindPersona({ name1: protag, user_avatar: 'xiao.png', chat });
    g.registerNpc(luo);
    g.registerNpc(xue);
    const stamp1 = floorStamp(chat[1]);
    const stamp3 = floorStamp(chat[3]);
    await g.ingestEvent({
        event: {
            id: 'evt_old_1',
            messageId: 1,
            participants: [luo, xue, protag],
            floorStamp: stamp1,
            swipe: 0,
            coverageComplete: true
        },
        facts: [
            { id: 'f_old_1', shortId: 'f1', content: '洛玉衡提及当年萧既白拿天材地宝吊着她的旧账，称如今要报恩。', entities: [luo, protag] },
            { id: 'f_old_xue', shortId: 'f2', content: '血玲珑曾出手救下萧既白并与他立约。', entities: [xue, protag] },
            { id: 'f_secret_unauth', shortId: 'f3', isSecret: true, content: '血玲珑暗中谋划背叛萧既白。', entities: [xue, protag] }
        ],
        epistemicGrants: [
            { npcId: luo, factId: 'f_old_1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: protag, factId: 'f_old_1', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: xue, factId: 'f_old_xue', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: protag, factId: 'f_old_xue', sourceType: 'WITNESS', learnedAtMsg: 1 },
            // Known only by luo, NOT by xue — local retro-bind for xue->protag must NOT touch it
            { npcId: luo, factId: 'f_secret_unauth', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    assert.ok(g.knowledgeEdges.get(xue)?.has('f_old_xue'), 'precondition: xue holds f_old_xue');
    await g.ingestEvent({
        event: {
            id: 'evt_old_3',
            messageId: 3,
            participants: [luo, protag],
            floorStamp: stamp3,
            swipe: 0,
            noNewFacts: true,
            coverageComplete: true
        }
    });
    Object.assign(g.events.get('evt_old_1'), { coverageComplete: true, coveredPairFloors: [0, 1] });
    Object.assign(g.events.get('evt_old_3'), { metadataOnly: true, noNewFacts: true, coverageComplete: true, coveredPairFloors: [] });
    g.coveredFloors.set(0, floorStamp(chat[0]));
    g.coveredFloors.set(1, stamp1);
    g.coveredFloors.set(2, floorStamp(chat[2]));
    g.coveredFloors.set(3, stamp3);
    // Existing pre-3.1.5 edge with no keyFactIds yet
    g.updateNpcRelation(xue, protag, { stance: '护短' }, { floor: 1, source: 'story' });

    const relCalls = [];
    Object.assign(e, lore, {
        LongTermEpistemicGraph,
        structuredClone,
        clearTimeout,
        refreshMemoryPanel() {},
        async generateSummary(cfg, req) {
            if (req.systemPrompt.includes('HARO_PROFILE_REVIEW')) {
                return JSON.stringify({ profilePatches: [] });
            }
            if (req.systemPrompt.includes('HARO_RELATION_REVIEW')) {
                relCalls.push(req);
                const blocks = req.prompt.split(/\n\nSOURCE \d+\n|^SOURCE \d+\n/).filter(Boolean).map(s => JSON.parse(s));
                const items = blocks.map((src, source) => {
                    if (src.kind === 'story' && src.floor === 1) {
                        return {
                            source,
                            relations: [
                                {
                                    from: luo,
                                    to: protag,
                                    kind: '旧主',
                                    stance: '口硬心软',
                                    polarity: 'tense',
                                    note: '念着当年旧账，嘴上冷硬却仍要报恩',
                                    evidence: '当年萧既白拿天材地宝吊着我，如今落难了，我自要好好报恩。',
                                    factId: 'f1'
                                },
                                // Hallucinated reversed edge must be rejected by verifyRelationClaimDetailed
                                {
                                    from: protag,
                                    to: luo,
                                    stance: '仇恨',
                                    evidence: '萧既白恨透了洛玉衡。'
                                }
                            ]
                        };
                    }
                    if (src.kind === 'lore' && src.owner === xue) {
                        return {
                            source,
                            relations: [
                                {
                                    from: xue,
                                    to: luo,
                                    kind: '宿敌',
                                    stance: '针锋相对',
                                    polarity: 'hostile',
                                    note: '正邪势不两立',
                                    evidence: '血玲珑与洛玉衡正邪势不两立，两人历来针锋相对'
                                },
                                // Stage-gated future spoiler must be rejected (stripped from loreText & blocked)
                                {
                                    from: xue,
                                    to: luo,
                                    kind: '盟友',
                                    stance: '友善',
                                    evidence: '未来血玲珑会与洛玉衡结为盟友。'
                                }
                            ]
                        };
                    }
                    return { source, relations: [] };
                });
                return JSON.stringify({ items });
            }
            throw Error('不应该重新提取已覆盖楼层: ' + req.systemPrompt.slice(0, 60));
        }
    });

    const first = await ui.start('gap');
    assert.equal(first.succeeded, true);
    assert.equal(relCalls.length, 1, 'should invoke HARO_RELATION_REVIEW exactly once');
    assert.doesNotMatch(relCalls[0].prompt, /喝了一杯清茶/, 'neutral floor 3 must be skipped by deterministic pre-filter');
    assert.doesNotMatch(relCalls[0].prompt, /结为盟友/, 'stage-gated future lore section must be stripped');

    // Verify story catch-up relation + keyFactIds + rejected hallucination
    const luoToProtag = g.getNpcRelationsAtFloor(luo, Infinity)[protag];
    assert.equal(luoToProtag?.kind, '旧主');
    assert.equal(luoToProtag?.stance, '口硬心软');
    assert.equal(luoToProtag?.polarity, 'tense');
    assert.ok(luoToProtag?.keyFactIds?.includes('f_old_1'), 'caught-up story relation should bind f_old_1');
    assert.equal(g.getNpcRelationsAtFloor(protag, Infinity)[luo], undefined, 'hallucinated reversed edge must be rejected');

    // Verify lorebook prose relation catch-up at floor 0
    const xueToLuo = g.getNpcRelationsAtFloor(xue, 0)[luo];
    assert.equal(xueToLuo?.kind, '宿敌');
    assert.equal(xueToLuo?.stance, '针锋相对');
    assert.equal(xueToLuo?.polarity, 'hostile');
    assert.equal(g.npcs.get(xue).relations[luo].revisions[0].source, 'lorebook');

    // Verify zero-API local retroBindRelationKeyFacts bound f_old_xue (authorized) and skipped f_secret_unauth
    const xueToProtag = g.getNpcRelationsAtFloor(xue, Infinity)[protag];
    assert.ok(xueToProtag?.keyFactIds?.includes('f_old_xue'), 'existing edge should locally retro-bind authorized relational fact');
    assert.equal(xueToProtag?.keyFactIds?.includes('f_secret_unauth'), false, 'must never bind unauthorized secret fact');

    // Roundtrip serialize/deserialize + second smart backfill run MUST be 100% idempotent (0 extra LLM calls)
    g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    const second = await ui.start('gap');
    assert.equal(second.succeeded, true);
    assert.equal(relCalls.length, 1, 'second smart backfill run must trigger 0 redundant relation LLM calls');
});

test('阶段 4B：重抽(Swipe)/编辑/中段删楼/末尾截断/回填撤销的关系回退与世界书底图保护', async () => {
    const g = makeGraph();
    // Floor 0 static worldbook baseline
    assert.equal(applyLoreRelationsToNpc(g, '洛玉衡', [
        { target: '萧既白', kind: '旧主', stance: '克制', polarity: 'tense' }
    ], { floor: 4 }), 1);
    assert.equal(g.npcs.get('洛玉衡').relations['萧既白'].revisions[0].floor, 0, 'static lorebook relation anchors at floor 0');

    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['洛玉衡', '萧既白'] },
        facts: [{ id: 'f1', category: 'relation', content: '洛玉衡在殿内向萧既白表露心迹。', entities: ['洛玉衡', '萧既白'] }],
        epistemicGrants: [{ npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    });
    await g.ingestEvent({
        event: { id: 'ev3', messageId: 3, participants: ['洛玉衡', '萧既白'] },
        facts: [{ id: 'f3', category: 'relation', content: '洛玉衡与萧既白在灵泉定下盟约。', entities: ['洛玉衡', '萧既白'] }],
        epistemicGrants: [{ npcId: '洛玉衡', factId: 'f3', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    });

    // Story relation at floor 1 (carrying originEvent + keyFactIds) and floor 3
    g._writeRelation('洛玉衡', '萧既白', {
        stance: '口硬心软', keyFactIds: ['f1'], evidenceFactId: 'f1'
    }, { floor: 1, source: 'story', originEvent: 'ev1', evidence: '洛玉衡在殿内向萧既白表露心迹。' });
    g.updateNpcRelation('洛玉衡', '萧既白', { note: '作者手注' }, { floor: 1, source: 'manual' });
    g._writeRelation('洛玉衡', '萧既白', {
        stance: '彻底信赖', polarity: 'positive', keyFactIds: ['f3'], evidenceFactId: 'f3'
    }, { floor: 3, source: 'story', originEvent: 'ev3', evidence: '洛玉衡与萧既白在灵泉定下盟约。' });

    // 1) Opening floor 0 swipe must preserve floor-0 lorebook baseline
    g.switchSwipeBranch(0, 0, 1);
    assert.equal(g.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白']?.kind, '旧主', 'lorebook baseline must survive floor-0 swipe');

    // 2) Floor 1 swipe rolls back floor-1 story & manual, preserves lorebook & floor 3, and restores deep-cloned keyFactIds when swiped back
    g.switchSwipeBranch(1, 0, 1);
    assert.equal(g.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.stance, '克制', 'swiping floor 1 falls back to floor-0 lorebook baseline');
    assert.equal(g.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.note, '');
    assert.equal(g.switchSwipeBranch(1, 1, 0), true);
    const restored1 = g.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白'];
    assert.equal(restored1.stance, '口硬心软');
    assert.equal(restored1.note, '作者手注');
    assert.deepEqual(restored1.keyFactIds, ['f1']);

    // 3) Same-floor edit preserves manual and lorebook while clearing story revision
    const editCopy = new LongTermEpistemicGraph();
    editCopy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    editCopy.rollbackFloor(1, { keepManualRelations: true });
    assert.equal(editCopy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.kind, '旧主');
    assert.equal(editCopy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.stance, '克制');
    assert.equal(editCopy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.note, '作者手注');

    // 4) Backfill/event invalidation (retractProfileSources) retracts relations tied to ev1 while keeping lorebook & manual
    const retractCopy = new LongTermEpistemicGraph();
    retractCopy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    retractCopy.retractProfileSources(new Set(['ev1']));
    assert.equal(retractCopy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.stance, '克制');
    assert.equal(retractCopy.getNpcRelationsAtFloor('洛玉衡', 1)['萧既白']?.note, '作者手注');

    // 5) Middle floor delete (floor 1) removes floor-1 story/manual, shifts floor 3 -> floor 2, prunes f1 from surviving keyFactIds, keeps lorebook
    const delCopy = new LongTermEpistemicGraph();
    delCopy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    delCopy.shiftFloorsAfterDelete(1);
    assert.equal(delCopy.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白']?.kind, '旧主');
    const shifted = delCopy.getNpcRelationsAtFloor('洛玉衡', 2)['萧既白'];
    assert.equal(shifted?.stance, '彻底信赖');
    assert.equal(shifted?.updatedAtMsg, 2, 'floor-3 revision must shift to floor 2 after deleting floor 1');
    assert.equal(shifted?.keyFactIds?.includes('f1'), false, 'deleted floor-1 fact must be pruned from surviving keyFactIds');
    assert.deepEqual(shifted?.keyFactIds, ['f3']);
    // Deleting floor 0 still preserves floor-0 lorebook baseline
    delCopy.shiftFloorsAfterDelete(0);
    assert.equal(delCopy.getNpcRelationsAtFloor('洛玉衡', 0)['萧既白']?.kind, '旧主');

    // 6) Tail truncation: minFloor=2 keeps floor-0 lorebook + floor-1 story; minFloor=0 clears all
    const truncCopy = new LongTermEpistemicGraph();
    truncCopy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    truncCopy.truncateFromFloor(2);
    assert.equal(truncCopy.getNpcRelationsAtFloor('洛玉衡', Infinity)['萧既白']?.stance, '口硬心软');
    assert.deepEqual(truncCopy.getNpcRelationsAtFloor('洛玉衡', Infinity)['萧既白']?.keyFactIds, ['f1']);
    truncCopy.truncateFromFloor(0);
    assert.equal(truncCopy.getNpcRelationsAtFloor('洛玉衡', Infinity)['萧既白'], undefined);
});

