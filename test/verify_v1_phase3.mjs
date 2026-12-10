import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    planNpcChapterCandidates,
    heuristicConsolidateChapter,
    buildChapterConsolidationMessages,
    parseChapterConsolidationResponse,
    selectRelevantNpcChapters
} from '../chapter_consolidation.js';

async function testSubjectiveChaptersZeroLeakAndDistortion() {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('阿离');

    // 第 1–25 楼：沈星有大量独家秘密（暗门密码 ALPHA99），阿离只看到公开日常 + 1 条失真传闻
    for (let fl = 1; fl <= 24; fl++) {
        await g.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, timestamp: `第${fl}天`, location: '青石镇', participants: ['沈星', '阿离'] },
            facts: [
                { id: `pub_${fl}`, content: `第${fl}天在青石镇集市采买了药材和灯油。`, entities: ['青石镇', '药材'], keywords: ['采买', '药材'] },
                { id: `sec_${fl}`, content: `沈星在密室核对了第${fl}段暗门密码ALPHA99。`, entities: ['沈星', '暗门密码ALPHA99'], keywords: ['密室', '密码'], isSecret: true }
            ],
            epistemicGrants: [
                { npcId: '沈星', factId: `pub_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl },
                { npcId: '阿离', factId: `pub_${fl}`, sourceType: 'WITNESS', learnedAtMsg: fl },
                { npcId: '沈星', factId: `sec_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }
            ]
        });
    }

    // 第 25 楼：客观事实是「沈星在仓库藏了真玉佩」，但阿离听到的失真版本是「听说仓库屋顶漏雨了」
    await g.ingestEvent({
        event: { id: 'ev_25', messageId: 25, timestamp: '第25天', location: '仓库', participants: ['沈星'] },
        facts: [
            { id: 'f_jade', content: '沈星在仓库地砖下藏了传家真玉佩。', entities: ['沈星', '仓库', '真玉佩'], keywords: ['玉佩', '仓库'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_jade', sourceType: 'ACTOR', learnedAtMsg: 25 }
        ]
    });
    g.propagateFact({
        fromNpcId: '沈星',
        toNpcId: '阿离',
        factId: 'f_jade',
        learnedAtMsg: 26,
        partialOrDistortedText: '听沈星随口说，老仓库昨晚屋顶漏雨了。'
    });

    // 当前剧情推进到第 80 楼（超过 30 楼鲜活保护窗口）
    const candsAli = planNpcChapterCandidates(g, '阿离', { minFactsPerChapter: 20, keepRecentFloors: 30, currentFloor: 80 });
    assert.equal(candsAli.length, 1, '阿离应规划出 1 个待结晶早期章节');
    const msgsAli = buildChapterConsolidationMessages('阿离', candsAli[0]);
    const promptInputAli = `${msgsAli[0].content}\n${msgsAli[1].content}`;
    assert.ok(!promptInputAli.includes('ALPHA99'), '结晶输入绝不能泄露沈星的秘密 ALPHA99');
    assert.ok(!promptInputAli.includes('真玉佩'), '结晶输入绝不能穿透失真边泄露客观真玉佩');
    assert.ok(promptInputAli.includes('屋顶漏雨'), '结晶输入必须保留阿离听到的失真版本');

    const chapAli = heuristicConsolidateChapter('阿离', candsAli[0]);
    assert.ok(chapAli && chapAli.summary.length > 10);
    assert.ok(!chapAli.summary.includes('ALPHA99') && !chapAli.summary.includes('真玉佩'));
    g.upsertNpcChapter('阿离', chapAli);

    // 模拟 LLM 结晶解析（含 fenced JSON）
    const candsShen = planNpcChapterCandidates(g, '沈星', { minFactsPerChapter: 20, keepRecentFloors: 30, currentFloor: 80 });
    assert.ok(candsShen.length >= 1);
    const parsedLlm = parseChapterConsolidationResponse(
        '```json\n{"title":"密室核对密码阶段","summary":"沈星在青石镇多次核对暗门密码ALPHA99，并将真玉佩藏在仓库地砖下。"}\n```',
        candsShen[0]
    );
    assert.ok(parsedLlm && parsedLlm.source === 'llm');
    g.upsertNpcChapter('沈星', parsedLlm);

    // 再次规划不应重复生成已覆盖事实的章节
    const candsAliAgain = planNpcChapterCandidates(g, '阿离', { minFactsPerChapter: 20, keepRecentFloors: 30, currentFloor: 80 });
    assert.equal(candsAliAgain.length, 0, '已被章节覆盖的事实不应重复规划');

    // 验证单角色两层注入 + 群像私有块绝对隔离
    const singleAli = g.buildEpistemicPrompt({
        npcId: '阿离',
        activeFacts: [],
        historicalFacts: [],
        queryContext: { queryText: '青石镇采买药材和仓库屋顶', currentMsgId: 80 }
    });
    assert.ok(singleAli.includes('主观阶段记忆结晶'), '单角色提示词应注入阶段结晶');
    assert.ok(!singleAli.includes('ALPHA99') && !singleAli.includes('真玉佩'), '阿离单角色提示词 0% 泄密');

    const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '阿离'], 80, '聊起青石镇和仓库', {
        presentNpcs: ['沈星', '阿离']
    });
    const privShen = scenePrompt.match(/<private_memory of="沈星">([\s\S]*?)<\/private_memory>/)?.[1] || '';
    const privAli = scenePrompt.match(/<private_memory of="阿离">([\s\S]*?)<\/private_memory>/)?.[1] || '';
    const sharedHead = scenePrompt.split('<private_memory')[0] || '';
    assert.ok(privShen.includes('暗门密码ALPHA99'), '沈星私有块应含自己的阶段结晶');
    assert.ok(!sharedHead.includes('暗门密码ALPHA99'), '群像共享区绝不能出现阶段结晶秘密');
    assert.ok(!privAli.includes('ALPHA99') && !privAli.includes('真玉佩'), '阿离私有块绝不能泄露沈星阶段结晶');

    // 验证序列化/反序列化深拷贝与各类失效联动
    const snap = g.serialize();
    const gClone = new LongTermEpistemicGraph();
    gClone.deserialize(snap);
    assert.equal(gClone.getNpcChapters('沈星').length, 1);
    assert.equal(gClone.getNpcChapters('阿离').length, 1);

    // 1) 回滚覆盖范围内的第 10 楼 -> 两个章节同步失效
    gClone.rollbackFloor(10);
    assert.equal(gClone.getNpcChapters('沈星').length, 0, '回滚章节覆盖楼层必须失效对应章节');
    assert.equal(gClone.getNpcChapters('阿离').length, 0);

    // 2) 在另一份副本上测试删楼平移 + 撤销知情失效
    const gDel = new LongTermEpistemicGraph();
    gDel.deserialize(snap);
    gDel.upsertNpcChapter('阿离', {
        id: 'chap_late',
        floorRange: [40, 60],
        title: '后期阶段',
        summary: '后期调查线索。',
        factIds: []
    });
    gDel.shiftFloorsAfterDelete(10); // 删除第 10 楼：1-25 楼章节应失效，40-60 楼章节应平移为 39-59
    assert.equal(gDel.getNpcChapters('阿离').length, 1);
    assert.deepEqual(gDel.getNpcChapters('阿离')[0].floorRange, [39, 59], '删楼后更晚的章节楼层区间应准确左移 1');

    // 3) 撤销单条包含在章节内的知情 -> 立即失效该角色对应章节，不影响他人
    const gRev = new LongTermEpistemicGraph();
    gRev.deserialize(snap);
    gRev.revokeKnowledge('阿离', 'pub_5');
    assert.equal(gRev.getNpcChapters('阿离').length, 0, '撤销章节内事实知情应失效该角色章节');
    assert.equal(gRev.getNpcChapters('沈星').length, 1, '撤销阿离知情不应误删沈星章节');

    // 4) 三红归档失效联动
    const gTa = new LongTermEpistemicGraph();
    gTa.deserialize(snap);
    gTa.markTransamBatchInvalidated('b1', [15]);
    assert.equal(gTa.getNpcChapters('沈星').length, 0, '三红恢复区间覆盖楼层应同步失效旧章节');

    // 5) selectRelevantNpcChapters 过滤未来楼层
    const futureHidden = selectRelevantNpcChapters(g.getNpcChapters('沈星'), { queryText: '密码', currentMsgId: 5 });
    assert.equal(futureHidden.length, 0, '不得召回晚于 currentMsgId 的未来阶段结晶');
}

async function testScale2000Floors25kFactsGate() {
    const g = new LongTermEpistemicGraph();
    const npcNames = ['沈星', '顾远', '阿离', '林墨', '苏婉', '陆川', '陈队', '周叔', '白露', '江寒'];
    for (const n of npcNames) g.registerNpc(n);

    const TOTAL_FLOORS = 2000;
    const FACTS_PER_FLOOR = 12; // 24,000 + 1,000 = 25,000 facts!
    const tBuild0 = performance.now();

    // 直接高速装载 2,000 楼 / 25,000 条原子事实（模拟超长篇千楼存档）
    let factCounter = 0;
    for (let fl = 1; fl <= TOTAL_FLOORS; fl++) {
        const evId = `ev_scale_${fl}`;
        const p1 = npcNames[fl % npcNames.length];
        const p2 = npcNames[(fl + 3) % npcNames.length];
        const participants = [p1, p2];
        g.events.set(evId, {
            id: evId,
            messageId: fl,
            timestamp: `第${Math.ceil(fl / 10)}天`,
            location: `区域${fl % 25}`,
            participants,
            summary: ''
        });
        g.messagePresence.set(fl, new Set(participants));
        const flSet = new Set();
        g.factsByFloor.set(fl, flSet);

        const countThisFloor = fl <= 1000 ? FACTS_PER_FLOOR + 1 : FACTS_PER_FLOOR; // 1000*13 + 1000*12 = 25,000
        for (let k = 0; k < countThisFloor; k++) {
            factCounter++;
            const fid = `sf_${factCounter}`;
            const isRareSecret = fl === 180 && k === 0;
            const content = isRareSecret
                ? '沈星在钟楼暗格里藏了绝密蓝宝石印章SIGIL_2000。'
                : `${p1}与${p2}在区域${fl % 25}处理第${fl}楼第${k}号日常事务与物资核对。`;
            g.facts.set(fid, {
                id: fid,
                shortId: `f${factCounter}`,
                eventId: evId,
                messageId: fl,
                orderIndex: k,
                timestamp: `第${Math.ceil(fl / 10)}天`,
                content,
                entities: isRareSecret ? ['沈星', '钟楼', '蓝宝石印章', 'SIGIL_2000'] : [p1, p2, `区域${fl % 25}`],
                keywords: isRareSecret ? ['钟楼', '蓝宝石', '印章', 'SIGIL_2000'] : ['日常', '物资', `区域${fl % 25}`],
                isSecret: isRareSecret,
                embedding: null
            });
            flSet.add(fid);

            if (isRareSecret) {
                g.knowledgeEdges.get('沈星').set(fid, { factId: fid, sourceType: 'ACTOR', learnedAtMsg: fl, confidence: 1 });
            } else {
                // 每位在场角色仅知情本楼约 1/3 事实，保证单人可见库 ~1,500–2,000 条
                if (k % 3 === 0) {
                    g.knowledgeEdges.get(p1).set(fid, { factId: fid, sourceType: 'ACTOR', learnedAtMsg: fl, confidence: 1 });
                }
                if (k % 4 === 0) {
                    g.knowledgeEdges.get(p2).set(fid, { factId: fid, sourceType: 'WITNESS', learnedAtMsg: fl, confidence: 0.9 });
                }
            }
        }
    }
    g.factSeq = factCounter;
    g.graphVersion++;
    const buildMs = performance.now() - tBuild0;
    assert.equal(g.facts.size, 25000, '压测图谱应精确包含 25,000 条事实');

    // 1) 在 25,000 事实图谱上跑 15 轮不同角色与话题检索，检验 P95 < 500ms 与 0% 泄密！
    const latencies = [];
    let leakCount = 0;
    for (let q = 0; q < 15; q++) {
        const npc = q % 3 === 0 ? '沈星' : npcNames[(q % (npcNames.length - 1)) + 1];
        const query = q % 2 === 0
            ? '钟楼暗格里的蓝宝石印章 SIGIL_2000 现在在哪？'
            : `区域${q % 25}最近的物资核对结果如何？`;
        const t0 = performance.now();
        const res = await g.retrieveContextForNpc({
            npcId: npc,
            queryText: query,
            currentMsgId: TOTAL_FLOORS,
            topK: 8
        });
        latencies.push(performance.now() - t0);

        if (npc === '沈星' && query.includes('SIGIL_2000')) {
            assert.ok(res.activeFacts.some(f => f.effectiveText.includes('SIGIL_2000')), '2000楼/25k事实下沈星必须精准召回第180楼的秘密印章');
        } else if (npc !== '沈星') {
            if (res.activeFacts.some(f => f.effectiveText.includes('SIGIL_2000'))) leakCount++;
        }
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))];
    assert.equal(leakCount, 0, '25,000 事实规模下非知情角色必须保持 0% 泄密');
    assert.ok(p95 < 500, `2000楼/25k事实 P95 检索耗时 ${p95.toFixed(1)}ms 超过 500ms 门禁`);

    // 2) 在 2000 楼规模下对「沈星」执行阶段结晶，验证速度 < 500ms 且严格保留最近 30 楼
    const tChap0 = performance.now();
    const cands = planNpcChapterCandidates(g, '沈星', { minFactsPerChapter: 30, maxFactsPerChapter: 50, keepRecentFloors: 30, currentFloor: TOTAL_FLOORS });
    assert.ok(cands.length >= 10, `2000楼规模下应规划出多段阶段结晶（实际 ${cands.length}）`);
    assert.ok(cands.every(c => c.floorRange[1] <= TOTAL_FLOORS - 30), '阶段结晶必须保留最近 30 楼不被压缩');
    for (const c of cands) {
        g.upsertNpcChapter('沈星', heuristicConsolidateChapter('沈星', c));
    }
    const chapMs = performance.now() - tChap0;
    assert.ok(chapMs < 500, `2000楼阶段结晶耗时 ${chapMs.toFixed(1)}ms 超过 500ms`);

    console.log(
        `✅ v1.0 Phase 3 验证通过 | 2,000楼 / ${g.facts.size}事实 | 装载 ${buildMs.toFixed(0)}ms | 检索 P95=${p95.toFixed(1)}ms (<500ms) | 泄密=0 | 阶段结晶=${cands.length}章 (${chapMs.toFixed(1)}ms)`
    );
}

async function main() {
    await testSubjectiveChaptersZeroLeakAndDistortion();
    await testScale2000Floors25kFactsGate();
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
