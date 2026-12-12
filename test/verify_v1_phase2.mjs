import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    extractFeedbackTriggerTerms,
    matchProactiveCommitments,
    selectSubjectiveRelations
} from '../epistemic_feedback.js';

function testSubjectiveRelationsIsolationAndRollback() {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('顾远');
    g.registerNpc('阿离');

    // A -> B 与 B -> A 完全不对称
    g.updateNpcRelation('沈星', '顾远', {
        stance: '暗中戒备',
        trust: '低',
        note: '怀疑顾远偷换了账本'
    }, { floor: 3, recordRevision: true });

    g.updateNpcRelation('顾远', '沈星', {
        stance: '表面合作',
        trust: '中',
        note: '以为沈星还没察觉账本掉包'
    }, { floor: 3, recordRevision: true });

    // 单角色视角：沈星只能看到自己对顾远的印象，绝不能看到顾远对自己的内心评价
    const promptShen = g.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [],
        historicalFacts: [],
        queryContext: { presentNpcs: ['沈星', '顾远'], queryText: '顾远怎么说？', currentMsgId: 4 }
    });
    assert.ok(promptShen.includes('怀疑顾远偷换了账本'), '沈星应看到自己的单向主观印象');
    assert.ok(!promptShen.includes('以为沈星还没察觉账本掉包'), '绝不能泄露顾远对沈星的主观印象');

    // 群像同台：必须各自锁死在自己的 <private_memory of="..."> 块内
    return g.buildSceneEpistemicPrompt(['沈星', '顾远', '阿离'], 4, '两人面面相觑', {
        presentNpcs: ['沈星', '顾远', '阿离']
    }).then(scenePrompt => {
        const privShen = scenePrompt.match(/<private_memory of="沈星">([\s\S]*?)<\/private_memory>/)?.[1] || '';
        const privGu = scenePrompt.match(/<private_memory of="顾远">([\s\S]*?)<\/private_memory>/)?.[1] || '';
        const privAli = scenePrompt.match(/<private_memory of="阿离">([\s\S]*?)<\/private_memory>/)?.[1] || '';
        assert.ok(privShen.includes('怀疑顾远偷换了账本'), '沈星私有块应含自己的主观关系');
        assert.ok(!privShen.includes('以为沈星还没察觉账本掉包'), '沈星私有块绝不能含顾远关系');
        assert.ok(privGu.includes('以为沈星还没察觉账本掉包'), '顾远私有块应含自己的主观关系');
        assert.ok(!privGu.includes('怀疑顾远偷换了账本'), '顾远私有块绝不能含沈星关系');
        assert.ok(!privAli.includes('账本'), '无关角色阿离绝不能看到他人关系印象');

        // 第 5 楼演化关系，测试 rollbackFloor & switchSwipeBranch
        g.updateNpcRelation('沈星', '顾远', {
            stance: '彻底决裂',
            trust: '极低',
            note: '当场抓包'
        }, { floor: 5, recordRevision: true });
        assert.equal(g.getNpcRelations('沈星')[0].stance, '彻底决裂');

        // Swipe 切走（到未存在分支 1）-> 应回退到第 3 楼状态
        const restoredNew = g.switchSwipeBranch(5, 0, 1);
        assert.equal(restoredNew, false);
        assert.equal(g.getNpcRelations('沈星')[0].stance, '暗中戒备');

        // Swipe 切回分支 0 -> 应恢复「彻底决裂」
        const restoredOld = g.switchSwipeBranch(5, 1, 0);
        assert.equal(restoredOld, true);
        assert.equal(g.getNpcRelations('沈星')[0].stance, '彻底决裂');

        // 删除第 5 楼 -> 回退到第 3 楼状态
        g.shiftFloorsAfterDelete(5);
        assert.equal(g.getNpcRelations('沈星')[0].stance, '暗中戒备');

        // 序列化/反序列化深拷贝隔离验证
        const snap = g.serialize();
        const g2 = new LongTermEpistemicGraph();
        g2.deserialize(snap);
        g2.updateNpcRelation('沈星', '顾远', { stance: '和解' }, { floor: 9 });
        assert.equal(g.getNpcRelations('沈星')[0].stance, '暗中戒备', 'deserialize 必须深拷贝 relations，不得污染原图谱');

        // truncateFromFloor(3) 应彻底清除第 3 楼首次建立的关系
        g.truncateFromFloor(3);
        assert.equal(g.getNpcRelations('沈星').length, 0, '截断到首次建立楼层应清除该关系');
    });
}

async function testProactiveCommitmentsWakeupAndEpistemicFence() {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林墨');
    g.registerNpc('路人丙');

    const cmt = g.addCommitment({
        id: 'cmt_teahouse',
        content: '在老茶馆二楼交付密信原件',
        knowers: ['沈星', '林墨'],
        withNpcs: ['林墨'],
        triggerLocation: '老茶馆',
        triggerTime: '第3天·子时',
        triggerItems: ['密信'],
        createdAtMsg: 2
    });
    assert.ok(cmt);

    // 1. 玩家查询完全不提「密信」或「约定」，仅因为到达 triggerLocation='老茶馆' 就应主动唤醒！
    const wokenShen = g.getProactiveCommitmentsForNpc('沈星', {
        currentMsgId: 10,
        queryText: '今天茶水真香，点一壶龙井吧。',
        presentNpcs: ['沈星'],
        currentLocation: '老茶馆',
        currentStoryTime: '第2天·午后'
    });
    assert.equal(wokenShen.length, 1, '到达约定地点应主动唤醒知情角色的未兑现约定');
    assert.ok(wokenShen[0].reasons.some(r => r.includes('老茶馆')));

    // 2. 严格知情隔离：不在 knowers 里的「路人丙」即便同在老茶馆、同在子时，也绝不能被唤醒！
    const wokenStranger = g.getProactiveCommitmentsForNpc('路人丙', {
        currentMsgId: 10,
        queryText: '我们在老茶馆聊密信吧',
        presentNpcs: ['沈星', '林墨', '路人丙'],
        currentLocation: '老茶馆',
        currentStoryTime: '第3天·子时'
    });
    assert.equal(wokenStranger.length, 0, '非知情角色绝不能触发他人的秘密约定');

    // 3. 群像提示词里：约定只出现在知情角色的 <private_memory> 中，绝不出现在共享头或路人丙块中
    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '路人丙'], 10, '点一壶龙井', {
        presentNpcs: ['沈星', '路人丙'],
        currentLocation: '老茶馆'
    });
    const privShen = scenePrompt.match(/<private_memory of="沈星">([\s\S]*?)<\/private_memory>/)?.[1] || '';
    const privStranger = scenePrompt.match(/<private_memory of="路人丙">([\s\S]*?)<\/private_memory>/)?.[1] || '';
    assert.ok(privShen.includes('在老茶馆二楼交付密信原件'), '沈星私有块应包含主动唤醒的约定');
    assert.ok(!privStranger.includes('密信原件'), '路人丙私有块绝不能泄露该约定');

    // 4. 兑现与楼层回滚
    assert.equal(g.resolveCommitment('cmt_teahouse', { status: 'fulfilled', floor: 12 }), true);
    const afterFulfill = g.getProactiveCommitmentsForNpc('沈星', {
        currentMsgId: 13,
        queryText: '又来到老茶馆',
        presentNpcs: ['沈星'],
        currentLocation: '老茶馆'
    });
    assert.equal(afterFulfill.length, 0, '已兑现约定不再主动唤醒');

    // 回滚兑现楼层 12 -> 约定自动重新打开！
    g.rollbackFloor(12);
    assert.equal(g.commitments.get('cmt_teahouse')?.status, 'open', '回滚兑现楼层后约定应重新变为 open');

    // Swipe 兑现再切走再切回
    g.resolveCommitment('cmt_teahouse', { status: 'fulfilled', floor: 15 });
    g.switchSwipeBranch(15, 0, 1);
    assert.equal(g.commitments.get('cmt_teahouse')?.status, 'open', 'Swipe 切走应恢复 open');
    g.switchSwipeBranch(15, 1, 0);
    assert.equal(g.commitments.get('cmt_teahouse')?.status, 'fulfilled', 'Swipe 切回原分支应恢复 fulfilled');

    // 删除创建楼层 2 -> 约定彻底撤回
    g.shiftFloorsAfterDelete(2);
    assert.equal(g.commitments.has('cmt_teahouse'), false, '删除创建楼层应撤回该约定');
}

async function testJudgeFeedbackClosedLoopEvolution() {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('顾远');

    // 注入 12 条干扰事实 + 1 条使用不同措辞的目标事实（“铜质罗盘埋在旧槐树根下”）
    await g.ingestEvent({
        event: { id: 'ev_target', messageId: 1, timestamp: '第1天·夜', location: '后院', participants: ['沈星', '顾远'] },
        facts: [
            { id: 'f_compass', content: '沈星把祖传铜质罗盘埋在了旧槐树根底下。', entities: ['沈星', '铜质罗盘', '旧槐树'], keywords: ['罗盘', '槐树', '埋藏'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_compass', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '顾远', factId: 'f_compass', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    });

    for (let i = 2; i <= 11; i++) {
        await g.ingestEvent({
            event: { id: `ev_noise_${i}`, messageId: i, timestamp: `第${i}天`, location: '街市', participants: ['沈星', '顾远'] },
            facts: [
                { id: `f_noise_${i}`, content: `沈星在街市买了第${i}斤青菜和普通日用品。`, entities: ['沈星', '青菜'], keywords: ['青菜', '买菜', '街市'] }
            ],
            epistemicGrants: [
                { npcId: '沈星', factId: `f_noise_${i}`, sourceType: 'ACTOR', learnedAtMsg: i },
                { npcId: '顾远', factId: `f_noise_${i}`, sourceType: 'WITNESS', learnedAtMsg: i }
            ]
        });
    }

    // 隐晦代称查询（无向量时「指南铁盒」与「铜质罗盘」字面不重合，容易落选或排末尾）
    const euphemismQuery = '那个祖传的指南铁盒还在树底下吗？';
    const before = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: euphemismQuery,
        currentMsgId: 20,
        topK: 4
    });
    const beforeCompass = before.activeFacts.find(f => f.factId === 'f_compass');
    const beforeScore = beforeCompass ? beforeCompass.score : 0;

    // 模拟 AI 裁判反馈：f_compass 漏召回，f_noise_11 是冗余噪声
    const fb = g.applyJudgeFeedback({
        queryText: euphemismQuery,
        speaker: '沈星',
        isSceneMode: false,
        missedCandidates: [{ factId: 'f_compass', npcId: '沈星' }],
        itemMarks: { f_noise_11: 'noise' }
    });
    assert.equal(fb.changed, true);
    assert.ok(fb.triggersAdded >= 1, '应从当轮查询提取并学习触发词');
    assert.equal(fb.noiseUpdated, 1, '应记录 f_noise_11 的噪声计数');

    // 验证严格按角色隔离：沈星学到了触发词，但顾远的同条事实认知边完全不受影响！
    const shenEdge = g.knowledgeEdges.get('沈星').get('f_compass');
    const guEdge = g.knowledgeEdges.get('顾远').get('f_compass');
    assert.ok(Array.isArray(shenEdge.learnedTriggers) && shenEdge.learnedTriggers.length > 0);
    assert.equal(guEdge.learnedTriggers, undefined, '学习触发词必须严格按角色隔离，绝不污染其他角色');

    // 再次使用同样的隐晦查询召回：沈星应精准命中 f_compass 且带 learnedTriggerHit=true，分数显著提升！
    const after = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: euphemismQuery,
        currentMsgId: 20,
        topK: 4
    });
    const afterCompass = after.activeFacts.find(f => f.factId === 'f_compass');
    assert.ok(afterCompass, '闭环学习触发词后，沈星应召回原本漏召回的 f_compass');
    assert.equal(afterCompass.scoreBreakdown?.learnedTriggerHit, true);
    assert.ok(afterCompass.score > beforeScore + 0.1, `学习后得分 (${afterCompass.score}) 应显著高于学习前 (${beforeScore})`);

    // 验证噪声惩罚温和上限与 hit 重置
    for (let k = 0; k < 8; k++) {
        g.applyJudgeFeedback({ queryText: '买菜', speaker: '沈星', itemMarks: { f_noise_11: 'noise' } });
    }
    assert.equal(g.knowledgeEdges.get('沈星').get('f_noise_11').noiseCount, 5, 'noiseCount 必须封顶在 5');
    g.applyJudgeFeedback({ queryText: '买菜', speaker: '沈星', itemMarks: { f_noise_11: 'hit' } });
    assert.equal(g.knowledgeEdges.get('沈星').get('f_noise_11').noiseCount, 0, '标记 hit 后 noiseCount 应清零恢复');

    // 验证 clearEdgeFeedback
    assert.equal(g.clearEdgeFeedback('沈星', 'f_compass'), true);
    assert.equal(g.knowledgeEdges.get('沈星').get('f_compass').learnedTriggers, undefined);
}

function testHelperEdgeCasesAndPanelContracts() {
    const terms = extractFeedbackTriggerTerms('那个指南铁盒还在老槐树下吗', '铜质罗盘埋在老槐树下', ['沈星']);
    assert.ok(terms.length >= 1 && !terms.includes('沈星'), '提取触发词应排除角色自身名');

    const picked = selectSubjectiveRelations(
        {
            顾远: { stance: '戒备', trust: '低', note: '可疑', updatedAtMsg: 5 },
            路人: { stance: '普通', trust: '中', note: '', updatedAtMsg: 1 }
        },
        { presentNpcs: ['顾远'], queryText: '', maxCount: 1 }
    );
    assert.equal(picked.length, 1);
    assert.equal(picked[0].target, '顾远', '在场对象的单向主观关系应优先入选');

    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    for (const token of ['npcRelationsBox', 'npcCommitmentsBox', 'recallPlayground', 'autoApplyJudgeFeedback', 'applyLogFeedback', 'runPlayground']) {
        assert.ok(panelSrc.includes(token), `memory_panel.js 应包含 Phase 2 UI 标识 ${token}`);
    }
    assert.ok(!panelSrc.includes('egm-filter-pill"'), '绝不能引入旧版非统一类名 egm-filter-pill');
}

async function main() {
    await testSubjectiveRelationsIsolationAndRollback();
    await testProactiveCommitmentsWakeupAndEpistemicFence();
    await testJudgeFeedbackClosedLoopEvolution();
    testHelperEdgeCasesAndPanelContracts();
    console.log('✅ v1.0 Phase 2 验证全部通过（单向主观关系隔离 + 承诺主动唤醒 + AI 裁判闭环自进化 + UI 契约）');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
