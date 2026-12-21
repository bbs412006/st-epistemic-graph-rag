import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import {
    estimateBackfillTokens,
    estimateBatchTokens,
    resolveBackfillBudget,
    nextBatch,
    formatEmptySmartBackfillMessage,
    floorStamp
} from '../backfill.js';
import { detectProviderModelInfo } from '../provider_api.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { relationView } from '../persona_link.js';
import { bootHarness } from './host_fixture.mjs';
import { icon as panelIcon } from '../ui_art.js';

// ============================================================================
// 1. 路人 / 退场角色移入背景（archivedNpcs）
// ============================================================================
test('Item 1: archivedNpcs 软归档保留历史与别名，隔离召回/关系/矩阵/合并，导出与后端同步无损恢复', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星', '沈星', ['阿星']);
    graph.registerNpc('老张', '老张', ['张掌柜']);
    await graph.ingestEvent({
        event: { id: 'evt_1', messageId: 1, participants: ['沈星', '老张'], timestamp: '第1天' },
        facts: [
            { id: 'f_tea', content: '老张给沈星倒了一杯龙井茶。', entities: ['老张', '沈星', '龙井茶'], keywords: ['龙井茶'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_tea', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '老张', factId: 'f_tea', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });
    graph.updateNpcRelation('沈星', '老张', { stance: '客气', note: '茶馆掌柜' }, { floor: 1, source: 'story' });

    // 移入背景
    assert.equal(graph.archiveNpc('张掌柜'), '老张');
    assert.equal(graph.isNpcArchived('老张'), true);
    assert.equal(graph.isNpcArchived('张掌柜'), true);
    // 别名仍可解析到原规范 ID
    assert.equal(graph.resolveNpcId('张掌柜'), '老张');
    // 归档期间不参与检索与提示词
    const rArchived = await graph.retrieveContextForNpc({ npcId: '老张', queryText: '龙井茶', currentMsgId: 5 });
    assert.equal(rArchived.activeFacts.length, 0);
    assert.equal(graph.buildEpistemicPrompt({ npcId: '老张', activeFacts: [{ factId: 'f_tea', effectiveText: '老张给沈星倒了一杯龙井茶。', sourceType: 'ACTOR', messageId: 1 }] }), '');
    const scenePrompt = await graph.buildSceneEpistemicPrompt(['沈星', '老张'], 5, '龙井茶');
    assert.ok(scenePrompt.includes('沈星'));
    assert.doesNotMatch(scenePrompt, /scene_npcs="[^"]*老张/);
    // 归档期间拒绝自动新增知识边与故事关系写入，拒绝直接合并
    await graph.ingestEvent({
        event: { id: 'evt_2', messageId: 2, participants: ['老张'], timestamp: '第2天' },
        facts: [{ id: 'f_new', content: '老张擦了擦柜台。', entities: ['老张'], keywords: ['柜台'] }],
        epistemicGrants: [{ npcId: '老张', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    });
    assert.equal(graph.knowledgeEdges.get('老张')?.has('f_new'), false);
    assert.equal(graph.updateNpcRelation('老张', '沈星', { stance: '疏远' }, { floor: 2, source: 'story' }).changed, false);
    assert.throws(() => graph.mergeNpcs('老张', '沈星'), /背景角色/);

    // 矩阵视图和关系视图均不显示已移入背景的角色
    const matrix = graph.knowledgeView({ chatId: 'c1', maxFloor: 5 }).page(20);
    assert.deepEqual(matrix.allNpcs.map(n => n.id), ['沈星']);
    const rels = relationView(graph, { chatId: 'c1', maxFloor: 5, stamp: 's1' });
    assert.equal(rels.people.some(p => p.id === '老张'), false);

    // 后端同步去向量快照 + JSON 导出/导入往返必须无损保留归档状态与历史知情边
    const stripped = stripEmbeddingsFromSerialized(graph.serialize());
    assert.deepEqual(stripped.archivedNpcs, ['老张']);
    const gFromSync = new LongTermEpistemicGraph(null);
    gFromSync.deserialize(stripped);
    assert.equal(gFromSync.isNpcArchived('老张'), true);
    assert.equal(gFromSync.knowledgeEdges.get('老张')?.has('f_tea'), true);

    const exported = exportGraphJson(graph);
    const gFromIo = new LongTermEpistemicGraph(null);
    await importGraphJson(exported, gFromIo);
    assert.equal(gFromIo.isNpcArchived('老张'), true);
    assert.equal(gFromIo.knowledgeEdges.get('老张')?.has('f_tea'), true);

    // 恢复活跃后历史记忆立即可召回
    assert.equal(gFromIo.restoreNpc('老张'), '老张');
    assert.equal(gFromIo.isNpcArchived('老张'), false);
    const rRestored = await gFromIo.retrieveContextForNpc({ npcId: '老张', queryText: '龙井茶', currentMsgId: 5 });
    assert.ok(rRestored.activeFacts.some(f => f.factId === 'f_tea'));
});

test('Item 1 (panel/actions): wandActions archiveNpc/restoreNpc 与拦截器排除背景角色', async () => {
    const h = await bootHarness({
        chatId: 'archive-actions-chat',
        chat: [
            { is_user: false, name: '沈星', mes: '沈星与路人甲在渡口见面。' },
            { is_user: true, name: '林舟', mes: '路人甲呢？沈星我们走。' }
        ]
    });
    const { graph, idxSandbox } = h;
    graph.registerNpc('沈星');
    graph.registerNpc('路人甲');
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['沈星', '路人甲'] },
        facts: [{ id: 'f0', content: '路人甲递来渡口船票。', entities: ['路人甲', '船票'], keywords: ['船票'] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f0', sourceType: 'WITNESS', learnedAtMsg: 0 },
            { npcId: '路人甲', factId: 'f0', sourceType: 'ACTOR', learnedAtMsg: 0 }
        ]
    });
    await h.wandActions.archiveNpc('路人甲');
    const st1 = h.wandActions.getState();
    assert.deepEqual(st1.inspector.npcs.map(n => n.id), ['沈星']);
    assert.deepEqual(st1.inspector.archivedNpcs.map(n => n.id), ['路人甲']);
    assert.equal(st1.inspector.archivedNpcCount, 1);

    await h.wandActions.restoreNpc('路人甲');
    const st2 = h.wandActions.getState();
    assert.equal(st2.inspector.archivedNpcCount, 0);
    assert.ok(st2.inspector.npcs.some(n => n.id === '路人甲'));
});

// ============================================================================
// 2. visibleFullFloors 接线 + 1-Hop 桥接 + 状态栏 HTML 检索词剥离
// ============================================================================
test('Item 2: visibleFullFloors 排除已全文可见近楼并做 1-Hop 桥接，短聊自动回退，查询剥离状态栏标签', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    // 远期已滑出窗口的隐藏楼（floor 1）与近期可见楼（floor 22）共享实体「铜钥匙」
    await graph.ingestEvent({
        event: { id: 'ev_old', messageId: 1, participants: ['沈星'], timestamp: '第1天' },
        facts: [
            { id: 'f_old_key', content: '沈星把铜钥匙藏在钟楼砖缝里。', entities: ['铜钥匙', '钟楼'], keywords: ['铜钥匙', '钟楼', '砖缝'] }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_old_key', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    });
    await graph.ingestEvent({
        event: { id: 'ev_old2', messageId: 2, participants: ['沈星'], timestamp: '第1天' },
        facts: [
            { id: 'f_old_map', content: '沈星在旧港码头记下三号库房路线图。', entities: ['旧港码头', '库房'], keywords: ['路线图', '库房'] }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_old_map', sourceType: 'ACTOR', learnedAtMsg: 2 }]
    });
    await graph.ingestEvent({
        event: { id: 'ev_recent', messageId: 22, participants: ['沈星'], timestamp: '第5天' },
        facts: [
            { id: 'f_recent_box', content: '沈星发现储物箱需要铜钥匙才能打开。', entities: ['储物箱', '铜钥匙'], keywords: ['储物箱', '铜钥匙'] }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_recent_box', sourceType: 'ACTOR', learnedAtMsg: 22 }]
    });

    // 长聊场景：floor 22 已全文可见，且隐藏旧记忆充足；查询只提到「储物箱」时应排除 floor 22 本身，但以 floor 22 为 1-Hop 桥接种子拉出 floor 1 的铜钥匙藏匿位置！
    const resLong = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '我们怎么打开那个储物箱？',
        currentMsgId: 23,
        topK: 4,
        visibleFullFloors: new Set([22]),
        fallbackToVisible: true
    });
    assert.equal(resLong.activeFacts.some(f => f.factId === 'f_recent_box'), false, '已全文可见的近楼不应占用主召回槽位');
    assert.equal(resLong.activeFacts.some(f => f.factId === 'f_old_key'), true, '近楼应作为 1-Hop 桥接种子拉出远期关联旧记忆');

    // 短聊场景：所有记忆都在可见窗口内时，fallbackToVisible=true 自动回退，不返回空白
    const resShort = await graph.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '储物箱',
        currentMsgId: 23,
        topK: 4,
        visibleFullFloors: new Set([1, 2, 22]),
        fallbackToVisible: true
    });
    assert.ok(resShort.activeFacts.length >= 1, '短聊全可见时应平滑回退保留召回');

    // 状态栏标签剥离验证
    const h = await bootHarness({
        chatId: 'status-strip-chat',
        chat: [
            { is_user: false, name: '沈星', mes: '码头起雾了。<magazine_status>好感度99 体力100 秘密道具</magazine_status><hud>HP:100</hud>' },
            { is_user: true, name: '林舟', mes: '往前走。' }
        ]
    });
    const q = h.idxSandbox.buildCleanQuery(h.ctx.chat, [0, 1], '', true);
    assert.ok(q.includes('码头起雾了'));
    assert.doesNotMatch(q, /magazine_status|好感度99|HP:100/);
});

// ============================================================================
// 3, 4, 5. Token 预算批量回填 + 二分拆批 + 大总结 regroup 原子替换 + 0 候选诊断
// ============================================================================
test('Item 3 & 5: estimateTokens / resolveBackfillBudget / nextBatch Token 预算 / detectProviderModelInfo / 空回填诊断', () => {
    assert.ok(estimateBackfillTokens('沈星在码头找到了一把铜钥匙') >= 10);
    assert.equal(resolveBackfillBudget({ model: 'gemini-4-helium' }).inputTokens, 100000);
    assert.equal(resolveBackfillBudget({ model: 'claude-sonnet-4' }).inputTokens, 100000);
    assert.equal(resolveBackfillBudget({ model: 'deepseek-v3' }).inputTokens, 48000);
    assert.equal(resolveBackfillBudget({ batchTokens: 12000 }).inputTokens, 12000);
    assert.equal(resolveBackfillBudget({ batchTokens: 100 }).inputTokens, 1500);
    assert.equal(resolveBackfillBudget({ batchTokens: 999999 }).inputTokens, 200000);

    const g = new LongTermEpistemicGraph(null);
    const sources = Array.from({ length: 6 }, (_, i) => ({
        key: `eg-backfill:["chat",${i}]:0`,
        stamp: `st${i}`,
        refs: [[i, `fs${i}`]],
        text: '中'.repeat(600)
    }));
    // 传统默认调用仍保持 2 条 / 3600 字兼容
    assert.equal(nextBatch(sources, g).length, 2);
    // Token 预算模式按估算 token 合并批量
    const bLarge = nextBatch(sources, g, { maxTokens: 4000, overheadTokens: 500, perSourceOverheadTokens: 20, maxCount: 20 });
    assert.equal(bLarge.length, 5);
    assert.ok(estimateBatchTokens(bLarge, { overheadTokens: 500 }) <= 4000);

    assert.deepEqual(detectProviderModelInfo({ mode: 'openai-compatible', model: 'gemini-4-helium' }, {}), { model: 'gemini-4-helium', maxContext: 0 });
    assert.deepEqual(
        detectProviderModelInfo({ mode: 'tavern' }, { chatCompletionSettings: { chat_completion_source: 'makersuite', google_model: 'gemini-3.1-pro' }, maxContext: 64000 }),
        { model: 'gemini-3.1-pro', maxContext: 64000 }
    );

    const emptyMsg = formatEmptySmartBackfillMessage({
        tailReserve: 16,
        diagnostics: { skippedFloors: [{ floor: 2, status: 'include_miss' }], includeMissCount: 1 }
    });
    assert.match(emptyMsg, /保留最近 16 楼原文/);
    assert.match(emptyMsg, /未命中正文包含规则/);
});

test('Item 3 (live split) & Item 4 (regroup 原子替换): 大批超限自动二分拆批 + 重组总结失败保留原记忆', async () => {
    const mkRow = text => ({ is_user: false, is_system: false, name: '沈星', mes: text, swipe_id: 0, extra: {} });
    const chat = [
        mkRow('沈星在甲板拾到一枚铜币。'),
        mkRow('沈星走进货舱点亮油灯。'),
        mkRow('沈星在木箱底找到半张海图。'),
        mkRow('沈星将海图折好收进风衣口袋。')
    ];
    const h = await bootHarness({ chatId: 'token-split-chat', chat });
    Object.assign(h.idxSandbox, { LongTermEpistemicGraph });
    Object.assign(h.ctx, { saveMetadata: async () => {}, saveChat: async () => {} });
    Object.assign(h.idxSandbox.getSettings(), {
        enabled: true,
        autoHideCoveredFloors: false,
        backfillBatchTokens: 20000
    });
    const batchSizes = [];
    h.idxSandbox.generateSummary = async (_cfg, { prompt }) => {
        const sources = [...prompt.matchAll(/^SOURCE (\d+)\n([^\n]+)/gm)];
        batchSizes.push(sources.length);
        // 首次收到 >= 3 条的大批时模拟 MAX_TOKENS 截断，验证二分拆批到 2 条后成功并自适应缩小后续批次
        if (sources.length >= 3) {
            const err = new Error('output limit');
            err.code = 'MAX_TOKENS';
            throw err;
        }
        return JSON.stringify({
            items: sources.map((m, idx) => ({
                source: Number(m[1]),
                participants: ['沈星'],
                facts: [{ id: `a${idx}`, content: m[2], quote: m[2] }],
                grants: [{ npcId: '沈星', factId: `a${idx}`, sourceType: 'ACTOR', quote: m[2] }]
            }))
        });
    };
    const res = await h.idxSandbox.startBackfill('gap');
    assert.equal(res.completed, 4);
    assert.equal(batchSizes[0], 4, '初始应按大 Token 预算合并全部 4 条');
    assert.equal(batchSizes[1], 2, '截断后应二分拆批为 2 条');
    assert.equal(batchSizes[2], 2, '自适应缩容后后续批次直接以 2 条完成，不再撞超限');

    // Item 4: 验证大总结书重组条目提取返回空事实时，原总结记忆完好保留不被清空
    const META = 'ta_big_summary_v1';
    const bChat = [
        { is_user: false, is_system: true, name: '沈星', mes: '旧剧情一：沈星买下旧钟表。', extra: { [META]: { batch: 'b1', floor: 0 } } },
        { is_user: false, is_system: true, name: '沈星', mes: '旧剧情二：沈星修好钟表发条。', extra: { [META]: { batch: 'b1', floor: 1 } } }
    ];
    const h2 = await bootHarness({ chatId: 'regroup-atomic-chat', chat: bChat });
    Object.assign(h2.idxSandbox, { LongTermEpistemicGraph });
    h2.ctx.chatMetadata = { [META]: { book: 'SUM_BOOK' } };
    let bookEntries = [
        {
            uid: 1,
            name: '批次1',
            enabled: true,
            content: '沈星在老街买下了一块旧钟表。',
            extra: { [META]: { batch: 'b1', source: [[0, floorStamp(bChat[0])]] } }
        }
    ];
    h2.ctx.loadWorldInfo = async () => ({ entries: Object.fromEntries(bookEntries.map(e => [String(e.uid), e])) });
    h2.ctx.saveMetadata = async () => {};
    h2.ctx.saveChat = async () => {};
    h2.idxSandbox.generateSummary = async () => JSON.stringify({
        items: [{
            source: 0,
            participants: ['沈星'],
            facts: [{ id: 'old1', content: '沈星在老街买下了一块旧钟表。', quote: '沈星在老街买下了一块旧钟表。' }],
            grants: [{ npcId: '沈星', factId: 'old1', sourceType: 'ACTOR', quote: '沈星在老街买下了一块旧钟表。' }]
        }]
    });
    const firstBook = await h2.idxSandbox.startBackfill('book');
    assert.equal(firstBook.completed, 1);
    assert.equal(h2.graph.facts.size, 1);

    // 模拟三红重组了同一批号内容，但新提取返回 0 事实 -> 必须报错并保留原总结记忆
    bookEntries = [
        {
            uid: 1,
            name: '批次1',
            enabled: true,
            content: '沈星在老街买下旧钟表并修好发条。',
            extra: { [META]: { batch: 'b1', source: [[0, floorStamp(bChat[0])], [1, floorStamp(bChat[1])]] } }
        }
    ];
    h2.idxSandbox.generateSummary = async () => JSON.stringify({ items: [{ source: 0, participants: ['沈星'], facts: [], grants: [] }] });
    await assert.rejects(() => h2.idxSandbox.startBackfill('book'), /保留原总结记忆/);
    assert.equal(h2.graph.facts.size, 1, '重组失败后原总结记忆必须完好保留');
});

// ============================================================================
// 6. 无归属事件标为「旁白背景」按需召回（narratorBackground + <narrator_memory>）
// ============================================================================
test('Item 6: narratorBackground 零边约束、秘密二次确认、<narrator_memory> 召回与导出往返', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('沈星');
    await graph.ingestEvent({
        event: { id: 'ev_world', messageId: 1, participants: [], timestamp: '第1天·夜' },
        facts: [
            { id: 'f_quake', content: '北郊矿山发生轻微余震，铁轨出现裂缝。', entities: ['北郊矿山', '铁轨'], keywords: ['余震', '铁轨'], isSecret: false },
            { id: 'f_hidden_bomb', content: '钟楼地下室藏着一枚定时引信。', entities: ['钟楼', '引信'], keywords: ['引信', '地下室'], isSecret: true }
        ],
        epistemicGrants: []
    });
    await graph.ingestEvent({
        event: { id: 'ev_owned', messageId: 1, participants: ['沈星'], timestamp: '第1天·夜' },
        facts: [
            { id: 'f_owned', content: '沈星把日记锁进了抽屉。', entities: ['沈星', '日记'], keywords: ['日记'], isSecret: false }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_owned', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    });

    // 只有零知情边事实进入候选
    const cands = graph.listNarratorCandidates();
    assert.deepEqual(cands.map(c => c.id).sort(), ['f_hidden_bomb', 'f_quake']);
    // 有知情边的事实禁止标记为旁白背景
    assert.throws(() => graph.setNarratorBackground('f_owned', true), /已存在角色知情边/);

    // 默认未勾选时不产生 <narrator_memory>
    assert.equal(graph.buildNarratorBlock('北郊矿山铁轨情况如何', 5, 1000), '');

    // 勾选普通无归属事实为旁白背景 -> 在场景模式和单角色模式下均按需输出 <narrator_memory>
    assert.equal(graph.setNarratorBackground('f_quake', true), true);
    const sceneOnlyNarrator = await graph.buildSceneEpistemicPrompt([], 5, '北郊矿山铁轨');
    assert.ok(sceneOnlyNarrator.includes('<narrator_memory>'));
    assert.ok(sceneOnlyNarrator.includes('Narration only. NPCs need independent knowledge.'));
    assert.ok(sceneOnlyNarrator.includes('北郊矿山发生轻微余震'));

    const singlePrompt = graph.buildEpistemicPrompt({
        npcId: '沈星',
        activeFacts: [{ factId: 'f_owned', effectiveText: '沈星把日记锁进了抽屉。', sourceType: 'ACTOR', messageId: 1 }],
        queryText: '北郊矿山铁轨',
        queryContext: { currentMsgId: 5 }
    });
    assert.ok(singlePrompt.includes('<narrator_memory>'));
    assert.ok(singlePrompt.includes('北郊矿山发生轻微余震'));

    // 秘密条目通过 wandActions 必须二次确认
    const h = await bootHarness({
        chatId: 'narrator-actions-chat',
        chat: [{ is_user: false, name: '旁白', mes: '钟楼地下室藏着一枚定时引信。' }]
    });
    await h.graph.ingestEvent({
        event: { id: 'ev_sec', messageId: 0, participants: [] },
        facts: [{ id: 'f_sec', content: '钟楼地下室藏着一枚定时引信。', entities: ['钟楼', '引信'], keywords: ['引信'], isSecret: true }],
        epistemicGrants: []
    });
    await assert.rejects(
        () => h.wandActions.setNarratorBackground('narrator-actions-chat', 'f_sec', true, false),
        /先确认/
    );
    await h.wandActions.setNarratorBackground('narrator-actions-chat', 'f_sec', true, true);
    assert.equal(h.graph.facts.get('f_sec').narratorBackground, true);

    // 若秘密事实后续获得了角色知情边，buildNarratorBlock 自动停止输出，防止绕过知情边界
    h.graph.registerNpc('沈星');
    assert.equal(h.graph.grantManualKnowledge('沈星', 'f_sec', { sourceType: 'WITNESS', learnedAtMsg: 2 }), true);
    assert.equal(h.graph.buildNarratorBlock('钟楼引信', 3, 1000), '');

    // 序列化 & JSON 导出/导入往返保留 narratorBackground
    const exported = exportGraphJson(graph);
    const g2 = new LongTermEpistemicGraph(null);
    await importGraphJson(exported, g2);
    assert.equal(g2.facts.get('f_quake').narratorBackground, true);
    assert.equal(g2.facts.get('f_hidden_bomb').narratorBackground, false);
});

// ============================================================================
// 7. 实测审计回归：展开旁白折叠卡、日志 opType 中文化、桥接活跃计数、单角色沙盒旁白与图标规范
// ============================================================================
test('Audit fixes: 旁白折叠卡 toggle 无异常、规范徽章/图标、opType 全中文化、桥接 npcCount 与沙盒一致性', async () => {
    const h = await bootHarness({
        chatId: 'audit-regression-chat',
        chat: [
            { is_user: false, name: '沈星', mes: '码头起雾，远方钟楼敲响。' },
            { is_user: true, name: '林舟', mes: '钟楼怎么响了？' }
        ]
    });
    // 0. 首轮开局（#2 生成前）：触发真实拦截器，确认写入 recallSkipped: true 诊断记录且不计入待评分
    await h.idxSandbox.globalThis.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, () => {}, 'normal');
    const preLogs = h.wandActions.getLogs();
    assert.equal(preLogs.entries.filter(e => e.kind === 'recall' && e.recallSkipped === true).length, 1, '首轮应生成带 recallSkipped: true 的生成校验记录');
    assert.equal(preLogs.summary.unratedRecallCount, 0, '首轮免召回不得计入未评分总数');

    h.graph.registerNpc('沈星');
    h.graph.registerNpc('路人甲');
    await h.graph.ingestEvent({
        event: { id: 'ev_1', messageId: 0, participants: ['沈星', '路人甲'] },
        facts: [
            { id: 'f_s1', content: '沈星检查了货船缆绳。', entities: ['沈星', '货船'], keywords: ['缆绳'] },
            { id: 'f_nb1', content: '远方钟楼在正午之前突兀敲响了三下。', entities: ['钟楼'], keywords: ['钟楼', '敲响'], isSecret: false },
            { id: 'f_nb2', content: '地下室备用阀门悄然渗水。', entities: ['地下室', '阀门'], keywords: ['渗水'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_s1', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '路人甲', factId: 'f_s1', sourceType: 'WITNESS', learnedAtMsg: 0 }
        ]
    });

    // 1. 归档路人甲 -> 桥接 status().npcCount 必须与活跃角色数一致，同时附带 archivedNpcCount
    await h.wandActions.archiveNpc('路人甲');
    const bridgeStatus = h.idxSandbox.globalThis.__haroMemory__?.status?.();
    assert.equal(bridgeStatus?.npcCount, 1, '桥接 npcCount 应仅统计活跃角色');
    assert.equal(bridgeStatus?.archivedNpcCount, 1, '桥接应单独报告 archivedNpcCount');

    // 2. 启用旁白背景 + 核心记忆 -> 校验单角色沙盒预演 <narrator_memory> 且拒绝/过滤背景角色
    await h.wandActions.toggleFactCore('f_s1', true);
    await h.wandActions.setNarratorBackground('audit-regression-chat', 'f_nb1', true, false);
    const singlePg = await h.wandActions.runRecallPlayground({
        isSceneMode: false,
        speaker: '沈星',
        queryText: '钟楼敲响三下'
    });
    assert.ok(singlePg.prompt.includes('<narrator_memory>'), '单角色召回沙盒应与真实发送一致，预演 <narrator_memory>');
    assert.ok(singlePg.prompt.includes('远方钟楼在正午之前突兀敲响了三下'));
    await assert.rejects(
        () => h.wandActions.runRecallPlayground({ isSceneMode: false, speaker: '路人甲', queryText: '缆绳' }),
        /活跃测试角色/
    );
    const scenePg = await h.wandActions.runRecallPlayground({
        isSceneMode: true,
        sceneNpcs: ['沈星', '路人甲'],
        queryText: '钟楼敲响'
    });
    assert.deepEqual(scenePg.sceneNpcs, ['沈星'], '群像沙盒手动名单应过滤已归档背景角色');

    // 3. 记忆页无需处理待办。矩阵可以查看来源、手动停用或复核秘密。
    h.uiSandbox.openMemoryCenter('memories');
    await new Promise(r => setTimeout(r, 0));
    assert.equal(h.panel.querySelector('[data-wb="narratorSection"]'), null);
    await h.panel.dispatch('click', h.panel.querySelector('[role="tab"][data-tab="matrix"]'));
    const detail=h.panel.querySelector('[data-state="matrixDetail"]');
    const info=async id=>{
        const button=h.panel.querySelector('[data-action="matrixFactInfo"][data-fact-id="'+id+'"]');
        assert.ok(button,id);
        await h.panel.dispatch('click',button);
    };
    await info('f_nb2');
    assert.match(detail.textContent,/地下室备用阀门/);
    assert.equal(detail.querySelector('[data-action="toggleNarratorBackground"]').dataset.secret,'true');
    await info('f_nb1');
    assert.match(detail.textContent,/手动启用/);
    await h.panel.dispatch('click',detail.querySelector('[data-action="toggleNarratorBackground"]'));
    assert.equal(h.graph.facts.get('f_nb1').narratorChoice,'off');

    assert.ok(panelIcon('stack').includes('egm-ico'), 'stack 图标应存在于 ui_art.js');
    assert.ok(panelIcon('hide').includes('egm-ico'), 'hide 图标应存在于 ui_art.js');
    assert.ok(panelIcon('book').includes('egm-ico'), 'book 图标应存在于 ui_art.js');
    assert.ok(h.panel.querySelector('[data-fold="backfillBatch"] [data-config-field="backfillBatchTokens"]'), '回填批量预算折叠卡应存在');

    // 切到日志页校验所有新 opType 均为中文标签（无 fact_core / npc_archive / narrator_bg 裸英文）
    // 同时确认首轮免召回记录渲染为「首轮免召回」、不显示「批量评分 (1)」
    await h.panel.dispatch('click', h.panel.querySelector('[role="tab"][data-tab="logs"]'));
    await new Promise(r => setTimeout(r, 0));
    const logsHtml = h.panel.querySelector('[data-state="logsList"]')?.textContent || '';
    assert.ok(logsHtml.includes('核心记忆'), 'fact_core 应渲染为「核心记忆」');
    assert.ok(logsHtml.includes('背景角色'), 'npc_archive 应渲染为「背景角色」');
    assert.ok(logsHtml.includes('旁白背景'), 'narrator_bg 应渲染为「旁白背景」');
    assert.ok(logsHtml.includes('首轮免召回'), '首轮跳过召回记录应渲染为「首轮免召回」而非误导性 0 条召回');
    assert.ok(logsHtml.includes('待回复后补建开场'), '首轮免召回仍需说明回复后补建开场');
    assert.equal(h.panel.querySelector('[data-action="judgePendingLogs"]')?.textContent?.trim(), '批量评分', '首轮免召回不得计入批量评分数量');
    assert.doesNotMatch(logsHtml, /\b(fact_core|npc_archive|npc_restore|narrator_bg|followup_review)\b/);
});
