import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    createMemoryLogStore,
    summarizeLogs,
    filterLogEntries,
    buildRecallReplayExport,
    MEMORY_LOG_STORAGE_PREFIX
} from '../memory_logs.js';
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
import * as recallJudge from '../recall_judge.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';
import { runEvalSuite } from './verify_recall_quality.mjs';
import { matchesWriteRow } from '../write_audit.js';

function makeMockStorage({ quotaLimitBytes = Infinity } = {}) {
    const map = new Map();
    return {
        map,
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) {
            const s = String(v);
            if (s.length > quotaLimitBytes) throw new Error('QuotaExceededError');
            map.set(k, s);
        },
        removeItem(k) { map.delete(k); }
    };
}

// =========================================================================
// Part 1: Pure memory_logs.js unit tests + verify_recall_quality replay
// =========================================================================
{
    let clock = 1700000000000;
    const storage = makeMockStorage();
    const store = createMemoryLogStore({ storage, maxEntriesPerChat: 4, now: () => (clock += 1000) });

    const r1 = store.appendRecall('chat-a', {
        triggerType: 'normal',
        floor: 12,
        retrievalMsgId: 11,
        speaker: '沈星',
        presentNpcs: ['沈星', '陆离'],
        queryText: '玉佩藏在哪里？',
        isAnaphora: false,
        expandedTerms: ['青铜玉佩'],
        usedVector: false,
        visibleCount: 25,
        elapsedMs: 3.45,
        recalledCount: 2,
        emittedCount: 2,
        promptChars: 380,
        promptPreview: '<epistemic_long_term_memory>...</epistemic_long_term_memory>',
        items: [
            {
                factId: 'f_jade',
                shortId: 'F01',
                npcId: '沈星',
                messageId: 4,
                effectiveText: '沈星把玉佩藏进了书房夹层。',
                sourceType: 'ACTOR',
                score: 0.872,
                scoreBreakdown: { vector: 0.8, lexical: 0.8, recency: 0.96, salience: 0.9, strength: 0.2, mmrSelected: true },
                emitted: true
            },
            {
                factId: 'f_tea',
                shortId: 'F02',
                npcId: '沈星',
                messageId: 10,
                effectiveText: '沈星在客栈喝了一杯凉茶。',
                sourceType: 'ACTOR',
                score: 0.21,
                scoreBreakdown: { vector: 0.1, lexical: 0.1, recency: 0.99 },
                emitted: true
            }
        ]
    });
    store.appendOp('chat-a', { opType: 'ingest', floor: 12, title: '实时建图 · 第 12 楼', summary: '写入 2 条事实' });
    store.appendOp('chat-a', { opType: 'delete_floor', floor: 11, title: '删楼联动', summary: '撤回 1 条记忆' });
    store.appendOp('chat-a', { opType: 'swipe', floor: 12, title: '换页切换', summary: '分支 0 -> 1' });
    store.appendOp('chat-a', { opType: 'tell', floor: 13, title: '知情传递', summary: '沈星 -> 陆离' });

    // Ring buffer cap = 4 -> oldest entry dropped, newest first
    const capped = store.getLogs('chat-a');
    assert.equal(capped.length, 4, 'ring buffer must cap entries at maxEntriesPerChat');
    assert.equal(capped[0].opType, 'tell', 'entries must be ordered newest first');

    // Manual rating API must be removed; AI judge eval persistence roundtrip
    assert.equal(store.rateRecall, undefined, 'manual rateRecall API must be removed');
    const r2 = store.appendRecall('chat-b', {
        triggerType: 'normal',
        floor: 20,
        retrievalMsgId: 19,
        speaker: '沈星',
        presentNpcs: ['沈星'],
        queryText: '书房里的青铜玉佩',
        recalledCount: 2,
        emittedCount: 2,
        promptChars: 240,
        items: [
            { factId: 'f_jade', shortId: 'F01', npcId: '沈星', messageId: 4, effectiveText: '沈星把青铜玉佩藏进了书房夹层。', sourceType: 'ACTOR', score: 0.91, emitted: true },
            { factId: 'f_tea', shortId: 'F02', npcId: '沈星', messageId: 10, effectiveText: '沈星在客栈喝了一杯凉茶。', sourceType: 'ACTOR', score: 0.15, emitted: true }
        ]
    });
    store.appendOp('chat-b', { opType: 'ingest', floor: 20, title: '实时建图 · 第 20 楼', summary: '写入 1 条事实' });

    const judged = store.saveAiEval('chat-b', r2.id, {
        status: 'done',
        overallScore: 2,
        verdict: 'bad',
        dimensions: { relevance: 3, completeness: 3, conciseness: 1, boundary: 5 },
        diagnosis: '第二条凉茶属于冗余噪音',
        suggestion: '对无关生活片段降权',
        itemMarks: { f_jade: 'hit', f_tea: 'noise' },
        itemVerdicts: {
            f_jade: { mark: 'hit', reason: '直接回答玉佩去向' },
            f_tea: { mark: 'noise', reason: '与玉佩问题无关' }
        },
        model: 'gpt-4o-mini'
    });
    assert.equal(judged.aiEval.overallScore, 2);
    assert.equal(judged.aiEval.verdict, 'bad');
    assert.equal(judged.aiEval.itemMarks.f_jade, 'hit');
    assert.equal(judged.aiEval.itemMarks.f_tea, 'noise');
    assert.equal(judged.rating, undefined, 'new recall entries must not carry legacy manual rating');

    // Legacy localStorage entry with stale manual rating must be stripped on reload
    const legacyKey = `${MEMORY_LOG_STORAGE_PREFIX}chat-legacy`;
    storage.setItem(legacyKey, JSON.stringify([{
        id: 'rec_legacy_1',
        ts: 1700000001000,
        chatId: 'chat-legacy',
        kind: 'recall',
        speaker: '沈星',
        items: [],
        rating: { score: 5, verdict: 'good', note: '旧版人工备注', itemMarks: {} },
        aiEval: null
    }]));

    // Fresh store instance reloads persisted logs & AI evals from localStorage
    const reloadedStore = createMemoryLogStore({ storage, maxEntriesPerChat: 10 });
    const legacyLogs = reloadedStore.getLogs('chat-legacy');
    assert.equal(legacyLogs.length, 1);
    assert.equal(legacyLogs[0].rating, undefined, 'legacy manual rating field must be stripped on load');
    assert.equal(reloadedStore.isRecallEntryRated(legacyLogs[0]), false, 'legacy manual rating without aiEval must not count as rated');

    const reloadedLogs = reloadedStore.getLogs('chat-b');
    assert.equal(reloadedLogs.length, 2, 'logs must persist across store reload');
    const reloadedRecall = reloadedLogs.find(e => e.id === r2.id);
    assert.equal(reloadedRecall.aiEval.overallScore, 2);
    assert.equal(reloadedRecall.aiEval.diagnosis, '第二条凉茶属于冗余噪音');
    assert.equal(reloadedRecall.aiEval.itemMarks.f_jade, 'hit');

    const summary = summarizeLogs(reloadedLogs);
    assert.equal(summary.total, 2);
    assert.equal(summary.recallCount, 1);
    assert.equal(summary.opCount, 1);
    assert.equal(summary.ratedCount, 1);
    assert.equal(summary.avgScore, 2);
    assert.equal(summary.lowScoreCount, 1);
    assert.equal(summary.hitFactsCount, 1);
    assert.equal(summary.noiseFactsCount, 1);

    assert.equal(filterLogEntries(reloadedLogs, { filter: 'recall' }).length, 1);
    assert.equal(filterLogEntries(reloadedLogs, { filter: 'op' }).length, 1);
    assert.equal(filterLogEntries(reloadedLogs, { filter: 'rated' }).length, 1);
    assert.equal(filterLogEntries(reloadedLogs, { filter: 'low' }).length, 1);
    assert.equal(filterLogEntries(reloadedLogs, { query: '冗余噪音' }).length, 1);

    // Export rated logs -> directly runnable by verify_recall_quality.mjs runEvalSuite!
    const exported = reloadedStore.exportRecall('chat-b', { onlyRated: true });
    assert.equal(exported.payload.queries.length, 1);
    assert.deepEqual(exported.payload.queries[0].mustRecall, ['f_jade']);
    assert.deepEqual(exported.payload.queries[0].mustNotRecall, [], 'noise marks must NOT be put into mustNotRecall security gate');
    assert.deepEqual(exported.payload.queries[0].markedNoise, ['f_tea']);

    const evalGraph = new LongTermEpistemicGraph();
    evalGraph.registerNpc('沈星');
    await evalGraph.ingestEvent({
        event: { id: 'ev1', messageId: 4, participants: ['沈星'] },
        facts: [{ id: 'f_jade', content: '沈星把青铜玉佩藏进了书房夹层。', entities: ['沈星', '青铜玉佩', '书房'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_jade', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await evalGraph.ingestEvent({
        event: { id: 'ev2', messageId: 10, participants: ['沈星'] },
        facts: [{ id: 'f_tea', content: '沈星在客栈喝了一杯凉茶。', entities: ['沈星', '客栈'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_tea', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    const evalReport = await runEvalSuite(evalGraph, exported.payload.queries, { topK: 8 });
    assert.equal(evalReport.leakCount, 0, 'replayed rated queries must pass zero-leak gate');
    assert.equal(evalReport.recallAt8, 1, 'replayed hit-marked fact must be evaluated accurately');

    // QuotaExceededError degrades gracefully without throwing
    const tinyStorage = makeMockStorage({ quotaLimitBytes: 10 });
    const tinyStore = createMemoryLogStore({ storage: tinyStorage });
    assert.doesNotThrow(() => tinyStore.appendOp('chat-q', { opType: 'ingest', title: 'test', summary: 'long summary '.repeat(10) }));
    assert.equal(tinyStore.getLogs('chat-q').length, 1, 'in-memory cache still keeps entry on storage quota failure');

    // Clear removes from localStorage
    assert.ok(storage.map.has(`${MEMORY_LOG_STORAGE_PREFIX}chat-b`));
    reloadedStore.clearChat('chat-b');
    assert.equal(reloadedStore.getLogs('chat-b').length, 0);
    assert.equal(storage.map.has(`${MEMORY_LOG_STORAGE_PREFIX}chat-b`), false);
}

// =========================================================================
// Part 2: Real index.js integration (ops + single/scene recall + keyStatus)
// =========================================================================
let capturedWandActions = null;
{
    const projectRoot = new URL('../', import.meta.url);
    let source = runtimeSource();
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const prompts = new Map();
    const handlers = new Map();
    const listeners = new Map();
    const mockLocalStorage = makeMockStorage();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiFormat: 'openai', model: 'gpt-4o-mini', savedApiKey: 'sk-saved-123' },
            vectorApi: { mode: 'disabled' }
        }
    };
    const context = {
        chatId: 'logs-integration-chat',
        name2: '沈星',
        characters: [{ name: '沈星' }],
        chat: [
            { is_user: true, name: 'User', mes: '你把玉佩藏哪了？' }
        ]
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }

    let judgeCallIndex = 0;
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
        generateSummary: async () => {
            judgeCallIndex++;
            if (judgeCallIndex === 1) {
                return JSON.stringify({
                    overallScore: 5,
                    verdict: 'good',
                    dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
                    diagnosis: '精准召回书房夹层玉佩',
                    suggestion: '无需调整',
                    itemVerdicts: [{ id: 'turn_1_f1', mark: 'hit', reason: '直接命中书房夹层玉佩' }],
                    missedCandidates: []
                });
            }
            return JSON.stringify({
                overallScore: 2,
                verdict: 'bad',
                dimensions: { relevance: 2, completeness: 2, conciseness: 2, boundary: 4 },
                diagnosis: '漏召回昨晚密谈',
                suggestion: '提高事件关键词权重',
                itemVerdicts: [{ id: 'turn_1_f1', npcId: '沈星', mark: 'noise', reason: '未回应昨晚密谈' }],
                missedCandidates: []
            });
        },
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        createMemoryLogStore,
        mountMemoryWand: (actions) => { capturedWandActions = actions; return true; },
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
        eventSource: {
            on: (event, handler) => handlers.set(event, handler),
            removeListener: () => {}
        },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            CHAT_DELETED: 'chat_deleted',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_DELETED: 'message_deleted',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
            async saveGraphWithUid() {}
            async deleteGraph() {}
        },
        EmbeddingService: class {
            constructor() { this.enabled = false; this.spaceId = ''; }
            async embedText() { return null; }
        },
        LongTermEpistemicGraph: class { constructor() { return graphInstance; } },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: {
            addEventListener: (name, fn) => listeners.set(name, fn),
            removeEventListener: () => {},
            dispatchEvent: () => {}
        },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    sandbox.window.localStorage = mockLocalStorage;
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    assert.ok(capturedWandActions, 'wandActions must be mounted');

    // Key status check: NO '无需密码'
    const state = capturedWandActions.getState();
    assert.equal(state.keyStatus.summary, '已永久保存', 'savedApiKey status must not mention 无需密码');
    assert.doesNotMatch(state.keyStatus.summary, /无需密码/);

    // 1) Ingest + TELL via MESSAGE_RECEIVED
    context.chat.push({
        is_user: false,
        name: '沈星',
        mes: '我把青铜玉佩收好了。<ta_graph_delta>{"eventId":"ev_1","present":["沈星","陆离"],"location":"书房","facts":[{"id":"turn_1_f1","content":"沈星将青铜玉佩藏在书房夹层里。","entities":["沈星","青铜玉佩","书房"]}],"grants":[{"npcId":"沈星","factId":"turn_1_f1","sourceType":"ACTOR"}]}</ta_graph_delta><graph_op>{"type":"TELL","from":"沈星","to":"陆离","factId":"turn_1_f1"}</graph_op>'
    });
    await handlers.get('message_received')(1);

    // 2) Trigger single-NPC recall via epistemicGraphInterceptor
    const genChat = [
        { is_user: true, name: 'User', mes: '青铜玉佩现在在哪？' }
    ];
    await sandbox.epistemicGraphInterceptor(genChat, 8192, () => {}, 'normal');

    // 3) Trigger scene-mode recall (regenerate floor 3 so floor 1's turn_1_f1 is recalled in scene mode)
    context.chat.push(
        { is_user: true, name: 'User', mes: '青铜玉佩现在在哪？' },
        { is_user: false, name: '沈星', mes: '容我想想。' }
    );
    settings['st-epistemic-graph-rag'].speakerMode = 'scene';
    await sandbox.epistemicGraphInterceptor(genChat, 8192, () => {}, 'regenerate');
    settings['st-epistemic-graph-rag'].speakerMode = 'follow';

    // 4) Manual revoke + delete fact
    await capturedWandActions.revokeNpcFact('陆离', 'turn_1_f1');
    await capturedWandActions.addNpc('林顾问');

    // 5) Trans-AM events
    listeners.get('transam:big-summary-batch')?.({ detail: { chatId: context.chatId, batch: 'B1', floors: [0, 1] } });

    // Verify collected logs
    const logRes = capturedWandActions.getLogs();
    assert.equal(logRes.chatId, 'logs-integration-chat');
    const opTypes = logRes.entries.filter(e => e.kind === 'op').map(e => e.opType);
    assert.ok(opTypes.includes('ingest'), 'ingest op should be logged');
    assert.ok(opTypes.includes('tell'), 'tell op should be logged');
    assert.ok(opTypes.includes('fact_revoke'), 'fact_revoke op should be logged');
    assert.ok(opTypes.includes('npc_add'), 'npc_add op should be logged');
    assert.ok(opTypes.includes('transam_batch'), 'transam_batch op should be logged');

    const recalls = logRes.entries.filter(e => e.kind === 'recall');
    assert.equal(recalls.length, 2, 'both single-NPC and scene recalls must be logged');
    const singleRecall = recalls.find(r => !r.isSceneMode);
    const sceneRecall = recalls.find(r => r.isSceneMode);
    assert.ok(singleRecall, 'single recall entry present');
    assert.deepEqual(new Set(Array.from(sceneRecall.items, item => item.npcId)), new Set(['沈星', '陆离']),
        'Direct and reported knowledge of one fact require distinct judge scopes');
    assert.equal(singleRecall.speaker, '沈星');
    assert.equal(singleRecall.emittedCount, 1);
    assert.equal(singleRecall.items[0].factId, 'turn_1_f1');
    assert.equal(singleRecall.items[0].emitted, true);
    assert.ok(singleRecall.promptPreview.includes('青铜玉佩'));
    assert.ok(sceneRecall, 'scene recall entry present');
    assert.equal(sceneRecall.triggerType, 'regenerate');
    assert.ok(sceneRecall.sceneNpcs.includes('沈星'));

    // Manual rateRecallLog must be removed; AI judge single recall & export
    assert.equal(capturedWandActions.rateRecallLog, undefined, 'manual rateRecallLog wandAction must be removed');
    const updated = await capturedWandActions.judgeRecallLog(singleRecall.id);
    assert.equal(updated.aiEval.status, 'done');
    assert.equal(updated.aiEval.overallScore, 5);
    const exported = capturedWandActions.exportRecallLogs({ onlyRated: true });
    assert.equal(exported.payload.queries.length, 1);
    assert.equal(exported.payload.queries[0].npcId, '沈星');
    assert.deepEqual(exported.payload.queries[0].mustRecall, ['turn_1_f1']);
}

// =========================================================================
// Part 3: memory_panel.js Logs tab DOM & interactive rating/filter/export
// =========================================================================
{
    const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
    const decodeEntities = str => String(str || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

    class MiniElement {
        constructor(tagName, attrs = {}) {
            this.tagName = tagName.toUpperCase();
            this.attrs = {};
            this.children = [];
            this.parentElement = null;
            this.listeners = new Map();
            this._text = '';
            this.isConnected = true;
            this.disabled = false;
            this.checked = false;
            this.hidden = false;
            this.open = false;
            this._value = undefined;
            this.title = '';
            this.style = {};
            this.tabIndex = 0;
            this.dataset = new Proxy({}, {
                get: (_, prop) => this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
                set: (_, prop, val) => { this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(val); return true; }
            });
            this.classList = {
                _list: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
                add: (...cls) => { const s = new Set(this.classList._list()); cls.forEach(c => s.add(c)); this.attrs.class = [...s].join(' '); },
                remove: (...cls) => { const s = new Set(this.classList._list()); cls.forEach(c => s.delete(c)); this.attrs.class = [...s].join(' '); },
                toggle: (c, f) => { const has = this.classList._list().includes(c); const w = f === undefined ? !has : Boolean(f); if (w) this.classList.add(c); else this.classList.remove(c); return w; },
                contains: c => this.classList._list().includes(c)
            };
            for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
        }
        get id() { return this.attrs.id || ''; }
        set id(v) { this.attrs.id = String(v); }
        get className() { return this.attrs.class || ''; }
        set className(v) { this.attrs.class = String(v); }
        get value() { return this._value ?? (this.attrs.value || ''); }
        set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
        get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
        set textContent(v) { this.children = []; this._text = String(v ?? ''); }
        set innerHTML(html) { this.children = []; this._text = ''; parseHtmlInto(this, String(html || '')); }
        setAttribute(k, v) {
            this.attrs[k] = String(v ?? '');
            if (k === 'hidden') this.hidden = true;
            if (k === 'open') this.open = true;
            if (k === 'disabled') this.disabled = true;
            if (k === 'checked') this.checked = true;
            if (k === 'value') this._value = String(v ?? '');
        }
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
        append(...nodes) { for (const n of nodes) this.appendChild(n); }
        appendChild(node) { node.parentElement = this; this.children.push(node); return node; }
        remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
        addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
        focus() {}
        click() {}
        matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchSimple(this, part)); }
        closest(sel) { let cur = this; while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; } return null; }
        querySelectorAll(sel) {
            const out = [];
            const walk = node => { for (const c of node.children) { if (c.tagName !== '#TEXT') { if (matchesComplex(c, sel)) out.push(c); walk(c); } } };
            walk(this);
            return out;
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        async dispatch(type, target = this, extra = {}) {
            const event = { type, target, preventDefault() {}, ...extra };
            let cur = target;
            while (cur) {
                for (const fn of (cur.listeners.get(type) || [])) await fn(event);
                cur = cur.parentElement;
            }
        }
    }

    function matchSimple(el, part) {
        if (!el || el.tagName === '#TEXT') return false;
        const mTag = part.match(/^([a-zA-Z0-9_-]+)/);
        if (mTag && el.tagName !== mTag[1].toUpperCase()) return false;
        for (const m of part.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
        for (const m of part.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
        for (const m of part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
            if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; }
            else if (el.attrs[m[1]] !== m[2]) return false;
        }
        return true;
    }
    function matchesComplex(el, sel) {
        return sel.split(',').map(s => s.trim()).filter(Boolean).some(chain => {
            const parts = chain.split(/\s+/).filter(Boolean);
            if (!matchSimple(el, parts[parts.length - 1])) return false;
            let cur = el.parentElement;
            for (let i = parts.length - 2; i >= 0; i--) {
                while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
                if (!cur) return false;
                cur = cur.parentElement;
            }
            return true;
        });
    }
    function parseHtmlInto(rootNode, html) {
        const stack = [rootNode];
        const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
        let m;
        while ((m = re.exec(html)) !== null) {
            const top = stack[stack.length - 1];
            if (m[0].startsWith('<!--')) continue;
            if (m[1]) {
                const closeTag = m[1].toUpperCase();
                for (let i = stack.length - 1; i > 0; i--) {
                    if (stack[i].tagName === closeTag) { stack.length = i; break; }
                }
                continue;
            }
            if (m[2]) {
                const tag = m[2].toLowerCase();
                const attrs = {};
                const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
                let am;
                while ((am = attrRe.exec(m[3] || '')) !== null) {
                    attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
                }
                const el = new MiniElement(tag, attrs);
                top.appendChild(el);
                if (!VOID_TAGS.has(tag) && !m[4]) stack.push(el);
            } else if (m[5]) {
                const txt = new MiniElement('#TEXT');
                txt._text = decodeEntities(m[5]);
                top.appendChild(txt);
            }
        }
    }

    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    let lastPopup = null;
    const downloaded = [];
    const docBody = new MiniElement('body');
    const extMenu = new MiniElement('div', { id: 'extensionsMenu' });
    docBody.appendChild(extMenu);
    const mockDocument = {
        activeElement: null,
        body: docBody,
        getElementById: id => docBody.querySelector(`#${id}`),
        querySelector: sel => docBody.querySelector(sel),
        createElement: tag => {
            const el = new MiniElement(tag);
            if (tag === 'a') {
                el.click = () => { downloaded.push({ download: el.download, href: el.href }); };
            }
            return el;
        }
    };
    const blobStore = new Map();
    let blobSeq = 0;

    const uiSandbox = {
        matchesWriteRow,
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        POPUP_TYPE: { DISPLAY: 'display' },
        Popup: class {
            constructor(html, _t, _i, opts = {}) {
                this.dlg = new MiniElement('div', { class: 'popup' });
                this.dlg.innerHTML = html;
                this.opts = opts;
                lastPopup = this;
            }
            show() { this.opts.onOpen?.(); }
            complete() { this.opts.onClose?.(); }
            completeCancelled() { this.opts.onClose?.(); }
        },
        Blob: class { constructor(parts) { this.text = parts.join(''); } },
        URL: {
            createObjectURL: blob => { const u = `blob:test/${++blobSeq}`; blobStore.set(u, blob.text); return u; },
            revokeObjectURL: () => {}
        },
        document: mockDocument,
        askConfirmation: async () => true,
        setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
        globalThis: null
    };
    uiSandbox.globalThis = uiSandbox;
    vm.runInNewContext(panelSrc, uiSandbox, { filename: 'memory_panel.js' });

    assert.equal(uiSandbox.mountMemoryWand(capturedWandActions), true);
    assert.equal(uiSandbox.openMemoryCenter('logs'), true);

    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    const logsPanel = panel.querySelector('[data-tabpanel="logs"]');
    assert.equal(logsPanel.hidden, false, 'logs tabpanel must be visible when opened');

    // Only a complete, verified byte-for-byte match can share a disclosure.
    const trace = { id: 'trace', traceVersion: 2, deliveryStatus: 'sent', items: [],
        promptPreview: '甲<乙>', promptChars: 4, finalMemory: '甲<乙>', finalChars: 4 };
    const stages = patch => uiSandbox.renderLogStages({ ...trace, ...patch });
    const merged = stages({});
    assert.match(merged, /预算与最终请求一致/);
    assert.match(merged, /data-stage="final"/);
    assert.doesNotMatch(merged, /data-stage="budget"/);
    assert.equal(merged.split('甲&lt;乙&gt;').length, 2, 'render the escaped text once');
    for (const patch of [{ finalMemory: '甲<丙>' }, { traceReduced: true }, { traceVersion: 1 },
        { promptChars: 40 }, { finalChars: 40 }]) {
        const html = stages(patch);
        assert.match(html, /data-stage="budget"/);
        assert.match(html, /data-stage="final"/);
        assert.doesNotMatch(html, /预算与最终请求一致/);
    }
    for (const deliveryStatus of ['unverified', 'failed']) {
        const html = stages({ deliveryStatus });
        assert.match(html, /data-stage="budget"/);
        assert.doesNotMatch(html, /data-stage="final"|预算与最终请求一致/);
    }

    const initialCards = logsPanel.querySelectorAll('[data-log-card]');
    assert.ok(initialCards.length >= 6, 'logs tab should render both op cards and recall cards');
    assert.ok(logsPanel.querySelector('.egm-filter-bar .egm-filter-pills .egm-pill-btn[data-action="setLogFilter"]'), 'logs filter buttons must reuse project .egm-pill-btn styling');
    assert.equal(logsPanel.querySelector('.egm-filter-pill'), null, 'must not use unstyled .egm-filter-pill class');
    // Manual rating controls must be completely removed
    assert.equal(logsPanel.querySelector('[data-action="rateLogStar"]'), null, 'manual star rating buttons must be removed');
    assert.equal(logsPanel.querySelector('[data-action="rateLogVerdict"]'), null, 'manual verdict buttons must be removed');
    assert.equal(logsPanel.querySelector('[data-action="markLogItem"]'), null, 'manual item mark buttons must be removed');
    assert.equal(logsPanel.querySelector('[data-action="saveLogNote"]'), null, 'manual save note button must be removed');
    assert.equal(logsPanel.querySelector('[data-logs-note]'), null, 'manual note input must be removed');
    assert.equal(logsPanel.querySelector('.egm-log-manual-details'), null, 'manual rating fold section must be removed');
    // Read-only AI judge badge should render on already AI-scored fact
    const aiBadge = logsPanel.querySelector('.egm-ai-mark-badge.is-hit');
    assert.ok(aiBadge, 'AI-judged recalled fact should show read-only AI verdict badge');
    assert.ok(aiBadge.textContent.includes('命中'));

    // Click filter: only recalls
    const recallFilterBtn = logsPanel.querySelector('[data-action="setLogFilter"][data-log-filter="recall"]');
    await panel.dispatch('click', recallFilterBtn);
    assert.equal(logsPanel.querySelectorAll('[data-log-card]').length, 2, 'recall filter must show only the 2 recall entries');

    // Trigger AI judge on the unrated recall card (returns score 2 / bad / noise)
    const firstRecallCard = logsPanel.querySelector('.egm-log-recall');
    const logId = firstRecallCard.getAttribute('data-log-card');
    const judgeBtn = firstRecallCard.querySelector('[data-action="judgeLog"]');
    assert.ok(judgeBtn, 'unrated recall card must expose AI judge button');
    await panel.dispatch('click', judgeBtn);

    // Filter by low-rated -> must include this newly AI low-rated card!
    const lowFilterBtn = logsPanel.querySelector('[data-action="setLogFilter"][data-log-filter="low"]');
    await panel.dispatch('click', lowFilterBtn);
    const lowCards = logsPanel.querySelectorAll('[data-log-card]');
    assert.equal(lowCards.length, 1, 'low filter must isolate the AI low-rated recall entry');
    assert.equal(lowCards[0].getAttribute('data-log-card'), logId);
    assert.ok(lowCards[0].textContent.includes('漏召回昨晚密谈'), 'AI diagnosis must be rendered on the card');
    assert.ok(lowCards[0].querySelector('.egm-ai-mark-badge.is-noise'), 'AI noise verdict must show read-only badge');

    // Export rated logs button
    const exportBtn = logsPanel.querySelector('[data-action="exportRatedLogs"]');
    await panel.dispatch('click', exportBtn);
    assert.equal(downloaded.length, 1, 'exportRatedLogs should trigger download');
    const exportedJson = JSON.parse(blobStore.get(downloaded[0].href));
    assert.ok(exportedJson.queries.some(q => q.aiEval?.diagnosis === '漏召回昨晚密谈'), 'exported rated JSON must include AI diagnosis');

    // Clear logs button
    const clearBtn = logsPanel.querySelector('[data-action="clearLogs"]');
    await panel.dispatch('click', clearBtn);
    assert.equal(capturedWandActions.getLogs().entries.length, 0, 'clearLogs must empty logs');
}

console.log('[PASS] verify_memory_logs: store, persistence, replay eval compatibility, index.js hooks & Logs UI all passed');
