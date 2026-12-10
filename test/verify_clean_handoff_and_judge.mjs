import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as transamBridge from '../transam_bridge.js';
import * as providerApi from '../provider_api.js';
import * as providerVault from '../provider_vault.js';
import * as providerSave from '../provider_settings_save.js';
import * as graphIo from '../graph_io.js';
import * as memoryAudit from '../memory_audit.js';
import { createMemoryLogStore } from '../memory_logs.js';
import * as recallJudge from '../recall_judge.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

function makeMockStorage() {
    const map = new Map();
    return {
        map,
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) { map.set(k, String(v)); },
        removeItem(k) { map.delete(k); }
    };
}

// =========================================================================
// 1. Unified Coverage Ledger, Anti-Empty Guard, Stage Summary & Gap-Only Sync
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');

    const longStory = '雨夜灯塔的风声呼啸，沈星推开潮湿的铁门，在二楼旧书桌的暗格里摸出一枚刻着港务编号的青铜钥匙。'.repeat(6);
    const chat = [
        { is_user: true, name: '玩家', mes: '去灯塔看看吧。', is_system: true, extra: { ta_big_summary_v1: { batch: 'B1', floor: 0 } } },
        { is_user: false, name: '沈星', mes: longStory, is_system: true, extra: { ta_big_summary_v1: { batch: 'B1', floor: 1 } } },
        { is_user: true, name: '玩家', mes: '地下室里还有什么？', is_system: true, extra: { ta_big_summary_v1: { batch: 'B2', floor: 2 } } },
        { is_user: false, name: '沈星', mes: '沈星在地下室铁柜后发现了一本泛黄的航海账簿，上面记录着旧船长失踪前的最后航线与密语，二人决定明早再查。'.repeat(5), is_system: true, extra: { ta_big_summary_v1: { batch: 'B2', floor: 3 } } }
    ];
    const s0 = backfill.floorStamp(chat[0]);
    const s1 = backfill.floorStamp(chat[1]);
    const s2 = backfill.floorStamp(chat[2]);
    const s3 = backfill.floorStamp(chat[3]);

    const book = {
        entries: {
            0: {
                uid: 0,
                comment: '事件｜灯塔钥匙',
                content: '【事件】沈星在灯塔暗格找到青铜钥匙。',
                disable: false,
                extra: { ta_big_summary_v1: { batch: 'B1', index: 0, source: [[0, s0], [1, s1]] } }
            },
            1: {
                uid: 1,
                comment: '事件｜地下室账簿',
                content: '【事件】沈星在地下室发现旧航海账簿。',
                disable: false,
                extra: { ta_big_summary_v1: { batch: 'B2', index: 0, source: [[2, s2], [3, s3]] } }
            }
        }
    };
    const ctx = {
        chatId: 'cov-chat',
        chat,
        chatMetadata: { world_info: 'TA-Cov-Book', ta_big_summary_v1: { book: 'TA-Cov-Book' } },
        loadWorldInfo: async () => book
    };

    // (a) Before any realtime facts: both B1 and B2 are pending
    const r0 = backfill.inspectTransamArchive(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true });
    assert.equal(r0.converted, 0);
    assert.equal(r0.pending, 2);
    assert.deepEqual(r0.gapFloors, [0, 1, 2, 3]);

    // (b) Anti-empty-coverage trap: floor 1 has coveredFloors stamp + realtime event with 0 facts on long prose (>=200 chars)
    await g.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: s1, coveredPairFloors: [0, 1] },
        facts: [],
        epistemicGrants: []
    }, { skipEmbedding: true });
    g.coveredFloors.set(0, s0);
    g.coveredFloors.set(1, s1);
    const rEmpty = backfill.inspectTransamArchive(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true });
    assert.equal(rEmpty.realtimeCovered, 0, 'long assistant floor with 0 facts must NOT be counted as realtime_covered');
    assert.ok(rEmpty.emptyRealtimeFloors.includes(1), 'emptyRealtimeFloors must flag floor 1');

    // (c) Real fact ingested on floor 1 -> B1 becomes realtime_covered automatically; B2 remains pending
    await g.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: s1, coveredPairFloors: [0, 1] },
        facts: [{ id: 'turn_1_key', content: '沈星在灯塔二楼暗格找到港务青铜钥匙。', entities: ['沈星', '青铜钥匙'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'turn_1_key', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const rHalf = backfill.inspectTransamArchive(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true });
    assert.equal(rHalf.realtimeCovered, 1, 'B1 must now be counted as realtimeCovered');
    assert.equal(rHalf.converted, 1);
    assert.equal(rHalf.pending, 1, 'only B2 should remain pending');
    assert.deepEqual(rHalf.gapFloors, [2, 3], 'gapFloors should only list B2 floors');

    // (d) filterConvertedArchive in compatible mode removes B1 (realtime_covered!) while keeping B2 fallback
    const outgoing = {
        type: 'normal',
        messages: [{
            role: 'system',
            content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n【事件】沈星在灯塔暗格找到青铜钥匙。\n\n【事件】沈星在地下室发现旧航海账簿。'
        }]
    };
    const fRes = await backfill.filterConvertedArchive(outgoing, ctx, g, { requireKnowledge: true });
    assert.equal(fRes.removed, 1);
    assert.equal(fRes.realtimeRemoved, 1, 'filterConvertedArchive must report realtimeRemoved=1');
    assert.ok(!outgoing.messages[0].content.includes('灯塔暗格找到青铜钥匙'), 'realtime-covered B1 must be removed from outbound prompt');
    assert.ok(outgoing.messages[0].content.includes('地下室发现旧航海账簿'), 'uncovered B2 must remain as fallback');

    // (e) planTransamGapSources plans ONLY gap floors [2, 3] as first-hand ['chat', floor] sources, skipping B1 completely!
    const gapSources = backfill.planTransamGapSources(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true });
    assert.equal(gapSources.length, 2, 'gap planner must plan only missing floors 2 and 3');
    assert.ok(gapSources.every(s => s.key.includes('["chat",')), 'gap planner must prefer first-hand raw chat floors when originals exist');
    assert.deepEqual(gapSources.map(s => s.refs[0][0]), [2, 3]);

    // (f) After gap floor 2 & 3 get first-hand raw backfill events, whole archive is complete with 0 pending!
    await g.ingestEvent({
        event: { id: gapSources[0].key, messageId: 2, participants: ['沈星'], backfill: { stamp: gapSources[0].stamp, refs: [[2, s2]], book: '', usable: true } },
        facts: [{ id: 'f_gap_2', content: '玩家询问地下室里有什么。', entities: ['地下室'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_gap_2', sourceType: 'WITNESS' }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: gapSources[1].key, messageId: 3, participants: ['沈星'], backfill: { stamp: gapSources[1].stamp, refs: [[3, s3]], book: '', usable: true } },
        facts: [{ id: 'f_gap_3', content: '沈星在地下室发现泛黄航海账簿。', entities: ['沈星', '航海账簿'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_gap_3', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.coveredFloors.set(2, s2);
    g.coveredFloors.set(3, s3);

    const rAll = backfill.inspectTransamArchive(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true });
    assert.equal(rAll.pending, 0, 'after gap floors filled, pending must drop to 0');
    assert.equal(rAll.realtimeCovered, 2);
    assert.deepEqual(rAll.gapFloors, []);
    assert.deepEqual(backfill.planTransamGapSources(ctx, 'TA-Cov-Book', book, g, { requireKnowledge: true }), []);

    // (g) Editing floor 1 (changing its stamp) dynamically downgrades B1 back to pending!
    chat[1].mes = longStory + '（已编辑新增一段）';
    const bookEdited = {
        entries: {
            0: { ...book.entries[0], extra: { ta_big_summary_v1: { batch: 'B1', index: 0, source: [[0, s0], [1, backfill.floorStamp(chat[1])]] } } },
            1: book.entries[1]
        }
    };
    const rEdited = backfill.inspectTransamArchive(ctx, 'TA-Cov-Book', bookEdited, g, { requireKnowledge: true });
    assert.equal(rEdited.pending, 1, 'editing floor 1 must immediately invalidate realtime coverage for B1');
    assert.deepEqual(rEdited.gapFloors, [1]);
}

// =========================================================================
// 2. Compact Epistemic Rules (TRANS-AM online vs standalone) + Runner-Up Isolation
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('陆离');
    for (let i = 1; i <= 14; i++) {
        await g.ingestEvent({
            event: { id: `ev_${i}`, messageId: i, participants: ['沈星'] },
            facts: [{ id: `f_${i}`, content: `沈星在第${i}楼整理港务卷宗编号P${i}。`, entities: ['沈星', `P${i}`] }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_${i}`, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_secret_lu', messageId: 15, participants: ['陆离'] },
        facts: [{ id: 'f_lu_secret', content: '陆离私下藏起绝密港务密令9981。', entities: ['陆离', '9981'], isSecret: true }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_lu_secret', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const outMeta = {};
    const res = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '港务卷宗编号P14与9981',
        currentMsgId: 20,
        topK: 4,
        outMeta
    });
    assert.ok(Array.isArray(outMeta.runnerUpCandidates) && outMeta.runnerUpCandidates.length > 0, 'outMeta must capture runnerUpCandidates');
    assert.ok(outMeta.runnerUpCandidates.every(c => c.factId !== 'f_lu_secret'), 'runnerUpCandidates MUST strictly respect epistemic isolation (zero leak)');
    const activeIds = new Set(res.activeFacts.map(f => f.factId));
    assert.ok(outMeta.runnerUpCandidates.every(c => !activeIds.has(c.factId)), 'runnerUpCandidates must exclude already selected activeFacts');

    const fullPrompt = g.buildEpistemicPrompt({ npcId: '沈星', activeFacts: res.activeFacts, compactRules: false });
    const compactPrompt = g.buildEpistemicPrompt({ npcId: '沈星', activeFacts: res.activeFacts, compactRules: true });
    assert.ok(fullPrompt.includes('【双界认知边界铁律】：'), 'standalone Haro must keep full 3-point epistemic rules');
    assert.ok(compactPrompt.includes('【知情锚定】：'), 'TRANS-AM coordinated mode must use compact epistemic anchor');
    assert.ok(compactPrompt.length < fullPrompt.length - 80, 'compactRules must meaningfully save dynamic tokens');

    const fullScene = await g.buildSceneEpistemicPrompt(['沈星', '陆离'], 20, '港务卷宗', { topK: 4, compactRules: false });
    const compactScene = await g.buildSceneEpistemicPrompt(['沈星', '陆离'], 20, '港务卷宗', { topK: 4, compactRules: true });
    assert.ok(fullScene.includes('【多角色群像知情边界】：'));
    assert.ok(compactScene.includes('【群像知情锚定】：'));
}

// =========================================================================
// 3. readTransAmSummaryApiConfig (P2-6)
// =========================================================================
{
    const emptyEnv = { localStorage: makeMockStorage() };
    assert.equal(providerApi.readTransAmSummaryApiConfig(emptyEnv), null, 'standalone env without TRANS-AM settings returns null');

    const taStore = makeMockStorage();
    taStore.setItem('ta_big_summary_v1:settings', JSON.stringify({
        mode: 'custom',
        connections: {
            custom: {
                apiurl: 'https://generativelanguage.googleapis.com/v1beta/',
                model: 'gemini-2.5-flash',
                key: 'AIza-ta-sub-key',
                apiFormat: 'gemini'
            }
        }
    }));
    const cfg = providerApi.readTransAmSummaryApiConfig({ localStorage: taStore });
    assert.ok(cfg?.available);
    assert.equal(cfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
    assert.equal(cfg.model, 'gemini-2.5-flash');
    assert.equal(cfg.apiKey, 'AIza-ta-sub-key');
    assert.equal(cfg.apiFormat, 'google');
}

// =========================================================================
// 4. recall_judge.js prompt & strict response parser
// =========================================================================
{
    const sampleEntry = {
        id: 'rec_1',
        kind: 'recall',
        floor: 30,
        speaker: '沈星',
        presentNpcs: ['沈星', '陆离'],
        queryText: '那把钥匙和暗格里的东西你放哪了？',
        isAnaphora: true,
        expandedTerms: ['青铜钥匙'],
        items: [
            { factId: 'f_key', shortId: 'F01', npcId: '沈星', messageId: 12, effectiveText: '沈星把青铜钥匙藏在灯塔二楼暗格。', score: 0.88, emitted: true },
            { factId: 'f_tea', shortId: 'F02', npcId: '沈星', messageId: 29, effectiveText: '沈星早上喝了豆浆。', score: 0.31, emitted: true }
        ],
        runnerUpCandidates: [
            { factId: 'f_box', shortId: 'F09', npcId: '沈星', messageId: 14, effectiveText: '沈星把信封锁进了同一个暗格里。', score: 0.44 }
        ],
        replyExcerpt: '沈星压低声音道：“青铜钥匙还在二楼暗格，不过信封我暂时没提。”'
    };
    const prompt = recallJudge.buildRecallJudgePrompt(sampleEntry);
    assert.ok(prompt.includes('[RUNNER_UP_CANDIDATES (1'));
    assert.ok(prompt.includes('F09'));
    assert.ok(prompt.includes('[ASSISTANT_REPLY_EXCERPT]'));

    const rawJudgeJson = JSON.stringify({
        overallScore: 3,
        verdict: 'ok',
        dimensions: { relevance: 4, completeness: 2, conciseness: 3, boundary: 5 },
        diagnosis: '命中了核心钥匙线索，但漏召回了同暗格信封且混入1条冗余早餐记录。',
        suggestion: '可适度降低无实体命中的近楼层时效权重。',
        itemVerdicts: [
            { id: 'F01', mark: 'hit', reason: '直接回答了钥匙下落' },
            { id: 'F02', mark: 'noise', reason: '与暗格/钥匙无关' }
        ],
        missedCandidates: [
            { id: 'F09', reason: '问题问及暗格里的东西，应一并召回信封' },
            { id: 'F_HALLUCINATED', reason: '模型编造的 ID，必须被过滤掉' }
        ]
    });
    const parsed = recallJudge.parseRecallJudgeResponse(rawJudgeJson, sampleEntry, { model: 'gemini-2.5-flash' });
    assert.equal(parsed.status, 'done');
    assert.equal(parsed.overallScore, 3);
    assert.equal(parsed.dimensions.completeness, 2);
    assert.equal(parsed.itemMarks.f_key, 'hit');
    assert.equal(parsed.itemMarks.f_tea, 'noise');
    assert.equal(parsed.missedCandidates.length, 1, 'hallucinated missed candidate IDs must be stripped');
    assert.equal(parsed.missedCandidates[0].factId, 'f_box');
}

// =========================================================================
// 5. End-to-End index.js + memory_panel.js integration (AI Judge + Settings De-Confusion)
// =========================================================================
{
    const projectRoot = new URL('../', import.meta.url);
    let source = fs.readFileSync(new URL('index.js', projectRoot), 'utf8');
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const prompts = new Map();
    const handlers = new Map();
    const mockLocalStorage = makeMockStorage();
    mockLocalStorage.setItem('ta_big_summary_v1:settings', JSON.stringify({
        mode: 'custom',
        connections: { custom: { apiurl: 'https://api.ta-sub.test/v1', model: 'ta-fast-judge', key: 'sk-ta-sub', apiFormat: 'openai' } }
    }));

    const judgeCalls = [];
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 1,
            maskAbsentHistory: true,
            autoJudgeRecall: false,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://api.judge.test/v1', apiFormat: 'openai', model: 'judge-mini', savedApiKey: 'sk-j' },
            vectorApi: { mode: 'disabled' }
        }
    };
    const context = {
        chatId: 'judge-e2e-chat',
        name2: '沈星',
        characters: [{ name: '沈星' }],
        chat: [
            { is_user: true, name: '玩家', mes: '你把玉佩藏哪了？' }
        ]
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;
    let mountedActions = null;
    const mockBridge = {
        v: 1,
        detected: true,
        patched: true,
        activeTier: '4H',
        presetVersion: '1.4.1.2',
        historyFloors: 5,
        busy: false,
        modules: { haroMemory: true, timeline: true, pendingLedger: true }
    };

    function jquery(arg) {
        if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...transamBridge,
        ...providerApi,
        ...providerVault,
        ...providerSave,
        ...memoryAudit,
        ...recallJudge,
        generateSummary: async (cfg, opts) => {
            judgeCalls.push({ cfg, opts });
            return JSON.stringify({
                overallScore: 4,
                verdict: 'good',
                dimensions: { relevance: 5, completeness: 3, conciseness: 5, boundary: 5 },
                diagnosis: '精准命中书房玉佩，但第2条落选记忆也相关。',
                suggestion: '可将 topK 调至 4 以上覆盖关联线索。',
                itemVerdicts: [{ id: 'F1', mark: 'hit', reason: '精准命中核心物品' }],
                missedCandidates: [{ id: 'f2', reason: '同场景补充线索' }]
            });
        },
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        createMemoryLogStore,
        mountMemoryWand: (actions) => { mountedActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        ensureDisplayHideRegex: () => {},
        createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        chooseNpcRepairSources: () => [],
        buildNpcRepairPrompt: () => '',
        decodeNpcRepair: () => [],
        applyNpcRepair: async () => ({ added: 0, reused: 0, duplicates: 0, rejected: 0 }),
        npcRepairRules: '',
        localStorage: mockLocalStorage,
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (k, v) => prompts.set(k, v),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
        EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: mockLocalStorage },
        __taBridge__: mockBridge,
        __taCoreKernel__: { installed: true },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    // Seed 2 facts for 沈星 with topK=1 and disjoint non-self entities so f1 is recalled and f2 stays in runnerUpCandidates
    await graphInstance.ingestEvent({
        event: { id: 'ev_seed', messageId: 0, participants: ['沈星'] },
        facts: [
            { id: 'f_jade_1', shortId: 'f1', content: '沈星把青铜玉佩藏在书房暗格。', entities: ['沈星', '青铜玉佩', '书房'] },
            { id: 'f_jade_2', shortId: 'f2', content: '沈星把密道铜匙交给老管家保管。', entities: ['沈星', '老管家', '密道铜匙'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_jade_1', sourceType: 'ACTOR' },
            { npcId: '沈星', factId: 'f_jade_2', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    // Trigger recall -> verify compact rules + P1-3 division note + runnerUpCandidates captured
    await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    assert.ok(prompts.get('epistemic_graph_rag_build').includes('摘要分工'), 'P1-3: patched TRANS-AM build prompt must include <ta_record>/<ta_graph_delta> division');
    assert.ok(prompts.get('epistemic_graph_rag').includes('【知情锚定】：'), 'P1-5: TRANS-AM online must use compact epistemic footer');

    // Simulate reply arrival -> replyExcerpt attached to recall log
    context.chat.push({ is_user: false, name: '沈星', mes: '沈星低声说：“青铜玉佩就在书房暗格里。”' });
    await handlers.get('message_received')(1);

    const logsBeforeJudge = mountedActions.getLogs();
    const rec = logsBeforeJudge.entries.find(e => e.kind === 'recall');
    assert.ok(rec, 'recall entry recorded');
    assert.ok(rec.replyExcerpt.includes('青铜玉佩就在书房暗格里'), 'MESSAGE_RECEIVED must attach clean replyExcerpt to recall log');
    assert.equal(rec.runnerUpCandidates.length, 1, 'runnerUpCandidates must capture the runner-up fact');

    // Run LLM Judge via wandActions.judgeRecallLog
    const judged = await mountedActions.judgeRecallLog(rec.id);
    assert.equal(judgeCalls.length, 1);
    assert.equal(judged.aiEval.status, 'done');
    assert.equal(judged.aiEval.overallScore, 4);
    assert.equal(judged.aiEval.itemMarks.f_jade_1, 'hit');
    assert.equal(judged.aiEval.missedCandidates[0].factId, 'f_jade_2');

    // Export rated logs -> must merge BOTH hit (f_jade_1) AND AI missedCandidate (f_jade_2) into mustRecall!
    const exp = mountedActions.exportRecallLogs({ onlyRated: true });
    assert.equal(exp.payload.queries.length, 1);
    assert.deepEqual(exp.payload.queries[0].mustRecall.sort(), ['f_jade_1', 'f_jade_2']);

    // Verify UI rendering in memory_panel.js (Settings de-confusion + P2-6 import button + Logs AI eval box)
    const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
    const decodeEntities = str => String(str || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    class MiniEl {
        constructor(tag, attrs = {}) {
            this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.parentElement = null;
            this.listeners = new Map(); this._text = ''; this.isConnected = true; this.disabled = false;
            this.checked = false; this.hidden = false; this.open = false; this._value = undefined; this.style = {}; this.tabIndex = 0;
            this.dataset = new Proxy({}, {
                get: (_, p) => this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
                set: (_, p, v) => { this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(v); return true; }
            });
            this.classList = {
                _l: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
                add: (...c) => { const s = new Set(this.classList._l()); c.forEach(x => s.add(x)); this.attrs.class = [...s].join(' '); },
                remove: (...c) => { const s = new Set(this.classList._l()); c.forEach(x => s.delete(x)); this.attrs.class = [...s].join(' '); },
                toggle: (c, f) => { const h = this.classList._l().includes(c); const w = f === undefined ? !h : Boolean(f); if (w) this.classList.add(c); else this.classList.remove(c); return w; },
                contains: c => this.classList._l().includes(c)
            };
            for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
        }
        get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = String(v); }
        get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = String(v); }
        get value() { return this._value ?? (this.attrs.value || ''); } set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
        get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
        set textContent(v) { this.children = []; this._text = String(v ?? ''); }
        set innerHTML(html) { this.children = []; this._text = ''; parseHtml(this, String(html || '')); }
        setAttribute(k, v) { this.attrs[k] = String(v ?? ''); if (k === 'hidden') this.hidden = true; if (k === 'open') this.open = true; if (k === 'disabled') this.disabled = true; if (k === 'checked') this.checked = true; if (k === 'value') this._value = String(v ?? ''); }
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
        append(...n) { n.forEach(x => this.appendChild(x)); }
        appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
        remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
        matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchS(this, part)); }
        closest(sel) { let c = this; while (c) { if (c.matches(sel)) return c; c = c.parentElement; } return null; }
        querySelectorAll(sel) { const o = []; const w = n => { for (const c of n.children) if (c.tagName !== '#TEXT') { if (matchC(c, sel)) o.push(c); w(c); } }; w(this); return o; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        async dispatch(t, target = this) { const ev = { type: t, target, preventDefault() {} }; let c = target; while (c) { for (const fn of (c.listeners.get(t) || [])) await fn(ev); c = c.parentElement; } }
    }
    function matchS(el, p) {
        if (!el || el.tagName === '#TEXT') return false;
        const mT = p.match(/^([a-zA-Z0-9_-]+)/); if (mT && el.tagName !== mT[1].toUpperCase()) return false;
        for (const m of p.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
        for (const m of p.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
        for (const m of p.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) { if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; } else if (el.attrs[m[1]] !== m[2]) return false; }
        return true;
    }
    function matchC(el, sel) {
        return sel.split(',').map(s => s.trim()).filter(Boolean).some(ch => {
            const ps = ch.split(/\s+/).filter(Boolean); if (!matchS(el, ps[ps.length - 1])) return false;
            let c = el.parentElement; for (let i = ps.length - 2; i >= 0; i--) { while (c && !matchS(c, ps[i])) c = c.parentElement; if (!c) return false; c = c.parentElement; } return true;
        });
    }
    function parseHtml(root, html) {
        const st = [root];
        const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
        let m;
        while ((m = re.exec(html)) !== null) {
            const top = st[st.length - 1];
            if (m[0].startsWith('<!--')) continue;
            if (m[1]) { const ct = m[1].toUpperCase(); for (let i = st.length - 1; i > 0; i--) if (st[i].tagName === ct) { st.length = i; break; } continue; }
            if (m[2]) {
                const tag = m[2].toLowerCase(), attrs = {};
                for (const am of (m[3] || '').matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
                const el = new MiniEl(tag, attrs); top.appendChild(el); if (!VOID_TAGS.has(tag) && !m[4]) st.push(el);
            } else if (m[5]) { const t = new MiniEl('#TEXT'); t._text = decodeEntities(m[5]); top.appendChild(t); }
        }
    }

    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    let lastPopup = null;
    const body = new MiniEl('body');
    body.appendChild(new MiniEl('div', { id: 'extensionsMenu' }));
    const uiSb = {
        HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL, POPUP_TYPE: { DISPLAY: 'display' },
        Popup: class { constructor(html, _t, _i, opts = {}) { this.dlg = new MiniEl('div', { class: 'popup' }); this.dlg.innerHTML = html; this.opts = opts; lastPopup = this; } show() { this.opts.onOpen?.(); } complete() { this.opts.onClose?.(); } completeCancelled() { this.opts.onClose?.(); } },
        document: { activeElement: null, body, getElementById: id => body.querySelector(`#${id}`), querySelector: sel => body.querySelector(sel), createElement: tag => new MiniEl(tag) },
        confirm: () => true, setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, globalThis: null
    };
    uiSb.globalThis = uiSb;
    vm.runInNewContext(panelSrc, uiSb, { filename: 'memory_panel.js' });

    assert.equal(uiSb.mountMemoryWand(mountedActions), true);
    assert.equal(uiSb.openMemoryCenter('settings'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // Settings de-confusion when TRANS-AM coordinated
    assert.equal(panel.querySelector('[data-state="recentWindowLabel"]').textContent, '老存档回填末尾保留（楼）');
    assert.equal(panel.querySelector('[data-state="windowCoordHint"]').hidden, false);
    assert.ok(panel.querySelector('[data-state="autoHideLabel"]').textContent.includes('休眠'));

    // P2-6 import TRANS-AM sub-API button visible & fills summary custom API fields
    const importBtn = panel.querySelector('[data-state="importTransamSubApi"]');
    assert.equal(importBtn.hidden, false, 'importTransamSubApi button must show when TRANS-AM sub-API exists');
    await panel.dispatch('click', importBtn);
    const sumSec = panel.querySelector('[data-api="summary"]');
    assert.equal(sumSec.querySelector('[data-field="baseUrl"]').value, 'https://api.ta-sub.test/v1');
    assert.equal(sumSec.querySelector('[data-field="model"]').value, 'ta-fast-judge');
    assert.equal(sumSec.querySelector('[data-field="apiKey"]').value, 'sk-ta-sub');

    // Switch to Logs tab -> verify AI eval box, 4 dimensions, diagnosis, missed candidate box
    const logsTabBtn = panel.querySelector('[role="tab"][data-tab="logs"]');
    await panel.dispatch('click', logsTabBtn);
    const aiBox = panel.querySelector('.egm-ai-eval-box.is-done');
    assert.ok(aiBox, 'Logs tab must render AI evaluation card');
    assert.ok(aiBox.textContent.includes('AI 总评 ★ 4/5'));
    assert.ok(aiBox.textContent.includes('相关性 5'));
    assert.ok(aiBox.textContent.includes('精准命中书房玉佩'));
    assert.ok(aiBox.querySelector('.egm-ai-missed-box'), 'must display missed candidates box from runner-up pool');
    assert.ok(aiBox.textContent.includes('老管家保管'));
}

console.log('[PASS] verify_clean_handoff_and_judge: unified coverage ledger, gap-only sync, compact/standalone parity, TRANS-AM sub-API reuse & LLM recall judge all passed');
