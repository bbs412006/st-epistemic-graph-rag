import { runtimeSource } from './experience/runtime_source.mjs';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp } from '../floor_source.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyCommitmentChanges } from '../commitment_extraction.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    planNpcChapterCandidates,
    heuristicConsolidateChapter,
    selectRelevantNpcChapters,
    buildChapterId
} from '../chapter_consolidation.js';
import {
    heuristicExtractProfileFromLore,
    buildSilentTurnExtractionMessages
} from '../lore_profile_sync.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

async function testP1Fixes() {
    // #1: 群像沙盒 NPC 名转义（XSS 防护）
    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    assert.ok(
        panelSrc.includes("escapeHtml((res.sceneNpcs || []).join('、') || '空')"),
        '#1: 群像沙盒 sceneNpcs 必须经 escapeHtml 转义后再写入 innerHTML'
    );

    // #2: 承诺抽取必须显式提供 knowers，禁止回退到 deltaContext
    const indexSrc = runtimeSource();
    const book = new LongTermEpistemicGraph();
    book.registerNpc('沈星');
    const context = {floor:3, contextNpcs:['沈星'],resolvePerson:name=>name};
    for (const knowers of [undefined,[],null,'沈星']) {
        assert.equal(applyCommitmentChanges(book,[{action:'add',knowers,content:'渡口见面'}],context),0);
    }
    assert.equal(book.commitments.size,0,'#2: 不得回退为全在场名单');
    assert.equal(applyCommitmentChanges(book,[{action:'add',knowers:['沈星'],content:'渡口见面'}],context),1);

    // #3: 阶段结晶必须按边实际 learnedAtMsg 门控，且回滚后期获知楼层时必须失效旧章节
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('阿离');
    for (let fl = 1; fl <= 5; fl++) {
        await g.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, timestamp: `第${fl}天`, location: '青石镇', participants: ['沈星', '阿离'] },
            facts: [{ id: `f_${fl}`, content: `第${fl}天两人在镇口碰面。`, entities: ['沈星', '阿离'], keywords: ['镇口'] }],
            epistemicGrants: [
                { npcId: '沈星', factId: `f_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl },
                { npcId: '阿离', factId: `f_${fl}`, sourceType: 'WITNESS', learnedAtMsg: fl }
            ]
        });
    }
    // 早期第 2 楼发生的秘密，阿离直到第 20 楼才听说
    await g.ingestEvent({
        event: { id: 'ev_sec', messageId: 2, timestamp: '第2天', location: '密室', participants: ['沈星'] },
        facts: [{ id: 'f_late_sec', content: '沈星在第2楼埋下了密室钥匙。', entities: ['沈星', '密室钥匙'], keywords: ['钥匙'], isSecret: true }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_late_sec', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    });
    g.propagateFact({ fromNpcId: '沈星', toNpcId: '阿离', factId: 'f_late_sec', learnedAtMsg: 20 });

    const cands = planNpcChapterCandidates(g, '阿离', { minFactsPerChapter: 4, keepRecentFloors: 5, currentFloor: 50 });
    assert.equal(cands.length, 1);
    assert.equal(cands[0].maxLearnedAtMsg, 20, '#3: 章节 maxLearnedAtMsg 应记录最晚获知楼层 20');
    g.upsertNpcChapter('阿离', heuristicConsolidateChapter('阿离', cands[0]));

    // 重生成第 10 楼时（早于第 20 楼听说）：该章节绝不能泄露进提示词！
    const earlySelect = selectRelevantNpcChapters(g.getNpcChapters('阿离'), { queryText: '钥匙', currentMsgId: 10, graph: g, npcId: '阿离' });
    assert.equal(earlySelect.length, 0, '#3: 早于 maxLearnedAtMsg(20) 时必须屏蔽该阶段结晶');
    const lateSelect = selectRelevantNpcChapters(g.getNpcChapters('阿离'), { queryText: '钥匙', currentMsgId: 25, graph: g, npcId: '阿离' });
    assert.equal(lateSelect.length, 1, '#3: 到达获知楼层后允许正常召回该阶段结晶');

    // 回滚第 20 楼（位于 floorRange [1,5] 之外）：仍必须失效包含该告知边的章节！
    g.rollbackFloor(20);
    assert.equal(g.getNpcChapters('阿离').length, 0, '#3: 回滚后期告知楼层 20 必须同步失效依赖该边的早期章节');

    // #4: 结晶入库前在写入队列内二次校验来源事实和边文本未变动
    assert.ok(indexSrc.includes('const stillValid = Boolean(liveEdges) && expectedSources.every'), '#4: 结晶写入前必须二次校验来源');

    // #5: 单次原子编辑事实与既有认知边，保留原 learnedAtMsg/sourceType，不误授他人
    const gEdit = new LongTermEpistemicGraph();
    gEdit.registerNpc('沈星');
    gEdit.registerNpc('阿离');
    await gEdit.ingestEvent({
        event: { id: 'e1', messageId: 10, timestamp: '第10天', participants: ['沈星'] },
        facts: [{ id: 'f_e1', content: '沈星在桥头藏了信封。', entities: ['沈星', '信封'], keywords: ['信封'], isSecret: true }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_e1', sourceType: 'ACTOR', learnedAtMsg: 10 }]
    });
    gEdit.propagateFact({ fromNpcId: '沈星', toNpcId: '阿离', factId: 'f_e1', learnedAtMsg: 18, partialOrDistortedText: '听说桥头有东西' });
    const editRes = gEdit.editFactAndNpcEdge('f_e1', '阿离', { content: '沈星在南桥头藏了红漆信封。', distortedContent: '听说南桥头埋着旧信' });
    assert.equal(editRes.ok, true);
    const aliEdge = gEdit.knowledgeEdges.get('阿离').get('f_e1');
    assert.equal(aliEdge.learnedAtMsg, 18, '#5: 原子编辑不得把后期获知的 learnedAtMsg 重置为 0');
    assert.equal(aliEdge.sourceType, 'HEARSAY', '#5: 原子编辑必须保留原 sourceType');
    assert.equal(aliEdge.distortedContent, '听说南桥头埋着旧信');
    // 若传入未知情角色「路人」，绝不给未知情角色创建新边
    gEdit.registerNpc('路人');
    gEdit.editFactAndNpcEdge('f_e1', '路人', { distortedContent: '试图越权写入' });
    assert.equal(gEdit.knowledgeEdges.get('路人').has('f_e1'), false, '#5: 原子编辑绝不能向无原边的角色错授秘密');
}

async function testP2AndP3CoreEngineFixes() {
    // #6: 主观关系防原型链属性污染
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    const rProto = g.updateNpcRelation('沈星', 'toString', { stance: '测试', note: '不应污染 Object.prototype' }, { floor: 1 });
    assert.equal(rProto.changed, true);
    assert.equal(typeof Object.prototype.toString, 'function', '#6: Object.prototype 绝不可被污染');
    assert.equal(Object.getPrototypeOf(g.npcs.get('沈星').relations), null, '#6: relations 必须使用 null-prototype 字典');
    assert.equal(g.removeNpcRelation('沈星', 'constructor'), false, '#6: 删除继承属性名应返回 false');

    // #19 & #20 & #33: 档案与关系修订链重放、按检索楼层截断快照、以及 Swipe 显式 null 清空恢复
    g.updateNpcProfile('沈星', { role: '见习生' }, { floor: 2, source: 'story', recordRevision: true });
    g.updateNpcProfile('沈星', { role: '队长' }, { floor: 5, source: 'story', recordRevision: true });
    g.updateNpcProfile('沈星', { role: '退休顾问' }, { floor: 8, source: 'story', recordRevision: true });

    // #20: 在第 4 楼检索截止点渲染 -> 必须看到「见习生」，绝不泄露第 5/8 楼的未来身份
    const promptAt4 = g.buildEpistemicPrompt({ npcId: '沈星', activeFacts: [], historicalFacts: [], queryContext: { currentMsgId: 4 } });
    assert.ok(promptAt4.includes('见习生') && !promptAt4.includes('退休顾问') && !promptAt4.includes('队长'), '#20: 档案渲染必须按检索楼层截断');

    // #19: 删除中间第 5 楼（队长）后应保留第 8 楼（退休顾问）；随后再删第 8 楼应回到第 2 楼（见习生），绝不复活队长！
    g.rollbackProfileAtFloor(5);
    assert.equal(g.getNpcProfile('沈星').role, '退休顾问', '#19: 删除中间修订不得覆写更新楼层值');
    g.rollbackProfileAtFloor(8);
    assert.equal(g.getNpcProfile('沈星').role, '见习生', '#19: 再删末尾修订应回到最先基线，不得复活已删中间值');

    // 关系同样验证 #19 & #20
    g.updateNpcRelation('沈星', '顾远', { stance: '陌生' }, { floor: 2, recordRevision: true });
    g.updateNpcRelation('沈星', '顾远', { stance: '盟友' }, { floor: 5, recordRevision: true });
    g.updateNpcRelation('沈星', '顾远', { stance: '决裂' }, { floor: 8, recordRevision: true });
    assert.equal(g.getNpcRelationsAtFloor('沈星', 4)['顾远']?.stance, '陌生', '#20: 关系快照必须按截止楼层截断');
    g.rollbackRelationsAtFloor(5);
    assert.equal(g.getNpcRelations('沈星').find(r => r.target === '顾远')?.stance, '决裂', '#19: 删除关系中间修订应保留后续值');
    g.rollbackRelationsAtFloor(8);
    assert.equal(g.getNpcRelations('沈星').find(r => r.target === '顾远')?.stance, '陌生', '#19: 再删末尾关系修订不得复活已删中间值');

    // #33: 显式 null 清空在 Swipe 切走再切回后仍应保持清空
    g.updateNpcProfile('沈星', { appearance: '右臂缠绷带' }, { floor: 3, source: 'story', recordRevision: true });
    g.updateNpcProfile('沈星', { appearance: null }, { floor: 6, source: 'story', recordRevision: true });
    assert.equal(g.getNpcProfile('沈星').appearance, '');
    g.switchSwipeBranch(6, 0, 1);
    assert.equal(g.getNpcProfile('沈星').appearance, '右臂缠绷带', '#33: 切走后恢复第 3 楼状态');
    g.switchSwipeBranch(6, 1, 0);
    assert.equal(g.getNpcProfile('沈星').appearance, '', '#33: 切回原 Swipe 必须重放显式 null 清空，而非恢复旧绷带');

    // #14: onlyEmpty=true 自动世界书初始化绝不覆写剧情已确立字段
    g.updateNpcProfile('沈星', { appearance: '刚划伤左颊' }, { floor: 9, source: 'story', recordRevision: true });
    g.updateNpcProfile('沈星', { appearance: '面容洁白无瑕', publicTraits: '沉静寡言' }, {
        floor: 9, source: 'lorebook', recordRevision: true, onlyEmpty: true, loreSeeded: true
    });
    assert.equal(g.getNpcProfile('沈星').appearance, '刚划伤左颊', '#14: 自动世界书初始化不得覆写剧情已有动态字段');
    assert.equal(g.getNpcProfile('沈星').publicTraits, '沉静寡言', '#14: 自动世界书初始化应补全空白槽位');

    // #13: 回滚自动世界书建档所在楼层后，应撤销 loreSeeded 以便重新登场再触发
    g.rollbackProfileAtFloor(9);
    assert.equal(g.getNpcProfile('沈星').loreSeeded, false, '#13: 撤销登场楼自动世界书修订应复位 loreSeeded');

    // #15: 无副 API 本地启发式抽取过滤未来阶段与高好感剧透
    const stagedLore = [
        '【基础设定】',
        '身份：镇口修表匠',
        '外貌：戴旧黄铜眼镜',
        '性格：温和细心',
        '现状：后期会在决战背叛主角',
        '【阶段二：黑化结局路线】',
        '身份：暗影组织首领',
        '外貌：满身黑焰',
        '性格：冷酷无情'
    ].join('\n');
    const localProf = heuristicExtractProfileFromLore('沈星', stagedLore);
    assert.equal(localProf.role, '镇口修表匠', '#15: 本地启发式只应提取基础无条件字段');
    assert.equal(localProf.status, '', '#15: 无副模型时不应抽取易随阶段剧透的现状字段');
    assert.ok(!localProf.role.includes('首领') && !localProf.appearance.includes('黑焰'), '#15: 必须跳过阶段二/黑化区块');

    // #21: 编辑事实正文或修改失真边必须失效相关阶段结晶
    const gChapEdit = new LongTermEpistemicGraph();
    gChapEdit.registerNpc('沈星');
    await gChapEdit.ingestEvent({
        event: { id: 'ce1', messageId: 1, participants: ['沈星'] },
        facts: [{ id: 'cf1', content: '旧版本事实内容', entities: ['沈星'], keywords: ['旧'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'cf1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    });
    gChapEdit.upsertNpcChapter('沈星', { floorRange: [1, 1], title: '测试章', summary: '旧版本事实摘要', factIds: ['cf1'] });
    assert.equal(gChapEdit.getNpcChapters('沈星').length, 1);
    gChapEdit.updateFact('cf1', { content: '修正后的新事实内容' });
    assert.equal(gChapEdit.getNpcChapters('沈星').length, 0, '#21: updateFact 修改正文必须失效依赖它的阶段结晶');

    // #22: 4 角色群像与单角色补充区块严格服从 maxPromptChars 硬上限
    const gBud = new LongTermEpistemicGraph();
    const fourNpcs = ['甲角色', '乙角色', '丙角色', '丁角色'];
    for (const n of fourNpcs) {
        gBud.registerNpc(n);
        gBud.updateNpcProfile(n, {
            role: `${n}的长长公开身份描述与背景组织名称`,
            appearance: `${n}的细致装束外貌与配饰特征描述`,
            status: `${n}当前所处的复杂局势与临时住所状态`,
            publicTraits: `${n}对外表现出的丰富性格与说话习惯`,
            privateTraits: `${n}严密隐藏在心底绝不能让其他人发现的秘密计划与底细`.repeat(2)
        }, { source: 'manual' });
        for (const other of fourNpcs) {
            if (other !== n) gBud.updateNpcRelation(n, other, { stance: '互相试探', trust: '低', note: `${n}怀疑${other}隐瞒了关键线索并准备反制` }, { source: 'manual' });
        }
        gBud.addCommitment({ content: `${n}承诺在午夜码头交出加密文件并核对暗号`, knowers: [n], triggerLocation: '码头', createdAtMsg: 1 });
        gBud.upsertNpcChapter(n, { floorRange: [1, 5], title: `${n}的早期阶段`, summary: `${n}在前期经历了多轮调查、伏击与暗号对接`.repeat(4), factIds: [] });
    }
    const tightScene = await gBud.buildSceneEpistemicPrompt(fourNpcs, 10, '我们在码头碰面核对暗号', {
        maxPromptChars: 1600,
        presentNpcs: fourNpcs,
        currentLocation: '码头'
    });
    assert.ok(tightScene.length <= 1600, `#22: 4人场景在 1600 预算下必须严格不超限（实际 ${tightScene.length}）`);
    const tightSingle = gBud.buildEpistemicPrompt({
        npcId: '甲角色',
        activeFacts: [],
        historicalFacts: [],
        maxPromptChars: 900,
        queryContext: { presentNpcs: fourNpcs, queryText: '码头暗号', currentLocation: '码头', currentMsgId: 10 }
    });
    assert.ok(tightSingle.length <= 900, `#22: 单角色在 900 预算下必须严格不超限（实际 ${tightSingle.length}）`);

    // #23 & #24 & #25 & #26: 后端备份保留 commitments、JSON 备份完整往返 v1 字段、手动边含 factId 与正确默认值
    const gIo = new LongTermEpistemicGraph();
    gIo.registerNpc('沈星');
    gIo.registerNpc('顾远');
    gIo.updateNpcProfile('沈星', { role: '侦探', privateTraits: '真实代号夜莺' }, { source: 'manual' });
    gIo.updateNpcRelation('沈星', '顾远', { stance: '戒备', trust: '低', note: '举止反常' }, { source: 'manual' });
    const man = gIo.addManualFact({ content: '第12楼发现了密信', messageId: 12, npcIds: ['沈星'], isSecret: true });
    assert.equal(gIo.knowledgeEdges.get('沈星').get(man.factId).factId, man.factId, '#25: addManualFact 边上必须写入 factId');
    // #26: 省略 learnedAtMsg 与 confidence（传 null/undefined）不得变成 0
    gIo.grantManualKnowledge('顾远', man.factId, { sourceType: 'WITNESS', learnedAtMsg: null, confidence: null });
    const guEdge = gIo.knowledgeEdges.get('顾远').get(man.factId);
    assert.equal(guEdge.factId, man.factId, '#25: grantManualKnowledge 边上必须写入 factId');
    assert.equal(guEdge.learnedAtMsg, 12, '#26: 省略 learnedAtMsg 时应默认使用事实楼层 12 而非 0');
    assert.equal(guEdge.confidence, 1.0, '#26: 省略 confidence 时应默认 1.0 而非 0');
    gIo.applyJudgeFeedback({ queryText: '特殊暗语信件', speaker: '沈星', missedCandidates: [{ factId: man.factId, npcId: '沈星' }] });
    gIo.addCommitment({ id: 'c1', content: '约定A：午夜交接', knowers: ['沈星'], triggerLocation: '老茶馆', createdAtMsg: 12 });
    // #28: 同名模型 ID 'c1' 不得覆盖已有约定A
    const cmtB = gIo.addCommitment({ id: 'c1', content: '约定B：明早接头', knowers: ['顾远'], triggerLocation: '码头', createdAtMsg: 13 });
    assert.notEqual(cmtB.id, 'c1', '#28: 模型复用相同 ID 时必须分配新唯一内部 ID');
    assert.equal(gIo.commitments.size, 2, '#28: 两条独立约定均应保留，不得互相覆盖');
    gIo.upsertNpcChapter('沈星', { floorRange: [1, 12], title: '初查密信', summary: '沈星在第12楼找到密信。', factIds: [man.factId] });

    // #23: backend_sync 剥离向量后仍保留 commitments
    const stripped = stripEmbeddingsFromSerialized(gIo.serialize());
    assert.equal(Array.isArray(stripped.commitments) && stripped.commitments.length, 2, '#23: 后端轻量快照必须保留 commitments');

    // #24: exportGraphJson / importGraphJson 完整往返全部 v1 字段
    const exportedJson = exportGraphJson(gIo);
    const gRestored = new LongTermEpistemicGraph();
    await importGraphJson(exportedJson, gRestored);
    assert.equal(gRestored.getNpcProfile('沈星').privateTraits, '真实代号夜莺', '#24: 导入应恢复 profile');
    assert.equal(gRestored.getNpcRelations('沈星')[0]?.stance, '戒备', '#24: 导入应恢复 relations');
    assert.equal(gRestored.commitments.size, 2, '#24: 导入应恢复 commitments');
    assert.equal(gRestored.getNpcChapters('沈星').length, 1, '#24: 导入应恢复 chapters');
    assert.ok(gRestored.knowledgeEdges.get('顾远')?.has(man.factId), '#24/#25: 手动授予的秘密边导入后应保留');
    assert.ok(gRestored.knowledgeEdges.get('沈星')?.get(man.factId)?.learnedTriggers?.length > 0, '#24: 导入应恢复闭环 learnedTriggers');

    // #29: resolveAuditDuplicate 重定向 supersededBy / basisFactIds，防止已过时状态复活
    const gDup = new LongTermEpistemicGraph();
    gDup.registerNpc('沈星');
    await gDup.ingestEvent({
        event: { id: 'd1', messageId: 1, participants: ['沈星'] },
        facts: [
            { id: 'f_keep', content: '钥匙在书桌抽屉里。', entities: ['钥匙'], keywords: ['钥匙'] },
            { id: 'f_drop', content: '钥匙放在书桌抽屉里。', entities: ['钥匙'], keywords: ['钥匙'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_keep', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_drop', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    await gDup.ingestEvent({
        event: { id: 'd2', messageId: 5, participants: ['沈星'] },
        facts: [
            { id: 'f_new', content: '钥匙已经转移到保险柜里。', entities: ['钥匙'], keywords: ['钥匙'], supersedesFactId: 'f_drop' }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    });
    gDup.resolveAuditDuplicate('f_keep', 'f_drop');
    assert.equal(gDup.facts.get('f_keep')?.supersededBy, 'f_new', '#29: 去重合并必须把被删副本的 supersededBy 重定向到保留副本');
    assert.equal(gDup.facts.get('f_new')?.supersedesFactId, 'f_keep', '#29: 新事实的 supersedesFactId 应重定向到保留副本');

    // #30: 删除角色必须从 commitment.knowers 中剥离（保留其他知情者，重加同名角色不再复活旧约定）
    const gDelNpc = new LongTermEpistemicGraph();
    gDelNpc.registerNpc('沈星');
    gDelNpc.registerNpc('林墨');
    gDelNpc.addCommitment({ id: 'shared_cmt', content: '双人暗号', knowers: ['沈星', '林墨'], createdAtMsg: 1 });
    gDelNpc.addCommitment({ id: 'solo_cmt', content: '沈星独自约定', knowers: ['沈星'], createdAtMsg: 1 });
    gDelNpc.removeNpc('沈星');
    assert.equal(gDelNpc.commitments.has('solo_cmt'), false, '#30: 仅被删角色知情的约定应删除');
    assert.deepEqual(gDelNpc.commitments.get('shared_cmt')?.knowers, ['林墨'], '#30: 双人约定应保留另一位合法知情者');
    gDelNpc.addTrackedNpc('沈星');
    assert.equal(gDelNpc.listCommitments({ npcId: '沈星' }).length, 0, '#30: 重新登记同名角色绝不能复活已删旧约定');

    // #31: mergeNpcs 保留视角一致的阶段结晶
    const gMerge = new LongTermEpistemicGraph();
    gMerge.registerNpc('黑衣人');
    gMerge.registerNpc('陆川');
    await gMerge.ingestEvent({
        event: { id: 'm1', messageId: 2, participants: ['黑衣人'] },
        facts: [{ id: 'mf1', content: '黑衣人在雨夜截停马车。', entities: ['黑衣人', '马车'], keywords: ['马车'] }],
        epistemicGrants: [{ npcId: '黑衣人', factId: 'mf1', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    });
    gMerge.upsertNpcChapter('黑衣人', { floorRange: [2, 2], title: '雨夜截车', summary: '雨夜截停马车。', factIds: ['mf1'] });
    gMerge.mergeNpcs('黑衣人', '陆川');
    assert.equal(gMerge.getNpcChapters('陆川').length, 1, '#31: 合并角色应迁移视角兼容的阶段结晶，避免丢失已生成摘要');

    // #34: 同楼层区间不同事实批次生成不同唯一章节 ID
    const idA = buildChapterId('沈星', 10, 10, ['f1', 'f2', 'f3']);
    const idB = buildChapterId('沈星', 10, 10, ['f4', 'f5', 'f6']);
    assert.notEqual(idA, idB, '#34: 高密度同楼层不同事实批次必须拥有不同章节 ID');
}

// Check the requested recovery, not the names of the former per-event flags.
async function testRevisionRebuilds() {
    for (const event of ['message_edited','message_swiped']) {
        const chat = [{name:'林舟',is_user:true,mes:'下一站呢？'},
            {name:'沈星',is_user:false,mes:'船停在码头。',swipe_id:0}];
        const {ctx,handlers,idxSandbox:env} = await bootHarness({chat,withBridge:false});
        Object.assign(ctx,{async saveMetadata(){},async saveChat(){}});
        Object.assign(env.getSettings(),{realtimeBuildMode:'background',autoSeedProfileFromLore:false,
            autoHideCoveredFloors:false});
        const jobs = [];
        env.enqueueSilentTurnExtraction = (id,floor,stamp,source) => jobs.push([id,floor,stamp,source.swipe]);
        const swipe = event === 'message_swiped' ? 1 : 0;
        chat[1] = {...chat[1],mes:'沈星把船票递给了林舟。',swipe_id:swipe};
        await handlers.get(event)(1);
        assert.deepEqual(jobs,[[ctx.chatId,1,floorStamp(chat[1]),swipe]],'#8: 当前候选只调度一次后台重建');
        env.getSettings().realtimeBuildMode = 'inline';
        chat[1] = {...chat[1],mes:'沈星收起了船票。',swipe_id:swipe+Number(event==='message_swiped')};
        await handlers.get(event)(1);
        assert.equal(jobs.length,1,'#8: 仅内联模式不应调度后台重建');
    }
}

function testRemainingContracts() {
    // #11: 双轨抽取规则契约对齐
    const silentMsgs = buildSilentTurnExtractionMessages({ floor: 5, assistantText: '测试正文' });
    assert.ok(silentMsgs[0].content.includes('basisFactIds') && silentMsgs[0].content.includes('noticedCue'), '#11: 静默建图提示词必须含证据字段');
    const indexSrc = runtimeSource();
    assert.ok(indexSrc.includes('profilePatches:') && indexSrc.includes('commitments:'), '#11: 内联规则必须同步引导 v1.0 字段');

    // #7, #8, #9, #10, #12, #16, #17, #18, #27 in index.js
    assert.ok(indexSrc.includes('!markupReport.hadDelta && (bMode === \'background\' || bMode === \'hybrid\')'), '#7: background 模式有内联 delta 时不再重复后台抽取');
    assert.ok(indexSrc.includes('overrideCoveredFloors: exactCoveredFloors'), '#9: 静默抽取按精确完整送审楼层写覆盖戳');
    assert.ok(indexSrc.includes('deferredSilentJobs.set(key') && indexSrc.includes('drainDeferredSilentJobs()'), '#10: 遇忙延迟重试静默建图');
    assert.ok(indexSrc.includes('collectUnseededParticipants('), '#12: 世界书建档按实际登场 participants 触发');
    assert.ok(indexSrc.includes('if (!force && !initSettings.enabled)'), '#16: 插件关闭时停止自动世界书 API 请求');
    assert.ok(!indexSrc.includes('rawMsg.slice(0, 800)'), '#17: 过滤为空时不再回退发送原始文本给世界书对齐');
    assert.ok(indexSrc.includes('upd.addedAbilities?.length > 0 && Array.isArray(pendingRefusedGrants)'), '#18: 世界书补入专长后重审首秀楼拒授边');
    assert.ok(indexSrc.includes('graph.stageJudgeFeedback(stateKey'), '#27: 召回闭环按日志项状态差分，防重复累加惩罚');

    // #32 & #35 in memory_panel.js
    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    assert.ok(panelSrc.includes('const ok = await actions.saveNpcProfile(targetNpc, patch);') && panelSrc.includes('草稿已保留'), '#32: 档案保存被拒绝时提示并保留用户草稿');
    assert.ok(panelSrc.includes('egm-mx-grant-cell') && panelSrc.includes('n.id === preselectNpc'), '#35: 经典矩阵表格未知单元格支持直接授知情并预选角色');
}

async function main() {
    await testP1Fixes();
    await testP2AndP3CoreEngineFixes();
    await testRevisionRebuilds();
    testRemainingContracts();
    console.log('✅ v1.0 Codex 35 项审查修复回归测试全部通过！');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
