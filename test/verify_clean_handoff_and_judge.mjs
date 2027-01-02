import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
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
// 1. Unified Realtime Coverage Ledger & Provenance Stamp Invalidation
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

    assert.deepEqual(backfill.bookSources('TA-Cov-Book', book, chat).map(s => s.refs),
        [[[0, s0], [1, s1]], [[2, s2], [3, s3]]], 'archive provenance still includes the original player inputs');
    const editedInput = chat.map((row, i) => i === 2 ? { ...row, mes: '别去地下室。' } : row);
    assert.deepEqual(backfill.bookSources('TA-Cov-Book', book, editedInput).map(s => s.refs),
        [[[0, s0], [1, s1]]], 'an edited input invalidates its entire mixed archive entry');

    // Anti-empty-coverage trap: floor 1 has coveredFloors stamp + realtime event with 0 facts on long prose (>=200 chars)
    await g.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: s1, coveredPairFloors: [0, 1] },
        facts: [],
        epistemicGrants: []
    }, { skipEmbedding: true });
    g.coveredFloors.set(0, s0);
    g.coveredFloors.set(1, s1);
    assert.deepEqual([...backfill.effectiveRealtimeFloors(g, chat)], [], 'long assistant floor with 0 facts must NOT count as realtime covered');

    // Real fact ingested on floor 1 -> realtime coverage activates
    await g.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: s1, coveredPairFloors: [0, 1] },
        facts: [{ id: 'turn_1_key', content: '沈星在灯塔二楼暗格找到港务青铜钥匙。', entities: ['沈星', '青铜钥匙'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'turn_1_key', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    assert.deepEqual([...backfill.effectiveRealtimeFloors(g, chat)].sort(), [0, 1], 'verified fact + grant certifies realtime pair');

    // Editing floor 1 (changing its stamp) dynamically invalidates realtime coverage
    chat[1].mes = longStory + '（已编辑新增一段）';
    assert.deepEqual([...backfill.effectiveRealtimeFloors(g, chat)], [], 'an edited response cannot certify the preceding player action');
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
    assert.ok(prompt.includes('[ASSISTANT_REPLY]'));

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
    let source = runtimeSource();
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
        modules: { haroMemory: true, timeline: true, pendingLedger: true, historyWindow: true }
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
    Object.assign(sandbox,runtimeModules);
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
    assert.ok(prompts.get('epistemic_graph_rag_build').includes('摘要分工'), 'P1-3: patched TRANS-AM build prompt must include <ta_record>/<ta_graph_delta> division when historyWindow is enabled');
    assert.ok(prompts.get('epistemic_graph_rag').includes('【知情锚定】：'), 'P1-5: TRANS-AM online must use compact epistemic footer');

    // Verify historyWindow=false omits <ta_record> division note, then restore
    mockBridge.modules.historyWindow = false;
    await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    assert.ok(prompts.get('epistemic_graph_rag_build').includes('逐场核对') && !prompts.get('epistemic_graph_rag_build').includes('摘要分工'), 'historyWindow=false must omit <ta_record> division note');
    mockBridge.modules.historyWindow = true;
    await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');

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
        askConfirmation: async () => true, setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, globalThis: null
    };
    uiSb.globalThis = uiSb;
    vm.runInNewContext(panelSrc, uiSb, { filename: 'memory_panel.js' });

    assert.equal(uiSb.mountMemoryWand(mountedActions), true);
    assert.equal(uiSb.openMemoryCenter('settings'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // Settings historyControls are owned directly by Haro without Trans-AM window ownership toggles
    assert.equal(panel.querySelector('[data-backfill-reserve]'), null);
    assert.equal(panel.querySelector('[data-state="recentWindowLabel"]'), null);
    assert.equal(panel.querySelector('[data-action="openTransamHistory"]'), null);
    assert.equal(panel.querySelector('[data-state="windowCoordHint"]'), null);
    assert.ok(panel.querySelector('[data-action="previewBackfill"]'));
    assert.ok(panel.querySelector('[data-state="historyControls"]'));
    assert.ok(panel.querySelector('[data-config-field="isolationMode"]'));
    assert.ok(panel.querySelector('[data-config-field="maskAbsentHistory"]'));
    uiSb.refreshMemoryPanel();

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

    // #3 [P1]: Keyless TRANS-AM import must clear previously typed draft API key
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="settings"]'));
    sumSec.querySelector('[data-field="apiKey"]').value = 'sk-previous-provider-secret';
    mockLocalStorage.setItem('ta_big_summary_v1:settings', JSON.stringify({
        mode: 'custom',
        connections: {
            custom: {
                apiurl: 'http://127.0.0.1:11434/v1/chat/completions',
                model: 'qwen2.5:14b',
                key: '',
                apiFormat: 'openai'
            }
        }
    }));
    await panel.dispatch('click', importBtn);
    assert.equal(sumSec.querySelector('[data-field="baseUrl"]').value, 'http://127.0.0.1:11434/v1', '#12: UI import must strip /chat/completions');
    assert.equal(sumSec.querySelector('[data-field="apiKey"]').value, '', '#3 [P1]: keyless import must clear previous draft API key');

    // #14 [P3]: Cancelled single judgeRecallLog must show cancellation notice instead of success
    // Close & reopen on Logs tab so apiDirty from the import draft test above is clean
    lastPopup.complete(0);
    const origJudgeFn = mountedActions.judgeRecallLog;
    mountedActions.judgeRecallLog = async () => null;
    assert.equal(uiSb.openMemoryCenter('logs'), true);
    const panelLogs = lastPopup.dlg.querySelector('#eg-memory-panel');
    const rejudgeBtn = panelLogs.querySelector('[data-action="judgeLog"]');
    assert.ok(rejudgeBtn);
    await panelLogs.dispatch('click', rejudgeBtn);
    const noticeText = panelLogs.querySelector('[data-state="notice"]')?.textContent || '';
    assert.ok(noticeText.includes('取消'), `#14 [P3]: cancelled judge must show cancel notice, got: ${noticeText}`);
    assert.ok(!noticeText.includes('评分完成'), '#14 [P3]: cancelled judge must not report completion');
    mountedActions.judgeRecallLog = origJudgeFn;
}

// =========================================================================
// Part 6: Codex 14-item Review Fixes Regression (#1–#14)
// =========================================================================
{
    // #12 [P2] readTransAmSummaryApiConfig strips /chat/completions and Gemini :generateContent
    const st12 = new Map([
        ['ta_big_summary_v1:settings', JSON.stringify({
            mode: 'custom',
            connections: { custom: { apiurl: 'https://proxy.example.com/v1/chat/completions/', model: 'gpt-4o-mini', key: 'sk-12', apiFormat: 'openai' } }
        })]
    ]);
    const cfg12 = providerApi.readTransAmSummaryApiConfig({ localStorage: { getItem: k => st12.get(k) ?? null } });
    assert.equal(cfg12.baseUrl, 'https://proxy.example.com/v1', '#12 [P2]: must strip /chat/completions');
    assert.doesNotThrow(() => providerApi.normalizeProviderConfig('summary', cfg12), '#12 [P2]: normalized imported URL must pass normalizeProviderConfig');

    const st12g = new Map([
        ['ta_big_summary_v1:settings', JSON.stringify({
            mode: 'custom',
            connections: { custom: { apiurl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=abc', model: 'gemini-2.5-flash', key: 'gk-12', apiFormat: 'google' } }
        })]
    ]);
    const cfg12g = providerApi.readTransAmSummaryApiConfig({ localStorage: { getItem: k => st12g.get(k) ?? null } });
    assert.equal(cfg12g.baseUrl, 'https://generativelanguage.googleapis.com/v1beta', '#12 [P2]: must strip Gemini action suffix');
    assert.doesNotThrow(() => providerApi.normalizeProviderConfig('summary', cfg12g));

    // #10 [P2] & #11 [P2] Scene mode character-scoped judge IDs + deduplication + exact long (>80 char) backfill factId
    const longBackfillFactId = 'eg-backfill:["worldbook_super_long_novel_archive_name_沈仁县世界线收束V14.10_剧情分析","batch_2026_12_10_01"]:0/7';
    assert.ok(longBackfillFactId.length > 90, 'test factId exceeds 80 chars');
    const sceneEntry = {
        id: 'log_scene_1',
        kind: 'recall',
        isSceneMode: true,
        sceneNpcs: ['沈星', '陆离'],
        presentNpcs: ['沈星', '陆离'],
        floor: 12,
        retrievalMsgId: 11,
        queryText: '玉佩到底在谁手里？',
        items: [
            { factId: 'f_shared', shortId: 'f1', npcId: '沈星', messageId: 3, effectiveText: '沈星亲眼见玉佩在暗格。', score: 0.9, emitted: true },
            { factId: 'f_shared', shortId: 'f1', npcId: '陆离', messageId: 3, effectiveText: '陆离听说玉佩掉进井里。', score: 0.85, emitted: true }
        ],
        runnerUpCandidates: [
            { factId: longBackfillFactId, shortId: 'f9', npcId: '沈星', messageId: 2, effectiveText: '沈星记得密室开关。', score: 0.5 },
            { factId: longBackfillFactId, shortId: 'f9', npcId: '陆离', messageId: 2, effectiveText: '陆离也知道密室开关。', score: 0.45 }
        ]
    };
    const scenePrompt = recallJudge.buildRecallJudgePrompt(sceneEntry);
    assert.ok(scenePrompt.includes('id=沈星::f1') && scenePrompt.includes('id=陆离::f1'), '#10 [P2]: scene prompt must emit character-scoped recalled IDs');
    assert.ok(scenePrompt.includes('id=沈星::f9') && scenePrompt.includes('id=陆离::f9'), '#10 [P2]: scene prompt must emit character-scoped runner-up IDs');

    const parsedScene = recallJudge.parseRecallJudgeResponse(JSON.stringify({
        overallScore: 4,
        verdict: 'good',
        dimensions: { relevance: 4, completeness: 3, conciseness: 5, boundary: 4 },
        diagnosis: '群像分视角核对完成',
        suggestion: '补充密室线索',
        itemVerdicts: [
            { id: '沈星::f1', mark: 'hit', reason: '沈星准确' },
            { id: '陆离::f1', mark: 'leak', reason: '陆离越权' },
            { id: 'f1', mark: 'noise', reason: '歧义裸ID不得覆盖' }
        ],
        missedCandidates: [
            { id: '沈星::f9', reason: '沈星漏记' },
            { id: '陆离::f9', reason: '陆离漏记' }
        ]
    }), sceneEntry, { model: 'judge-scene' });

    assert.equal(parsedScene.itemMarks['沈星::f_shared'], 'hit', '#10 [P2]: 沈星 verdict preserved');
    assert.equal(parsedScene.itemMarks['陆离::f_shared'], 'leak', '#10 [P2]: 陆离 verdict preserved without overwrite');
    assert.equal(parsedScene.missedCandidates.length, 2, '#10 [P2]: scene missedCandidates must deduplicate by (npcId, factId)');

    const logStore11 = createMemoryLogStore({ storage: null });
    const loggedScene = logStore11.appendRecall('chat_11', sceneEntry);
    const savedScene = logStore11.saveAiEval('chat_11', loggedScene.id, parsedScene);
    assert.equal(savedScene.aiEval.missedCandidates[0].factId, longBackfillFactId, '#11 [P2]: long factId must NOT be truncated in saved aiEval');
    const exp11 = logStore11.exportRecall('chat_11', { onlyRated: true });
    const qShen = exp11.payload.queries.find(q => q.npcId === '沈星');
    const qLu = exp11.payload.queries.find(q => q.npcId === '陆离');
    assert.deepEqual(qShen.mustRecall.sort(), [longBackfillFactId, 'f_shared'].sort(), '#10/#11: 沈星 replay export keeps exact long factId and hit');
    assert.deepEqual(qLu.mustRecall, [longBackfillFactId], '#10/#11: 陆离 replay export keeps exact long factId');
    assert.deepEqual(qLu.mustNotRecall, ['f_shared'], '#10: 陆离 leak attributed only to 陆离');

    // #1 [P1], #4 [P1], #6 [P2], #7 [P2], #9 [P2], #13 [P2] via index.js VM harness
    const sourceIdx = runtimeSource()
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const handlers6 = new Map();
    const prompts6 = new Map();
    const taEventListeners = new Map();
    const judgeCalls6 = [];
    let currentBook6 = null;
    const chat6 = [
        { is_user: true, name: '玩家', mes: '玉佩在哪？', extra: { ta_big_summary_v1: { batch: 'b6', floor: 0 } } },
        { is_user: false, name: '沈星', mes: '沈星叹了口气，把玉佩的事交代清楚。', extra: { ta_big_summary_v1: { batch: 'b6', floor: 1 } } }
    ];
    const st6a = backfill.floorStamp(chat6[0]);
    const st6b = backfill.floorStamp(chat6[1]);
    const bookName6 = 'book_codex6';
    const settings6 = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            activeSpeaker: '',
            topK: 1,
            maxPromptChars: 3200,
            recentWindowSize: 16,
            maskAbsentHistory: true,
            autoJudgeRecall: true,
            // This fixture supplies only a judge, no extraction provider.
            // Hybrid ordering is exercised in verify_190_sequence.
            realtimeBuildMode: 'inline',
            nativeChronicle: { enabled: false },
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://judge.test/v1', model: 'auto-judge-m' }
        }
    };
    const ctx6 = {
        chatId: 'codex6-chat',
        name2: '沈星',
        characters: [{ name: '沈星' }],
        chat: chat6,
        chatMetadata: { world_info: bookName6, ta_big_summary_v1: { book: bookName6 } },
        loadWorldInfo: async () => currentBook6
    };
    let g6;
    let ready6;
    let actions6 = null;
    const sb6 = {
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
            judgeCalls6.push({ cfg, opts });
            return JSON.stringify({
                overallScore: 5,
                verdict: 'good',
                dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
                diagnosis: '后台自动评分成功',
                suggestion: '无需调整',
                itemVerdicts: [],
                missedCandidates: []
            });
        },
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        createMemoryLogStore,
        mountMemoryWand: (a) => { actions6 = a; return true; },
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
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { ready6 = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: settings6,
        eventSource: { on: (e, h) => handlers6.set(e, h), removeListener: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (k, v) => prompts6.set(k, v),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => ctx6,
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
        EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
        // Keep the staged transaction separate from the live graph during
        // the final source check, just like the extension does in production.
        LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
            constructor(embedder) { super(embedder); g6 ??= this; }
        },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: {
            addEventListener: (e, fn) => taEventListeners.set(e, fn),
            removeEventListener: () => {},
            dispatchEvent: () => {},
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
        },
        // Notice: NO __taBridge__ and NO __taCoreKernel__ — only chatMetadata.ta_big_summary_v1 exists!
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sb6.globalThis = sb6;
    Object.assign(sb6,runtimeModules);
    vm.runInNewContext(sourceIdx, sb6, { filename: 'index.js' });
    await ready6;

    // Seed realtime event WITH fact and grant on floor 1
    await g6.ingestEvent({
        event: { id: 'ev6_nogrant', messageId: 1, participants: ['沈星'], coveredPairFloors: [0, 1], floorStamp: st6b },
        facts: [{ id: 'f6_nogrant', content: '沈星提及了玉佩。', entities: ['沈星', '玉佩'] }],
        epistemicGrants: []
    }, { skipEmbedding: true });
    g6.coveredFloors.set(0, st6a);
    g6.coveredFloors.set(1, st6b);
    assert.deepEqual([...backfill.effectiveRealtimeFloors(g6, chat6)], [], '#7 [P2]: fact without NPC knowledge grant must NOT certify realtime coverage');

    // Now grant knowledge to 沈星
    g6.grantKnowledge({ npcId: '沈星', factId: 'f6_nogrant', sourceType: 'ACTOR', learnedAtMsg: 1 });

    // #9 [P2]: Old chat with ta_big_summary_v1 metadata but NO active TRANS-AM preset must keep FULL 3-point epistemic rules
    await sb6.epistemicGraphInterceptor(ctx6.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    assert.ok(prompts6.get('epistemic_graph_rag').includes('【双界认知边界铁律】'), '#9 [P2]: without active TRANS-AM preset, full 3-point epistemic rules must be preserved');

    // #4 [P1]: Background autoJudgeRecall must NOT block itself on MESSAGE_RECEIVED
    ctx6.chat.push({ is_user: false, name: '沈星', mes: '沈星说玉佩藏在抽屉里。' });
    await handlers6.get('message_received')(2);
    // Let autoJudgeChain microtasks flush
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
    assert.equal(judgeCalls6.length, 1, '#4 [P1]: background autoJudgeRecall must actually call provider once');
    const autoRatedEntry = actions6.getLogs().entries.find(e => e.kind === 'recall');
    assert.equal(autoRatedEntry.aiEval?.status, 'done', '#4 [P1]: autoJudgeRecall must save done aiEval');

    // #13 [P2]: Batch judge must follow the exact unrated filter (skip already AI-evaluated entries) & manual rating removed
    assert.equal(actions6.rateRecallLog, undefined, 'manual rateRecallLog must be removed');
    settings6['st-epistemic-graph-rag'].autoJudgeRecall = false;
    await sb6.epistemicGraphInterceptor(ctx6.chat.map(m => ({ ...m })), 8192, () => {}, 'normal'); // log #2 (will stay unrated)
    await sb6.epistemicGraphInterceptor(ctx6.chat.map(m => ({ ...m })), 8192, () => {}, 'normal'); // log #3 (newest -> AI-rate it first)
    const recallEntries6 = actions6.getLogs().entries.filter(e => e.kind === 'recall');
    const newestLog = recallEntries6[0];
    const unratedLog = recallEntries6[1];
    const judgedNewest = await actions6.judgeRecallLog(newestLog.id);
    assert.equal(judgedNewest.aiEval?.status, 'done');
    const newestEvalTs = judgedNewest.aiEval.evaluatedAt;
    const callsBeforeBatch = judgeCalls6.length;
    const batchRes = await actions6.judgePendingRecalls({ limit: 1 });
    assert.equal(batchRes.total, 1);
    assert.equal(batchRes.succeeded, 1);
    assert.equal(judgeCalls6.length, callsBeforeBatch + 1);
    const afterBatch = actions6.getLogs().entries;
    assert.equal(afterBatch.find(e => e.id === newestLog.id).aiEval?.evaluatedAt, newestEvalTs, '#13 [P2]: already AI-rated entry must be skipped by batch judge');
    assert.equal(afterBatch.find(e => e.id === unratedLog.id).aiEval?.status, 'done', '#13 [P2]: truly unrated entry must be scored');
}

// Verify each floor against its own live branch (swipe, user swipe, coverageComplete)
{
    const marker = 'ta_big_summary_v1';
    const chat = ['我把包裹递给你。', '沈星接过包裹。', '门锁密码换成四二九零。'].map((mes, floor) => ({
        is_system: true, is_user: floor === 0, mes, name: floor === 0 ? '玩家' : '沈星',
        extra: { [marker]: { batch: 'F', floor } }
    }));
    const refs = chat.map((row, i) => [i, backfill.floorStamp(row)]);
    const ctx = { chat, chatId: 'gap', chatMetadata: { [marker]: { book: 'B' } } };
    const book = { entries: [{ content: '沈星接过包裹。', extra: { [marker]: { batch: 'F', source: refs, index: 0 } } }] };
    const graph = new LongTermEpistemicGraph();
    const covered = () => [...backfill.effectiveRealtimeFloors(graph, chat)].sort();
    async function record(event, granted = true) {
        const id = event.id + '/fact';
        await graph.ingestEvent({
            event: { ...event, participants: ['沈星'] },
            facts: [{ id, content: '沈星接过包裹。' }],
            epistemicGrants: granted ? [{ npcId: '沈星', factId: id, sourceType: 'ACTOR' }] : []
        }, { skipEmbedding: true });
    }
    const summary = backfill.planSources(ctx, 'B', book, true)[0];
    await record({ id: summary.key, messageId: 2,
        backfill: { book: 'B', refs, stamp: summary.stamp, usable: true, archiveComplete: true } });
    backfill.updateCoverage(graph, [summary], { chat });
    assert.equal(graph.coveredFloors.size, 0);
    await record({ id: 'first', messageId: 1, floorStamp: refs[1][1], userStamp: refs[0][1],
        swipe: 0, userSwipe: 0, coveredPairFloors: [0, 1], coverageComplete: true });
    await record({ id: 'stale', messageId: 2, floorStamp: 'other-branch' });
    await record({ id: 'ungranted', messageId: 2, floorStamp: refs[2][1] }, false);
    graph.coveredFloors = new Map(refs);
    assert.deepEqual(covered(), [0, 1]);
    chat[1].swipe_id = 1;
    assert.deepEqual(covered(), [], 'same text, different reply swipe');
    chat[1].swipe_id = 0;
    chat[0].swipe_id = 1;
    assert.deepEqual(covered(), [], 'same text, different user swipe');
    chat[0].swipe_id = 0;
    graph.events.get('first').coverageComplete = false;
    assert.deepEqual(covered(), [], 'truncated extraction does not cover an entire turn');
    graph.events.get('first').coverageComplete = true;
    assert.deepEqual(covered(), [0, 1]);
}

console.log('[PASS] verify_clean_handoff_and_judge: realtime coverage ledger, compact/standalone parity, TRANS-AM sub-API reuse & LLM recall judge passed');
