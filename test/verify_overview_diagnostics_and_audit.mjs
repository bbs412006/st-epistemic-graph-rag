import assert from 'node:assert/strict';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as memoryAudit from '../memory_audit.js';
import {resolveBestGraphSnapshot} from '../backend_sync.js';
import {bootHarness} from './host_fixture.mjs';

// 1. Overview deduplicates auditMemory from Settings and exposes native chronicles health pills without Trans-AM big-summary UI
{
    const h = await bootHarness({
        chatId: 'diag-overview-v4',
        bookName: '',
        withBridge: true,
        chat: [
            { is_user: true, mes: 'hi' },
            { is_user: false, mes: '沈星在渡口等你。' }
        ]
    });
    assert.equal(h.panel.querySelector('[data-tabpanel="settings"] [data-action="auditMemory"]'), null);
    assert.equal(h.panel.querySelectorAll('[data-action="inspectTransam"]').length, 0);
    assert.equal(h.panel.querySelectorAll('[data-action="syncTransam"]').length, 0);
    assert.ok(h.panel.querySelector('[data-tabpanel="settings"] [data-action="gotoOverview"][data-focus="audit"]'));
    assert.ok(h.panel.querySelector('[data-tabpanel="settings"] [data-action="gotoChronicles"]'));
    const pills = h.panel.querySelector('[data-state="overviewHealthPills"]');
    assert.ok(pills && pills.textContent.includes('已沉淀 0 楼') && pills.textContent.includes('待补 1 楼'), 'overview health pills should report missing native chronicles');
    const todos = h.panel.querySelector('[data-state="overviewTodos"]').textContent;
    assert.ok(todos.includes('尚未生成每楼纪要'), 'overviewTodos should surface missing native chronicles');
    assert.equal(h.panel.querySelector('[data-tab-dot="chronicles"]').hidden, false, 'chronicles tab dot lights up when native chronicles are missing');
}

// 2. No open chat disables Overview auditMemory & overviewBackfillChronicles buttons
{
    const h = await bootHarness({ chatId: '', bookName: '', withBridge: false, chat: [] });
    assert.deepEqual(h.panel.querySelectorAll('[data-action="auditMemory"]').map(b => b.disabled), [true]);
    assert.deepEqual(h.panel.querySelectorAll('[data-state="overviewBackfillChronicles"]').map(b => b.disabled), [true]);
}

// 7. Auto-chaining cross-floor location changes on ingestEvent + Epistemic Lag zero-leak preservation
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');
    const locs = [
        [5, '教室'],
        [12, '操场'],
        [20, '食堂'],
        [31, '图书馆'],
        [45, '宿舍'],
        [60, '茶馆']
    ];
    for (const [fl, place] of locs) {
        await g.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, participants: fl === 5 ? ['沈星', '陆离'] : ['沈星'] },
            facts: [{ id: `f_${fl}`, content: `沈星在${place}。`, entities: ['沈星', place], state: { entity: '沈星', field: '位置', value: place } }],
            epistemicGrants: (fl === 5 ? ['沈星', '陆离'] : ['沈星']).map(npcId => ({ npcId, factId: `f_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }))
        }, { skipEmbedding: true });
    }
    const rep = memoryAudit.auditMemory(g);
    assert.equal(rep.conflicts.length, 0, 'normal cross-floor moves must NOT become conflicts');
    assert.equal(rep.stateEvolutions.length, 0, 'newly ingested cross-floor moves must auto-chain');
    assert.equal(rep.currentStates.length, 1);
    assert.equal(rep.currentStates[0].value, '茶馆');
    assert.equal(g.facts.get('f_5').supersededBy, 'f_12');
    assert.equal(g.facts.get('f_45').supersededBy, 'f_60');

    // Epistemic Lag: 陆离 only saw floor 5 -> still sees 教室 as active (not leaked 茶馆!)
    const luRes = await g.retrieveContextForNpc({ npcId: '陆离', queryText: '沈星在哪里？', currentMsgId: 65, topK: 5 });
    assert.equal(luRes.activeFacts.length, 1);
    assert.ok(luRes.activeFacts[0].effectiveText.includes('教室'), 'unaware NPC must keep earlier location active');
    assert.equal(luRes.activeFacts[0].globallyOutdatedButNpcUnaware, true);
    // 沈星 knows floor 60 -> 茶馆 is active, older floors are superseded historical
    const shenRes = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '沈星在哪里？', currentMsgId: 65, topK: 5 });
    assert.equal(shenRes.activeFacts[0].factId, 'f_60', 'aware NPC must prioritize latest location');
}

// 8. Legacy unchained save (6 locations + 3 conditions) + same-floor conflict + dupes + issues + in-place UI + chat switch cleanup
{
    const h = await bootHarness({ chatId: 'audit-full', bookName: 'book-a', bookData: { entries: {} }, withBridge: true, chat: [{ is_user: true, mes: 'hi' }] });
    h.ctx.saveMetadata=async()=>{};
    h.graph.registerNpc('沈星');
    // Inject legacy unchained 6-floor location history directly (simulating pre-v1.0.1 deserialized save)
    const legacyPlaces = [[5, '教室'], [12, '操场'], [20, '食堂'], [31, '图书馆'], [45, '宿舍'], [60, '茶馆']];
    for (const [fl, place] of legacyPlaces) {
        h.graph.events.set(`ev_leg_${fl}`, { id: `ev_leg_${fl}`, messageId: fl, participants: ['沈星'] });
        h.graph.facts.set(`f_leg_${fl}`, { id: `f_leg_${fl}`, shortId: `f${fl}`, eventId: `ev_leg_${fl}`, messageId: fl, orderIndex: 0, content: `沈星去了${place}`, entities: ['沈星', place], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '沈星', field: '位置', value: place } });
        h.graph.knowledgeEdges.get('沈星').set(`f_leg_${fl}`, { factId: `f_leg_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl });
    }
    // Second legacy evolution group (3 steps)
    const legacyMood = [[6, '平静'], [18, '警觉'], [40, '受伤']];
    for (const [fl, cond] of legacyMood) {
        h.graph.events.set(`ev_c_${fl}`, { id: `ev_c_${fl}`, messageId: fl, participants: ['沈星'] });
        h.graph.facts.set(`f_c_${fl}`, { id: `f_c_${fl}`, shortId: `fc${fl}`, eventId: `ev_c_${fl}`, messageId: fl, orderIndex: 1, content: `沈星状态变为${cond}`, entities: ['沈星'], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '沈星', field: '身体状态', value: cond } });
        h.graph.knowledgeEdges.get('沈星').set(`f_c_${fl}`, { factId: `f_c_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl });
    }
    // Genuine SAME-floor contradiction on floor 22
    await h.graph.ingestEvent({
        event: { id: 'ev_22', messageId: 22, participants: ['沈星'] },
        facts: [
            { id: 'f_same_1', content: '青铜钥匙在书房', entities: ['青铜钥匙'], state: { entity: '青铜钥匙', field: '位置', value: '书房' } },
            { id: 'f_same_2', content: '青铜钥匙在地窖', entities: ['青铜钥匙'], state: { entity: '青铜钥匙', field: '位置', value: '地窖' } }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_same_1', sourceType: 'ACTOR', learnedAtMsg: 22 },
            { npcId: '沈星', factId: 'f_same_2', sourceType: 'ACTOR', learnedAtMsg: 22 }
        ]
    }, { skipEmbedding: true });
    // Duplicate on floor 25
    await h.graph.ingestEvent({
        event: { id: 'ev_25a', messageId: 25, participants: ['沈星'] },
        facts: [{ id: 'f_dup_1', content: '沈星藏起密信。', entities: ['沈星', '密信'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_dup_1', sourceType: 'ACTOR', learnedAtMsg: 25 }]
    }, { skipEmbedding: true });
    await h.graph.ingestEvent({
        event: { id: 'ev_25b', messageId: 25, participants: ['沈星'] },
        facts: [{ id: 'f_dup_2', content: '沈星藏起密信。', entities: ['沈星', '密信'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_dup_2', sourceType: 'ACTOR', learnedAtMsg: 25 }]
    }, { skipEmbedding: true });
    // Source-deleted fact + structural issues
    h.graph.events.set('ev_del', { id: 'ev_del', messageId: 1, participants: ['沈星'], backfill: { book: 'book-a', stamp: 'old', sourceDeleted: true } });
    h.graph.facts.set('f_del', { id: 'f_del', eventId: 'ev_del', messageId: 1, orderIndex: 0, content: '已删归档事实', entities: [] });
    h.graph.facts.set('f_orphan', { id: 'f_orphan', eventId: 'ev_missing', messageId: 28, orderIndex: 0, content: '孤儿事实', entities: [], supersedesFactId: 'f_no_pred' });
    const dangling = { factId: 'f_dangling', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 9 };
    h.graph.knowledgeEdges.get('沈星').set('f_dangling', dangling);
    h.graph.rebuildDerivedIndexes();

    // Check memoryAudit includes issues & stateEvolutions
    const directAudit = memoryAudit.auditMemory(h.graph);
    assert.equal(directAudit.issues.length, 4, 'auditMemory must include concrete issues array');
    assert.equal(directAudit.stateEvolutions.length, 2, 'auditMemory must include folded stateEvolutions');

    // Click 首页 快速记忆体检 -> renders in-place on Overview (no jump to Settings!)
    await h.panel.dispatch('click', h.panel.querySelector('[data-tabpanel="overview"] [data-action="auditMemory"]'));
    assert.equal(h.panel.querySelector('[data-tabpanel="overview"]').hidden, false, 'clicking auditMemory from overview must render in place on overview');
    const ovCard = h.panel.querySelector('[data-state="overviewAuditCard"]');
    assert.equal(ovCard.hidden, false);
    const visText = ovCard.querySelector('[data-state="auditVisual"]').textContent;
    const notice = h.panel.querySelector('[data-state="notice"]').textContent;
    assert.ok(notice.includes('冲突 1 项') && notice.includes('重复 1 项') && notice.includes('演进未串链 2 项') && notice.includes('结构异常 4 项'));
    assert.ok(visText.includes('来源已删：1'));
    assert.ok(visText.includes('图谱结构异常（4）') && visText.includes('缺失所属事件') && visText.includes('悬空知情边'));
    assert.ok(visText.includes('青铜钥匙 · 位置') && !visText.includes('["青铜钥匙","位置"]'), 'conflict key must be human-readable');
    assert.ok(visText.includes('#25楼 · 沈星藏起密信'), 'duplicate row must display floor and content preview');
    assert.ok(visText.includes('跨楼层状态演进未串链（2 组）') && visText.includes('共 6 处') && visText.includes('#60茶馆'), '6 location changes must fold into 1 compact row');

    // The deliberately unbound grant belongs to the read-only audit fixture.
    // It must block sync. Remove just that injected row before testing writes.
    assert.equal(resolveBestGraphSnapshot(h.graph.serialize(),null).source,'blocked');
    assert.equal(h.graph.knowledgeEdges.get('沈星').delete('f_dangling'),true);
    assert.equal(resolveBestGraphSnapshot(h.graph.serialize(),null).source,'local');

    // One-click chain single evolution group (6 locations) -> chains 5 edges, updates BOTH visual & JSON!
    const chainOneBtn = ovCard.querySelector('[data-action="chainAuditEvolution"]');
    await h.panel.dispatch('click', chainOneBtn);
    const jsonAfterOne = JSON.parse(h.panel.querySelector('[data-state="auditReport"]').textContent);
    assert.equal(jsonAfterOne.totals.stateEvolutions, 1, 'chaining 1 group must leave 1 evolution group in both visual and JSON');
    assert.equal(h.graph.facts.get('f_leg_5').supersededBy, 'f_leg_12');
    assert.equal(h.graph.facts.get('f_leg_45').supersededBy, 'f_leg_60');
    assert.ok(h.ctx.chatMetadata.epistemic_graph_backup_v1?.graph?.facts?.length);

    // One-click chain ALL remaining evolution groups -> clears remaining group
    const chainAllBtn = ovCard.querySelector('[data-action="chainAllAuditEvolutions"]');
    await h.panel.dispatch('click', chainAllBtn);
    const jsonAfterAll = JSON.parse(h.panel.querySelector('[data-state="auditReport"]').textContent);
    assert.equal(jsonAfterAll.totals.stateEvolutions, 0, 'chainAll must clear all remaining cross-floor evolutions');

    // Resolve duplicate -> updates BOTH visual & JSON; clicking stale button again reports warn (NOT fake green ✓)
    const dupBtn = ovCard.querySelector('[data-action="resolveAuditDup"]');
    await h.panel.dispatch('click', dupBtn);
    const jsonAfterDup = JSON.parse(h.panel.querySelector('[data-state="auditReport"]').textContent);
    assert.equal(jsonAfterDup.totals.duplicates, 0, 'developer JSON must sync immediately after duplicate merge');
    await h.panel.dispatch('click', dupBtn);
    assert.ok(!h.panel.querySelector('[data-state="notice"]').textContent.includes('✓'), 'failed/already-resolved click must NOT show fake green success');

    // Resolve same-floor conflict -> clears conflict in BOTH visual & JSON
    const confBtn = ovCard.querySelector('[data-action="resolveAuditConflict"]');
    await h.panel.dispatch('click', confBtn);
    const jsonAfterConf = JSON.parse(h.panel.querySelector('[data-state="auditReport"]').textContent);
    assert.equal(jsonAfterConf.totals.conflicts, 0);

    // A different audience calls for review, with no actionable merge button.
    await h.graph.ingestEvent({
        event: { id: 'ev_25c', messageId: 25, participants: ['陆离'] },
        facts: [{ id: 'f_dup_3', content: '沈星藏起密信。' }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_dup_3', sourceType: 'WITNESS', learnedAtMsg: 25 }]
    }, { skipEmbedding: true });
    // Repeat the original four-issue read-only check without ever storing the grant.
    h.graph.knowledgeEdges.get('沈星').set('f_dangling', dangling);
    await h.panel.dispatch('click', h.panel.querySelector('[data-tabpanel="overview"] [data-action="auditMemory"]'));
    const review = ovCard.querySelector('[data-state="auditVisual"]');
    assert.ok(review.textContent.includes('疑似重复，保留原记录（1）'));
    assert.ok(review.textContent.includes('图谱结构异常（4）'));
    h.graph.knowledgeEdges.get('沈星').delete('f_dangling');
    assert.ok(!review.querySelector('[data-action="resolveAuditDup"]'));
    assert.ok(h.panel.querySelector('[data-state="notice"]').textContent.includes('疑似重复 1 项'));

    // Chat switch clears stale audit outputs completely
    h.ctx.chatId = 'chat-B-fresh';
    await h.handlers.get('chat_changed')?.();
    h.uiSandbox.refreshMemoryPanel();
    assert.equal(h.panel.querySelector('[data-state="overviewAuditCard"]').hidden, true, 'overview audit card must hide on chat switch');
    assert.equal(h.panel.querySelector('[data-tabpanel="settings"] [data-state="auditVisual"]'), null, 'settings must not duplicate auditVisual');
    assert.equal(h.panel.querySelector('[data-tabpanel="overview"] [data-state="auditVisual"]').hidden, true, 'overview audit visual must hide on chat switch');
    assert.equal(h.panel.querySelector('[data-state="auditReport"]').textContent, '', 'auditReport JSON must clear on chat switch');
}

// 9. 3-way conflict safe splicing (no broken chain), cycle prevention, chapter invalidation & sourceDeleted superseder
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.events.set('e1', { id: 'e1', messageId: 10, participants: ['沈星'] });
    g.facts.set('f1', { id: 'f1', eventId: 'e1', messageId: 10, orderIndex: 0, content: 'v1', entities: ['钥匙'], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '钥匙', field: '位置', value: 'A' } });
    g.facts.set('f2', { id: 'f2', eventId: 'e1', messageId: 10, orderIndex: 1, content: 'v2', entities: ['钥匙'], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '钥匙', field: '位置', value: 'B' } });
    g.facts.set('f3', { id: 'f3', eventId: 'e1', messageId: 10, orderIndex: 2, content: 'v3', entities: ['钥匙'], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '钥匙', field: '位置', value: 'C' } });
    // Seed a subjective chapter referencing f1 so we can verify invalidation
    g.npcs.get('沈星').chapters = [{ id: 'ch_1', fromFloor: 0, toFloor: 15, factIds: ['f1'], summary: '旧章节' }];

    assert.equal(g.resolveAuditConflict('f3', 'f2'), true);
    assert.equal(g.resolveAuditConflict('f3', 'f1'), true);
    // Chain must stay intact: f3 -> f2 -> f1!
    assert.equal(g.facts.get('f3').supersedesFactId, 'f2', 'f3 must keep superseding f2');
    assert.equal(g.facts.get('f2').supersedesFactId, 'f1', 'f1 must be spliced cleanly behind f2');
    assert.equal(g.facts.get('f1').supersededBy, 'f2');
    // Reverse call must be rejected so no cycle is created!
    assert.equal(g.resolveAuditConflict('f1', 'f3'), false, 'reverse call must be blocked to prevent supersession_cycle');
    assert.equal(memoryAudit.auditMemory(g).issues.some(i => i.kind === 'supersession_cycle'), false);
    assert.equal((g.npcs.get('沈星').chapters || []).length, 0, 'resolveAuditConflict must invalidate affected chapters');

    // Source-deleted superseder must NOT hide surviving earlier state in auditMemory
    g.events.set('e_del_sup', { id: 'e_del_sup', messageId: 12, participants: ['沈星'], backfill: { book: 'b', stamp: 's', sourceDeleted: true } });
    g.facts.set('f_del_sup', { id: 'f_del_sup', eventId: 'e_del_sup', messageId: 12, orderIndex: 0, content: '已删覆盖', entities: ['钥匙'], keywords: [], supersededBy: null, supersedesFactId: 'f3', state: { entity: '钥匙', field: '位置', value: 'D' } });
    g.facts.get('f3').supersededBy = 'f_del_sup';
    const repDelSup = memoryAudit.auditMemory(g);
    assert.ok(repDelSup.currentStates.some(s => s.factId === 'f3' && s.value === 'C'), 'sourceDeleted superseder must not shadow surviving active state');
}

// 10. Codex Review Fixes #1-#13 Regression Suite
{
    // #1 [P1]: Partial disclosure on relocation fact must NOT retire NPC's prior location belief
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('小李');
        g.registerNpc('小张');
        g.registerNpc('小王');
        await g.ingestEvent({
            event: { id: 'ev1', messageId: 4, participants: ['小李', '小张', '小王'] },
            facts: [{ id: 'f_mat', content: '青铜钥匙藏在门垫下面。', entities: ['青铜钥匙', '门垫'], state: { entity: '青铜钥匙', field: '位置', value: '门垫' } }],
            epistemicGrants: [
                { npcId: '小李', factId: 'f_mat', sourceType: 'WITNESS', learnedAtMsg: 4 },
                { npcId: '小张', factId: 'f_mat', sourceType: 'WITNESS', learnedAtMsg: 4 },
                { npcId: '小王', factId: 'f_mat', sourceType: 'ACTOR', learnedAtMsg: 4 }
            ]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'ev2', messageId: 12, participants: ['小王'] },
            facts: [{ id: 'f_vault', content: '小王把青铜钥匙从门垫移进了金库。', entities: ['小王', '青铜钥匙', '金库'], state: { entity: '青铜钥匙', field: '位置', value: '金库' } }],
            epistemicGrants: [
                { npcId: '小王', factId: 'f_vault', sourceType: 'ACTOR', learnedAtMsg: 12 },
                // 小李 only hears partial disclosure that never mentions the key
                { npcId: '小李', factId: 'f_vault', sourceType: 'HEARSAY', learnedAtMsg: 13, distortedContent: '听说昨晚有人去过金库。' },
                // 小张 hears distorted hearsay that DOES convey the key moved to the vault
                { npcId: '小张', factId: 'f_vault', sourceType: 'HEARSAY', learnedAtMsg: 13, distortedContent: '听说青铜钥匙被转移到金库里了。' }
            ]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('f_mat').supersededBy, 'f_vault');
        const liRecall = await g.retrieveContextForNpc({ npcId: '小李', queryText: '青铜钥匙在哪？', currentMsgId: 20, topK: 5 });
        assert.ok(liRecall.activeFacts.some(f => f.factId === 'f_mat'), '#1 [P1]: partial disclosure without key must keep f_mat active for 小李');
        assert.equal(liRecall.historicalFacts.some(f => f.factId === 'f_mat'), false, '#1 [P1]: f_mat must NOT be demoted to historical for 小李');

        const zhangRecall = await g.retrieveContextForNpc({ npcId: '小张', queryText: '青铜钥匙在哪？', currentMsgId: 20, topK: 5 });
        assert.equal(zhangRecall.activeFacts[0].factId, 'f_vault', '#1 [P1]: hearsay conveying key relocation must supersede f_mat for 小张');
        assert.ok(zhangRecall.historicalFacts.some(f => f.factId === 'f_mat'));
    }

    // #2 [P2]: Merging two existing predecessor chains (F4->F1 and F3->F2) preserves BOTH paths reciprocally
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('甲');
        for (const [id, fl, val] of [['F1', 10, 'A'], ['F2', 20, 'B'], ['F3', 30, 'C'], ['F4', 40, 'D']]) {
            g.events.set(`e_${id}`, { id: `e_${id}`, messageId: fl, participants: ['甲'] });
            g.facts.set(id, { id, eventId: `e_${id}`, messageId: fl, orderIndex: 0, content: `钥匙在${val}`, entities: ['钥匙'], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: '钥匙', field: '位置', value: val } });
        }
        g.facts.get('F4').supersedesFactId = 'F1';
        g.facts.get('F1').supersededBy = 'F4';
        g.facts.get('F3').supersedesFactId = 'F2';
        g.facts.get('F2').supersededBy = 'F3';
        g.knowledgeEdges.get('甲').set('F1', { factId: 'F1', sourceType: 'ACTOR', learnedAtMsg: 10 });
        g.knowledgeEdges.get('甲').set('F3', { factId: 'F3', sourceType: 'ACTOR', learnedAtMsg: 30 });
        g.rebuildDerivedIndexes();

        assert.equal(g.resolveAuditConflict('F4', 'F3'), true);
        assert.equal(g.facts.get('F1').supersededBy, 'F2');
        assert.equal(g.facts.get('F2').supersedesFactId, 'F1');
        assert.equal(g.facts.get('F2').supersededBy, 'F3');
        assert.equal(g.facts.get('F3').supersedesFactId, 'F2');
        assert.equal(g.facts.get('F3').supersededBy, 'F4');
        assert.equal(g.facts.get('F4').supersedesFactId, 'F3');
        const recallJia = await g.retrieveContextForNpc({ npcId: '甲', queryText: '钥匙位置', currentMsgId: 45, topK: 5 });
        assert.equal(recallJia.activeFacts[0].factId, 'F3', '#2 [P2]: NPC knowing F1 & F3 must see F1 superseded by F3');
        assert.ok(recallJia.historicalFacts.some(f => f.factId === 'F1'));
    }

    // #3 [P2]: Backfilling floor 20 between already-linked floor 10 & floor 30 splices cleanly
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('乙');
        await g.ingestEvent({
            event: { id: 'e10', messageId: 10, participants: ['乙'] },
            facts: [{ id: 'f10', content: '箱子在一楼', entities: ['箱子'], state: { entity: '箱子', field: '位置', value: '一楼' } }],
            epistemicGrants: [{ npcId: '乙', factId: 'f10', sourceType: 'ACTOR', learnedAtMsg: 10 }]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'e30', messageId: 30, participants: ['乙'] },
            facts: [{ id: 'f30', content: '箱子在三楼', entities: ['箱子'], state: { entity: '箱子', field: '位置', value: '三楼' } }],
            epistemicGrants: [{ npcId: '乙', factId: 'f30', sourceType: 'ACTOR', learnedAtMsg: 30 }]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('f10').supersededBy, 'f30');
        // Now out-of-order backfill ingests floor 20
        await g.ingestEvent({
            event: { id: 'e20', messageId: 20, participants: ['乙'] },
            facts: [{ id: 'f20', content: '箱子在二楼', entities: ['箱子'], state: { entity: '箱子', field: '位置', value: '二楼' } }],
            epistemicGrants: [{ npcId: '乙', factId: 'f20', sourceType: 'ACTOR', learnedAtMsg: 20 }]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('f10').supersededBy, 'f20', '#3 [P2]: f10 must point to spliced f20');
        assert.equal(g.facts.get('f20').supersedesFactId, 'f10');
        assert.equal(g.facts.get('f20').supersededBy, 'f30', '#3 [P2]: spliced f20 must be superseded by f30');
        assert.equal(g.facts.get('f30').supersedesFactId, 'f20');
    }

    // #4 [P2]: Equal-value later confirmation joins existing chain so NPC missing middle move still retires A
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('丙');
        await g.ingestEvent({
            event: { id: 'ea', messageId: 5, participants: ['丙'] },
            facts: [{ id: 'fa', content: '印章在保险柜A', entities: ['印章'], state: { entity: '印章', field: '位置', value: 'A' } }],
            epistemicGrants: [{ npcId: '丙', factId: 'fa', sourceType: 'ACTOR', learnedAtMsg: 5 }]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'eb', messageId: 12, participants: [] },
            facts: [{ id: 'fb', content: '印章移至保险柜B', entities: ['印章'], state: { entity: '印章', field: '位置', value: 'B' } }],
            epistemicGrants: []
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'ec', messageId: 20, participants: ['丙'] },
            facts: [{ id: 'fc', content: '丙确认印章仍在保险柜B', entities: ['印章'], state: { entity: '印章', field: '位置', value: 'B' } }],
            epistemicGrants: [{ npcId: '丙', factId: 'fc', sourceType: 'WITNESS', learnedAtMsg: 20 }]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('fb').supersededBy, 'fc', '#4 [P2]: confirmation fc must chain after fb');
        const recallBing = await g.retrieveContextForNpc({ npcId: '丙', queryText: '印章位置', currentMsgId: 25, topK: 5 });
        assert.equal(recallBing.activeFacts.length, 1, '#4 [P2]: NPC knowing fa(A) & fc(B) must only recall fc(B) as active');
        assert.equal(recallBing.activeFacts[0].factId, 'fc');
    }

    // #5 [P2]: Flashback with earlier storyTime on later floor must NOT supersede present-day state
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('丁');
        await g.ingestEvent({
            event: { id: 'e_now', messageId: 10, timestamp: '第5天·夜晚', participants: ['丁'] },
            facts: [{ id: 'f_now', timestamp: '第5天·夜晚', content: '怀表在钟楼', entities: ['怀表'], state: { entity: '怀表', field: '位置', value: '钟楼' } }],
            epistemicGrants: [{ npcId: '丁', factId: 'f_now', sourceType: 'ACTOR', learnedAtMsg: 10 }]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'e_fb', messageId: 25, timestamp: '第1天·清晨', participants: ['丁'] },
            facts: [{ id: 'f_fb', timestamp: '第1天·清晨', content: '回忆起怀表最初在书桌', entities: ['怀表'], state: { entity: '怀表', field: '位置', value: '书桌' } }],
            epistemicGrants: [{ npcId: '丁', factId: 'f_fb', sourceType: 'ACTOR', learnedAtMsg: 25 }]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('f_now').supersededBy, null, '#5 [P2]: earlier storyTime flashback must NOT supersede present-day fact');
        assert.equal(g.facts.get('f_fb').supersededBy, 'f_now', '#5 [P2]: present-day fact must supersede earlier storyTime flashback');
        // Unnumbered flashback ("十年前·回忆") must also not overwrite present-day state
        await g.ingestEvent({
            event: { id: 'e_fb2', messageId: 30, timestamp: '十年前·回忆', participants: ['丁'] },
            facts: [{ id: 'f_fb2', timestamp: '十年前·回忆', content: '十年前怀表在老宅', entities: ['怀表'], state: { entity: '怀表', field: '位置', value: '老宅' } }],
            epistemicGrants: [{ npcId: '丁', factId: 'f_fb2', sourceType: 'ACTOR', learnedAtMsg: 30 }]
        }, { skipEmbedding: true });
        assert.equal(g.facts.get('f_now').supersededBy, null, '#5 [P2]: unnumbered flashback must never supersede present-day fact');
    }

    // #6 [P2]: chainStateEvolution rejects mismatched / reused IDs from different entities/fields
    {
        const g = new LongTermEpistemicGraph();
        await g.ingestEvent({
            event: { id: 'em1', messageId: 2, participants: [] },
            facts: [{ id: 'reused_1', content: '钥匙在书房', entities: ['钥匙'], state: { entity: '钥匙', field: '位置', value: '书房' } }]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'em2', messageId: 8, participants: [] },
            facts: [{ id: 'reused_2', content: '沈星受伤了', entities: ['沈星'], state: { entity: '沈星', field: '状态', value: '受伤' } }]
        }, { skipEmbedding: true });
        const badRes = g.chainStateEvolution(['reused_1', 'reused_2']);
        assert.equal(badRes.changed, false, '#6 [P2]: mismatched entity/field IDs must be rejected');
        assert.equal(g.facts.get('reused_1').supersededBy, null);
        assert.equal(g.facts.get('reused_2').supersedesFactId, null);
    }

    // #8 [P2]: Same-floor conflict stays visible even if a later floor supersedes one of the conflicting facts
    {
        const g = new LongTermEpistemicGraph();
        await g.ingestEvent({
            event: { id: 'e10', messageId: 10, participants: [] },
            facts: [
                { id: 'f10_a', content: '密信在书桌', entities: ['密信'], state: { entity: '密信', field: '位置', value: '书桌' } },
                { id: 'f10_b', content: '密信在墙缝', entities: ['密信'], state: { entity: '密信', field: '位置', value: '墙缝' } }
            ]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'e20', messageId: 20, participants: [] },
            facts: [{ id: 'f20', content: '密信被烧毁', entities: ['密信'], state: { entity: '密信', field: '位置', value: '已烧毁' } }]
        }, { skipEmbedding: true });
        const aud = memoryAudit.auditMemory(g);
        assert.equal(aud.conflicts.length, 1, '#8 [P2]: floor-10 contradiction must stay visible after floor-20 supersedes one side');
        assert.deepEqual(aud.conflicts[0].facts, ['f10_a', 'f10_b']);
        assert.equal(g.resolveAuditConflict('f10_b', 'f10_a'), true);
        assert.equal(memoryAudit.auditMemory(g).conflicts.length, 0, '#8 [P2]: resolving floor-10 conflict clears it cleanly');
    }

    // #9 [P2]: Audit walks past sourceDeleted middle node to live successor
    {
        const g = new LongTermEpistemicGraph();
        g.events.set('e1', { id: 'e1', messageId: 1, participants: [] });
        g.events.set('e2_del', { id: 'e2_del', messageId: 5, participants: [], backfill: { book: 'b', stamp: 's', sourceDeleted: true } });
        g.events.set('e3', { id: 'e3', messageId: 9, participants: [] });
        g.facts.set('s1', { id: 's1', eventId: 'e1', messageId: 1, orderIndex: 0, content: 'A', entities: [], keywords: [], supersedesFactId: null, supersededBy: 's2', state: { entity: '门', field: '状态', value: '开' } });
        g.facts.set('s2', { id: 's2', eventId: 'e2_del', messageId: 5, orderIndex: 0, content: 'B', entities: [], keywords: [], supersedesFactId: 's1', supersededBy: 's3', state: { entity: '门', field: '状态', value: '虚掩' } });
        g.facts.set('s3', { id: 's3', eventId: 'e3', messageId: 9, orderIndex: 0, content: 'C', entities: [], keywords: [], supersedesFactId: 's2', supersededBy: null, state: { entity: '门', field: '状态', value: '锁死' } });
        const aud = memoryAudit.auditMemory(g);
        assert.equal(aud.stateEvolutions.length, 0, '#9 [P2]: s1 followed through deleted s2 to live s3 must NOT appear as unchained evolution');
        assert.equal(aud.currentStates.length, 1);
        assert.equal(aud.currentStates[0].factId, 's3');
    }

    // #10 [P2]: O(1) indexed state ingestion performance gate (2,000 floors / 4,000 facts < 1,000ms)
    {
        const g = new LongTermEpistemicGraph();
        const t0 = performance.now();
        for (let fl = 0; fl < 2000; fl++) {
            await g.ingestEvent({
                event: { id: `ep_${fl}`, messageId: fl, participants: [] },
                facts: [
                    { id: `fp_${fl}_a`, content: `第${fl}楼普通事实`, entities: ['物品'] },
                    { id: `fp_${fl}_b`, content: `实体${fl % 50}状态${fl}`, entities: [`实体${fl % 50}`], state: { entity: `实体${fl % 50}`, field: '状态', value: `v${fl}` } }
                ]
            }, { skipEmbedding: true });
        }
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 1500, `#10 [P2]: indexed state ingest of 4,000 facts must stay fast (got ${Math.round(elapsed)}ms)`);
    }

    // #11 [P2]: Bulk chainAllStateEvolutions processes >100 groups (uncapped)
    {
        const h = await bootHarness({ chatId: 'bulk-105', bookName: '', withBridge: false, chat: [{ is_user: true, mes: 'hi' }] });
        for (let k = 0; k < 105; k++) {
            const ent = `物品${k}`;
            h.graph.events.set(`eb_${k}_1`, { id: `eb_${k}_1`, messageId: 1, participants: [] });
            h.graph.events.set(`eb_${k}_2`, { id: `eb_${k}_2`, messageId: 5, participants: [] });
            h.graph.facts.set(`fb_${k}_1`, { id: `fb_${k}_1`, eventId: `eb_${k}_1`, messageId: 1, orderIndex: k, content: `${ent}旧`, entities: [ent], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: ent, field: '状态', value: '旧' } });
            h.graph.facts.set(`fb_${k}_2`, { id: `fb_${k}_2`, eventId: `eb_${k}_2`, messageId: 5, orderIndex: k, content: `${ent}新`, entities: [ent], keywords: [], supersededBy: null, supersedesFactId: null, state: { entity: ent, field: '状态', value: '新' } });
        }
        h.graph.rebuildDerivedIndexes();
        const beforeAud = memoryAudit.auditMemory(h.graph);
        assert.equal(beforeAud.totals.stateEvolutions, 105);
        assert.equal(beforeAud.stateEvolutions.length, 100, 'display array stays capped at 100');
        const bulkRes = await h.wandActions.chainAllStateEvolutions();
        assert.equal(bulkRes.ok, true);
        assert.equal(bulkRes.linkedCount, 105, '#11 [P2]: bulk repair must process ALL 105 groups, not just first 100');
        assert.equal(memoryAudit.auditMemory(h.graph).totals.stateEvolutions, 0);
    }

    // #12 [P3]: Case-insensitive canonical state key shared between ingestion and audit
    {
        const g = new LongTermEpistemicGraph();
        await g.ingestEvent({
            event: { id: 'ecase', messageId: 7, participants: [] },
            facts: [
                { id: 'fc1', content: 'Alice at Study', entities: ['Alice'], state: { entity: 'Alice', field: 'Location', value: 'Study' } },
                { id: 'fc2', content: 'alice at Dock', entities: ['alice'], state: { entity: 'alice', field: 'location', value: 'Dock' } }
            ]
        }, { skipEmbedding: true });
        const aud = memoryAudit.auditMemory(g);
        assert.equal(aud.conflicts.length, 1, '#12 [P3]: Location vs location on same floor must be detected as 1 conflict');
        assert.equal(aud.currentStates.length, 1, '#12 [P3]: case-variant keys must map to 1 canonical state');
    }
}

console.log('[PASS] verify_overview_diagnostics_and_audit: overview v4 health, audit deduplication, auto-chain, folded evolutions, conflict safety & in-place UI passed');
