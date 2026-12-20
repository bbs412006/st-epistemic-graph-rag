import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { GraphStorage } from '../db_store.js';
import { importGraphJson, exportGraphJson } from '../graph_io.js';
import { extractJsonPayload } from '../backfill.js';
import { EmbeddingService } from '../embedding_service.js';

function makeMockEmbedder(vectorMap = {}, dim = 4) {
    return {
        enabled: true,
        spaceId: '["openai-compatible","https://mock.local/v1","text-embed-mock"]',
        async embedTexts(texts) {
            return texts.map(t => this._vec(t));
        },
        async embedText(t) {
            return this._vec(t);
        },
        _vec(t) {
            for (const [k, v] of Object.entries(vectorMap)) {
                if (String(t).includes(k)) return new Float32Array(v);
            }
            // Deterministic fallback unit-ish vector
            const arr = new Float32Array(dim);
            let h = 0;
            for (let i = 0; i < String(t).length; i++) h = (h * 31 + String(t).charCodeAt(i)) >>> 0;
            arr[h % dim] = 1;
            return arr;
        },
        cosineSimilarity(a, b) {
            if (!a || !b || a.length !== b.length) return 0;
            let dot = 0, na = 0, nb = 0;
            for (let i = 0; i < a.length; i++) {
                dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
            }
            const d = Math.sqrt(na) * Math.sqrt(nb);
            return d === 0 ? 0 : dot / d;
        }
    };
}

// ============================================================================
// 1. A1: ACTOR 豁免 noticedCue 与非 inferenceTarget 能力门控 + 缺席伪冒 ACTOR 必拒
// ============================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈夜', '沈夜');
    g.registerNpc('苏青', '苏青');
    const refused = await g.ingestEvent({
        event: { id: 'ev_a1', messageId: 1, participants: ['沈夜'] },
        facts: [{
            id: 'f_a1',
            content: '沈夜用暗语密码打开了地下室机关',
            entities: ['沈夜', '地下室机关'],
            keywords: ['暗语密码'],
            subtle: true,
            isSecret: true,
            requiresAbilities: ['暗语破译']
        }],
        epistemicGrants: [
            { npcId: '沈夜', factId: 'f_a1', sourceType: 'ACTOR', noticedCue: '' },
            { npcId: '苏青', factId: 'f_a1', sourceType: 'ACTOR', noticedCue: '' }
        ]
    });

    assert.equal(refused.length, 1, '缺席伪冒 ACTOR 应被拒绝');
    assert.equal(refused[0].npcId, '苏青');
    assert.equal(g.knowledgeEdges.get('沈夜').get('f_a1')?.sourceType, 'ACTOR', '本人 ACTOR 无 noticedCue 也必获认知边');
    assert.equal(g.knowledgeEdges.get('苏青').has('f_a1'), false);

    const chat = [
        { is_user: true, mes: '你去地下室了吗？' },
        { is_user: false, name: '沈夜', mes: '沈夜用暗语密码打开了地下室机关。' }
    ];
    g.restrictSceneDetails(chat, '沈夜', chat);
    assert.ok(chat[1].mes.includes('暗语密码'), 'restrictSceneDetails 不应遮蔽本人 ACTOR');
}

// ============================================================================
// 2. A3 + 同分钟 send_date：多条 is_system + 浅拷贝 + 相同 send_date 精确还原
// ============================================================================
{
    const g = new LongTermEpistemicGraph();
    const original = [
        { is_system: true, mes: '[TRANS-AM 归档 0]', send_date: '2026-11-29 05:00' },
        { is_user: true, name: 'User', mes: '第一句', send_date: '2026-11-29 05:00', extra: { tag: 1 } },
        { is_user: false, name: 'Alice', mes: '第一句回复', send_date: '2026-11-29 05:00', extra: { tag: 2 } },
        { is_system: true, mes: '[TRANS-AM 归档 1]', send_date: '2026-11-29 05:00' },
        { is_user: true, name: 'User', mes: '第二句', send_date: '2026-11-29 05:00' },
        { is_user: false, name: 'Alice', mes: '第二句回复', send_date: '2026-11-29 05:00' }
    ];
    // 剥掉 is_system 并对剩余行做浅拷贝且改写 mes（无 extra 引用保留在第 4、5 条）
    const projected = original
        .filter(r => !r.is_system)
        .map(r => ({ is_user: r.is_user, name: r.name, mes: r.mes + '（已剥离）', send_date: r.send_date }));

    const floors = g.sourceFloors(projected, original);
    assert.deepEqual(floors, [1, 2, 4, 5], 'is_system 偏移 + 同分钟 send_date 浅拷贝应 100% 精确还原原始楼层下标');
}

// ============================================================================
// 3. A4 + C2 用户楼包络：10楼悄悄话给 NPC_A，12楼转场找 NPC_B
// ============================================================================
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev_11', messageId: 11, participants: ['NPC_A'], userMsgPresent: ['NPC_A'] },
        facts: [{ id: 'f_11', content: 'NPC_A 答应保密', isSecret: true }],
        epistemicGrants: [{ npcId: 'NPC_A', factId: 'f_11', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_13', messageId: 13, participants: ['NPC_B'], userMsgPresent: ['NPC_B'] },
        facts: [{ id: 'f_13', content: 'NPC_B 接过任务', isSecret: false }],
        epistemicGrants: [{ npcId: 'NPC_B', factId: 'f_13', sourceType: 'ACTOR' }]
    });

    const chat = [];
    for (let i = 0; i <= 13; i++) {
        if (i === 10) chat.push({ is_user: true, mes: '（凑近低声）NPC_A，钥匙在我靴子里。', mes_id: 10 });
        else if (i === 11) chat.push({ is_user: false, name: 'NPC_A', mes: '我明白了，不会告诉别人。', mes_id: 11 });
        else if (i === 12) chat.push({ is_user: true, mes: '（转身来到酒馆）NPC_B，准备出发吧。', mes_id: 12 });
        else if (i === 13) chat.push({ is_user: false, name: 'NPC_B', mes: '好，我这就收拾行囊。', mes_id: 13 });
        else chat.push({ is_user: i % 2 === 0, mes: `日常第${i}楼`, mes_id: i });
    }

    const sanitized = g.sanitizeChatHistoryForNpc(chat, 'NPC_B', 2);
    assert.ok(sanitized[10].mes.includes('历史隔离') && !sanitized[10].mes.includes('靴子里'), 'NPC_B 必须遮蔽第 10 楼悄悄话');
    assert.ok(sanitized[11].mes.includes('历史隔离'), 'NPC_B 必须遮蔽第 11 楼 NPC_A 回应');
    assert.ok(sanitized[12].mes.includes('准备出发吧'), 'NPC_B 必须 100% 保留第 12 楼玩家转场对话');
    assert.ok(sanitized[13].mes.includes('收拾行囊'), 'NPC_B 必须保留第 13 楼自身回应');
}

// ============================================================================
// 4. C1 anchor 引号平衡切句与三级零泄密降级
// ============================================================================
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev_c1', messageId: 2, participants: ['林晚', 'NPC_B'] },
        facts: [{
            id: 'f_c1',
            content: '林晚偷偷把密信塞进了袖袋',
            anchor: '袖袋',
            entities: ['密信'],
            keywords: ['袖袋'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_c1', sourceType: 'ACTOR' }]
    });

    const chat1 = [
        { is_user: true, mes: '你看见了什么？', mes_id: 0 },
        { is_user: false, name: '林晚', mes: '“……她悄悄把它塞进袖袋。”\n接着她又问道：“茶水还热吗？”', mes_id: 2 }
    ];
    g.restrictSceneDetails(chat1, 'NPC_B', chat1);
    assert.ok(chat1[1].mes.includes('【未察觉细节】'), '秘密句应局部替换为【未察觉细节】');
    assert.ok(chat1[1].mes.includes('茶水还热吗？'), '同楼公开对话必须完整保留');
    assert.ok(!chat1[1].mes.includes('塞进袖袋'), '秘密句原文不可泄露');
    assert.ok(!chat1[1].mes.includes('林晚偷偷把密信塞进了袖袋'), '零泄密：绝不泄露 fact.content');

    // 三级降级兜底：anchor/entities/keywords 均不命中时整楼降级，且零泄露 fact.content
    const g2 = new LongTermEpistemicGraph();
    await g2.ingestEvent({
        event: { id: 'ev_c1_fallback', messageId: 1, participants: ['林晚', 'NPC_B'] },
        facts: [{
            id: 'f_c1_fb',
            content: '绝对机密口令是星辰大海',
            anchor: '不存在的锚点',
            entities: ['不存在实体'],
            keywords: ['不存在词'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: '林晚', factId: 'f_c1_fb', sourceType: 'ACTOR' }]
    });
    const chat2 = [
        { is_user: true, mes: '情况如何？', mes_id: 0 },
        { is_user: false, name: '林晚', mes: '她低声念出了一串音节。', mes_id: 1 }
    ];
    g2.restrictSceneDetails(chat2, 'NPC_B', chat2);
    assert.equal(chat2[1].mes, '【本角色未注意到该段细节】');
    assert.ok(!chat2[1].mes.includes('星辰大海'), '整楼降级分支绝不泄露 fact.content');
}

// ============================================================================
// 5. 红队 grantKnowledge 防穿墙、事后物证发现、INFERRED 不污染、RUMOR_FALSE 并列
// ============================================================================
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev_5', messageId: 5, participants: ['甲'] },
        facts: [
            { id: 'f_sec', content: '甲在墙角刻下了暗号', isSecret: true },
            { id: 'f_inf_target', content: '甲准备半夜潜逃', entities: ['甲'], keywords: ['潜逃'], requiresAbilities: ['读心术'] }
        ],
        epistemicGrants: [{ npcId: '甲', factId: 'f_sec', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_7', messageId: 7, participants: ['乙'] },
        facts: []
    });

    // 普通 isSecret 拒签缺席 WITNESS 与无源 HEARSAY
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'WITNESS', learnedAtMsg: 5 }), false);
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'HEARSAY', learnedAtMsg: 6 }), false);
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'HEARSAY', sourceNpc: '丙', learnedAtMsg: 6 }), false);

    // 事后物证发现：空头跨楼倒签拒签（无 noticedCue 或未在场）
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'WITNESS', learnedAtMsg: 7, noticedCue: '' }), false);
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'WITNESS', learnedAtMsg: 8, noticedCue: '看见墙角刻痕' }), false);
    // 在场 + noticedCue 放行
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_sec', sourceType: 'WITNESS', learnedAtMsg: 7, noticedCue: '在墙角发现了新鲜刻痕' }), true);

    // 被拒 INFERRED 不污染 fact.inferenceTarget
    assert.equal(g.grantKnowledge({ npcId: '乙', factId: 'f_inf_target', sourceType: 'INFERRED', learnedAtMsg: 7, basisFactIds: ['f_sec'] }), false);
    assert.equal(g.facts.get('f_inf_target').inferenceTarget, false, '被拒 INFERRED 不得污染 inferenceTarget');

    // RUMOR_FALSE 不覆盖 ACTOR，而是生成 conflictRumor 并列注入，且不触发 isSupersededInNpcMind
    await g.ingestEvent({
        event: { id: 'ev_8', messageId: 8, participants: ['甲', '丙'] },
        facts: [
            { id: 'f_claim', content: '甲亲手敲响了钟楼大钟' },
            { id: 'f_new', content: '大钟昨晚根本没响', supersedesFactId: 'f_claim' }
        ],
        epistemicGrants: [{ npcId: '甲', factId: 'f_claim', sourceType: 'ACTOR' }]
    });
    assert.equal(g.grantKnowledge({
        npcId: '甲', factId: 'f_claim', sourceType: 'RUMOR_FALSE', sourceNpc: '丙',
        learnedAtMsg: 8, distortedContent: '听说钟楼大钟昨晚根本没有响过'
    }), true);
    const actorEdge = g.knowledgeEdges.get('甲').get('f_claim');
    assert.equal(actorEdge.sourceType, 'ACTOR', 'RUMOR_FALSE 不得覆盖 ACTOR 主边');
    assert.equal(actorEdge.conflictRumor?.distortedContent, '听说钟楼大钟昨晚根本没有响过');

    assert.equal(g.grantKnowledge({
        npcId: '甲', factId: 'f_new', sourceType: 'RUMOR_FALSE', sourceNpc: '丙',
        learnedAtMsg: 9, distortedContent: '丙胡说大钟昨晚根本没响'
    }), true);
    const ret = await g.retrieveContextForNpc({ npcId: '甲', queryText: '钟楼大钟', currentMsgId: 10 });
    const claimItem = ret.activeFacts.find(f => f.factId === 'f_claim');
    assert.ok(claimItem, 'RUMOR_FALSE 的取代事实不得触发 isSupersededInNpcMind');
    assert.ok(claimItem.conflictRumor, '检索结果应携带 conflictRumor');
    const prompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts: ret.activeFacts });
    assert.ok(prompt.includes('冲突传言') && prompt.includes('钟楼大钟昨晚根本没有响过'), 'prompt 应并列注入冲突传言');
}

// ============================================================================
// 6. 生命周期与 A8 存储：switchSwipeBranch、shiftFloorsAfterDelete、db_store
// ============================================================================
{
    const embedder = makeMockEmbedder({ '银怀表': [1, 0, 0, 0], '铜钥匙': [0, 1, 0, 0] });
    const g = new LongTermEpistemicGraph(embedder);
    await g.ingestEvent({
        event: { id: 'ev_sw0', messageId: 3, participants: ['甲'] },
        facts: [{ id: 'f_sw0', content: '甲捡到了银怀表' }],
        epistemicGrants: [{ npcId: '甲', factId: 'f_sw0', sourceType: 'ACTOR' }]
    });
    assert.ok(g.facts.get('f_sw0').embedding instanceof Float32Array);

    // 切换到 swipe 1（空），再切回 swipe 0，无损恢复向量
    assert.equal(g.switchSwipeBranch(3, 0, 1), false);
    assert.equal(g.facts.has('f_sw0'), false);
    assert.equal(g.switchSwipeBranch(3, 1, 0), true);
    assert.ok(g.facts.get('f_sw0').embedding instanceof Float32Array, '切回 swipe 0 应无损恢复 Float32Array 向量');

    // shiftFloorsAfterDelete 下标平移 + factSeq 短编号不碰撞
    await g.ingestEvent({
        event: { id: 'ev_del5', messageId: 5, participants: ['甲'] },
        facts: [{ id: 'f_del5', content: '第5楼事件' }],
        epistemicGrants: [{ npcId: '甲', factId: 'f_del5', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_keep6', messageId: 6, participants: ['甲'] },
        facts: [{ id: 'f_keep6', content: '第6楼事件' }],
        epistemicGrants: [{ npcId: '甲', factId: 'f_keep6', sourceType: 'ACTOR' }]
    });
    const seqBefore = g.factSeq;
    g.shiftFloorsAfterDelete(5);
    assert.equal(g.facts.has('f_del5'), false);
    assert.equal(g.facts.get('f_keep6').messageId, 5, '第 6 楼应平移为第 5 楼');
    assert.equal(g.knowledgeEdges.get('甲').get('f_keep6').learnedAtMsg, 5);
    const nextId = g.nextShortId();
    assert.equal(nextId, 'f' + (seqBefore + 1), 'factSeq 短编号严禁回退碰撞');

    // A8 db_store: 重命名聊天零丢失 + 分支聊天 needsBranchClone + truncateFromFloor
    const store = new GraphStorage();
    await store.saveGraphWithUid('chat_main', 'uid-001', g.serialize({ binaryEmbeddings: true }));
    const renamed = await store.loadGraphByMeta('chat_main_renamed', { uid: 'uid-001' });
    assert.equal(renamed.renamedFrom, 'chat_main');
    assert.ok(renamed.graph.facts.length >= 2);

    const branched = await store.loadGraphByMeta('chat_branch_1', { uid: 'uid-001', mainChatId: 'chat_main' });
    assert.equal(branched.needsBranchClone, true);
    assert.equal(branched.branchedFromUid, 'uid-001');
    const branchGraph = new LongTermEpistemicGraph(embedder);
    branchGraph.deserialize(branched.graph);
    branchGraph.truncateFromFloor(5);
    assert.equal(branchGraph.facts.has('f_keep6'), false, '分支截断应移除 >=5 楼事实');
    assert.equal(branchGraph.facts.has('f_sw0'), true, '分支截断应保留 <5 楼事实');
}

// ============================================================================
// 7. 二进制直存、失真边级向量、2-Hop 与小图 1-Hop、maxPromptChars、XML 转义、JSON 容错、探针
// ============================================================================
{
    const embedder = makeMockEmbedder({
        '赤玉坠': [1, 0, 0, 0],
        '红石头': [0.99, 0.1, 0, 0],
        '遗嘱': [0, 1, 0, 0],
        '保险箱': [0, 0, 1, 0]
    });
    const g = new LongTermEpistemicGraph(embedder);

    // 小图 (visible.size = 3) 验证 1-Hop 与 2-Hop
    await g.ingestEvent({
        event: { id: 'ev_vec', messageId: 1, participants: ['甲', '乙'] },
        facts: [
            { id: 'f1', content: '甲藏起了赤玉坠', entities: ['赤玉坠'] },
            { id: 'f2', content: '赤玉坠与遗嘱有关', entities: ['赤玉坠', '遗嘱'] },
            { id: 'f3', content: '遗嘱放在保险箱里', entities: ['遗嘱', '保险箱'] }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f1', sourceType: 'ACTOR' },
            { npcId: '甲', factId: 'f2', sourceType: 'WITNESS' },
            { npcId: '甲', factId: 'f3', sourceType: 'WITNESS' },
            { npcId: '乙', factId: 'f1', sourceType: 'HEARSAY', sourceNpc: '甲', distortedContent: '乙听说甲捡了块红石头' }
        ]
    });

    const updated = await g.ensureDistortedEmbeddings();
    assert.equal(updated, 1, '应为 distortedContent 生成独立边级向量');
    const bin = g.serialize({ binaryEmbeddings: true });
    assert.ok(bin.facts[0][1].embedding instanceof Float32Array, 'binaryEmbeddings: true 应保留原生 Float32Array');
    assert.ok(bin.knowledgeEdges[1][1][0][1].distortedEmbedding instanceof Float32Array, 'distortedEmbedding 应保留原生 Float32Array');

    // 失真边向量同义召回（query "红石头" 命中 乙 的 distortedContent）
    const retYi = await g.retrieveContextForNpc({ npcId: '乙', queryText: '红石头', currentMsgId: 2 });
    assert.equal(retYi.activeFacts[0].factId, 'f1');
    assert.ok(retYi.activeFacts[0].effectiveText.includes('红石头'));

    // 小图 (visible.size = 3) topK=1 时，种子 f1 -> 1-Hop f2 生效（不被高频词阈值误杀）
    const smallMeta = {};
    const retJiaSmall = await g.retrieveContextForNpc({ npcId: '甲', queryText: '赤玉坠', currentMsgId: 2, topK: 1, outMeta:smallMeta });
    assert.deepEqual(retJiaSmall.activeFacts.map(f => f.factId), ['f1']);
    const jiaSmallIds = [...retJiaSmall.activeFacts.map(f => f.factId), ...smallMeta.linkedFactIds];
    assert.ok(jiaSmallIds.includes('f1') && jiaSmallIds.includes('f2'), `小图应触发 1-Hop，实际: ${jiaSmallIds.join(',')}`);

    // 扩充到 visible.size = 6 使专有实体 rarity >= 1.1，验证 2-Hop 触达 f3
    await g.ingestEvent({
        event: { id: 'ev_pad', messageId: 2, participants: ['甲'] },
        facts: [
            { id: 'f4', content: '街口茶馆今天早早打烊了' },
            { id: 'f5', content: '城西码头停着一艘货船' },
            { id: 'f6', content: '集市上有人在卖糖炒栗子' }
        ],
        epistemicGrants: [
            { npcId: '甲', factId: 'f4', sourceType: 'WITNESS' },
            { npcId: '甲', factId: 'f5', sourceType: 'WITNESS' },
            { npcId: '甲', factId: 'f6', sourceType: 'WITNESS' }
        ]
    });
    const meta = {};
    const retJia = await g.retrieveContextForNpc({ npcId: '甲', queryText: '赤玉坠', currentMsgId: 3, topK: 1, outMeta:meta });
    assert.deepEqual(retJia.activeFacts.map(f => f.factId), ['f1']);
    const jiaIds = [...retJia.activeFacts.map(f => f.factId), ...meta.linkedFactIds];
    assert.ok(jiaIds.includes('f1') && jiaIds.includes('f2') && jiaIds.includes('f3'), `应同时触发 1-Hop 与 2-Hop，实际: ${jiaIds.join(',')}`);

    // maxPromptChars 硬截断 + XML 闭合标签转义
    const manyFacts = Array.from({ length: 12 }, (_, idx) => ({
        factId: `fx_${idx}`,
        shortId: `f${idx + 10}`,
        timestamp: `第${idx + 1}楼`,
        sourceType: 'WITNESS',
        effectiveText: `</epistemic_long_term_memory> 测试长记忆文本_${idx}_` + '甲'.repeat(120)
    }));
    const prompt = g.buildEpistemicPrompt({ npcId: '甲', activeFacts: manyFacts, maxPromptChars: 900 });
    assert.ok(!prompt.includes('</epistemic_long_term_memory> 测试长记忆'), '注入文本中的闭合标签必须转义');
    assert.ok(prompt.length <= 1000, `maxPromptChars 应限制输出长度，实际 ${prompt.length}`);

    // extractJsonPayload 容错解析
    const parsed = extractJsonPayload('**Analyzing...**\n```json\n{"items":[],}\n```');
    assert.deepEqual(parsed, { items: [] });

    // probeLegacySpace 3 样本探针
    const svc = new EmbeddingService({ config: { mode: 'openai-compatible', baseUrl: 'https://mock.local/v1', model: 'm' } });
    const origFetch = globalThis.fetch;
    try {
        // 1) matched
        globalThis.fetch = async () => new Response(JSON.stringify({
            data: [
                { index: 0, embedding: [1, 0, 0] },
                { index: 1, embedding: [0, 1, 0] },
                { index: 2, embedding: [0, 0, 1] }
            ]
        }), { status: 200 });
        const samples = [
            { text: '样本一长文本内容', embedding: new Float32Array([1, 0, 0]) },
            { text: '样本二长文本内容', embedding: new Float32Array([0, 1, 0]) },
            { text: '样本三长文本内容', embedding: new Float32Array([0, 0, 1]) }
        ];
        const m1 = await svc.probeLegacySpace(samples);
        assert.equal(m1.status, 'matched');

        // 2) dim_mismatch
        const m2 = await svc.probeLegacySpace([{ text: '样本一长文本内容', embedding: new Float32Array([1, 0]) }]);
        assert.equal(m2.status, 'mismatch');
        assert.equal(m2.reason, 'dim_mismatch');

        // 3) cosine_low
        const m3 = await svc.probeLegacySpace([{ text: '样本一长文本内容', embedding: new Float32Array([0, 1, 0]) }]);
        assert.equal(m3.status, 'mismatch');
        assert.equal(m3.reason, 'cosine_low');

        // 4) error (401)
        const svcErr = new EmbeddingService({ config: { mode: 'openai-compatible', baseUrl: 'https://mock.local/v1', model: 'm2' } });
        globalThis.fetch = async () => new Response('unauthorized', { status: 401 });
        const m4 = await svcErr.probeLegacySpace(samples);
        assert.equal(m4.status, 'error');
    } finally {
        globalThis.fetch = origFetch;
    }
}

console.log('[PASS] verify_roundtable_core: A1/A3/A4+C2/C1/红队/生命周期+A8/向量+2Hop+探针全部通过');
