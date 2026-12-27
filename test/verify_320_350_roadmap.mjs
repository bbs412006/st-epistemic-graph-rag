import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { runPlaythroughEvaluation, formatPlaythroughReportMarkdown } from '../tools/eval_playthrough.mjs';

test('方向一：角色状态与连续性引擎（稳定设定 vs 动态状态、当前所在/情绪/穿戴/职务/伤势与历史楼层回放）', async () => {
    const g = new LongTermEpistemicGraph();
    const npc = '沈星';
    g.registerNpc(npc);

    g.updateNpcProfile(npc, {
        appearance: '天生银发、灰瞳',
        role: '船匠',
        publicTraits: '沉稳细致'
    }, { source: 'lorebook', floor: 0, recordRevision: true });

    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, location: '北港老船厂', timestamp: '第1天上午', participants: [npc] },
        facts: [{ id: 'f1', content: '沈星在北港老船厂检修帆船。', entities: [npc, '北港老船厂'] }],
        epistemicGrants: [{ npcId: npc, factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    g.updateNpcProfile(npc, {
        appearance: '白衬衫、黑色长裙',
        role: '船厂主任',
        health: '左臂受伤',
        status: '紧张戒备'
    }, {
        source: 'story',
        floor: 2,
        recordRevision: true,
        proofs: {
            appearance: { quote: '沈星换上了白衬衫、黑色长裙。' },
            role: { quote: '沈星正式接任船厂主任。' },
            health: { quote: '沈星左臂受伤。' },
            status: { quote: '沈星当下情绪紧张戒备。' }
        }
    });

    await g.ingestEvent({
        event: { id: 'e5', messageId: 5, location: '雾港茶馆', timestamp: '第2天下午', participants: [npc] },
        facts: [{ id: 'f5', content: '沈星抵达雾港茶馆会客。', entities: [npc, '雾港茶馆'] }],
        epistemicGrants: [{ npcId: npc, factId: 'f5', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    }, { skipEmbedding: true });

    // Secret-only event at floor 6 MUST NOT leak its secret location into public continuity state
    await g.ingestEvent({
        event: { id: 'e6', messageId: 6, location: '绝密地下金库', timestamp: '第2天夜里', participants: [npc] },
        facts: [{ id: 'f6', content: '沈星暗中潜入绝密地下金库。', entities: [npc], isSecret: true }],
        epistemicGrants: [{ npcId: npc, factId: 'f6', sourceType: 'ACTOR', learnedAtMsg: 6 }]
    }, { skipEmbedding: true });

    g.updateNpcProfile(npc, { health: '左臂已痊愈' }, {
        source: 'story',
        floor: 8,
        recordRevision: true,
        proofs: { health: { quote: '沈星左臂已痊愈。' } }
    });

    const stateF8 = g.getCharacterContinuity(npc, 8);
    assert.equal(stateF8.stable.appearance?.value, '天生银发、灰瞳');
    assert.equal(stateF8.stable.role?.value, '船匠');
    assert.equal(stateF8.dynamic.outfit?.value, '白衬衫、黑色长裙');
    assert.equal(stateF8.dynamic.office?.value, '船厂主任');
    assert.equal(stateF8.dynamic.mood?.value, '紧张戒备');
    assert.equal(stateF8.dynamic.location?.value, '雾港茶馆', '最新非秘密在场地点应更新为雾港茶馆且不泄露秘密金库');
    assert.equal(stateF8.dynamic.health?.value, '左臂已痊愈');
    assert.equal(stateF8.dynamic.health?.previousValue, '左臂受伤', '动态变更必须保留上一状态来源');

    // Prompt text matches UI continuity projection identically
    const promptF8 = g.formatNpcProfileText(npc, { maxFloor: 8 }).publicText;
    assert.match(promptF8, /固有外貌：天生银发、灰瞳/);
    assert.match(promptF8, /当前穿戴：白衬衫、黑色长裙/);
    assert.match(promptF8, /职业：船匠/);
    assert.match(promptF8, /职务：船厂主任/);
    assert.match(promptF8, /当前所在：雾港茶馆/);
    assert.match(promptF8, /当下情绪：紧张戒备/);
    assert.match(promptF8, /伤势：左臂已痊愈/);
    assert.doesNotMatch(promptF8, /绝密地下金库|左臂受伤/);

    // Historical floor replay at floor 3 sees old location & old injury
    const stateF3 = g.getCharacterContinuity(npc, 3);
    assert.equal(stateF3.dynamic.location?.value, '北港老船厂');
    assert.equal(stateF3.dynamic.health?.value, '左臂受伤');
});

test('方向二：五态记忆自动纠错与自愈（命中作用域、过期自动关联替代、冗余自动合并、漏召回归因、人工保护与一键撤销）', async () => {
    const g = new LongTermEpistemicGraph();
    const npc = '沈星';
    g.registerNpc(npc);

    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, location: '码头仓库', participants: [npc] },
        facts: [
            { id: 'f_old_state', shortId: 'f1', content: '北闸大门目前处于上锁封锁状态。', entities: ['北闸大门'] },
            { id: 'f_dup_short', shortId: 'f2', content: '码头东侧堆着三箱旧缆绳。', entities: ['码头', '旧缆绳'] },
            { id: 'f_dup_rich', shortId: 'f3', content: '码头东侧堆着三箱旧缆绳，箱底印着北港船厂编号。', entities: ['码头', '旧缆绳', '北港船厂'] },
            { id: 'f_scene_hit', shortId: 'f4', content: '码头仓库角落放着一盏煤油灯。', entities: ['码头仓库', '煤油灯'] },
            { id: 'f_ungranted', shortId: 'f5', content: '北港海关昨夜查扣了走私铜锭。', entities: ['北港海关', '走私铜锭'] }
        ],
        epistemicGrants: [
            { npcId: npc, factId: 'f_old_state', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npc, factId: 'f_dup_short', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npc, factId: 'f_dup_rich', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: npc, factId: 'f_scene_hit', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    await g.ingestEvent({
        event: { id: 'e5', messageId: 5, location: '北闸', participants: [npc] },
        facts: [
            { id: 'f_new_state', shortId: 'f6', content: '北闸大门已经解除上锁封锁状态，改由铜钥匙彻底打开。', entities: ['北闸大门', '铜钥匙'] }
        ],
        epistemicGrants: [
            { npcId: npc, factId: 'f_new_state', sourceType: 'ACTOR', learnedAtMsg: 5 }
        ]
    }, { skipEmbedding: true });

    // 1) Stale auto-linking -> automatically links f_old_state -> f_new_state reversibly
    const staleRes = g.autoHealStaleMemories([{ npcId: npc, factId: 'f_old_state', reason: '大门已开' }], { flagFloor: 6 });
    assert.equal(staleRes.linked, 1);
    assert.equal(g.facts.get('f_old_state').supersededBy, 'f_new_state');
    assert.equal(g.facts.get('f_new_state').supersedesFactId, 'f_old_state');

    // 2) Noise duplicate auto-merging -> f_dup_short merged into richer f_dup_rich & exits routine recall
    const noiseRes = g.autoHealNoiseDuplicates([{ npcId: npc, factId: 'f_dup_short', reason: '重复细节' }], { flagFloor: 6 });
    assert.equal(noiseRes.merged, 1);
    assert.equal(g.knowledgeEdges.get(npc).get('f_dup_short').mergedInto, 'f_dup_rich');
    const recallAfterMerge = await g.retrieveContextForNpc({ npcId: npc, queryText: '旧缆绳在哪？', currentMsgId: 6, topK: 5 });
    assert.equal(recallAfterMerge.activeFacts.some(f => f.factId === 'f_dup_short'), false, '已合并的冗余副本应退出常规召回');
    assert.equal(recallAfterMerge.activeFacts.some(f => f.factId === 'f_dup_rich'), true, '更完整的主记忆必须保留在召回中');

    // 3) Unified serialization + undo restores BOTH stale_link and noise_merge cleanly
    for (const snap of [g.serialize(), stripEmbeddingsFromSerialized(g.serialize())]) {
        const gReload = new LongTermEpistemicGraph();
        gReload.deserialize(JSON.parse(JSON.stringify(snap)));
        const list = gReload.listAutoLeakCorrections(npc);
        assert.equal(list.length, 2);
        assert.ok(list.some(r => r.kind === 'stale_link' && r.factId === 'f_old_state'));
        assert.ok(list.some(r => r.kind === 'noise_merge' && r.factId === 'f_dup_short'));

        assert.equal(gReload.undoAutoLeakCorrection(npc, 'f_old_state').ok, true);
        assert.equal(gReload.facts.get('f_old_state').supersededBy, undefined);
        assert.equal(gReload.undoAutoLeakCorrection(npc, 'f_dup_short').ok, true);
        assert.equal(gReload.knowledgeEdges.get(npc).get('f_dup_short').mergedInto, undefined);
    }

    // 4) Scene-scoped vs global hit boost difference
    g.knowledgeEdges.get(npc).get('f_scene_hit').hitCount = 2;
    g.knowledgeEdges.get(npc).get('f_scene_hit').hitScope = 'scene';
    const inSameScene = await g.retrieveContextForNpc({
        npcId: npc, queryText: '看看角落', currentMsgId: 6, topK: 5,
        queryContext: { currentLocation: '码头仓库' }
    });
    const inOtherScene = await g.retrieveContextForNpc({
        npcId: npc, queryText: '看看角落', currentMsgId: 6, topK: 5,
        queryContext: { currentLocation: '城南茶馆' }
    });
    const hbSame = inSameScene.activeFacts.find(f => f.factId === 'f_scene_hit')?.scoreBreakdown?.hitBoost || 0;
    const hbOther = inOtherScene.activeFacts.find(f => f.factId === 'f_scene_hit')?.scoreBreakdown?.hitBoost || 0;
    assert.ok(hbSame > hbOther, `场景局部命中在同场景增益(${hbSame})应高于跨场景(${hbOther})`);

    // 5) Miss diagnosis separates retrieval_miss from extraction/grant_miss
    const diag = g.diagnoseMissedRecall({
        floor: 6,
        speaker: npc,
        isSceneMode: false,
        aiEval: {
            missedCandidates: [
                { npcId: npc, factId: 'f_new_state', triggers: ['开闸'] },
                { npcId: npc, factId: 'f_ungranted', reason: '在场却未授权' }
            ]
        }
    }, '沈星提到了北港海关昨夜查扣走私铜锭一事。');
    assert.equal(diag.retrievalMisses.length, 1);
    assert.equal(diag.retrievalMisses[0].factId, 'f_new_state');
    assert.ok(diag.extractionMisses.some(m => m.factId === 'f_ungranted' && m.kind === 'grant_miss'));
});

test('方向三：人物认知演变与信息差深化（多阶段认知演变、改观依据、未解疑问与零全知秘密未透露）', async () => {
    const g = new LongTermEpistemicGraph();
    const shen = '沈星';
    const gu = '顾远';
    const lin = '林舟';
    for (const id of [shen, gu, lin]) g.registerNpc(id);

    await g.ingestEvent({
        event: { id: 'e10', messageId: 10, participants: [shen, gu] },
        facts: [{ id: 'f_merchant', shortId: 'f1', content: '林舟只是普通商人。', entities: [lin, '普通商人'] }],
        epistemicGrants: [
            { npcId: gu, factId: 'f_merchant', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: shen, factId: 'f_merchant', sourceType: 'RUMOR_FALSE', sourceNpc: gu, distortedContent: '林舟只是普通商人', learnedAtMsg: 10 }
        ]
    }, { skipEmbedding: true });

    await g.ingestEvent({
        event: { id: 'e25', messageId: 25, participants: [shen, lin] },
        facts: [{ id: 'f_token', shortId: 'f2', content: '沈星发现林舟拥有皇室玄铁令牌。', entities: [shen, lin, '玄铁令牌'], isSecret: true }],
        epistemicGrants: [
            { npcId: shen, factId: 'f_token', sourceType: 'WITNESS', learnedAtMsg: 25 },
            { npcId: lin, factId: 'f_token', sourceType: 'ACTOR', learnedAtMsg: 25 }
        ]
    }, { skipEmbedding: true });

    await g.ingestEvent({
        event: { id: 'e38', messageId: 38, participants: [shen] },
        facts: [{ id: 'f_suspect', shortId: 'f3', content: '林舟疑似与皇室有关。', entities: [lin, '皇室'], supersedesFactId: 'f_merchant', isSecret: true }],
        epistemicGrants: [
            { npcId: shen, factId: 'f_suspect', sourceType: 'INFERRED', distortedContent: '林舟可能与皇室有关', basisFactIds: ['f_token'], learnedAtMsg: 38 }
        ]
    }, { skipEmbedding: true });

    await g.ingestEvent({
        event: { id: 'e80', messageId: 80, participants: [shen, lin] },
        facts: [{ id: 'f_confirm', shortId: 'f4', content: '沈星亲眼确认林舟真实身份是皇子。', entities: [shen, lin, '皇子'], supersedesFactId: 'f_suspect', isSecret: true }],
        epistemicGrants: [
            { npcId: shen, factId: 'f_confirm', sourceType: 'WITNESS', learnedAtMsg: 80 },
            { npcId: lin, factId: 'f_confirm', sourceType: 'ACTOR', learnedAtMsg: 80 }
        ]
    }, { skipEmbedding: true });

    // Multi-stage evolution arc at floor 80
    const arc80 = g.getEpistemicEvolution(shen, 'f_confirm', 80);
    assert.equal(arc80.hasEvolution, true);
    assert.ok(arc80.priorMisconceptions.some(m => m.text.includes('普通商人')));
    assert.ok(arc80.priorMisconceptions.some(m => m.text.includes('皇室有关')));
    assert.ok(arc80.basisClues.some(c => c.factId === 'f_token'));
    assert.match(arc80.promptNote, /认知演变/);

    // At floor 38 (before floor 80 confirmation), Shen only sees hypothesis + open question, ZERO future leak!
    const arc38 = g.getEpistemicEvolution(shen, 'f_suspect', 38);
    assert.equal(arc38.currentBelief.sourceType, 'INFERRED');
    assert.ok(arc38.openQuestions.length > 0);
    assert.doesNotMatch(JSON.stringify(arc38), /皇子/);

    // Prompt injection includes evolution note + open doubts + Rule 4 zero-omniscience secret non-disclosure
    // Add secret about Gu Yuan that Shen witnessed without Gu Yuan
    await g.ingestEvent({
        event: { id: 'e82', messageId: 82, participants: [shen] },
        facts: [{ id: 'f_secret_gu', shortId: 'f5', content: '沈星暗中查出顾远藏匿了假账本。', entities: [shen, gu, '假账本'], isSecret: true }],
        epistemicGrants: [{ npcId: shen, factId: 'f_secret_gu', sourceType: 'ACTOR', learnedAtMsg: 82 }]
    }, { skipEmbedding: true });

    const rBefore = await g.retrieveContextForNpc({
        npcId: shen, queryText: '顾远的假账本和林舟身份', currentMsgId: 85, topK: 6,
        queryContext: { presentNpcs: [shen, gu] }
    });
    const pBefore = g.buildEpistemicPrompt({
        npcId: shen, activeFacts: rBefore.activeFacts, coreFacts: rBefore.coreFacts,
        queryContext: { currentMsgId: 85, queryText: '顾远的假账本和林舟身份', presentNpcs: [shen, gu] }
    });
    assert.match(pBefore, /认知演变/);
    assert.match(pBefore, /你尚未向顾远透露此事/);

    // Zero-omniscience proof: even if Gu secretly learns f_secret_gu behind Shen's back, Shen's awareness MUST stay identical!
    g.knowledgeEdges.get(gu).set('f_secret_gu', { factId: 'f_secret_gu', sourceType: 'WITNESS', sourceNpc: null, learnedAtMsg: 84, confidence: 1 });
    const rAfter = await g.retrieveContextForNpc({
        npcId: shen, queryText: '顾远的假账本和林舟身份', currentMsgId: 85, topK: 6,
        queryContext: { presentNpcs: [shen, gu] }
    });
    const tomBefore = rBefore.activeFacts.find(f => f.factId === 'f_secret_gu')?.secondOrderAware;
    const tomAfter = rAfter.activeFacts.find(f => f.factId === 'f_secret_gu')?.secondOrderAware;
    assert.deepEqual(tomAfter, tomBefore, '二阶未透露提示绝不可窥探对方秘密知情边（零全知原则）');
});

test('方向四：四层长期记忆体系与可逆自动精简（含主角防误杀、一键恢复、导出导入与楼层回滚）', async () => {
    const g = new LongTermEpistemicGraph();
    const protag = '林舟';
    const shen = '沈星';
    g.bindPersona({ name1: protag });
    g.registerNpc(shen);

    // Core, long-term, episodic, and transient memories
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: [protag, shen] },
        facts: [
            { id: 'f_core', content: '林舟立誓守护雾港秘钥。', entities: [protag, '雾港秘钥'], isCore: true, importance: 5 },
            { id: 'f_long', content: '沈星左臂受伤。', entities: [shen, '左臂'], state: { entity: shen, field: '伤势', value: '左臂受伤' }, importance: 3 },
            { id: 'f_protag_recent', content: '林舟在码头喝了口茶。', entities: [], importance: 1 },
            { id: 'f_ambient_old', content: '微风吹过走廊，茶水微凉。', entities: [], importance: 1 }
        ],
        epistemicGrants: [
            { npcId: protag, factId: 'f_core', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: shen, factId: 'f_core', sourceType: 'WITNESS', learnedAtMsg: 1 },
            { npcId: shen, factId: 'f_long', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: protag, factId: 'f_protag_recent', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: shen, factId: 'f_ambient_old', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    assert.equal(g.classifyMemoryTier('f_core'), 'core');
    assert.equal(g.classifyMemoryTier('f_long'), 'long_term');
    assert.equal(g.classifyMemoryTier('f_ambient_old'), 'transient');

    // Compact at floor 21 (age = 20 >= 18): f_ambient_old compacts, while protagonist memory (needs age >= 24) and core/long_term stay protected!
    const compact = g.compactTransientMemories({ currentFloor: 21, minAgeFloors: 18, force: true });
    assert.equal(compact.compacted, 1);
    assert.ok(g.facts.get('f_ambient_old').compacted, '老化纯环境临时记忆应进入可逆精简');
    assert.equal(g.facts.get('f_protag_recent').compacted, undefined, '主角记忆在更保守老化窗口内绝不可误精简');
    assert.equal(g.facts.get('f_core').compacted, undefined);
    assert.equal(g.facts.get('f_long').compacted, undefined);

    // Compacted fact exits routine recall while original fact stays preserved
    const recNormal = await g.retrieveContextForNpc({ npcId: shen, queryText: '微风走廊茶水', currentMsgId: 22, topK: 5 });
    assert.equal(recNormal.activeFacts.some(f => f.factId === 'f_ambient_old'), false);
    const recWithCompacted = await g.retrieveContextForNpc({
        npcId: shen, queryText: '微风走廊茶水', currentMsgId: 22, topK: 5,
        recallOptions: { includeCompacted: true }
    });
    assert.equal(recWithCompacted.activeFacts.some(f => f.factId === 'f_ambient_old'), true);

    // Portable export/import preserves compacted & manual memoryTier
    g.setFactMemoryTier('f_long', 'long_term');
    const exported = exportGraphJson(g);
    const gImport = new LongTermEpistemicGraph();
    await importGraphJson(exported, gImport);
    assert.ok(gImport.facts.get('f_ambient_old').compacted);
    assert.equal(gImport.facts.get('f_long').memoryTier, 'long_term');

    // Restore single compacted memory & rollback floor 21
    assert.equal(gImport.restoreCompactedMemory('f_ambient_old'), true);
    assert.equal(gImport.facts.get('f_ambient_old').compacted, undefined);
    g.rollbackFloor(21);
    assert.equal(g.facts.get('f_ambient_old').compacted, undefined, '回滚触发精简的楼层应自动唤醒精简记录');
});

test('方向五：约定与伏笔的因果推进（多步线索链、前置条件、上游约定解锁、零越权与人物自主性）', async () => {
    const g = new LongTermEpistemicGraph();
    const protag = '林舟';
    const shen = '沈星';
    const gu = '顾远';
    g.bindPersona({ name1: protag });
    for (const id of [shen, gu]) g.registerNpc(id);

    // Commitment 1: find father (NO explicit prerequisites -> test automatic 2-hop clue chain!)
    const cAuto = g.addCommitment({
        id: 'cmt_auto_chain',
        content: '帮助沈星寻找失踪的父亲',
        knowers: [shen, protag],
        withNpcs: [shen, protag],
        createdAtMsg: 1,
        source: 'manual'
    });
    // Commitment 2: explicit multi-step prerequisites + upstream dependency
    const cPrep = g.addCommitment({
        id: 'cmt_prep',
        content: '先修好北港渡船',
        knowers: [shen, protag],
        withNpcs: [shen, protag],
        createdAtMsg: 1,
        source: 'manual'
    });
    const cGated = g.addCommitment({
        id: 'cmt_gated',
        content: '乘船前往北境救人',
        knowers: [shen, protag],
        withNpcs: [shen, protag],
        prerequisites: ['获得北境通行证'],
        dependsOnIds: [cPrep.id],
        createdAtMsg: 2,
        source: 'manual'
    });

    // Floor 5: Negated sentence MUST NOT satisfy prerequisite
    await g.ingestEvent({
        event: { id: 'e5', messageId: 5, participants: [shen, protag] },
        facts: [{ id: 'f_not_yet', content: '沈星还没有获得北境通行证。', entities: [shen, '北境通行证'] }],
        epistemicGrants: [{ npcId: shen, factId: 'f_not_yet', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    }, { skipEmbedding: true });
    const evalBefore = g.evaluateCommitmentCausality(cGated.id, shen, 5);
    assert.equal(evalBefore.allPrerequisitesMet, false, '否定句绝不可错误满足前置条件');

    // Floor 10: Hop 1 — discover father's letter mentioning 北境
    await g.ingestEvent({
        event: { id: 'e10', messageId: 10, participants: [shen, protag] },
        facts: [
            { id: 'f_letter', content: '沈星发现父亲失踪前留下的信件，得知父亲曾前往北境。', entities: [shen, '父亲', '信件', '北境'] }
        ],
        epistemicGrants: [
            { npcId: shen, factId: 'f_letter', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: protag, factId: 'f_letter', sourceType: 'WITNESS', learnedAtMsg: 10 }
        ]
    }, { skipEmbedding: true });

    // Floor 18: Hop 2 — obtain 北境通行证 + fulfill cPrep
    await g.ingestEvent({
        event: { id: 'e18', messageId: 18, participants: [shen, protag] },
        facts: [
            { id: 'f_pass', content: '林舟获得了进入北境的通行证。', entities: [protag, '北境', '通行证'] }
        ],
        epistemicGrants: [
            { npcId: shen, factId: 'f_pass', sourceType: 'WITNESS', learnedAtMsg: 18 },
            { npcId: protag, factId: 'f_pass', sourceType: 'ACTOR', learnedAtMsg: 18 }
        ]
    }, { skipEmbedding: true });
    g.resolveCommitment(cPrep.id, { status: 'fulfilled', floor: 18, knowers: [shen, protag] });

    // Verify 2-hop automatic causal chain on cAuto (父亲 -> 北境 -> 北境通行证)
    const evalAuto = g.evaluateCommitmentCausality(cAuto.id, shen, 19);
    assert.equal(evalAuto.readyByCausality, true);
    assert.ok(evalAuto.progressChain.some(p => p.factId === 'f_letter' && p.hop === 1));
    assert.ok(evalAuto.progressChain.some(p => p.factId === 'f_pass' && p.hop === 2 && p.bridgeTerm === '北境'));

    // Verify explicit prerequisite + upstream dependency met on cGated
    const evalGated = g.evaluateCommitmentCausality(cGated.id, shen, 19);
    assert.equal(evalGated.allPrerequisitesMet, true);
    assert.equal(evalGated.unlockedByCommitment, true);

    // Proactive waking surfaces agency-preserving reminder for Shen, ZERO leak for Gu Yuan
    const wokenShen = g.getProactiveCommitmentsForNpc(shen, { currentMsgId: 19, queryText: '今日风平浪静。', presentNpcs: [shen, protag] });
    assert.ok(wokenShen.length >= 1, '前置条件与因果链推进后应自然唤醒旧约');
    const hint = g._commitmentHint(shen, wokenShen[0]);
    assert.match(hint.line, /勿为履约强行扭转剧情/, '提醒文案必须保留人物自主性');
    const wokenGu = g.getProactiveCommitmentsForNpc(gu, { currentMsgId: 19, queryText: '今日风平浪静。', presentNpcs: [gu] });
    assert.equal(wokenGu.length, 0, '非知情角色绝不可收到他人约定的因果推进提醒');
});

test('方向六：8 指标游玩质量评测框架端到端验证', async () => {
    const metrics = await runPlaythroughEvaluation({ live: false });
    assert.equal(metrics.keyEventMissRate, 0);
    assert.equal(metrics.falseKnowledgeRate, 0);
    assert.equal(metrics.profileErrorRate, 0);
    assert.equal(metrics.causalForeshadowRecallRate, 1);
    assert.equal(metrics.aliasResolutionAccuracy, 1);
    assert.equal(metrics.longStoryStateConsistency, 1);
    assert.ok(metrics.memoryUtilizationRate >= 0.6);
    assert.ok(metrics.compactedTransientCount >= 10);
    assert.ok(metrics.avgExtraLatencyMs >= 0 && metrics.avgPromptTokens > 0);
    const md = formatPlaythroughReportMarkdown(metrics);
    assert.match(md, /关键事件漏记率/);
    assert.match(md, /前置条件满足后伏笔召回率/);
    assert.match(md, /每轮额外耗时/);
});
