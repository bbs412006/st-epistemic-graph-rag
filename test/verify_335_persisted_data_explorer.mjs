import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { GraphStorage } from '../db_store.js';
import { stripEmbeddingsFromSerialized, BACKEND_BACKUP_MAX_BYTES } from '../backend_sync.js';
import { buildPersistedDataSnapshot } from '../persisted_data_view.js';
import { bootHarness } from './host_fixture.mjs';

const tick = () => new Promise(r => setTimeout(r, 15));

function buildRichGraph() {
    const g = new LongTermEpistemicGraph();
    g.chatId = 'chat-data-explorer';
    g.graphUid = 'uid-explorer-998877665544';
    g.revision = 14;
    g.updatedAt = 1767000000000;

    g.bindPersona({ name1: '林舟', user_avatar: 'lz.png', chat: [{ is_user: true, name: '林舟', mes: '开场' }] });
    const protagId = g.activePersonaId;
    g.registerNpc('沈星', { aliases: ['阿星', '沈船匠'] });
    g.registerNpc('陆离');
    g.registerNpc('老周');
    g.npcs.get('老周').archived = true;
    g.archivedNpcs.add('老周');
    g.excludedNpcs.set('路人甲', { id: '路人甲', name: '路人甲', aliases: ['甲'], reason: '无关龙套' });

    g.updateNpcProfile('沈星', {
        identity: '北港旧造船世家后人',
        appearance: '天生银发、灰瞳',
        role: '船匠',
        abilities: ['修船', '辨风向']
    }, { source: 'lorebook', floor: 0 });
    g.updateNpcProfile('沈星', {
        appearance: '白衬衫',
        location: '北港船厂',
        items: '北闸铜钥匙'
    }, { source: 'story', floor: 2 });

    g.updateNpcRelation('沈星', '陆离', {
        kind: '旧识',
        stance: '熟识',
        addressAs: '阿离'
    }, { floor: 4, source: 'story', evidence: '沈星唤他阿离' });

    g.npcs.get('沈星').chapters = [{
        id: 'ch1',
        title: '初探北闸',
        summary: '与林舟在雨夜合力找到沉船线索。',
        floorRange: [1, 8],
        factIds: ['f_core']
    }];

    g.ingestEvent({
        event: { id: 'ev1', messageId: 1, location: '北港码头', timestamp: '第1天·夜', participants: ['沈星', protagId] },
        facts: [
            { id: 'f_core', shortId: 'f1', content: '沈星把北闸铜钥匙交给了林舟。', entities: ['北闸铜钥匙', '沈星'], importance: 5, memoryTier: 'core', embedding: [0.2, 0.8] },
            { id: 'f_temp', shortId: 'f2', content: '雨滴敲在铁皮屋檐上。', entities: ['铁皮屋檐'], importance: 1, memoryTier: 'transient' }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_core', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: protagId, factId: 'f_core', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_temp', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    g.ingestEvent({
        event: { id: 'ev5', messageId: 5, location: '档案室', timestamp: '第2天·夜', participants: ['陆离'] },
        facts: [
            { id: 'f_secret', shortId: 'f3', content: '陆离暗中保管着北境皇室密诏。', entities: ['皇室密诏'], isSecret: true, memoryTier: 'core' },
            { id: 'f_old', shortId: 'f4', content: '沈星一度怀疑旧船主已离开雾港。', entities: ['旧船主'], memoryTier: 'stage' }
        ],
        epistemicGrants: [
            { npcId: '陆离', factId: 'f_secret', sourceType: 'ACTOR', learnedAtMsg: 5 },
            { npcId: '沈星', factId: 'f_old', sourceType: 'HEARSAY', learnedAtMsg: 5, sourceNpc: '陆离', distortedContent: '沈星听闻旧船主去了南港。' }
        ]
    }, { skipEmbedding: true });

    g.ingestEvent({
        event: { id: 'ev9', messageId: 9, location: '船厂', timestamp: '第3天·早', participants: ['沈星'] },
        facts: [
            { id: 'f_new', shortId: 'f5', content: '沈星确认旧船主当年被调往北境船坞。', entities: ['旧船主', '北境船坞'], supersedesFactId: 'f_old', memoryTier: 'long' }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 9 }
        ]
    }, { skipEmbedding: true });

    g.facts.get('f_temp').compacted = { atFloor: 20, reason: '老化精简', tier: 'transient' };
    for (const fl of [1, 5, 9]) g.coveredFloors.set(fl, `stamp-${fl}`);
    g.messagePresence.set(1, ['沈星', protagId]);
    g.messagePresence.set(5, ['陆离']);
    g.timeAnchor = { baseLabel: '第1天·夜', baseFloor: 1, currentLabel: '第3天·早', currentFloor: 9, autoCreated: true };

    g.beliefObservations.push({
        id: 'bo1',
        owner: '沈星',
        target: '陆离',
        factId: 'f_secret',
        state: 'suspected_knowing',
        basis: '陆离提到北境时神色异常',
        floor: 7
    });
    g.autoLeakCorrections.set('沈星::f_secret', {
        status: 'revoked',
        npcId: '沈星',
        factId: 'f_secret',
        floor: 8,
        reason: '原楼未见直接目击证据',
        updatedAt: 1767000010000
    });

    g.addCommitment({
        content: '拿到通行证后陪同沈星前往北境寻父',
        createdAtMsg: 9,
        knowers: ['沈星', protagId],
        withNpcs: [protagId],
        triggerLocation: '北境关口',
        triggerTime: '三日后',
        triggerItems: ['北境通行证'],
        prerequisiteFactIds: ['f_new']
    });

    g.coexistBackdrops.set('bk:batch1', {
        key: 'bk:batch1',
        sourceLabel: '事件｜第1–5楼',
        floorRange: [1, 5],
        batch: 'batch1',
        clean: false,
        publicBackdrop: '雾港雨夜，众人在码头附近调查旧船厂往事。',
        gatedDetails: [{ text: '陆离私藏皇室密诏。', factIds: ['f_secret'], secret: true }],
        sourceStamp: 'stamp-abc',
        factsDigest: 'dig-xyz',
        model: 'gemini-test',
        updatedAt: 1767000020000
    });
    g.coexistBackdrops.set('bk:batch2', {
        key: 'bk:batch2',
        sourceLabel: '事件｜第6–9楼',
        floorRange: [6, 9],
        batch: 'batch2',
        clean: true,
        publicBackdrop: '船厂清晨放晴，众人核对完旧账册。',
        gatedDetails: [],
        sourceStamp: 'stamp-def',
        factsDigest: 'dig-uvw',
        model: 'gemini-test',
        updatedAt: 1767000030000
    });

    g.learnedAliases.set('沈星::小玩意儿', {
        npcId: '沈星',
        term: '小玩意儿',
        canonical: '北闸铜钥匙',
        count: 3,
        floor: 4,
        lastFloor: 9
    });
    g.judgeFeedback.set('turn:9:s0', {
        floor: 9,
        marks: { f_core: 'hit', f_temp: 'noise', f_secret: 'leak' },
        missedKeys: ['f_new']
    });
    g.verifiedRecalls.set('turn:9', { id: 'turn:9', floor: 9, holders: [['沈星', ['f_core']]] });
    g.recallLog.set(9, new Map([['沈星', new Set(['f_core', 'f_new'])]]));
    g.swipeBranches.set(9, new Map([[0, {
        events: [['ev9', g.events.get('ev9')]],
        facts: [['f_new', g.facts.get('f_new')]],
        edges: [['沈星', 'f_new', g.knowledgeEdges.get('沈星').get('f_new')]],
        covered: true
    }]]));
    g.followupImport = { applied: 2, total: 3, duplicates: 1 };
    g.consolidationCooldownKeys.add('cd:1-5');

    return g;
}

test('3.3.5: buildPersistedDataSnapshot projects every persisted bucket & strictly masks all API secrets', () => {
    const g = buildRichGraph();
    const rawSecrets = [
        'sk-secret-summary-99991111',
        'sk-secret-analysis-88882222',
        'sk-secret-vector-77773333',
        'sk-secret-rerank-66664444'
    ];
    const settings = {
        enabled: true,
        transamArchivePolicy: 'coexist',
        realtimeBuildMode: 'hybrid',
        recentWindowSize: 16,
        topK: 8,
        maxPromptChars: 3200,
        autoCommitments: true,
        consistencyGuardEnabled: true,
        autoJudgeRecall: true,
        llmRerankEnabled: true,
        customPrompts: { summaryPrompt: '自定义建图提示词' },
        providerProfiles: [{ id: 'p1', name: '主力档' }],
        summaryApi: { mode: 'openai-compatible', model: 'gpt-summary', baseUrl: 'https://api.example.com/v1', savedApiKey: rawSecrets[0], stream: true },
        analysisApi: { mode: 'openai-compatible', apiFormat: 'gemini', model: 'gemini-analysis', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', savedApiKey: rawSecrets[1], thinkingLevel: 'minimal' },
        vectorApi: { mode: 'openai-compatible', model: 'text-emb', baseUrl: 'https://emb.example.com/v1', savedApiKey: rawSecrets[2] },
        rerankApi: { mode: 'rerank-api', model: 'rerank-v3', baseUrl: 'https://rr.example.com/v1', savedApiKey: rawSecrets[3] }
    };

    const snap = buildPersistedDataSnapshot({
        graph: g,
        chatId: g.chatId,
        uid: g.graphUid,
        revision: g.revision,
        updatedAt: g.updatedAt,
        settings,
        keyStatus: {
            summary: { hasKey: true, source: 'saved' },
            analysis: { hasKey: true, source: 'saved' },
            vector: { hasKey: true, source: 'saved' },
            rerank: { hasKey: true, source: 'saved' }
        },
        storageMode: 'indexeddb',
        hasConflict: false,
        backendSyncStatus: 'synced',
        backendSyncBytes: 12048,
        backendMaxBytes: BACKEND_BACKUP_MAX_BYTES,
        backendSyncError: '',
        logsSummary: { total: 5, recallCount: 3, opCount: 2, ratedRecallCount: 1 },
        logsBytes: 4096,
        logsSessionOnly: false,
        openingReceiptCount: 1,
        hasFabPos: true,
        dbInventory: {
            mode: 'indexeddb',
            chatCount: 2,
            aliasCount: 1,
            deltaCount: 4,
            pairCount: 0,
            upgradeCopyCount: 1,
            chats: [{
                chatId: 'chat-data-explorer',
                uid: g.graphUid,
                revision: 14,
                updatedAt: g.updatedAt,
                npcCount: 4,
                factCount: 5,
                eventCount: 3,
                backdropCount: 2,
                commitmentCount: 1
            }]
        }
    });

    // Carriers
    assert.equal(snap.carriers.indexedDb.mode, 'indexeddb');
    assert.equal(snap.carriers.indexedDb.revision, 14);
    assert.equal(snap.carriers.indexedDb.vectorizedFacts, 1);
    assert.equal(snap.carriers.indexedDb.savedChatsCount, 2);
    assert.equal(snap.carriers.backendBackup.status, 'synced');
    assert.equal(snap.carriers.backendBackup.bytes, 12048);
    assert.equal(snap.carriers.localStorage.totalLogs, 5);
    assert.equal(snap.carriers.localStorage.openingReceiptCount, 1);
    assert.equal(snap.carriers.localStorage.hasFabPos, true);
    assert.equal(snap.carriers.extensionSettings.configuredApis, 4);
    assert.equal(snap.carriers.extensionSettings.customPromptsCount, 1);
    assert.equal(snap.carriers.extensionSettings.providerProfilesCount, 1);

    // Actors
    assert.equal(snap.actors.activeNpcCount, 3);
    assert.equal(snap.actors.archivedNpcCount, 1);
    assert.equal(snap.actors.personaCount, 1);
    assert.equal(snap.actors.excludedCount, 1);
    const shen = snap.actors.npcs.find(n => n.id === '沈星');
    assert.ok(shen);
    assert.equal(shen.relations[0].addressAs, '阿离');
    assert.equal(shen.chapters.length, 1);

    // Facts & Events
    assert.equal(snap.factsAndEvents.totalFacts, 5);
    assert.equal(snap.factsAndEvents.secretCount, 1);
    assert.equal(snap.factsAndEvents.vectorizedCount, 1);
    assert.equal(snap.factsAndEvents.supersededCount, 1);
    assert.equal(snap.factsAndEvents.compactedCount, 1);
    assert.equal(snap.factsAndEvents.totalEvents, 3);
    assert.ok(snap.factsAndEvents.totalEntities >= 4);

    // Epistemic
    assert.equal(snap.epistemic.beliefCount, 1);
    assert.equal(snap.epistemic.leakCorrectionCount, 1);
    assert.equal(snap.epistemic.distortedEdgeCount, 1);
    assert.ok(snap.epistemic.activeEdgeCount >= 5);

    // Commitments
    assert.equal(snap.commitments.total, 1);
    assert.equal(snap.commitments.items[0].triggerLocation, '北境关口');

    // Backdrops
    assert.equal(snap.backdrops.total, 2);
    assert.equal(snap.backdrops.splitCount, 1);
    assert.equal(snap.backdrops.cleanCount, 1);

    // Learning
    assert.equal(snap.learning.aliasCount, 1);
    assert.equal(snap.learning.aliases[0].npcId, '沈星');
    assert.equal(snap.learning.feedbackCount, 1);
    assert.equal(snap.learning.verifiedRecallCount, 1);
    assert.equal(snap.learning.recallLogMentions, 2);

    // Floors
    assert.equal(snap.floors.coveredCount, 3);
    assert.equal(snap.floors.swipeBranchCount, 1);
    assert.equal(snap.floors.consolidationCooldownCount, 1);
    assert.equal(snap.floors.followupImport.applied, 2);

    // Strict secret masking
    const serialized = JSON.stringify(snap);
    for (const secret of rawSecrets) {
        assert.ok(!serialized.includes(secret), `Raw API secret leaked in snapshot: ${secret}`);
    }
    assert.ok(snap.settingsSnapshot.apis.every(a => a.keyMasked && a.keyMasked !== '未设置'));
});

test('3.3.5: stripEmbeddingsFromSerialized preserves coexistBackdrops in backend backup', () => {
    const g = buildRichGraph();
    const raw = g.serialize();
    const stripped = stripEmbeddingsFromSerialized(raw);
    assert.ok(Array.isArray(stripped.coexistBackdrops), 'coexistBackdrops should be preserved in stripped snapshot');
    assert.equal(stripped.coexistBackdrops.length, 2);
    assert.equal(stripped.coexistBackdrops[0][1].publicBackdrop, '雾港雨夜，众人在码头附近调查旧船厂往事。');
    // Embeddings should still be stripped
    assert.ok(stripped.facts.every(([, f]) => !('embedding' in f)));
});

test('3.3.5: GraphStorage.listSavedChatsSummary accurately inventories multi-chat fallback store', async () => {
    const store = new GraphStorage();
    await store.saveGraphWithUid('chat-alpha', 'uid-a', {
        _syncMeta: { uid: 'uid-a', revision: 3, updatedAt: 1700000100000 },
        npcs: [['n1', {}], ['n2', {}]],
        facts: [['f1', {}]],
        events: [['e1', {}]],
        coexistBackdrops: [['b1', {}]],
        commitments: [['c1', {}]]
    });
    store.memoryFallback.get('uid:uid-a').updatedAt = 1700000100000;

    await store.saveGraphWithUid('chat-beta', 'uid-b', {
        _syncMeta: { uid: 'uid-b', revision: 9, updatedAt: 1700000900000 },
        npcs: [['n1', {}]],
        facts: [['f1', {}], ['f2', {}], ['f3', {}]],
        events: [['e1', {}], ['e2', {}]],
        coexistBackdrops: [],
        commitments: []
    });
    store.memoryFallback.get('uid:uid-b').updatedAt = 1700000900000;

    // Meta records using exact db_store key prefixes
    store.memoryFallback.set('haro:delta:"uid-b":00001', { chatId: 'haro:delta:"uid-b":00001', op: 'add' });
    store.memoryFallback.set('haro:pair:"chat-beta":"uid-b":00001', { chatId: 'haro:pair:"chat-beta":"uid-b":00001' });
    await store.upgradeCopy('chat-alpha', { npcs: [] }, { version: 300 });

    const inv = await store.listSavedChatsSummary();
    assert.equal(inv.mode, 'session');
    assert.equal(inv.chatCount, 2);
    assert.equal(inv.aliasCount, 2);
    assert.equal(inv.deltaCount, 1);
    assert.equal(inv.pairCount, 1);
    assert.equal(inv.upgradeCopyCount, 1);
    // Sorted newest first
    assert.equal(inv.chats[0].chatId, 'chat-beta');
    assert.equal(inv.chats[0].factCount, 3);
    assert.equal(inv.chats[0].revision, 9);
    assert.equal(inv.chats[1].chatId, 'chat-alpha');
    assert.equal(inv.chats[1].backdropCount, 1);
    assert.equal(inv.chats[1].commitmentCount, 1);
});

test('3.3.5: Data Explorer UI renders all 8 categories, escapes XSS, filters live, jumps to NPC, deletes scoped alias, and resets on chat switch', async () => {
    const xss = '<img src=x onerror="window.__xss=1">';
    const rawKey = 'sk-ui-must-never-leak-55443322';
    const chat = [
        { is_user: true, name: '林舟', mes: '初遇码头', swipe_id: 0, extra: {} },
        { is_user: false, name: '沈星', mes: '沈星交出铜钥匙', swipe_id: 0, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'chat-ui-data-1', chat, withBridge: false });
    const { ctx, idxSandbox: env, graph, handlers } = h;
    Object.assign(ctx, { name1: '林舟', name2: '沈星', async saveMetadata() {}, async saveChat() {} });
    Object.assign(env.getSettings(), {
        enabled: true,
        transamArchivePolicy: 'coexist',
        summaryApi: { mode: 'openai-compatible', model: 'gpt-4o-mini', baseUrl: 'https://api.test/v1', savedApiKey: rawKey },
        analysisApi: { mode: 'gemini', model: 'gemini-2.5-flash', savedApiKey: rawKey }
    });

    graph.bindPersona(ctx);
    graph.registerNpc('沈星');
    graph.updateNpcProfile('沈星', { appearance: `银发灰瞳 ${xss}`, role: '船匠' }, { source: 'lorebook', floor: 0 });
    await graph.ingestEvent({
        event: { id: 'ev1', messageId: 1, location: '北港码头', timestamp: '第1天·夜', participants: ['沈星'] },
        facts: [
            { id: 'f_vis', shortId: 'f1', content: `沈星交出北闸铜钥匙 ${xss}`, entities: ['北闸铜钥匙'], memoryTier: 'core' },
            { id: 'f_sec', shortId: 'f2', content: '沈星暗藏一张密信。', entities: ['密信'], isSecret: true, memoryTier: 'long' }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_vis', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '沈星', factId: 'f_sec', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    graph.coveredFloors.set(1, 'stamp-1');
    graph.addCommitment({ content: `一起查明父亲下落 ${xss}`, createdAtMsg: 1, knowers: ['沈星'], withNpcs: ['沈星'] });
    graph.coexistBackdrops.set('bk:1', {
        key: 'bk:1',
        sourceLabel: '事件｜第1楼',
        floorRange: [1, 1],
        batch: 'b1',
        clean: false,
        publicBackdrop: `雨夜码头相遇 ${xss}`,
        gatedDetails: [{ text: '暗藏密信', factIds: ['f_sec'], secret: true }],
        sourceStamp: 's1',
        factsDigest: 'd1',
        model: 'gemini-2.5-flash',
        updatedAt: Date.now()
    });
    graph.learnedAliases.set('沈星::小玩意儿', {
        npcId: '沈星',
        term: '小玩意儿',
        canonical: '北闸铜钥匙',
        count: 2,
        floor: 1
    });

    // Switch to settings tab first, then jump via gotoData shortcut
    const { panel } = h;
    await panel.dispatch('click', panel.querySelector('[data-tab="settings"]'));
    await tick();
    const gotoBtn = panel.querySelector('[data-action="gotoData"]');
    assert.ok(gotoBtn, 'Settings should provide gotoData shortcut button');
    await panel.dispatch('click', gotoBtn);
    await tick();

    const dataPanel = panel.querySelector('[data-tabpanel="data"]');
    assert.equal(dataPanel.hidden, false, 'Data tab panel should become visible');
    assert.equal(panel.querySelector('[data-tab="data"]').getAttribute('aria-selected'), 'true');

    // Secret must never appear in Data tab DOM
    const carrierText = dataPanel.querySelector('[data-state="dataCarriers"]').textContent;
    const allBodyText = dataPanel.querySelector('[data-state="dataBody"]').textContent;
    assert.ok(carrierText.includes('本机图谱库'));
    assert.ok(carrierText.includes('酒馆后端备份'));
    assert.ok(carrierText.includes('本地日志缓存'));
    assert.ok(carrierText.includes('全局扩展设置'));
    assert.ok(!allBodyText.includes(rawKey), 'Raw API key must never appear in Data tab UI');

    // Cycle through every category & verify content + zero unescaped XSS nodes
    const sections = ['actors', 'facts', 'epistemic', 'commitments', 'backdrops', 'learning', 'floors'];
    for (const sec of sections) {
        const btn = dataPanel.querySelector(`[data-action="setDataSection"][data-data-section="${sec}"]`);
        assert.ok(btn, `Category button ${sec} should exist`);
        await panel.dispatch('click', btn);
        await tick();
        const body = dataPanel.querySelector('[data-state="dataBody"]');
        assert.equal(body.querySelectorAll('img').length, 0, `XSS <img> must be escaped in section ${sec}`);
        if (sec === 'actors') assert.ok(body.textContent.includes('沈星') && body.textContent.includes('船匠'));
        if (sec === 'facts') {
            assert.ok(body.textContent.includes('北闸铜钥匙'));
            // Test sub-filter: secret
            const secFilter = body.querySelector('[data-action="setDataFactFilter"][data-data-fact-filter="secret"]');
            assert.ok(secFilter);
            await panel.dispatch('click', secFilter);
            await tick();
            assert.ok(body.textContent.includes('暗藏一张密信'));
            assert.ok(!body.textContent.includes('北闸铜钥匙'));
            // Test sub-filter: events & entities
            await panel.dispatch('click', body.querySelector('[data-data-fact-filter="events"]'));
            await tick();
            assert.ok(body.textContent.includes('北港码头'));
            await panel.dispatch('click', body.querySelector('[data-data-fact-filter="entities"]'));
            await tick();
            assert.ok(body.textContent.includes('密信'));
            // Restore all filter
            await panel.dispatch('click', body.querySelector('[data-data-fact-filter="all"]'));
            await tick();
        }
        if (sec === 'epistemic') assert.ok(body.textContent.includes('知情途径分布') && body.textContent.includes('沈星'));
        if (sec === 'commitments') assert.ok(body.textContent.includes('一起查明父亲下落'));
        if (sec === 'backdrops') assert.ok(body.textContent.includes('雨夜码头相遇') && body.textContent.includes('暗藏密信'));
        if (sec === 'learning') {
            assert.ok(body.textContent.includes('小玩意儿') && body.textContent.includes('北闸铜钥匙'));
            // Click removeLearnedAlias directly from Data tab
            const rmBtn = body.querySelector('[data-action="removeLearnedAlias"]');
            assert.ok(rmBtn);
            assert.equal(rmBtn.dataset.aliasNpc, '沈星');
            await panel.dispatch('click', rmBtn);
            await tick();
            assert.equal(graph.learnedAliases.size, 0, 'Scoped learned alias should be removed');
            assert.ok(!dataPanel.querySelector('[data-state="dataBody"]').textContent.includes('小玩意儿'));
        }
        if (sec === 'floors') assert.ok(body.textContent.includes('#1') && body.textContent.includes('已覆盖'));
    }

    // Search filtering on facts
    await panel.dispatch('click', dataPanel.querySelector('[data-data-section="facts"]'));
    await tick();
    const searchInput = dataPanel.querySelector('[data-data="search"]');
    searchInput.value = '密信';
    await panel.dispatch('input', searchInput);
    await tick();
    const filteredText = dataPanel.querySelector('[data-state="dataBody"]').textContent;
    assert.ok(filteredText.includes('暗藏一张密信'));
    assert.ok(!filteredText.includes('北闸铜钥匙'));

    // Clear search and test dataOpenNpc jump to memories tab
    searchInput.value = '';
    await panel.dispatch('input', searchInput);
    await tick();
    await panel.dispatch('click', dataPanel.querySelector('[data-data-section="actors"]'));
    await tick();
    const openNpcBtn = dataPanel.querySelector('[data-action="dataOpenNpc"][data-npc-id="沈星"]');
    assert.ok(openNpcBtn);
    await panel.dispatch('click', openNpcBtn);
    await tick();
    assert.equal(panel.querySelector('[data-tab="memories"]').getAttribute('aria-selected'), 'true');
    assert.equal(panel.querySelector('[data-tabpanel="data"]').hidden, true);

    // Switch back to Data tab and simulate chat switch -> must drop stale chat data
    await panel.dispatch('click', panel.querySelector('[data-tab="data"]'));
    await tick();
    ctx.chatId = 'chat-ui-data-2';
    ctx.chat = [{ is_user: true, name: '林舟', mes: '新聊天开始', swipe_id: 0, extra: {} }];
    await handlers.get('CHAT_CHANGED')?.();
    await tick();
    const afterSwitchText = dataPanel.querySelector('[data-state="dataBody"]').textContent;
    assert.ok(!afterSwitchText.includes('北闸铜钥匙'), 'Old chat facts must not linger after chat switch');
});
