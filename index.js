import { getContext, extension_settings } from '../../../extensions.js';
import {
    eventSource,
    event_types,
    setExtensionPrompt,
    extension_prompt_types,
    saveSettings, saveSettingsDebounced, getRequestHeaders
} from '../../../../script.js';
import { GraphStorage } from './db_store.js';
import { auditMemory } from './memory_audit.js';
import { chooseNpcRepairSources, buildNpcRepairPrompt, decodeNpcRepair, applyNpcRepair, npcRepairRules } from './npc_repair.js';
import { encryptProviderKey, decryptProviderKey, sameVaultBinding, validVault } from './provider_vault.js';
import { confirmProviderSettingsSave, enqueueProviderSave } from './provider_settings_save.js';
import { EmbeddingService } from './embedding_service.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { importGraphJson as importGraphJsonImpl, exportGraphJson as exportGraphJsonImpl } from './graph_io.js';
import {
    summaryBook,
    planSources,
    planTransamGapSources,
    assessFloorsRealtimeCoverage,
    nextBatch,
    decodeBatch,
    updateCoverage,
    extractionRules,
    extractQueryFloorText,
    describeAssistantStoryBody,
    filterConvertedArchive,
    inspectTransamArchive,
    extractJsonPayload,
    extractLastJsonPayload,
    buildEscapedBackfillPrompt,
    floorStamp,
    rowData,
    NARRATIVE_STRIP_RE,
    previewBackfillFloor,
    formatBackfillSkipSummary
} from './backfill.js';
import { mountMemoryWand, refreshMemoryPanel, openMemoryCenter, toggleMemoryCenter, isOpen as isMemoryCenterOpen } from './memory_panel.js';
import { generateSummary, normalizeProviderConfig, setSessionApiKey, getSessionApiKey, testProviderApi, fetchProviderModels, detectTransAmKernel, buildBackfillSystemPrompt, readTransAmSummaryApiConfig } from './provider_api.js';
import { ensureDisplayHideRegex } from './display_regex.js';
import { createHaroFab } from './haro_fab.js';
import {
    GHOST_HIDE_META_KEY,
    computeSteppedHideTargets,
    applyGhostHideToFloors,
    restoreGhostHiddenFloors,
    countGhostHiddenFloors,
    findRealtimeCoveredFloors,
    findHaroHiddenBlockingTransAm
} from './ghost_hide.js';
import {
    HARO_MEMORY_MARKER,
    detectTransAmPresence,
    publishHaroBridge,
    dispatchBridgeEvent,
    subscribeTransAmEvents,
    computeDeletedFloorIndices,
    extractTransAmTimeFromText,
    mergeConsecutiveAbsentPlaceholders,
    sanitizeTransAmBlocksForNpc,
    estimateTokens
} from './transam_bridge.js';
import {
    BACKEND_BACKUP_KEY,
    buildBackendBackupEnvelope,
    buildBackendBackupEnvelopeAsync,
    decodeBackendBackupEnvelope,
    resolveBestGraphSnapshot,
    utf8ByteLength
} from './backend_sync.js';
import { createMemoryLogStore } from './memory_logs.js';
import { RECALL_JUDGE_RULES, buildRecallJudgePrompt, parseRecallJudgeResponse } from './recall_judge.js';

const MODULE = '[EpistemicGraphRAG]';
const EXTENSION_NAME = 'st-epistemic-graph-rag';
const PROMPT_TAG = 'epistemic_graph_rag';
const BUILD_PROMPT_TAG = 'epistemic_graph_rag_build';
const PERSPECTIVE_TAG = 'epistemic_graph_perspective';
const ASSISTANT_GENERATION_TYPES = new Set(['normal', 'continue', 'regenerate', 'swipe']);

const memoryLogStore = typeof createMemoryLogStore === 'function'
    ? createMemoryLogStore({ maxEntriesPerChat: 120 })
    : null;

function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now()
        : Date.now();
}

function recordMemoryOp(chatId, payload) {
    if (!memoryLogStore) return null;
    try {
        return memoryLogStore.appendOp(chatId || currentChatId(), payload);
    } catch {
        return null;
    }
}

function recordRecallLog(chatId, payload) {
    if (!memoryLogStore) return null;
    try {
        return memoryLogStore.appendRecall(chatId || currentChatId(), payload);
    } catch {
        return null;
    }
}

function recordMarkupReport(chatId, floor, report, sourceLabel = '实时建图') {
    if (!memoryLogStore || !report) return;
    if ((report.ingestedFacts || 0) > 0 || (report.refusedGrants || 0) > 0) {
        const parts = [`写入 ${report.ingestedFacts || 0} 条事实`];
        if (Array.isArray(report.participants) && report.participants.length) {
            parts.push(`在场：${report.participants.slice(0, 5).join('、')}`);
        }
        if (report.refusedGrants > 0) parts.push(`拒绝越权授权 ${report.refusedGrants} 条`);
        if (Array.isArray(report.factSamples) && report.factSamples.length) {
            parts.push(`示例：${report.factSamples[0]}`);
        }
        recordMemoryOp(chatId, {
            opType: 'ingest',
            floor,
            title: `${sourceLabel} · 第 ${floor} 楼`,
            summary: parts.join(' · '),
            stats: {
                ingestedFacts: report.ingestedFacts || 0,
                refusedGrants: report.refusedGrants || 0
            }
        });
    }
    if (Array.isArray(report.tells) && report.tells.length > 0) {
        recordMemoryOp(chatId, {
            opType: 'tell',
            floor,
            title: `知情传递 · 第 ${floor} 楼`,
            summary: report.tells.map(t => `${t.from} → ${t.to}${t.isFalseRumor ? '(谣言)' : ''}`).join('；'),
            stats: { tellCount: report.tells.length }
        });
    }
}

console.log(MODULE, 'index.js 开始加载');

const defaultSettings = {
    enabled: true,
    speakerMode: 'follow',
    activeSpeaker: '',
    recentWindowSize: 16,
    topK: 8,
    maskAbsentHistory: true,
    isolationMode: 'strict',
    steppedWindow: true,
    maxPromptChars: 3200,
    hideUnresolvedLedger: false,
    transamWindowOwner: 'auto',
    transamArchivePolicy: 'compatible',
    mergeAbsentPlaceholders: true,
    autoHideFabWithTransam: true,
    autoSeed: false,
    debugLog: false,
    backfillMode: 'gap',
    autoHideCoveredFloors: true,
    showHaroFab: true,
    skipRefusedSources: false,
    autoJudgeRecall: false,
    uiLayout: 'compact',
    uiTheme: 'auto',
    includeTags: '',
    includeRegex: '',
    excludeTags: '',
    excludeRegex: '',
    recallV2: {},
    summaryApi: { mode: 'tavern' },
    vectorApi: { mode: 'disabled' },
    providerProfiles: []
};

const storage = new GraphStorage();
const embedder = new EmbeddingService({ getConfig: () => getSettings().vectorApi });
export const graph = new LongTermEpistemicGraph(embedder);
let activeGraphChatId = '';
let activeGraphRevision = 0;
let activeGraphUpdatedAt = 0;
let backendSyncStatus = 'idle';
let backendSyncBytes = 0;
let backendSyncError = '';
let generationEpoch = 0;
let writeQueue = Promise.resolve();
let activeWriteContext = null;
let backfillJob = null;
let lastBackfillDiagnostics = null;
let transamReport = null;
let pendingTransamSync = null;
let invalidatedTransamBatches = [];
let lastTokenBreakdown = null;
let lastInterceptorSnapshot = null;
let pendingRecallContext = null;
let recallJudgeJob = null;
let autoJudgeChain = Promise.resolve();

function judgeModelLabel(cfg = {}) {
    const mode = cfg?.mode || 'tavern';
    if (mode === 'openai-compatible') return cfg.model || '自定义副 API';
    if (mode === 'profile') return '酒馆连接档';
    return '酒馆主模型';
}

function stopRecallJudgeJob() {
    if (!recallJudgeJob) return false;
    recallJudgeJob.stop = true;
    try { recallJudgeJob.controller?.abort(); } catch { /* ignore */ }
    refreshMemoryPanel();
    return true;
}

function findRealtimeGapFloorsSync(floors, rawChat, targetGraph, storyFilter = null) {
    if (typeof assessFloorsRealtimeCoverage === 'function') {
        return assessFloorsRealtimeCoverage(floors, rawChat, targetGraph, {
            requireKnowledge: true,
            storyFilter: storyFilter ?? currentStoryFilter(getSettings())
        });
    }
    if (!Array.isArray(floors) || !floors.length || !Array.isArray(rawChat) || !targetGraph?.coveredFloors) {
        return { covered: false, gapFloors: Array.isArray(floors) ? [...floors] : [] };
    }
    const knownFactIds = new Set();
    for (const edges of targetGraph.knowledgeEdges?.values() || []) {
        for (const fid of edges.keys()) knownFactIds.add(fid);
    }
    const directKnowledgeByFloor = new Map();
    const pairedKnowledgeByFloor = new Map();
    const addMap = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
    const knowledgeByEvent = new Map();
    for (const fact of targetGraph.facts?.values() || []) {
        const ev = targetGraph.events?.get(fact.eventId);
        if (!ev || ev.npcRepair || ev.backfill?.sourceDeleted) continue;
        if (knownFactIds.has(fact.id)) addMap(knowledgeByEvent, fact.eventId, 1);
    }
    for (const ev of targetGraph.events?.values() || []) {
        if (!ev || ev.npcRepair || ev.backfill?.sourceDeleted) continue;
        const cnt = knowledgeByEvent.get(ev.id) || 0;
        if (!ev.backfill) {
            if (Number.isInteger(ev.messageId)) addMap(directKnowledgeByFloor, ev.messageId, cnt);
            if (Array.isArray(ev.coveredPairFloors)) {
                for (const pf of ev.coveredPairFloors) {
                    if (Number.isInteger(pf) && pf !== ev.messageId) addMap(pairedKnowledgeByFloor, pf, cnt);
                }
            }
        } else if (!ev.backfill.book && ev.backfill.usable && ev.backfill.archiveComplete !== false && Array.isArray(ev.backfill.refs)) {
            for (const pair of ev.backfill.refs) {
                if (Array.isArray(pair) && Number.isInteger(pair[0])) addMap(directKnowledgeByFloor, pair[0], cnt);
            }
        }
    }

    const gapFloors = [];
    let totalKnowledge = 0;
    for (const fl of floors) {
        if (!Number.isInteger(fl) || fl < 0 || fl >= rawChat.length || !rawChat[fl]) {
            gapFloors.push(fl);
            continue;
        }
        const msg = rawChat[fl];
        const stamp = floorStamp(msg);
        if (targetGraph.coveredFloors.get(fl) !== stamp) {
            gapFloors.push(fl);
            continue;
        }
        const raw = rowData(msg);
        const directCnt = directKnowledgeByFloor.get(fl) || 0;
        const pairedCnt = pairedKnowledgeByFloor.get(fl) || 0;
        totalKnowledge += directCnt + pairedCnt;
        if (raw.role === 'assistant' && raw.text.replace(/<[^>]+>/g, '').trim().length >= 200 && directCnt === 0) {
            gapFloors.push(fl);
        }
    }
    return { covered: gapFloors.length === 0 && totalKnowledge > 0, gapFloors };
}

function isRecallEntryAlreadyRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    if (typeof memoryLogStore?.isRecallEntryRated === 'function') {
        return memoryLogStore.isRecallEntryRated(entry);
    }
    if (entry.aiEval?.status === 'done') return true;
    const r = entry.rating;
    if (!r) return false;
    return Boolean(
        (r.score >= 1 && r.score <= 5) ||
        r.verdict ||
        r.note ||
        (r.itemMarks && Object.keys(r.itemMarks).length > 0)
    );
}

async function runRecallJudgeSingle(chatId, logId, { signal = null, isAuto = false, ownedJob = null } = {}) {
    if (!memoryLogStore || typeof buildRecallJudgePrompt !== 'function' || typeof parseRecallJudgeResponse !== 'function') {
        throw Error('当前环境未加载召回裁判模块');
    }
    const cid = String(chatId || currentChatId() || '').trim();
    if (!cid || !logId) throw Error('缺少有效的聊天或日志条目');
    const entry = memoryLogStore.getEntry(cid, logId);
    if (!entry || entry.kind !== 'recall') throw Error('未找到对应的召回日志条目');
    const ctx = getContext();
    const otherJudgeRunning = Boolean(recallJudgeJob && (!ownedJob || recallJudgeJob !== ownedJob));
    if (isAuto && (backfillJob || otherJudgeRunning || detectTransAmPresence(ctx, globalThis).busy || currentChatId() !== cid)) {
        return null;
    }
    const cfg = { ...(getSettings().summaryApi || { mode: 'tavern' }) };
    const modelLbl = judgeModelLabel(cfg);
    memoryLogStore.saveAiEval(cid, logId, { status: 'pending', model: modelLbl });
    refreshMemoryPanel();
    try {
        const sys = buildBackfillSystemPrompt(RECALL_JUDGE_RULES, {
            mode: cfg.mode,
            customSystemPrefix: cfg.customSystemPrefix
        });
        const prompt = buildRecallJudgePrompt(entry);
        const raw = await generateSummary(cfg, {
            systemPrompt: sys,
            prompt,
            responseLength: 1024,
            signal,
            timeoutMs: 120000
        }, ctx);
        if (signal?.aborted) return null;
        const parsed = parseRecallJudgeResponse(raw, entry, { model: modelLbl });
        const saved = memoryLogStore.saveAiEval(cid, logId, parsed);
        refreshMemoryPanel();
        return saved;
    } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') {
            memoryLogStore.saveAiEval(cid, logId, entry.aiEval?.status === 'done' ? entry.aiEval : null);
            refreshMemoryPanel();
            return null;
        }
        memoryLogStore.saveAiEval(cid, logId, {
            status: 'error',
            error: err?.message || String(err),
            model: modelLbl
        });
        refreshMemoryPanel();
        if (!isAuto) throw err;
        log('后台自动召回评分失败:', err?.message || err);
        return null;
    }
}

function enqueueAutoRecallJudge(chatId, logId) {
    if (!chatId || !logId) return;
    autoJudgeChain = autoJudgeChain.then(async () => {
        const s = getSettings();
        if (!s.enabled || !s.autoJudgeRecall || (s.summaryApi?.mode || 'tavern') === 'tavern') return;
        const ctx = getContext();
        if (currentChatId() !== chatId || backfillJob || recallJudgeJob || detectTransAmPresence(ctx, globalThis).busy) return;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const job = recallJudgeJob = { chatId, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在后台 AI 评分…', isAuto: true };
        refreshMemoryPanel();
        try {
            await runRecallJudgeSingle(chatId, logId, { signal: controller?.signal, isAuto: true, ownedJob: job });
        } finally {
            if (recallJudgeJob === job) recallJudgeJob = null;
            refreshMemoryPanel();
        }
    }).catch(() => {});
}

async function runRecallJudgeBatch({ limit = 10 } = {}) {
    if (backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
    if (recallJudgeJob) throw Error('已有召回评分任务正在运行');
    const cid = currentChatId();
    if (!cid || !memoryLogStore) throw Error('请先打开聊天');
    if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
    const logs = memoryLogStore.getLogs(cid);
    const maxItems = Math.max(1, Math.min(30, Number(limit) || 10));
    const targets = logs.filter(e => e.kind === 'recall' && !isRecallEntryAlreadyRated(e)).slice(0, maxItems);
    if (!targets.length) return { total: 0, succeeded: 0, failed: 0, aborted: false };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const job = recallJudgeJob = {
        chatId: cid,
        stop: false,
        controller,
        total: targets.length,
        done: 0,
        currentLogId: '',
        progress: `准备 AI 评分 0/${targets.length}…`,
        isAuto: false
    };
    refreshMemoryPanel();
    let succeeded = 0;
    let failed = 0;
    try {
        for (let i = 0; i < targets.length; i++) {
            if (job.stop || recallJudgeJob !== job || currentChatId() !== cid) break;
            const target = targets[i];
            job.currentLogId = target.id;
            job.progress = `正在 AI 评分 ${i + 1}/${targets.length}（#${target.floor ?? '?'}楼）…`;
            refreshMemoryPanel();
            try {
                const res = await runRecallJudgeSingle(cid, target.id, { signal: controller?.signal, isAuto: false, ownedJob: job });
                if (res?.aiEval?.status === 'done') succeeded++;
            } catch {
                failed++;
            }
            job.done = i + 1;
            refreshMemoryPanel();
        }
        return { total: targets.length, succeeded, failed, aborted: Boolean(job.stop) };
    } finally {
        if (recallJudgeJob === job) recallJudgeJob = null;
        refreshMemoryPanel();
    }
}
let memoryProgress = '可开始或继续当前聊天的回填';
let lastProbeStatus = 'idle';
const probedChatIds = new Set();
const floorSwipeMap = new Map();
let lastChatFloorStamps = [];

function currentChatId() {
    return getContext()?.chatId || '';
}

function generateGraphUid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'eg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function floorIdentity(m) {
    if (!m) return '';
    // 第三轮#1 (P1): 仅用不可变的内容印记与创建时间戳标识楼层，绝不掺入三红后续动态写入的 ta_big_summary_v1.{batch,floor}
    const base = floorStamp(m);
    const stable = [
        m.send_date ?? '',
        m.gen_started ?? '',
        m.gen_finished ?? ''
    ].join('|');
    return stable === '||' ? base : `${base}#${stable}`;
}

function initFloorSwipeMap(chat) {
    floorSwipeMap.clear();
    lastChatFloorStamps = Array.isArray(chat) ? chat.map(m => floorIdentity(m)) : [];
    if (!Array.isArray(chat)) return;
    for (let i = 0; i < chat.length; i++) {
        if (chat[i]) floorSwipeMap.set(i, chat[i]?.swipe_id ?? 0);
    }
}

function enqueueGraphWrite(expectedChatId, taskFn) {
    const run = async () => {
        if (!expectedChatId || expectedChatId !== currentChatId() || activeGraphChatId !== expectedChatId) {
            return false;
        }
        const ctx = getContext();
        const write = { chatId: expectedChatId, uid: ctx?.chatMetadata?.epistemic_graph_uid || '', revision: activeGraphRevision, updatedAt: activeGraphUpdatedAt };
        activeWriteContext = write;
        try { return await taskFn(); }
        finally { if (activeWriteContext === write) activeWriteContext = null; }
    };
    const next = writeQueue.then(run, run);
    writeQueue = next.catch(err => {
        console.error(MODULE, '图谱写入队列异常:', err);
    });
    return next;
}

async function waitForWriteQueue(timeoutMs = 2500) {
    let timer;
    try {
        await Promise.race([
            writeQueue,
            new Promise(resolve => {
                if (typeof setTimeout === 'function') {
                    timer = setTimeout(resolve, timeoutMs);
                } else {
                    resolve();
                }
            })
        ]);
    } finally {
        if (timer !== undefined && typeof clearTimeout === 'function') {
            clearTimeout(timer);
        }
    }
}

function setMemoryProgress(text) {
    memoryProgress = text;
    jQuery('#eg_backfill_progress').text(text);
    refreshMemoryPanel();
    syncHaroFab();
}

function stopMemoryJob() {
    if (!backfillJob) return;
    backfillJob.stop = true;
    try { backfillJob.controller?.abort(); } catch { /* ignore */ }
    setMemoryProgress('正在停止；当前操作返回后即可继续');
}

function clearGenerationPrompts() {
    setExtensionPrompt(PERSPECTIVE_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(BUILD_PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
}

function log(...args) {
    if (getSettings().debugLog) console.log(MODULE, ...args);
}

function toast(msg, level = 'info') {
    try {
        if (typeof toastr !== 'undefined' && toastr[level]) {
            toastr[level](msg, '哈罗记忆库', { timeOut: level === 'error' ? 7000 : 4000 });
        } else {
            console.log(MODULE, msg);
        }
    } catch { /* ignore */ }
}

function getSettings() {
    if (!extension_settings[EXTENSION_NAME]) extension_settings[EXTENSION_NAME] = { ...defaultSettings };
    for (const k of Object.keys(defaultSettings)) {
        if (extension_settings[EXTENSION_NAME][k] === undefined) {
            extension_settings[EXTENSION_NAME][k] = defaultSettings[k];
        }
    }
    return extension_settings[EXTENSION_NAME];
}

function providerSettingsVerifier(expected) {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return undefined;
    const canonical = v => Array.isArray(v) ? v.map(canonical) : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])) : v);
    const wanted = JSON.stringify(canonical(expected));
    return async () => {
        try {
            const response=await fetch('/api/settings/get',{method:'POST',headers:getRequestHeaders(),body:'{}',cache:'no-store',credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(5000)});
            if(!response.ok) return false;
            const payload=await response.json();
            const settings=typeof payload.settings==='string'?JSON.parse(payload.settings):payload.settings;
            const saved=settings?.extension_settings?.[EXTENSION_NAME];
            if(!saved) return false;
            return JSON.stringify(canonical(Object.fromEntries(Object.keys(expected).map(key=>[key,saved[key]]))))===wanted;
        } catch { return false; }
    };
}

function persistSettings() {
    try { saveSettingsDebounced?.(); } catch { /* ignore */ }
}

function currentStoryFilter(settings = getSettings()) {
    return {
        includeTags: settings.includeTags || '',
        includeRegex: settings.includeRegex || '',
        excludeTags: settings.excludeTags || '',
        excludeRegex: settings.excludeRegex || '',
    };
}

/* ---------------------------- 测试场景 ---------------------------- */
export async function seedMvpWarehouseScenario(targetGraph = graph) {
    targetGraph.ensureNpc('小王');
    targetGraph.ensureNpc('小李');
    targetGraph.ensureNpc('小张');

    await targetGraph.ingestEvent({
        event: {
            id: 'evt_warehouse_key',
            messageId: 2,
            timestamp: 'Day 1 15:00',
            location: '仓库',
            participants: ['小王', '小李'],
            summary: '小王在仓库第三排木箱下藏了一把青铜钥匙，被门外的小李亲眼目击。'
        },
        facts: [
            { id: 'fact_visit_warehouse', content: '小王在 Day 1 下午去过仓库。', entities: ['小王', '仓库'], keywords: ['小王', '仓库', '下午', '去过'] },
            { id: 'fact_hide_key', content: '小王在仓库第三排木箱底下藏了一把青铜钥匙。', entities: ['小王', '仓库', '青铜钥匙', '木箱'], keywords: ['小王', '仓库', '钥匙', '青铜钥匙', '木箱', '藏'], isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '小王', factId: 'fact_visit_warehouse', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小王', factId: 'fact_hide_key', sourceType: 'ACTOR', learnedAtMsg: 2, confidence: 1.0 },
            { npcId: '小李', factId: 'fact_visit_warehouse', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 },
            { npcId: '小李', factId: 'fact_hide_key', sourceType: 'WITNESS', learnedAtMsg: 2, confidence: 0.98 }
        ]
    });

    targetGraph.messagePresence.set(4, new Set(['小李', '小张']));
    targetGraph.propagateFact({
        fromNpcId: '小李',
        toNpcId: '小张',
        factId: 'fact_visit_warehouse',
        learnedAtMsg: 4,
        confidence: 0.85,
        partialOrDistortedText: '听小李说，小王今天下午鬼鬼祟祟地去过一趟仓库。'
    });
}

/* ---------------------------- 导入导出 ---------------------------- */
export async function importGraphJson(text, targetGraph = graph) {
    return importGraphJsonImpl(text, targetGraph);
}

function exportGraphJson(options = {}) {
    return exportGraphJsonImpl(graph, options);
}

/* ---------------------------- 增量建图 ---------------------------- */
export function looksLikeCardTitleLabel(name) {
    if (typeof name !== 'string') return false;
    const s = name.trim();
    if (!s) return false;
    return /(?:[·•|｜/／]\s*(?:单人|多人|群像|双人|完整|正式|测试|精简|汉化|中文|英文|终极|重制|重置|典藏)?版|(?:单人版|多人版|群像版|完整版|正式版|测试版|总卡|世界卡|群像卡|剧情卡|合集|模组|剧本包|角色包)\s*$|\b(?:pack|edition|bundle|collection|scenario|world\s*card)\b)/i.test(s);
}

function activeCardTitleForFilter(ctx = getContext()) {
    const s = getSettings();
    if (s.speakerMode !== 'follow' || ctx?.groupId) return '';
    const candidate = typeof ctx?.name2 === 'string' ? ctx.name2.trim() : '';
    return looksLikeCardTitleLabel(candidate) ? candidate : '';
}

export async function parseAndApplyGraphMarkup(messageText, messageId, targetGraph = graph, options = {}) {
    if (!messageText || typeof messageText !== 'string') return false;
    let updated = false;

    const cleanedText = messageText.replace(/<(thinking|think|thought|ta_plan)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const deltaRegex = /<ta_graph_delta\b[^>]*>([\s\S]*?)<\/ta_graph_delta\s*>/gi;
    let lastDeltaMatch = null;
    let match;
    while ((match = deltaRegex.exec(cleanedText)) !== null) {
        lastDeltaMatch = match;
    }
    // H9 / #7 容错：若流式或续写导致结尾标签未闭合但 JSON 对象已完整，仅在下一个标签（如 <graph_op>）之前提取首个完整增量对象并校验结构
    let fromUnclosedDelta = false;
    if (!lastDeltaMatch) {
        const openIdx = cleanedText.toLowerCase().lastIndexOf('<ta_graph_delta');
        if (openIdx >= 0) {
            const gtIdx = cleanedText.indexOf('>', openIdx);
            if (gtIdx >= 0) {
                const rawTail = cleanedText.slice(gtIdx + 1);
                const nextTagIdx = rawTail.search(/<(?:graph_op|ta_resolve|ta_choices|ta_record|UpdateVariable|\/)/i);
                const boundedTail = nextTagIdx >= 0 ? rawTail.slice(0, nextTagIdx) : rawTail;
                if (boundedTail.includes('{') && boundedTail.includes('}')) {
                    lastDeltaMatch = [cleanedText.slice(openIdx, nextTagIdx >= 0 ? gtIdx + 1 + nextTagIdx : undefined), boundedTail];
                    fromUnclosedDelta = true;
                }
            }
        }
    }

    const idMap = new Map();

    if (lastDeltaMatch) {
        try {
            const payload = fromUnclosedDelta
                ? extractJsonPayload(lastDeltaMatch[1])
                : extractLastJsonPayload(lastDeltaMatch[1]);
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new Error('delta payload is not a JSON object');
            }
            if (fromUnclosedDelta) {
                const hasDeltaField = Array.isArray(payload.facts) ||
                    Array.isArray(payload.present) ||
                    Array.isArray(payload.participants) ||
                    Array.isArray(payload.grants) ||
                    Array.isArray(payload.trackedNpcs);
                if (!hasDeltaField || typeof payload.type === 'string') {
                    throw new Error('unclosed delta payload failed structure validation');
                }
            }
            const requestedEventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
            const priorEvent = requestedEventId && targetGraph.events.get(requestedEventId);
            const eventId = requestedEventId && (!priorEvent || priorEvent.messageId === messageId) ? requestedEventId : `evt_msg_${messageId}`;
            const rawChat = Array.isArray(options.rawChat) ? options.rawChat : null;
            const anchor = targetGraph.ensureBaselineTimeAnchor(rawChat || []);
            // K6: 优先使用 payload.storyTime，缺省时从三红 <ta_time>/<ta_record> 读取故事时钟
            let eventStoryTime = targetGraph.normalizeStoryTime(
                payload.storyTime || payload.timestamp || payload.time || extractTransAmTimeFromText(messageText)
            );
            if (!eventStoryTime) {
                eventStoryTime = anchor?.currentLabel || anchor?.baseLabel || '';
            }
            const rawFacts = Array.isArray(payload.facts) ? payload.facts : [];
            let seq = 0;
            const normalizedFacts = rawFacts.map(f => {
                if (!f || typeof f !== 'object') return f;
                const rawId = typeof f.id === 'string'
                    ? f.id.trim()
                    : (typeof f.id === 'number' && Number.isFinite(f.id) ? String(f.id) : '');
                seq++;
                const hasUniquePrefix = /^(?:fact_turn_|turn_|eg-backfill:)/.test(rawId);
                let finalId = rawId;
                if (!finalId || !hasUniquePrefix || targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                    const safeBase = (rawId || `f${seq}`).replace(/[^A-Za-z0-9_-]/g, '_');
                    finalId = `turn_${messageId}_${seq}_${safeBase}`;
                    while (targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                        finalId += '_x';
                    }
                }
                if (rawId) idMap.set(rawId, finalId);
                const factStoryTime = targetGraph.normalizeStoryTime(f.storyTime || f.timestamp || f.time) || eventStoryTime;
                return {
                    ...f,
                    id: finalId,
                    ...(factStoryTime ? { timestamp: factStoryTime } : {}),
                    supersedesFactId: f.supersedesFactId
                        ? (idMap.get(f.supersedesFactId) ?? f.supersedesFactId)
                        : f.supersedesFactId
                };
            });

            const rawGrants = Array.isArray(payload.grants) ? payload.grants : [];
            const normalizedGrants = rawGrants
                .filter(g => g && typeof g === 'object')
                .map(g => {
                    const rawGrantFactId = typeof g.factId === 'string'
                        ? g.factId.trim()
                        : (typeof g.factId === 'number' && Number.isFinite(g.factId) ? String(g.factId) : g.factId);
                    return {
                        ...g,
                        factId: idMap.get(rawGrantFactId) ?? rawGrantFactId,
                        ...(Array.isArray(g.basisFactIds) && {
                            basisFactIds: g.basisFactIds.map(bid => idMap.get(bid) ?? bid)
                        }),
                        learnedAtMsg: messageId
                    };
                });

            const coveredPairFloors = rawChat ? findRealtimeCoveredFloors(rawChat, messageId) : [];

            const filterCardTitle = typeof options.cardTitle === 'string' && looksLikeCardTitleLabel(options.cardTitle)
                ? options.cardTitle.trim()
                : '';
            const isFilteredCardTitle = (name) => Boolean(filterCardTitle && typeof name === 'string' && name.trim().toLowerCase() === filterCardTitle.toLowerCase());
            const rawParticipants = Array.isArray(payload.present || payload.participants)
                ? (payload.present || payload.participants)
                : [];
            const rawUserPresent = Array.isArray(payload.userPresent || payload.userMsgPresent)
                ? (payload.userPresent || payload.userMsgPresent)
                : null;
            const hasRealOtherNpc = rawParticipants.some(p => typeof p === 'string' && p.trim() && !isFilteredCardTitle(p))
                || normalizedGrants.some(g => typeof g?.npcId === 'string' && g.npcId.trim() && !isFilteredCardTitle(g.npcId));
            const cleanedParticipants = (filterCardTitle && hasRealOtherNpc)
                ? rawParticipants.filter(p => !isFilteredCardTitle(p))
                : rawParticipants;
            const cleanedUserPresent = (rawUserPresent && filterCardTitle && hasRealOtherNpc)
                ? rawUserPresent.filter(p => !isFilteredCardTitle(p))
                : rawUserPresent;
            const cleanedGrants = (filterCardTitle && hasRealOtherNpc)
                ? normalizedGrants.filter(g => !isFilteredCardTitle(g?.npcId))
                : normalizedGrants;

            const refused = await targetGraph.ingestEvent({
                event: {
                    id: eventId,
                    messageId,
                    timestamp: eventStoryTime || `第${messageId}楼`,
                    location: payload.location || '',
                    participants: cleanedParticipants,
                    ...(Array.isArray(payload.trackedNpcs) && {trackedNpcs:payload.trackedNpcs.filter(n=>typeof n==='string' && !isFilteredCardTitle(n))}),
                    summary: payload.summary || '',
                    floorStamp: options.stamp ?? null,
                    userMsgPresent: cleanedUserPresent,
                    ...(coveredPairFloors.length ? { coveredPairFloors } : {})
                },
                facts: normalizedFacts,
                epistemicGrants: cleanedGrants
            });
            if (rawChat) {
                for (const idx of coveredPairFloors) {
                    const m = rawChat[idx];
                    if (m) targetGraph.coveredFloors.set(idx, floorStamp(m));
                }
            }
            const promotedAliases = [];
            if (payload.aliases && typeof payload.aliases === 'object' && !Array.isArray(payload.aliases) && typeof targetGraph.recordAliasCandidate === 'function') {
                const deltaContext = cleanedParticipants.map(p => targetGraph.resolveNpcId(p)).filter(Boolean);
                for (const [rawNpc, rawAliasVal] of Object.entries(payload.aliases)) {
                    const resolvedOwner = targetGraph.resolveNpcId(rawNpc, { contextNpcs: deltaContext });
                    if (!targetGraph.npcs.has(resolvedOwner)) continue;
                    const list = Array.isArray(rawAliasVal) ? rawAliasVal : (typeof rawAliasVal === 'string' ? [rawAliasVal] : []);
                    for (const rawAlias of list) {
                        if (typeof rawAlias !== 'string' || !rawAlias.trim() || isFilteredCardTitle(rawAlias)) continue;
                        const res = targetGraph.recordAliasCandidate(resolvedOwner, rawAlias.trim(), messageId);
                        if (res?.status === 'promoted') promotedAliases.push({ npcId: resolvedOwner, alias: res.alias });
                    }
                }
            }
            updated = true;
            if (options.report && typeof options.report === 'object') {
                options.report.ingestedFacts = (options.report.ingestedFacts || 0) + normalizedFacts.length;
                options.report.refusedGrants = (options.report.refusedGrants || 0) + refused.length;
                options.report.eventId = eventId;
                options.report.storyTime = eventStoryTime;
                options.report.participants = cleanedParticipants.filter(p => typeof p === 'string' && p.trim());
                options.report.factSamples = normalizedFacts.slice(0, 3).map(f => f?.content).filter(Boolean);
                if (promotedAliases.length) options.report.promotedAliases = promotedAliases;
            }
            if (refused.length) log('能力或证据不足，跳过授权', refused.map(g => [g.npcId, g.factId]));
            log('建图成功', eventId, '事实=', normalizedFacts.length);
        } catch (err) {
            console.error(MODULE, '解析 <ta_graph_delta> 失败:', err);
        }
    }

    const opRegex = /<graph_op\b[^>]*>([\s\S]*?)<\/graph_op\s*>/gi;
    while ((match = opRegex.exec(cleanedText)) !== null) {
        try {
            const op = extractJsonPayload(match[1]);
            if (op.type === 'TELL') {
                const resolvedFactId = idMap.get(op.factId) || op.factId;
                const granted = targetGraph.propagateFact({
                    fromNpcId: op.from,
                    toNpcId: op.to,
                    factId: resolvedFactId,
                    learnedAtMsg: messageId,
                    confidence: op.confidence ?? 0.85,
                    partialOrDistortedText: op.text || null,
                    isFalseRumor: Boolean(op.isFalseRumor),
                    requireCoPresence: true,
                    currentMsgId: messageId,
                    remote: Boolean(op.remote)
                });
                if (granted) {
                    targetGraph.recordRecallUsage?.(messageId, op.from, [resolvedFactId]);
                    if (options.report && typeof options.report === 'object') {
                        if (!Array.isArray(options.report.tells)) options.report.tells = [];
                        options.report.tells.push({
                            from: op.from,
                            to: op.to,
                            factId: resolvedFactId,
                            isFalseRumor: Boolean(op.isFalseRumor)
                        });
                    }
                    updated = true;
                    log('事实传播', op.from, '->', op.to, resolvedFactId);
                }
            }
        } catch (err) {
            console.error(MODULE, '解析 <graph_op> 失败:', err);
        }
    }

    if (updated && targetGraph.embedder?.enabled && typeof targetGraph.ensureDistortedEmbeddings === 'function') {
        await targetGraph.ensureDistortedEmbeddings();
    }

    return updated;
}

/* ---------------------------- 角色解析 ---------------------------- */
function resolveActiveNpc() {
    const context = getContext();
    const settings = getSettings();
    if (settings.speakerMode === 'scene') return '';
    if (settings.speakerMode === 'manual' && settings.activeSpeaker) return settings.activeSpeaker.trim();
    if (context?.name2) return context.name2;
    return context?.characters?.[context.characterId]?.name || '';
}

/* ---------------------------- 拦截器 ------------------------------ */
function narrativeText(message) {
    const text = message?.mes;
    if (typeof text !== 'string' || message.is_user || message.is_system) return text;
    return text.replace(NARRATIVE_STRIP_RE, '');
}

function isKnownAbsent(npc, floor) {
    const present = graph.messagePresence.get(floor);
    return present?.size > 0 && !present.has(npc);
}

function buildCleanQuery(chat, floors, npc, isSceneMode = false, storyFilter = null) {
    const lines = [];
    const filter = storyFilter || currentStoryFilter();
    for (let i = chat.length - 1; i >= 0 && lines.length < 2; i--) {
        if (chat[i]?.is_system) continue;
        if (!isSceneMode && npc && isKnownAbsent(npc, floors[i])) continue;
        const resolved = extractQueryFloorText(chat[i], filter);
        const cleaned = resolved.text;
        if (cleaned) lines.unshift(cleaned);
    }
    const joined = lines.join('\n');
    return joined.length > 1500 ? joined.slice(-1500) : joined;
}

/**
 * Codex #3 修复：获取截至 maxFloor 时最新观测到的单一场景同场人员。
 * 一旦遇到最近一条有 messagePresence 记录的非系统楼层即停止，绝不跨越排除发言人的最新场景倒回旧场景，也不跨多楼拼凑或回退全名册。
 */
function resolveLatestObservedPresence(rawChat, maxFloor = Infinity) {
    if (!Array.isArray(rawChat) || !rawChat.length) return [];
    const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
    let checked = 0;
    for (let i = start; i >= 0 && checked < 2; i--) {
        if (rawChat[i]?.is_system) continue;
        checked++;
        const pres = graph.messagePresence.get(i);
        if (pres?.size) {
            return [...pres].filter(p => graph.npcs.has(p));
        }
    }
    return [];
}

function resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, maxFloor = Infinity) {
    if (!resolvedNpc) return [];
    const latest = resolveLatestObservedPresence(rawChat, maxFloor);
    if (latest.includes(resolvedNpc)) return latest;
    return [resolvedNpc];
}

function findNameOccurrenceIndex(lowerText, needle) {
    if (!needle) return -1;
    if (/^[a-z0-9_-]+$/i.test(needle)) {
        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'i').exec(lowerText);
        return m ? m.index : -1;
    }
    return lowerText.indexOf(needle);
}

function extractMentionedNpcsFromText(text, targetGraph = graph, { presentNpcs = [] } = {}) {
    if (typeof text !== 'string' || !text.trim() || !targetGraph?.npcs?.size) return [];
    const lower = text.toLowerCase();
    const hits = new Map(); // npcId -> bestIdx
    const recordHit = (id, idx) => {
        if (idx < 0) return;
        const prev = hits.get(id);
        if (prev === undefined || idx < prev) hits.set(id, idx);
    };

    // 第一轮：无歧义真名、规范 ID 与唯一专属别名（可跨场景点名，例如「去找阿灿」）
    for (const [id, npc] of targetGraph.npcs) {
        if (!id || targetGraph.findExcludedNpc?.(id)) continue;
        const uniqueAliases = typeof targetGraph.getUniqueAliasesForNpc === 'function'
            ? targetGraph.getUniqueAliasesForNpc(id)
            : (Array.isArray(npc?.aliases) ? npc.aliases : []);
        const names = [id, npc?.name, ...uniqueAliases]
            .filter(n => typeof n === 'string' && n.trim().length >= 2);
        for (const rawName of names) {
            recordHit(id, findNameOccurrenceIndex(lower, rawName.trim().toLowerCase()));
        }
    }

    // 第二轮：泛称/共享歧义称呼（如「大叔」「老板」「老陈」）——绝不跨场景捞人！
    // 仅当当前在场名单 presentNpcs 中恰好唯独 1 位角色拥有该称呼时，才消歧为焦点角色。
    const presentSet = new Set(
        (Array.isArray(presentNpcs) ? presentNpcs : [])
            .map(p => targetGraph.resolveNpcId?.(p) || p)
            .filter(id => id && targetGraph.npcs.has(id) && !targetGraph.findExcludedNpc?.(id))
    );
    if (presentSet.size > 0 && typeof targetGraph.getContextualAliasesForNpc === 'function') {
        const ownersByAlias = new Map(); // lowerAlias -> Set<npcId>
        for (const pid of presentSet) {
            for (const ca of targetGraph.getContextualAliasesForNpc(pid)) {
                const key = ca.trim().toLowerCase();
                if (!key) continue;
                if (!ownersByAlias.has(key)) ownersByAlias.set(key, new Set());
                ownersByAlias.get(key).add(pid);
            }
        }
        for (const [aliasKey, owners] of ownersByAlias) {
            if (owners.size !== 1) continue; // 同场有 2+ 人共享该称呼时绝不瞎猜
            const idx = findNameOccurrenceIndex(lower, aliasKey);
            if (idx >= 0) recordHit([...owners][0], idx);
        }
    }

    return [...hits.entries()]
        .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
        .map(([id]) => id);
}

function getLatestUserMessageText(rawChat, maxFloor = Infinity) {
    if (!Array.isArray(rawChat) || !rawChat.length) return '';
    const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
    let nonSysChecked = 0;
    for (let i = start; i >= 0 && nonSysChecked < 3; i--) {
        const m = rawChat[i];
        if (!m || m.is_system) continue;
        nonSysChecked++;
        if (m.is_user) return typeof m.mes === 'string' ? m.mes : '';
    }
    return '';
}

function resolveSceneNpcs(rawChat, { maxFloor = Infinity, queryText = '', observedPresent = null } = {}) {
    const present = Array.isArray(observedPresent)
        ? observedPresent.filter(p => graph.npcs.has(p) && !graph.findExcludedNpc?.(p))
        : resolveLatestObservedPresence(rawChat, maxFloor);
    const latestUserText = getLatestUserMessageText(rawChat, maxFloor);
    const userMentioned = extractMentionedNpcsFromText(latestUserText, graph, { presentNpcs: present });
    const queryMentioned = userMentioned.length ? userMentioned : extractMentionedNpcsFromText(queryText, graph, { presentNpcs: present });

    const ordered = [];
    const addUnique = (id) => {
        if (!id || !graph.npcs.has(id) || graph.findExcludedNpc?.(id)) return;
        if (!ordered.includes(id) && ordered.length < 4) ordered.push(id);
    };

    // 1. 优先纳入本轮玩家明确点名的角色与当前场景真实在场人员；只要命中即止步，绝不向前几十楼捞已离场角色凑满 4 人
    for (const id of userMentioned) addUnique(id);
    for (const id of present) addUnique(id);

    // 2. 若当前 1-2 楼既无在场记录也无玩家点名，先看最近两楼查询文本点名，再最多有限回看最近 6 条非系统楼的首个在场快照
    if (!ordered.length) {
        for (const id of queryMentioned) addUnique(id);
    }
    if (!ordered.length && Array.isArray(rawChat) && rawChat.length) {
        const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
        let checked = 0;
        for (let i = start; i >= 0 && checked < 6; i--) {
            if (rawChat[i]?.is_system) continue;
            checked++;
            const pres = graph.messagePresence.get(i);
            if (pres?.size) {
                for (const p of pres) addUnique(p);
                if (ordered.length) break;
            }
        }
    }

    // 3. 兼容未记录 messagePresence 的纯导入图谱
    if (!ordered.length) {
        for (const id of graph.npcs.keys()) {
            addUnique(id);
            if (ordered.length >= 4) break;
        }
    }

    const focusNpcs = userMentioned.length
        ? userMentioned.filter(id => ordered.includes(id))
        : (queryMentioned.length ? queryMentioned.filter(id => ordered.includes(id)) : []);
    return { sceneNpcs: ordered, focusNpcs };
}

function dedupSceneRunnerUps(rawRunnerUps = [], focusNpcs = []) {
    const focusSet = new Set(Array.isArray(focusNpcs) ? focusNpcs : []);
    const sorted = [...rawRunnerUps].sort((a, b) =>
        (Number(focusSet.has(b?.npcId)) - Number(focusSet.has(a?.npcId))) ||
        ((b?.score || 0) - (a?.score || 0))
    );
    const seen = new Set();
    const out = [];
    for (const rc of sorted) {
        if (!rc?.factId) continue;
        // 同一 factId 且相同可见正文仅保留最高分/焦点角色副本；失真不同版本保持独立
        const key = `${rc.factId}\u0000${String(rc.effectiveText || '').trim()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(rc);
        if (out.length >= 10) break;
    }
    return out;
}

function transamWindowCoordinated(ctx, settings = getSettings()) {
    if (settings.transamWindowOwner === 'haro') return false;
    return detectTransAmPresence(ctx, globalThis).detected;
}

globalThis.epistemicGraphInterceptor = async function (chat, contextSize, abort, type) {
    clearGenerationPrompts();
    pendingRecallContext = null;
    const myEpoch = ++generationEpoch;
    const s = getSettings();
    if (!s.enabled || !ASSISTANT_GENERATION_TYPES.has(type) || !Array.isArray(chat) || chat.length === 0) return;

    await waitForWriteQueue(2500);
    if (myEpoch !== generationEpoch) return;

    const initialChatId = getContext()?.chatId;
    if (!initialChatId) return;
    if (activeGraphChatId !== initialChatId) {
        const synced = await ensureChatGraphSynced(initialChatId);
        if (!synced || myEpoch !== generationEpoch) return;
    }

    const context = getContext();
    const startChatId = context?.chatId;
    if (!startChatId || startChatId !== initialChatId || activeGraphChatId !== startChatId) return;

    const rawChat = Array.isArray(context.chat) ? context.chat : [];
    const precomputedFloors = graph.sourceFloors(chat, rawChat);

    const activeNpc = resolveActiveNpc();
    const resolvedNpc = activeNpc ? graph.resolveNpcId(activeNpc) : '';
    const isSceneMode = s.speakerMode === 'scene' || (
        s.speakerMode === 'follow' &&
        !context.groupId &&
        graph.npcs.size > 0 &&
        !graph.npcs.has(resolvedNpc)
    );
    if (!isSceneMode && !activeNpc) return;

    if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
        eventSource.makeLast?.(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
    }

    const totalMessages = chat.length;
    const lastRealIdx = rawChat.findLastIndex(m => !m?.is_system);
    const tailIsAssistant = lastRealIdx >= 0 && !rawChat[lastRealIdx]?.is_user;
    const targetFloor = ((type === 'swipe' || type === 'regenerate') && tailIsAssistant)
        ? lastRealIdx
        : (rawChat.length || totalMessages);
    const retrievalMsgId = type === 'continue' ? targetFloor : Math.max(0, targetFloor - 1);

    const queryText = buildCleanQuery(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;

    let scenePrompt = '';
    let activeFacts = [];
    let historicalFacts = [];
    let sceneNpcs = [];
    let sceneFocusNpcs = [];
    let usedPresentNpcs = [];
    let singleMeta = null;
    const sceneRecallDetails = [];
    const sceneMergedItems = [];

    const recallOpts = s.recallV2 && typeof s.recallV2 === 'object' ? s.recallV2 : null;
    const taPresence = detectTransAmPresence(context, globalThis);
    // 仅当补丁版三红预设处于活跃状态且替代认知规则模块启用时才精简页脚；旧聊天残留标记不得触发精简
    const compactRules = Boolean(taPresence.patched && (taPresence.haroRuleEnabled || taPresence.epistemicGateEnabled));
    const injectedFactsByNpc = new Map();
    const recallStartMs = nowMs();
    if (isSceneMode) {
        const observedPresent = resolveLatestObservedPresence(rawChat, retrievalMsgId);
        const scenePick = resolveSceneNpcs(rawChat, { maxFloor: retrievalMsgId, queryText, observedPresent });
        sceneNpcs = scenePick.sceneNpcs;
        sceneFocusNpcs = scenePick.focusNpcs;
        usedPresentNpcs = observedPresent;
        scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, retrievalMsgId, queryText, {
            topK,
            maxPromptChars,
            recallOptions: recallOpts,
            presentNpcs: observedPresent,
            focusNpcs: sceneFocusNpcs,
            outInjectedByNpc: injectedFactsByNpc,
            outRecallDetails: sceneRecallDetails,
            outSceneMerged: sceneMergedItems,
            compactRules
        });
    } else {
        const presentNpcs = resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, retrievalMsgId);
        usedPresentNpcs = presentNpcs;
        singleMeta = {};
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText,
            currentMsgId: retrievalMsgId,
            topK,
            queryContext: { presentNpcs },
            recallOptions: recallOpts,
            outMeta: singleMeta
        });
        activeFacts = res.activeFacts;
        historicalFacts = res.historicalFacts;
    }
    const recallElapsedMs = Math.max(0, nowMs() - recallStartMs);

    // Retrieval is asynchronous; never apply a result after the user switched chats or speakers.
    if (myEpoch !== generationEpoch || !getSettings().enabled || getContext()?.chatId !== startChatId || activeGraphChatId !== startChatId) return;
    if (!isSceneMode && resolveActiveNpc() !== activeNpc) return;

    // Strip graph markup from outbound generation copy only after async checks pass.
    for (let i = 0; i < chat.length; i++) {
        const mes = narrativeText(chat[i]);
        if (mes !== chat[i]?.mes) chat[i] = { ...chat[i], mes };
    }

    const coordinated = transamWindowCoordinated(context, s);
    // K7: 协调模式下采用三红历史窗口楼层数作为遮蔽/缓存参考边界
    const effectiveWindow = (coordinated && Number.isInteger(taPresence.historyFloors) && taPresence.historyFloors > 0)
        ? taPresence.historyFloors
        : Math.max(4, Number(s.recentWindowSize) || 16);
    const recentWindow = effectiveWindow;
    const rawCutoff = Math.max(0, totalMessages - recentWindow);
    const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
    const isolationMode = s.isolationMode === 'cache_friendly' ? 'cache_friendly' : 'strict';
    const preMaskChars = chat.reduce((sum, m) => sum + (typeof m?.mes === 'string' ? m.mes.length : 0), 0);
    // #11: 记录拦截器确认位于近期窗口内的真实源楼层集合，供出站 cache_friendly 精准复用
    const windowFloors = new Set();
    for (let i = cutoff; i < chat.length; i++) {
        const fl = precomputedFloors[i];
        if (Number.isInteger(fl)) windowFloors.add(fl);
    }

    if (!isSceneMode) {
        graph.restrictSceneDetails(chat, resolvedNpc, {
            originalChat: rawChat,
            floors: precomputedFloors,
            recentWindowSize: recentWindow,
            isolationMode,
            steppedWindow: Boolean(s.steppedWindow),
            windowStart: cutoff
        });
        if (s.maskAbsentHistory) {
            for (let i = 0; i < chat.length; i++) {
                if (i === chat.length - 1 && chat[i]?.is_user) continue;
                if (isolationMode === 'cache_friendly' && i >= cutoff) continue;
                const floor = precomputedFloors[i];
                const present = graph.effectivePresenceForFloor(floor, chat, precomputedFloors, i);
                if (present?.size && !present.has(resolvedNpc)) {
                    chat[i] = { ...chat[i], mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` };
                }
            }
        }
        const shouldInjectPerspective = s.speakerMode === 'manual' || Boolean(context.groupId) || graph.npcs.has(resolvedNpc);
        if (shouldInjectPerspective) {
            setExtensionPrompt(PERSPECTIVE_TAG, graph.perspectiveFor(resolvedNpc), extension_prompt_types.IN_CHAT, 1);
        }
    }

    let injectedBuildText = '';
    let injectedMemoryText = '';

    if (type !== 'continue') {
        const useSceneTurnTag = isSceneMode || !graph.npcs.has(resolvedNpc) || looksLikeCardTitleLabel(activeNpc);
        const turnTag = useSceneTurnTag ? 'scene' : Array.from(activeNpc, char => /[A-Za-z0-9_-]/.test(char) ? char : `u${char.codePointAt(0).toString(16)}`).join('_');
        const anchor = graph.ensureBaselineTimeAnchor(rawChat);
        const knownNames = [...graph.npcs.keys()].slice(0, 20).join(', ');
        const excludedNames = [...graph.excludedNpcs.values()].map(n => n.name).slice(0, 50);
        const ROLE_USER = 1;

        if (taPresence.patched && taPresence.haroRuleEnabled) {
            // H3: 固定建图规则已在三红 ta-haro-memory（depth 4 system）缓存，本轮仅注入轻量动态约束（<100 token，user role depth 1 位于执行锁后）
            const compactLines = [
                `[HARO TURN CONSTRAINTS]`,
                `- 事实ID前缀：turn_${targetFloor}_${turnTag}_<序号>；输出位置：Slot 8（正文、所有已启用三红侧栏/尾部块及 UpdateVariable/tableEdit 之后、<ta_resolve> 之前）。`,
                `- 摘要分工：氛围与对话脉络交由 <ta_record>，<ta_graph_delta> 仅记录持久原子事实与知情权限边界，勿重复流水账。`,
                `- 认知红线：玩家发言中未说出口的心理活动、动机、计划、回忆或感受对所有 NPC 0% 可见，严禁写入 facts 或授给任何在场人物。`,
                taPresence.timelineEnabled
                    ? `- storyTime：照抄本轮 <ta_time>（若省略将自动读取 <ta_time>）。`
                    : `- storyTime 基准：起始 ${anchor.baseLabel} / 最新 ${anchor.currentLabel}（第${anchor.currentFloor}楼）。`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                compactLines.push(`- "${activeNpc}" 是卡名，禁止写入 present/grants。`);
            }
            if (knownNames) compactLines.push(`- 已有角色名（请复用）：${knownNames}（若出现稳定专属昵称/代号可在可选字段 aliases:{"真名":["昵称"]} 中记录，勿填大叔/老板/先生等通用称谓）。`);
            if (excludedNames.length) compactLines.push(`- 排除记录名单（勿建档/授权）：${excludedNames.join('、')}`);
            if (taPresence.pendingLedgerEnabled) compactLines.push(`- 未决事项已由三红追踪，本轮可省略 narrative 字段。`);
            const filter = currentStoryFilter(s);
            if (filter && (filter.includeTags || filter.includeRegex || filter.excludeTags || filter.excludeRegex)) {
                compactLines.push(`- 正文范围：${describeAssistantStoryBody(filter)}`);
            }
            injectedBuildText = compactLines.join('\n');
            setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
        } else {
            const timelineConstraint = `[当前剧情时间基准] 起始锚点：${anchor.baseLabel} | 最新已知时间：${anchor.currentLabel}（第${anchor.currentFloor}楼）。请延续该时间线在 storyTime 中写出本回合事件发生的具体时间。`;
            const extraConstraints = [
                `- Prefix every fact ID with this assistant turn's stable identifier: turn_${targetFloor}_${turnTag}; add a per-turn sequence number. Use actual in-story character names as npcId/present (never a card pack/title label). Reuse the same stable NPC name already present in this graph; do not create alternate names for the same person.`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                extraConstraints.push(`- Note: "${activeNpc}" is a card/edition title, NOT a character name. NEVER output "${activeNpc}" in "present", "userPresent", or "grants[].npcId"; always use each character's actual in-story name.`);
            }
            if (knownNames) {
                extraConstraints.push(`- Known NPCs already in this graph: ${knownNames}. Reuse these exact names for returning characters instead of inventing aliases or using card titles. If a distinctive nickname or codename explicitly appears, optionally record it in "aliases":{"CanonicalName":["Nickname"]} (NEVER generic titles like 大叔/老板/先生/uncle/boss).`);
            }
            if (excludedNames.length) extraConstraints.push(`- Author excluded these memory owners: ${JSON.stringify(excludedNames)}. Do not register or grant them memory. Their narrative actions and physical presence may still be recorded.`);
            extraConstraints.push(
                `- Grant each fact only to named characters who directly experienced it or learned it through an explicit in-story source. A card or world name is not itself evidence that everyone knows its contents.`,
                `- Keep fact visibility scoped to each NPC's actual knowledge; do not grant world-level facts to all characters by default.`
            );
            if (taPresence.detected) {
                extraConstraints.push(
                    `- TRANS-AM TAIL ⑦+: Place the single closed <ta_graph_delta>...</ta_graph_delta> block at tail ⑦ AFTER </ta_record>/</ta_choices>/<UpdateVariable>/<!-- <tableEdit> --> and BEFORE <ta_resolve>. Inner monologue (<ta_npc_inner>/<ta_inner>) may ONLY be granted to its own thinker.`
                );
            }
            injectedBuildText = `${buildGraphRulesText(s)}\n\n${timelineConstraint}\n\nAdditional constraints:\n${extraConstraints.join('\n')}`;
            if (taPresence.detected) {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
            } else {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1);
            }
        }
    }

    if (isSceneMode) {
        if (scenePrompt) {
            injectedMemoryText = scenePrompt;
            setExtensionPrompt(PROMPT_TAG, scenePrompt, extension_prompt_types.IN_CHAT, 1);
        }
    } else if (!activeFacts.length && !historicalFacts.length) {
        log(`拦截器：${resolvedNpc} 无可召回的图谱记忆`);
    } else {
        const emittedFacts = [];
        const prompt = graph.buildEpistemicPrompt({
            npcId: resolvedNpc,
            activeFacts,
            historicalFacts,
            maxPromptChars,
            recallOptions: recallOpts,
            outEmittedFacts: emittedFacts,
            compactRules
        });
        if (emittedFacts.length) {
            injectedFactsByNpc.set(resolvedNpc, emittedFacts);
        }
        injectedMemoryText = prompt;
        setExtensionPrompt(PROMPT_TAG, prompt, extension_prompt_types.IN_CHAT, 1);
        if (s.debugLog) {
            console.log(MODULE, `注入 | 角色=${resolvedNpc} | 召回=${activeFacts.length} | 实际注入=${emittedFacts.length} | 楼层=${totalMessages} | 裁剪=${cutoff}\n` + prompt);
        }
    }

    if (!coordinated && s.autoHideCoveredFloors && Array.isArray(rawChat) && context?.chatId === activeGraphChatId) {
        const targets = computeSteppedHideTargets(rawChat, graph, {
            recentWindow: s.recentWindowSize,
            steppedWindow: Boolean(s.steppedWindow),
            stepSize: 6
        });
        const applied = applyGhostHideToFloors(rawChat, targets, { updateDom: setDomMessageGhost });
        if (applied.length && typeof context.saveChat === 'function') {
            Promise.resolve(context.saveChat()).catch(err => log('拦截器异步保存小幽灵失败:', err));
        }
    }

    // #3: 必须先按原始 precomputedFloors 完成已覆盖旧楼裁剪，再合并连续不在场占位，防止下标错位误删未覆盖楼层
    if (cutoff > 0 && !coordinated) {
        for (let i = Math.min(cutoff, chat.length) - 1; i >= 0; i--) {
            if (graph.isCoveredFloor(precomputedFloors[i], chat[i], rawChat)) {
                chat.splice(i, 1);
            }
        }
    }

    if (!isSceneMode && s.maskAbsentHistory && s.mergeAbsentPlaceholders !== false) {
        mergeConsecutiveAbsentPlaceholders(chat, resolvedNpc);
    }

    const postMaskChars = chat.reduce((sum, m) => sum + (typeof m?.mes === 'string' ? m.mes.length : 0), 0);
    const maskedSavedChars = Math.max(0, preMaskChars - postMaskChars);
    lastInterceptorSnapshot = {
        chatId: startChatId,
        activeNpc: isSceneMode ? '群像同台' : resolvedNpc,
        isSceneMode,
        isolationMode,
        cutoff,
        windowFloors,
        maskedSavedChars,
        memoryTokens: estimateTokens(injectedMemoryText),
        buildRulesTokens: estimateTokens(injectedBuildText),
        updatedAt: Date.now()
    };
    let recordedRecallLogId = '';
    if (memoryLogStore) {
        let logItems = [];
        let runnerUpCandidates = [];
        let expandedTerms = [];
        let isAnaphora = false;
        let usedVector = false;
        let visibleCount = 0;
        let historicalCount = 0;
        let recalledCount = 0;
        let emittedCount = 0;

        if (isSceneMode) {
            const expandedSet = new Set();
            const rawRunnerUps = [];
            for (const detail of sceneRecallDetails) {
                if (detail.meta) {
                    visibleCount += Number(detail.meta.visibleCount) || 0;
                    if (detail.meta.isAnaphora) isAnaphora = true;
                    if (detail.meta.usedVector) usedVector = true;
                    for (const t of detail.meta.expandedTerms || []) expandedSet.add(t);
                    for (const rc of detail.meta.runnerUpCandidates || []) rawRunnerUps.push(rc);
                }
                historicalCount += Array.isArray(detail.historicalFacts) ? detail.historicalFacts.length : 0;
            }
            expandedTerms = [...expandedSet];
            if (sceneMergedItems.length) {
                logItems = sceneMergedItems;
                recalledCount = sceneMergedItems.length;
                emittedCount = sceneMergedItems.filter(it => it.emitted).length;
            } else {
                for (const detail of sceneRecallDetails) {
                    const emittedSet = new Set((injectedFactsByNpc.get(detail.npcId) || []).map(f => f.factId));
                    for (const item of detail.activeFacts || []) {
                        recalledCount++;
                        const emitted = emittedSet.has(item.factId);
                        if (emitted) emittedCount++;
                        logItems.push({ ...item, npcId: detail.npcId, emitted });
                    }
                }
                logItems.sort((a, b) => (Number(b.emitted) - Number(a.emitted)) || ((b.score || 0) - (a.score || 0)));
            }
            runnerUpCandidates = dedupSceneRunnerUps(rawRunnerUps, sceneFocusNpcs);
        } else {
            const emittedSet = new Set((injectedFactsByNpc.get(resolvedNpc) || []).map(f => f.factId));
            recalledCount = activeFacts.length;
            historicalCount = historicalFacts.length;
            emittedCount = emittedSet.size;
            visibleCount = Number(singleMeta?.visibleCount) || 0;
            isAnaphora = Boolean(singleMeta?.isAnaphora);
            expandedTerms = Array.isArray(singleMeta?.expandedTerms) ? singleMeta.expandedTerms : [];
            usedVector = Boolean(singleMeta?.usedVector);
            runnerUpCandidates = Array.isArray(singleMeta?.runnerUpCandidates) ? singleMeta.runnerUpCandidates : [];
            logItems = activeFacts.map(item => ({
                ...item,
                npcId: resolvedNpc,
                emitted: emittedSet.has(item.factId)
            }));
        }

        const logged = recordRecallLog(startChatId, {
            triggerType: type,
            floor: targetFloor,
            retrievalMsgId,
            isSceneMode,
            speaker: isSceneMode ? '' : resolvedNpc,
            sceneNpcs,
            presentNpcs: usedPresentNpcs,
            queryText,
            isAnaphora,
            expandedTerms,
            usedVector,
            visibleCount,
            elapsedMs: recallElapsedMs,
            recalledCount,
            historicalCount,
            emittedCount,
            promptChars: injectedMemoryText.length,
            promptPreview: injectedMemoryText,
            items: logItems,
            runnerUpCandidates
        });
        recordedRecallLogId = logged?.id || '';
        refreshMemoryPanel();
    }

    // Codex #8 & #9 修复：仅在有实际进入提示词的条目或需回挂回复摘要的召回日志时，按生成回合与预期楼层绑定上下文
    pendingRecallContext = (injectedFactsByNpc.size > 0 || recordedRecallLogId)
        ? {
            chatId: startChatId,
            epoch: myEpoch,
            expectedFloor: targetFloor,
            isSceneMode,
            speakerNpc: isSceneMode ? '' : resolvedNpc,
            injectedFactsByNpc,
            recallLogId: recordedRecallLogId
        }
        : null;
};

async function filterOutgoingArchive(data) {
    if (!Array.isArray(data?.messages)) return;
    const ctx = getContext();
    const s = getSettings();
    const chatId = ctx?.chatId;
    // 第二轮#14: 先检查哈罗是否启用，暂停时不改写发给模型的助手历史
    if (!s.enabled) return;

    // F1 兜底：对所有出站请求（含 quiet/大总结）剥离历史助手消息中残留的建图块，避免污染外部总结或其它插件
    // 第三轮#3: 续写（continue）时保留最后一条正在被续写的助手回复中的建图块，避免三红格式护栏误判其开闭状态
    let activeContinueAssistantIdx = -1;
    if (data.type === 'continue') {
        for (let i = data.messages.length - 1; i >= 0; i--) {
            if (data.messages[i]?.role === 'assistant') {
                activeContinueAssistantIdx = i;
                break;
            }
        }
    }
    const graphTagStripRe = /\s*(?:<ta_graph_delta\b[^>]*>[\s\S]*?(?:<\/ta_graph_delta\s*>|$)|<graph_op\b[^>]*>[\s\S]*?(?:<\/graph_op\s*>|$))/gi;
    for (let i = 0; i < data.messages.length; i++) {
        if (i === activeContinueAssistantIdx) continue;
        const msg = data.messages[i];
        if (!msg || msg.role !== 'assistant' || typeof msg.content !== 'string') continue;
        if (!msg.content.includes('<ta_graph_delta') && !msg.content.includes('<graph_op')) continue;
        msg.content = msg.content.replace(graphTagStripRe, '').trimEnd();
    }

    if (!activeGraphChatId || activeGraphChatId !== chatId) return;
    const activeNpc = resolveActiveNpc();
    const resolvedNpc = activeNpc ? graph.resolveNpcId(activeNpc) : '';
    const isSceneMode = s.speakerMode === 'scene' || (
        s.speakerMode === 'follow' && !ctx?.groupId && graph.npcs.size > 0 && !graph.npcs.has(resolvedNpc)
    );
    if (!isSceneMode && !activeNpc) return;
    const startEpoch = generationEpoch;

    // K4 + F8: 过滤所有 [TRANS-AM CHAT EVENT ARCHIVE] 归档与独立待决提醒，支持兼容/标注/严格三档
    const report = await filterConvertedArchive(data, ctx, graph, {
        hideUnresolvedLedger: Boolean(s.hideUnresolvedLedger),
        strictArchive: s.transamArchivePolicy === 'strict',
        annotateArchive: s.transamArchivePolicy === 'annotated',
        requireKnowledge: true,
        activeNpc: isSceneMode ? '' : resolvedNpc,
        storyFilter: currentStoryFilter(s)
    });

    // #1: 异步等待世界书后必须重新校验当前聊天、图谱、代际与发言角色，杜绝跨聊天事实泄露
    const liveCtx = getContext();
    const liveSettings = getSettings();
    if (!liveSettings.enabled || liveCtx?.chatId !== chatId || activeGraphChatId !== chatId || startEpoch !== generationEpoch) return;
    if (!isSceneMode && resolveActiveNpc() !== activeNpc) return;

    // K5 + H5 + 第二轮#8/#9/#10: 出站隐私收口——优先精确匹配楼层、压缩摘要不豁免、尊重 maskAbsentHistory
    if (!isSceneMode && resolvedNpc && !['quiet', 'impersonate'].includes(data.type)) {
        const rawChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
        const isolationMode = liveSettings.isolationMode === 'cache_friendly' ? 'cache_friendly' : 'strict';
        const allowAbsentMask = liveSettings.maskAbsentHistory !== false;
        const snap = lastInterceptorSnapshot?.chatId === chatId ? lastInterceptorSnapshot : null;
        const snapWindowFloors = snap?.windowFloors instanceof Set ? snap.windowFloors : null;
        let lastUserIdx = -1;
        for (let i = data.messages.length - 1; i >= 0; i--) {
            if (data.messages[i]?.role === 'user') { lastUserIdx = i; break; }
        }
        for (let i = 0; i < data.messages.length; i++) {
            const msg = data.messages[i];
            if (!msg || msg.role !== 'assistant' || typeof msg.content !== 'string') continue;
            if (i === lastUserIdx) continue;
            const hasTaBlock = /<(?:ta|tw)_(?:record|npc_inner|inner)\b/i.test(msg.content);
            if (!hasTaBlock) continue;

            const extractRecordBody = (txt) => {
                if (typeof txt !== 'string') return '';
                const m = txt.match(/<(?:ta|tw)_record\b[^>]*>([\s\S]*?)<\/(?:ta|tw)_record\s*>/i);
                return m ? m[1].replace(/^\s*【历史摘要】\s*/, '').trim() : '';
            };
            let floor = Number.isInteger(msg.__taFloor) ? msg.__taFloor : null;
            if (floor === null && rawChat.length) {
                // 第二轮#8 + 第三轮#4: 依次尝试唯一精确匹配 -> 唯一 <ta_record> 正文反查（适配未打补丁的纯提示词压缩）-> 唯一 120 字前缀匹配
                const exactMatches = [];
                for (let rIdx = 0; rIdx < rawChat.length; rIdx++) {
                    const r = rawChat[rIdx];
                    if (!r || r.is_user) continue;
                    if (r.mes === msg.content || r.extra?.transam_history_window?.compact === msg.content) {
                        exactMatches.push(rIdx);
                    }
                }
                if (exactMatches.length === 1) {
                    floor = exactMatches[0];
                } else if (exactMatches.length === 0) {
                    const recBody = extractRecordBody(msg.content);
                    if (recBody.length >= 12) {
                        const recMatches = [];
                        for (let rIdx = 0; rIdx < rawChat.length; rIdx++) {
                            const r = rawChat[rIdx];
                            if (!r || r.is_user) continue;
                            const origRec = extractRecordBody(r.extra?.transam_history_window?.original || r.mes);
                            if (origRec && origRec === recBody) recMatches.push(rIdx);
                        }
                        if (recMatches.length === 1) floor = recMatches[0];
                    }
                    if (floor === null) {
                        const needle = msg.content.slice(0, 120);
                        if (needle.length >= 24) {
                            const prefixMatches = [];
                            for (let rIdx = 0; rIdx < rawChat.length; rIdx++) {
                                const r = rawChat[rIdx];
                                if (r && !r.is_user && typeof r.mes === 'string' && r.mes.includes(needle)) {
                                    prefixMatches.push(rIdx);
                                }
                            }
                            if (prefixMatches.length === 1) floor = prefixMatches[0];
                        }
                    }
                }
            }
            if (floor !== null) {
                // 第二轮#9: 已被三红压缩的摘要（__taHistoryCompacted）即使落在哈罗估算窗口内也不豁免脱敏
                const inWindow = isolationMode === 'cache_friendly' && msg.__taHistoryCompacted !== true && Boolean(snapWindowFloors?.has(floor));
                if (!inWindow) {
                    const vis = graph.getFloorVisibilityForNpc(floor, resolvedNpc);
                    // 第二轮#10: 不在场改写受 maskAbsentHistory 控制，受限事实与他方内心过滤不受影响
                    const effectiveAbsent = allowAbsentMask && vis.isAbsent;
                    if (effectiveAbsent || vis.isRestricted || /<(?:ta|tw)_(?:npc_inner|inner)\b/i.test(msg.content)) {
                        msg.content = sanitizeTransAmBlocksForNpc(msg.content, {
                            npcId: vis.resolvedNpc,
                            npcNames: vis.npcNames,
                            visibleLines: vis.visibleLines,
                            isAbsent: effectiveAbsent,
                            isRestricted: vis.isRestricted,
                            isSoloOwnFloor: vis.isSoloOwnFloor,
                            floor
                        });
                    }
                }
            } else if (isolationMode === 'strict' && i !== activeContinueAssistantIdx) {
                // 第三轮#4: 严格隔离模式下，无法核实来源楼层的未验证 <ta_record> / 内心块绝不可原样透传
                const npcObj = graph.npcs.get(resolvedNpc);
                const npcNames = npcObj ? [npcObj.id, npcObj.name, ...(npcObj.aliases || [])].filter(Boolean) : [resolvedNpc].filter(Boolean);
                msg.content = sanitizeTransAmBlocksForNpc(msg.content, {
                    npcId: resolvedNpc,
                    npcNames,
                    visibleLines: [],
                    isAbsent: false,
                    isRestricted: true,
                    isSoloOwnFloor: false,
                    floor: null
                });
            }
        }
    }

    // F10 + 第二轮#21: 估算本轮出站各部分 token 占比（含三红静态 <ta_rule_haro_memory> 规则）
    if (!['quiet', 'impersonate'].includes(data.type)) {
        let transamArchiveTokens = 0;
        let haroMemoryTokens = 0;
        let haroBuildRulesTokens = 0;
        let historyTokens = 0;
        let episodeHeaderTokens = 0;
        let tomAnnotationTokens = 0;
        for (const msg of data.messages) {
            const text = typeof msg?.content === 'string' ? msg.content : '';
            if (!text) continue;
            if (msg.role === 'system' && text.startsWith('[TRANS-AM CHAT EVENT ARCHIVE]')) {
                transamArchiveTokens += estimateTokens(text);
            } else if (text.includes(HARO_MEMORY_MARKER) || text.includes('<epistemic_long_term_memory')) {
                haroMemoryTokens += estimateTokens(text);
                const epHeaders = text.match(/【事件段 · [^】]+】/g);
                if (epHeaders) episodeHeaderTokens += estimateTokens(epHeaders.join('\n'));
                const tomNotes = text.match(/（(?:[^（）\n]*也知道：|你曾向[^（）\n]*转述过)[^（）\n]+）/g);
                if (tomNotes) tomAnnotationTokens += estimateTokens(tomNotes.join('\n'));
            } else if (
                text.includes('[EPISTEMIC GRAPH DELTA]') ||
                text.includes('[HARO TURN CONSTRAINTS]') ||
                text.includes('<ta_rule_haro_memory>')
            ) {
                haroBuildRulesTokens += estimateTokens(text);
            } else if (msg.role === 'user' || msg.role === 'assistant') {
                historyTokens += estimateTokens(text);
            }
        }
        const snap = lastInterceptorSnapshot?.chatId === chatId ? lastInterceptorSnapshot : null;
        lastTokenBreakdown = {
            chatId,
            activeNpc: isSceneMode ? '群像同台' : resolvedNpc,
            transamArchiveTokens,
            haroMemoryTokens: haroMemoryTokens || snap?.memoryTokens || 0,
            haroBuildRulesTokens: haroBuildRulesTokens || snap?.buildRulesTokens || 0,
            episodeHeaderTokens,
            tomAnnotationTokens,
            historyTokens,
            maskedSavedTokens: snap ? Math.ceil((snap.maskedSavedChars || 0) * 0.65) : 0,
            updatedAt: Date.now()
        };
    }

    if (report && currentChatId() === chatId && activeGraphChatId === chatId) {
        transamReport = { ...report, chatId };
        refreshMemoryPanel();
    }
}

async function startBackfill(mode = 'gap') {
    if (backfillJob) return;
    const initialChatId = getContext()?.chatId;
    if (initialChatId && activeGraphChatId !== initialChatId) {
        await ensureChatGraphSynced(initialChatId);
    }
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!ctx || !chatId || chatId !== activeGraphChatId || !Array.isArray(ctx.chat)) {
        setMemoryProgress('回填暂停：当前环境不支持回填或尚未载入聊天');
        toast('当前环境不支持回填或尚未载入聊天', 'warning'); return;
    }
    if (detectTransAmPresence(ctx, globalThis).busy) {
        setMemoryProgress('三红大总结正在运行，请等待其完成后再回填');
        toast('三红大总结正在运行，请稍后再启动哈罗回填', 'warning');
        return { succeeded: false, skippedBusy: true, completed: 0 };
    }
    const bookName = summaryBook(ctx);
    const isGapSync = mode === 'transam_gaps';
    const onlyBook = mode === 'book';
    const s = getSettings();
    if (!isGapSync) {
        s.backfillMode = onlyBook ? 'book' : 'gap';
        jQuery('#eg_backfill_mode').val(s.backfillMode);
        persistSettings();
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const job = backfillJob = { stop: false, chatId, controller };
    syncHaroBridgeState();
    setMemoryProgress('正在核对当前聊天的来源');
    const setProgress = text => {
        if (backfillJob === job && getContext()?.chatId === chatId) setMemoryProgress(text);
    };
    const active = () => !job.stop && backfillJob === job && activeGraphChatId === chatId && getContext()?.chatId === chatId;
    const abortErr = () => Object.assign(new Error('已停止生成'), { name: 'AbortError' });
    async function readSourcesState() {
        const live = getContext();
        if (job.stop) throw abortErr();
        if (!active() || summaryBook(live) !== bookName) throw Error('聊天或总结书已切换');
        const book = bookName ? await live.loadWorldInfo(bookName) : null;
        if (job.stop) throw abortErr();
        if (bookName && !book) throw Error('无法读取当前聊天的总结书');
        if (!active() || summaryBook(getContext()) !== bookName) throw Error('聊天或总结书已切换');
        const s = getSettings();
        const tailReserve = (onlyBook || isGapSync) ? 0 : (s.recentWindowSize !== undefined ? Number(s.recentWindowSize) : 16);
        const storyFilter = currentStoryFilter(s);
        const diagnostics = {};
        const liveCtx = getContext();
        const planned = (isGapSync && typeof planTransamGapSources === 'function')
            ? planTransamGapSources(liveCtx, bookName, book, graph, { storyFilter, requireKnowledge: true, diagnostics })
            : planSources(liveCtx, bookName, book, onlyBook, { tailReserve, storyFilter, diagnostics });
        const liveBookStampByKey = isGapSync
            ? new Map(planSources(liveCtx, bookName, book, true, { tailReserve: 0, storyFilter }).map(u => [u.key, u.stamp]))
            : null;
        lastBackfillDiagnostics = diagnostics;
        return { planned, liveBookStampByKey };
    }
    let completed = 0;
    let lastPlannedCount = 0;
    let lastHeadKey = '';
    let stagnantHeadCount = 0;
    const skippedKeys = new Set();
    let skippedRefusedCount = 0;
    const timeAnchor = graph.ensureBaselineTimeAnchor(getContext()?.chat || []);
    const decodeWithKnown = (rawOut, targetBatch) => {
        const liveAnchor = graph.timeAnchor || timeAnchor;
        return decodeBatch(rawOut, targetBatch, {
            fallbackStoryTime: liveAnchor?.currentLabel || liveAnchor?.baseLabel || '',
            hasKnownFact: (npc, id) => {
                const resolvedNpc = graph.resolveNpcId(npc);
                const fact = graph.resolveFactRef(id);
                return Boolean(fact && graph.knowledgeEdges.get(resolvedNpc)?.has(fact.id));
            }
        });
    };
    const runSingleAttempt = async (targetBatch, { escaped = false } = {}) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const transAmActive = detectTransAmKernel() && (apiCfg.mode === 'tavern' || apiCfg.mode === 'profile');
        const useInternalEscape = escaped && !transAmActive;
        const baseSys = buildBackfillSystemPrompt(extractionRules, {
            mode: apiCfg.mode,
            customSystemPrefix: apiCfg.customSystemPrefix
        });
        const attemptSysPrompt = escaped
            ? `${baseSys}\n\nRETRY NOTE: Previous attempt was refused or malformed. Use strictly neutral, concise, non-graphic archival summaries in "content" and shortest clean anchor substrings in "quote". Output ONLY valid JSON.`
            : baseSys;
        const rawPrompt = useInternalEscape
            ? buildEscapedBackfillPrompt(targetBatch)
            : targetBatch.map((s, i) => 'SOURCE ' + i + '\n' + s.text).join('\n\n');
        const liveAnchor = graph.timeAnchor || timeAnchor;
        const anchorHeader = `TIMELINE ANCHOR: baseline="${liveAnchor.baseLabel}", latest="${liveAnchor.currentLabel}"`;
        const roster = [...graph.npcs.keys()].slice(0,50);
        const excluded = [...graph.excludedNpcs.values()].map(n=>n.name).slice(0,50);
        const prompt = `${anchorHeader}\nKnown memory owners (reuse names, do not invent knowledge): ${JSON.stringify(roster)}\nAuthor-excluded memory owners (do not register or grant): ${JSON.stringify(excluded)}\n\n${rawPrompt}`;
        const raw = await generateSummary(apiCfg, {
            systemPrompt: attemptSysPrompt,
            prompt,
            signal: controller?.signal,
            timeoutMs: 300000
        }, ctx);
        if (!active()) return { aborted: true, decoded: [] };
        try {
            return { aborted: false, decoded: decodeWithKnown(raw, targetBatch) };
        } catch (decodeErr) {
            console.error(MODULE, '回填模型原始输出:', raw);
            throw decodeErr;
        }
    };
    const isRecoverableDecodeError = err => ['MODEL_REFUSAL', 'INVALID_JSON', 'EMPTY_OUTPUT'].includes(err?.code);
    try {
        while (active()) {
            const { planned: sources, liveBookStampByKey } = await readSourcesState();
            lastPlannedCount = sources.length;
            const eligibleSources = skippedKeys.size ? sources.filter(s => !skippedKeys.has(s.key)) : sources;
            const batch = nextBatch(eligibleSources, graph, 2, 3600);
            const keys = new Set(sources.map(s => s.key));
            let obsolete = [];
            if (isGapSync) {
                obsolete = [...graph.events.values()]
                    .filter(e => {
                        if (e.backfill?.book !== bookName) return false;
                        if (e.backfill.sourceDeleted === true) return true;
                        const liveStamp = liveBookStampByKey?.get(e.id);
                        return !liveStamp || liveStamp !== e.backfill.stamp;
                    })
                    .map(e => e.id);
            } else {
                obsolete = [...graph.events.values()].filter(e => e.backfill && !keys.has(e.id) && (!onlyBook || e.backfill.book)).map(e => e.id);
            }
            if (!batch.length && !obsolete.length) {
                if (onlyBook && !sources.length) {
                    setProgress(bookName ? '没有可核对来源的总结条目，可选择世界书优先补缺' : '当前聊天没有绑定大总结世界书，可选择世界书优先补缺');
                    return;
                }
                break;
            }
            let decoded = [];
            if (batch.length) {
                const savedCount = sources.filter(s => graph.events.get(s.key)?.backfill?.stamp === s.stamp).length;
                const skipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
                const skipSuffix = skipSummary ? ` · 已跳过: ${skipSummary}` : '';
                setProgress('提取中：已保存 ' + savedCount + '/' + sources.length + ' 个来源；正在处理本批 ' + batch.length + ' 个…' + skipSuffix);
                let activeBatch = batch;
                let attemptRes = null;
                let lastErr = null;
                try {
                    attemptRes = await runSingleAttempt(activeBatch, { escaped: false });
                } catch (err) {
                    lastErr = err;
                    if (!active() || err?.name === 'AbortError') throw err;
                    if (isRecoverableDecodeError(err)) {
                        setProgress('检测到模型拒答/格式异常，正在切换编码防拒答模式重试…');
                        try {
                            attemptRes = await runSingleAttempt(activeBatch, { escaped: true });
                            lastErr = null;
                        } catch (escErr) {
                            lastErr = escErr;
                            if (!active() || escErr?.name === 'AbortError') throw escErr;
                        }
                    }
                    if (!attemptRes && activeBatch.length > 1) {
                        activeBatch = [batch[0]];
                        setProgress('本批拆分为单条来源继续尝试…');
                        try {
                            attemptRes = await runSingleAttempt(activeBatch, { escaped: false });
                            lastErr = null;
                        } catch (singleErr) {
                            lastErr = singleErr;
                            if (!active() || singleErr?.name === 'AbortError') throw singleErr;
                            if (isRecoverableDecodeError(singleErr)) {
                                setProgress('单条来源切换编码防拒答模式重试…');
                                try {
                                    attemptRes = await runSingleAttempt(activeBatch, { escaped: true });
                                    lastErr = null;
                                } catch (singleEscErr) {
                                    lastErr = singleEscErr;
                                    if (!active() || singleEscErr?.name === 'AbortError') throw singleEscErr;
                                }
                            }
                        }
                    }
                }
                if (lastErr) {
                    if (lastErr?.code === 'MODEL_REFUSAL' && getSettings().skipRefusedSources === true) {
                        for (const item of activeBatch) skippedKeys.add(item.key);
                        skippedRefusedCount += activeBatch.length;
                        setProgress(`已跳过 ${skippedRefusedCount} 条模型拒答来源，继续提取…`);
                        continue;
                    }
                    throw lastErr;
                }
                if (attemptRes?.aborted || !active()) break;
                decoded = attemptRes.decoded;
                const decodedKeys = new Set(decoded.map(item => item.event.id));
                if (!decodedKeys.has(activeBatch[0].key)) {
                    stagnantHeadCount = lastHeadKey === activeBatch[0].key ? stagnantHeadCount + 1 : 1;
                    lastHeadKey = activeBatch[0].key;
                    if (stagnantHeadCount >= 2) {
                        throw Error('同一来源连续 2 次未能解码任何有效记忆，已停止以避免死循环');
                    }
                } else {
                    lastHeadKey = '';
                    stagnantHeadCount = 0;
                }
            }
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const staged = new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
                const replace = new Set([...obsolete, ...decoded.map(item => item.event.id)]);
                for (const [id, fact] of staged.facts) {
                    if (!replace.has(fact.eventId)) continue;
                    staged.facts.delete(id);
                    for (const entity of fact.entities) staged.entities.get(entity)?.delete(id);
                    for (const edges of staged.knowledgeEdges.values()) edges.delete(id);
                }
                for (const id of replace) staged.events.delete(id);
                for (const item of decoded) {
                    item.event.backfill.usable = item.facts.length > 0;
                    const refused = await staged.ingestEvent(item);
                    const refusedCount = Array.isArray(refused) ? refused.length : 0;
                    if (Array.isArray(item.aliasSuggestions) && typeof staged.recordAliasCandidate === 'function') {
                        for (const sug of item.aliasSuggestions) {
                            staged.recordAliasCandidate(sug.npcId, sug.alias, item.event.messageId);
                        }
                    }
                    // 第三轮#10: 将 ingestEvent 拒绝的授权也计入归档不完整转换，防止兼容模式漏掉被拒知识却移除原归档
                    const storedEvent = staged.events.get(item.event.id);
                    if (storedEvent?.backfill) {
                        storedEvent.backfill.usable = item.facts.length > 0;
                        storedEvent.backfill.refusedGrantCount = refusedCount;
                        storedEvent.backfill.archiveComplete = item.facts.length > 0 && item.skippedCount === 0 && refusedCount === 0;
                    }
                }
                if (embedder.enabled && typeof staged.ensureDistortedEmbeddings === 'function') {
                    await staged.ensureDistortedEmbeddings();
                }
                if (!active()) return;
                const { planned: verified, liveBookStampByKey: verifiedBookStamps } = await readSourcesState();
                const verifiedByKey = new Map(verified.map(s => [s.key, s]));
                // #4: 不仅校验 stamp，同时校验当前楼层 refs 未因在途删楼而偏移
                const refMismatch = decoded.some(item => {
                    const cur = verifiedByKey.get(item.event.id);
                    return !cur || cur.stamp !== item.event.backfill.stamp || JSON.stringify(cur.refs) !== JSON.stringify(item.event.backfill.refs);
                });
                const obsoleteResurfaced = isGapSync
                    ? obsolete.some(id => {
                        const prev = graph.events.get(id)?.backfill;
                        if (!prev || prev.sourceDeleted === true) return false;
                        const liveStamp = verifiedBookStamps?.get(id);
                        return Boolean(liveStamp && liveStamp === prev.stamp);
                    })
                    : obsolete.some(id => verifiedByKey.has(id));
                if (refMismatch || obsoleteResurfaced) throw Error('来源已变化，请重新回填');
                staged.rebuildDerivedIndexes();
                if (isGapSync) {
                    const touchedFloors = new Set(decoded.flatMap(d => (d.event.backfill?.refs || []).map(r => r[0])));
                    const scopedVerified = verified.filter(s => s.refs.some(([fl]) => touchedFloors.has(fl)));
                    updateCoverage(staged, scopedVerified);
                } else {
                    updateCoverage(staged, verified);
                }
                const data = staged.serialize({ binaryEmbeddings: true });
                await persistSerializedData(chatId, data);
                if (getContext()?.chatId === chatId && activeGraphChatId === chatId) graph.deserialize(data);
                completed += decoded.length;
                if (mounted) updateStatus();
            });
            await syncGhostHiddenFloors(getContext());
        }
        const finalSkipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
        const finalSkipSuffix = finalSkipSummary ? `（跳过：${finalSkipSummary}）` : '';
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复' + (finalSkipSummary ? ` · ${finalSkipSummary}` : ''));
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: `老存档回填已停止（${mode}）`,
                summary: `已保存 ${completed} 个来源${skippedRefusedCount ? ` · 跳过拒答 ${skippedRefusedCount} 条` : ''}${finalSkipSuffix}`,
                stats: { mode, completed, skippedRefusedCount, aborted: true }
            });
            return { succeeded: false, aborted: true, completed };
        } else if (skippedRefusedCount > 0) {
            setProgress(`回填完成；处理 ${completed} 个来源（已跳过 ${skippedRefusedCount} 条拒答来源${finalSkipSummary ? `，${finalSkipSummary}` : ''}）`);
        } else {
            setProgress('回填完成；处理 ' + completed + ' 个来源' + finalSkipSuffix);
        }
        if (completed > 0 || skippedRefusedCount > 0) {
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: `老存档回填完成（${mode}）`,
                summary: `处理 ${completed} 个来源${skippedRefusedCount ? ` · 跳过拒答 ${skippedRefusedCount} 条` : ''}${finalSkipSuffix}`,
                stats: { mode, completed, skippedRefusedCount, aborted: false }
            });
        }
        // #14: 仅在完整跑完归档同步且未中途停止/报错/遗留未补齐缺口时清除待同步提醒
        if (pendingTransamSync?.chatId === chatId && skippedRefusedCount === 0 && (!isGapSync || lastPlannedCount === 0)) {
            pendingTransamSync = null;
        }
        return { succeeded: true, aborted: false, completed, remainingSources: isGapSync ? lastPlannedCount : 0 };
    } catch (e) {
        if (job.stop && e?.name === 'AbortError') {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            return { succeeded: false, aborted: true, completed };
        }
        const msg = e?.message || String(e);
        setProgress('回填暂停：' + msg);
        toast('记忆提取失败：' + msg, 'error');
        console.error(MODULE, '长聊天回填失败:', e);
        throw e;
    } finally {
        if (backfillJob === job) backfillJob = null;
        syncHaroBridgeState();
        refreshMemoryPanel();
        syncHaroFab();
    }
}

async function startNpcRepair(npcId, mode='smart') {
    if (backfillJob) throw Error('请先结束当前记忆任务');
    const ctx=getContext(), chatId=ctx?.chatId;
    const target=graph.resolveNpcId(npcId);
    if(!chatId||chatId!==activeGraphChatId||!Array.isArray(ctx.chat)||!graph.npcs.has(target)) throw Error('请先打开聊天并选择人物');
    if(!['smart','full'].includes(mode)) throw Error('无效补缺范围');
    if (detectTransAmPresence(ctx, globalThis).busy) throw Error('三红大总结正在运行，请稍后再执行单人物补缺');
    const controller=typeof AbortController==='function'?new AbortController():null;
    const job=backfillJob={chatId,stop:false,controller,npcId:target,kind:'npcRepair'};
    syncHaroBridgeState();
    const bookName=summaryBook(ctx), settings=getSettings(), filter=currentStoryFilter(settings);
    const config={...settings.summaryApi};
    const active=()=>backfillJob===job&&!job.stop&&currentChatId()===chatId&&activeGraphChatId===chatId;
    const progress=message=>{if(backfillJob===job&&currentChatId()===chatId)setMemoryProgress(message);};
    const total={added:0,reused:0,duplicates:0,rejected:0,scanned:0,sources:0};
    async function readSources() {
        const live=getContext();
        if(!active()||summaryBook(live)!==bookName) throw Error('聊天或总结书已切换');
        const book=bookName?await live.loadWorldInfo(bookName):null;
        if(!active()) throw Error('补缺已停止或聊天已切换');
        if(bookName&&!book)throw Error('无法读取当前聊天总结书');
        return planSources(getContext(),bookName,book,false,{tailReserve:0,storyFilter:filter,rawFirst:true});
    }
    try {
        progress('正在寻找「'+target+'」的历史记忆来源…');
        const all=await readSources();
        const sources=chooseNpcRepairSources(all,graph,target,mode);
        total.sources=sources.length;
        if(!sources.length) {
            progress('「'+target+'」未找到候选来源；可尝试完整扫描或补充人物别名');
            return total;
        }
        for(let offset=0;offset<sources.length&&active();) {
            const batch=[sources[offset++]];
            if(offset<sources.length&&batch[0].text.length+sources[offset].text.length<=7000)batch.push(sources[offset++]);
            progress('「'+target+'」智能补缺 '+total.scanned+'/'+sources.length+' · 新增 '+total.added+' · 补授 '+total.reused);
            const taInfo = detectTransAmPresence(ctx, globalThis);
            const sys=buildBackfillSystemPrompt(npcRepairRules,{mode:config.mode,customSystemPrefix:config.customSystemPrefix});
            const legacyKernelHeader = taInfo.kernelDetected && !taInfo.patched && (config.mode === 'tavern' || config.mode === 'profile');
            const raw=await generateSummary(config,{systemPrompt:sys,prompt:buildNpcRepairPrompt(graph,target,batch,{legacyKernelHeader}),signal:controller?.signal,timeoutMs:300000},ctx);
            if(!active())break;
            const decoded=decodeNpcRepair(raw,batch,graph.npcs.get(target));
            const applied=await enqueueGraphWrite(chatId,async()=>{
                if(!active())return false;
                const latest=await readSources();
                const latestByKey=new Map(latest.map(s=>[s.key,s]));
                // #4: 补缺同样校验 stamp 与当前楼层 refs 一致
                if(batch.some(s=>{const cur=latestByKey.get(s.key);return !cur||cur.stamp!==s.stamp||JSON.stringify(cur.refs)!==JSON.stringify(s.refs);}))throw Error('剧情来源已编辑、删楼或换页，请重新补缺');
                if(!active())return false;
                const staged=new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({binaryEmbeddings:true}));
                const res=await applyNpcRepair(staged,target,decoded);
                if(!active())return false;
                if(res.added||res.reused){
                    const data=staged.serialize({binaryEmbeddings:true});
                    if(!await persistSerializedData(chatId,data))throw Error('补缺保存失败');
                    if(currentChatId()===chatId&&activeGraphChatId===chatId)graph.deserialize(data);
                }
                return res;
            });
            if(!applied)break;
            for(const key of ['added','reused','duplicates','rejected'])total[key]+=applied[key];
            total.scanned+=batch.length;
            if(active()&&mounted)updateStatus();
        }
        progress('「'+target+'」'+(job.stop?'已停止':'补缺完成')+' · 扫描 '+total.scanned+'/'+total.sources+' · 新增 '+total.added+' · 补授 '+total.reused+' · 跳过重复 '+total.duplicates+' · 依据不足 '+total.rejected);
        if (total.scanned > 0) {
            recordMemoryOp(chatId, {
                opType: 'npc_repair',
                title: `单人物补缺 · ${target}${job.stop ? '（已停止）' : ''}`,
                summary: `扫描 ${total.scanned}/${total.sources} 来源 · 新增 ${total.added} · 补授 ${total.reused} · 跳过重复 ${total.duplicates}`,
                stats: { ...total, target, mode }
            });
        }
        return total;
    }catch(err){
        if(job.stop||!active()) {
            progress('「'+target+'」补缺已停止 · 已保存 '+(total.added+total.reused)+' 条');
            return total;
        }
        progress('「'+target+'」补缺暂停：'+(err?.message||String(err))+' · 已保存 '+(total.added+total.reused)+' 条');
        throw err;
    }finally{
        if(backfillJob===job)backfillJob=null;
        syncHaroBridgeState();
        refreshMemoryPanel();syncHaroFab();
    }
}

async function reindexVectors() {
    const chatId = getContext()?.chatId;
    if (!chatId || chatId !== activeGraphChatId || backfillJob) return;
    const space = embedder.spaceId;
    if (!space) { setMemoryProgress('先在向量 API 中选择连接并保存'); return; }
    const pending = [...graph.facts.values()].filter(f => !f.embedding?.length || f.embeddingSpace !== space);
    if (!pending.length) { setMemoryProgress('当前聊天没有需要补向量的事实'); return; }
    const job = backfillJob = { chatId, stop: false };
    const active = () => backfillJob === job && !job.stop && getContext()?.chatId === chatId && embedder.spaceId === space;
    let done = 0;
    try {
        for (let start = 0; start < pending.length && active(); start += 12) {
            const batch = pending.slice(start, start + 12);
            setMemoryProgress(`补向量 · 已保存 ${done}/${pending.length}，正在批量处理 ${start + 1}-${start + batch.length}/${pending.length}`);
            const batchVectors = await embedder.embedTexts(batch.map(f => f.content), { strict: true, batchSize: 12 });
            if (!active()) break;
            const vectors = new Map();
            for (let i = 0; i < batch.length; i++) {
                if (batchVectors[i]) vectors.set(batch[i].id, batchVectors[i]);
            }
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const data = graph.serialize({ binaryEmbeddings: true });
                const facts = new Map(data.facts);
                let added = 0;
                for (const f of batch) {
                    const record = facts.get(f.id);
                    if (!record || record.content !== f.content) continue;
                    record.embedding = vectors.get(f.id);
                    record.embeddingSpace = space;
                    added++;
                }
                if (!added) return;
                await persistSerializedData(chatId, data, { syncBackend: false });
                if (activeGraphChatId === chatId && getContext()?.chatId === chatId) graph.deserialize(data);
                done += added;
            });
        }
        if (backfillJob === job && embedder.enabled) {
            await enqueueGraphWrite(chatId, async () => {
                if (typeof graph.ensureDistortedEmbeddings === 'function') {
                    const distAdded = await graph.ensureDistortedEmbeddings();
                    if (distAdded > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                }
            });
        }
        if (backfillJob === job) {
            setMemoryProgress(`${job.stop ? '已停止' : '补向量完成'} · 已保存 ${done} 条`);
            if (done > 0) {
                recordMemoryOp(chatId, {
                    opType: 'reindex',
                    title: job.stop ? '补向量已停止' : '补向量完成',
                    summary: `已更新 ${done} 条事实的向量索引`,
                    stats: { done, aborted: Boolean(job.stop) }
                });
            }
        }
    } catch (err) {
        if (backfillJob === job) setMemoryProgress('补向量暂停 · ' + err.message);
    } finally {
        if (backfillJob === job) backfillJob = null;
        syncHaroBridgeState();
        refreshMemoryPanel();
        syncHaroFab();
    }
}

/* ---------------------------- 聊天同步 ---------------------------- */
async function persistSerializedData(chatId, serialized, { syncBackend = true, preserveMeta = false } = {}) {
    if (!chatId) return false;
    const ctx = getContext();
    const hasMetaContext = Boolean(ctx?.chatMetadata && ctx.chatId === chatId);

    const write = activeWriteContext?.chatId === chatId ? activeWriteContext : null;
    let revision = write?.revision ?? activeGraphRevision ?? 0;
    let updatedAt = write?.updatedAt ?? activeGraphUpdatedAt ?? 0;
    if (syncBackend && !preserveMeta) { revision = Math.max(revision, 0) + 1; updatedAt = Date.now(); }
    if (write) Object.assign(write, { revision, updatedAt });
    if (ctx?.chatId === chatId) { activeGraphRevision = revision; activeGraphUpdatedAt = updatedAt; }

    let uid = write?.uid || '';
    let uidCreated = false;
    if (hasMetaContext) {
        uid = ctx.chatMetadata.epistemic_graph_uid || uid;
        if (!uid) {
            uid = generateGraphUid();
            ctx.chatMetadata.epistemic_graph_uid = uid;
            uidCreated = true;
        }
    }

    if (write) write.uid = uid;
    const localPayload = {
        ...serialized,
        _syncMeta: { uid, revision, updatedAt }
    };

    if (uid && typeof storage.saveGraphWithUid === 'function') {
        await storage.saveGraphWithUid(chatId, uid, localPayload);
    } else {
        await storage.saveGraph(chatId, localPayload);
    }

    const liveCtx = getContext();
    const isSameLiveChat = Boolean(liveCtx?.chatId === chatId && liveCtx?.chatMetadata);
    if (syncBackend && isSameLiveChat) {
        const built = await buildBackendBackupEnvelopeAsync(serialized, { uid, ownerChatId: chatId, revision, updatedAt });
        if (currentChatId() !== chatId) return true;
        if (!built.ok) {
            if (getContext()?.chatId === chatId) {
                backendSyncStatus = 'too_large';
                backendSyncBytes = built.bytes || 0;
                backendSyncError = `超过后端快照上限 (${Math.round((built.bytes || 0) / 1024)} KB)`;
            }
            console.warn(MODULE, '轻量图谱备份超过 4MB 上限，已跳过后端同步，仅保留本地 IndexedDB:', built);
            if (uidCreated) {
                try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
            }
        } else {
            liveCtx.chatMetadata[BACKEND_BACKUP_KEY] = built.envelope;
            if (getContext()?.chatId === chatId) {
                backendSyncBytes = built.bytes;
                backendSyncStatus = 'pending';
                backendSyncError = '';
            }
            try {
                if (typeof liveCtx.saveMetadata === 'function') {
                    await liveCtx.saveMetadata();
                } else if (typeof liveCtx.saveChat === 'function') {
                    await liveCtx.saveChat();
                } else if (typeof liveCtx.saveMetadataDebounced === 'function') {
                    liveCtx.saveMetadataDebounced();
                    return true; // queued, not a confirmed disk write
                } else {
                    throw new Error('宿主未提供可用的聊天元数据保存方法');
                }
                if (getContext()?.chatId === chatId) {
                    backendSyncStatus = 'synced';
                    backendSyncError = '';
                }
            } catch (err) {
                if (getContext()?.chatId === chatId) {
                    backendSyncStatus = 'error';
                    backendSyncError = err?.message || String(err);
                }
                console.warn(MODULE, '同步图谱到酒馆后端失败（已保留本地 IndexedDB）:', err);
            }
        }
    } else if (uidCreated && isSameLiveChat) {
        try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
    }

    return true;
}

async function persistCurrentGraph(targetChatId = currentChatId(), options = {}) {
    // An already-running source-chat write may finish after a chat switch;
    // CHAT_CHANGED waits for the queue before loading the next graph.
    if (!targetChatId || (currentChatId() !== targetChatId && activeWriteContext?.chatId !== targetChatId)) return false;
    return persistSerializedData(targetChatId, graph.serialize({ binaryEmbeddings: true }), options);
}

function scheduleLegacyProbeIfNeeded(chatId) {
    if (!chatId || !embedder.enabled || probedChatIds.has(chatId)) return;
    const legacy = graph.getLegacyUnboundVectors();
    if (!legacy.length) return;
    probedChatIds.add(chatId);
    (async () => {
        try {
            lastProbeStatus = 'probing';
            const samples = legacy.slice(0, 3).map(v => ({ text: v.content, embedding: v.embedding }));
            const res = await embedder.probeLegacySpace(samples);
            if (res?.status === 'matched' && res.spaceId) {
                await enqueueGraphWrite(chatId, async () => {
                    const bound = graph.bindLegacyEmbeddingSpace(res.spaceId);
                    if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                    lastProbeStatus = `matched (${bound})`;
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            } else {
                lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
                refreshMemoryPanel();
            }
        } catch (err) {
            lastProbeStatus = 'error';
            log('旧向量探针失败:', err);
        }
    })();
}

let syncInFlight = null;

async function syncCurrentChatGraphImpl(chatId) {
    const context = getContext();
    if (!context || context.chatId !== chatId) return false;

    let metaRes = null;
    let legacyData = null;

    if (context.chatMetadata && typeof storage.loadGraphByMeta === 'function') {
        const uid = context.chatMetadata.epistemic_graph_uid || null;
        const mainChatId = context.chatMetadata.main_chat || null;
        metaRes = await storage.loadGraphByMeta(chatId, { uid, mainChatId });
        if (getContext()?.chatId !== chatId) return false;
    } else {
        legacyData = await storage.loadGraph(chatId);
        if (getContext()?.chatId !== chatId) return false;
    }

    const liveContext = getContext();
    if (!liveContext || liveContext.chatId !== chatId) return false;

    const storedBackendEnvelope = liveContext.chatMetadata?.[BACKEND_BACKUP_KEY] || null;
    let backendEnvelope;
    try { backendEnvelope = await decodeBackendBackupEnvelope(storedBackendEnvelope); }
    catch (err) {
        if (currentChatId() === chatId) { backendSyncStatus = 'error'; backendSyncError = '后端快照读取失败：'+(err?.message||String(err)); toast(backendSyncError, 'error'); }
        return false; // Never overwrite an unreadable newer backup with stale/empty data.
    }
    if (currentChatId() !== chatId) return false;
    const localRecord = metaRes || (legacyData ? { graph: legacyData } : null);
    const isBackendBranch = Boolean(
        liveContext.chatMetadata?.main_chat &&
        backendEnvelope?.schema === 1 &&
        !metaRes &&
        (!backendEnvelope.ownerChatId || backendEnvelope.ownerChatId !== chatId)
    );

    if (metaRes?.needsBranchClone || isBackendBranch) {
        const resolvedBranch = resolveBestGraphSnapshot(metaRes, backendEnvelope);
        graph.deserialize(resolvedBranch.data || metaRes?.graph);
        graph.truncateFromFloor(liveContext.chat?.length || 0);
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        const newUid = generateGraphUid();
        liveContext.chatMetadata.epistemic_graph_uid = newUid;
        activeGraphRevision = Math.max(resolvedBranch.revision || 0, 0) + 1;
        activeGraphUpdatedAt = Date.now();
        await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: true });
        activeGraphChatId = chatId;
        initFloorSwipeMap(liveContext.chat);
        updateStatus();
        scheduleLegacyProbeIfNeeded(chatId);
        return true;
    }

    const resolved = resolveBestGraphSnapshot(localRecord, backendEnvelope);
    if (resolved.source !== 'none' && resolved.data) {
        graph.deserialize(resolved.data);
        activeGraphRevision = resolved.revision || 0;
        activeGraphUpdatedAt = resolved.updatedAt || 0;
        if (liveContext.chatMetadata && !liveContext.chatMetadata.epistemic_graph_uid && metaRes?.uid) {
            liveContext.chatMetadata.epistemic_graph_uid = metaRes.uid;
        }
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        log('载入图谱', chatId, 'source=', resolved.source, 'rev=', activeGraphRevision, 'Facts=', graph.facts.size);

        if (resolved.needBackendSave || metaRes?.renamedFrom || metaRes?.legacyKey) {
            await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: activeGraphRevision > 0 });
        } else if (resolved.needLocalSave) {
            await persistCurrentGraph(chatId, { syncBackend: false, preserveMeta: true });
            if (backendEnvelope?.schema === 1) {
                backendSyncStatus = 'synced';
                backendSyncBytes = utf8ByteLength(JSON.stringify(storedBackendEnvelope));
                backendSyncError = '';
            }
        } else if (backendEnvelope?.schema === 1) {
            backendSyncStatus = 'synced';
            backendSyncBytes = utf8ByteLength(JSON.stringify(storedBackendEnvelope));
            backendSyncError = '';
        }
    } else {
        graph.deserialize({});
        activeGraphRevision = 0;
        activeGraphUpdatedAt = 0;
        backendSyncStatus = 'idle';
        backendSyncBytes = 0;
        backendSyncError = '';
        if (Array.isArray(liveContext.chat) && liveContext.chat.length > 0) {
            graph.ensureBaselineTimeAnchor(liveContext.chat);
        }
        if (getSettings().autoSeed) {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        }
    }
    activeGraphChatId = chatId;
    initFloorSwipeMap(liveContext.chat);
    updateStatus();
    scheduleLegacyProbeIfNeeded(chatId);
    return true;
}

async function syncCurrentChatGraph() {
    const context = getContext();
    const chatId = context?.chatId;
    if (!chatId) { updateStatus('未打开聊天'); return false; }

    if (syncInFlight && syncInFlight.chatId === chatId) {
        return syncInFlight.promise;
    }

    const prev = syncInFlight?.promise;
    const task = (async () => {
        if (prev) {
            try { await prev; } catch { /* ignore */ }
            if (getContext()?.chatId !== chatId) return false;
        }
        return await syncCurrentChatGraphImpl(chatId);
    })();

    const entry = { chatId, promise: task };
    syncInFlight = entry;
    try {
        return await task;
    } finally {
        if (syncInFlight === entry) syncInFlight = null;
    }
}

async function ensureChatGraphSynced(expectedChatId = currentChatId()) {
    if (!expectedChatId) return false;
    if (activeGraphChatId === expectedChatId && currentChatId() === expectedChatId) return true;
    await writeQueue;
    if (currentChatId() !== expectedChatId) return false;
    if (activeGraphChatId !== expectedChatId) {
        await syncCurrentChatGraph();
    }
    return currentChatId() === expectedChatId && activeGraphChatId === expectedChatId;
}

/* ---------------------------- 建图规则 ---------------------------- */
const GRAPH_RULES_TEXT = `[EPISTEMIC GRAPH DELTA]
After the narrative prose, append exactly one machine-readable block. Emit it verbatim; it is stripped from display and consumed by the memory plugin.
Write fact content, entities, and keywords in the story's primary language.

<ta_graph_delta>
{"present":["<characters physically present in this scene>"],
 "trackedNpcs":["<significant named or recurring identifiable characters newly appearing or mentioned this turn; not incidental extras>"],
 "userPresent":["<characters who directly heard the user's preceding message, optional>"],
 "storyTime":"<concrete story time (e.g. 第1天·夜晚 / 2026年5月3日 21:30)>",
 "location":"<place>",
 "facts":[{"id":"fact_<n>","storyTime":"<optional per-fact story time if flashback/time-skip>","content":"<one concrete sentence of what objectively happened>",
           "entities":["<character|object|place>"],"keywords":["<retrieval keywords>"],
           "isSecret":<true|false>,"anchor":"<3-6 char exact phrase from prose, optional for sensitive facts>",
           "supersedesFactId":"<id or shortId (e.g. f1) of the fact this new one replaces, or null>"}],
 "grants":[{"npcId":"<character>","factId":"fact_<n>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE",
            "sourceNpc":"<who told them, null if direct>","confidence":<0-1>}]}
</ta_graph_delta>

Rules:
1. facts = only events that actually happened this turn. Never invent them. Always fill concrete "storyTime" with an explicit day count or date (e.g. "第1天·雨夜" -> "第2天·清晨" or "2026年5月3日·夜", never just "晚上" or "第X楼"); if the opening turn did not specify a date or time of day, establish a clear baseline anchor on turn 1 (e.g. 第1天·开场 or 第1天·雨夜) and advance it chronologically without going backwards (unless an explicit flashback).
2. grants = only characters who could actually know that fact. An absent character gets no grant. Unvoiced user thoughts, motives, plans, memories, or internal monologue in player messages are 0% visible to all NPCs and must NEVER be recorded as known facts or granted to any character unless explicitly spoken aloud or revealed through an established card ability. Keep physical presence separate from memory registration: trackedNpcs includes plot-relevant named/recurring characters even if they gain no facts this turn, including important off-screen mentions. Incidental unnamed passersby, generic guards, waiters and crowds may be in present or facts but should not become memory owners or receive grants unless individually significant and consistently identifiable. Never invent a name; use an established unique title for a genuinely important unnamed character.
3. Partial disclosure: if A tells B only part of the truth, grant B the fact with "distortedContent" set to exactly what B heard.
4. A fact that replaces an earlier state (item moved, person killed, promise broken) must set supersedesFactId (you may reference existing facts by shortId like "f1").
5. Off-screen knowledge propagation (supports shortId like "f1"):
<graph_op>{"type":"TELL","from":"<speaker>","to":"<listener>","factId":"<fact id or shortId>","text":"<what was actually said>","isFalseRumor":<true|false>}</graph_op>
6. For any setting, split a plainly perceptible cue from its interpretation. On a fact, mark easy-to-miss cues with "subtle":true and set "requiresAbilities" to the exact established ability names needed to perceive or interpret it. Ordinary observations need no ability. Names are story-specific. Never invent a skill or grant everyone a detail just because they share a scene.
7. For a subtle or skilled direct observation, include "noticedCue" on the grant: the concrete opportunity, access and attention during this scene. For INFERRED, list the IDs (or shortIds like "f1") of clues already known to that character in "basisFactIds". Keep uncertain interpretations as guesses in prose. Mere presence, profession, a narrator's statement or the correct answer itself cannot supply a premise. Grant testimony separately as what the listener heard.
8. If nothing graph-worthy happened, still emit the block with empty arrays.
9. Optional fact metadata: narrative={"key":"stable plot thread identifier","status":"open|resolved","importance":1} only for an actually established unresolved clue/promise or its actual resolution; state={"entity":"name","field":"location|condition|relationship|other","value":"explicit current value"} only for established changes. Use supersedesFactId for replaced states; never add hypothetical future outcomes.`;

function buildGraphRulesText(settings = getSettings()) {
    return `${GRAPH_RULES_TEXT}\n\n${describeAssistantStoryBody(currentStoryFilter(settings))}`;
}

function setDomMessageGhost(floor, hidden) {
    if (typeof jQuery === 'undefined') return;
    const $mes = jQuery(`.mes[mesid="${floor}"]`);
    if ($mes?.length) {
        $mes.attr('is_system', String(Boolean(hidden)));
    }
}

async function syncGhostHiddenFloors(ctx = getContext(), { save = true } = {}) {
    const s = getSettings();
    if (!s.enabled || !s.autoHideCoveredFloors || transamWindowCoordinated(ctx,s)) return [];
    if (!ctx?.chatId || ctx.chatId !== activeGraphChatId || !Array.isArray(ctx.chat)) return [];
    const targets = computeSteppedHideTargets(ctx.chat, graph, {
        recentWindow: s.recentWindowSize,
        steppedWindow: Boolean(s.steppedWindow),
        stepSize: 6
    });
    const applied = applyGhostHideToFloors(ctx.chat, targets, { updateDom: setDomMessageGhost });
    if (applied.length) {
        if (save && typeof ctx.saveChat === 'function') {
            try { await ctx.saveChat(); } catch (err) { log('保存小幽灵隐藏状态失败:', err); }
        }
        if (mounted && currentChatId() === ctx.chatId) updateStatus();
    }
    return applied;
}

async function restoreUncoveredGhostFloors(ctx, candidateFloors = null) {
    if (!Array.isArray(ctx?.chat) || (ctx.chatId && currentChatId() !== ctx.chatId)) return [];
    const toRestore = [];
    if (Array.isArray(candidateFloors)) {
        for (const idx of candidateFloors) {
            const msg = ctx.chat[idx];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(idx, msg, ctx.chat)) {
                toRestore.push(idx);
            }
        }
    } else {
        for (let i = 0; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(i, msg, ctx.chat)) {
                toRestore.push(i);
            }
        }
    }
    if (!toRestore.length) return [];
    const restored = restoreGhostHiddenFloors(ctx.chat, { floorIndices: toRestore, updateDom: setDomMessageGhost });
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复小幽灵状态失败:', err); }
    }
    return restored;
}

async function restorePluginHiddenFloors() {
    const ctx = getContext();
    if (!ctx?.chatId || !Array.isArray(ctx.chat)) {
        return { restoredCount: 0, restored: [], autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors), message: '请先打开聊天' };
    }
    const restored = restoreGhostHiddenFloors(ctx.chat, { updateDom: setDomMessageGhost });
    const s = getSettings();
    s.autoHideCoveredFloors = false;
    if (typeof saveSettings === 'function') {
        try { await saveSettings(); } catch { persistSettings(); }
    } else {
        persistSettings();
    }
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复楼层失败:', err); }
    }
    if (typeof jQuery !== 'undefined' && jQuery('#eg_auto_hide')?.length) {
        jQuery('#eg_auto_hide').prop('checked', false);
    }
    if (mounted && currentChatId() === ctx.chatId) updateStatus();
    else refreshMemoryPanel();
    const message = restored.length
        ? `已恢复 ${restored.length} 楼为可见，并已暂停自动隐藏（随时可在设置中重新开启）`
        : '当前没有由本插件隐藏的楼层，已暂停自动隐藏（随时可在设置中重新开启）';
    toast(message, 'info');
    return { restoredCount: restored.length, restored, autoHideCoveredFloors: false, message };
}

function syncHaroBridgeState() {
    const ctx = getContext() || {};
    const s = getSettings();
    const taPresenceForBridge = detectTransAmPresence(ctx, globalThis);
    const status = {
        enabled: s.enabled !== false,
        busy: Boolean(backfillJob),
        chatId: currentChatId(),
        activeNpc: resolveActiveNpc(),
        factCount: graph.facts.size,
        npcCount: graph.npcs.size,
        coveredFloorCount: graph.coveredFloors.size,
        pendingSync: pendingTransamSync?.chatId === currentChatId() ? pendingTransamSync : null,
        // 第二轮#20: 仅在检测到三红时统计阻塞楼层
        blockingHiddenCount: (taPresenceForBridge.detected && !taPresenceForBridge.patched) ? findHaroHiddenBlockingTransAm(ctx.chat).length : 0,
        invalidatedCount: invalidatedTransamBatches.filter(b => b.chatId === currentChatId()).length
    };
    publishHaroBridge({
        ...status,
        status: () => ({ ...status }),
        openCenter: (tab) => {
            try { openMemoryCenter?.(tab); } catch { /* ignore */ }
        },
        syncTransam: () => wandActions.syncTransam(),
        inspectTransam: () => wandActions.inspectTransam()
    }, globalThis);
    dispatchBridgeEvent('haro:status', status, globalThis);
    return status;
}

/* ---------------------------- 面板 -------------------------------- */
function buildInspectorState() {
    const ctx = getContext() || {};
    const rawChat = ctx.chat;
    const { pluginHidden, totalHidden } = countGhostHiddenFloors(rawChat);
    const taPresence = detectTransAmPresence(ctx, globalThis);
    const blockingHiddenFloors = taPresence.detected ? findHaroHiddenBlockingTransAm(rawChat) : [];
    const blockingHiddenNeedsAction = Boolean(taPresence.detected && !taPresence.patched && blockingHiddenFloors.length > 0);
    const cid = currentChatId();
    const curPendingSync = pendingTransamSync?.chatId === cid ? pendingTransamSync : null;
    const curInvalidated = invalidatedTransamBatches.filter(b => b.chatId === cid);
    const curTokenBreakdown = lastTokenBreakdown?.chatId === cid ? lastTokenBreakdown : null;
    return {
        chatId: cid,
        activeSpeaker: resolveActiveNpc(),
        excludedNpcs: [...graph.excludedNpcs.values()].map(n=>({id:n.id,name:n.name})),
        npcs: Array.from(graph.npcs.values()).map(n => ({
            id: n.id,
            name: n.name,
            aliases: n.aliases || [],
            abilities: n.abilities || []
        })),
        factCount: graph.facts.size,
        eventCount: graph.events.size,
        legacyVectorCount: graph.getLegacyUnboundVectors().length,
        coveredFloorCount: graph.coveredFloors.size,
        pluginHiddenCount: pluginHidden,
        totalHiddenCount: totalHidden,
        autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors),
        transam: {
            detected: taPresence.detected,
            patched: taPresence.patched,
            kernelDetected: taPresence.kernelDetected,
            presetVersion: taPresence.presetVersion,
            activeTier: taPresence.activeTier,
            tierColor: taPresence.tierColor,
            mvuMode: taPresence.mvuMode || '',
            historyFloors: taPresence.historyFloors,
            modules: taPresence.modules,
            busy: taPresence.busy,
            book: summaryBook(ctx),
            coordinated: transamWindowCoordinated(ctx),
            blockingHiddenFloors,
            blockingHiddenNeedsAction,
            pendingSync: curPendingSync,
            invalidatedBatches: curInvalidated,
            report: transamReport?.chatId === cid ? transamReport : null
        },
        tokenBreakdown: curTokenBreakdown,
        backendSyncStatus,
        backendSyncBytes,
        backendSyncError,
        probeStatus: lastProbeStatus,
        timeAnchor: graph.timeAnchor ? { ...graph.timeAnchor } : null
    };
}

const wandActions = {
    getState() {
        const ctx = getContext();
        const s = getSettings();
        if (ctx?.chatId && activeGraphChatId !== ctx.chatId && !syncInFlight) {
            void ensureChatGraphSynced(ctx.chatId);
        }
        const hasChat = !!ctx?.chatId && ctx.chatId === activeGraphChatId;
        const manager = ctx?.ConnectionManagerRequestService;
        const profiles = manager && ctx.extensionSettings?.connectionManager?.profiles &&
            !ctx.extensionSettings.disabledExtensions?.includes('connection-manager')
            ? manager.getSupportedProfiles().map(({ id, name }) => ({ id, name })) : [];
        const space = embedder.spaceId;
        const skipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
        return {
            chatName: ctx?.chatId || '', hasChat, progress: memoryProgress,
            running: !!backfillJob, npcRepairTarget:backfillJob?.kind==='npcRepair'?backfillJob.npcId:'', mode: s.backfillMode, profiles,
            factCount: hasChat ? graph.facts.size : 0,
            vectorCount: hasChat && space ? [...graph.facts.values()].filter(f => f.embedding?.length && f.embeddingSpace === space).length : 0,
            summaryApi: { ...s.summaryApi }, vectorApi: { ...s.vectorApi },
            providerProfiles: (Array.isArray(s.providerProfiles) ? s.providerProfiles : []).map(({name,kind})=>({name,kind})),
            keyStatus: Object.fromEntries(['summary','vector'].map(kind=>{ const c=s[kind+'Api']; return [kind,c?.mode==='openai-compatible' ? (c.savedApiKey ? '已永久保存' : (getSessionApiKey(kind,c) ? '已保存（当前会话）' : (validVault(c.vault) ? '旧加密密钥，需解锁或重新输入' : '未保存密钥'))) : '由酒馆管理或未启用']; })),
            settings: { ...s },
            skipSummary,
            diagnostics: lastBackfillDiagnostics || null,
            summaryKey: s.summaryApi?.mode || 'tavern',
            vectorKey: s.vectorApi?.mode || 'disabled',
            transamSubApi: typeof readTransAmSummaryApiConfig === 'function' ? readTransAmSummaryApiConfig(globalThis) : null,
            recallJudge: {
                running: Boolean(recallJudgeJob),
                progress: recallJudgeJob?.progress || '',
                modelLabel: judgeModelLabel(s.summaryApi || { mode: 'tavern' }),
                isTavernMain: (s.summaryApi?.mode || 'tavern') === 'tavern',
                autoEnabled: Boolean(s.autoJudgeRecall)
            },
            inspector: hasChat ? Object.assign(buildInspectorState(), { skipSummary }) : {
                chatId: '', activeSpeaker: '', npcs: [], factCount: 0, eventCount: 0, legacyVectorCount: 0,
                coveredFloorCount: 0, pluginHiddenCount: 0, totalHiddenCount: 0,
                autoHideCoveredFloors: Boolean(s.autoHideCoveredFloors),
                backendSyncStatus: 'idle', backendSyncBytes: 0, backendSyncError: '',
                probeStatus: lastProbeStatus,
                skipSummary
            }
        };
    },
    async saveConfig(patch = {}) {
        const s = getSettings();
        const wasAutoHide = Boolean(s.autoHideCoveredFloors);
        const allowed = ['enabled', 'maskAbsentHistory', 'debugLog', 'speakerMode', 'activeSpeaker', 'recentWindowSize', 'topK', 'isolationMode', 'steppedWindow', 'maxPromptChars', 'hideUnresolvedLedger', 'transamWindowOwner', 'transamArchivePolicy', 'mergeAbsentPlaceholders', 'autoHideFabWithTransam', 'autoHideCoveredFloors', 'showHaroFab', 'skipRefusedSources', 'autoJudgeRecall', 'uiLayout', 'uiTheme', 'includeTags', 'includeRegex', 'excludeTags', 'excludeRegex', 'recallV2'];
        if (patch.enabled === false) {
            pendingRecallContext = null;
        }
        for (const key of allowed) {
            if (patch[key] !== undefined) {
                if(key==='transamWindowOwner'&&!['auto','haro'].includes(patch[key]))continue;
                if(key==='transamArchivePolicy'&&!['compatible','annotated','strict'].includes(patch[key]))continue;
                if(key==='uiLayout'&&!['compact','classic'].includes(patch[key]))continue;
                if(key==='uiTheme'&&!['auto','transam','haro-blue','haro-mint','sakura-glow','amber-gold','violet-nebula','cyan-mech','slate-minimal','paper-light'].includes(patch[key]))continue;
                if (key === 'recallV2') {
                    if (patch.recallV2 && typeof patch.recallV2 === 'object') {
                        const prev = s.recallV2 && typeof s.recallV2 === 'object' ? { ...s.recallV2 } : {};
                        for (const k of ['queryExpansion', 'mmr', 'strength', 'salience', 'episodes', 'episodeHeaders', 'theoryOfMind', 'episodeLlmSummary']) {
                            if (typeof patch.recallV2[k] === 'boolean') prev[k] = patch.recallV2[k];
                        }
                        s.recallV2 = prev;
                    }
                    continue;
                }
                s[key] = patch[key];
            }
        }
        if (typeof saveSettings === 'function') {
            try {
                await saveSettings();
            } catch {
                persistSettings();
            }
        } else {
            persistSettings();
        }
        if (typeof jQuery !== 'undefined' && jQuery('#eg_panel_root')?.length) {
            jQuery('#eg_enabled').prop('checked', Boolean(s.enabled));
            jQuery('#eg_mask').prop('checked', Boolean(s.maskAbsentHistory));
            jQuery('#eg_auto_hide').prop('checked', Boolean(s.autoHideCoveredFloors));
            jQuery('#eg_show_haro').prop('checked', s.showHaroFab !== false);
            jQuery('#eg_debug').prop('checked', Boolean(s.debugLog));
            jQuery('#eg_speaker_mode').val(s.speakerMode);
            jQuery('#eg_speaker').val(s.activeSpeaker).prop('hidden', s.speakerMode !== 'manual');
            jQuery('#eg_window').val(s.recentWindowSize);
            jQuery('#eg_topk').val(s.topK);
        }
        if (!wasAutoHide && s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        updateStatus();
        return { ...s };
    },
    async inspectTransam() {
        const ctx=getContext(), id=ctx?.chatId, name=summaryBook(ctx||{});
        if(!id||id!==activeGraphChatId)throw Error('当前聊天尚未载入');
        if(!name)throw Error('未发现当前聊天绑定的三红总结书');
        const book=await ctx.loadWorldInfo(name);
        if(!book||currentChatId()!==id||summaryBook(getContext()||{})!==name)throw Error('总结书不可用或聊天已切换');
        const report=inspectTransamArchive(ctx,name,book,graph,{requireKnowledge:true,storyFilter:currentStoryFilter(getSettings())});
        const audit=auditMemory(graph);
        report.graphAudit={totals:audit.totals,conflicts:audit.conflicts,duplicates:audit.duplicates};
        transamReport={...report,chatId:id}; refreshMemoryPanel(); return report;
    },
    async syncTransam() {
        if(backfillJob)throw Error('请先停止当前记忆任务');
        const ctx = getContext();
        if(!summaryBook(ctx||{}))throw Error('未发现三红总结书');
        if (detectTransAmPresence(ctx, globalThis).busy) {
            const report = await wandActions.inspectTransam();
            return { ...report, syncOutcome: 'busy', syncCompleted: 0 };
        }
        const beforeReport = await wandActions.inspectTransam();
        if (beforeReport.pending === 0 && beforeReport.stale === 0 && beforeReport.partial === 0 && beforeReport.units > 0) {
            if (pendingTransamSync?.chatId === currentChatId()) pendingTransamSync = null;
            syncHaroBridgeState();
            refreshMemoryPanel();
            syncHaroFab();
            return { ...beforeReport, syncOutcome: 'already_covered', syncCompleted: 0 };
        }
        const res = await startBackfill(typeof planTransamGapSources === 'function' ? 'transam_gaps' : 'book');
        const report = await wandActions.inspectTransam();
        if (res?.succeeded && report.pending === 0 && report.stale === 0 && report.partial === 0 && pendingTransamSync?.chatId === currentChatId()) {
            pendingTransamSync = null;
            syncHaroBridgeState();
            refreshMemoryPanel();
            syncHaroFab();
        }
        // 第二轮#15: 把真实回填执行结果透传给面板，区分完成、跳过（正忙）、已全覆盖与已停止
        const syncOutcome = res?.succeeded ? 'synced' : (res?.skippedBusy ? 'busy' : (res?.aborted ? 'aborted' : 'noop'));
        return { ...report, syncOutcome, syncCompleted: Number(res?.completed) || 0 };
    },
    dismissPendingSync() {
        pendingTransamSync = null;
        syncHaroBridgeState();
        refreshMemoryPanel();
        syncHaroFab();
        return true;
    },
    dismissInvalidatedBatches() {
        const cid = currentChatId();
        invalidatedTransamBatches = invalidatedTransamBatches.filter(b => b.chatId !== cid);
        syncHaroBridgeState();
        refreshMemoryPanel();
        return true;
    },
    async releaseBlockingHaroHiddenFloors() {
        const ctx = getContext();
        const rawChat = ctx?.chat;
        const floors = findHaroHiddenBlockingTransAm(rawChat);
        if (!floors.length) return { releasedCount: 0, message: '没有阻塞三红大总结的哈罗隐藏楼层。' };
        const released = restoreGhostHiddenFloors(rawChat, { floorIndices: floors, updateDom: setDomMessageGhost });
        if (released.length && typeof ctx?.saveChat === 'function') {
            await ctx.saveChat();
        }
        syncHaroBridgeState();
        recordMemoryOp(currentChatId(), {
            opType: 'release_ghost',
            title: '释放阻塞三红的隐藏楼层',
            summary: `已释放 ${released.length} 个哈罗小幽灵楼层`,
            stats: { releasedCount: released.length }
        });
        updateStatus();
        return { releasedCount: released.length, floors: released, message: `已释放 ${released.length} 个阻塞三红大总结的哈罗隐藏楼层。` };
    },
    inspectMatrix(limit = 40, { onlySecret = false } = {}) {
        const npcs = Array.from(graph.npcs.values()).map(n => ({ id: n.id, name: n.name || n.id }));
        // 第二轮#18: 先按 onlySecret 过滤再截断条数，避免被较新的公开事实挤掉旧秘密
        const allFacts = Array.from(graph.facts.values())
            .filter(f => !onlySecret || Boolean(f.isSecret))
            .sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)));
        const facts = allFacts
            .slice(0, Math.max(10, Number(limit) || 40))
            .map(f => {
                const ev = graph.events.get(f.eventId);
                const cells = {};
                for (const n of npcs) {
                    const edge = graph.knowledgeEdges.get(n.id)?.get(f.id);
                    if (edge) {
                        cells[n.id] = {
                            sourceType: edge.sourceType,
                            sourceNpc: edge.sourceNpc || null,
                            distorted: Boolean(edge.distortedContent),
                            distortedContent: edge.distortedContent || null,
                            learnedAtMsg: edge.learnedAtMsg
                        };
                    }
                }
                return {
                    factId: f.id,
                    shortId: f.shortId || f.id,
                    messageId: f.messageId,
                    storyTime: graph.normalizeStoryTime(f.timestamp),
                    content: f.content,
                    isSecret: Boolean(f.isSecret),
                    sourceDeleted: Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted),
                    cells
                };
            });
        return { chatId: currentChatId(), npcs, facts, totalFacts: allFacts.length };
    },
    inspectNpc(npcId) {
        const target = npcId || resolveActiveNpc() || graph.npcs.keys().next().value || '';
        if (!target) return { npcId: '', name: '', aliases: [], abilities: [], items: [], unauthorizedSecretCount: 0 };
        const resolved = graph.resolveNpcId(target);
        const npcObj = graph.npcs.get(resolved);
        const edges = graph.knowledgeEdges.get(resolved) || new Map();
        const items = [];
        for (const [fid, edge] of edges) {
            const fact = graph.facts.get(fid);
            if (!fact) continue;
            items.push({
                factId: fact.id,
                shortId: fact.shortId || fact.id,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                storyTime: graph.normalizeStoryTime(fact.timestamp),
                repairSource: graph.events.get(fact.eventId)?.npcRepair || null,
                content: fact.content,
                distortedContent: edge.distortedContent || null,
                isSecret: Boolean(fact.isSecret),
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc || null,
                learnedAtMsg: edge.learnedAtMsg,
                conflictRumor: edge.conflictRumor || null
            });
        }
        items.sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.learnedAtMsg - a.learnedAtMsg));
        let unauthorizedSecretCount = 0;
        for (const fact of graph.facts.values()) {
            if (!fact.isSecret) continue;
            const edge = edges.get(fact.id);
            if (!edge || edge.distortedContent || edge.learnedAtMsg > fact.messageId) unauthorizedSecretCount++;
        }
        const aliasInfo = typeof graph.inspectNpcAliases === 'function'
            ? graph.inspectNpcAliases(resolved)
            : { aliasMeta: [], aliasCandidates: [] };
        return {
            npcId: resolved,
            name: npcObj?.name || resolved,
            aliases: npcObj?.aliases || [],
            aliasMeta: aliasInfo.aliasMeta,
            aliasCandidates: aliasInfo.aliasCandidates,
            abilities: npcObj?.abilities || [],
            items,
            unauthorizedSecretCount
        };
    },
    async addNpc(name) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async()=>{
            const id=graph.addTrackedNpc(name);
            if (!id) throw Error('角色添加失败');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_add', title: `新增跟踪角色 · ${id}`, summary: `已登记角色「${id}」` });
            updateStatus();
            return id;
        });
    },
    async deleteNpc(npcId) {
        const chatId=currentChatId();
        if (!chatId || chatId!==activeGraphChatId || backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async()=>{
            const ok=graph.removeNpc(npcId);
            if(ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'npc_delete', title: `删除角色 · ${npcId}`, summary: `已移除角色「${npcId}」并加入排除自动登记名单` });
            }
            updateStatus();
            return ok;
        });
    },
    async saveNpcMeta(npcId, { aliases = [], abilities = [] } = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const resolved = graph.registerNpc(npcId, npcId, []);
            if (!resolved) return false;
            const npcObj = graph.npcs.get(resolved);
            if (npcObj) {
                npcObj.aliases = Array.isArray(aliases) ? [...new Set(aliases.map(a => String(a).trim()).filter(Boolean))] : [];
            }
            graph.setAbilities(resolved, Array.isArray(abilities) ? abilities : []);
            await persistCurrentGraph(chatId);
            updateStatus();
            return true;
        });
    },
    async acceptAliasCandidate(npcId, alias) {
        const chatId = currentChatId();
        if (!npcId || !alias || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        if (typeof graph.acceptAliasCandidate !== 'function') return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.acceptAliasCandidate(npcId, alias);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'npc_alias',
                    title: `采纳候选别名 · ${npcId}`,
                    summary: `已将「${alias}」采纳为角色「${npcId}」的正式别名`
                });
                updateStatus();
            }
            return ok;
        });
    },
    async rejectAliasCandidate(npcId, alias) {
        const chatId = currentChatId();
        if (!npcId || !alias || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        if (typeof graph.rejectAliasCandidate !== 'function') return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.rejectAliasCandidate(npcId, alias);
            if (ok) {
                await persistCurrentGraph(chatId);
                updateStatus();
            }
            return ok;
        });
    },
    async mergeNpcs(sourceNpcId, targetNpcId, { keepSourceAsAlias = true } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) throw Error('请先打开聊天并结束记忆任务');
        if (typeof graph.mergeNpcs !== 'function') throw Error('当前版本暂不支持合并角色');
        return enqueueGraphWrite(chatId, async () => {
            const res = graph.mergeNpcs(sourceNpcId, targetNpcId, { keepSourceAsAlias });
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, {
                opType: 'npc_merge',
                title: `合并角色 · ${res.mergedFrom} → ${res.mergedInto}`,
                summary: `已合并 ${res.movedEdges} 条认知边、${res.updatedEvents} 个事件${res.addedAlias ? `，并收编别名「${res.addedAlias}」` : ''}`
            });
            updateStatus();
            return res;
        });
    },
    async deleteFact(factId) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const targetFact = graph.resolveFactRef(factId);
            const ok = graph.removeFact(factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'fact_delete',
                    floor: Number.isInteger(targetFact?.messageId) ? targetFact.messageId : null,
                    title: `删除事实 · ${targetFact?.shortId || factId}`,
                    summary: targetFact?.content || `已删除事实 ${factId}`
                });
            }
            updateStatus();
            return ok;
        });
    },
    async revokeNpcFact(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const targetFact = graph.resolveFactRef(factId);
            const ok = graph.revokeKnowledge(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'fact_revoke',
                    floor: Number.isInteger(targetFact?.messageId) ? targetFact.messageId : null,
                    title: `角色忘却 · ${npcId}`,
                    summary: `已撤销「${npcId}」对事实 ${targetFact?.shortId || factId} 的知情权限${targetFact?.content ? `：${targetFact.content}` : ''}`
                });
            }
            updateStatus();
            return ok;
        });
    },
    async bindLegacyVectors({ force = false } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) {
            return { status: 'skipped', ok: false, noticeKind: 'muted', message: '当前状态无需认领旧向量。' };
        }
        if (!embedder.enabled) throw Error('请先配置并保存向量 API');
        if (force) {
            return enqueueGraphWrite(chatId, async () => {
                const bound = graph.bindLegacyEmbeddingSpace(embedder.spaceId);
                if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                lastProbeStatus = `forced (${bound})`;
                updateStatus();
                return {
                    status: 'matched',
                    ok: true,
                    noticeKind: 'ok',
                    bound,
                    message: bound > 0 ? `已强制沿用当前向量空间（认领 ${bound} 条）。` : '当前没有需要认领的旧向量。'
                };
            });
        }
        const legacy = graph.getLegacyUnboundVectors();
        if (!legacy.length) {
            return { status: 'skipped', ok: false, noticeKind: 'muted', message: '当前没有未绑定空间的旧向量。' };
        }
        const samples = legacy.slice(0, 3).map(v => ({ text: v.content, embedding: v.embedding }));
        const res = await embedder.probeLegacySpace(samples);
        if (res?.status === 'matched' && res.spaceId) {
            let bound = 0;
            await enqueueGraphWrite(chatId, async () => {
                bound = graph.bindLegacyEmbeddingSpace(res.spaceId);
                if (bound > 0) await persistCurrentGraph(chatId, { syncBackend: false });
                lastProbeStatus = `matched (${bound})`;
                updateStatus();
            });
            return { ...res, ok: true, noticeKind: 'ok', bound, message: `探针匹配成功，已认领 ${bound} 条旧向量。` };
        }
        lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
        refreshMemoryPanel();
        if (res?.status === 'mismatch') {
            return {
                ...res,
                ok: false,
                noticeKind: 'warn',
                message: `旧向量与当前向量空间不匹配（${res.reason || '相似度不足'}），请点击「为旧记忆补齐向量」重新生成。`
            };
        }
        if (res?.status === 'error') {
            return {
                ...res,
                ok: false,
                noticeKind: 'error',
                message: `旧向量探针校验失败：${res.reason || '请求异常'}`
            };
        }
        return { ...(res || { status: 'skipped' }), ok: false, noticeKind: 'muted', message: '未执行旧向量认领。' };
    },
    auditMemory() {
        if (!currentChatId() || currentChatId() !== activeGraphChatId) throw Error('当前聊天图谱尚未载入');
        return auditMemory(graph);
    },
    exportGraphFile({ includeEmbeddings = false } = {}) {
        const chatId = currentChatId() || 'epistemic-graph';
        return {
            filename: `${chatId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`,
            json: exportGraphJson({ includeEmbeddings })
        };
    },
    async importGraphFile(jsonText) {
        if (backfillJob) throw Error('回填期间不能导入图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        const text = String(jsonText || '').trim();
        if (!text) throw Error('导入内容为空');
        const res = await enqueueGraphWrite(chatId, async () => {
            const before = JSON.parse(JSON.stringify(graph.serialize()));
            try {
                const imported = await importGraphJson(text, graph);
                if (!await persistCurrentGraph(chatId)) throw Error('当前聊天已切换，导入未保存');
                return imported;
            } catch (err) {
                graph.deserialize(before);
                throw err;
            }
        });
        if (!res) throw Error('当前聊天已切换，导入已取消');
        recordMemoryOp(chatId, {
            opType: 'import',
            title: '导入记忆图谱',
            summary: `导入 ${res.npcs || 0} 位角色 / ${res.events || 0} 个事件 / ${res.facts || 0} 条事实 / ${res.edges || 0} 条认知边`,
            stats: { npcs: res.npcs || 0, events: res.events || 0, facts: res.facts || 0, edges: res.edges || 0 }
        });
        updateStatus();
        return res;
    },
    async clearGraph() {
        if (backfillJob) throw Error('回填期间不能清空图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) throw Error('请先打开聊天');
        let clearedFacts = 0;
        await enqueueGraphWrite(chatId, async () => {
            clearedFacts = graph.facts.size;
            graph.deserialize({});
            await persistCurrentGraph(chatId);
            const ctx = getContext();
            if (Array.isArray(ctx?.chat)) {
                const restored = restoreGhostHiddenFloors(ctx.chat, { updateDom: setDomMessageGhost });
                if (restored.length && typeof ctx.saveChat === 'function') {
                    try { await ctx.saveChat(); } catch (err) { log('清空图谱后保存恢复楼层失败:', err); }
                }
            }
        });
        recordMemoryOp(chatId, {
            opType: 'clear',
            title: '清空当前聊天图谱',
            summary: `已清空 ${clearedFacts} 条记忆并恢复插件隐藏楼层`,
            stats: { clearedFacts }
        });
        updateStatus();
        return true;
    },
    unhidePluginFloors: restorePluginHiddenFloors,
    onPanelStateChange: () => syncHaroFab(),
    async saveApis({ summary, vector, onlyKind = null }) {
        if (backfillJob) throw Error('请在当前记忆任务结束后保存连接');
        const updates = {};
        const drafts = [];
        for (const [kind, draft] of [['summary', summary], ['vector', vector]]) {
            if (onlyKind && onlyKind !== kind) continue;
            const config = normalizeProviderConfig(kind, draft);
            updates[kind + 'Api'] = config;
            drafts.push([kind, config, draft]);
        }
        // Serialize API saves; a delayed host save must not roll back a newer edit.
        await enqueueProviderSave(async () => {
            const settings = getSettings();
            for (const [kind, config, draft] of drafts) {
                if (config.mode !== 'openai-compatible') continue;
                const previous = settings[kind + 'Api'];
                if (draft.rememberDirect === true && draft.apiKey !== null) {
                    const supplied = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : '';
                    const key = supplied || (sameVaultBinding(previous, config) ? getSessionApiKey(kind, previous) : null);
                    if (key) config.savedApiKey = key;
                    else if (sameVaultBinding(previous, config) && validVault(previous.vault)) {
                        // Do not silently lose or decrypt a legacy vault when no new key was supplied.
                        config.vault = previous.vault;
                    }
                    delete config.rememberSession;
                } else if (draft.rememberVault && draft.apiKey !== null) {
                    if (draft.apiKey || draft.vaultPassphrase) {
                        const key = draft.apiKey || (sameVaultBinding(previous, config) && getSessionApiKey(kind, previous));
                        config.vault = await encryptProviderKey(kind, config, key, draft.vaultPassphrase);
                    } else if (sameVaultBinding(previous, config) && validVault(previous.vault)) {
                        config.vault = previous.vault;
                    } else { throw Error('首次加密保存需要填写 API Key 和保险库密码'); }
                    delete config.rememberSession;
                } else if (draft.apiKey !== null && !(typeof draft.apiKey === 'string' && draft.apiKey.trim()) && sameVaultBinding(previous, config) && validVault(previous?.vault)) {
                    // 第三轮#7: 仅修改模型等无关字段且未显式清除或替换密钥时，保留未变绑定的旧版加密保险库
                    config.vault = previous.vault;
                }
            }
            Object.assign(settings, updates);
            await confirmProviderSettingsSave({
                save: () => saveSettings(),
                verify: providerSettingsVerifier(updates),
                subscribe: handler => {
                    eventSource.on(event_types.SETTINGS_UPDATED, handler);
                    return () => eventSource.removeListener(event_types.SETTINGS_UPDATED, handler);
                }
            });
            for (const [kind, config, draft] of drafts) {
                if (config.mode === 'openai-compatible') {
                    setSessionApiKey(kind, config, draft.apiKey);
                }
            }
        });
        refreshMemoryPanel();
    },
    async unlockProviderKey(kind, passphrase) {
        if (!['summary','vector'].includes(kind)) throw Error('无效接口类型');
        const c = getSettings()[kind+'Api'];
        if (c?.mode !== 'openai-compatible') throw Error('请先保存自定义接口');
        const key = await decryptProviderKey(kind,c,c.vault,passphrase);
        setSessionApiKey(kind,c,key);
        refreshMemoryPanel();
    },
    async manageProviderProfile(kind, action, name) {
        if (!['summary','vector'].includes(kind) || !['save','load','delete'].includes(action)) throw Error('无效配置操作');
        if (backfillJob) throw Error('记忆任务运行中，无法切换配置');
        name = String(name || '').trim().slice(0,80);
        if (!name) throw Error('请输入或选择配置名称');
        await enqueueProviderSave(async()=>{
            const s=getSettings();
            const list=Array.isArray(s.providerProfiles)?s.providerProfiles:[];
            const existing=list.find(p=>p.kind===kind&&p.name===name);
            if(action==='save') {
                const current=s[kind+'Api'];
                const config=normalizeProviderConfig(kind,current);
                if (config.mode !== 'openai-compatible') throw Error('仅自定义接口支持本地配置档');
                if(validVault(current.vault)) config.vault=current.vault;
                const rest=list.filter(p=>p.kind!==kind||p.name!==name);
                if(rest.length>=40) throw Error('最多保存 40 个配置档');
                s.providerProfiles=[...rest,{kind,name,config}];
            } else {
                if(!existing) throw Error('配置档不存在');
                if(action==='delete') s.providerProfiles=list.filter(p=>p!==existing);
                else {
                    const config=normalizeProviderConfig(kind,existing.config);
                    if(validVault(existing.config.vault)) config.vault=existing.config.vault;
                    setSessionApiKey(kind,config,null);
                    s[kind+'Api']=config;
                }
            }
            await confirmProviderSettingsSave({save:()=>saveSettings(),verify:providerSettingsVerifier({providerProfiles:s.providerProfiles,...(action==='load'?{[kind+'Api']:s[kind+'Api']}: {})}),subscribe:handler=>{
                eventSource.on(event_types.SETTINGS_UPDATED,handler);
                return ()=>eventSource.removeListener(event_types.SETTINGS_UPDATED,handler);
            }});
        });
        return wandActions.getState();
    },
    testApi(kind, draft) {
        const config = normalizeProviderConfig(kind, draft);
        const saved = getSettings()[kind+'Api'];
        let key = draft.apiKey;
        if (key === undefined && sameVaultBinding(saved, config)) {
            key = getSessionApiKey(kind, saved) || undefined;
            if (key === undefined && validVault(saved.vault)) throw Error('旧加密密钥尚未解锁：请重新填写 API Key 后测试，或先解锁旧密钥');
        }
        return testProviderApi(kind, config, getContext(), key);
    },
    fetchModels(kind, draft) {
        const config = normalizeProviderConfig(kind, draft, { allowEmptyModel: true });
        const saved = getSettings()[kind+'Api'];
        const key = typeof draft?.apiKey === 'string' && draft.apiKey.trim()
            ? draft.apiKey.trim()
            : (draft?.apiKey === null ? null : (sameVaultBinding(saved, config) ? getSessionApiKey(kind,saved) || undefined : undefined));
        if (key === undefined && sameVaultBinding(saved,config) && validVault(saved.vault)) throw Error('旧加密密钥尚未解锁，请先填写 API Key 或解锁旧密钥');
        return fetchProviderModels(kind, config, key);
    },
    testSummary(draft) {
        return wandActions.testApi('summary', draft);
    },
    testVector(draft) {
        return wandActions.testApi('vector', draft);
    },
    previewFloor(floorIndex, storyFilter = null) {
        const ctx = getContext();
        const chat = ctx?.chat;
        const idx = Number(floorIndex);
        if (!Array.isArray(chat) || idx < 0 || idx >= chat.length) {
            return {
                raw: '',
                text: '',
                reason: `楼层 ${idx} 不存在（当前聊天共有 ${Array.isArray(chat) ? chat.length : 0} 楼）`,
                ok: false,
                status: 'missing_floor',
                role: null,
                errors: [],
            };
        }
        const message = chat[idx];
        const s = getSettings();
        const filter = storyFilter || {
            includeTags: s.includeTags || '',
            includeRegex: s.includeRegex || '',
            excludeTags: s.excludeTags || '',
            excludeRegex: s.excludeRegex || '',
        };
        return previewBackfillFloor(message, filter);
    },
    getLogs(targetChatId = null) {
        const cid = targetChatId || currentChatId();
        if (!cid || !memoryLogStore) {
            return {
                chatId: cid || '',
                entries: [],
                summary: {
                    total: 0, recallCount: 0, opCount: 0, ratedCount: 0, scoredCount: 0,
                    avgScore: null, lowScoreCount: 0, goodCount: 0, okCount: 0, badCount: 0,
                    hitFactsCount: 0, noiseFactsCount: 0, leakFactsCount: 0
                }
            };
        }
        return {
            chatId: cid,
            entries: memoryLogStore.getLogs(cid),
            summary: memoryLogStore.getSummary(cid)
        };
    },
    rateRecallLog(logId, patch = {}) {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) throw Error('当前聊天尚未载入，无法保存评分');
        const updated = memoryLogStore.rateRecall(cid, logId, patch);
        if (!updated) throw Error('未找到对应的召回日志条目');
        return updated;
    },
    clearLogs() {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) return false;
        const ok = memoryLogStore.clearChat(cid);
        refreshMemoryPanel();
        return ok;
    },
    exportRecallLogs({ onlyRated = false } = {}) {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) throw Error('当前没有可导出的聊天日志');
        return memoryLogStore.exportRecall(cid, { onlyRated });
    },
    async judgeRecallLog(logId) {
        if (backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
        if (recallJudgeJob) throw Error('已有召回评分任务正在运行');
        const cid = currentChatId();
        if (!cid) throw Error('请先打开聊天');
        if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const job = recallJudgeJob = { chatId: cid, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在 AI 评分…', isAuto: false };
        refreshMemoryPanel();
        try {
            return await runRecallJudgeSingle(cid, logId, { signal: controller?.signal, isAuto: false, ownedJob: job });
        } finally {
            if (recallJudgeJob === job) recallJudgeJob = null;
            refreshMemoryPanel();
        }
    },
    judgePendingRecalls(opts = {}) {
        return runRecallJudgeBatch(opts);
    },
    stopRecallJudge() {
        return stopRecallJudgeJob();
    },
    getTransAmSummaryApi() {
        return typeof readTransAmSummaryApiConfig === 'function' ? readTransAmSummaryApiConfig(globalThis) : null;
    },
    previewBackfillFloor,
    formatBackfillSkipSummary,
    start: startBackfill, stop: stopMemoryJob, reindex: reindexVectors, repairNpc:startNpcRepair,
};

function panelHtml() {
    const s = getSettings();
    const isManual = s.speakerMode === 'manual';
    return `
<div id="eg_panel_root" class="epistemic-graph-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>哈罗记忆库 (Epistemic GraphRAG) · 知情边界与长期记忆</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="eg-card">
        <div class="eg-card-row eg-header-row">
          <label class="checkbox_label eg-switch-label">
            <input id="eg_enabled" type="checkbox" ${s.enabled ? 'checked' : ''} />
            <span>启用角色记忆与防串戏</span>
          </label>
          <span class="eg-status-pill" id="eg_status">加载中…</span>
        </div>

        <div class="eg-card-row eg-perspective-row">
          <label for="eg_speaker_mode">视角</label>
          <select id="eg_speaker_mode" class="text_pole">
            <option value="follow">自动跟随（智能识别群像）</option>
            <option value="scene">群像同台</option>
            <option value="manual">锁定单角色</option>
          </select>
          <input id="eg_speaker" class="text_pole" type="text" placeholder="输入要锁定的角色名" ${isManual ? '' : 'hidden'} />
        </div>

        <div class="eg-card-row">
          <button id="eg_open_center" class="menu_button eg-primary-btn" type="button">打开记忆中心</button>
        </div>
      </div>

      <details class="eg-dev-drawer">
        <summary>高级调试</summary>
        <div class="eg-dev-body">
          <label class="checkbox_label">
            <input id="eg_mask" type="checkbox" ${s.maskAbsentHistory ? 'checked' : ''} />
            <span>遮蔽当前角色不在场的历史楼层</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_auto_hide" type="checkbox" ${s.autoHideCoveredFloors ? 'checked' : ''} />
            <span>自动隐藏已入库旧楼（显示小幽灵）</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_show_haro" type="checkbox" ${s.showHaroFab !== false ? 'checked' : ''} />
            <span>显示哈罗悬浮球（可拖拽贴边吸附）</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_debug" type="checkbox" ${s.debugLog ? 'checked' : ''} />
            <span>控制台输出注入内容（调试）</span>
          </label>

          <div class="eg-dev-grid">
            <div class="eg-row">
              <label for="eg_window">短期原文窗口（楼）</label>
              <input id="eg_window" class="text_pole" type="number" min="4" max="64" value="${s.recentWindowSize}" />
            </div>
            <div class="eg-row">
              <label for="eg_topk">召回条数 Top-K</label>
              <input id="eg_topk" class="text_pole" type="number" min="1" max="24" value="${s.topK}" />
            </div>
          </div>

          <div class="eg-actions">
            <button id="eg_preview" class="menu_button" type="button">预览本次注入</button>
            <button id="eg_abilities" class="menu_button" type="button">编辑当前角色能力</button>
            <button id="eg_unhide_floors" class="menu_button" type="button">恢复插件隐藏的楼层</button>
            <button id="eg_stats" class="menu_button" type="button">刷新状态</button>
            <button id="eg_rules" class="menu_button" type="button">复制建图规则</button>
            <button id="eg_clearlog" class="menu_button" type="button">清空输出</button>
          </div>

          <div class="eg-row">
            <label for="eg_backfill_mode">长聊天回填（快捷调试）</label>
            <div class="eg-actions">
              <select id="eg_backfill_mode" class="text_pole"><option value="gap">世界书优先补缺（默认）</option><option value="book">仅世界书</option></select>
              <button id="eg_backfill_start" class="menu_button" type="button">回填记忆</button>
              <button id="eg_backfill_stop" class="menu_button" type="button">停止回填</button>
            </div>
          </div>
          <div id="eg_backfill_progress" class="eg-status">可恢复；每批单独保存。</div>

          <div class="eg-row">
            <label for="eg_import">自定义图谱导入（JSON，合并进当前聊天的图谱；messageId = 聊天数组序号，从 0 开始）</label>
            <textarea id="eg_import" class="text_pole eg-textarea" placeholder='{"npcs":["角色A","角色B"],"events":[{"id":"evt_1","messageId":12,"participants":["角色A"],"facts":[{"id":"f1","content":"...","entities":["角色A"],"keywords":["..."]}],"grants":[{"npcId":"角色A","factId":"f1","sourceType":"ACTOR"}]}]}'></textarea>
          </div>
          <div class="eg-actions">
            <button id="eg_do_import" class="menu_button" type="button">导入 JSON</button>
            <button id="eg_do_export" class="menu_button" type="button">导出到导入框</button>
            <button id="eg_seed" class="menu_button" type="button" hidden>载入测试图谱</button>
            <button id="eg_clear" class="menu_button" type="button">清空图谱</button>
          </div>
          <pre id="eg_output" class="eg-inspector">勾选“控制台输出注入内容”，正常发消息即可看到实际注入。</pre>
        </div>
      </details>
    </div>
  </div>
</div>`;
}

function bindPanel() {
    const $ = jQuery;
    const s = getSettings();
    const syncSpeakerVisibility = mode => {
        $('#eg_speaker').prop('hidden', mode !== 'manual');
    };

    $('#eg_enabled').on('change', function () { s.enabled = Boolean($(this).prop('checked')); if (!s.enabled) pendingRecallContext = null; persistSettings(); refreshMemoryPanel(); syncHaroFab(); });
    $('#eg_mask').on('change', function () { s.maskAbsentHistory = Boolean($(this).prop('checked')); persistSettings(); refreshMemoryPanel(); });
    $('#eg_auto_hide').on('change', async function () {
        s.autoHideCoveredFloors = Boolean($(this).prop('checked'));
        persistSettings();
        if (s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        updateStatus();
    });
    $('#eg_show_haro').on('change', function () {
        s.showHaroFab = Boolean($(this).prop('checked'));
        persistSettings();
        syncHaroFab();
        refreshMemoryPanel();
    });
    $('#eg_debug').on('change', function () { s.debugLog = Boolean($(this).prop('checked')); persistSettings(); refreshMemoryPanel(); });
    $('#eg_speaker_mode').val(s.speakerMode).on('change', function () {
        const mode = String($(this).val());
        s.speakerMode = mode;
        syncSpeakerVisibility(mode);
        persistSettings();
        refreshMemoryPanel();
    });
    syncSpeakerVisibility(s.speakerMode);
    $('#eg_speaker').val(s.activeSpeaker).on('input', function () { s.activeSpeaker = String($(this).val()); persistSettings(); refreshMemoryPanel(); });
    $('#eg_window').on('change', function () { s.recentWindowSize = Number($(this).val()) || 16; persistSettings(); refreshMemoryPanel(); });
    $('#eg_topk').on('change', function () { s.topK = Number($(this).val()) || 8; persistSettings(); refreshMemoryPanel(); });

    const launchCenter = (tab = 'memories') => {
        if (typeof openMemoryCenter === 'function') {
            openMemoryCenter(tab);
        } else {
            const wandEntry = document.getElementById('eg-memory-wand-entry');
            if (wandEntry) wandEntry.click();
            else toast('请通过扩展魔杖菜单打开「记忆中心」', 'info');
        }
    };
    $('#eg_open_center').on('click', () => launchCenter('memories'));
    $('#eg_abilities').on('click', () => launchCenter('memories'));
    $('#eg_unhide_floors').on('click', () => { Promise.resolve(restorePluginHiddenFloors()).catch(() => {}); });

    $('#eg_stats').on('click', () => updateStatus());
    $('#eg_backfill_mode').val(s.backfillMode);
    $('#eg_backfill_start').on('click', () => { Promise.resolve(startBackfill(String($('#eg_backfill_mode').val() || 'gap'))).catch(() => {}); });
    $('#eg_backfill_stop').on('click', stopMemoryJob);
    $('#eg_clearlog').on('click', () => $('#eg_output').text(''));

    $('#eg_rules').on('click', async () => {
        const rulesText = buildGraphRulesText(s);
        $('#eg_output').text(rulesText);
        try { await navigator.clipboard.writeText(rulesText); toast('建图规则已复制'); }
        catch { toast('已显示在下方，手动复制', 'warning'); }
    });

    $('#eg_do_export').on('click', () => {
        try { $('#eg_import').val(exportGraphJson()); toast('已填入导入框，可编辑后重新导入'); }
        catch (e) { toast('导出失败：' + e.message, 'error'); }
    });

    $('#eg_do_import').on('click', async () => {
        if (backfillJob) { toast('回填期间不能导入图谱', 'warning'); return; }
        const text = String($('#eg_import').val() || '').trim();
        if (!text) { $('#eg_output').text('导入框是空的。'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        try {
            const r = await enqueueGraphWrite(chatId, async () => {
                const res = await importGraphJson(text, graph);
                await persistCurrentGraph(chatId);
                return res;
            });
            if (!r) return;
            updateStatus();
            $('#eg_output').text(
                `导入成功：NPC ${r.npcs} / 事件 ${r.events} / 事实 ${r.facts} / 认知边 ${r.edges}` +
                (r.warnings?.length ? '\n警告：\n- ' + r.warnings.join('\n- ') : '')
            );
            toast('自定义图谱已导入');
        } catch (e) {
            $('#eg_output').text('导入失败：' + e.message);
            toast('导入失败：' + e.message, 'error');
        }
    });

    $('#eg_seed').on('click', async () => {
        if (backfillJob) { toast('回填期间不能修改图谱', 'warning'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        await enqueueGraphWrite(chatId, async () => {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        });
        updateStatus();
        $('#eg_output').text('测试图谱已载入。把发言角色依次设为 小王 / 小李 / 小张 点「预览本次注入」对比。');
        toast('已载入测试图谱');
    });

    $('#eg_clear').on('click', async () => {
        try {
            await wandActions.clearGraph();
            $('#eg_output').text('当前聊天的图谱已清空。');
            toast('图谱已清空');
        } catch (err) {
            toast(err?.message || '清空图谱失败', 'warning');
        }
    });

    $('#eg_preview').on('click', async () => {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const npc = resolveActiveNpc();
        const resolvedNpc = npc ? graph.resolveNpcId(npc) : '';
        const isSceneMode = s.speakerMode === 'scene' || (
            s.speakerMode === 'follow' &&
            !ctx?.groupId &&
            graph.npcs.size > 0 &&
            !graph.npcs.has(resolvedNpc)
        );
        if (!isSceneMode && !npc) { $('#eg_output').text('无法确定发言角色：打开一个角色聊天，或改为手动指定。'); return; }
        const history = chat.slice();
        const floors = graph.sourceFloors(history, chat);
        const recallOpts = s.recallV2 && typeof s.recallV2 === 'object' ? s.recallV2 : null;
        if (isSceneMode) {
            const query = buildCleanQuery(history, floors, '', true, currentStoryFilter(s));
            const observedPresent = resolveLatestObservedPresence(chat, chat.length);
            const { sceneNpcs, focusNpcs } = resolveSceneNpcs(chat, { maxFloor: chat.length, queryText: query, observedPresent });
            const previewInjected = new Map();
            const previewDetails = [];
            const previewMerged = [];
            const t0 = nowMs();
            const scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, chat.length, query, {
                topK: Number(s.topK) || 8,
                maxPromptChars: Number(s.maxPromptChars) || 3200,
                recallOptions: recallOpts,
                presentNpcs: observedPresent,
                focusNpcs,
                outInjectedByNpc: previewInjected,
                outRecallDetails: previewDetails,
                outSceneMerged: previewMerged
            });
            const elapsedMs = Math.max(0, nowMs() - t0);
            if (memoryLogStore && ctx?.chatId) {
                const expandedSet = new Set();
                const rawRunnerUps = [];
                let isAnaphora = false;
                let usedVector = false;
                let visibleCount = 0;
                let historicalCount = 0;
                for (const d of previewDetails) {
                    if (d.meta) {
                        visibleCount += Number(d.meta.visibleCount) || 0;
                        if (d.meta.isAnaphora) isAnaphora = true;
                        if (d.meta.usedVector) usedVector = true;
                        for (const t of d.meta.expandedTerms || []) expandedSet.add(t);
                        for (const rc of d.meta.runnerUpCandidates || []) rawRunnerUps.push(rc);
                    }
                    historicalCount += Array.isArray(d.historicalFacts) ? d.historicalFacts.length : 0;
                }
                const items = previewMerged.length ? previewMerged : [];
                let emittedCount = items.filter(it => it.emitted).length;
                if (!items.length) {
                    for (const d of previewDetails) {
                        const emittedSet = new Set((previewInjected.get(d.npcId) || []).map(f => f.factId));
                        for (const it of d.activeFacts || []) {
                            const emitted = emittedSet.has(it.factId);
                            if (emitted) emittedCount++;
                            items.push({ ...it, npcId: d.npcId, emitted });
                        }
                    }
                }
                recordRecallLog(ctx.chatId, {
                    triggerType: 'preview',
                    floor: chat.length,
                    retrievalMsgId: chat.length,
                    isSceneMode: true,
                    sceneNpcs,
                    presentNpcs: observedPresent,
                    queryText: query,
                    isAnaphora,
                    expandedTerms: [...expandedSet],
                    usedVector,
                    visibleCount,
                    elapsedMs,
                    recalledCount: items.length,
                    historicalCount,
                    emittedCount,
                    promptChars: scenePrompt.length,
                    promptPreview: scenePrompt,
                    items,
                    runnerUpCandidates: dedupSceneRunnerUps(rawRunnerUps, focusNpcs)
                });
                refreshMemoryPanel();
            }
            $('#eg_output').text(
                scenePrompt
                    ? `【同台群像视角 (${sceneNpcs.join('、') || '自动'})】\n──────────────\n${scenePrompt}`
                    : '【同台群像视角】\n当前没有可召回的事实。'
            );
            return;
        }
        const query = buildCleanQuery(history, floors, resolvedNpc, false, currentStoryFilter(s));
        graph.restrictSceneDetails(history, resolvedNpc, {
            originalChat: chat,
            floors,
            recentWindowSize: Number(s.recentWindowSize) || 16,
            isolationMode: s.isolationMode || 'strict',
            steppedWindow: Boolean(s.steppedWindow)
        });
        const presentNpcs = resolveVisiblePresentNpcsForNpc(chat, resolvedNpc, chat.length);
        const previewMeta = {};
        const t0 = nowMs();
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText: query,
            currentMsgId: chat.length,
            topK: Number(s.topK) || 8,
            queryContext: { presentNpcs },
            recallOptions: recallOpts,
            outMeta: previewMeta
        });
        const elapsedMs = Math.max(0, nowMs() - t0);
        if (!res.activeFacts.length && !res.historicalFacts.length) {
            if (memoryLogStore && ctx?.chatId) {
                recordRecallLog(ctx.chatId, {
                    triggerType: 'preview',
                    floor: chat.length,
                    retrievalMsgId: chat.length,
                    isSceneMode: false,
                    speaker: resolvedNpc,
                    presentNpcs,
                    queryText: query,
                    isAnaphora: Boolean(previewMeta.isAnaphora),
                    expandedTerms: previewMeta.expandedTerms || [],
                    usedVector: Boolean(previewMeta.usedVector),
                    visibleCount: Number(previewMeta.visibleCount) || 0,
                    elapsedMs,
                    recalledCount: 0,
                    historicalCount: 0,
                    emittedCount: 0,
                    promptChars: 0,
                    promptPreview: '',
                    items: []
                });
                refreshMemoryPanel();
            }
            $('#eg_output').text(graph.perspectiveFor(resolvedNpc) + '\n当前没有可召回的事实。');
            return;
        }
        const emittedFacts = [];
        const prompt = graph.buildEpistemicPrompt({ npcId: resolvedNpc, activeFacts: res.activeFacts, historicalFacts: res.historicalFacts, maxPromptChars: Number(s.maxPromptChars) || 3200, recallOptions: recallOpts, outEmittedFacts: emittedFacts });
        if (memoryLogStore && ctx?.chatId) {
            const emittedSet = new Set(emittedFacts.map(f => f.factId));
            recordRecallLog(ctx.chatId, {
                triggerType: 'preview',
                floor: chat.length,
                retrievalMsgId: chat.length,
                isSceneMode: false,
                speaker: resolvedNpc,
                presentNpcs,
                queryText: query,
                isAnaphora: Boolean(previewMeta.isAnaphora),
                expandedTerms: previewMeta.expandedTerms || [],
                usedVector: Boolean(previewMeta.usedVector),
                visibleCount: Number(previewMeta.visibleCount) || 0,
                elapsedMs,
                recalledCount: res.activeFacts.length,
                historicalCount: res.historicalFacts.length,
                emittedCount: emittedSet.size,
                promptChars: prompt.length,
                promptPreview: prompt,
                items: res.activeFacts.map(it => ({ ...it, npcId: resolvedNpc, emitted: emittedSet.has(it.factId) }))
            });
            refreshMemoryPanel();
        }
        const breakdownLines = res.activeFacts.map((f, idx) => {
            const b = f.scoreBreakdown || {};
            const flags = [
                b.mmrSelected ? 'MMR' : '',
                b.fromEpisode ? `段+${b.episodeBoost}` : '',
                f.isHopExpanded ? `关联:${f.viaEntity || ''}` : '',
                Array.isArray(f.secondOrderAware) && f.secondOrderAware.length ? `二阶:${f.secondOrderAware.map(a => a.npcName).join(',')}` : ''
            ].filter(Boolean).join(' | ');
            return `  #${idx + 1} [${f.shortId || f.factId}] 总=${(f.score || 0).toFixed(3)} (向=${b.vector ?? '-'} 词=${b.lexical ?? '-'} 时=${b.recency ?? '-'} 重=${b.salience ?? '-'} 强=${b.strength ?? '-'}${flags ? ` | ${flags}` : ''})`;
        });
        $('#eg_output').text(
            `${graph.perspectiveFor(resolvedNpc)}\n【召回】${res.activeFacts.length} 条有效 / ${res.historicalFacts.length} 条旧状态\n【得分构成】\n${breakdownLines.join('\n')}\n──────────────\n${prompt}`
        );
    });

    updateStatus();
}

const haroFab = typeof createHaroFab === 'function'
    ? createHaroFab({
        onToggle: () => {
            if (typeof toggleMemoryCenter === 'function') toggleMemoryCenter('memories');
            else openMemoryCenter?.('memories');
            syncHaroFab();
        },
        getVisualInput: () => ({
            enabled: getSettings().enabled !== false,
            running: Boolean(backfillJob),
            panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false
        })
    })
    : null;

function refreshFloorBadges() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const ctx = getContext();
    const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const s = getSettings();
    const activeNpc = resolveActiveNpc();
    const resolvedNpc = activeNpc ? graph.resolveNpcId(activeNpc) : '';
    const isSceneMode = s.speakerMode === 'scene' || (
        s.speakerMode === 'follow' && !ctx?.groupId && graph.npcs.size > 0 && !graph.npcs.has(resolvedNpc)
    );
    const nodes = document.querySelectorAll('.mes[mesid]');
    for (const el of nodes) {
        const floor = Number(el.getAttribute('mesid'));
        if (!Number.isInteger(floor) || floor < 0 || floor >= rawChat.length) continue;
        const msg = rawChat[floor];
        const badges = [];
        if (msg?.extra?.[GHOST_HIDE_META_KEY] === true) {
            badges.push({ icon: '👻', cls: 'eg-badge-ghost', title: '已由哈罗自动隐藏（小幽灵）' });
        }
        if (msg?.extra?.ta_big_summary_v1?.batch) {
            badges.push({ icon: '📦', cls: 'eg-badge-ta', title: `已被三红大总结归档（批次 ${msg.extra.ta_big_summary_v1.batch}）` });
        }
        if (s.enabled && !isSceneMode && resolvedNpc) {
            const vis = graph.getFloorVisibilityForNpc(floor, resolvedNpc);
            if (vis.isAbsent) {
                badges.push({ icon: '🔒', cls: 'eg-badge-lock', title: `对当前角色「${resolvedNpc}」历史隔离（不在场）` });
            } else if (vis.isRestricted) {
                badges.push({ icon: '🔒', cls: 'eg-badge-lock', title: `本楼含「${resolvedNpc}」未获知的私密/细节事实，出站将局部遮蔽` });
            }
        }
        let host = el.querySelector('.eg-floor-badges');
        if (!badges.length) {
            if (host) host.remove();
            continue;
        }
        const header = el.querySelector('.mes_block .ch_name') || el.querySelector('.ch_name') || el.querySelector('.mes_header');
        if (!header) continue;
        if (!host) {
            host = document.createElement('span');
            host.className = 'eg-floor-badges';
            header.appendChild(host);
        }
        const sig = badges.map(b => b.icon + b.title).join('|');
        if (host.dataset.sig !== sig) {
            host.dataset.sig = sig;
            host.innerHTML = '';
            for (const b of badges) {
                const chip = document.createElement('span');
                chip.className = `eg-floor-badge ${b.cls}`;
                chip.textContent = b.icon;
                chip.title = b.title;
                host.appendChild(chip);
            }
        }
    }
}

function syncHaroFab() {
    if (!haroFab) return;
    const s = getSettings();
    const ctx = getContext();
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const taPresence = detectTransAmPresence(ctx, globalThis);
    const cid = currentChatId();
    const alertCount =
        (pendingTransamSync?.chatId === cid ? 1 : 0) +
        (taPresence.detected && !taPresence.patched ? findHaroHiddenBlockingTransAm(ctx?.chat).length : 0) +
        invalidatedTransamBatches.filter(b => b.chatId === cid).length;
    const syncText = backendSyncStatus === 'synced' ? '已同步后端' : (backendSyncStatus === 'error' ? '后端同步失败' : '待同步');
    const taSuffix = taPresence.detected ? ` · 三红${taPresence.activeTier || ''}${taPresence.patched ? '联动' : '协调'}` : '';
    const tooltip = s.enabled === false
        ? '哈罗记忆库：已暂停（点击打开 / 拖拽贴边）'
        : (backfillJob
            ? `哈罗记忆库：${memoryProgress || '正在提取/同步…'}`
            : `哈罗记忆库：${graph.facts.size} 条记忆 · 已覆盖 ${graph.coveredFloors.size} 楼 · 小幽灵 ${pluginHidden} 楼 · ${syncText}${taSuffix}`);
    // U1: 补丁版三红在线且勾选收纳时，哈罗悬浮球默认收纳进三红控制台卡片/魔杖，避免多球重叠
    const hiddenByTransam = Boolean(taPresence.patched && s.autoHideFabWithTransam !== false);
    haroFab.setVisible(s.showHaroFab !== false && !hiddenByTransam);
    haroFab.sync({
        enabled: s.enabled !== false,
        running: Boolean(backfillJob),
        panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false,
        transamActive: taPresence.detected && transamWindowCoordinated(ctx, s),
        badgeCount: alertCount
    }, tooltip);
}

function updateStatus(extra) {
    syncHaroBridgeState();
    refreshMemoryPanel();
    syncHaroFab();
    try { refreshFloorBadges(); } catch { /* ignore */ }
    const $ = jQuery;
    if (typeof $ === 'undefined' || !$('#eg_status')?.length) return;
    const ctx = getContext();
    const npc = resolveActiveNpc();
    const resolvedNpc = npc ? graph.resolveNpcId(npc) : '';
    const edges = Array.from(graph.knowledgeEdges.values()).reduce((a, m) => a + m.size, 0);
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const hasChat = Boolean(ctx?.chatId);
    const pillText = hasChat
        ? `${graph.npcs.size} 位角色 · ${graph.facts.size} 条记忆 · 已覆盖 ${graph.coveredFloors.size} 楼 · 小幽灵隐藏 ${pluginHidden} 楼`
        : '未打开聊天';
    const syncLabel = backendSyncStatus === 'synced'
        ? `已同步后端(${Math.max(1, Math.round(backendSyncBytes / 1024))}KB)`
        : backendSyncStatus === 'too_large'
            ? '后端同步超限(仅本地)'
            : backendSyncStatus === 'error'
                ? '后端同步失败(仅本地)'
                : backendSyncStatus === 'pending'
                    ? '正在同步后端'
                    : '未同步';
    const detailLines = [
        `聊天：${ctx?.chatId || '（未打开）'}`,
        `发言：${npc || '（群像/未识别）'}`,
        `已登记专长：${graph.npcs.get(resolvedNpc)?.abilities?.join('、') || '暂无'}`,
        `NPC ${graph.npcs.size}　事件 ${graph.events.size}　事实 ${graph.facts.size}　认知边 ${edges}　已覆盖 ${graph.coveredFloors.size} 楼　小幽灵隐藏 ${pluginHidden} 楼　后端：${syncLabel}`
    ];
    if (extra) detailLines.push(extra);
    $('#eg_status')
        .text(extra ? `${pillText} · ${extra}` : pillText)
        .attr('title', detailLines.join(' | '));
}

function mountPanel() {
    if (typeof jQuery === 'undefined') return false;
    if (document.getElementById('eg_panel_root')) return true;
    const target = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!target) return false;
    target.insertAdjacentHTML('beforeend', panelHtml());
    bindPanel();
    console.log(MODULE, '设置面板已挂载到', target.id);
    return true;
}

/* ---------------------------- 启动 -------------------------------- */
let mounted = false;
function tryMount(times = 0) {
    const wandReady = mountMemoryWand(wandActions);
    if (haroFab) {
        haroFab.mount();
        syncHaroFab();
    }
    if (mountPanel() && wandReady) { mounted = true; return; }
    if (times > 120) {
        console.error(MODULE, '设置面板挂载失败：未找到 #extensions_settings2 / #extensions_settings');
        return;
    }
    setTimeout(() => tryMount(times + 1), 500);
}

jQuery(async () => {
    try {
        console.log(MODULE, 'jQuery ready，开始初始化');
        try { ensureDisplayHideRegex(getContext()); } catch (err) { log('自动注册显示正则失败:', err); }
        syncHaroBridgeState();
        subscribeTransAmEvents({
            'transam:big-summary-batch': (detail) => {
                const cid = currentChatId();
                if (!cid || cid !== activeGraphChatId) return;
                if (detail?.chatId && detail.chatId !== cid) return;
                const ctx = getContext();
                const floors = Array.isArray(detail?.floors) ? detail.floors : [];
                const count = floors.length || Number(detail?.count) || 1;
                const batchName = detail?.batch || '';
                const covCheck = floors.length > 0
                    ? findRealtimeGapFloorsSync(floors, ctx?.chat, graph, currentStoryFilter(getSettings()))
                    : { covered: false, gapFloors: [] };
                if (covCheck.covered) {
                    recordMemoryOp(cid, {
                        opType: 'transam_batch',
                        title: `三红大总结归档 · 批次 ${batchName || '?'}（已自动交接）`,
                        summary: `新增 ${count} 楼归档，哈罗实时图谱已全覆盖，出站自动滤除，无需重复同步`,
                        stats: { batch: batchName, count, autoCovered: true }
                    });
                    syncHaroBridgeState();
                    refreshMemoryPanel();
                    syncHaroFab();
                    return;
                }
                pendingTransamSync = {
                    chatId: cid,
                    batch: batchName,
                    count,
                    floors,
                    gapFloors: covCheck.gapFloors,
                    at: Date.now()
                };
                recordMemoryOp(cid, {
                    opType: 'transam_batch',
                    title: `三红大总结归档 · 批次 ${pendingTransamSync.batch || '?'}`,
                    summary: `新增 ${pendingTransamSync.count} 楼归档${pendingTransamSync.gapFloors?.length ? `（检测到 ${pendingTransamSync.gapFloors.length} 楼缺口待补齐）` : '，等待同步到哈罗图谱'}`,
                    stats: { batch: pendingTransamSync.batch, count: pendingTransamSync.count, gapCount: pendingTransamSync.gapFloors?.length || 0 }
                });
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
                toast(
                    pendingTransamSync.gapFloors?.length
                        ? `三红新增归档（${pendingTransamSync.count} 楼），检测到 ${pendingTransamSync.gapFloors.length} 楼待补齐，可在哈罗记忆中心一键补缺`
                        : `三红新增归档（${pendingTransamSync.count} 楼），可在哈罗记忆中心一键同步`,
                    'info'
                );
            },
            'transam:summary-invalidated': async (detail) => {
                const cid = currentChatId();
                if (!cid || cid !== activeGraphChatId) return;
                // 第二轮#2: 强绑定源聊天 ID，杜绝切聊竞态下把聊天 A 的失效楼层应用到聊天 B
                if (detail?.chatId && detail.chatId !== cid) return;
                const batch = detail?.batch || '';
                const restoredFloors = Array.isArray(detail?.restoredFloors) ? detail.restoredFloors : [];
                await enqueueGraphWrite(cid, async () => {
                    if (currentChatId() !== cid || activeGraphChatId !== cid) return;
                    const res = graph.markTransamBatchInvalidated(batch, restoredFloors);
                    if (res.markedEvents > 0 || res.releasedCoverage > 0) {
                        await persistCurrentGraph(cid);
                    }
                    invalidatedTransamBatches.push({
                        chatId: cid,
                        batch,
                        restoredFloors,
                        markedEvents: res.markedEvents,
                        at: Date.now()
                    });
                    if (invalidatedTransamBatches.length > 20) invalidatedTransamBatches = invalidatedTransamBatches.slice(-20);
                    recordMemoryOp(cid, {
                        opType: 'transam_invalidated',
                        title: `三红归档失效 · 批次 ${batch || '?'}`,
                        summary: `因删楼恢复 ${restoredFloors.length} 楼原文，标记 ${res.markedEvents} 个归档事件失效并停用召回`,
                        stats: { batch, restoredFloors: restoredFloors.length, markedEvents: res.markedEvents }
                    });
                    syncHaroBridgeState();
                    updateStatus();
                    toast(`三红第 ${batch || '?'} 批归档因删楼失效，已恢复 ${restoredFloors.length} 楼原文；哈罗已标记对应记忆来源失效`, 'warning');
                });
            },
            'transam:tier-change': () => {
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
            },
            'transam:busy-change': () => {
                syncHaroBridgeState();
                refreshMemoryPanel();
            }
        }, globalThis);

        if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
            eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
        }

        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, async () => {
                generationEpoch++;
                if (backfillJob) {
                    backfillJob.stop = true;
                    try { backfillJob.controller?.abort(); } catch { /* ignore */ }
                    backfillJob = null;
                }
                if (recallJudgeJob) {
                    recallJudgeJob.stop = true;
                    try { recallJudgeJob.controller?.abort(); } catch { /* ignore */ }
                    recallJudgeJob = null;
                }
                activeGraphChatId = '';
                activeGraphRevision = 0;
                activeGraphUpdatedAt = 0;
                backendSyncStatus = 'idle';
                backendSyncBytes = 0;
                backendSyncError = '';
                lastProbeStatus = 'idle';
                transamReport=null;
                pendingTransamSync = null;
                lastTokenBreakdown = null;
                lastInterceptorSnapshot = null;
                pendingRecallContext = null;
                floorSwipeMap.clear();
                lastChatFloorStamps = [];
                setMemoryProgress('可开始或继续当前聊天的回填');
                clearGenerationPrompts();
                await writeQueue;
                await syncCurrentChatGraph();
            });
        }

        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, () => {
                clearGenerationPrompts();
            });
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, () => {
                pendingRecallContext = null;
                clearGenerationPrompts();
            });
        }

        if (event_types.MESSAGE_RECEIVED) {
            eventSource.on(event_types.MESSAGE_RECEIVED, async (messageIndex) => {
                // 回复收尾即刻清空本轮注入的记忆/约束提示，避免 v1.4.1.2 外部 MVU 二次请求等外部插件带入残留上下文
                clearGenerationPrompts();
                const capturedRecall = pendingRecallContext;
                pendingRecallContext = null;
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                const messageText = msg?.extra?.transam_history_window?.original || msg?.mes;
                if (!messageText || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                initFloorSwipeMap(ctx.chat);
                let pendingAutoJudgeLogId = '';
                await enqueueGraphWrite(chatId, async () => {
                    const markupReport = {};
                    let changed = await parseAndApplyGraphMarkup(messageText, messageIndex, graph, { stamp: floorStamp(msg), rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx), report: markupReport });
                    recordMarkupReport(chatId, messageIndex, markupReport, '实时建图');
                    // Codex #8/#9/#10/#11 修复：仅在哈罗开启、匹配生成回合预期楼层、使用正文提取规则（排除 <ta_choices>/侧栏），且发言人明确时记录 recallLog
                    const liveSettings = getSettings();
                    if (liveSettings.enabled &&
                        capturedRecall &&
                        capturedRecall.chatId === chatId &&
                        capturedRecall.expectedFloor === messageIndex) {
                        const extracted = extractQueryFloorText({ is_user: false, mes: messageText }, currentStoryFilter(liveSettings));
                        const prose = extracted?.text || '';
                        if (capturedRecall.recallLogId && prose) {
                            memoryLogStore?.attachReply(chatId, capturedRecall.recallLogId, prose);
                        }
                        if (capturedRecall.recallLogId && liveSettings.autoJudgeRecall === true && (liveSettings.summaryApi?.mode || 'tavern') !== 'tavern') {
                            pendingAutoJudgeLogId = capturedRecall.recallLogId;
                        }
                        if (prose && capturedRecall.injectedFactsByNpc?.size && typeof graph.detectMentionedFactIds === 'function' && typeof graph.recordRecallUsage === 'function') {
                            let targetNpc = '';
                            if (!capturedRecall.isSceneMode) {
                                targetNpc = capturedRecall.speakerNpc || '';
                            } else {
                                // 群像模式下仅当消息名明确解析为单个已注入角色（非群像卡标题）时归因，避免给旁听角色误记提及
                                const rawName = typeof msg?.name === 'string' ? msg.name.trim() : '';
                                if (rawName && !looksLikeCardTitleLabel(rawName)) {
                                    const resolvedSpeaker = graph.resolveNpcId(rawName);
                                    if (resolvedSpeaker && capturedRecall.injectedFactsByNpc.has(resolvedSpeaker)) {
                                        targetNpc = resolvedSpeaker;
                                    }
                                }
                            }
                            if (targetNpc) {
                                const items = capturedRecall.injectedFactsByNpc.get(targetNpc) || [];
                                const mentioned = graph.detectMentionedFactIds(prose, items);
                                if (mentioned.length && graph.recordRecallUsage(messageIndex, targetNpc, mentioned) > 0) {
                                    changed = true;
                                    recordMemoryOp(chatId, {
                                        opType: 'recall_usage',
                                        floor: messageIndex,
                                        title: `记忆强化 · 第 ${messageIndex} 楼`,
                                        summary: `「${targetNpc}」正文提及了 ${mentioned.length} 条已召回记忆，已增强持久权重`,
                                        stats: { npcId: targetNpc, mentionedCount: mentioned.length }
                                    });
                                }
                            }
                        }
                    }
                    if (changed) {
                        await persistCurrentGraph(chatId);
                        await syncGhostHiddenFloors(getContext());
                    }
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
                if (pendingAutoJudgeLogId) {
                    enqueueAutoRecallJudge(chatId, pendingAutoJudgeLogId);
                }
            });
        }

        if (event_types.MESSAGE_SWIPED) {
            eventSource.on(event_types.MESSAGE_SWIPED, async (messageIndex) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                const prevSwipeId = floorSwipeMap.get(messageIndex) ?? 0;
                const nextSwipeId = msg?.swipe_id ?? 0;
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    const restored = graph.switchSwipeBranch(messageIndex, prevSwipeId, nextSwipeId);
                    const swipeReport = {};
                    if (!restored) {
                        const rawText = msg.swipe_info?.[nextSwipeId]?.transam_history_window?.original || msg.extra?.transam_history_window?.original || msg.mes;
                        if (rawText) {
                            await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { stamp: floorStamp(msg), rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx), report: swipeReport });
                        }
                    }
                    recordMemoryOp(chatId, {
                        opType: 'swipe',
                        floor: messageIndex,
                        title: `换页切换 · 第 ${messageIndex} 楼`,
                        summary: `分支 ${prevSwipeId} → ${nextSwipeId}（${restored ? '恢复已有快照' : `重新解析 ${swipeReport.ingestedFacts || 0} 条事实`}）`,
                        stats: { prevSwipeId, nextSwipeId, restored: Boolean(restored), ingestedFacts: swipeReport.ingestedFacts || 0 }
                    });
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, async (messageIndex) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    graph.rollbackFloor(messageIndex);
                    const editReport = {};
                    const rawText = msg.extra?.transam_history_window?.original || msg.mes;
                    if (rawText) {
                        await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { stamp: floorStamp(msg), rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx), report: editReport });
                    }
                    recordMemoryOp(chatId, {
                        opType: 'edit_floor',
                        floor: messageIndex,
                        title: `编辑楼层 · 第 ${messageIndex} 楼`,
                        summary: `已回滚旧图谱并重新解析（写入 ${editReport.ingestedFacts || 0} 条事实）`,
                        stats: { ingestedFacts: editReport.ingestedFacts || 0 }
                    });
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
            });
        }

        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, async (arg) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                if (!ctx || ctx.chatId !== chatId || activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return;
                const prevStamps = lastChatFloorStamps.slice();
                const newStamps = ctx.chat.map(m => floorIdentity(m));
                const deletionPlan = computeDeletedFloorIndices(prevStamps, newStamps);
                initFloorSwipeMap(ctx.chat);
                await enqueueGraphWrite(chatId, async () => {
                    const factsBefore = graph.facts.size;
                    let rebuiltFloors = 0;
                    if (deletionPlan.exact && deletionPlan.deleted.length > 0) {
                        for (let k = deletionPlan.deleted.length - 1; k >= 0; k--) {
                            graph.shiftFloorsAfterDelete(deletionPlan.deleted[k]);
                        }
                    } else if (!deletionPlan.exact) {
                        const truncateAt = prevStamps.length > 0 && deletionPlan.firstDiffIdx <= newStamps.length
                            ? deletionPlan.firstDiffIdx
                            : (Number.isInteger(arg) && arg >= 0 ? Math.min(arg, newStamps.length) : newStamps.length);
                        graph.truncateFromFloor(truncateAt);
                        // D3 / #6: 截断后从剩余楼层自动重建实时 <ta_graph_delta>，严格复用 rowData 校验选中 swipe 与 compact 匹配
                        const cardTitle = activeCardTitleForFilter(ctx);
                        for (let i = truncateAt; i < ctx.chat.length; i++) {
                            const msg = ctx.chat[i];
                            if (!msg || msg.is_user) continue;
                            const rawText = rowData(msg).text;
                            if (typeof rawText === 'string' && (rawText.includes('<ta_graph_delta') || rawText.includes('<graph_op'))) {
                                const applied = await parseAndApplyGraphMarkup(rawText, i, graph, {
                                    stamp: floorStamp(msg),
                                    rawChat: ctx.chat,
                                    cardTitle
                                });
                                if (applied) rebuiltFloors++;
                            }
                        }
                    }
                    const factsRemoved = Math.max(0, factsBefore - graph.facts.size);
                    const delSummaryText = deletionPlan.exact && deletionPlan.deleted.length
                        ? `删除第 ${deletionPlan.deleted.map(i => i + 1).join('、')} 楼`
                        : '楼层结构变动';
                    recordMemoryOp(chatId, {
                        opType: 'delete_floor',
                        floor: deletionPlan.exact && deletionPlan.deleted.length ? deletionPlan.deleted[0] : null,
                        title: `删楼联动 · ${delSummaryText}`,
                        summary: `撤回 ${factsRemoved} 条记忆${rebuiltFloors > 0 ? ` · 重建 ${rebuiltFloors} 楼实时图谱` : ''}`,
                        stats: { deleted: deletionPlan.deleted, factsRemoved, rebuiltFloors }
                    });
                    await restoreUncoveredGhostFloors(ctx);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                    if (typeof toastr !== 'undefined' && (deletionPlan.deleted.length > 0 || rebuiltFloors > 0)) {
                        const taPresence = detectTransAmPresence(ctx, globalThis);
                        const delSummary = deletionPlan.exact && deletionPlan.deleted.length
                            ? `删除第 ${deletionPlan.deleted.map(i => i + 1).join('、')} 楼`
                            : '检测到楼层结构变动';
                        const parts = [`哈罗撤回 ${factsRemoved} 条记忆`];
                        if (rebuiltFloors > 0) parts.push(`重建 ${rebuiltFloors} 楼实时图谱`);
                        if (taPresence.detected && !taPresence.patched) parts.push('已按三红原始标记校验归档');
                        log(`删楼联动 | ${delSummary}：${parts.join('；')}`);
                    }
                });
            });
        }

        if (event_types.CHAT_DELETED) {
            eventSource.on(event_types.CHAT_DELETED, async (deletedChatId) => {
                const targetId = deletedChatId || currentChatId();
                if (targetId) {
                    await storage.deleteGraph(targetId);
                    memoryLogStore?.clearChat(targetId);
                }
            });
        }

        await syncCurrentChatGraph();
        tryMount();

        console.log(MODULE, '初始化完成');
    } catch (err) {
        console.error(MODULE, '初始化异常:', err);
    }
});
