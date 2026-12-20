import { mountChoices } from './ui_choices.js';
import { askConfirmation } from './ui_dialogs.js';
import { syncHostTone } from './ui_art.js';
import * as hostScript from '../../../../script.js';
import { listNpcThreads, currentRelations, explicitUserAttitude, personaDetails, relationView } from './persona_link.js';
import { getContext, extension_settings } from '../../../extensions.js';
import {
    eventSource,
    event_types,
    setExtensionPrompt,
    extension_prompt_types,
    saveSettings, saveSettingsDebounced, getRequestHeaders
} from '../../../../script.js';
import { compactRecentMemory, finalizeStoryContext } from './story_context.js';
import { analysisSnapshot } from './analysis_snapshot.js';
import { GraphStorage } from './db_store.js';
import { auditMemory } from './memory_audit.js';
import { chooseNpcRepairSources, buildNpcRepairPrompt, decodeNpcRepair, applyNpcRepair, npcRepairRules } from './npc_repair.js';
import { encryptProviderKey, decryptProviderKey, sameVaultBinding, validVault } from './provider_vault.js';
import { confirmProviderSettingsSave, enqueueProviderSave } from './provider_settings_save.js';
import { EmbeddingService } from './embedding_service.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { importGraphJson as importGraphJsonImpl, exportGraphJson as exportGraphJsonImpl, buildExportFilename } from './graph_io.js';
import {
    summaryBook,
    reviewTurn,
    splitTurnSources,
    mergeTurnResponses,
    applyTurnPatch,
    focusFollowups,
    isTransAmAuxiliaryMessage,
    followupSources, followupScope, stageFollowups,
    ownedLegacyBook, legacyFollowups,
    repairTurnReferences,
    turnContinuityHint,
    planSources,
    planTransamGapSources,
    assessFloorsRealtimeCoverage,
    buildFloorCoverageIndex,
    reviewRealtime,
    replyStatus,
    floorStatusLists,
    backfillUnitStatus,
    settledUnit,
    mergeBackfillItem,
    applyCommitmentChanges,
    applyBackfillCommitments,
    backfillTrackingHint,
    applyBackfillPersonaGrants,
    backfillPersonaHint,
    supportedPersonaGrant,
    npcGrantVerifier,
    shareBackfillFact,
    resolveBackfillUnit,
    backfillAttemptId,
    hasManualHideMark,
    missingFoldedOriginal,
    nextBatch,
    decodeBatch,
    updateCoverage,
    extractionRules,
    calendarExtractionRules,
    readTransAmCalendar,
    extractQueryFloorText,
    extractAssistantStoryText,
    visibleGraphMarkup,
    describeAssistantStoryBody,
    filterConvertedArchive,
    outgoingText,
    replaceOutgoingText,
    inspectTransamArchive,
    openGraphThreads,
    extractJsonPayload,
    extractLastJsonPayload,
    buildEscapedBackfillPrompt,
    floorStamp,
    rowData,
    findQuoteSpan,
    includesQuote,
    NARRATIVE_STRIP_RE,
    previewBackfillFloor,
    formatBackfillSkipSummary,
    formatEmptySmartBackfillMessage,
    estimateBackfillTokens,
    estimateBatchTokens,
    resolveBackfillBudget
} from './backfill.js';
import { mountMemoryWand, refreshMemoryPanel, openMemoryCenter, toggleMemoryCenter, isOpen as isMemoryCenterOpen } from './memory_panel.js';
import { generateSummary, normalizeProviderConfig, resolveProviderApiFormat, graphThinkingPlan, setSessionApiKey, getSessionApiKey, testProviderApi, fetchProviderModels, detectTransAmKernel, buildBackfillSystemPrompt, readTransAmSummaryApiConfig, detectProviderModelInfo } from './provider_api.js';
import { ensureDisplayHideRegex } from './display_regex.js';
import { createHaroFab } from './haro_fab.js';
import {
    GHOST_HIDE_META_KEY,
    computeSteppedHideTargets,
    applyGhostHideToFloors,
    restoreGhostHiddenFloors,
    restoreRecentHaroHiddenFloors,
    countGhostHiddenFloors,
    findRealtimeCoveredFloors,
    findHaroHiddenBlockingTransAm
} from './ghost_hide.js';
import {
    collectCharacterLoreEntries,
    matchLoreEntriesForNpc,
    resolveLorePlaceholders,
    heuristicExtractProfileFromLore,
    buildLoreProfileMessages,
    parseLoreProfileResponse,
    buildSilentTurnExtractionMessages,
    parseSilentTurnDeltaResponse
} from './lore_profile_sync.js';
import {
    planNpcChapterCandidates,
    heuristicConsolidateChapter,
    buildChapterConsolidationMessages,
    parseChapterConsolidationResponse
} from './chapter_consolidation.js';
import {
    HARO_MEMORY_MARKER,
    detectTransAmPresence,
    normalizeTransAmStoryMarkup,
    restoreTransAmLabels,
    GRAPH_OPEN_RE, GRAPH_END_RE, GRAPH_BLOCKS_RE, GRAPH_STRIP_RE,
    stripPrivatePanels,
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
    graphSnapshotCounts,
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

// The matrix may refresh on every search keystroke. Use the same selected
// text as floorStamp, including the original behind a folded TRANS-AM row.
const logStampCache = new WeakMap();

function traceFlow(code, floor, fields = {}, issue = false, chatId = currentChatId()) {
    if (!chatId || !memoryLogStore?.trace) return;
    const row = chatId === currentChatId() ? getContext()?.chat?.[floor] : null;
    const run = row && !row.is_user ? row.swipe_id ?? 0 : null;
    const id = fields.id ?? (row && !row.is_user ? traceId(floor,run,logFloorStamp(row)) : 0);
    memoryLogStore.trace(chatId, {floor, code, issue, id, swipe:run == null ? null : run+1, ...fields});
}
function traceId(floor, swipe, stamp) {
    let h=2166136261;
    for (const c of [floor,swipe,stamp].join('/')) h=Math.imul(h^c.charCodeAt(0),16777619);
    return h>>>0;
}
function apiFlowFields(info={},error) {
    return {http:info.http ?? error?.status,ms:info.elapsed,prompt:info.promptChars,output:info.responseChars,
        limit:info.limit,tokens:info.output,thought:info.reasoning,finish:info.finish};
}
function reportCounts(report = {}) {
    return {facts:report.ingestedFacts || 0, grants:report.addedGrants ?? report.acceptedGrants,
        refused:report.refusedGrants || 0,
        ...(report.rejectedFacts ? {rejectedFacts:report.rejectedFacts} : {}),
        people:report.participants?.length,
        profiles:report.profileUpdatedCount,relations:report.relationUpdatedCount,commitments:report.commitmentUpdatedCount,
        persona:report.personaGrants,gaps:report.reviewGaps || 0};
}
function logFloorStamp(row) {
    const {role, text} = rowData(row);
    const seen = logStampCache.get(row);
    if (seen && seen.role === role && seen.text === text && seen.name === row.name) return seen.stamp;
    const stamp = floorStamp(row);
    logStampCache.set(row, {role, text, name: row.name, stamp});
    return stamp;
}

// Capture display flags at recall time. Rendering a historical log must not
// infer knowledge from a later edit, a different branch or another character.
function recallDisplayItem(item) {
    return graph.facts?.get(item?.factId)?.isSecret ? {...item, isSecret:true} : item;
}

function recordRecallLog(chatId, payload) {
    if (!memoryLogStore) return null;
    try {
        const cid = chatId || currentChatId();
        return memoryLogStore.appendRecall(cid, cid !== activeGraphChatId ? payload : {
            ...payload,
            items: payload.items?.map(recallDisplayItem),
            historicalItems: payload.historicalItems?.map(recallDisplayItem)
        });
    } catch {
        return null;
    }
}

function recordMarkupReport(chatId, floor, report, sourceLabel = '实时建图') {
    if (!memoryLogStore || !report) return;
    if (report.diagnostics || report.ingestedFacts || report.refusedGrants || report.rejectedFacts || report.commitmentUpdatedCount || report.noNewFacts || report.addedGrants || report.reviewGaps || report.profileUpdatedCount || report.relationUpdatedCount) {
        const parts = [report.noNewFacts ? '无新增事实' : `写入 ${report.ingestedFacts || 0} 条事实`];
        if (report.partial) parts.push('提取不完整，见接口诊断');
        if (report.rejectedFacts > 0) parts.push(`过滤原句不符事实 ${report.rejectedFacts} 条`);
        if (Array.isArray(report.participants) && report.participants.length) {
            parts.push(`在场：${report.participants.slice(0, 5).join('、')}`);
        }
        if (report.profileUpdatedCount) parts.push('档案变化 '+report.profileUpdatedCount+' 项');
        if (report.relationUpdatedCount) parts.push('单向关系变化 '+report.relationUpdatedCount+' 项');
        if (report.addedGrants) parts.push(`补齐 ${report.addedGrants} 条知情记录`);
        if (report.reviewGaps) parts.push(`${report.reviewGaps} 项待核实`);
        if (report.commitmentUpdatedCount) parts.push('更新约定 ' + report.commitmentUpdatedCount + ' 条');
        if (report.refusedGrants > 0) parts.push(`拒绝越权授权 ${report.refusedGrants} 条`);
        if (report.refusedEvidence?.length) {
            const example = report.refusedEvidence[0];
            parts.push(String(example.npcId || '角色') + ' · ' + example.issue);
        }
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
                ...(report.diagnostics && {diagnostics:report.diagnostics}),
                ...(report.noNewFacts && { noNewFacts: true }),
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
    vectorTimeoutMs: 2500,
    maskAbsentHistory: true,
    isolationMode: 'strict',
    steppedWindow: true,
    maxPromptChars: 3200,
    hideUnresolvedLedger: false,
    transamWindowOwner: 'auto',
    transamArchivePolicy: 'compatible',
    analysisAccess: 'public',
    mergeAbsentPlaceholders: true,
    autoHideFabWithTransam: true,
    autoSeed: false,
    debugLog: false,
    backfillMode: 'gap',
    backfillBatchTokens: 0,
    autoHideCoveredFloors: true,
    showHaroFab: true,
    skipRefusedSources: false,
    autoCommitments: true,
    commitmentCooldown: 5,
    pauseBackground:false,
    autoJudgeRecall: false,
    autoApplyJudgeFeedback: true,
    realtimeBuildMode: 'hybrid',
    autoSeedProfileFromLore: true,
    memorySort: 'frequent',
    uiTheme: 'auto',
    includeTags: '',
    includeRegex: '',
    excludeTags: '',
    excludeRegex: '',
    recallV2: {},
    summaryApi: { mode: 'tavern' },
    analysisApi: { mode: 'inherit' },
    vectorApi: { mode: 'disabled' },
    providerProfiles: []
};

const storage = new GraphStorage();
const embedder = new EmbeddingService({ getConfig: () => getSettings().vectorApi });
export const graph = new LongTermEpistemicGraph(embedder);
let activeGraphChatId = '';
let activeGraphRevision = 0;
// An active write may be awaiting IndexedDB or the host. Only on contention
// do we materialize an isolated reader from the last locally committed data.
let published = null;
let unsavedGraph = '';
function publishLocal(chatId, data) {
    if (!chatId || currentChatId() !== chatId) return;
    published = {chatId, data:typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data))};
    unsavedGraph = '';
}
function graphForSend(chatId) {
    if (!chatId || (activeWriteContext?.chatId !== chatId && unsavedGraph !== chatId)) return graph;
    const view = new graph.constructor(graph.embedder);
    if (published?.chatId === chatId && published.data) view.deserialize(published.data);
    return view;
}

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
let regenerationSource = null;
// An optional TRANS-AM plan belongs to this exact outgoing object, never the next quiet/parallel call.
const storyPlans = new WeakMap();
let pendingRecallContext = null;
let deferredOpeningChatId = '';
let openingWork = null;
let ingestReply;
let recallJudgeJob = null;
const deferredAutoJudgeLogs = new Map();
const queuedAutoJudgeLogs = new Map();
let judgeWakeTimer = null;
// A reservation postpones only low priority work. It must never appear in
// turnBusy: the holder is itself waiting for the matching graph to settle.
const linkedStages=new Map();
function beginLinkedStage(kind,chatId,floor) {
    const ctx=getContext();
    if (!['summary','ruby'].includes(kind) || !getSettings().enabled || chatId!==activeGraphChatId ||
        ctx?.chatId!==chatId || !Number.isInteger(floor) || floor<0) return;
    linkedStages.get(kind)?.close();
    const token={chatId,floor,epoch:turnQueueEpoch};
    linkedStages.set(kind,token);
    const close=status=>{
        if (linkedStages.get(kind)!==token) return;
        linkedStages.delete(kind);
        if (typeof clearTimeout==='function') clearTimeout(token.timer);
        if (token.epoch!==turnQueueEpoch || chatId!==currentChatId()) return;
        const code=kind==='ruby' ? status==='done'?'rubyDone':'rubySkip' :
            status==='done'?'archived':status==='skip'?'skipped':'archiveFailed';
        traceFlow(code,floor,{},code==='archiveFailed'||code==='rubySkip');
        drainDeferredAutoJudge();
    };
    token.close=close;
    token.timer=setTimeout(()=>close('expired'),310000);
    token.timer?.unref?.();
    return { start:()=>{if(linkedStages.get(kind)===token) traceFlow(kind==='ruby'?'ruby':'archive',floor);},close };
}
function judgeDeferred(chatId) {
    return backgroundSuspended() || [...linkedStages.values()].some(token=>token.chatId===chatId);
}

const settledRecallLogIds = new Set();
let lastAutoJudgeNote = '';
const silentExtractJobs = new Map();
const deferredSilentJobs = new Map();
// Persist only source checksums, bounded retry counters and fixed reason codes.
const failedSilentJobs = new Map();
const profileBacklog = new Map();
// Only verified per-part payloads in this session. Never serialize prompts or
// provider responses to the job journal. The graph retains committed pieces.
const fragmentCache = new Map();
function cachePart(key,value) {
    if (fragmentCache.size>=48) fragmentCache.delete(fragmentCache.keys().next().value);
    fragmentCache.set(key,value);
}
let retryTimer = null;
let connectionHold = null;
const retryLabels = {
    missing:'当前规则下没有有效正文，请检查标签和正则', switched:'建图连接或正文规则已变化，请核对后重试', setup:'请检查建图接口配置', quota:'接口额度不足', limited:'限流或额度不足', network:'网络或服务暂不可用',
    timeout:'上次请求结果未知，请核实后重试', invalid:'返回校验未通过', length:'返回被截断',
    saveFailed:'本地保存未确认', partial:'部分提取，仍有缺口', failed:'建图尚未完成'
};
function buildRoute(s=getSettings()) {
    const api=s.summaryApi || {};
    return floorStamp({mes:JSON.stringify([api.mode,api.baseUrl,api.profileId,api.model,api.apiFormat])});
}
function bindTurnConfig(source,s=getSettings()) {
    return {...source,route:source.route ?? buildRoute(s),
        rule:source.rule ?? floorStamp({mes:JSON.stringify(currentStoryFilter(s))})};
}
function changedTurnConfig(item) {
    return item.route!==buildRoute() || item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter())});
}
function buildConnectionPaused(s) {
    return connectionHold?.route===buildRoute(s) && (!connectionHold.until || connectionHold.until>Date.now());
}
function inheritPaused(s) {
    return (!s.analysisApi?.mode || s.analysisApi.mode==='inherit') && buildConnectionPaused(s);
}
function isSilentFailureResolvedByCoverage(job, targetGraph = graph, ctx = getContext()) {
    if (!job || job.code === 'saveFailed' || unsavedGraph === job.chatId) return false;
    return Boolean(ctx?.chatId === job.chatId && targetGraph?.isCoveredFloor?.(job.floor, ctx.chat?.[job.floor], ctx.chat));
}
function failureRows(chatId, targetGraph = graph) {
    const ctx = getContext();
    return [...failedSilentJobs.values()]
        .filter(j => j.chatId === chatId && !isSilentFailureResolvedByCoverage(j, targetGraph, ctx))
        .map(j => ({
            floor:j.floor,swipe:j.swipe,stamp:j.stamp,userStamp:j.userStamp,userSwipe:j.userSwipe,
            personaStamp:j.personaStamp,code:j.code,attempt:j.attempt,due:j.due,route:j.route,rule:j.rule
        }));
}
function loadFailures(ctx,data) {
    const rows = Array.isArray(data?._failedRealtime) ? data._failedRealtime : [];
    for (const entry of rows) {
        if (!entry || !Number.isSafeInteger(entry.floor) || entry.floor<0 || !Object.hasOwn(retryLabels,entry.code)) continue;
        const source=silentSource(ctx,entry.floor);
        if (!source || !silentFailureMatches(ctx,{...entry,chatId:ctx.chatId})) continue;
        if (entry.code !== 'saveFailed' && graph.isCoveredFloor(entry.floor,ctx.chat[entry.floor],ctx.chat)) continue;
        const key=ctx.chatId+':'+entry.floor;
        if (failedSilentJobs.has(key)) continue;
        const attempt=Number.isInteger(entry.attempt) ? Math.max(1,Math.min(3,entry.attempt)) : 3;
        const due=Number.isSafeInteger(entry.due) && attempt<3 && ['network','limited','length','partial'].includes(entry.code) ? entry.due : 0;
        const restored={...source,attempt,due,code:entry.code,reason:retryLabels[entry.code],route:entry.route,rule:entry.rule};
        failedSilentJobs.set(key,restored);
        if (entry.route===buildRoute() && (['setup','quota'].includes(entry.code) || (entry.code==='limited' && due>Date.now()))) {
            connectionHold={route:entry.route,until:due,code:entry.code};
        }
        traceFlow('restored',entry.floor,{attempt},true);
    }
}
function pruneCoveredSilentFailures(targetGraph = graph, ctx = getContext(), chatId = ctx?.chatId) {
    if (!chatId || !Array.isArray(ctx?.chat) || !targetGraph) return false;
    let removed = false;
    for (const [key, item] of [...failedSilentJobs]) {
        if (item.chatId !== chatId) continue;
        if (!silentFailureMatches(ctx, item) || isSilentFailureResolvedByCoverage(item, targetGraph, ctx)) {
            failedSilentJobs.delete(key);
            removed = true;
        }
    }
    return removed;
}
function backgroundSuspended() {
    return !!foregroundChat || getSettings().pauseBackground === true || (typeof document !== 'undefined' && document.visibilityState==='hidden') ||
        (typeof navigator !== 'undefined' && navigator.onLine===false);
}
function scheduleRecovery() {
    if (retryTimer != null && typeof clearTimeout === 'function') clearTimeout(retryTimer);
    retryTimer=null;
    const s=getSettings(),ctx=getContext();
    if (!s.enabled || backgroundSuspended() || ctx?.chatId!==activeGraphChatId || !ctx?.chatId ||
        s.realtimeBuildMode==='inline' || (s.summaryApi?.mode||'tavern')==='tavern') return;
    let next=Infinity;
    for (const item of failedSilentJobs.values()) {
        if (!item.due || item.chatId!==ctx.chatId || item.route!==buildRoute(s) || !silentFailureMatches(ctx,item) ||
            item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter(s))})) continue;
        next=Math.min(next,item.due);
    }
    if (Number.isFinite(next) && typeof setTimeout === 'function') {
        retryTimer=setTimeout(()=>resumeRecovery(),Math.max(100,Math.min(2147483647,next-Date.now())));
        retryTimer?.unref?.();
    }
}
function resumeRecovery(configChanged=false) {
    const ctx=getContext(),s=getSettings();
    if (!s.enabled || !ctx?.chatId || ctx.chatId!==activeGraphChatId || backgroundSuspended()) return;
    if (configChanged) connectionHold=null;
    if (vectorFloors.size) scheduleTurnVectors(vectorFloors.values().next().value);
    drainProfileBacklog();
    drainDeferredSilentJobs();
    drainDeferredAutoJudge();
    if (s.realtimeBuildMode==='inline'|| (s.summaryApi?.mode||'tavern')==='tavern') return;
    const route=buildRoute(s);
    for (const [key,item] of [...failedSilentJobs]) {
        if (item.chatId!==ctx.chatId) continue;
        if (!silentFailureMatches(ctx,item) || isSilentFailureResolvedByCoverage(item,graph,ctx)) {failedSilentJobs.delete(key);continue;}
        const fixed=configChanged && ['setup','limited','quota'].includes(item.code);
        if ((!fixed && (!item.due || item.due>Date.now() || item.route!==route)) ||
            item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter(s))})) continue;
        if (pendingSilentTurn(ctx,item.floor)) continue;
        const source=silentSource(ctx,item.floor);
        source.attempt=fixed?1:item.attempt+1;
        source.smaller=item.code==='length';
        traceFlow('resumed',item.floor,{attempt:source.attempt});
        enqueueSilentTurnExtraction(ctx.chatId,item.floor,item.stamp,source);
    }
    scheduleRecovery();
}

// Browser reloads retire controllers and closures. Persist only selected source hashes,
// never any prompts, replies, provider settings or authorization data.
let interruptedTurns = new Map();
let staleInline = new Map();
function stageSilentRecovery(source, settings = getSettings()) {
    if (!source || !settings.enabled || settings.realtimeBuildMode === 'inline' ||
        (settings.summaryApi?.mode || 'tavern') === 'tavern') return false;
    const rec = reconcileLiveTurnSource(getContext(), source, { allowArchived: false });
    if (!rec.ok) return false;
    if (rec.rebound) {
        Object.assign(source, rec.live);
        traceFlow('rebound', source.floor);
    }
    const row = getContext().chat[source.floor];
    if (!turnEvidence(rowData(row).text, source.floor, currentStoryFilter(settings)).prose) return false;
    Object.assign(source,bindTurnConfig(source,settings));
    interruptedTurns.set(source.floor,source);
    return true;
}
function forgetPendingTurn(floor) {
    interruptedTurns.delete(floor);
    profileBacklog.delete(floor);
    failedSilentJobs.delete(currentChatId() + ':' + floor);
    abortSilentJobsForChat(currentChatId(), floor);
}
function inlineSignature(text) {
    const blocks = text?.match?.(GRAPH_BLOCKS_RE);
    return blocks?.length ? floorStamp({ mes: blocks.join('') }) : '';
}
function proseSignature(text) {
    return floorStamp({ mes: extractQueryFloorText({ mes: text || '' }).text });
}
function rejectInline(floor, msg, allSwipes = false) {
    const hashes = staleInline.get(floor) || new Set();
    for (const text of [rowData(msg).text, ...(allSwipes && Array.isArray(msg.swipes) ? msg.swipes : [])]) {
        const hash = inlineSignature(text);
        if (hash) {
            hashes.add(hash);
            for (const block of text.match(GRAPH_BLOCKS_RE)) hashes.add(floorStamp({ mes: block }));
        }
    }
    if (allSwipes) {
        for (const snap of graph.swipeBranches?.get(floor)?.values() || []) {
            for (const [, ev] of snap.events || []) if (ev.inlineStamp) hashes.add(ev.inlineStamp);
        }
        graph.swipeBranches?.delete(floor);
    }
    if (hashes.size) staleInline.set(floor, hashes);
}
function remapRealtimeSources(plan) {
    for (const map of [interruptedTurns, staleInline]) {
        const entries = [...map];
        map.clear();
        for (const [floor, entry] of entries) {
            if (!plan.exact ? floor >= plan.firstDiffIdx : plan.deleted.includes(floor)) continue;
            const next = floor - plan.deleted.filter(i => i < floor).length;
            map.set(next, map === interruptedTurns ? { ...entry, floor: next } : entry);
        }
    }
}
let silentExtractChain = Promise.resolve();
let dispatchBatch=null;
let foregroundChat='';
let foregroundExpiry=null;
function releaseForeground() {
    if (foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(foregroundExpiry);
    foregroundExpiry=null;
    if (!foregroundChat) return;
    foregroundChat='';
    resumeRecovery();
}
// Provider work has one serial queue. Never wait for this queue from a
// graph write: every provider task may itself need a write to finish.
const turnTasks = new Set();
const graphWrites = new Set();
let turnQueueEpoch = 0;
let lastSettledReply = null;
let wakeTurnWaiters = null;
let turnController = typeof AbortController === 'function' ? new AbortController() : null;
// Measure the portion of serial work that this send actually waits for.
// MESSAGE_SENT captures the selected swipe but never starts a provider task.
let preparingGeneration = null;
let turnActivity = null;
const generationStages = {
    prepare:'发送准备', graph:'建图', profiles:'角色建档', judge:'召回评分',
    recall:'记忆检索', compose:'组装提示词', check:'请求校验', after:'校验后等待'
};

function startGenerationTrace(ctx, player = null) {
    const start = nowMs();
    const chatId = ctx?.chatId;
    const rows = ctx?.chat;
    const first = rows?.[0];
    // The selected alternative is a branch identifier. The contents of #0
    // are entirely under the host's control while it assembles the request.
    const openingSwipe = first && !first.is_user && !first.is_system &&
        rows.findLastIndex(row => row && !row.is_user && !row.is_system) === 0
        ? (first.swipe_id ?? 0) : null;
    return { chatId, start, since:start, times:{}, phase:'prepare',
        floor:rows?.at(-1)?.is_user ? rows.length : null, openingSwipe, player, waiting:false };
}

function enterGenerationPhase(trace, phase) {
    if (!trace || trace.stopped || trace.phase === phase) return;
    const now = nowMs();
    trace.times[trace.phase] = (trace.times[trace.phase] || 0) + Math.max(0, now - trace.since);
    trace.phase = phase;
    trace.since = now;
}

function setTurnActivity(chatId, phase) {
    turnActivity = phase ? {chatId, phase} : null;
    if (preparingGeneration?.waiting && preparingGeneration.chatId === chatId) {
        enterGenerationPhase(preparingGeneration, phase || 'prepare');
    }
}

// Persist only fixed labels, locally generated reasons, floors and durations.
// Never put the live player row, request, exception or provider data in a trace.
function generationStats(trace, source = '', reason = '') {
    if (!trace) return;
    const now = nowMs();
    const times = {...trace.times};
    times[trace.phase] = (times[trace.phase] || 0) + Math.max(0, now - trace.since);
    const duration = ms => ms >= 1000 ? (ms / 1000).toFixed(2) + ' 秒' : Math.round(ms * 10) / 10 + ' ms';
    const label = {haro:'哈啰主动拦截', host:'酒馆停止事件', wait_timeout:'哈啰等待超时'}[source];
    const stop = label ? label + ' · ' + generationStages[trace.phase] : '';
    const lines = [
        Number.isInteger(trace.floor) && '目标楼层 #' + trace.floor,
        stop || (trace.phase === 'after' ? '哈啰已完成请求校验' : '尚未核对最终请求'),
        reason,
        trace.openingNote,
        trace.flowNote,
        trace.verifyNote,
        ...(trace.timeouts || []),
        '已观察耗时 ' + duration(Math.max(0, now - trace.start)),
        ...Object.entries(times).filter(([stage]) => stage !== 'after' || source)
            .map(([stage, ms]) => generationStages[stage] + ' ' + duration(ms))
    ];
    return {source, stop, reason, diagnostics:lines.filter(Boolean).join('\n')};
}

// A recoverable API timeout is not a cancellation of the main request.
function noteTurnTimeout(chatId, task, floor) {
    const trace = preparingGeneration;
    if (!trace?.waiting || trace.chatId !== chatId || trace.stopped) return;
    (trace.timeouts ??= new Set()).add(task + (Number.isInteger(floor) ? ' #' + floor : '') + ' 接口超时，详见操作记录');
}

function stopBeforeRecall(trace, source, reason) {
    if (trace.stopped) return;
    trace.stopped = true;
    traceFlow(source === 'host' ? 'stopped':'blocked',trace.floor,{},true,trace.chatId);
    const stats = generationStats(trace, source, reason);
    recordMemoryOp(trace.chatId, {opType:'generation_stop', floor:trace.floor, title:stats.stop, summary:reason, stats});
    refreshMemoryPanel();
}

function resetTurnQueue() {
    turnQueueEpoch++;
    clearDeferredAutoJudge();
    for (const token of [...linkedStages.values()]) token.close();
    openingWork = null;
    if (vectorTimer!=null && typeof clearTimeout==='function') clearTimeout(vectorTimer);
    vectorTimer=null;
    vectorFloors.clear();
    fragmentCache.clear();
    profileBacklog.clear();
    preparingGeneration = null;
    turnActivity = null;
    lastSettledReply = null;
    turnController?.abort();
    turnController = typeof AbortController === 'function' ? new AbortController() : null;
    silentExtractChain = Promise.resolve();
    dispatchBatch=null;
    foregroundChat='';
    if (foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(foregroundExpiry);
    foregroundExpiry=null;
    turnTasks.clear();
    notifyTurnWaiters();
}
function notifyTurnWaiters() {
    const wake = wakeTurnWaiters;
    wakeTurnWaiters = null;
    wake?.resolve();
}
function watchTurnTask(chatId, task) {
    const token = { chatId };
    turnTasks.add(token);
    const finish = () => { turnTasks.delete(token); notifyTurnWaiters(); };
    let result;
    try { result = task(); } catch (err) { finish(); throw err; }
    return Promise.resolve(result).finally(finish);
}
// One worker per live epoch. New graph work passes queued scoring and
// embedding tasks, never a running request. Every fourth pick is oldest-first.
async function dispatchTurns(batch) {
    let picked=0;
    while (batch.queue.length) {
        let index=0;
        if (++picked % 4) {
            for (let i=1;i<batch.queue.length;i++) {
                if (batch.queue[i].priority < batch.queue[index].priority) index=i;
            }
        }
        const [entry]=batch.queue.splice(index,1);
        try { entry.resolve(await entry.run()); }
        catch (err) { entry.reject(err); }
        finally { entry.release?.(); }
    }
    if (dispatchBatch===batch) dispatchBatch=null;
    batch.finish();
}
function queueTurnTask(chatId, phase, task, priority = ({graph:0,profiles:1,judge:2,vector:3})[phase] ?? 2, release=null) {
    const epoch = turnQueueEpoch;
    const signal = turnController?.signal;
    const run = async () => {
        if (currentChatId() !== chatId || activeGraphChatId !== chatId ||
            !getSettings().enabled || turnQueueEpoch !== epoch || signal?.aborted) return;
        setTurnActivity(chatId, phase);
        try { return await task(signal); }
        finally { if (turnQueueEpoch === epoch) setTurnActivity(chatId, null); }
    };
    if (!dispatchBatch) {
        const batch=dispatchBatch={queue:[]};
        silentExtractChain=new Promise(resolve=>{batch.finish=resolve;});
        Promise.resolve().then(()=>dispatchTurns(batch));
    }
    const result=watchTurnTask(chatId,()=>new Promise((resolve,reject)=>{
        dispatchBatch.queue.push({run,resolve,reject,priority,release});
    }));
    result.catch(err=>log('本轮后台任务异常',err?.name));
    return result;
}
function rubyBusy(chatId) {
    try { return Boolean(globalThis.__taRubyAnalysisBusy?.(chatId)); } catch { return false; }
}
function turnBusy(chatId) {
    return Boolean(chatId && (backfillJob?.chatId === chatId || recallJudgeJob?.chatId === chatId ||
        [...turnTasks, ...graphWrites, ...silentExtractJobs.values(), ...deferredSilentJobs.values()]
            .some(job => job.chatId === chatId)));
}

function failedTail(chatId, allowOpeningFailure = false) {
    const ctx = getContext();
    if (!failedSilentJobs.size || !chatId || chatId !== ctx?.chatId) return false;
    const floor = ctx.chat?.findLastIndex(row => row && !row.is_user && !row.is_system);
    if (allowOpeningFailure && floor === 0 && isCardOpening(ctx.chat[0])) return false;
    return silentFailureMatches(ctx,failedSilentJobs.get(chatId + ':' + floor),true);
}

function hasSettledReply(chatId,floor) {
    return Boolean(lastSettledReply?.chatId === chatId && lastSettledReply.floor === floor &&
        silentFailureMatches(getContext(),lastSettledReply,true) && !turnBusy(chatId) && !failedTail(chatId));
}

// The host may ignore AbortSignal. Retire the awaiter as well, and remove
// listeners/timers on every path, including a successful chunk.
async function boundedTurnWait(promise, ms, signal, onTimeout) {
    let timer, cancel;
    const limit = new Promise((_, reject) => {
        cancel = () => reject(Object.assign(Error('本轮已取消'), { name: 'AbortError' }));
        if (signal?.aborted) { cancel(); return; }
        signal?.addEventListener?.('abort', cancel, { once:true });
        if (typeof setTimeout === 'function') timer = setTimeout(() => {
            reject(Object.assign(Error('本轮任务超时'), { code: 'TURN_TIMEOUT' }));
            onTimeout?.();
        }, ms);
    });
    try { return await Promise.race([promise, limit]); }
    finally {
        if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer);
        signal?.removeEventListener?.('abort', cancel);
    }
}

function abortSilentJobsForChat(chatId, floorIndex = null) {
    for (const [key, entry] of [...silentExtractJobs.entries()]) {
        if (chatId && entry.chatId !== chatId) continue;
        if (Number.isInteger(floorIndex) && entry.floor !== floorIndex) continue;
        if (chatId && entry.stamp && !silentFailureMatches(getContext(),entry,true))
            traceFlow('rejected',entry.floor,{id:traceId(entry.floor,entry.swipe,entry.stamp),swipe:entry.swipe+1},true,entry.chatId);
        try { entry.controller?.abort(); } catch { /* ignore */ }
        silentExtractJobs.delete(key);
    }
    for (const [key, entry] of [...deferredSilentJobs.entries()]) {
        if (chatId && entry.chatId !== chatId) continue;
        if (Number.isInteger(floorIndex) && entry.floor !== floorIndex) continue;
        deferredSilentJobs.delete(key);
    }
}

function drainDeferredSilentJobs() {
    drainProfileBacklog();
    if (!deferredSilentJobs.size || backfillJob || recallJudgeJob || backgroundSuspended()) return;
    const ctx = getContext();
    if (!ctx || detectTransAmPresence(ctx, globalThis).busy || rubyBusy(ctx.chatId)) return;
    const cid = currentChatId();
    if (!cid || activeGraphChatId !== cid) return;
    const toRun = [];
    for (const [key, entry] of [...deferredSilentJobs.entries()]) {
        if (entry.chatId !== cid) {
            deferredSilentJobs.delete(key);
            continue;
        }
        deferredSilentJobs.delete(key);
        toRun.push(entry);
    }
    for (const {manualRetry, ...entry} of toRun) {
        const rec = reconcileLiveTurnSource(ctx, entry, { allowArchived: false });
        if (!rec.ok) {
            traceFlow('rejected', entry.floor);
            continue;
        }
        const liveEntry = rec.rebound ? { ...entry, ...rec.live } : entry;
        if (rec.rebound) traceFlow('rebound', entry.floor);
        enqueueSilentTurnExtraction(liveEntry.chatId, liveEntry.floor, liveEntry.stamp, liveEntry, manualRetry);
    }
}

function collectUnseededParticipants(participantNames = [], targetGraph = graph) {
    if (!Array.isArray(participantNames) || !participantNames.length) return [];
    const out = [];
    const seen = new Set();
    for (const raw of participantNames) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const resolved = targetGraph.resolveNpcId(raw);
        if (!resolved || seen.has(resolved) || !targetGraph.npcs.has(resolved)) continue;
        // Check the matched source hash, even for previously seeded roles.
        seen.add(resolved);
        out.push(resolved);
    }
    return out;
}

async function syncNpcProfileFromLore(chatId, npcId, { shared = null, floorIndex = null, force = false, expectedStamp = null, source = null, expectedProse = null, filter = null, pendingRefusedGrants = null, signal = null } = {}) {
    if (!chatId || !npcId || activeGraphChatId !== chatId || currentChatId() !== chatId) {
        return { ok: false, reason: 'inactive_chat' };
    }
    const initSettings = getSettings();
    if (!force && !initSettings.enabled) {
        return { ok: false, reason: 'disabled' };
    }
    const resolved = graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    if (!npc) return { ok: false, reason: 'missing_npc' };
    const ctx = getContext();
    if (!ctx) return { ok: false, reason: 'no_context' };
    const profileFilter = filter || currentStoryFilter(initSettings);
    let liveStamp = expectedStamp;
    let sourceRef = null;
    let lockedProse = expectedProse;
    if (!force && (expectedStamp || source) && Number.isInteger(floorIndex)) {
        if (source) {
            const ref = { ...source, chatId, floor: floorIndex, ...(expectedStamp ? { stamp: expectedStamp } : {}) };
            const rec = reconcileLiveTurnSource(ctx, ref, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
            if (!rec.ok) {
                traceFlow('rejected', floorIndex);
                return { ok: false, reason: 'floor_changed' };
            }
            sourceRef = rec.live;
            liveStamp = rec.live.stamp;
            if (rec.rebound) traceFlow('rebound', floorIndex);
        } else {
            const liveFloor = ctx.chat?.[floorIndex];
            if (!liveFloor || floorStamp(liveFloor) !== expectedStamp) {
                traceFlow('rejected', floorIndex);
                return { ok: false, reason: 'floor_changed' };
            }
            sourceRef = silentSource(ctx, floorIndex, true);
        }
        if (lockedProse == null && ctx.chat?.[floorIndex]) {
            lockedProse = turnEvidence(rowData(ctx.chat[floorIndex]).text, floorIndex, profileFilter).prose;
        }
    }

    traceFlow('checkProfile',floorIndex);
    const load=()=>boundedTurnWait(collectCharacterLoreEntries(ctx,{excludeBooks:[summaryBook(ctx)]}),20000,signal);
    let entries;
    try { entries=await (shared ? (shared.promise ??= load()) : load()); }
    catch { entries=[]; entries.incomplete=true; }
    if (signal?.aborted || currentChatId() !== chatId) return {ok:false,reason:'chat_changed'};
    const match = matchLoreEntriesForNpc(entries, npc.name || resolved, npc.aliases || []);
    if (!match.matched.length) {
        const state=entries.incomplete?'waiting':'missing';
        traceFlow(state==='waiting'?'waitBook':'noMatch',floorIndex,{},state==='waiting');
        if (!force && (npc.profile?.loreStatus!==state || (state==='missing' && entries.bookRead && npc.profile?.loreEntryHash))) await enqueueGraphWrite(chatId,async()=>{
            const liveCtx = getContext();
            if (signal?.aborted || activeGraphChatId!==chatId || graph.npcs.get(resolved)!==npc) return;
            if (sourceRef) {
                const rec = reconcileLiveTurnSource(liveCtx, sourceRef, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
                if (!rec.ok) { traceFlow('rejected', floorIndex); return; }
                if (rec.rebound) { sourceRef = rec.live; liveStamp = rec.live.stamp; traceFlow('rebound', floorIndex); }
            }
            activeWriteContext.floor=floorIndex;
            // Only a complete, readable book can establish that a former
            // source is gone. Story and manual fields have independent owners.
            const patch={};
            if (state==='missing' && entries.bookRead && npc.profile?.loreEntryHash) {
                const {fields}=graph.getNpcProfileHistory(resolved);
                for (const [field,ref] of Object.entries(fields)) {
                    if (ref.source==='lorebook' && npc.profile[field]) patch[field]=null;
                }
            }
            const withdrawn=Object.keys(patch).length;
            graph.updateNpcProfile(resolved,patch, {floor:floorIndex,source:'lorebook',loreStatus:state,
                loreSeeded:false,...(state==='missing' && entries.bookRead ? {loreEntryHash:''}:{})});
            if (withdrawn) traceFlow('withdrawn',floorIndex,{fields:withdrawn});
            await persistCurrentGraph(chatId);
        });
        return {ok:false,reason:entries.incomplete?'lore_unavailable':'no_lore_match'};
    }
    if (!force && !entries.incomplete && npc.profile?.loreSeeded && npc.profile?.loreEntryHash === match.hash) {
        traceFlow('unchanged',floorIndex);
        return { ok: true, skipped: true, reason: 'already_seeded' };
    }

    const s = getSettings();
    if (!force && !s.enabled) return { ok: false, reason: 'disabled' };
    const rawMsg = Number.isInteger(floorIndex) && ctx.chat?.[floorIndex]
        ? rowData(ctx.chat[floorIndex]).text
        : '';
    // 修复 #17：严格遵守正文提取规则；规则过滤结果为空时绝不回退发送被排除的原始正文
    const encounterText = rawMsg
        ? (extractQueryFloorText({ is_user: Boolean(ctx.chat?.[floorIndex]?.is_user), mes: rawMsg }, currentStoryFilter(s), floorIndex)?.text || '')
        : '';

    const loreUserName = String(ctx?.name1 || '').trim();
    const rawLoreCharName = String(ctx?.name2 || '').trim();
    const loreCharName = rawLoreCharName && !looksLikeCardTitleLabel(rawLoreCharName) ? rawLoreCharName : '';
    const resolvedLoreText = resolveLorePlaceholders(match.combinedText, {
        userName: loreUserName,
        charName: loreCharName
    });

    let extracted = null;
    const {kind, config} = analysisProvider(s);
    const canUseSubApi = config.mode !== 'tavern';
    if (canUseSubApi && (force || !inheritPaused(s))) {
        if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
        try {
            const msgs = buildLoreProfileMessages(npc.name || resolved, npc.aliases || [], encounterText, resolvedLoreText);
            const loreSys = buildBackfillSystemPrompt(msgs[0].content, {
                mode: config.mode,
                customSystemPrefix: config.customSystemPrefix || ''
            });
            const raw = await traceApiCall('世界书建档', ctx, diagnostics => boundedTurnWait(generateSummary(config, {
                kind,
                systemPrompt: loreSys,
                prompt: msgs[1].content,
                diagnostics,
                responseLength: 512,
                timeoutMs: 60000, signal
            }, ctx), 60000, signal), floorIndex);
            if (signal?.aborted || activeGraphChatId !== chatId || currentChatId() !== chatId) return { ok: false, reason: 'chat_changed' };
            if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
            extracted = parseLoreProfileResponse(raw, npc.name || resolved);
        } catch (err) {
            if (signal?.aborted) return {ok:false,reason:'chat_changed'};
            log('副 API 对齐世界书档案失败，回退本地启发式提取:', err?.message || err);
        }
    }
    const partial = entries.incomplete || (canUseSubApi && !extracted);
    if (!extracted) {
        if (partial) traceFlow('fallback',floorIndex,{},true);
        extracted = heuristicExtractProfileFromLore(npc.name || resolved, resolvedLoreText);
    }
    if (extracted && (loreUserName || loreCharName)) {
        for (const field of ['role', 'appearance', 'status', 'publicTraits', 'privateTraits']) {
            if (typeof extracted[field] === 'string' && extracted[field]) {
                extracted[field] = resolveLorePlaceholders(extracted[field], {
                    userName: loreUserName,
                    charName: loreCharName
                });
            }
        }
    }

    const res = await enqueueGraphWrite(chatId, async () => {
        if (signal?.aborted || activeGraphChatId !== chatId || currentChatId() !== chatId || !graph.npcs.has(resolved)) {
            return { changed: false, npcId: resolved };
        }
        if (!force && !getSettings().enabled) {
            return { changed: false, npcId: resolved };
        }
        const liveCtx = getContext();
        let commitRec = null;
        if (!force && sourceRef && Number.isInteger(floorIndex)) {
            commitRec = reconcileLiveTurnSource(liveCtx, sourceRef, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
            if (!commitRec.ok) {
                traceFlow('rejected', floorIndex);
                return { changed: false, npcId: resolved, staleFloor: true };
            }
            if (commitRec.rebound) {
                sourceRef = commitRec.live;
                liveStamp = commitRec.live.stamp;
                traceFlow('rebound', floorIndex);
            }
        }
        activeWriteContext.floor=floorIndex;
        const upd = graph.updateNpcProfile(resolved, extracted, {
            floor: Number.isInteger(floorIndex) ? floorIndex : null,
            source: 'lorebook',
            // An existing dated seed must stay replayable after a refresh.
            recordRevision: !force || Boolean(graph.npcs.get(resolved)?.profile?.revisions?.some(r => r.source === 'lorebook')),
            onlyEmpty: false,
            allowAbilities: true,
            addAliases: extracted.aliases || [],
            addAbilities: extracted.abilities || [],
            loreSeeded: !partial,
            loreStatus:partial?'partial':canUseSubApi?'ready':'local',
            loreEntryHash: match.hash
        });
        if (upd.preservedFields?.length) traceFlow('protected',floorIndex,{fields:upd.preservedFields.length});
        let retriedGranted = 0;
        // 修复 #18：若世界书为首秀角色补入了新专长，且登场楼指纹未变（或仅脚本元信息改写），立即重审首秀楼因缺少专长而被拒的授权
        if (upd.addedAbilities?.length > 0 && Array.isArray(pendingRefusedGrants) && pendingRefusedGrants.length > 0) {
            const forThisNpc = pendingRefusedGrants.filter(g => g && graph.resolveNpcId(g.npcId) === resolved);
            if (forThisNpc.length > 0) {
                const stillRefused = graph.applyGrants(forThisNpc);
                retriedGranted = Math.max(0, forThisNpc.length - stillRefused.length);
                const turn = realtimeEventAt(graph, floorIndex);
                if (turn?.refusedGrantCount && (turn.floorStamp === liveStamp || (commitRec?.ok && turn.floorStamp === expectedStamp))) {
                    if (liveStamp && turn.floorStamp !== liveStamp) turn.floorStamp = liveStamp;
                    turn.refusedGrantCount = Math.max(0, turn.refusedGrantCount - retriedGranted);
                    if (!turn.refusedGrantCount && turn.coverageComplete &&
                        matchesTurn(turn, silentSource(liveCtx, floorIndex, true))) {
                        for (const floor of turn.coveredPairFloors || []) {
                            if (liveCtx.chat[floor]) graph.coveredFloors.set(floor, floorStamp(liveCtx.chat[floor]));
                        }
                    }
                }
            }
        }
        if (upd.changed || retriedGranted > 0) {
            traceFlow('profile',floorIndex,{profiles:1,grants:retriedGranted});
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, {
                opType: 'npc_profile',
                floor: Number.isInteger(floorIndex) ? floorIndex : undefined,
                title: `世界书角色建档 · ${resolved}`,
                summary: `已从 ${match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${canUseSubApi ? '' : '（本地提取）'}${retriedGranted > 0 ? ` · 补授首秀专长记忆 ${retriedGranted} 条` : ''}`
            });
            updateStatus();
        }
        return { ...upd, retriedGranted, stamp: liveStamp, source: sourceRef };
    });
    return { ok: !res?.staleFloor, changed: Boolean(res?.changed || res?.retriedGranted > 0), matchedCount: match.matched.length,
        profile: res?.profile, preservedFields: res?.preservedFields || [], stamp: res?.stamp || liveStamp, source: res?.source || sourceRef };
}

function drainProfileBacklog() {
    const ctx=getContext();
    if (!ctx?.chatId || activeGraphChatId!==ctx.chatId || backgroundSuspended() || backfillJob ||
        detectTransAmPresence(ctx,globalThis).busy || rubyBusy(ctx.chatId)) return;
    for (const [floor,pending] of profileBacklog) {
        profileBacklog.delete(floor);
        const rec = reconcileLiveTurnSource(ctx, pending.source, {
            allowArchived: false, filter: pending.options?.filter, expectedProse: pending.options?.expectedProse ?? null
        });
        if (!rec.ok) continue;
        const liveOptions = rec.rebound
            ? { ...pending.options, expectedStamp: rec.live.stamp, source: rec.live }
            : { ...pending.options, source: pending.options?.source || rec.live };
        if (rec.rebound) traceFlow('rebound', floor);
        enqueueNpcLoreProfileSync(ctx.chatId,pending.ids,floor,liveOptions);
    }
}
function recheckRecentProfiles() {
    const ctx=getContext();
    if (!getSettings().enabled || !getSettings().autoSeedProfileFromLore || !ctx?.chatId ||
        activeGraphChatId!==ctx.chatId || awaitingOpeningReply(ctx.chat)) return;
    const seen=new Set();
    const filter = currentStoryFilter();
    for (let i=ctx.chat.length-1;i>=Math.max(0,ctx.chat.length-16);i--) {
        const event=realtimeEventAt(graph,i);
        const source=silentSource(ctx,i);
        if (!matchesTurn(event,source)) continue;
        const ids=collectUnseededParticipants(event.participants).filter(id=>!seen.has(id));
        if (!ids.length) continue;
        for (const id of ids) seen.add(id);
        const expectedProse = turnEvidence(rowData(ctx.chat[i]).text, i, filter).prose;
        profileBacklog.set(i,{source,ids,options:{expectedStamp:source.stamp,source,expectedProse,filter,refusedGrants:[]}});
    }
    drainProfileBacklog();
}

async function runTurnProfiles(chatId, npcIds, floorIndex, {expectedStamp, source = null, expectedProse = null, filter = null, refusedGrants}, signal) {
    if (!signal?.aborted) setTurnActivity(chatId, 'profiles');
    const shared={};
    let liveStamp = expectedStamp;
    let liveSource = source;
    for (const nid of new Set(npcIds.filter(Boolean))) {
        const settings = getSettings();
        if (signal?.aborted || !settings.enabled || settings.autoSeedProfileFromLore === false ||
            currentChatId() !== chatId || activeGraphChatId !== chatId) return;
        if (backgroundSuspended() || backfillJob || rubyBusy(chatId) || detectTransAmPresence(getContext(),globalThis).busy) {
            const liveCtx = getContext();
            const ref = liveSource || (Number.isInteger(floorIndex) && liveCtx?.chat?.[floorIndex]
                ? { ...silentSource(liveCtx, floorIndex, true), ...(liveStamp ? { stamp: liveStamp } : {}) } : null);
            const rec = ref ? reconcileLiveTurnSource(liveCtx, ref, { allowArchived: false, filter, expectedProse }) : { ok: false };
            if (rec.ok) {
                profileBacklog.set(floorIndex,{source:rec.live,ids:npcIds,options:{expectedStamp:rec.live.stamp,source:rec.live,expectedProse,filter,refusedGrants}});
            }
            return;
        }
        try {
            const res = await syncNpcProfileFromLore(chatId, nid, {
                shared, floorIndex, expectedStamp: liveStamp, source: liveSource, expectedProse, filter, pendingRefusedGrants: refusedGrants, signal
            });
            if (res?.stamp) liveStamp = res.stamp;
            if (res?.source) liveSource = res.source;
        } catch (err) { log('角色世界书建档异常:', nid, err?.message || err); }
    }
}

function enqueueNpcLoreProfileSync(chatId, npcIds = [], floorIndex = null, options = {}) {
    if (!chatId || !npcIds.length || !getSettings().enabled || getSettings().autoSeedProfileFromLore === false) return;
    queueTurnTask(chatId, 'profiles', signal => runTurnProfiles(chatId, npcIds, floorIndex, options, signal),
        options.refusedGrants?.length ? 0:1);
}

// Automatic archival can complete between receipt and commit. Never start a new
// provider request for a hidden reply, or treat manual /hide as automatic archival.
function canReadRealtimeReply(msg, allowArchived = false) {
    if (!msg || msg.is_user || msg.extra?.type === 'narrator' || hasManualHideMark(msg)) return false;
    if (!msg.is_system && !msg.is_hidden) return true;
    if (!allowArchived) return false;
    const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
    const flags = [msg, msg.extra, swipe, swipe?.extra].filter(Boolean);
    return flags.some(f => f[GHOST_HIDE_META_KEY] === true || f.transam_summary_hidden === true || f.ta_big_summary_v1?.batch);
}

// A character card can expose the first greeting at CHAT_CHANGED, send
// MESSAGE_RECEIVED(0, 'first_message') again and reuse the row on every swipe.
// A generated reply moved to #0 by a deletion is still a normal reply.
function isCardOpening(first) {
    if (!canReadRealtimeReply(first) || first.gen_started || first.gen_finished) return false;
    // TRANS-AM may leave the previous swipe's backup on the live row.
    // Only a currently folded message (with or without its original) is history.
    return !missingFoldedOriginal(first) && rowData(first).text === (first.mes ?? '');
}

function browsingOpening(rows) {
    return Array.isArray(rows) && isCardOpening(rows[0]) &&
        !rows.some((row, i) => i > 0 && row && !row.is_system && !row.is_hidden &&
            (row.mes?.trim?.() || row.extra?.media?.length || row.extra?.file));
}

// TauriTavern can emit MESSAGE_RECEIVED on a streaming error with the
// original "..." placeholder still in the assistant row.
function isOpeningResponse(row) {
    if (!canReadRealtimeReply(row, true) || row.extra?.tool_invocations?.length) return false;
    const text = row.mes?.trim?.();
    return Boolean(text && text !== '...');
}

// On a failed send the player line may already be saved without a reply.
function awaitingOpeningReply(rows) {
    return Array.isArray(rows) && isCardOpening(rows[0]) &&
        !rows.some((row, i) => i > 0 && isOpeningResponse(row));
}

// RECEIVED, ENDED, a swipe or an edit can all report the same reply while
// the greeting is being extracted. Keep only the current selection.
function updateOpeningReply(ctx, floor, capturedRecall = null) {
    const batch = openingWork;
    if (!batch || batch.source.chatId !== ctx.chatId || batch.reply.floor !== floor) return false;
    if (!isOpeningResponse(ctx.chat[floor])) return true;
    if (!silentFailureMatches(ctx, batch.reply, true)) {
        batch.reply = silentSource(ctx, floor, true);
        batch.capturedRecall = capturedRecall;
    } else if (capturedRecall) {
        batch.capturedRecall = capturedRecall;
    }
    return true;
}

function deferOpening(ctx) {
    if (!awaitingOpeningReply(ctx?.chat)) return false;
    if (ctx.chatId && ctx.chatId === activeGraphChatId) {
        deferredOpeningChatId = ctx.chatId;
        openingWork = null;
        forgetPendingTurn(0);
        // While the first response is being prepared keep the live swipe
        // identifier and receipt. No prompt/body checks are needed for #0.
        if (!browsingOpening(ctx.chat)) return true;
        preparingGeneration = null;
        lastSettledReply = null;
        pendingRecallContext = null;
        lastInterceptorSnapshot = null;
        regenerationSource = null;
    }
    return true;
}

// Only a delivered assistant reply can claim the pending greeting. Never
// hold the host's MESSAGE_RECEIVED event open for a provider request.
function receiptKey(chatId) {
    return 'haro.received.'+floorStamp({mes:String(chatId)});
}
// More than one response may arrive while IndexedDB is busy. Do not let a
// later receipt erase an earlier one before either local write commits.
function readReceipts(key) {
    try {
        const data=JSON.parse(globalThis.localStorage?.getItem(key) || '[]');
        return (Array.isArray(data) ? data : [data]).slice(-32).filter(r=>r?.source);
    } catch { return []; }
}
function saveReceipt(ctx,source) {
    const key=receiptKey(source.chatId);
    const receipt={key,uid:ctx.chatMetadata?.epistemic_graph_uid || '',source:bindTurnConfig(source),
        opening:deferredOpeningChatId===source.chatId ? silentSource(ctx,0):null};
    try {
        const queue=readReceipts(key).filter(r=>r.source.floor!==source.floor);
        globalThis.localStorage?.setItem(key,JSON.stringify([...queue.slice(-31),receipt]));
    } catch { /* graph journal still applies */ }
    return receipt;
}
function forgetReceipt(ctx,receipt) {
    if (!receipt || ctx?.chatId!==receipt.source.chatId || unsavedGraph===receipt.source.chatId) return;
    const key=receiptKey(receipt.source.chatId);
    try {
        const ls=globalThis.localStorage;
        const queue=readReceipts(key).filter(r=>JSON.stringify(r)!==JSON.stringify(receipt));
        if (queue.length) ls?.setItem(key,JSON.stringify(queue));
        else ls?.removeItem(key);
    } catch { /* restricted storage */ }
}
async function recoverReceipt(ctx) {
    if (!getSettings().enabled || !ingestReply) return;
    const queue=readReceipts(receiptKey(ctx.chatId));
    for (const receipt of queue) {
        if (currentChatId()!==ctx.chatId || activeGraphChatId!==ctx.chatId || !getSettings().enabled) return;
        const {source,opening}=receipt;
        if (source.chatId!==ctx.chatId || !Number.isInteger(source.floor) || source.floor<=0 ||
            (receipt.uid && receipt.uid!==ctx.chatMetadata?.epistemic_graph_uid) ||
            !silentFailureMatches(ctx,source) || (opening && !silentFailureMatches(ctx,opening))) continue;
        if (!pendingSilentTurn(ctx,source.floor) && !matchesTurn(realtimeEventAt(graph,source.floor),source) &&
            !failedSilentJobs.has(ctx.chatId+':'+source.floor)) {
            traceFlow('restored',source.floor);
            const live=silentSource(ctx,source.floor);
            if (source.route && source.rule && changedTurnConfig(source)) {
                for (const item of [opening,live].filter(Boolean)) {
                    if (matchesTurn(realtimeEventAt(graph,item.floor),item) || pendingSilentTurn(ctx,item.floor)) continue;
                    recordSilentFailure(item,retryLabels.switched,null,{stage:'config'});
                }
                await enqueueGraphWrite(ctx.chatId,()=>persistCurrentGraph(ctx.chatId));
            } else await watchTurnTask(ctx.chatId,()=>opening ? ingestFirstReply(ctx,live,null):ingestReply(ctx,live.floor,null));
        }
        forgetReceipt(ctx,receipt);
    }
}
async function ingestFirstReply(ctx, reply, capturedRecall) {
    const {chatId, floor} = reply;
    deferredOpeningChatId = '';
    const source = silentSource(ctx, 0);
    const prior = realtimeEventAt(graph, 0);
    if (!source || !isCardOpening(ctx.chat[0]) || matchesTurn(prior, source) ||
        (!prior && graph.isCoveredFloor(0, ctx.chat[0], ctx.chat)) ||
        silentFailureMatches(ctx, failedSilentJobs.get(chatId + ':0'))) {
        return ingestReply(ctx, floor, capturedRecall);
    }
    const batch = openingWork = { source, reply, capturedRecall, profiles:[], ready:false };
    try {
        if (!pendingSilentTurn(ctx, 0)) await ingestReply(ctx, 0, null, batch);
    } catch {
        // A failed local opening write cannot swallow an already delivered reply.
        if (openingWork === batch && silentFailureMatches(getContext(), source)) {
            recordSilentFailure(source, '开场白写入或保存失败', null, {stage:'save'});
        }
    }
    batch.ready = true;
    return finishOpeningWork(batch);
}

function finishOpeningWork(batch) {
    if (!batch?.ready || openingWork !== batch) return;
    const ctx = getContext();
    const {source, reply, capturedRecall} = batch;
    openingWork = null;
    if (!getSettings().enabled || activeGraphChatId !== source.chatId || currentChatId() !== source.chatId) return;
    const liveReply = silentSource(ctx, reply.floor, true);
    if (!liveReply || !isOpeningResponse(ctx.chat?.[reply.floor])) {
        traceFlow('rejected', reply.floor);
        return;
    }
    if (pendingSilentTurn(ctx, liveReply.floor) ||
        matchesTurn(realtimeEventAt(graph, liveReply.floor), liveReply)) return;
    // Host scripts (e.g. TRANS-AM / MVU / Tavern Helper) may rewrite #0 or #2
    // metadata in-place while #0 is saving without emitting MESSAGE_EDITED.
    // Still ingest the live first reply instead of silently dropping it.
    if (liveReply.stamp !== reply.stamp) traceFlow('rebound', liveReply.floor);
    const sameBranch = liveReply.swipe === reply.swipe &&
        liveReply.userStamp === reply.userStamp && liveReply.userSwipe === reply.userSwipe;
    const liveRecall = sameBranch ? capturedRecall : null;
    return watchTurnTask(source.chatId, () => ingestReply(ctx, liveReply.floor, liveRecall, batch)).catch(err => {
        log('首条回复写入失败', err?.name);
        if (getSettings().enabled && reconcileLiveTurnSource(getContext(), liveReply, { allowArchived: false }).ok) {
            recordSilentFailure(liveReply, '本地图谱写入或保存失败', null, {stage:'save'});
        }
    });
}

function recordSilentFailure(source, reason, diagnostics, job={}, error={}) {
    const {chatId, floor} = source;
    const http=Number(error?.status || job.http);
    const timeout=/超时/.test(reason) || error?.name==='TimeoutError' || error?.code==='TURN_TIMEOUT';
    const code = job.stage==='scope' ? 'missing' : job.stage==='config' ? 'switched' : job.stage==='save' ? 'saveFailed' :
        [400,401,403,404].includes(http) || reason.includes('配置无效') ? 'setup' :
        job.lastInfo?.providerCode==='insufficient_quota' || error?.code==='insufficient_quota' ? 'quota' :
        http===429 ? 'limited' : timeout ? 'timeout' :
        http>=500 || /网络|跨域/.test(reason) ? 'network' :
        error?.code==='MODEL_OUTPUT_LIMIT' ? 'length' : job.partial ? 'partial' :
        job.stage==='validate'||job.stage==='decode' ? 'invalid':'failed';
    const attempt=job.attempt || 1;
    const retryable= ['network','limited'].includes(code) || (code==='length' && attempt===1 && job.bodyChars>700);
    const delay=code==='limited' ? Math.max(1000,Number(error?.retryAfterMs || job.retryAfterMs)||60000) :
        (attempt===1 ? 10000:60000)+Math.floor(Math.random()*1500);
    const due=retryable && attempt<3 ? Date.now()+delay:0;
    const route=job.route || buildRoute();
    const rule=job.rule || floorStamp({mes:JSON.stringify(currentStoryFilter())});
    if (['setup','limited','quota'].includes(code)) connectionHold={route,code,until:code==='limited'?Date.now()+delay:0};
    failedSilentJobs.set(chatId + ':' + floor, {...source, reason, code, attempt, due,route,rule});
    traceFlow(code,floor,{...apiFlowFields(job.lastInfo),attempt,http,ms:job.start!=null?Math.round(nowMs()-job.start):null,
        calls:job.callCount||0},true,chatId);
    if (due) traceFlow('retry',floor,{seconds:Math.ceil(delay/1000),attempt:attempt+1},true,chatId);
    else if(attempt>=3) traceFlow('manual',floor,{attempt},true,chatId);
    const action=due?'约 '+Math.ceil(delay/1000)+' 秒后复核来源并重试':code==='setup'?'检查接口设置后恢复':code==='quota'?'补充额度后手动重试':
        code==='saveFailed'?'优先重试本地保存':'自动重试已停止，请按需手动处理';
    diagnostics=[diagnostics || reason,action].join('\n');
    scheduleRecovery();
    if (!job.partial) recordMemoryOp(chatId, {
        opType:'ingest_failed', floor, title:floor === 0 ? '开场白建图失败' : '后台建图失败',
        summary:reason, stats:{diagnostics:diagnostics || reason}
    });

    refreshMemoryPanel();
}

function pairedPlayer(prev) {
    return prev?.is_user && !prev.is_system && !prev.is_hidden && !hasManualHideMark(prev)
        ? { userStamp: floorStamp(prev), userSwipe: prev.swipe_id ?? 0 }
        : { userStamp: null, userSwipe: null };
}

// Capture the selected reply and its paired user before queueing, not after waiting for another job.
function silentSource(ctx, floor, allowArchived = false) {
    const msg = ctx?.chat?.[floor];
    if (!canReadRealtimeReply(msg, allowArchived)) return null;
    return {
        chatId: ctx.chatId, floor, swipe: msg.swipe_id ?? 0, stamp: floorStamp(msg),
        personaStamp:personaStamp(ctx,ctx.chat[floor - 1]),
        ...pairedPlayer(ctx.chat[floor - 1])
    };
}

function silentFailureMatches(ctx, job, allowArchived = false) {
    const live = job && silentSource(ctx, job.floor, allowArchived);
    return Boolean(live && live.chatId === job.chatId && live.swipe === job.swipe &&
        (job.personaStamp == null || job.personaStamp === live.personaStamp) &&
        live.stamp === job.stamp && live.userStamp === job.userStamp && live.userSwipe === job.userSwipe);
}

// Reconcile a live chat row against a captured turn source when host scripts
// (TRANS-AM, MVU, Tavern Helper) mutate message objects or non-story metadata
// in-place without emitting MESSAGE_EDITED. Branch identity (chat, floor,
// swipe, paired player prompt, persona) MUST remain identical; if story prose
// was already read (expectedProse != null), extracted prose MUST match exactly.
function reconcileLiveTurnSource(ctx, ref, { allowArchived = false, filter = null, expectedProse = null } = {}) {
    if (!ctx || !ref || !Number.isInteger(ref.floor)) return { ok: false, reason: 'invalid' };
    if (silentFailureMatches(ctx, ref, allowArchived)) {
        return { ok: true, live: ref, rebound: false };
    }
    const live = silentSource(ctx, ref.floor, allowArchived);
    if (!live || live.chatId !== ref.chatId || live.swipe !== ref.swipe) {
        return { ok: false, reason: 'branch_changed' };
    }
    if (ref.personaStamp != null && live.personaStamp !== ref.personaStamp) {
        return { ok: false, reason: 'persona_changed' };
    }
    if (ref.userStamp !== undefined && (live.userStamp !== ref.userStamp || live.userSwipe !== ref.userSwipe)) {
        return { ok: false, reason: 'user_changed' };
    }
    if (expectedProse != null) {
        const liveMsg = ctx.chat?.[ref.floor];
        const liveProse = liveMsg ? turnEvidence(rowData(liveMsg).text, ref.floor, filter || currentStoryFilter()).prose : '';
        if (liveProse !== expectedProse) {
            return { ok: false, reason: 'prose_changed', live };
        }
    }
    return { ok: true, live, rebound: live.stamp !== ref.stamp };
}

function pendingSilentTurn(ctx, floor) {
    const key = ctx.chatId + ':' + floor;
    const job = silentExtractJobs.get(key) || deferredSilentJobs.get(key);
    if (!job) return false;
    if (job.expectedProse != null) {
        return reconcileLiveTurnSource(ctx, job, {
            allowArchived: true, filter: job.filter, expectedProse: job.expectedProse
        }).ok;
    }
    return silentFailureMatches(ctx, job, true);
}

// Only a proven survivor can be rescheduled. Keep stable in-flight requests running.
// Never use matching text alone to resurrect a deleted turn (identical swipes are common).
function reconcileSilentJobs(ctx, plan) {
    const retry = new Map();
    const removed = new Set(plan.deleted);
    const failures = [];
    for (const jobs of [silentExtractJobs, deferredSilentJobs, failedSilentJobs]) {
        for (const [key, job] of [...jobs]) {
            if (ctx.chatId !== job.chatId) continue;
            const floor = plan.exact
                ? (removed.has(job.floor) ? -1 : job.floor - plan.deleted.filter(i => i < job.floor).length)
                : ctx.chat.indexOf(trackedFloors[job.floor]);
            const next = floor >= 0 && silentSource(ctx, floor, jobs === silentExtractJobs);
            const sameReply = next && next.swipe === job.swipe && next.stamp === job.stamp;
            const sameUser = sameReply && !(job.userStamp && removed.has(job.floor - 1)) &&
                next.userStamp === job.userStamp && next.userSwipe === job.userSwipe;
            if (sameUser && floor === job.floor) continue;
            jobs.delete(key);
            job.controller?.abort();
            if (!sameReply) continue;
            if (jobs === failedSilentJobs) {
                if (sameUser) failures.push({ ...job, ...next });
            } else {
                // A changed player turn requires a new request, never reuse its old result.
                retry.set(floor, next);
            }
        }
    }
    for (const job of failures) failedSilentJobs.set(job.chatId + ':' + job.floor, job);
    return retry;
}

let realtimeEpoch = 0;
function pauseRealtimeBuild() {
    interruptedTurns.clear();
    realtimeEpoch++;
    resetTurnQueue();
    if (recallJudgeJob?.isAuto) stopRecallJudgeJob();
    pendingRecallContext = null;
    generationEpoch++;
    abortSilentJobsForChat();
    clearGenerationPrompts();
}

// 暂停再恢复或换页后拒绝过期结果。切聊时允许已进入写队列的原聊天完成自己的持久化。
function realtimeGuard(chatId, floor, stamp, swipe, { filter = null, expectedProse = null } = {}) {
    const epoch = realtimeEpoch;
    const prev = getContext()?.chat?.[floor - 1];
    const expectedPersona = personaStamp(getContext(),prev);
    const playerStamp = prev?.is_user ? floorStamp(prev) : null;
    const playerSwipe = prev?.swipe_id ?? 0;
    return () => {
        if (epoch !== realtimeEpoch || !getSettings().enabled) return false;
        const ctx = getContext();
        if (ctx?.chatId !== chatId) return activeWriteContext?.chatId === chatId;
        const row = ctx?.chat?.[floor];
        const user = ctx?.chat?.[floor - 1];
        if (expectedPersona !== personaStamp(ctx,user)) return false;
        if ((user?.is_user ? floorStamp(user) : null) !== playerStamp ||
            (playerStamp && playerSwipe !== (user.swipe_id ?? 0))) return false;
        if (!canReadRealtimeReply(row, true) || (row.swipe_id ?? 0) !== swipe) return false;
        if (floorStamp(row) === stamp) return true;
        if (expectedProse == null) return false;
        return turnEvidence(rowData(row).text, floor, filter || currentStoryFilter()).prose === expectedProse;
    };
}

// Reuse one scoped body for review and repair. Summaries are hints local to
// reviewTurn; never append summary text to an extraction or repair request.
function turnEvidence(raw, floor, filter = currentStoryFilter()) {
    const body = extractQueryFloorText({ mes:raw, is_user:false }, filter, floor);
    return { status:body.status, signature:body.filterSignature, prose:body.status === 'invalid_rule_fallback' ? '' :
        body.text.replace(/<\/?[\p{L}_][^<>]*>/gu,'\n').trim() };
}

// Legacy facts can omit an excerpt. A supplied excerpt must be in this
// exact scene. Retain a rejected row's slot to preserve the partial result
// and never resolve its local ID against an unrelated historical fact.
function validateTurnClaims(input, prose, target, priorIds, original = '') {
    const payload = repairTurnReferences(input,prose,target,priorIds);
    if (!payload.facts?.length || !Array.isArray(payload.facts)) return payload;
    const raw = original ? original.replace(GRAPH_BLOCKS_RE, '') : '';
    const rejected = new Set();
    const facts = payload.facts.map(f => {
        // A legacy paraphrase can omit its quote. A literal copied exclusively
        // from an excluded panel cannot be rescued by omitting the quote.
        const literal = raw && typeof f?.content === 'string' &&
            extractQueryFloorText({ mes:f.content }).text.trim();
        const fromExcludedOnly = literal && includesQuote(raw, literal) && !includesQuote(prose, literal);
        if (!fromExcludedOnly) {
            if (f?.quote == null) return f;
            const quote = typeof f.quote === 'string' ? f.quote.trim() : '';
            const span = quote && !/[<>]/.test(quote) ? findQuoteSpan(prose, quote) : null;
            if (span) {
                return span.exact ? f : { ...f, quote: span.matched };
            }
        }
        rejected.add(String(f.id ?? ''));
        return {id:f.id,content:''};
    });
    if (!rejected.size) return payload;
    const checked = {...payload, facts, _rejectedFactCount: (payload._rejectedFactCount || 0) + rejected.size};
    for (const key of ['grants','personaGrants','commitments','beliefs']) {
        if (Array.isArray(checked[key])) checked[key] = checked[key].filter(item =>
            !rejected.has(String(item?.factId ?? '')) &&
            !(Array.isArray(item?.basisFactIds) && item.basisFactIds.some(id => rejected.has(String(id)))));
    }
    return checked;
}

function inspectRealtimeResult(target, event, raw, report, prose = turnEvidence(raw, event.messageId).prose) {
    const floor = event.messageId;
    const { gaps } = reviewTurn({graph:target,event,floor,raw,prose,report,
        autoCommitments:getSettings().autoCommitments !== false});
    if (!gaps.length) return gaps;
    event.reviewPending = true;
    delete event.noNewFacts;
    for (const f of event.coveredPairFloors || []) target.coveredFloors.delete(f);
    event.coveredPairFloors = [];
    event.coverageComplete = false;
    if (report) {
        report.noNewFacts = false;
        report.hadDelta = false;
        report.reviewGaps = gaps.length;
    }
    return gaps;
}

function segmentEvidence(raw, event, floor, target) {
    if (!event.segmentIds?.length) return undefined;
    const scenes = [event, ...event.segmentIds.map(id => target.events.get(id)).filter(Boolean)];
    const parts = readTurnDeltas(visibleGraphMarkup(raw, currentStoryFilter())).parts
        .filter(part => turnEvidence(part.prose, floor).prose);
    const groups = [];
    combineTurnDeltas(parts, groups);
    return parts.map((part,i) => ({
        eventId:scenes.find(e => e.segmentIndex === groups[i]?.sceneIndex)?.id,
        text:turnEvidence(part.prose, floor).prose
    }));
}

async function commitTurnRepair({source,raw,prose,gaps,parsed,report,canCommit,covered}) {
    const floor = source.floor;
    const current = realtimeEventAt(graph, floor);
    if (!current?.reviewPending || !matchesTurn(current,source) || !canCommit()) return false;
    // Copy only after the provider finishes so author edits and revocations
    // made while it was running are part of the transaction.
    const staged = new graph.constructor(graph.embedder);
    const data = graph.serialize({binaryEmbeddings:typeof structuredClone === 'function'});
    staged.deserialize(typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data)));
    const event = staged.events.get(current.id);
    const result = await applyTurnPatch(staged, {
        event,floor,prose,gaps,payload:parsed,canCommit,supportedPersonaGrant,
        segmentTexts:segmentEvidence(raw,event,floor,staged), autoCommitments:getSettings().autoCommitments !== false
    });
    if (!result || !canCommit()) return false;
    event.silent = true;
    if (result.addedFacts) {
        delete event.metadataOnly;
        report.profileUpdatedCount=staged.projectProfileChanges?.(
            [...(staged.factsByFloor.get(floor)||[])].map(id=>staged.facts.get(id)),floor,prose) || 0;
    }
    const pending = inspectRealtimeResult(staged,event,raw,report,prose);
    const repaired = result.addedFacts || result.addedGrants || result.commitmentUpdatedCount || result.narrativeUpdatedCount;
    if (!pending.length && repaired && !parsed.incompleteExtraction && !result.refusedGrants) {
        delete event.reviewPending;
        if (event.rejectedPairs?.length) {
            const unresolved = event.rejectedPairs.filter(pair => !result.grantedPairs.some(g =>
                pair.factId === g.factId && pair.npcId === g.npcId));
            if (!unresolved.length) {
                delete event.rejectedPairs;
                delete event.refusedGrantCount;
                delete event.incompleteExtraction;
            } else event.rejectedPairs = unresolved;
        }
        if (!event.partialDelta && !event.incompleteExtraction && !event.refusedGrantCount && !event.metadataOnly) {
            event.coveredPairFloors = covered;
            event.coverageComplete = covered.includes(floor);
            for (const i of covered) staged.coveredFloors.set(i, floorStamp(getContext().chat[i]));
        }
    }
    report.ingestedFacts = result.addedFacts;
    report.addedGrants = result.addedGrants;
    report.commitmentUpdatedCount = result.commitmentUpdatedCount;
    report.refusedGrants = result.refusedGrants;
    report.participants = event.participants;
    report.reviewGaps = pending.length;
    staged.rebuildDerivedIndexes();
    graph.deserialize(staged.serialize({binaryEmbeddings:true}));
    return true;
}

// These labels also appear in operation history. Never copy an exception,
// provider error body, endpoint or model response into that history.
function silentFailureReason(err, stage, http) {
    if (stage === 'save') return '本地图谱保存失败';
    if (stage === 'write') return '本地图谱写入失败';
    if (err?.code === 'SILENT_INVALID') return '返回内容无法解析';
    const message = String(err?.message || '');
    if (err?.code === 'TURN_TIMEOUT' || err?.name === 'TimeoutError' || /timeout|timed out|超时/i.test(message)) return '请求超时';
    if (stage === 'validate') return '建图数据校验失败';
    if (stage === 'decode') return err?.code === 'MODEL_REFUSAL' ? '模型拒答' : '返回内容无法解析或校验';
    if (stage !== 'request') return '建图准备失败';
    const status = err?.status ?? http;
    if (Number.isInteger(status) && status >= 400 && status < 600) {
        const hint = {
            400:'检查模型和请求参数', 401:'核对密钥是否已保存或解锁', 403:'检查访问权限',
            404:'检查接口地址和模型名', 408:'请求超时', 413:'请求过长', 429:'检查限流或额度', 504:'网关超时'
        }[status] || (status >= 500 ? '服务暂不可用' : '请求被拒绝');
        const label = err.code === 'PROVIDER_ERROR' ? '错误码' : 'HTTP';
        return `副接口 ${label} ${status}，${hint}`;
    }
    if (err?.code === 'MODEL_OUTPUT_LIMIT') return '副接口输出达到上限，建图数据不完整';
    if (err?.code === 'MODEL_REASONING_ONLY' || /仅返回思考/.test(message)) return '副模型只返回了思考内容';
    if (err?.code === 'MODEL_REFUSAL') return '副模型拒绝生成';
    if (/思考链占满/.test(message)) return '接口未返回可用文本，请检查模型输出上限';
    if (/CORS/i.test(message)) return '接口连接失败，请检查网络和跨域设置';
    if (/未返回文本|返回为空/.test(message)) return '副接口未返回文本';
    if (/无效 JSON/.test(message)) return '副接口响应格式错误，检查地址和协议';
    if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(message)) return '副接口连接失败，检查网络和跨域设置';
    if (/^API 地址|^请选择|^请填写模型|未提供所选连接档/.test(message)) return '副接口配置无效，请检查连接设置';
    return '副接口请求失败，请测试连接';
}

// Only these diagnostic lines are copied by the panel. Never concatenate an
// upstream message, connection config, prompt, generated text or chat ID.
function apiDiagnosticLines(info) {
    const route = {openai:'OpenAI 兼容',google:'Google 原生',profile:'酒馆连接档',tavern:'酒馆主模型'}[info.protocol];
    const usage = [['输入',info.input],['输出',info.output],[info.reasoningIncluded?'其中思考':'思考',info.reasoning],['总计',info.total]]
        .filter(([,n])=>Number.isSafeInteger(n)).map(([label,n])=>label+' '+n);
    const fields = [route, info.model, info.limit ? '上限 '+info.limit+' tokens（'+(info.custom?'自定义':'任务默认')+'）'
        : info.limit === null ? '输出上限由接口决定' : null];
    const request = [info.promptChars != null && '提示 '+info.promptChars+' 字符',
        info.responseChars != null && '返回文本 '+info.responseChars+' 字符',
        '耗时 '+info.elapsed+' ms', info.timeoutMs && '时限 '+Math.ceil(info.timeoutMs/1000)+' 秒'];
    const response = [info.http && 'HTTP '+info.http, info.finish && '结束原因 '+info.finish,
        info.providerCode, info.parameter && '参数 '+info.parameter,
        Number.isSafeInteger(info.retryAfterMs) && '建议等待 '+Math.ceil(info.retryAfterMs/1000)+' 秒'];
    const lines = [fields,request,response].map(row=>row.filter(Boolean).join(' · ')).filter(Boolean);
    if (info.thinking) lines.push(info.thinking);
    lines.push(usage.length ? '用量（tokens） '+usage.join(' · ') : '未取得 token 用量');
    if (info.result) lines.push(info.result);
    if (info.finish === 'length' || info.finish === 'MAX_TOKENS' || info.finish === 'max_tokens') {
        lines.push('检查单次最大输出与模型上限，思考也可能占用额度。');
    }
    return lines.join('\n');
}

// For high-volume tasks keep the normal operation log concise. Failed calls
// and connection tests always get diagnostics. Debug mode adds successful calls.
async function traceApiCall(task, ctx, run, floor = null, probe = false) {
    const chatId = ctx?.chatId;
    const info = {};
    const start = nowMs();
    let failure;
    try {
        const value = await run(info);
        if (!probe && typeof value === 'string') info.responseChars = value.length;
        return value;
    } catch (err) {
        failure = err;
        throw err;
    } finally {
        if (chatId && chatId===currentChatId() && failure?.name!=='AbortError' && !probe) {
            const stage=({'世界书建档':'loreApi','召回评分':'judgeApi','阶段结晶':'episodeApi'})[task] || 'backfillApi';
            info.elapsed=Math.round(nowMs()-start);
            traceFlow(stage,floor,apiFlowFields(info,failure),!!failure,chatId);
        }
        if (chatId && chatId === currentChatId() && failure?.name !== 'AbortError' &&
            (failure || probe || getSettings().debugLog)) {
            info.elapsed = Math.round(nowMs()-start);
            info.retryAfterMs = failure?.retryAfterMs;
            const result = failure ? silentFailureReason(failure,info.decoding ? 'decode' : 'request',info.http)
                : probe ? '连接成功' : '接口已返回';
            if (result.endsWith('超时') && (task === '世界书建档' || task === '召回评分')) noteTurnTimeout(chatId, task, floor);
            recordMemoryOp(chatId, {
                opType:failure ? 'api_failed' : 'api_request',floor,title:task,summary:result,
                stats:{diagnostics:[task, result, apiDiagnosticLines(info)].join('\n')}
            });
        }
    }
}

function turnDiagnostics(job, reason, report) {
    const stage = {prepare:'准备', request:'接口请求', validate:'解析校验', write:'图谱写入', save:'图谱保存'};
    const action = job.patching ? '局部补缺' : '整楼提取';
    const swipe = Number.isSafeInteger(job.swipe) && job.swipe >= 0 ? ' · 第 '+(job.swipe+1)+' 个回复' : '';
    const heading = ['T'+traceId(job.floor,job.swipe,job.stamp).toString(36).toUpperCase(),'第 '+job.floor+' 楼'+swipe,job.mode,job.manualRetry?'手动重试':'自动建图',action];
    const lines = [heading.join(' · '),
        '正文 '+job.bodyChars+' 字符 · 用户输入 '+job.userChars+' 字符 · 合计 '+Math.round(nowMs()-job.start)+' ms'];
    lines.push('排队 '+(job.queueMs || 0)+' ms · 尝试 '+(job.attempt || 1)+' · 远程请求 '+(job.callCount || 0)+' 次');
    if (reason) {
        const at = job.stage === 'request' && job.received ? '接口响应' : stage[job.stage];
        lines.push('失败阶段 '+at+' · '+reason);
    }
    if (report) {
        lines.push((report.partial ? '提取不完整' : '已保存')+' · 写入 '+(report.ingestedFacts || 0)+' 条事实'+
            (report.rejectedFacts ? ' · 过滤原句不符事实 '+report.rejectedFacts+' 条' : '')+' · 拒绝 '+
            (report.refusedGrants || 0)+' 项授权 · 待核实 '+(report.reviewGaps || 0)+' 项');
    }
    return [lines.join('\n'),...job.calls].join('\n\n');
}

function validSilentFact(fact) {
    if (typeof fact?.content !== 'string' || !fact.content.trim()) return false;
    const required = fact.requiresAbilities;
    return required == null || (Array.isArray(required) && required.every(name => typeof name === 'string'));
}

async function extractTurnParts({floor, assistantText, userText, gaps, raw, settings, ctx, job, active, deadline}) {
    const { controller } = job;
    // Reasoning and visible JSON share the OpenAI-compatible output budget.
    // Keep one request per part and the same cumulative turn deadline.
    const responseLength = settings.summaryApi?.mode === 'openai-compatible' &&
        resolveProviderApiFormat(settings.summaryApi) === 'openai' ? 4096 : 1400;
    const parts = splitTurnSources({assistantText, userText, gaps,smaller:job.smaller});
    const presetCalendar = usesTransAmCalendar();
    const anchor = graph.ensureBaselineTimeAnchor(ctx.chat || [], presetCalendar);
    const { resolvedNpc, isSceneMode } = writingPerspective(ctx, settings);
    const knownFactIds = new Set();
    const answered = [];
    const spoken = new Set();
    let lastError;
    for (const part of parts) {
        job.stage = 'prepare';
        if (!active()) return null;
        const left = deadline - Date.now();
        if (left <= 0) throw Error('后台建图超时');
        const targets = gaps.filter(g => part.assistantText.includes(g.text));
        const refs = targets.map(({kind,factId,npcId}) => {
            const f = graph.facts.get(factId);
            if (f) {
                knownFactIds.add(f.id);
                if (f.shortId) knownFactIds.add(f.shortId);
            }
            return {kind, factId:f?.id, npcId};
        });
        const msgs = buildSilentTurnExtractionMessages({
            floor, userText:part.userText, assistantText:part.assistantText,
            personaName: graph.personas?.get(graph.personaIdAtFloor?.(floor))?.name || '',
            knownNpcs: [...graph.npcs.keys()].filter(id => !graph.isNpcArchived?.(id)), excludedNpcs: [...graph.excludedNpcs.values()].map(n => n.name),
            storyTimeHint: presetCalendar ? readTransAmCalendar(raw) : anchor?.currentLabel || anchor?.baseLabel || '',
            presetCalendar, cardTitle: activeCardTitleForFilter(ctx),
            storyScopeDesc: '下方正文已清理，直接以本段为证据。只返回纯 JSON，不要输出标签。'
        });
        const rules = [msgs[0].content];
        if (floor === 0) rules.push('这是角色卡开场白，没有上一条用户输入。userPresent 填 []，仅提取正文已发生的变化，不补写主角发言。省略空的可选字段，保留事实、授权和原句。');
        if (gaps.length) rules.push('仅补指定缺项。已有事实沿用给出的 factId，只补 grants 或 commitments，勿重建。漏掉的事实 content 与 quote 均逐字照录本段简短完整原句。present 列真实在场者，所有授权及约定逐项附原句。无原文依据时留空。');
        if (parts.length > 1) rules.push(`本轮第 ${part.partIndex + 1}/${parts.length} 段，前后可能重叠。仅据当前段提取，每条事实附 quote 照录原句，使用段内唯一编号。`);
        if (!part.assistantText) rules.push('本段仅为前置用户输入。不得推断在场和知情，不得生成事实或授权。仍须返回 facts:[] 和 grants:[]，可摘录已公开说出的带引号原句到 spoken 数组，禁止提取旁白、动机或心理活动。');
        const systemPrompt = buildBackfillSystemPrompt(rules.join('\n'), {
            mode:settings.summaryApi?.mode || 'tavern',customSystemPrefix:settings.summaryApi?.customSystemPrefix || ''
        });
        const hint = part.assistantText && turnContinuityHint(graph, {
            floor,prose:part.assistantText,activeNpc:resolvedNpc,isSceneMode,
            contextNpcs:resolveLatestObservedPresence(ctx.chat, floor - 1),autoCommitments:settings.autoCommitments !== false
        });
        if (hint) for (const m of hint.matchAll(/^\["(?:旧事实|已知状态|未结线索)","(f\d+)"/gm)) knownFactIds.add(m[1]);
        const context = part.assistantText && spoken.size && part.assistantStart === 0
            ? '上条输入较早的直接引语，仅供指代对照，不作为事实或知情依据。' + JSON.stringify([...spoken]) : '';
        const prompt = [msgs[1].content, context, refs.length && '待核实的缺项（编号仅供对应）'+JSON.stringify(refs), hint,
            settings.autoCommitments !== false && graph.commitments?.size && part.assistantText &&
                backfillTrackingHint(graph,[{text:part.assistantText,refs:[[floor]]}])].filter(Boolean).join('\n');
        const timeoutMs = Math.min(90000,left);
        const fragment = parts.length>1 && !gaps.length && part.assistantText ?
            JSON.stringify([job.chatId,job.floor,job.swipe,job.stamp,job.userStamp,job.userSwipe,job.personaStamp,
                job.rule,job.route,part.assistantStart,part.assistantText.length]) : '';
        if (fragment && fragmentCache.has(fragment)) {
            (job.pieces ??= new Set()).add(fragment);
            answered.push({...part,payload:JSON.parse(fragmentCache.get(fragment))});
            traceFlow('reused',floor,{segment:part.partIndex+1,parts:parts.length});
            continue;
        }
        job.callCount=(job.callCount||0)+1;
        traceFlow(job.patching?'patch':'extracting',floor,{segment:part.partIndex+1,parts:parts.length,body:part.assistantText.length,attempt:job.attempt,wait:job.queueMs});
        let parsed = null;
        const diagnostics = {};
        const start = nowMs();
        try {
            job.stage = 'request';
            const output = await boundedTurnWait(generateSummary(settings.summaryApi, {
                systemPrompt,prompt,responseLength,graphBuild:true,requireComplete:true,signal:controller?.signal,timeoutMs,diagnostics
            },ctx), timeoutMs,controller?.signal,() => controller?.abort());
            if (!active()) return null;
            job.stage = 'validate';
            diagnostics.responseChars = typeof output === 'string' ? output.length : 0;
            parsed = parseSilentTurnDeltaResponse(output, { targeted:part.targeted });
            if (!parsed || (parsed.facts !== undefined &&
                (!Array.isArray(parsed.facts) || !parsed.facts.every(validSilentFact)))) {
                diagnostics.result = parsed ? '事实字段不合规，请核对内容和能力列表'
                    : !String(output).includes('{') ? '未找到 JSON 对象' : 'JSON 不完整或缺少有效建图字段';
                throw Object.assign(Error('无有效增量'), {code:'SILENT_INVALID'});
            }
            if (!part.assistantText) {
                // Only carry literal dialogue, never generated paraphrases of
                // player intent. No input-only part can create an event.
                for (const quote of Array.isArray(parsed.spoken) ? parsed.spoken : []) {
                    if (spoken.size >= 6) break;
                    if (typeof quote === 'string' && quote.length <= 100 &&
                        /^(?:“[^”]+”|「[^」]+」|\x22[^\x22]+\x22)$/.test(quote) &&
                        part.userText.includes(quote)) spoken.add(quote);
                }
            }
            parsed = validateTurnClaims(parsed,part.assistantText,graph,undefined,raw);
            if (parsed?._rejectedFactCount) job.rejectedFacts = (job.rejectedFacts || 0) + parsed._rejectedFactCount;
            if (fragment && !parsed.incompleteExtraction && !parsed.partialDelta &&
                parsed.facts?.every(f=>f.content) && Array.isArray(parsed.grants)) {
                (job.pieces ??= new Set()).add(fragment);
                cachePart(fragment,JSON.stringify(parsed));
            }
            const rejected = parsed.facts?.filter(f=>!f.content).length || 0;
            diagnostics.result = '候选事实 '+(parsed.facts?.length || 0)+' · 引文未通过 '+rejected+
                ' · 候选授权 '+(Array.isArray(parsed.grants) ? parsed.grants.length : 0);
        } catch (err) {
            job.received = diagnostics.http >= 200 && diagnostics.http < 300;
            // A transport failure after one valid part only appears in the
            // partial receipt. A whole-turn failure already has its own cause.
            if (answered.some(row=>row.payload && row.assistantText)) {
                diagnostics.result ||= silentFailureReason(err,job.stage);
            }
            diagnostics.retryAfterMs = err?.retryAfterMs;
            job.partError = err;
            if (!active() || err?.name === 'AbortError') throw err;
            // Partial provider outages must not discard already verified pieces.
            // Stop sending after a transport error, continue past malformed JSON.
            if (err?.code !== 'SILENT_INVALID') {
                if (!answered.some(row => row.payload && row.assistantText)) throw err;
                answered.push({...part,payload:null});
                break;
            }
            lastError = err;
            parsed = null;
        } finally {
            diagnostics.elapsed = Math.round(nowMs()-start);
            job.http = diagnostics.http;
            job.retryAfterMs = diagnostics.retryAfterMs;
            job.lastInfo = diagnostics;
            if (parts.length>1 && active()) traceFlow('fragment',floor,{segment:part.partIndex+1,parts:parts.length,
                ...apiFlowFields(diagnostics,parsed ? null:job.partError)},!parsed,job.chatId);
            // Bound the persisted footprint for exceptionally long openings.
            // Always retain the last request, including a failure after good parts.
            if (job.calls.length === 8) job.calls.splice(3, 2, '… 中间分段已省略 …');
            job.calls.push('第 '+(part.partIndex+1)+'/'+parts.length+' 段 · '+
                (part.assistantText ? '正文 '+part.assistantText.length+' 字符' : '仅用户输入')+
                '\n'+apiDiagnosticLines(diagnostics));
        }
        answered.push({...part,payload:parsed});
    }
    if (!answered.some(row => row.payload && row.assistantText)) {
        throw lastError || Object.assign(Error('无有效增量'),{code:'SILENT_INVALID'});
    }
    job.stage = 'validate';
    return mergeTurnResponses(answered,{knownFactIds,graph});
}

function enqueueSilentTurnExtraction(chatId, messageIndex, expectedStamp, source = silentSource(getContext(), messageIndex), manualRetry = false) {
    if (!chatId || !Number.isInteger(messageIndex) || messageIndex < 0 ||
        !source || source.chatId !== chatId || source.floor !== messageIndex || source.stamp !== expectedStamp) return;
    const entryCtx = getContext();
    const entryRec = reconcileLiveTurnSource(entryCtx, source, { allowArchived: false });
    if (!entryRec.ok) return;
    if (entryRec.rebound) {
        source = { ...source, ...entryRec.live };
        expectedStamp = source.stamp;
        traceFlow('rebound', messageIndex);
    }
    const key = `${chatId}:${messageIndex}`;
    if (pendingSilentTurn(entryCtx, messageIndex)) return;
    source=bindTurnConfig(source);
    interruptedTurns.set(messageIndex, source);
    failedSilentJobs.delete(key);
    abortSilentJobsForChat(chatId, messageIndex);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const initialFilter = currentStoryFilter();
    const initialMsg = entryCtx?.chat?.[messageIndex];
    const initialProse = initialMsg ? turnEvidence(rowData(initialMsg).text, messageIndex, initialFilter).prose : null;
    const job = { ...source, controller, stage:'prepare', manualRetry, queuedAt:nowMs(), attempt:source.attempt || 1,
        filter: initialFilter, expectedProse: initialProse };
    traceFlow('queued',messageIndex,{tasks:silentExtractJobs.size+1,attempt:job.attempt});
    silentExtractJobs.set(key, job);
    let requeueFresh = null;

    void queueTurnTask(chatId, 'graph', async signal => {
        if (silentExtractJobs.get(key) !== job || controller?.signal?.aborted) return;
        const s = getSettings();
        const ctx = getContext();
        if (!s.enabled || activeGraphChatId !== chatId) return;
        const startRec = reconcileLiveTurnSource(ctx, source, { allowArchived: false });
        if (!startRec.ok) {
            traceFlow('rejected', messageIndex);
            return;
        }
        if (startRec.rebound) {
            if (matchesTurn(realtimeEventAt(graph, messageIndex), startRec.live)) return;
            // Host scripts (e.g. TRANS-AM / MVU) may update metadata tags
            // in-place without emitting MESSAGE_EDITED while queued.
            source = bindTurnConfig({ ...source, ...startRec.live });
            expectedStamp = source.stamp;
            Object.assign(job, source);
            interruptedTurns.set(messageIndex, source);
            traceFlow('rebound', messageIndex);
        }
        // Never submit a previous turn to a newly selected destination without
        // an explicit retry. Keep the same protection on resume and reload.
        const retireChangedConfig=async()=>{
            if (silentExtractJobs.get(key)!==job || !changedTurnConfig(job) ||
                !reconcileLiveTurnSource(getContext(),source,{allowArchived:false}).ok || !interruptedTurns.has(messageIndex)) return false;
            interruptedTurns.delete(messageIndex);
            job.stage='config';
            recordSilentFailure(source,retryLabels.switched,null,job);
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return true;
        };
        if (changedTurnConfig(job)) { await retireChangedConfig(); return; }
        if (s.realtimeBuildMode==='inline' || (s.summaryApi?.mode || 'tavern')==='tavern') return;
        // 修复 #10：遇到回填或三红总结正忙时延迟入队，任务结束后校验指纹自动补跑，绝不永久丢弃
        if (backgroundSuspended() || backfillJob || recallJudgeJob || rubyBusy(chatId) || detectTransAmPresence(ctx, globalThis).busy) {
            traceFlow('pending',messageIndex);
            deferredSilentJobs.set(key, { ...source, manualRetry });
            return;
        }
        const msg = ctx.chat?.[messageIndex];

        if (!manualRetry && buildConnectionPaused(s)) {
            const hold=connectionHold;
            interruptedTurns.delete(messageIndex);
            recordSilentFailure(source,retryLabels[hold.code],null,job,{status:hold.code==='setup'?401:429,code:hold.code==='quota'?'insufficient_quota':null,retryAfterMs:hold.until-Date.now()});
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return;
        }
        job.queueMs = Math.round(nowMs()-job.queuedAt);
        const rawAssistant = rowData(msg).text;
        const filter = currentStoryFilter(s);
        const {prose:assistantProse,signature} = turnEvidence(rawAssistant,messageIndex,filter);
        if (!assistantProse.trim()) {
            interruptedTurns.delete(messageIndex);
            job.stage='scope';
            recordSilentFailure(source,retryLabels.missing,null,job);
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return;
        }
        job.filter = filter;
        job.expectedProse = assistantProse;
        const prevUserFloor = source.userStamp ? messageIndex - 1 : null;
        const prevMsg = prevUserFloor !== null ? ctx.chat[prevUserFloor] : null;
        const prevUserStamp = prevMsg ? floorStamp(prevMsg) : null;
        const userText = prevMsg ? String(rowData(prevMsg).text || '').trim() : '';
        job.mode = s.realtimeBuildMode === 'background' ? '纯后台' : '混合兜底';
        job.bodyChars = assistantProse.length;
        job.userChars = userText.length;
        job.calls = [];
        job.start = nowMs();
        const reconcileActive = (liveCtx) => reconcileLiveTurnSource(liveCtx, source, {
            allowArchived: true, filter, expectedProse: assistantProse
        });
        const noteStaleProse = (liveCtx) => {
            if (requeueFresh || controller?.signal?.aborted || signal?.aborted || (source.reboundCount || 0) >= 1) return false;
            const rec = reconcileActive(liveCtx);
            if (rec.reason === 'prose_changed' && rec.live && canReadRealtimeReply(liveCtx?.chat?.[messageIndex], false)) {
                requeueFresh = { ...rec.live, reboundCount: (source.reboundCount || 0) + 1 };
                return true;
            }
            return false;
        };
        const active = () => getSettings().enabled && getSettings().realtimeBuildMode !== 'inline' &&
            silentExtractJobs.get(key) === job && !controller?.signal?.aborted && !signal?.aborted &&
            activeGraphChatId === chatId && reconcileActive(getContext()).ok &&
            job.route===buildRoute() && JSON.stringify(filter) === JSON.stringify(currentStoryFilter());
        // At most one full extraction and one local correction. Both consume
        // the same deadline. Never enqueue another repair from a repair.
        const deadline = Date.now() + 105000;
        let appearingUnseeded = [], refusedGrantObjects = [];
        const extract = async (gaps) => {
            const patching = gaps.length > 0;
            job.start = nowMs();
            job.calls = [];
            job.rejectedFacts = 0;
            job.patching = patching;
            job.received = false;
            job.stage = 'prepare';
            const parsed = await extractTurnParts({floor:messageIndex,assistantText:assistantProse,
                userText,gaps,raw:rawAssistant,settings:s,ctx,job,active,deadline});
            if (!parsed || !active()) {
                if (!active() && !controller?.signal?.aborted && !signal?.aborted &&
                    currentChatId() === chatId && activeGraphChatId === chatId && getSettings().enabled) {
                    if (!noteStaleProse(getContext())) traceFlow('rejected', messageIndex);
                }
                return;
            }
            return enqueueGraphWrite(chatId, async () => {
                job.stage = 'write';
                activeWriteContext.floor=messageIndex;
                const liveCtx = getContext();
                const liveMsg = liveCtx?.chat?.[messageIndex];
                const commitRec = reconcileActive(liveCtx);
                if (!liveMsg || currentChatId() !== chatId || activeGraphChatId !== chatId || !commitRec.ok) {
                    if (currentChatId() === chatId && activeGraphChatId === chatId && getSettings().enabled && !controller?.signal?.aborted) {
                        if (!noteStaleProse(liveCtx)) traceFlow('rejected', messageIndex);
                    }
                    return;
                }
                if (commitRec.rebound) {
                    expectedStamp = commitRec.live.stamp;
                    source = { ...source, ...commitRec.live };
                    job.stamp = expectedStamp;
                    if (interruptedTurns.has(messageIndex)) interruptedTurns.set(messageIndex, source);
                    traceFlow('rebound', messageIndex);
                }
                // 修复 #9：仅把实际完整送审且指纹未变的楼层记为已覆盖，绝不遮盖被截断或未送入/已编辑的历史楼层
                const livePrevUserOk = prevUserFloor !== null &&
                    liveCtx.chat?.[prevUserFloor] &&
                    floorStamp(liveCtx.chat[prevUserFloor]) === prevUserStamp;
                if (prevUserFloor !== null && !livePrevUserOk) return;
                const exactCoveredFloors = parsed.incompleteExtraction ? [] : [messageIndex];
                if (!parsed.incompleteExtraction && prevUserFloor !== null && livePrevUserOk) exactCoveredFloors.push(prevUserFloor);
                const report = {};
                if (job.rejectedFacts) report.rejectedFacts = job.rejectedFacts;
                const previous = realtimeEventAt(graph, messageIndex);
                const supplement = previous?.partialDelta && matchesTurn(previous, source);
                const apply = supplement ? parseAndApplyGraphMarkup : applyDeltaPayloadToGraph;
                const ok = patching ? await commitTurnRepair({
                    source,raw:rawAssistant,prose:assistantProse,gaps,parsed,report,canCommit:active,covered:exactCoveredFloors
                }) : await apply(supplement ? rawAssistant : parsed, messageIndex, graph, {
                    supplemental: supplement ? parsed : null,
                    stamp: expectedStamp, rawChat: liveCtx.chat,
                    overrideCoveredFloors: exactCoveredFloors, reviewFilter:signature,
                    truncated: Boolean(parsed.incompleteExtraction), silent: true, source,
                    cardTitle: activeCardTitleForFilter(liveCtx), sourceText: rawAssistant, report, canCommit:active
                });
                if (!ok) return;
                let missing = [];
                if (ok !== 'duplicate' && !patching && !supplement) {
                    const event = realtimeEventAt(graph,messageIndex);
                    if (event) missing = inspectRealtimeResult(graph,event,rawAssistant,report,assistantProse);
                }
                // Never infer the remainder of an incomplete batch from a
                // second model answer. A raw retry still needs all its parts.
                const followUp = missing.length && !parsed.incompleteExtraction &&
                    (parsed.noNewFacts === true || parsed.facts?.some(f =>
                        (f?.quote || f?.anchor || f?.content) && includesQuote(assistantProse, f.quote || f.anchor || f.content)));
                if (!followUp) interruptedTurns.delete(messageIndex);
                if (parsed.incompleteExtraction && job.partError) {
                    job.partial=true;
                    recordSilentFailure(source,'分片提取不完整',turnDiagnostics(job,'分片提取不完整'),job,job.partError);
                }
                job.stage = 'save';
                if (!await persistCurrentGraph(chatId)) return;
                if (!parsed.incompleteExtraction) for (const id of job.pieces||[]) fragmentCache.delete(id);
                if (ok === 'duplicate') return;
                scheduleTurnVectors(messageIndex);
                report.partial = Boolean(parsed.incompleteExtraction);
                traceFlow(report.partial ? 'partial' : patching ? 'repaired':'built',messageIndex,
                    {...reportCounts(report),...apiFlowFields(job.lastInfo),ms:Math.round(nowMs()-job.start),calls:job.callCount},report.partial);
                report.diagnostics = turnDiagnostics(job,null,report);
                appearingUnseeded.push(...collectUnseededParticipants(report.participants, graph));
                if (Array.isArray(report.refusedGrantObjects)) refusedGrantObjects.push(...report.refusedGrantObjects);
                recordMarkupReport(chatId, messageIndex, report, patching ? '本轮局部补缺' : '后台静默建图');
                // A display error must not request a second extraction of a saved turn.
                try {
                    await syncGhostHiddenFloors(getContext());
                    if (mounted && currentChatId() === chatId) updateStatus();
                } catch (err) { log('建图已保存，界面刷新失败', err?.name); }
                return followUp ? missing : [];
            });
        };
        try {
            const current = realtimeEventAt(graph,messageIndex);
            if (current?.reviewPending && matchesTurn(current,source) && !current.partialDelta) {
                const {gaps} = reviewTurn({graph,event:current,floor:messageIndex,prose:assistantProse,
                    raw:rawAssistant,autoCommitments:s.autoCommitments !== false});
                if (gaps.length) await extract(gaps);
                else interruptedTurns.delete(messageIndex);
            } else {
                const gaps = await extract([]);
                if (gaps?.length && active()) await extract(gaps);
            }
            if (changedTurnConfig(job)) { await retireChangedConfig(); return; }
            if (active() && !getContext()?.chat?.[messageIndex]?.is_system && appearingUnseeded.length && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
                const options = {expectedStamp, source, expectedProse:assistantProse, filter, refusedGrants:refusedGrantObjects};
                if (messageIndex === 0 && [...silentExtractJobs.values()].some(other=>other!==job && other.chatId===chatId)) {
                    enqueueNpcLoreProfileSync(chatId,appearingUnseeded,messageIndex,options);
                } else await runTurnProfiles(chatId, appearingUnseeded, messageIndex, options, signal);
            }
        } catch (err) {
            if (changedTurnConfig(job) && job.stage!=='save' && job.stage!=='write') {
                await retireChangedConfig();
                return;
            }
            const errRec = reconcileActive(getContext());
            if (silentExtractJobs.get(key) === job && (!controller?.signal?.aborted || err?.code === 'TURN_TIMEOUT') &&
                getSettings().enabled && errRec.ok) {
                if (errRec.rebound) {
                    source = { ...source, ...errRec.live };
                    expectedStamp = source.stamp;
                    job.stamp = expectedStamp;
                }
                const failure = silentFailureReason(err, job.stage);
                if (failure.endsWith('超时')) noteTurnTimeout(chatId, '建图', messageIndex);
                const reason = (job.patching ? '局部补缺 · ' : '') + failure;
                interruptedTurns.delete(messageIndex);
                recordSilentFailure(source, reason, turnDiagnostics(job,reason),job,err);
                // Clear the interrupted-turn marker without masking the original
                // error or saving a partially written graph after a local exception.
                if (job.stage !== 'write' && job.stage !== 'save') {
                    try { await enqueueGraphWrite(chatId, () => persistCurrentGraph(chatId)); }
                    catch (saveError) { log('未能清除后台建图中断标记', saveError?.name); }
                }
            }
        }
    },0,()=>{
        if (silentExtractJobs.get(key) === job) silentExtractJobs.delete(key);
        notifyTurnWaiters();
        if (requeueFresh && getSettings().enabled && activeGraphChatId === chatId && currentChatId() === chatId) {
            traceFlow('rebound', messageIndex);
            enqueueSilentTurnExtraction(chatId, messageIndex, requeueFresh.stamp, requeueFresh, manualRetry);
        }
    }).catch(err => log('后台建图准备失败', err?.name));
}

// Sharing only the connection keeps old credentials (including session keys)
// in their original namespace. Analysis never copies or overrides graph keys.
function analysisProvider(settings, analysis = settings.analysisApi) {
    if (analysis?.mode && analysis.mode !== 'inherit') return {kind:'analysis', config:{...analysis}};
    const config = {...(settings.summaryApi || {mode:'tavern'})};
    for (const key of ['disableThinking','thinkingLevel','thinkingParam','maxOutputTokens','customSystemPrefix']) {
        if (analysis?.[key] === undefined) delete config[key];
        else config[key] = analysis[key];
    }
    return {kind:'summary', config};
}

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
    return assessFloorsRealtimeCoverage(floors, rawChat, targetGraph, {
        requireKnowledge: true,
        storyFilter: storyFilter ?? currentStoryFilter()
    });
}

function isRecallEntryAlreadyRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    if (typeof memoryLogStore?.isRecallEntryRated === 'function') {
        return memoryLogStore.isRecallEntryRated(entry);
    }
    return entry.aiEval?.status === 'done';
}

function rememberSettledRecallLog(logId) {
    if (!logId) return;
    settledRecallLogIds.add(logId);
    if (settledRecallLogIds.size > 200) {
        const first = settledRecallLogIds.values().next().value;
        if (first) settledRecallLogIds.delete(first);
    }
}

function currentJudgeProse(ctx, entry, settings = getSettings()) {
    const row = ctx?.chat?.[entry?.floor];
    if (!entry?.replyStamp || ctx?.chatId !== entry.chatId || !canReadRealtimeReply(row, true)) return '';
    const prose = extractQueryFloorText(row, currentStoryFilter(settings), entry.floor).text.trim();
    return memoryLogStore.matchesJudgeReply(entry, ctx.chat, logFloorStamp, prose) ? prose : '';
}

function resolveLiveReplyProseForLog(ctx, entry, settings = getSettings()) {
    // Manual replay may use the original snapshot even after switching swipes.
    return currentJudgeProse(ctx, entry, settings) || String(entry?.replyFull || entry?.replyExcerpt || '').trim();
}

function resolvePendingRecallTarget(ctx, captured, rawCandidateIdx = null, { requireChangedStamp = false } = {}) {
    if (!captured || !ctx || captured.chatId !== ctx.chatId || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        return null;
    }
    if (captured.createdAt && (Date.now() - captured.createdAt) > 15 * 60 * 1000) {
        return null;
    }
    const isValidAssistantFloor = (idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= ctx.chat.length) return false;
        const msg = ctx.chat[idx];
        // A streaming ENDED can precede RECEIVED with just a placeholder.
        // Leave the pending log for the actual answer.
        if (!isOpeningResponse(msg) || msg.is_system) return false;
        if (requireChangedStamp && captured.beforeFloorStamp && idx === captured.expectedFloor) {
            if (floorStamp(msg) === captured.beforeFloorStamp) return false;
        }
        return true;
    };

    const hasExplicitCandidate = rawCandidateIdx !== null && rawCandidateIdx !== undefined && rawCandidateIdx !== '';
    if (hasExplicitCandidate) {
        const candIdx = Number(rawCandidateIdx);
        if (!Number.isInteger(candIdx)) return null;
        if (candIdx === captured.expectedFloor && isValidAssistantFloor(candIdx)) return candIdx;
        if (Math.abs(candIdx - captured.expectedFloor) <= 1 && isValidAssistantFloor(candIdx)) {
            const minAllowed = Number.isInteger(captured.baseChatLen) ? Math.max(0, captured.baseChatLen - 1) : 0;
            if (candIdx >= minAllowed) return candIdx;
        }
        return null;
    }

    if (isValidAssistantFloor(captured.expectedFloor)) return captured.expectedFloor;
    const lastAssistantIdx = ctx.chat.findLastIndex(m => m && !m.is_user && !m.is_system);
    if (lastAssistantIdx >= 0 && Math.abs(lastAssistantIdx - captured.expectedFloor) <= 1 && isValidAssistantFloor(lastAssistantIdx)) {
        const minAllowed = Number.isInteger(captured.baseChatLen) ? Math.max(0, captured.baseChatLen - 1) : 0;
        if (lastAssistantIdx >= minAllowed) return lastAssistantIdx;
    }
    return null;
}

function markAutoJudge(chatId, logId, code, issue = false) {
    if (!memoryLogStore?.setAutoJudgeStatus?.(chatId,logId,code)) return;
    const entry = memoryLogStore.getEntry(chatId,logId);
    traceFlow(code,entry.floor,{},issue,chatId);
    if (chatId === currentChatId()) refreshMemoryPanel();
}

function cancelJudgeWake() {
    if (judgeWakeTimer != null && typeof clearTimeout === 'function') clearTimeout(judgeWakeTimer);
    judgeWakeTimer = null;
}

function clearDeferredAutoJudge() {
    cancelJudgeWake();
    for (const queue of [deferredAutoJudgeLogs,queuedAutoJudgeLogs]) {
        for (const {chatId,logId} of queue.values()) markAutoJudge(chatId,logId,'judgeInterrupted');
        queue.clear();
    }
    lastAutoJudgeNote = '';
}

// A host can drop a busy-change event. Recheck locally, never resend a
// provider request. A hidden/paused client is woken by resumeRecovery.
function scheduleJudgeWake() {
    if (judgeWakeTimer != null || !deferredAutoJudgeLogs.size || backgroundSuspended() || linkedStages.size ||
        typeof setTimeout !== 'function') return;
    judgeWakeTimer = setTimeout(() => {
        judgeWakeTimer = null;
        if (!deferredAutoJudgeLogs.size || backgroundSuspended()) return;
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }, 1000);
    judgeWakeTimer?.unref?.();
}

function queueDeferredAutoJudge(chatId, logId, code = 'judgeBusy') {
    if (!chatId || !logId) return;
    const key = `${chatId}:${logId}`;
    deferredAutoJudgeLogs.set(key, { chatId, logId });
    if (deferredAutoJudgeLogs.size > 12) {
        const [oldest, item] = deferredAutoJudgeLogs.entries().next().value;
        deferredAutoJudgeLogs.delete(oldest);
        markAutoJudge(item.chatId, item.logId, 'judgeDropped', true);
    }
    const reason = code === 'judgeLinked' ? '等待归档或写作分析' : code === 'judgePaused' ? '后台暂缓' : '其他任务运行中';
    lastAutoJudgeNote = `${reason}，已排队等待空闲后自动 AI 评分（队列 ${deferredAutoJudgeLogs.size} 条）…`;
    markAutoJudge(chatId, logId, code);
    scheduleJudgeWake();
}

function drainDeferredAutoJudge() {
    if (!deferredAutoJudgeLogs.size) return;
    const s = getSettings();
    if (!s.enabled || !s.autoJudgeRecall) {
        clearDeferredAutoJudge();
        return;
    }
    const ctx = getContext();
    const cid = currentChatId();
    if (!cid || judgeDeferred(cid) || backfillJob || recallJudgeJob || rubyBusy(cid) || detectTransAmPresence(ctx, globalThis).busy) {
        scheduleJudgeWake();
        return;
    }
    // Hand the whole batch to the serial worker. A stale or manually rated
    // first item must not strand every later turn.
    cancelJudgeWake();
    const pending = [...deferredAutoJudgeLogs.values()];
    deferredAutoJudgeLogs.clear();
    lastAutoJudgeNote = '';
    for (const item of pending) {
        if (item.chatId === cid) enqueueAutoRecallJudge(cid, item.logId);
    }
}

// Some hosts generate a new candidate without sending MESSAGE_SWIPED first.
// Remember the outgoing branch before refreshing the floor map, then archive it
// once inside the write queue even when both completion events are delivered.
function captureGeneratedSwipe(captured, floor, next) {
    if (captured?.triggerType !== 'swipe' || captured.expectedFloor !== floor) return;
    const prev = floorSwipeMap.get(floor);
    if (prev === undefined || prev === next) return;
    captured.outgoingBranch = { floor, prev, next, stamp: lastChatFloorStamps[floor]?.split('#',1)[0] };
}

function archiveGeneratedSwipe(captured) {
    if (!captured?.outgoingBranch) return false;
    const {floor, prev, next, stamp} = captured.outgoingBranch;
    delete captured.outgoingBranch;
    graph.switchSwipeBranch(floor, prev, next, () => false, stamp);
    return true;
}

// Keep display totals independent from recallLog (actual mentions) and the
// bounded diagnostic log. Receipts are scoped to a completed, verified request.
function recordCompletedRecall(ctx, captured, floor, delivered) {
    if (!captured?.recallLogId || captured.expectedFloor !== floor ||
        captured.chatId !== ctx?.chatId || ctx.chatId !== activeGraphChatId) return false;
    const id = captured.recallLogId;
    const replaced = ['regenerate','swipe'].includes(captured.triggerType);
    const removed = replaced && graph.discardVerifiedRecallsAt(floor,id);
    const rows = memoryLogStore.verifiedRecalls(ctx.chatId,ctx.chat,logFloorStamp,graph,id);
    // The reply was bound to this branch before reaching either completion
    // path. A reminder may be the only item sent, even with no fact rows.
    const reminded = delivered && captured.sentReminders?.length && getSettings().autoCommitments !== false &&
        graph.recordCommitmentReminders(floor, captured.sentReminders);
    return graph.recordVerifiedRecalls(rows) > 0 || removed || Boolean(reminded);
}

// Some hosts finish without MESSAGE_RECEIVED. A render callback can occur
// during streaming, so wait for the end event if that event is available.
function persistFallbackRecall(captured) {
    if (!captured?.recallLogId || !captured.replySettled) return;
    const {chatId,recallLogId,expectedFloor} = captured;
    captureGeneratedSwipe(captured, expectedFloor, getContext()?.chat?.[expectedFloor]?.swipe_id ?? 0);
    return enqueueGraphWrite(chatId,async()=>{
        const ctx = getContext();
        if (ctx?.chatId !== chatId || !memoryLogStore.hasCompletedReply(chatId,recallLogId,ctx.chat,logFloorStamp)) return;
        const archived = archiveGeneratedSwipe(captured);
        if (recordCompletedRecall(ctx,captured,expectedFloor,captured.replyVerified) || archived) {
            initFloorSwipeMap(ctx.chat);
            await persistCurrentGraph(chatId);
            if (currentChatId() === chatId) refreshMemoryPanel();
        }
    });
}

// Bind the actual reply independently of graph extraction or local storage
// failures. Only the serial worker may send a score request, after ingest.
function bindRecallReply(ctx, captured, floor) {
    if (!captured?.recallLogId || captured.chatId !== ctx.chatId || !getSettings().enabled) return;
    const msg = ctx.chat[floor];
    const prose = extractQueryFloorText(msg, currentStoryFilter(), floor).text.trim();
    const entry = prose && memoryLogStore?.attachReply(ctx.chatId, captured.recallLogId, prose, {
        chat:ctx.chat, floor, stamp:logFloorStamp
    });
    captured.replySettled = true;
    captured.replyVerified = entry?.deliveryStatus === 'sent';
    return {prose, bound:Boolean(entry?.replyStamp)};
}

function finishRecallReply(captured) {
    const id = captured?.recallLogId;
    if (!id || !captured.replySettled || settledRecallLogIds.has(id) ||
        captured.chatId !== currentChatId() || captured.chatId !== activeGraphChatId) return;
    rememberSettledRecallLog(id);
    const settings = getSettings();
    if (settings.enabled && settings.autoJudgeRecall === true) enqueueAutoRecallJudge(captured.chatId, id);
    else refreshMemoryPanel();
}

function settlePendingRecallFallback(sourceEvent, rawCandidateIdx = null) {
    const captured = pendingRecallContext;
    if (!captured || captured.replySettled) return false;
    const s = getSettings();
    if (!s.enabled) return false;
    const ctx = getContext();
    const chatId = ctx?.chatId;
    if (!chatId || captured.chatId !== chatId) return false;
    const matchedFloor = resolvePendingRecallTarget(ctx, captured, rawCandidateIdx, { requireChangedStamp: true });
    if (matchedFloor === null) return false;

    log(`回复落定兜底触发（${sourceEvent}，#${matchedFloor}楼）`);
    bindRecallReply(ctx,captured,matchedFloor);
    finishRecallReply(captured);
    return true;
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
        if (currentChatId() === cid) queueDeferredAutoJudge(cid, logId);
        return null;
    }
    const liveSettings = getSettings();
    const {kind, config:cfg} = analysisProvider(liveSettings);
    const modelLbl = judgeModelLabel(cfg);
    const liveReplyText = isAuto ? currentJudgeProse(ctx, entry, liveSettings)
        : resolveLiveReplyProseForLog(ctx, entry, liveSettings);
    if (isAuto && !liveReplyText) {
        markAutoJudge(cid, logId, entry.replyStamp ? 'judgeStale' : 'judgeNoBody', true);
        return null;
    }
    if (liveReplyText && (!entry.replyExcerpt || liveReplyText.length > entry.replyExcerpt.length)) {
        memoryLogStore.attachReply(cid, logId, liveReplyText);
    }
    if (isAuto) traceFlow('judge',entry.floor);
    memoryLogStore.saveAiEval(cid, logId, { status: 'pending', model: modelLbl });
    refreshMemoryPanel();
    try {
        const sys = buildBackfillSystemPrompt(RECALL_JUDGE_RULES, {
            mode: cfg.mode,
            customSystemPrefix: cfg.customSystemPrefix
        });
        const prompt = buildRecallJudgePrompt(entry, { replyText: liveReplyText });
        const parsed = await traceApiCall('召回评分', ctx, async diagnostics => {
            const raw = await boundedTurnWait(generateSummary(cfg, {
                kind, systemPrompt: sys, prompt, diagnostics, requireComplete: true,
                responseLength: 1024, signal, timeoutMs: 120000
            }, ctx), 120000, signal, () => ownedJob?.controller?.abort());
            diagnostics.responseChars = raw?.length;
            diagnostics.decoding = true;
            return parseRecallJudgeResponse(raw, entry, { model: modelLbl });
        }, entry.floor);
        if (signal?.aborted || (isAuto && !currentJudgeProse(getContext(),entry))) {
            memoryLogStore.saveAiEval(cid,logId,null);
            if (isAuto) markAutoJudge(cid, logId, signal?.aborted ? 'judgeInterrupted' : 'judgeStale', true);
            return null;
        }
        const saved = memoryLogStore.saveAiEval(cid, logId, parsed);
        if (saved && getSettings().autoApplyJudgeFeedback !== false) {
            try {
                await applyFeedbackFromRecallEntry(cid, saved, { source: 'ai_judge', previous:entry, signal });
            } catch (fbErr) {
                log('自动应用 AI 裁判闭环反哺失败:', fbErr?.message || fbErr);
            }
        }
        lastAutoJudgeNote = '';
        refreshMemoryPanel();
        return saved;
    } catch (err) {
        const timeout = err?.code === 'TURN_TIMEOUT' || err?.code === 'TIMEOUT' || err?.name === 'TimeoutError';
        if (!timeout && (signal?.aborted || err?.name === 'AbortError')) {
            memoryLogStore.saveAiEval(cid, logId, entry.aiEval?.status === 'done' ? entry.aiEval : null);
            if (isAuto) markAutoJudge(cid,logId,'judgeInterrupted');
            refreshMemoryPanel();
            return null;
        }
        const reason = timeout ? '评分请求超时，结果未知，请核实后重试' : err?.message || String(err);
        memoryLogStore.saveAiEval(cid, logId, {
            status: 'error',
            error: reason,
            model: modelLbl
        });
        if (timeout) traceFlow('judgeTimeout',entry.floor,{},true,cid);
        if (isAuto && currentChatId() === cid) {
            lastAutoJudgeNote = `自动 AI 评分失败：${reason}`;
        }
        refreshMemoryPanel();
        if (!isAuto) throw err;
        log('后台自动召回评分失败:', err?.message || err);
        return null;
    }
}

function enqueueAutoRecallJudge(chatId, logId) {
    if (!chatId || !logId) return;
    const key = chatId + ':' + logId;
    if (queuedAutoJudgeLogs.has(key) || recallJudgeJob?.currentLogId === logId) return;
    const entry = memoryLogStore?.getEntry?.(chatId, logId);
    if (!entry || entry.recallSkipped || isRecallEntryAlreadyRated(entry)) return;
    if (!entry.replyStamp) {
        markAutoJudge(chatId,logId,'judgeNoBody',true);
        return;
    }
    if (judgeDeferred(chatId)) {
        queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
        return;
    }
    const ticket = {chatId,logId};
    queuedAutoJudgeLogs.set(key,ticket);
    markAutoJudge(chatId, logId, 'judgeQueued');
    queueTurnTask(chatId, 'judge', async () => {
        if (queuedAutoJudgeLogs.get(key) !== ticket) return;
        queuedAutoJudgeLogs.delete(key);
        if (judgeDeferred(chatId)) {
            queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
            return;
        }
        const s = getSettings();
        if (!s.enabled || !s.autoJudgeRecall) {
            lastAutoJudgeNote = '';
            markAutoJudge(chatId, logId, 'judgeInterrupted');
            return;
        }
        if (analysisProvider(s).config.mode === 'tavern' || inheritPaused(s)) {
            lastAutoJudgeNote = inheritPaused(s) ? '共用的建图接口暂不可用，已跳过自动评分。' :
                '当前使用酒馆主模型，仅支持手动评分。自动评分请在记忆分析接口选择副模型。';
            markAutoJudge(chatId, logId, inheritPaused(s) ? 'judgeHeld' : 'judgeMain', true);
            return;
        }
        const ctx = getContext();
        if (currentChatId() !== chatId) return;
        const existing = memoryLogStore?.getEntry?.(chatId, logId);
        // The judge uses the pre-generation recall snapshot and the selected
        // reply, not newly extracted facts. A graph failure cannot veto it.
        if (!existing || existing.kind !== 'recall' || existing.recallSkipped || isRecallEntryAlreadyRated(existing)) return;
        const taBusy = detectTransAmPresence(ctx, globalThis).busy || rubyBusy(chatId);
        if (backfillJob || recallJudgeJob || taBusy) {
            queueDeferredAutoJudge(chatId, logId, taBusy ? 'judgeLinked' : 'judgeBusy');
            return;
        }
        deferredAutoJudgeLogs.delete(key);
        lastAutoJudgeNote = '';
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const job = recallJudgeJob = { chatId, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在后台 AI 评分…', isAuto: true };
        refreshMemoryPanel();
        try {
            const judged = await runRecallJudgeSingle(chatId, logId, { signal: controller?.signal, isAuto: true, ownedJob: job });
            if (currentChatId()===chatId && (judged || memoryLogStore.getEntry(chatId,logId)?.aiEval?.status === 'error')) {
                traceFlow(judged?'rated':'judgeFailed',existing.floor,{},!judged);
            }
        } finally {
            if (recallJudgeJob === job) { recallJudgeJob = null; notifyTurnWaiters(); drainDeferredSilentJobs(); }
            refreshMemoryPanel();
            drainDeferredAutoJudge();
        }
    }).catch((err) => {
        log('自动召回评分队列异常:', err?.message || err);
        markAutoJudge(chatId,logId,'judgeInterrupted',true);
        if (currentChatId() !== chatId) return;
        lastAutoJudgeNote = `自动 AI 评分队列异常：${err?.message || String(err)}`;
        refreshMemoryPanel();
    });
}

async function waitBeforeManualJudge() {
    const id = currentChatId();
    if (turnTasks.size) await boundedTurnWait(silentExtractChain, 120000, turnController?.signal);
    if (id !== currentChatId() || turnTasks.size || backfillJob || recallJudgeJob ||
        rubyBusy(id) || detectTransAmPresence(getContext(),globalThis).busy) throw Error('请等待本轮建图和分析结束');
}

async function runRecallJudgeBatch({ limit = 10 } = {}) {
    if (backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
    if (recallJudgeJob) throw Error('已有召回评分任务正在运行');
    await waitBeforeManualJudge();
    const cid = currentChatId();
    if (!cid || !memoryLogStore) throw Error('请先打开聊天');
    if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
    const logs = memoryLogStore.getLogs(cid);
    const maxItems = Math.max(1, Math.min(30, Number(limit) || 10));
    const targets = logs.filter(e => e.kind === 'recall' && !e.recallSkipped && !isRecallEntryAlreadyRated(e)).slice(0, maxItems);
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
        if (recallJudgeJob === job) { recallJudgeJob = null; notifyTurnWaiters(); drainDeferredSilentJobs(); }
        refreshMemoryPanel();
        drainDeferredAutoJudge();
    }
}
let memoryProgress = '可开始或继续当前聊天的回填';
let lastProbeStatus = 'idle';
const probedChatIds = new Set();
const floorSwipeMap = new Map();
let lastChatFloorStamps = [];
let trackedFloors = [];
let floorWrite = null;

function currentChatId() {
    return getContext()?.chatId || '';
}

// name1 is the current Persona. A chat's locked avatar can differ from the active one.
// Use a namespace for hosts that do not expose the optional avatar export.
function personaContext(ctx) {
    return { chatId:ctx?.chatId, name1:ctx?.name1, chat:ctx?.chat, chatMetadata:ctx?.chatMetadata, powerUserSettings:ctx?.powerUserSettings,
        personaId:ctx?.personaId, user_avatar:ctx?.user_avatar || ctx?.userAvatar ||
            (typeof hostScript !== 'undefined' && hostScript.user_avatar) || '' };
}

function personaStamp(ctx, row = null) {
    const p = personaContext(ctx);
    // A captured job can be serialized. Never persist avatar URLs or base64 images as part of its guard.
    return floorStamp({mes:JSON.stringify([p.personaId,p.user_avatar,p.name1,row?.force_avatar,row?.personaId])});
}

function bindCurrentPersona(ctx, refresh = false) {
    if (!ctx?.chatId || ctx.chatId !== activeGraphChatId || !ctx.name1) return null;
    return graph.bindPersona(personaContext(ctx), {refresh});
}

function relationStamp(ctx) {
    const floor = (ctx?.chat?.length || 0) - 1;
    const row = ctx?.chat?.[floor];
    return JSON.stringify([ctx?.chatId, graph.activePersonaId, personaStamp(ctx), graph.graphVersion,
        floor, row?.swipe_id ?? 0, row ? floorStamp(row) : '']);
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
    trackedFloors = Array.isArray(chat) ? chat.slice() : [];
    lastChatFloorStamps = Array.isArray(chat) ? chat.map(m => floorIdentity(m)) : [];
    if (!Array.isArray(chat)) return;
    for (let i = 0; i < chat.length; i++) {
        if (chat[i]) floorSwipeMap.set(i, chat[i]?.swipe_id ?? 0);
    }
}

// Some Tavern Helper operations splice chat without emitting MESSAGE_DELETED.
// Compare identities in the live array, so equal messages and a new user turn
// appended before the next read cannot obscure which original rows survived.
function unreportedDeletion(chat) {
    const prev = trackedFloors;
    const n = prev.length;
    if (!n || !chat.length || chat[n - 1] === prev[n - 1]) return null;
    const previous = new Set(prev);
    let end = chat.length;
    while (end && !previous.has(chat[end - 1])) end--;
    if (end && end < n) {
        const plan = computeDeletedFloorIndices(prev, chat.slice(0, end));
        if (plan.exact && plan.deleted.length) {
            // A replacement of the last message (e.g. an edit or a swipe)
            // is not itself evidence that a floor was removed.
            const shifted = plan.deleted[0] < end;
            if (shifted || chat.length < n || (chat[end]?.is_user && !prev[end]?.is_user)) return plan;
        }
    }
    // A script may also copy the surviving objects. Never infer a destructive
    // truncation from an unannounced, ambiguous replacement of the chat.
    if (chat.length < n) {
        const plan = computeDeletedFloorIndices(lastChatFloorStamps, chat.map(floorIdentity));
        if (plan.exact && plan.deleted.length) return plan;
    }
    return null;
}

// Editing a player line invalidates the *pair*, even when the assistant row
// itself was not touched. Its old embedded facts still describe the former input.
function rollbackPairedReply(ctx, floor) {
    const row = ctx.chat[floor];
    if (!row || row.is_user || row.extra?.type === 'narrator') return null;
    const source = silentSource(ctx, floor);
    forgetPendingTurn(floor);
    rejectInline(floor, row, true);
    const prior = realtimeEventAt(graph, floor);
    if (prior && prior.floorStamp === floorStamp(row)) {
        // Only keep a turn independently evidenced by the surviving reply. The new
        // player line must never inherit presence, coverage or a prior authorization.
        const prose = extractQueryFloorText({ mes: rowData(row).text }).text;
        const facts = [...graph.facts.values()].filter(f => f.eventId === prior.id);
        if (facts.length && facts.every(f => prose.includes(f.content)) &&
            (!prior.summary || prose.includes(prior.summary))) {
            Object.assign(prior, pairedPlayer(ctx.chat[floor - 1]));
            prior.userMsgPresent = null;
            prior.independentReply = true;
            prior.coveredPairFloors = prior.coveredPairFloors?.filter(i => i === floor) || [];
            return null;
        }
    }
    graph.rollbackFloor(floor);
    return stageSilentRecovery(source) ? source : null;
}

async function handlePlayerRevision(ctx, floor) {
    if (!ctx.chat[floor]?.is_user) return false;
    const stamp = floorStamp(ctx.chat[floor]);
    if (lastChatFloorStamps[floor]?.split('#', 1)[0] === stamp &&
        floorSwipeMap.get(floor) === (ctx.chat[floor].swipe_id ?? 0)) return true;
    const chatId = ctx.chatId;
    const next = floor + 1;
    const wasPaired = ctx.chat[next] && lastChatFloorStamps[next]?.split('#', 1)[0] === floorStamp(ctx.chat[next]) &&
        (realtimeEventAt(graph, next)?.userStamp || interruptedTurns.get(next)?.userStamp);
    lastInterceptorSnapshot = null;
    pendingRecallContext = null;
    initFloorSwipeMap(ctx.chat);
    forgetPendingTurn(floor);
    if (wasPaired) forgetPendingTurn(next);
    let retry;
    await enqueueGraphWrite(chatId, async () => {
        graph.invalidateChangedSources(floor, stamp);
        graph.rollbackFloor(floor);
        if (wasPaired) retry = rollbackPairedReply(ctx, next);
        await restoreUncoveredGhostFloors(ctx, [floor, next]);
        await persistCurrentGraph(chatId);
    });
    if (retry) enqueueSilentTurnExtraction(chatId, next, retry.stamp, retry);
    return true;
}

function reconcileFloors(ctx, reported = false, arg, restoredPlan = null) {
    const chatId = ctx?.chatId;
    if (!chatId || activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return null;
    const prevStamps = lastChatFloorStamps;
    const deletionPlan = restoredPlan || unreportedDeletion(ctx.chat) || (reported &&
        computeDeletedFloorIndices(prevStamps, ctx.chat.map(floorIdentity)));
    if (!deletionPlan || (deletionPlan.exact && !deletionPlan.deleted.length)) return floorWrite;
    if (deletionPlan.deleted.includes(0) || !ctx.chat.length) deferredOpeningChatId = '';
    else if (deferOpening(ctx) && prevStamps.length <= 1 && !restoredPlan) {
        // Some clients report a replaced greeting as a delete plus insert.
        initFloorSwipeMap(ctx.chat);
        return floorWrite;
    }
    const pending = reconcileSilentJobs(ctx, deletionPlan);
    const unpaired = [];
    if (deletionPlan.exact) {
        deletionPlan.deleted.forEach((removed, n) => {
            if (deletionPlan.deleted.includes(removed + 1)) return;
            const prior = realtimeEventAt(graph, removed + 1);
            if (prior?.userStamp || interruptedTurns.get(removed + 1)?.userStamp) {
                unpaired.push(removed - n);
            }
        });
    }
    remapRealtimeSources(deletionPlan);
    for (const source of pending.values()) stageSilentRecovery(source);
    lastInterceptorSnapshot = null;
    pendingRecallContext = null;
    initFloorSwipeMap(ctx.chat);
    const newStamps = lastChatFloorStamps;
    // Claim the transition before queueing. A DOM refresh and the native
    // event can describe the very same deletion. Apply the shift only once.
    const task = enqueueGraphWrite(chatId, async () => {
        const factsBefore = graph.facts.size;
        let rebuiltFloors = 0;
        if (deletionPlan.exact && deletionPlan.deleted.length > 0) {
            for (let k = deletionPlan.deleted.length - 1; k >= 0; k--) {
                graph.shiftFloorsAfterDelete(deletionPlan.deleted[k]);
            }
            for (const floor of unpaired) {
                const source = rollbackPairedReply(ctx, floor);
                if (source) pending.set(floor, source);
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
                if (!getSettings().enabled || !msg || msg.is_user || msg.extra?.type === 'narrator' ||
                    (i === 0 && awaitingOpeningReply(ctx.chat))) continue;
                const rawText = rowData(msg).text;
                if (typeof rawText === 'string' && GRAPH_OPEN_RE.test(rawText)) {
                    const stamp = floorStamp(msg);
                    const applied = await parseAndApplyGraphMarkup(rawText, i, graph, {
                        stamp, canCommit: realtimeGuard(chatId, i, stamp, msg.swipe_id ?? 0),
                        rawChat: ctx.chat,
                        cardTitle
                    });
                    if (applied) rebuiltFloors++;
                }
            }
        }
        traceFlow('deleted',deletionPlan.deleted[0] ?? deletionPlan.firstDiffIdx);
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
        return true;
    });
    floorWrite = task;
    task.then(ok => {
        if (!ok) return;
        for (const job of pending.values()) enqueueSilentTurnExtraction(chatId, job.floor, job.stamp, job);
    }, () => {});
    const release = () => { if (floorWrite === task) floorWrite = null; };
    task.then(release, release);
    if (!reported) dispatchBridgeEvent('haro:floors-deleted', { chatId }, globalThis);
    return task;
}

async function prepareFloors(chatId) {
    const ctx = getContext();
    if (!chatId || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return false;
    const task = reconcileFloors(ctx);
    if (task) await task;
    bindCurrentPersona(getContext());
    return currentChatId() === chatId && activeGraphChatId === chatId && !floorWrite;
}

async function prepareAnalysis(chatId, { forWriting = false, trace = null } = {}) {
    const epoch = turnQueueEpoch, signal = turnController?.signal;
    const deadline = Date.now() + 120000;
    const timeout = () => {
        if (trace) trace.waitTimeout = true;
        return false;
    };
    try {
        if (!await boundedTurnWait(prepareFloors(chatId), 120000, signal)) return false;
        while (turnBusy(chatId)) {
            if (backgroundSuspended()) return false;
            // Legacy presets may already own the summary lock. A deferred
            // extraction is resumed by busy-change, never by holding this lock.
            if (trace?.stopped || backfillJob || rubyBusy(chatId) || detectTransAmPresence(getContext(), globalThis).busy ||
                currentChatId() !== chatId || epoch !== turnQueueEpoch) return false;
            if (Date.now() >= deadline) return timeout();
            if (deferredSilentJobs.size && !recallJudgeJob) drainDeferredSilentJobs();
            if (!turnBusy(chatId)) break;
            if (!wakeTurnWaiters) {
                let resolve;
                const promise = new Promise(r => { resolve = r; });
                wakeTurnWaiters = { promise, resolve };
            }
            await boundedTurnWait(wakeTurnWaiters.promise, Math.max(1, deadline - Date.now()), signal);
        }
        // A failed opening extraction is retryable. It must not prevent
        // the first turn from using the greeting already in the prompt.
        return epoch === turnQueueEpoch && currentChatId() === chatId && activeGraphChatId === chatId &&
            !floorWrite && !browsingOpening(getContext()?.chat) && !failedTail(chatId, forWriting);
    } catch (err) {
        if (err?.code === 'TURN_TIMEOUT') return timeout();
        if (err?.name !== 'AbortError') log('等待本轮建图结束失败', err?.message);
        return false;
    }
}
function observeChatRemovals() {
    const root = typeof document !== 'undefined' && document.getElementById?.('chat');
    if (!root || typeof MutationObserver !== 'function') return;
    let timer;
    new MutationObserver(records => {
        if (!records.some(record => record.removedNodes.length)) return;
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== activeGraphChatId || ctx.chat.length >= trackedFloors.length) return;
        clearTimeout(timer);
        const id = ctx.chatId;
        timer = setTimeout(() => {
            const live = getContext();
            if (live?.chatId === id) reconcileFloors(live);
        }, 100);
    }).observe(root, { childList: true });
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
    const token = { chatId:expectedChatId };
    graphWrites.add(token);
    const next = writeQueue.then(run, run).finally(() => { graphWrites.delete(token); notifyTurnWaiters(); });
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

function missedFeedbackKey(entry, candidate) {
    return `${candidate.npcId || (!entry.isSceneMode ? entry.speaker : '')}::${candidate.factId}`;
}

async function applyFeedbackFromRecallEntry(chatId, entry, { source = 'ai_judge', previous = entry, signal } = {}) {
    const unchanged = { changed:false, triggersAdded:0, noiseUpdated:0, hitsReset:0 };
    if (!chatId || entry?.chatId !== chatId || entry.aiEval?.status !== 'done' ||
        !entry.branch || !entry.replyStamp || entry.deliveryStatus === 'failed' || entry.traceReduced) return unchanged;
    const chat = getContext()?.chat;
    const current = () => {
        if (signal?.aborted || backfillJob || currentChatId() !== chatId || activeGraphChatId !== chatId ||
            chat !== getContext()?.chat || (source === 'ai_judge' && getSettings().autoApplyJudgeFeedback === false)) return null;
        const live = memoryLogStore.getEntry(chatId, entry.id);
        return live?.aiEval?.status === 'done' && live.aiEval.evaluatedAt === entry.aiEval.evaluatedAt &&
            live.branch === entry.branch && live.replyStamp === entry.replyStamp &&
            currentJudgeProse(getContext(),live) ? live : null;
    };

    // Read the applied verdict inside the same queue as the graph write.
    // Two clicks must never compute a delta from the same stale snapshot.
    const result = await enqueueGraphWrite(chatId, async () => {
        const live = current();
        if (!live) return unchanged;
        const stateKey = JSON.stringify([entry.id, entry.branch, entry.replyStamp]);
        const appliedRecallFeedbackState = graph.judgeFeedback;
        const prev = appliedRecallFeedbackState.get(stateKey);
        // Carry forward a verifiable pre-upgrade write, even when today's
        // identical regrade has a later timestamp than the old operation.
        const legacy = !prev && memoryLogStore.hasFeedbackOp(previous) ? previous.aiEval : null;
        const priorMarks = prev?.marks || legacy?.itemMarks || Object.create(null);
        const {targets, runners} = memoryLogStore.feedbackTargets(live, graph);
        const missedKeys = new Set(prev?.missedKeys || legacy?.missedCandidates.map(c => missedFeedbackKey(previous, c)));
        const missedCandidates = live.aiEval.missedCandidates.filter(c => {
            const key = missedFeedbackKey(live, c);
            if (missedKeys.has(key) || !runners.has(key)) return false;
            missedKeys.add(key);
            return true;
        });
        const marks = Object.create(null);
        const deltaMarks = Object.create(null);
        const undo = [];
        for (const [key, pair] of targets) {
            const mark = live.aiEval.itemMarks[key];
            if (mark === 'hit' || mark === 'noise') marks[key] = mark;
            if (priorMarks[key] === mark) continue;
            if (marks[key]) deltaMarks[key] = mark;
            else if (priorMarks[key] === 'noise') undo.push(pair);
        }
        if (!legacy && !missedCandidates.length && !Object.keys(deltaMarks).length && !undo.length) return unchanged;

        // Isolate touched edges until storage succeeds. A late reply, a
        // rejected write or a swipe cannot leave a half-applied penalty.
        const version = graph.graphVersion;
        const staged = Object.create(graph);
        staged.knowledgeEdges = new Map(graph.knowledgeEdges);
        staged._episodeCache = new Map();
        const fork = ({npc,id}) => {
            const original = graph.knowledgeEdges.get(npc);
            if (!original?.has(id)) return;
            if (staged.knowledgeEdges.get(npc) === original) staged.knowledgeEdges.set(npc, new Map(original));
            staged.knowledgeEdges.get(npc).set(id, {...original.get(id)});
        };
        for (const key of Object.keys(deltaMarks)) fork(targets.get(key));
        for (const candidate of missedCandidates) fork(runners.get(missedFeedbackKey(live, candidate)));
        for (const pair of undo) fork(pair);
        const res = staged.applyJudgeFeedback({
            queryText:live.queryText, speaker:live.speaker, isSceneMode:live.isSceneMode,
            missedCandidates, itemMarks:deltaMarks
        });
        let noiseDecremented = 0;
        for (const {npc,id} of undo) {
            const edge = staged.knowledgeEdges.get(npc)?.get(id);
            if (edge && !edge.forgotten && Number(edge.noiseCount) > 0) {
                if (--edge.noiseCount === 0) delete edge.noiseCount;
                noiseDecremented++;
                staged.graphVersion++;
            }
        }
        const anyChanged = Boolean(res.changed || noiseDecremented);
        staged.judgeFeedback = new Map(appliedRecallFeedbackState);
        staged.judgeFeedback.delete(stateKey);
        staged.judgeFeedback.set(stateKey, {marks, missedKeys});
        // The host retains at most 120 logs per chat.
        if (staged.judgeFeedback.size > 120) staged.judgeFeedback.delete(staged.judgeFeedback.keys().next().value);
        const data = staged.serialize({binaryEmbeddings:true});
        if (lastChatFloorStamps.length) data._floorStamps = lastChatFloorStamps.map(k => k.split('#', 1)[0]);
        if (!await persistSerializedData(chatId, data)) return unchanged;
        if (!current() || graph.graphVersion !== version) {
            await persistCurrentGraph(chatId);
            return unchanged;
        }
        graph.judgeFeedback = staged.judgeFeedback;
        if (anyChanged) {
            graph.knowledgeEdges = staged.knowledgeEdges;
            graph.graphVersion = staged.graphVersion;
            graph._episodeCache.clear();
            const parts = [];
            if (res.triggersAdded > 0) parts.push(`学习触发词 +${res.triggersAdded}`);
            if (res.noiseUpdated > 0) parts.push(`噪声降权 ${res.noiseUpdated}`);
            if (res.hitsReset > 0 || noiseDecremented > 0) parts.push(`命中/撤回恢复 ${(res.hitsReset || 0) + noiseDecremented}`);
            recordMemoryOp(chatId, {
                opType: 'judge_feedback',
                floor: Number.isInteger(entry.floor) ? entry.floor : null,
                title: source === 'manual' ? '手动写回召回闭环' : '召回裁判自动反哺',
                summary: parts.join(' · ') || '已更新角色私有触发词与噪声权重',
                stats: { ...res, noiseDecremented, source, logId: entry.id }
            });
            updateStatus();
        }
        return { ...res, changed: anyChanged, noiseDecremented };
    });
    return result || unchanged;
}

function inferLatestSceneLocation(rawChat, maxFloor = Infinity) {
    let bestFloor = -1;
    let bestLoc = '';
    for (const ev of graph.events.values()) {
        if (!ev || ev.npcRepair || graph.isEventSourceDeleted(ev)) continue;
        const fl = Number(ev.messageId);
        if (!Number.isFinite(fl) || fl > maxFloor) continue;
        const loc = typeof ev.location === 'string' ? ev.location.trim() : '';
        if (!loc) continue;
        if (fl >= bestFloor) {
            bestFloor = fl;
            bestLoc = loc;
        }
    }
    return bestLoc;
}

function setMemoryProgress(text, skipSummary = '') {
    memoryProgress = text;
    // The memory center has a separate skip hint. The sidebar has one line.
    jQuery('#eg_backfill_progress').text(skipSummary ? `${text} · 跳过：${skipSummary}` : text);
    refreshMemoryPanel();
    syncHaroFab();
}

function stopMemoryJob() {
    if (!backfillJob) return;
    backfillJob.stop = true;
    try { backfillJob.controller?.abort(); } catch { /* ignore */ }
    setMemoryProgress('正在停止；当前操作返回后即可继续');
}

function clearGenerationPrompts(retireTurn = true) {
    if (retireTurn && lastInterceptorSnapshot) {
        lastInterceptorSnapshot.recentRows = [];
        lastInterceptorSnapshot.latestStory = null;
    }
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

// While the host writes a provider draft, all Haro tasks keep the last
// committed endpoints and session keys, including tasks started mid-save.
let activeDuringProviderSave = null;
function normalizeTopK(value) {
    const n = Number(value);
    return Number.isFinite(n) && n !== 0 ? Math.max(1, Math.min(24, Math.round(n))) : 8;
}

function normalizeBackfillBatchTokens(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(200000, Math.max(1500, Math.round(num)));
}

function normalizeVectorTimeoutMs(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 2500;
    return Math.min(10000, Math.max(80, Math.round(num)));
}

function getSettings() {
    if (activeDuringProviderSave) return activeDuringProviderSave;
    const settings = extension_settings[EXTENSION_NAME] ||= { ...defaultSettings };
    // Keep the checkbox and the strict opt-in used by the worker in sync
    // when an older host serialized this flag as a string.
    if (typeof settings.autoJudgeRecall !== 'boolean') {
        settings.autoJudgeRecall = [1,'1','true'].includes(settings.autoJudgeRecall);
    }
    // The next settings save persists this cleanup without writing on startup.
    if (Object.hasOwn(settings, 'uiLayout')) delete settings.uiLayout;
    if (!settings.analysisApi) {
        // Preserve the two formerly shared settings on upgrade. Graph-only
        // thinking overrides did not apply to analysis before the split.
        settings.analysisApi = {mode:'inherit'};
        for (const key of ['maxOutputTokens','customSystemPrefix']) {
            if (settings.summaryApi?.[key] != null) settings.analysisApi[key] = settings.summaryApi[key];
        }
    }
    settings.topK = normalizeTopK(settings.topK);
    for (const k of Object.keys(defaultSettings)) {
        if (settings[k] === undefined) settings[k] = defaultSettings[k];
    }
    settings.backfillBatchTokens = normalizeBackfillBatchTokens(settings.backfillBatchTokens);
    settings.vectorTimeoutMs = normalizeVectorTimeoutMs(settings.vectorTimeoutMs);
    return settings;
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

// Called inside enqueueProviderSave. The host serializes extension_settings
// directly. Only stage provider fields and keep unrelated preferences live.
async function saveProviderChanges(settings, updates, applyKeys) {
    const draft = { ...updates };
    for (const key of Object.keys(settings)) {
        if (Object.hasOwn(updates, key)) continue;
        Object.defineProperty(draft, key, {
            enumerable: true,
            get: () => settings[key],
            set: value => { settings[key] = value; }
        });
    }
    if (extension_settings[EXTENSION_NAME] !== settings) throw Error('酒馆设置已变化，请重新保存接口配置。');
    activeDuringProviderSave = settings;
    try {
        extension_settings[EXTENSION_NAME] = draft;
        await confirmProviderSettingsSave({
            save: () => saveSettings(),
            verify: providerSettingsVerifier(updates),
            subscribe: handler => {
                eventSource.on(event_types.SETTINGS_UPDATED, handler);
                return () => eventSource.removeListener(event_types.SETTINGS_UPDATED, handler);
            }
        });
        if (extension_settings[EXTENSION_NAME] !== draft) throw Error('酒馆设置已变化，请重新核对接口配置。');
        Object.assign(settings, updates);
        applyKeys?.();
        if (updates.vectorApi) embedder.invalidateConfig?.();
    } finally {
        activeDuringProviderSave = null;
        if (extension_settings[EXTENSION_NAME] === draft) extension_settings[EXTENSION_NAME] = settings;
    }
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
    const result = await importGraphJsonImpl(text, targetGraph);
    if (targetGraph === graph && getSettings().enabled) reconcileAttributionInChat(getContext());
    return result;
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

// 三红从 1.5.0.7 起掌管日期推定。只看活跃预设快照，旧聊天标记不代表预设仍在使用。
function usesTransAmCalendar(info = detectTransAmPresence(getContext(), globalThis)) {
    if (!info.live) return false;
    const version = info.presetVersion || info.kernel?.version?.split('-ta-core.')[1] || '';
    const parts = /^v?(\d+)\.(\d+)\.(\d+)\.(\d+)\b/i.exec(version);
    if (!parts) return false;
    for (const [i, minimum] of [1, 5, 0, 7].entries()) {
        const part = Number(parts[i + 1]);
        if (part !== minimum) return part > minimum;
    }
    return true;
}

function realtimeEventAt(targetGraph, floor, eventId = '') {
    const matches = ev => ev?.messageId === floor && !ev.backfill && !ev.npcRepair && !ev.segmentOf;
    const event = targetGraph.events.get(eventId || 'evt_msg_' + floor);
    if (matches(event)) return event;
    if (targetGraph.coveredFloors.has(floor) || targetGraph.messagePresence?.has(floor)) {
        for (const ev of targetGraph.events.values()) if (matches(ev) && ev.deltaStamp) return ev;
    }
    return null;
}

// A prose edit can leave an old hidden delta embedded verbatim. A fresh delta
// is admissible, as is a Continue that retains the entire previous segment.
function staleRevision(prior, msg, source, text) {
    if (!prior || !source) return false;
    const sameUser = prior.userStamp === undefined ||
        (prior.userStamp === source.userStamp && prior.userSwipe === source.userSwipe);
    if (!sameUser && prior.floorStamp === source.stamp) return true;
    if (!prior.floorStamp || prior.floorStamp === source.stamp) return false;
    const signature = inlineSignature(text);
    if (!signature) return false;
    if (prior.inlineStamp !== undefined) {
        if (prior.inlineStamp !== signature) return false;
        if (sameUser && prior.proseStamp === proseSignature(text)) return false;
    } else {
        // Pre-upgrade events carry only the hash of the normalized payload.
        const payload = readTurnDeltas(text).parts.at(-1)?.payload;
        const ops = text.match(/<graph_op\b[^>]*>[\s\S]*?<\/graph_op\s*>/gi) || [];
        if (!payload || ![[], [prior.timestamp]].some(t => prior.deltaStamp === floorStamp({
            name: String(msg.swipe_id ?? 0), mes: JSON.stringify([payload, ops, ...t])
        }))) return false;
    }
    // Match aliases without shortening a salted prefix before slicing
    // the unmodified source for stamp comparison.
    let end = 0;
    for (const match of text.matchAll(GRAPH_END_RE)) end = match.index + match[0].length;
    const before = text.slice(0, end);
    return !(sameUser && before && (floorStamp({ ...msg, mes: before }) === prior.floorStamp ||
        (prior.proseStamp && proseSignature(before) === prior.proseStamp && readTurnDeltas(text).partial)));
}

function matchesTurn(event, source) {
    return event && source && event.floorStamp === source.stamp && event.swipe === source.swipe &&
        event.userStamp === source.userStamp && event.userSwipe === source.userSwipe;
}

// Check the original response before filling in omitted presence or merging
// continuations. P29 explicitly asks for all four arrays on a quiet turn.
function confirmsNoNewFacts(payload, silent = false) {
    const empty = value => Array.isArray(value) && value.length === 0;
    const roster = value => Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim());
    if (!empty(payload.facts) || !empty(payload.grants) ||
        (payload.personaGrants !== undefined && !empty(payload.personaGrants)) ||
        (payload.commitments !== undefined && !empty(payload.commitments)) ||
        (payload.present !== undefined && !roster(payload.present)) ||
        (payload.userPresent !== undefined && !roster(payload.userPresent))) return false;
    if (payload.noNewFacts !== undefined) return payload.noNewFacts === true;
    return silent || (roster(payload.present) && roster(payload.userPresent));
}

async function applyDeltaPayloadToGraph(payload, messageId, targetGraph = graph, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const idMap = options.idMap instanceof Map ? options.idMap : new Map();
    const requestedEventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
    // 删楼平移后事件 ID 可能仍含旧楼号，不能据此覆盖其它楼或归档。
    const events = targetGraph.events;
    const canonicalId = `evt_msg_${messageId}`;
    const existing = realtimeEventAt(targetGraph, messageId, requestedEventId);
    let eventId = existing?.id || (requestedEventId && !events.has(requestedEventId) ? requestedEventId : canonicalId);
    for (let i = 1; !existing && events.has(eventId); i++) eventId = `${canonicalId}_${i}`;
    const rawChat = Array.isArray(options.rawChat) ? options.rawChat : null;
    const row = rawChat?.[messageId];
    if (row?.is_user || (options.canCommit && !options.canCommit())) return false;
    const taPresence = detectTransAmPresence(getContext(), globalThis);
    const presetCalendar = usesTransAmCalendar(taPresence);
    if (targetGraph === graph && getContext()?.chatId === activeGraphChatId) bindCurrentPersona(getContext());
    const protagonistId = targetGraph.personaIdAtFloor?.(messageId);
    const protagonist = targetGraph.personas?.get(protagonistId);
    const asPersona = name => targetGraph.resolvePersonaId?.(name, messageId);
    const rawFacts = Array.isArray(payload.facts) ? payload.facts : [];
    const noNewFacts = !options.partialDelta && !options.truncated &&
        (options.personaParts ? options.personaParts.every(part => confirmsNoNewFacts(part.payload)) :
            confirmsNoNewFacts(payload, options.silent));
    const reviewFilter = noNewFacts ? options.reviewFilter ??
        extractQueryFloorText({ mes: options.sourceText || '' }, currentStoryFilter()).filterSignature : null;
    // A model can quote a whole paragraph (including an inner panel) as
    // witnessed evidence. Such a panel is never part of a shared fact.
    const usableFacts = rawFacts.filter(f => typeof f?.content === 'string')
        .map(f => ({ ...f, content: extractQueryFloorText({ mes:f.content }).text }))
        .filter(f => f.content.trim());
    // An inline presence-only event may have already applied commitments, relations and
    // profile changes. Supplement it in place so these independent updates survive.
    const supplement = options.silent && existing?.metadataOnly &&
        matchesTurn(existing, options.source);
    if (supplement) {
        if (!payload.present?.length && !payload.participants?.length) payload.present = existing.participants;
        if (!payload.userPresent?.length) payload.userPresent = existing.userMsgPresent;
        payload.location ||= existing.location;
        payload.summary ||= existing.summary;
    }
    const supplied = payload.storyTime || payload.timestamp || payload.time;
    const sourceText = typeof options.sourceText === 'string' ? options.sourceText : '';
    const sceneTime = presetCalendar ? readTransAmCalendar(sourceText, taPresence.timelineEnabled ? '' : supplied) : '';
    const segments = options.segments;
    // 续写仅补全尾标签时更新楼层指纹，不重复写入同一分支的事实和转述。
    const stateParts = options.stateParts || [];
    // Bind each claim to the body of its own continuation segment. A quote in an
    // embedded JSON block, summary, private panel or neighbouring scene is not proof.
    const personalEvidence = [], verifyGrant = [], commitments = [];
    const collectCommitments = getSettings().autoCommitments !== false && payload.commitments?.length;
    const rawGrants = Array.isArray(payload.grants) ? payload.grants : [];
    const turnRoster = [
        ...(Array.isArray(payload.present) ? payload.present : []),
        ...(Array.isArray(payload.participants) ? payload.participants : []),
        ...(Array.isArray(payload.trackedNpcs) ? payload.trackedNpcs : [])
    ].filter(n => typeof n === 'string' && n.trim() && !asPersona(n));
    for (const [i,part] of (options.personaParts || [{payload,prose:sourceText}]).entries()) {
        const rawPersonaClaims = Array.isArray(part.payload?.personaGrants) ? part.payload.personaGrants : [];
        const existingPersonaRefs = new Set(rawPersonaClaims.map(c => String(c?.factId ?? '').trim()).filter(Boolean));
        const routedPersonaClaims = protagonist && Array.isArray(part.payload?.grants)
            ? part.payload.grants.filter(g => g && typeof g === 'object' && asPersona(g.npcId) &&
                typeof g.quote === 'string' && g.quote.trim() &&
                !existingPersonaRefs.has(String(g.factId ?? '').trim()))
            : [];
        const claims = routedPersonaClaims.length ? [...rawPersonaClaims, ...routedPersonaClaims] : rawPersonaClaims;
        const hasClaims = protagonist && claims.length && part.prose;
        const changes = collectCommitments && part.payload?.commitments;
        const hasChanges = Array.isArray(changes) && changes.length;
        if (!hasClaims && !part.payload?.grants?.length && !hasChanges) continue;
        const prose = part.evidence ?? turnEvidence(part.prose, messageId).prose;
        if (hasChanges && prose) commitments.push({i,changes,prose,ids:part.ids});
        if (hasClaims && prose) personalEvidence.push({i,prose,claims,ids:part.ids});
        if (part.payload?.grants?.length) {
            const partRoster = [
                ...turnRoster,
                ...(Array.isArray(part.payload?.present) ? part.payload.present : []),
                ...(Array.isArray(part.payload?.participants) ? part.payload.participants : [])
            ].filter(n => typeof n === 'string' && n.trim() && !asPersona(n));
            verifyGrant[i] = npcGrantVerifier(prose, targetGraph, partRoster);
        }
    }
    const factByRef = new Map(usableFacts.map(f => [String(f.id ?? '').trim(), f]));
    const conflicts = new Map();
    for (const [i, g] of rawGrants.entries()) {
        if (!g || typeof g !== 'object' || asPersona(g.npcId)) continue;
        const ref = String(g.factId ?? '').trim();
        const fact = factByRef.get(ref) || targetGraph.resolveFactRef(ref);
        const issue = verifyGrant[segments ? g.segmentIndex : 0](g, fact);
        if (issue) conflicts.set(i, {npcId:g.npcId, factId:ref, issue});
    }
    const personalStamps = personalEvidence.map(({i,prose,claims})=>[i, floorStamp({mes:prose}),claims]);
    if (protagonist && (personalStamps.length || payload.relations?.length || payload.commitments?.length)) {
        personalStamps.unshift(protagonistId,pairedPlayer(rawChat?.[messageId - 1]).userStamp);
    }
    for (const {i,prose} of commitments) personalStamps.push(['promise',i,floorStamp({mes:prose})]);
    const deltaStamp = floorStamp({
        name: String(row?.swipe_id ?? 0),
        // An edit can negate a witness without changing the model's JSON.
        // Keep the original signature when no grants contradict their source.
        mes: JSON.stringify([payload, options.operations || [], ...(sceneTime ? [sceneTime] : []), ...(segments || []), ...stateParts, ...personalStamps,
            ...(conflicts.size ? [[...conflicts.keys()]] : []),
            ...(noNewFacts ? [{ reviewFilter, silent: !!options.silent, stamp: options.stamp }] : [])])
    });
    if (existing?.deltaStamp === deltaStamp) {
        if (options.partialDelta && !existing.silent) {
            existing.partialDelta = true;
            delete existing.noNewFacts;
            existing.coverageComplete = false;
            for (const idx of existing.coveredPairFloors || []) targetGraph.coveredFloors.delete(idx);
            existing.coveredPairFloors = [];
        }
        if (options.report) options.report.hadDelta = !existing.partialDelta &&
            (!existing.metadataOnly || existing.silent === true || existing.noNewFacts === true);
        if (row && options.stamp && existing.floorStamp !== options.stamp) {
            existing.floorStamp = options.stamp;
            for (const id of existing.segmentIds || []) {
                const segment = events.get(id);
                if (segment?.segmentOf === existing.id) segment.floorStamp = options.stamp;
            }
            if (!existing.reviewPending && !existing.refusedGrantCount && existing.coverageComplete && existing.coveredPairFloors?.includes(messageId)) {
                targetGraph.coveredFloors.set(messageId, options.stamp);
            }
        }
        return 'duplicate';
    }
    const anchor = targetGraph.ensureBaselineTimeAnchor(rawChat || [], presetCalendar);
    const eventStoryTime = presetCalendar
        ? sceneTime
        : targetGraph.normalizeStoryTime(supplied || extractTransAmTimeFromText(sourceText))
            || anchor?.currentLabel || anchor?.baseLabel || '';
    // The original delta may already have been indexed before Continue. Its
    // public references (including short IDs) remain valid across the rebuild.
    const player = pairedPlayer(rawChat?.[messageId - 1]);
    const priorFacts = segments && existing && existing.swipe === (row?.swipe_id ?? 0) &&
        existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe
        ? [...(targetGraph.factsByFloor.get(messageId) || [])].map(id => targetGraph.facts.get(id))
            .filter(f => f && (f.eventId === existing.id || events.get(f.eventId)?.segmentOf === existing.id))
            .sort((a, b) => a.orderIndex - b.orderIndex)
        : [];
    // A continued reply rebuilds the same branch. Keep author changes made
    // on its original floor while rechecking all generated state changes.
    const retainedStates = segments && existing && existing.swipe === (row?.swipe_id ?? 0) &&
        existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe
        ? targetGraph.roleStates?.filter(r => r.floor === messageId && r.source === 'manual') : null;
    const retainedBeliefs = retainedStates ? targetGraph.beliefObservations?.filter(r =>
        r.observedAtMsg === messageId && r.source === 'manual') : null;
    const retainedAuthorEdits = new Map();
    let seq = 0;
    const normalizedFacts = usableFacts.map(f => {
        const rawId = typeof f.id === 'string'
            ? f.id.trim()
            : (typeof f.id === 'number' && Number.isFinite(f.id) ? String(f.id) : '');
        seq++;
        const previous = priorFacts[seq - 1];
        const retained = previous && (previous.content === f.content || previous.authorOriginalContent === f.content) &&
            (previous.segmentIndex ?? 0) === f.segmentIndex && ![...idMap.values()].includes(previous.id);
        if (retained && (previous.authorOriginalContent || previous.authorRevoked?.length || previous.narratorChoice || previous.narratorBackground)) {
            retainedAuthorEdits.set(previous.id, previous);
        }
        const hasUniquePrefix = /^(?:fact_turn_|turn_|eg-backfill:)/.test(rawId);
        let finalId = retained ? previous.id : rawId;
        if (!retained && (!finalId || !hasUniquePrefix || targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId))) {
            const safeBase = (rawId || `f${seq}`).replace(/[^A-Za-z0-9_-]/g, '_');
            finalId = `turn_${messageId}_${seq}_${safeBase}`;
            while (targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                finalId += '_x';
            }
        }
        if (rawId) idMap.set(rawId, finalId);
        const factStoryTime = targetGraph.normalizeStoryTime(f.storyTime || f.timestamp || f.time, presetCalendar)
            || (segments ? segments[f.segmentIndex].timestamp : eventStoryTime);
        return {
            ...f,
            id: finalId,
            messageId,
            ...((f.isCore || f.core || f.importance === 'core' || (retained && previous.isCore)) ? { isCore: true } : {}),
            ...(retained && { shortId: previous.shortId }),
            ...(factStoryTime || presetCalendar ? { timestamp: factStoryTime } : {}),
            ...(retained && previous.authorOriginalContent && {
                content: previous.content, isSecret: previous.isSecret, timestamp: previous.timestamp
            }),
            supersedesFactId: f.supersedesFactId
                ? (idMap.get(f.supersedesFactId) ?? f.supersedesFactId)
                : f.supersedesFactId
        };
    });

    const normalizedGrants = rawGrants
        .filter((g, i) => g && typeof g === 'object' && !conflicts.has(i))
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

    // Presence, commitments and profiles still matter on a quiet turn. They are not evidence
    // that the narrative and the preceding player input can now be omitted.
    const complete = !options.partialDelta && normalizedFacts.length > 0 && normalizedFacts.length === rawFacts.length;
    const invalidGrants = rawGrants.length !== normalizedGrants.length ||
        (payload.grants !== undefined && !Array.isArray(payload.grants));
    const coveredPairFloors = !complete || invalidGrants ? [] : Array.isArray(options.overrideCoveredFloors)
        ? [...options.overrideCoveredFloors]
        : (row?.is_system && canReadRealtimeReply(row, true) ? [messageId]
            : (rawChat ? findRealtimeCoveredFloors(rawChat, messageId) : []));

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
    const keepNpc = name => typeof name === 'string' && name.trim() && !asPersona(name);
    const hasRealOtherNpc = rawParticipants.some(p => keepNpc(p) && !isFilteredCardTitle(p))
        || normalizedGrants.some(g => keepNpc(g?.npcId) && !isFilteredCardTitle(g.npcId));
    const cleanedParticipants = rawParticipants.filter(p => keepNpc(p) && (!hasRealOtherNpc || !isFilteredCardTitle(p)));
    const cleanedUserPresent = rawUserPresent?.filter(p => keepNpc(p) && (!hasRealOtherNpc || !isFilteredCardTitle(p))) ?? null;
    const cleanedGrants = normalizedGrants.filter(g => !asPersona(g.npcId) && (!hasRealOtherNpc || !isFilteredCardTitle(g.npcId)));

    const refused = await targetGraph.ingestEvent({
        event: {
            id: eventId,
            messageId,
            timestamp: eventStoryTime || `第${messageId}楼`,
            ...(presetCalendar && { presetCalendar: true }),
            location: payload.location || '',
            participants: cleanedParticipants,
            ...(Array.isArray(payload.trackedNpcs) && {trackedNpcs:payload.trackedNpcs.filter(n=>keepNpc(n) && !isFilteredCardTitle(n))}),
            summary: payload.summary || '',
            floorStamp: options.stamp ?? null,
            inlineStamp: inlineSignature(sourceText),
            proseStamp: proseSignature(sourceText),
            ...(options.partialDelta && { partialDelta: true }),
            ...(noNewFacts && { noNewFacts: true, reviewFilter }),
            ...((options.truncated || invalidGrants) && { incompleteExtraction: true }),
            swipe: row?.swipe_id ?? 0,
            ...player,
            ...(options.silent && { silent: true }),
            ...(!normalizedFacts.length && { metadataOnly: true }),
            deltaStamp,
            userMsgPresent: cleanedUserPresent,
            coveredPairFloors,
            coverageComplete: coveredPairFloors.includes(messageId)
        },
        facts: normalizedFacts,
        epistemicGrants: cleanedGrants
    }, {
        segments: segments?.map(s => ({
            ...s,
            participants: s.participants.filter(p => keepNpc(p) && !isFilteredCardTitle(p))
        })),
        // Interactive turns commit source evidence before contacting embeddings.
        skipEmbedding:targetGraph===graph && !!options.rawChat && targetGraph.embedder===embedder,
        afterSegment: options.afterSegment,
        signal: options.signal,
        retainedAuthorEdits,
        beforeCommit: () => {
            if (options.canCommit && !options.canCommit()) return false;
            if (existing && !supplement) {
                const sameBranch = (existing.swipe ?? 0) === (row?.swipe_id ?? 0) &&
                    existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe;
                targetGraph.rollbackFloor(messageId,{
                    keepManualRelations:sameBranch,
                    keepVerifiedRecalls:sameBranch && Boolean(options.silent || options.keepVerifiedRecalls ||
                        (options.stamp && existing.floorStamp===options.stamp))
                });
            }
            return true;
        }
    });
    if (refused === null) return false;
    if (refused.length) events.get(eventId).refusedGrantCount = refused.length;
    if (refused.length || conflicts.size) {
        events.get(eventId).rejectedPairs = [...refused,...conflicts.values()].map(g => ({
            npcId:targetGraph.resolveNpcId(g.npcId),
            factId:idMap.get(String(g.factId)) || g.factId
        }));
        for (const pair of events.get(eventId).rejectedPairs) {
            const rejected = targetGraph.facts.get(pair.factId);
            if (rejected?.messageId === messageId && !targetGraph.hasFactHolderAtFloor(pair.factId)) rejected.evidenceIssue = true;
        }
    }
    if (rawChat && !refused.length) {
        for (const idx of coveredPairFloors) {
            const m = rawChat[idx];
            if (m) targetGraph.coveredFloors.set(idx, floorStamp(m));
        }
    }
    for (const {i,prose,claims,ids} of personalEvidence) {
        const local = ref => {
            const key = String(ref ?? '').trim();
            const mapped = ids?.get(key) ?? key;
            return idMap.get(mapped) ?? mapped;
        };
        const evidenceOwner = targetGraph.npcs.has(protagonist.name) ? {name:'',aliases:[]} : protagonist;
        for (const claim of claims) {
            if (!claim || typeof claim !== 'object') continue;
            const fact = targetGraph.resolveFactRef(local(claim.factId));
            if (!fact || (fact.messageId === messageId && (fact.segmentIndex ?? 0) > i) ||
                !supportedPersonaGrant(evidenceOwner,claim,prose,fact)) continue;
            const accepted = targetGraph.grantPersonaKnowledge(protagonistId,fact.id,{
                learnedAtMsg:messageId,sourceType:claim.sourceType,sourceNpc:claim.sourceNpc,
                noticedCue:claim.noticedCue,distortedContent:claim.distortedContent,
                basisFactIds:Array.isArray(claim.basisFactIds) ? claim.basisFactIds.map(local) : []
            });
            if (accepted && options.report) options.report.personaGrants = (options.report.personaGrants || 0) + 1;
        }
    }
    const deltaContext = cleanedParticipants.map(p => targetGraph.resolveNpcId(p)).filter(Boolean);
    const promotedAliases = [];
    if (payload.aliases && typeof payload.aliases === 'object' && !Array.isArray(payload.aliases) && typeof targetGraph.recordAliasCandidate === 'function') {
        for (const [rawNpc, rawAliasVal] of Object.entries(payload.aliases)) {
            const resolvedOwner = targetGraph.resolveNpcId(rawNpc, { contextNpcs: deltaContext });
            if (!targetGraph.npcs.has(resolvedOwner)) continue;
            const list = Array.isArray(rawAliasVal) ? rawAliasVal : (typeof rawAliasVal === 'string' ? [rawAliasVal] : []);
            for (const rawAlias of list) {
                if (typeof rawAlias !== 'string' || !rawAlias.trim() || isFilteredCardTitle(rawAlias) || asPersona(rawAlias)) continue;
                const res = targetGraph.recordAliasCandidate(resolvedOwner, rawAlias.trim(), messageId);
                if (res?.status === 'promoted') promotedAliases.push({ npcId: resolvedOwner, alias: res.alias });
            }
        }
    }
    if (retainedStates?.length) targetGraph.importRoleStates(retainedStates);
    for (const row of retainedBeliefs || []) targetGraph.recordBelief(row);
    if (stateParts.length && targetGraph.recordStoryStates) {
        const main = events.get(eventId);
        const scenes = [main, ...(main?.segmentIds || []).map(id => events.get(id))];
        for (const { segment, changes, prose } of stateParts) {
            const scene = segments ? scenes.find(s => s?.segmentIndex === segments[segment].sceneIndex) : main;
            if (scene) targetGraph.recordStoryStates(changes, scene.id, segment, prose);
        }
    }
    let profileUpdatedCount = 0;
    const rawProfilePatches = Array.isArray(payload.profilePatches)
        ? payload.profilePatches
        : (payload.profilePatches && typeof payload.profilePatches === 'object'
            ? Object.entries(payload.profilePatches).map(([npc, patch]) => ({ npc, ...(patch || {}) }))
            : []);
    const acceptedProfiles=[];
    const profileProse=sourceText && (normalizedFacts.length || rawProfilePatches.length)
        ? turnEvidence(sourceText,messageId).prose : '';
    if (rawProfilePatches.length && typeof targetGraph.updateNpcProfile === 'function') {
        for (const item of rawProfilePatches) {
            if (!item || typeof item !== 'object') continue;
            const rawOwner = String(item.npc || item.npcId || item.name || '').trim();
            if (!rawOwner || isFilteredCardTitle(rawOwner)) continue;
            const resolvedOwner = targetGraph.resolveNpcId(rawOwner, { contextNpcs: deltaContext });
            if (!targetGraph.npcs.has(resolvedOwner)) continue;
            if (item.quote!=null) {
                const quote=typeof item.quote==='string'?item.quote.trim():'';
                const owner=targetGraph.npcs.get(resolvedOwner);
                const span=quote?findQuoteSpan(profileProse,quote):null;
                const matched=span?.matched||'';
                if (!span || ![owner.name,rawOwner].some(name=>name&&includesQuote(matched,name)) ||
                    /如果|假如|可能|梦见|谎称|听说|回忆|曾经|打算|[？?]/u.test(matched)) continue;
            }
            acceptedProfiles.push(item);
            const res = targetGraph.updateNpcProfile(resolvedOwner, item, {
                floor: messageId,
                source: 'story',
                recordRevision: true,
                allowAbilities: false
            });
            if (res?.changed) profileUpdatedCount++;
        }
    }
    if (normalizedFacts.length && targetGraph.projectProfileChanges && sourceText) {
        profileUpdatedCount += targetGraph.projectProfileChanges(normalizedFacts,messageId,
            profileProse,acceptedProfiles);
    }
    let relationUpdatedCount = 0;
    const rawRelations = Array.isArray(payload.relations) ? payload.relations : [];
    if (rawRelations.length && typeof targetGraph.updateNpcRelation === 'function') {
        for (const rel of rawRelations) {
            if (!rel || typeof rel !== 'object') continue;
            const rawFrom = String(rel.from || rel.npc || rel.npcId || '').trim();
            const rawTo = String(rel.to || rel.target || '').trim();
            if (!rawFrom || !rawTo || isFilteredCardTitle(rawFrom) || isFilteredCardTitle(rawTo)) continue;
            const fromPersona = asPersona(rawFrom);
            const resolvedFrom = fromPersona || targetGraph.resolveNpcId(rawFrom, { contextNpcs: deltaContext });
            const resolvedTo = asPersona(rawTo) || rawTo;
            if (!fromPersona && !targetGraph.npcs.has(resolvedFrom)) continue;
            if (resolvedTo !== protagonistId && targetGraph.personas?.has(resolvedTo)) continue;
            let patch = {stance:rel.stance,trust:rel.trust,note:rel.note};
            if (fromPersona) {
                const user = rawChat?.[messageId - 1];
                if (fromPersona !== protagonistId || !player.userStamp || !user?.is_user ||
                    !targetGraph.npcs.has(targetGraph.resolveNpcId(rawTo))) continue;
                patch = explicitUserAttitude(rel,rawTo,protagonist,stripPrivatePanels(rowData(user).text));
                if (!patch) continue;
            }
            const res = targetGraph.updateNpcRelation(resolvedFrom, resolvedTo, patch, {floor:messageId,recordRevision:true});
            if (res?.changed) relationUpdatedCount++;
        }
    }
    let commitmentUpdatedCount = 0;
    for (const {i,changes,prose,ids} of commitments) {
        const contextNpcs = segments?.[i]?.participants || deltaContext;
        const resolvePerson = name => {
            if (!name || isFilteredCardTitle(name)) return '';
            const key = asPersona(name) || targetGraph.resolveNpcId(name,{contextNpcs});
            return key && (key===protagonistId || targetGraph.npcs.has(key)) ? key : '';
        };
        const factIds = ids ? new Map([...ids].map(([k,v])=>[k,idMap.get(v) || v])) : idMap;
        commitmentUpdatedCount += applyCommitmentChanges(targetGraph,changes,{
            floor:messageId,storyTime:segments?.[i]?.timestamp || eventStoryTime,
            contextNpcs,resolvePerson,prose,factIds,source:'realtime'
        });
    }
    if (profileProse && normalizedFacts.length && !options.partialDelta && !segments?.length) {
        targetGraph.reconcileAttribution(() => profileProse, { floor: messageId, audit: false });
    }
    if (options.report && typeof options.report === 'object') {
        options.report.noNewFacts = noNewFacts;
        // A rejected sibling does not license replacing already verified
        // claims. The review below can still request the specific omission.
        options.report.hadDelta = (!options.partialDelta && normalizedFacts.length > 0) || noNewFacts ||
            (!rawFacts.length && cleanedGrants.length > 0 && !invalidGrants && !refused.length && !options.partialDelta);
        options.report.ingestedFacts = (options.report.ingestedFacts || 0) + normalizedFacts.length;
        if (payload._rejectedFactCount) options.report.rejectedFacts = Math.max(options.report.rejectedFacts || 0, payload._rejectedFactCount);
        options.report.refusedGrants = (options.report.refusedGrants || 0) + refused.length + conflicts.size;
        // Only ability-based refusals can be retried after lorebook sync.
        if (conflicts.size) options.report.refusedEvidence = [...conflicts.values()];
        options.report.acceptedGrants = Math.max(0,cleanedGrants.length-refused.length);
        options.report.refusedGrantObjects = refused;
        options.report.eventId = eventId;
        options.report.storyTime = eventStoryTime;
        options.report.participants = cleanedParticipants.filter(p => typeof p === 'string' && p.trim());
        options.report.factSamples = normalizedFacts.slice(0, 3).map(f => f?.content).filter(Boolean);
        if (promotedAliases.length) options.report.promotedAliases = promotedAliases;
        if (profileUpdatedCount > 0) options.report.profileUpdatedCount = (options.report.profileUpdatedCount || 0) + profileUpdatedCount;
        if (relationUpdatedCount > 0) options.report.relationUpdatedCount = (options.report.relationUpdatedCount || 0) + relationUpdatedCount;
        if (commitmentUpdatedCount > 0) options.report.commitmentUpdatedCount = (options.report.commitmentUpdatedCount || 0) + commitmentUpdatedCount;
    }
    if (conflicts.size) log('正文证据冲突，跳过授权', [...conflicts.values()]);
    if (refused.length) log('能力或证据不足，跳过授权', refused.map(g => [g.npcId, g.factId]));
    log('建图成功', eventId, '事实=', normalizedFacts.length);
    return true;
}

// The same floor can contain several completed turns after Continue. Local fact IDs
// commonly restart at "1"; remap each segment before combining grants and TELLs.
function combineTurnDeltas(parts, segments) {
    if (parts.length === 1) return parts[0].payload;
    const combined = { facts: [], grants: [], present: [], userPresent: [], profilePatches: [], aliases: {} };
    if (parts.every(part => part.payload.noNewFacts === true)) combined.noNewFacts = true;
    const presence = detectTransAmPresence(getContext(), globalThis);
    const presetCalendar = usesTransAmCalendar(presence);
    const known = new Map();
    let previousIds = new Map();
    let lastScope;
    const allocated = new Set();
    for (const [i, part] of parts.entries()) {
        const p = part.payload;
        const ids = new Map(previousIds);
        part.ids = ids;
        const supplied = p.storyTime || p.timestamp || p.time;
        const timestamp = (presetCalendar
            ? readTransAmCalendar(part.prose, presence.timelineEnabled ? '' : supplied)
            : supplied || extractTransAmTimeFromText(part.prose || '')) || segments.at(-1)?.timestamp || '';
        const roster = p.present || p.participants;
        const participants = Array.isArray(roster) ? roster.filter(name => typeof name === 'string' && name.trim()) : [];
        const location = typeof p.location === 'string' ? p.location : segments.at(-1)?.location || '';
        // Cumulative rewrites in the same scene may repeat facts and their
        // grants. Never collapse them across a change of time, place or cast.
        const scope = JSON.stringify([timestamp, location, [...participants].sort()]);
        if (scope !== lastScope) known.clear();
        const sceneIndex = scope === lastScope ? segments.at(-1).sceneIndex : i;
        lastScope = scope;
        segments.push({ timestamp, location, participants, sceneIndex, operations: part.operations?.length || 0 });
        for (const field of ['location', 'storyTime', 'time', 'timestamp', 'summary', 'eventId']) {
            if (p[field]) combined[field] = p[field];
        }
        // A later arrival cannot retroactively hear the player's earlier line.
        if (i === 0) combined.userPresent = p.userPresent || p.userMsgPresent || participants;
        for (const [field, values] of [['present', participants],
            ['trackedNpcs', p.trackedNpcs], ['relations', p.relations], ['commitments', p.commitments]]) {
            if (Array.isArray(values)) combined[field] = [...new Set([...(combined[field] || []), ...values])];
        }
        for (const [name, value] of Object.entries(p.aliases || {})) {
            combined.aliases[name] = [combined.aliases[name], value].flat().filter(Boolean);
        }
        const patches = p.profilePatches || [];
        combined.profilePatches.push(...(Array.isArray(patches) ? patches :
            Object.entries(patches).map(([npc, patch]) => ({ npc, ...patch }))));
        const facts = p.facts || [];
        for (const [seq, fact] of facts.entries()) {
            const id = String(fact?.id ?? '').trim();
            // Identical cumulative revisions should not duplicate facts. Never merge
            // distinct privacy scopes or import another segment's grants by local ID.
            const key = JSON.stringify([fact?.content, fact?.isSecret, fact?.timestamp, fact?.storyTime,
                fact?.requiresAbilities, fact?.supersedesFactId, fact?.state, fact?.subtle]);
            let next = known.get(key);
            if (!known.has(key)) {
                next = id && !allocated.has(id) ? id : 'seg_' + i + '_' + seq;
                while (allocated.has(next)) next += '_x';
                allocated.add(next);
                known.set(key, next);
                // Resolve before binding this segment's local ID: numbering
                // frequently restarts at 1 on the continuation.
                combined.facts.push({ ...fact, id: next, segmentIndex: i, orderIndex: combined.facts.length,
                    supersedesFactId: ids.get(String(fact?.supersedesFactId)) ?? fact?.supersedesFactId });
            }
            if (id) ids.set(id, next);
        }
        for (const g of Array.isArray(p.grants) ? p.grants : []) {
            if (!g) continue;
            const factId = ids.get(String(g.factId)) ?? g.factId;
            combined.grants.push({ ...g, factId, segmentIndex: i,
                ...(Array.isArray(g.basisFactIds) && { basisFactIds: g.basisFactIds.map(id =>
                    (ids.get(String(id)) === factId ? previousIds : ids).get(String(id)) ?? id) }) });
        }
        previousIds = ids;
    }
    return combined;
}

function readTurnDeltas(cleanedText) {
    cleanedText = restoreTransAmLabels(cleanedText);
    const parts = [];
    let partial = false;
    const pattern = /<ta_graph_delta\b[^>]*>([\s\S]*?)(<\/ta_graph_delta\s*>|(?=<(?:ta_graph_delta|graph_op|ta_resolve|ta_choices|ta_record|UpdateVariable)\b)|$)/gi;
    for (const match of cleanedText.matchAll(pattern)) {
        try {
            const payload = match[2] ? extractLastJsonPayload(match[1]) : extractJsonPayload(match[1]);
            // A prompt-filtered prefix retains JSON punctuation but replaces
            // the original keys with "". Its suffix is not a reliable delta.
            const valid = payload && typeof payload === 'object' && !Array.isArray(payload) &&
                !Object.keys(payload).some(key => !key.trim()) &&
                typeof payload.type !== 'string' && (payload.facts === undefined || Array.isArray(payload.facts)) &&
                (['facts','present','participants','grants','personaGrants','trackedNpcs','profilePatches','relations','commitments','roleStates']
                    .some(key => Array.isArray(payload[key])) || (payload.profilePatches && typeof payload.profilePatches === 'object'));
            if (!valid) { partial = true; continue; }
            if (!match[2]) partial = true;
            const end = match.index + match[0].length;
            const prose = cleanedText.slice(parts.at(-1)?.end || 0, match.index);
            parts.push({ payload, end, prose });
        } catch { partial = true; }
    }
    if (parts.length) {
        // A continuation may be the first segment that returned a delta.
        // Several bilingual paragraphs can legitimately share one delta:
        // only flag a gap if all the quoted evidence is in the later body.
        const first = parts[0];
        // A literal story tag in a brief is not a missing continuation.
        const source = extractQueryFloorText({mes:first.prose}).text;
        const bodies = [...source.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
        if (bodies.length > 1 && !/<(?:ta|tw)_source\b/i.test(first.prose) && first.payload.facts?.length) {
            const earlier = bodies.slice(0, -1).map(m => m[2]).join('\n');
            const last = bodies.at(-1)[2];
            if (first.payload.facts.every(f => {
                const evidence = f?.anchor || f?.content;
                return typeof evidence === 'string' && evidence.trim() && last.includes(evidence) && !earlier.includes(evidence);
            })) partial = true;
        }
        const tail = cleanedText.slice(parts.at(-1).end);
        if (extractQueryFloorText({ mes: tail }).text.replace(/<[^>]*>/g, '').trim()) partial = true;
        if (parts.length > 1 && parts.some(part => !part.payload.facts?.length && !confirmsNoNewFacts(part.payload))) partial = true;
    }
    return { parts, partial };
}

export async function parseAndApplyGraphMarkup(messageText, messageId, targetGraph = graph, options = {}) {
    if (!messageText || typeof messageText !== 'string' || options.rawChat?.[messageId]?.is_user) return false;
    const rejected = targetGraph === graph && options.rawChat ? staleInline.get(messageId) : null;
    if (rejected?.has(inlineSignature(messageText))) return false;
    // Continue may add another valid delta after an obsolete one. Never replay
    // a rejected block just because the combined tag fingerprint has changed.
    const accepted = rejected ? messageText.replace(GRAPH_BLOCKS_RE, block =>
        rejected.has(floorStamp({ mes: block })) ? '' : block) : messageText;
    if (!GRAPH_OPEN_RE.test(accepted) && !options.supplemental?.facts?.length) return false;
    const provider = targetGraph.embedder;
    const vectorSpace = provider?.spaceId, vectorRevision = provider?.revision, rateRevision = provider?.rateRevision;
    let updated = false;
    const cleanedText = visibleGraphMarkup(accepted, currentStoryFilter());
    const { parts: candidates, partial } = readTurnDeltas(cleanedText);
    if (options.supplemental?.facts?.length) {
        // The background request reviewed the filtered floor, including an
        // edited prefix whose stale delta was removed before a continuation.
        candidates.push({ payload: options.supplemental, end: Infinity, prose: cleanedText });
    }
    // A JSON receipt cannot serve as its own evidence. Filter each continuation
    // separately and keep its TELL operations bound to that same segment.
    const parts = candidates.filter(part => {
        part.evidence = turnEvidence(part.prose, messageId).prose;
        return Boolean(part.evidence);
    });
    if (!parts.length && (candidates.length || !turnEvidence(cleanedText, messageId).prose)) return false;
    const idMap = new Map();
    const operations = [];
    for (const match of cleanedText.matchAll(/<graph_op\b[^>]*>([\s\S]*?)<\/graph_op\s*>/gi)) {
        const segment = candidates.findLast(part => part.end <= match.index);
        if (segment && !segment.evidence) continue;
        operations.push(match);
        if (segment) (segment.operations ??= []).push(match);
    }
    if (parts.length) {
        const priorIds = new Set();
        for (const part of parts) {
            part.payload = validateTurnClaims(part.payload, part.evidence, targetGraph, priorIds, part.prose);
            for (const fact of part.payload.facts || []) if (fact?.id != null) priorIds.add(String(fact.id));
        }
        // Bind the dedup stamp to the verified passage, not to the claim
        // alone. Editing a quote invalidates the old observation.
        const beliefProofs = [];
        for (const [i, part] of parts.entries()) {
            if (!part.prose || !Array.isArray(part.payload?.beliefs) || !part.payload.beliefs.length ||
                getSettings().recallV2?.theoryOfMind === false) continue;
            part.beliefBody = part.evidence;
            beliefProofs.push([i, floorStamp({ mes: part.beliefBody }), part.payload.beliefs.slice(0, 6)]);
        }
        const segments = [];
        const payload = combineTurnDeltas(parts, segments);
        // Preserve per-segment evidence; never match the JSON block itself,
        // an embedded recap, someone else's thoughts or an adjacent scene.
        const stateParts = [];
        for (const [segment, part] of parts.entries()) {
            const changes = part.payload.roleStates;
            if (!Array.isArray(changes) || !changes.length || !part.prose) continue;
            stateParts.push({ segment, changes, prose:part.evidence });
        }
        const backup = options.rawChat?.[messageId]?.extra?.transam_continue_backup;
        const original = restoreTransAmLabels(backup?.original);
        const originalBody = typeof original === 'string' && original.match(/<((?:ta|tw)_zh)\b[^>]*>[\s\S]*?<\/\1\s*>/i)?.[0];
        const missingPrefix = originalBody && backup.swipe === (options.rawChat[messageId].swipe_id ?? 0) &&
            !/<ta_graph_delta\b/i.test(original) && parts[0].prose.includes(originalBody) &&
            /<(?:ta|tw)_zh\b/i.test(parts[0].prose.slice(parts[0].prose.indexOf(originalBody) + originalBody.length));
        const ok = await applyDeltaPayloadToGraph(payload, messageId, targetGraph, {
            ...options,
            idMap,
            stateParts,
            personaParts:parts,
            segments: segments.length ? segments : undefined,
            afterSegment: (i, scene) => {
                for (const match of parts[i].operations || []) applyOperation(match, parts[i], scene);
                applyBeliefs(parts[i], scene);
            },
            partialDelta: Boolean(partial || missingPrefix || accepted !== messageText) && !options.supplemental?.facts?.length,
            sourceText: messageText,
            operations: operations.map(match => match[0]).concat(beliefProofs)
        });
        if (ok === 'duplicate') return true;
        if (ok) updated = true;
    }

    if (options.canCommit && !options.canCommit()) return false;
    if (parts.length === 1 || (!parts.length && !partial)) {
        for (const match of operations) applyOperation(match, parts[0]);
        if (updated && parts[0]) applyBeliefs(parts[0]);
    }
    function applyBeliefs(part, scene) {
        const raw = part.payload?.beliefs;
        if (!part.beliefBody || !targetGraph.recordBelief) return;
        const participants = scene?.participants || [...(targetGraph.messagePresence.get(messageId) || [])];
        const text = part.beliefBody;
        for (const item of raw.slice(0, 6)) {
            if (!item || item.stance === 'clear') continue;
            const ref = String(item.factId || '').trim();
            const local = part.ids?.get(ref) || ref;
            const factId = idMap.get(local) || local;
            targetGraph.recordBelief({
                factId, npcId: item.npcId, targetNpcId: item.targetNpcId, stance: item.stance,
                evidence: item.evidence, observedAtMsg: messageId, source: 'inline'
            }, { participants, text });
        }
    }
    function applyOperation(match, segment, scene) {
        try {
            const op = extractJsonPayload(match[1]);
            if (op.type === 'TELL') {
                const localId = segment?.ids?.get(String(op.factId)) ?? op.factId;
                const resolvedFactId = idMap.get(localId) || localId;
                const granted = targetGraph.propagateFact({
                    fromNpcId: op.from,
                    toNpcId: op.to,
                    factId: resolvedFactId,
                    learnedAtMsg: messageId,
                    confidence: op.confidence ?? 0.85,
                    partialOrDistortedText: op.text || null,
                    isFalseRumor: Boolean(op.isFalseRumor),
                    requireCoPresence: true,
                    scene,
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

    if (updated && !(targetGraph===graph && options.rawChat && provider===embedder) && provider?.enabled && provider === targetGraph.embedder && vectorSpace === provider.spaceId &&
        vectorRevision === provider.revision && rateRevision === provider.rateRevision &&
        typeof targetGraph.ensureDistortedEmbeddings === 'function') {
        await targetGraph.ensureDistortedEmbeddings({signal:options.signal,active:options.canCommit});
    }

    if (updated && targetGraph===graph && options.rawChat) scheduleTurnVectors(messageId);
    if (parts.length && updated && options.rawChat) {
        const event = realtimeEventAt(targetGraph, messageId);
        if (event && !event.partialDelta && !event.sourceDeleted && (!event.metadataOnly || event.noNewFacts)) {
            inspectRealtimeResult(targetGraph, event, messageText, options.report);
        }
    }
    return updated;
}

/* ---------------------------- 角色解析 ---------------------------- */
function collectUserNames(context = getContext(), rawChat = [], extraChat = null) {
    const userNames = new Set(['User', 'user', '玩家', '你']);
    if (context?.name1 && String(context.name1).trim()) {
        const rawU = String(context.name1).trim();
        userNames.add(rawU);
        userNames.add(graph.resolveNpcId(rawU));
    }
    if (graph?.personas?.size) {
        for (const [pid, person] of graph.personas) {
            if (pid) userNames.add(pid);
            if (person?.name && String(person.name).trim()) userNames.add(String(person.name).trim());
            for (const alias of person?.aliases || []) {
                if (typeof alias === 'string' && alias.trim()) userNames.add(alias.trim());
            }
        }
    }
    const lists = extraChat && extraChat !== rawChat ? [rawChat, extraChat] : [rawChat];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
            if (m?.is_user && m?.name && String(m.name).trim()) {
                const rawU = String(m.name).trim();
                userNames.add(rawU);
                userNames.add(graph.resolveNpcId(rawU));
            }
        }
    }
    return userNames;
}

function isExcludedFollowNpc(id) {
    return !id || Boolean(graph?.findExcludedNpc?.(id)) || Boolean(graph?.isNpcArchived?.(id)) || Boolean(graph?.personas?.has?.(id));
}

// Resolve the latest explicit user action, ignoring quoted dialogue or casual mentions.
function followAction(text, userNames) {
    const forms = new Map();
    function add(form, id) {
        if (!form) return;
        if (!forms.has(form)) forms.set(form, new Set());
        forms.get(form).add(id);
    }
    for (const name of userNames) add(name, '');
    for (const [id, npc] of graph.npcs) {
        if (isExcludedFollowNpc(id) || userNames.has(id)) continue;
        const uniqueAliases = typeof graph.getUniqueAliasesForNpc === 'function'
            ? graph.getUniqueAliasesForNpc(id)
            : (Array.isArray(npc?.aliases) ? npc.aliases : []);
        for (const name of [id, npc?.name, ...uniqueAliases]) {
            if (typeof name !== 'string' || !name.trim()) continue;
            const trimmed = name.trim();
            add(trimmed, id);
            if (/^[\p{Script=Han}]{3,5}$/u.test(trimmed)) {
                add(trimmed.slice(0, 2), id);
                add(trimmed.slice(-2), id);
            }
        }
    }
    const names = [...forms.keys()].sort((a, b) => b.length - a.length);
    if (!names.length) return null;
    const pattern = names.map(n => n.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
    const namePattern = new RegExp(pattern, 'gu');
    const addressed = new Set();
    let solo = false;
    // Quoted dialogue is not a second instruction to switch viewpoints.
    const routingText = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\r\n]*"/g, ' ').trim();
    const clauses = routingText.split(/[，。；！？\n]|然后|随后|接着/);
    const callback = /^(?:(?:之后|以后|后|即刻|随即|立刻|马上|当即|直接|顺手|就|便|她|他|我)\s*){0,6}(?:回拨(?:了)?(?:电话|过去|给?(?:他|她|对方)|$)|回电|拨回去|打回去|回了(?:电话|消息|短信)|回复(?:了)?(?:他|她|对方|消息|短信|一句|过去|$))/;
    for (const [index, clause] of clauses.entries()) {
        if (/(?:独自|独处|一个人(?:在|去|回|留|坐|走|看|写|整理|洗|睡)|自己整理|关灯休息|挂断(?:了)?(?:电话|通话)|结束(?:了)?通话|放下(?:了)?(?:手机|听筒))/.test(clause)) {
            solo = true;
            addressed.clear();
        }
        if (/(?:没有|并未|不想|不再|没打算|不打算|不准备|不接|别给|不要|想起|回忆|如果|假如|要是|打算明天)/.test(clause)) continue;
        for (const match of clause.matchAll(namePattern)) {
            const ids = forms.get(match[0]);
            if (ids.size !== 1 || ids.has('')) continue;
            const left = clause.slice(0, match.index).trimEnd();
            const right = clause.slice(match.index + match[0].length).trimStart();
            if (/(?:提起|提到|谈起|谈到|说起|聊起|关于)[^，。]*$/.test(left)) continue;
            if (/^(?:的)?(?:事|名字|照片|传闻|绯闻|秘密|事迹|故事|往事)/.test(right)) continue;
            // A named incoming sender is the interlocutor only if the user calls/replies back.
            const incoming = /(?:收到(?:来自)?|接到|看到|看见|读到|看完)$/.test(left)
                ? right.match(/^(?:(?:发来|打来)?的)(?:未接来电|短信|消息|来电|电话|语音)(.*)$/) : null;
            const rest = incoming?.[1].trim();
            const returnsContact = incoming && (callback.test(rest)
                || !rest && callback.test((clauses[index + 1] || '').trimStart()));
            const direct = returnsContact || /(?:告诉|询问|问问|追问|叫住|喊住|联系|回复|回应|回拨|致电|打电话给|发短信给|发消息给|打给|拨给|发给|递给|走向|走到|找到|敲开|去见|去找|约见|看向|切到|切换到|转到|转向|镜头转至|拨通|拨打|接听|接起|问)$/.test(left)
                || /(?:给|向|对|跟|和|与|找|叫|朝|冲|对着|朝着|转身对)$/.test(left)
                    && /^(?:哥|姐|先生|小姐)?(?:补发|发|打|回|拨|说|道|讲|聊|通话|对话|互动|联系|交谈|商量|见面|开口|打招呼|笑|挥手|点头|问|确认|约|叮嘱|解释|提|：|:)/.test(right)
                || /等$/.test(left) && /^(?:回来|下班|回家|进门).{0,10}(?:说|聊|问|谈|提起|试探)/.test(right)
                || /(?:接起|接听|接通|接了)[^，。]{0,10}$/.test(left) && /^(?:打来|拨来)?的(?:电话|来电)/.test(right)
                || !left && /^(?:哥|姐)?[：:，,]/.test(routingText.slice(match[0].length)) && routingText.startsWith(match[0]);
            if (!direct) continue;
            solo = false;
            addressed.add([...ids][0]);
        }
    }
    return addressed.size || solo ? [...addressed] : null;
}

function continuingListener(previous, input, floor, userNames) {
    // userMsgPresent describes the *previous* user floor. Never expand physical
    // presence or unmask its assistant reply on the strength of that field.
    const raw = restoreTransAmLabels(String(previous ? rowData(previous).text : ''));
    const story = (raw.match(/<ta_zh\b[^>]*>([\s\S]*?)<\/ta_zh>/i)?.[1] || raw.replace(/<(\w+)\b[^>]*>[\s\S]*?<\/\1>/g, '')).trim();
    const ends = /挂断|挂了电话|忙音|通话(?:记录|结束)|结束通话|放下听筒|切断通话/;
    if (ends.test(story.slice(-300).replace(/(?:还没|没有|并未|未)挂断/g, '通话中'))) return [];
    if (!/对着听筒|继续通话|继续对电话那头|接着对电话那头/.test(input)
        && !/通话中|还没挂断|通话还在继续|电话那[头端]|听筒[里中]/.test(story.slice(-120))) return [];
    const listeners = new Set();
    for (const ev of graph.events.values()) {
        if (ev.messageId !== floor || ev.backfill) continue;
        for (const name of ev.userMsgPresent || []) {
            const id = graph.resolveNpcId(name);
            if (graph.npcs.has(id) && !userNames.has(id) && !isExcludedFollowNpc(id)) listeners.add(id);
        }
    }
    return listeners.size === 1 ? [...listeners] : [];
}

function resolveFollowState(context = getContext(), chatOverride = null, settings = getSettings()) {
    if (settings.speakerMode === 'scene') {
        return { activeNpc: '', resolvedNpc: '', isSceneMode: true, presentNpcs: [], mentionedNpcs: [] };
    }
    if (settings.speakerMode === 'manual' && settings.activeSpeaker) {
        const activeNpc = settings.activeSpeaker.trim();
        return {
            activeNpc,
            resolvedNpc: activeNpc ? graph.resolveNpcId(activeNpc) : '',
            isSceneMode: false,
            presentNpcs: [],
            mentionedNpcs: []
        };
    }

    const rawCardName = String(context?.name2 || context?.characters?.[context.characterId]?.name || '').trim();
    const resolvedCardName = rawCardName ? graph.resolveNpcId(rawCardName) : '';

    if (context?.groupId || graph.npcs.size === 0) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [] };
    }

    const rawChat = Array.isArray(context?.chat) ? context.chat : [];
    const scanChat = Array.isArray(chatOverride) && chatOverride.length > 0 ? chatOverride : rawChat;
    const userNames = collectUserNames(context, rawChat, scanChat);

    const maxFloor = rawChat.length > 0
        ? rawChat.length - 1
        : Math.max(-1, ...graph.messagePresence.keys());
    let latestPresenceFloor = -1;
    const presentNpcs = [];
    for (let f = maxFloor; f >= 0; f--) {
        const pres = graph.messagePresence.get(f);
        if (pres?.size > 0) {
            latestPresenceFloor = f;
            const seen = new Set();
            for (const p of pres) {
                const resolved = graph.resolveNpcId(p);
                if (!resolved || seen.has(resolved) || userNames.has(resolved) || userNames.has(p)) continue;
                if (isExcludedFollowNpc(resolved) || !graph.npcs.has(resolved)) continue;
                seen.add(resolved);
                presentNpcs.push(resolved);
            }
            break;
        }
    }

    const tail = scanChat.findLast(m => m && !m.is_system);
    const latest = tail?.is_user ? tail : rawChat.findLast(m => m && !m.is_system);
    const input = latest?.is_user ? String(rowData(latest).text || '').trim() : '';
    const action = input ? followAction(input, userNames) : null;
    const select = (targetNpcs, mentionedNpcs = []) => {
        const activeNpc = targetNpcs.length === 1 ? targetNpcs[0] : '';
        return { activeNpc, resolvedNpc: activeNpc, isSceneMode: !activeNpc, targetNpcs, presentNpcs, mentionedNpcs, userNames };
    };
    const isWorldEnsembleCard = !resolvedCardName || !graph.npcs.has(resolvedCardName);
    const soloPresenceFloor = latestPresenceFloor >= 0 && !presentNpcs.length
        && [...graph.messagePresence.get(latestPresenceFloor)].every(p => userNames.has(p) || userNames.has(graph.resolveNpcId(p)));

    if (isWorldEnsembleCard) {
        // World/ensemble card: keep 2.0.1 resolveSceneNpcs for normal on-stage interactions,
        // while honoring explicit solo/hangup, remote off-stage callback, and ongoing phone listeners.
        if (action) {
            if (!action.length) return { activeNpc: '', resolvedNpc: '', isSceneMode: true, targetNpcs: [], presentNpcs, mentionedNpcs: [], userNames };
            if (action.every(id => !presentNpcs.includes(id))) return select(action, action);
        } else if (soloPresenceFloor) {
            const lastAssistant = rawChat.findLastIndex(m => m && !m.is_system && !m.is_user);
            const listeners = lastAssistant === latestPresenceFloor
                ? continuingListener(rawChat[lastAssistant], input, latestPresenceFloor, userNames) : [];
            return listeners.length
                ? select(listeners)
                : { activeNpc: '', resolvedNpc: '', isSceneMode: true, targetNpcs: [], presentNpcs, mentionedNpcs: [], userNames };
        }
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: true, presentNpcs, mentionedNpcs: [], userNames };
    }

    if (action) return select(action, action);
    if (soloPresenceFloor) {
        const lastAssistant = rawChat.findLastIndex(m => m && !m.is_system && !m.is_user);
        return select(lastAssistant === latestPresenceFloor
            ? continuingListener(rawChat[lastAssistant], input, latestPresenceFloor, userNames) : []);
    }

    let cardEverPresent = false;
    for (const pres of graph.messagePresence.values()) {
        if (pres?.has(resolvedCardName)) {
            cardEverPresent = true;
            break;
        }
    }
    const cardSpokeInChat = rawChat.some(
        m => m && !m.is_user && !m.is_system && m.name && graph.resolveNpcId(String(m.name).trim()) === resolvedCardName
    );
    if (!cardEverPresent && !cardSpokeInChat) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [], userNames };
    }

    if (!presentNpcs.length || presentNpcs.includes(resolvedCardName)) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs, mentionedNpcs: [], userNames };
    }
    return select(presentNpcs);
}

function resolveActiveNpc(chatOverride = null) {
    return resolveFollowState(getContext(), chatOverride).activeNpc;
}

function writingPerspective(ctx, s = getSettings(), chatOverride = null) {
    return resolveFollowState(ctx, chatOverride, s);
}

function samePerspective(captured, ctx) {
    const current = writingPerspective(ctx);
    if (captured.personaStamp != null && captured.personaStamp !== personaStamp(ctx)) return false;
    return current.isSceneMode === captured.isSceneMode &&
        (current.isSceneMode || current.resolvedNpc === captured.activeNpc);
}

const perspectiveChanged = '发言角色已改变，本轮已停止。请确认当前角色后重新生成。';
function discardStalePrompt(data, ctx, epoch, reason = perspectiveChanged, captured = lastInterceptorSnapshot) {
    if (captured?.epoch === epoch && captured.recallLogId) {
        // stopGeneration can synchronously emit GENERATION_STOPPED. Commit
        // the specific reason first so the generic event cannot replace it.
        memoryLogStore?.recordOutgoing?.(captured.chatId, captured.recallLogId, {
            failed:true, stats:generationStats(captured.trace, 'haro', reason)
        });
    }
    // The old perspective may already be mixed into ST's messages. Removing
    // only our prompt slot (or throwing inside the event bus) cannot undo it.
    if (data.messages === ctx?.chat) data.messages = [];
    else data.messages.splice(0);
    storyPlans.delete(data);
    if (epoch !== generationEpoch) return;
    clearGenerationPrompts();
    pendingRecallContext = null;
    ctx?.stopGeneration?.();
    toast(reason, 'warning');
    refreshMemoryPanel();
}

const HOST_MACRO_RE = /\{\{[\s\S]*?\}\}|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/i;

// SillyTavern's getExtensionPrompt() trims each extension prompt and passes it
// through substituteParams(). Mirror that exact host transform before injecting
// and snapshotting so macros like {{user}} in stored profiles/facts never cause
// false-negative delivery verification or skip downstream prompt passes.
function resolveHostExtensionPrompt(text, ctx) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return '';
    if (!HOST_MACRO_RE.test(trimmed)) return trimmed;
    const sub = typeof ctx?.substituteParams === 'function'
        ? ctx.substituteParams
        : (typeof hostScript?.substituteParams === 'function' ? hostScript.substituteParams : null);
    if (sub) {
        try {
            const expanded = sub(trimmed);
            if (typeof expanded === 'string' && expanded.trim()) return expanded.trim();
        } catch { /* keep trimmed */ }
    }
    return trimmed;
}

function resolveHostMacroLine(line, ctx) {
    if (typeof line !== 'string' || !HOST_MACRO_RE.test(line)) return line;
    return resolveHostExtensionPrompt(line, ctx);
}

function diagnoseUnverifiedMemory(data, systems, parts, ownMemory) {
    if (!ownMemory) return '';
    const hasMarker = text => text.includes(HARO_MEMORY_MARKER) || text.includes('<epistemic_long_term_memory');
    const dupCount = parts.reduce((max, part) => {
        if (!part) return max;
        let count = 0;
        for (const text of systems) {
            let idx = text.indexOf(part);
            while (idx >= 0) {
                count++;
                idx = text.indexOf(part, idx + part.length);
            }
        }
        return Math.max(max, count);
    }, 0);
    if (dupCount > 1) {
        return '未能核对原因：system 消息中检测到多份相同记忆块（未唯一匹配）';
    }
    if (systems.some(hasMarker)) {
        return '未能核对原因：system 消息中存在哈罗记忆块，但内容与注入原文不一致（可能被宏替换、正则或其它扩展改写）';
    }
    if (data.messages.some(m => m?.role !== 'system' && hasMarker(outgoingText(m)))) {
        return '未能核对原因：哈罗记忆块位于非 system 消息中（可能被预设或插件转换了角色）';
    }
    return '未能核对原因：最终请求中未找到哈罗记忆块（可能被上下文上限裁剪或其它插件移除）';
}

/* ---------------------------- 拦截器 ------------------------------ */
// A truncated reasoning prefix and a separate, complete reasoning block
// can otherwise consume the whole story between them. Recover only a
// complete, plain narrative. A private panel never opens a new story.
function prepareWriterMarkup(text) {
    text = restoreTransAmLabels(text).replace(/<((?:ta|tw)_(?:dice_settled|roll_pool))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'');
    if (!/<(?:thinking|think|thought)\b/i.test(text)) return text;
    return text
        .replace(/<(thinking|think|thought)\b[^>]*>[^<]*?(<((?:ta|tw)_zh)\b[^>]*>[^<]+<\/\3\s*>\s*)(?=<\1\b[^>]*>[^<]*<\/\1\s*>)/gi, '$2')
        // Preserve explicitly quoted markup as an inert example. Never
        // treat code formatting as an escape for a private character panel.
        .replace(/(?:\x60{3}[^\x60]*\x60{3}|\x60[^\x60\r\n]*\x60)/g, sample =>
            sample.replace(/<(thinking|think|thought)>[^<]*<\/\1\s*>/gi, literal =>
                literal.replaceAll('<', '&lt;').replaceAll('>', '&gt;')));
}

function narrativeText(message, continuing = false) {
    if (typeof message?.mes !== 'string' || message.is_user || message.is_system) return message?.mes;
    const text = stripPrivatePanels(prepareWriterMarkup(message.mes));
    if (!continuing) return text.replace(NARRATIVE_STRIP_RE, '');
    // 三红续写护栏要区分未闭合、已闭合和尚未生成的建图块。
    return text.replace(NARRATIVE_STRIP_RE, (block, tag) =>
        /^(ta_graph_delta|graph_op)$/i.test(tag) ? block : '');
}

function isKnownAbsent(npc, floor) {
    const present = graph.messagePresence.get(floor);
    return present?.size > 0 && !present.has(npc);
}

function clipQueryRow(text, limit) {
    if (text.length <= limit) return text;
    const start = Math.floor(limit / 3);
    return text.slice(0, start) + '…' + text.slice(start + 1 - limit);
}

const STRUCTURED_STATUS_PANEL_RE = /<(?:magazine_status|status|hud|panel|location_bar|char_status)\b[^>]*>[\s\S]*?<\/(?:magazine_status|status|hud|panel|location_bar|char_status)\s*>/gi;

function buildCleanQuery(chat, floors, npc, isSceneMode = false, storyFilter = null) {
    const lines = [];
    const filter = storyFilter || currentStoryFilter();
    for (let i = chat.length - 1; i >= 0 && lines.length < 2; i--) {
        if (chat[i]?.is_system) continue;
        if (!isSceneMode && npc && isKnownAbsent(npc, floors[i])) continue;
        const resolved = extractQueryFloorText(chat[i], filter, floors[i]);
        const cleaned = chat[i]?.is_user
            ? resolved.text
            : String(resolved.text || '').replace(STRUCTURED_STATUS_PANEL_RE, '').trim();
        if (cleaned) lines.unshift(cleaned);
    }
    // Keep the premise and the unfinished action. A long player message must
    // leave some space for the previous scene, even with a very short reply.
    if (lines.length < 2) return clipQueryRow(lines[0] || '', 1500);
    const latest = clipQueryRow(lines[1], 1499 - Math.min(480, lines[0].length));
    return clipQueryRow(lines[0], 1499 - latest.length) + '\n' + latest;
}

function computeVisibleFullFloors(chat, precomputedFloors, rawChat, cutoff, resolvedNpc, isSceneMode, settings, targetGraph = graph, firstNarrative = null) {
    const visibleFullFloors = new Set();
    if (!Array.isArray(chat) || chat.length === 0) return visibleFullFloors;
    const resolvedTargetNpc = resolvedNpc && targetGraph?.resolveNpcId ? targetGraph.resolveNpcId(resolvedNpc) : resolvedNpc;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const floorIdx = Array.isArray(precomputedFloors) ? precomputedFloors[i] : i;
        if (floorIdx == null || floorIdx < 0) continue;
        if (Number.isInteger(firstNarrative) && floorIdx < firstNarrative) continue;
        if (i < cutoff && targetGraph?.isCoveredFloor?.(floorIdx, m, rawChat)) continue;
        if (m.is_system || rawChat?.[floorIdx]?.is_system) continue;
        if (!isSceneMode && settings?.maskAbsentHistory && resolvedTargetNpc) {
            const absent = typeof targetGraph?.isKnownAbsent === 'function'
                ? targetGraph.isKnownAbsent(resolvedTargetNpc, floorIdx)
                : (() => {
                    const present = targetGraph?.messagePresence?.get(floorIdx);
                    return Boolean(present?.size > 0 && !present.has(resolvedTargetNpc));
                })();
            if (absent) continue;
        }
        const mesText = typeof m.mes === 'string' ? m.mes : '';
        const isCompressedSummaryFloor = Boolean(
            m.__taHistoryCompacted ||
            (m.extra?.transam_history_window?.compact && mesText === m.extra.transam_history_window.compact) ||
            (!m.is_user && /<(?:ta|tw)_record\b/i.test(mesText) && !extractAssistantStoryText(mesText).text.trim())
        );
        if (isCompressedSummaryFloor) continue;
        visibleFullFloors.add(floorIdx);
    }
    return visibleFullFloors;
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
            return [...pres].filter(p => graph.npcs.has(p) && !graph.isNpcArchived?.(p));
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

function findNameOccurrenceIndex(lowerText, needle, from = 0) {
    if (!needle) return -1;
    let index = lowerText.indexOf(needle, from);
    if (!/^[a-z0-9_-]+$/i.test(needle)) return index;
    while (index >= 0) {
        if (!/[a-z0-9_]/i.test(lowerText[index-1] || '') &&
            !/[a-z0-9_]/i.test(lowerText[index+needle.length] || '')) return index;
        index = lowerText.indexOf(needle,index+1);
    }
    return -1;
}

// Mentioning a name can make it a useful search term without inviting that
// person's private point of view. Observe actual presence independently.
function sceneMentionIntent(text, start, length) {
    const left = text.slice(Math.max(0, start - 24), start).trimEnd();
    const right = text.slice(start + length, start + length + 24).trimStart();
    if (/(?:别|不许|不要|不准|不用|没(?:有)?|并未|不想|不打算|禁止|如果|假如|要是|等到|回忆|听说|想起|提到|提起|说起|聊起|谈起|谈论|关于|有关|想念|打听|好奇|据说|转述|想知道)[^，。！？；\n]{0,8}$/.test(left)) return 'topic';
    if (/^(?:早就|已经|刚刚?|也|仍然?|现在|此时|暂时|还|并|又|已|却|正){0,3}(?:不在(?!乎|意)|离场|退场|离开|走了|走远|走出|出门了|未到|没来|缺席|远在|在外地|离去|不见踪影)/.test(right) ||
        /送走了?$/.test(left)) return 'absent';
    if (/^的(?!视角)/.test(right)) return 'topic';
    if (/(?:镜头|视角|场景|画面|切镜|切换|转场)(?:切换|切|转|移)?(?:到|回|至|向)?(?:了)?[：:\s]*$/.test(left) ||
        /^(?:的)?视角(?:[，。：:！!?？\s]|$)/.test(right) ||
        /(?:@|＠|呼叫|呼喊|叫住|喊住|喊道|叫来|请来|找来|唤来|找到了?|找|喊|问问|问|叫|转向|看向|望向|走向|拨通|打电话给|联系|向|对)(?:了|着)?[：:“「"\s]*$/.test(left) ||
        /^(?:突然|终于|刚好|这时|又|正|也|推门|从.{1,8})?(?:登场|出场|入场|出现|来到|走进|进来|进门|推门而入|回来了?|返回|现身|抵达|赶到|开口|答道|接通了)/.test(right) ||
        /(?:^|[。！？!?\n：“「"])$/.test(left) && /^(?:[!！]|[，,：:\s]*(?:你|您|请|快来|过来|来一下|听我)|[，,][^。！？]{1,14}[？?])/.test(right)) return 'active';
    return 'mention';
}

function extractMentionedNpcsFromText(text, targetGraph = graph, { presentNpcs = [], intents = null } = {}) {
    if (typeof text !== 'string' || !text.trim() || !targetGraph?.npcs?.size) return [];
    const lower = text.toLowerCase();
    const hits = new Map(); // npcId -> bestIdx
    const recordHit = (id, needle) => {
        let idx = findNameOccurrenceIndex(lower, needle);
        if (idx < 0) return;
        const prev = hits.get(id);
        if (prev === undefined || idx < prev) hits.set(id, idx);
        if (!intents) return;
        // A later explicit entrance can reverse an earlier departure.
        while (idx >= 0) {
            const kind = sceneMentionIntent(lower, idx, needle.length);
            const prior = intents.get(id);
            if (kind !== 'mention' && (!prior || idx >= prior.idx && kind !== 'topic')) intents.set(id, { kind, idx });
            idx = findNameOccurrenceIndex(lower, needle, idx + needle.length);
        }
    };

    // 第一轮：无歧义真名、规范 ID 与唯一专属别名（可跨场景点名，例如「去找阿灿」）
    for (const [id, npc] of targetGraph.npcs) {
        if (!id || targetGraph.findExcludedNpc?.(id) || targetGraph.isNpcArchived?.(id)) continue;
        const uniqueAliases = typeof targetGraph.getUniqueAliasesForNpc === 'function'
            ? targetGraph.getUniqueAliasesForNpc(id)
            : (Array.isArray(npc?.aliases) ? npc.aliases : []);
        const names = [id, npc?.name, ...uniqueAliases]
            .filter(n => typeof n === 'string' && n.trim().length >= 2);
        for (const rawName of new Set(names)) {
            recordHit(id, rawName.trim().toLowerCase());
        }
    }

    // 第二轮：泛称/共享歧义称呼（如「大叔」「老板」「老陈」）——绝不跨场景捞人！
    // 仅当当前在场名单 presentNpcs 中恰好唯独 1 位角色拥有该称呼时，才消歧为焦点角色。
    const presentSet = new Set(
        (Array.isArray(presentNpcs) ? presentNpcs : [])
            .map(p => targetGraph.resolveNpcId?.(p) || p)
            .filter(id => id && targetGraph.npcs.has(id) && !targetGraph.findExcludedNpc?.(id) && !targetGraph.isNpcArchived?.(id))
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
            recordHit([...owners][0], aliasKey);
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
        if (typeof m.mes !== 'string' || !m.mes.trim()) continue;
        // A continuation must not replay an old command to cut to another scene.
        return m.is_user ? m.mes.trim() : '';
    }
    return '';
}

function currentQueryTurn(rawChat, queryText, maxFloor) {
    const latest = getLatestUserMessageText(rawChat, maxFloor);
    if (!latest || !queryText) return '';
    if (queryText.endsWith(latest)) return latest;
    // Very long messages may be clipped by buildCleanQuery. Never re-introduce
    // text missing from the already filtered query.
    if (queryText.length !== 1500 || latest.length <= 1019) return '';
    // At most 480 characters of history were reserved before a clipped input.
    for (let i = queryText.indexOf('\n'); i >= 0 && i <= 480; i = queryText.indexOf('\n', i+1)) {
        const tail = queryText.slice(i+1);
        if (tail === clipQueryRow(latest, tail.length)) return tail;
    }
    return queryText === clipQueryRow(latest, 1500) ? queryText : '';
}

function resolveSceneNpcs(rawChat, { maxFloor = Infinity, queryText = '', observedPresent = null, turnText } = {}) {
    const present = Array.isArray(observedPresent)
        ? observedPresent.filter(p => graph.npcs.has(p) && !graph.findExcludedNpc?.(p) && !graph.isNpcArchived?.(p))
        : resolveLatestObservedPresence(rawChat, maxFloor);
    const latestUserText = turnText ?? getLatestUserMessageText(rawChat, maxFloor);
    const intents = new Map();
    const mentions = extractMentionedNpcsFromText(latestUserText, graph, { presentNpcs: present, intents });
    const intent = id => intents.get(id)?.kind;
    const userMentioned = mentions.filter(id => intent(id) === 'active' ||
        (!intent(id) && (present.includes(id) || !present.length && !graph.messagePresence.size)));
    const contextual = mentions.length ? [] : extractMentionedNpcsFromText(queryText, graph, {
        presentNpcs: present, intents: present.length ? null : intents
    });
    const queryMentioned = mentions.length ? userMentioned : contextual.filter(id => !intent(id) || intent(id) === 'active');

    const ordered = [];
    const addUnique = (id) => {
        if (!id || !graph.npcs.has(id) || graph.findExcludedNpc?.(id) || graph.isNpcArchived?.(id) || intent(id) === 'absent' ||
            (!present.includes(id) && intent(id) === 'topic')) return;
        if (!ordered.includes(id) && ordered.length < 4) ordered.push(id);
    };

    // 1. 优先纳入本轮玩家明确点名的角色与当前场景真实在场人员；只要命中即止步，绝不向前几十楼捞已离场角色凑满 4 人
    for (const id of userMentioned) addUnique(id);
    for (const id of present) addUnique(id);

    // 2. 若当前 1-2 楼既无在场记录也无玩家点名，先看最近两楼查询文本点名，再最多有限回看最近 6 条非系统楼的首个在场快照
    if (!ordered.length) {
        for (const id of queryMentioned) addUnique(id);
    }
    if (!ordered.length && !present.length && Array.isArray(rawChat) && rawChat.length) {
        const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
        let checked = 0;
        for (let i = start; i >= 0 && checked < 6; i--) {
            if (rawChat[i]?.is_system) continue;
            checked++;
            const pres = graph.messagePresence.get(i);
            if (pres?.size) {
                for (const p of pres) addUnique(p);
                break;
            }
        }
    }

    // 3. 兼容未记录 messagePresence 的纯导入图谱
    if (!ordered.length && !mentions.length && !contextual.length && !present.length) {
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
    return detectTransAmPresence(ctx, globalThis).live;
}

// Recent narrative is visible to the writer. It never grants knowledge to an NPC.
// Count real ST rows, including hidden rows, exactly as the preset does.
function recentNarrativeStart(presence, rows, type, settings) {
    if (!Array.isArray(rows) || !presence.historyWindowEnabled || typeof presence.recentWindowStart !== 'function' ||
        !Number.isInteger(presence.historyFloors) || presence.historyFloors <= 0) return null;
    const tail = rows.at(-1);
    const replacing = (type === 'swipe' || type === 'regenerate') && tail && !tail.is_user && !tail.is_system;
    const count = rows.length - (replacing ? 1 : 0);
    if (count <= 0) return null;
    try {
        const first = presence.recentWindowStart(count);
        if (!Number.isSafeInteger(first) || first < 0 || first >= count) return null;
        if (settings.transamWindowOwner !== 'haro') return first;
        const start = Math.max(0, count - Math.max(4, Number(settings.recentWindowSize) || 16));
        return settings.steppedWindow ? Math.floor(start / 6) * 6 : start;
    } catch { return null; } // e.g. a preset was unloaded during generation
}

async function releaseRecentGhosts(type, options, dryRun) {
    const s = getSettings();
    if (dryRun || !s.enabled || !ASSISTANT_GENERATION_TYPES.has(type)) return;
    const ctx = getContext();
    if (!ctx?.chatId || !ctx.chat?.length || browsingOpening(ctx.chat)) return;
    // SillyTavern removes a regenerated answer from live chat before the
    // interceptor runs. A swipe only removes it from the generation copy.
    regenerationSource = type === 'regenerate'
        ? { chatId: ctx.chatId, length: ctx.chat.length, previous: ctx.chat.at(-2) } : null;
    const first = recentNarrativeStart(detectTransAmPresence(ctx, globalThis), ctx.chat, type, s);
    if (first === null) return;
    const restored = restoreRecentHaroHiddenFloors(ctx, first, { updateDom: setDomMessageGhost });
    if (restored.length) {
        try { await ctx.saveChat?.(); } catch (err) { log('恢复近期历史失败', err); }
    }
}

const finalTurnCue = '[TA_DYNAMIC] 本轮接续：从当前分支最近一条正文结尾的动作、位置和物品归属接起，再回应玩家本轮输入。旧摘要、记忆或建议与正文冲突时，以最近正文为准，不重演已完成的动作。区分玩家言行与未表露的意图，只写各人据其所知会有的反应。按情境回应到期约定或相关线索，勿强行兑现或揭谜。遵守三红本轮输出规则。';
function writerBoundary(rows, audience, single) {
    const lines = [
        '[哈啰 · 近期正文与角色认知] 近期全文供作者接续。记忆未摘录的亲历仍然有效，没说出口的想法只属于本人。',
        '在场只代表有机会感知。离场后只能看到回来时的结果，转述只知道听到的版本。凭可察觉的端倪试探，别把猜测写成证实，也别为秘密补造线索。'
    ];
    const scope = people => {
        if (!people?.size) return '';
        if (single) return people.has(single) ? '在场' : '未记录在场';
        const names = audience.filter(id => people.has(id) && !/[\r\n<>\[\]]/.test(id) && id.length <= 32);
        return names.length ? '记录在场者有' + names.slice(0, 8).join('、') : '';
    };
    let n = 0;
    for (let i = rows.length - 1; i >= 0 && n < 4; i--) {
        const { role, floor } = rows[i];
        if (role !== 'assistant') continue;
        n++;
        const scene = scope(graph.messagePresence.get(floor));
        const previous = rows[i - 1];
        // A deletion shifts messageId but intentionally leaves the event ID
        // stable. Do not infer who heard the player from the later scene.
        let heard = '';
        if (previous?.role === 'user' && previous.floor === floor - 1) {
            for (const event of graph.events.values()) {
                if (event.messageId !== floor || event.backfill || event.npcRepair || !Array.isArray(event.userMsgPresent)) continue;
                heard = scope(new Set(event.userMsgPresent));
                break;
            }
        }
        if (!scene && !heard) continue;
        lines.push((n === 1 ? '最近一条回复' : '倒数第' + n + '条回复') + '：' +
            [scene, heard && '该回复前的玩家发言时' + heard].filter(Boolean).join('；') + '。');
    }
    return [...lines, finalTurnCue].join('\n');
}

// Supply only the current generation's cleaned copies. A deleted/reused floor,
// edited message, or selected alternate invalidates the whole alignment.
function recentNarrativeRows(chatId) {
    const snap = lastInterceptorSnapshot;
    const ctx = getContext();
    if (!chatId || !snap?.recentRows?.length || chatId !== activeGraphChatId || chatId !== ctx?.chatId ||
        chatId !== snap.chatId || snap.epoch !== generationEpoch || !getSettings().enabled ||
        snap.chatLength !== ctx.chat?.length) return [];
    for (const row of snap.recentRows) {
        const live = ctx.chat[row.floor];
        if (!live || live.is_system || (live.swipe_id ?? 0) !== row.swipe || floorStamp(live) !== row.stamp) return [];
    }
    return snap.recentRows.map(({ floor, role, content }) => ({ floor, role, content }));
}
const recapOnly = /^\s*<(?:ta|tw)_record\b[^>]*>\s*【历史摘要】/i;
function recentWriterText(text, continuing = false) {
    // Keep normal prose and speech. Do not reintroduce recaps or private panels into the writer window.
    return stripPrivatePanels(prepareWriterMarkup(text)).replace(/<((?:ta|tw)_(?:plan|record|hub|choices|resolve)|ta_graph_delta|graph_op|thinking|think|thought|cot)\b[^>]*>(?:[\s\S]*?<\/\1\s*>|(?:(?!<(?:ta|tw)_(?:zh|source)\b)[\s\S])*)/gi, (block, tag) => {
        if (!continuing || !/^(?:ta_graph_delta|graph_op|(?:ta|tw)_record)$/i.test(tag)) return '';
        // P12 needs the open/closed state to resume generation. Preserve the
        // bracket/quote state of a partial JSON block without replaying facts.
        const opening = '<' + tag + '>';
        const record = /_record$/i.test(tag);
        if (/<\/\w+\s*>$/.test(block)) return opening + (record ? '' : '{}') + '</' + tag + '>';
        const body = block.slice(block.indexOf('>') + 1);
        return opening + (record ? '' : body.replace(/"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|[^"{}[\],:\s]+/g, value =>
            value.startsWith('"') ? (/^"(?:\\[\s\S]|[^"\\])*"$/.test(value) ? '""' : '"') : '0'));
    });
}

// Verify the selected branch against the actual assistant content, not a
// matching sentence in memory, a recap, or the preset's pre-transform copy.
// Never inject a second copy from live chat: that would bypass prompt-only
// regexes and the host's context budget.
function storySegments(text) {
    text = recentWriterText(normalizeTransAmStoryMarkup(text));
    const normalize = s => s.replace(/[\s¦\u200b\ufeff]+/g, '');
    const parts = Array.from(text.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/gi),
        m => normalize(m[2])).filter(Boolean);
    // Plain replies and prompt-only regexes that unwrap the story are valid.
    // A standalone panel, archive or graph block is never a replacement.
    if (!parts.length && !/<\/?(?:ta_|tw_|graph_op\b)/i.test(text)) {
        const plain = normalize(text);
        if (plain) return [plain];
    }
    return parts;
}

// Floor zero is never a completeness check, even if it lacks greeting
// metadata or a deletion moved a generated message into the first slot.
function latestStoryForTurn(raw, start, end, type) {
    if (start === null) return null;
    for (let floor = end - 1; floor >= Math.max(1, start); floor--) {
        const live = raw[floor];
        if (!live || live.is_system || live.is_user || live.extra?.tool_invocations?.length ||
            live.extra?.type === 'narrator') continue;
        const source = rowData(live).text;
        if (typeof source !== 'string') continue;
        const parts = storySegments(source);
        if (parts.length) return { floor, parts, type, swipe:live.swipe_id ?? 0, stamp:floorStamp(live) };
    }
    return null;
}

// Only compare literal portions of macros. ST can expand them between the
// interceptor and the prompt, and evaluating them twice could change state.
function matchesStoryPart(value, wanted) {
    if (value === wanted) return true;
    wanted = wanted.replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '{{$1}}');
    if (!wanted.includes('{{')) return value.includes(wanted);
    let at = 0;
    for (const literal of wanted.split(/\{\{[^{}]+\}\}/)) {
        if (!literal) continue;
        const index = value.indexOf(literal, at);
        if (index < 0) return false;
        at = index + literal.length;
    }
    return at > 0;
}

const openingChanged = '生成期间切换了开场白，已停止旧分支的请求。请在当前分支重试。';

function switchedOpening(trace, rows) {
    return trace?.openingSwipe != null && (!rows?.[0] || rows[0].is_user ||
        (rows[0].swipe_id ?? 0) !== trace.openingSwipe);
}

function latestStoryIssue(messages, expected, raw, length) {
    const label = '#' + expected.floor + ' 楼';
    const row = raw[expected.floor];
    if (raw.length !== length || !row || row.is_system || row.is_user || (row.swipe_id ?? 0) !== expected.swipe ||
        floorStamp(row) !== expected.stamp) {
        return '生成期间聊天或 ' + label + '的选中回复发生变化，已停止生成。请确认当前分支后重试。';
    }
    let remaining = expected.parts.length;
    let sawBody = false;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role !== 'assistant' || m.tool_calls?.length || m.tool_call_id ||
            m.__taHistoryCompacted || m.__taHistoryBackfilled) continue;
        const text = outgoingText(m);
        if (!text.trim()) continue;
        if (Number.isInteger(m.__taFloor) && m.__taFloor !== expected.floor) break;
        const parts = storySegments(text);
        if (parts.length) sawBody = true;
        for (let j = parts.length - 1; j >= 0; j--) {
            if (!matchesStoryPart(parts[j], expected.parts[remaining - 1])) continue;
            if (--remaining === 0) return '';
        }
        // Unmarked provider prefills may follow the actual assistant row.
        if (m.__taFloor === expected.floor && remaining === expected.parts.length) break;
    }
    return sawBody
        ? label + '的正文与当前分支不一致或有缺段，已停止生成。请检查该楼和提示词正则。'
        : '请求里缺少 ' + label + '的正文，已停止生成。请检查可用上下文和历史窗口。';
}

// Use the full cast, even if only four characters fit the recall budget.
function currentSceneAudience(ctx) {
    const snap = lastInterceptorSnapshot;
    if (snap?.chatId === ctx.chatId && snap.epoch === generationEpoch && snap.sceneAudience) return snap.sceneAudience;
    const observedPresent = resolveLatestObservedPresence(ctx.chat);
    const { sceneNpcs } = resolveSceneNpcs(ctx.chat, { observedPresent });
    return [...new Set([...sceneNpcs, ...observedPresent])];
}

// An undefined return leaves single-character history to its existing policy.
// An empty string is a deliberate refusal to supply a shared summary.
function sceneHistorySummary(chatId, floor) {
    const ctx = getContext();
    if (!chatId || chatId !== activeGraphChatId || ctx?.chatId !== chatId || !Number.isInteger(floor) ||
        !ctx.chat?.[floor]) return '';
    const s = getSettings();
    const speaker = resolveActiveNpc();
    if (s.speakerMode !== 'scene' && !(s.speakerMode === 'follow' && !ctx.groupId &&
        graph.npcs.size > 0 && !graph.npcs.has(speaker && graph.resolveNpcId(speaker)))) return undefined;
    return graph.sceneFloorVisibility(floor, currentSceneAudience(ctx), ctx.chat[floor]).lines.join('；');
}

const sceneOmission = '[本段无可共享的现场记录]';

function sceneHistoryText(text, floor, audience, rawChat, compacted = false) {
    const { restricted, lines } = graph.sceneFloorVisibility(floor, audience, rawChat[floor]);
    const summary = lines.join('；');
    if (compacted || /^\s*<(?:ta|tw)_record\b[^>]*>\s*【历史摘要】/i.test(text)) {
        return summary ? '<ta_record>【历史摘要】\n' + summary + '\n</ta_record>' : sceneOmission;
    }
    if (restricted) return summary || sceneOmission;
    // A public narrative can coexist with an omniscient recap or inner voice.
    return text.replace(/<((?:ta|tw)_(?:npc_inner|inner|plan|record))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
        (_, tag) => summary && /_record$/i.test(tag) ? '<' + tag + '>' + summary + '</' + tag + '>' : '').trim() || sceneOmission;
}

function scopeHistoryBackfill(messages, audience, rawChat, chatId) {
    return messages.filter(msg => {
        if (!msg?.__taHistoryBackfilled) return true;
        if (msg.role !== 'system') return false;
        const rows = [];
        // Rebuild from the graph, never trust a scoped flag, free-form header or
        // text that could have been cut in the middle during context trimming.
        for (const match of outgoingText(msg).matchAll(/^\[#(\d+) (?:AI|用户)\] ([^\r\n]*)/gm)) {
            const floor = Number(match[1]) - 1;
            const row = rawChat[floor];
            const line = audience ? graph.sceneFloorVisibility(floor, audience, row).lines.join('；')
                : historySummary(chatId, floor, match[2]);
            if (line) rows.push('[#' + (floor + 1) + (row.is_user ? ' 用户] ' : ' AI] ') + line);
        }
        if (!rows.length) {
            replaceOutgoingText(msg, '');
            return Array.isArray(msg.content) && msg.content.length > 0;
        }
        replaceOutgoingText(msg, [audience ? '【早先历史摘要补充 · 共同见闻】' : '【早先历史摘要补充 · 角色认知】', ...rows].join('\n'));
        return true;
    });
}


// 预设的窗口外摘要在普通历史遮蔽后才被拼接，不能直接重放全知原文。
function historySummary(chatId, floor, summary) {
    const ctx = getContext();
    if (!chatId || chatId !== activeGraphChatId || ctx?.chatId !== chatId ||
        !Number.isInteger(floor) || !ctx.chat?.[floor]) return '';
    const s = getSettings();
    const { resolvedNpc: npc, isSceneMode } = writingPerspective(ctx, s);
    if (isSceneMode) return sceneHistorySummary(chatId, floor) || '';
    if (!npc) return '';
    const visibility = graph.getFloorVisibilityForNpc(floor, npc);
    if (visibility.isAbsent && s.maskAbsentHistory !== false) return '';
    if (visibility.visibleLines.length) return visibility.visibleLines.join('；');
    // Presence alone cannot authorize a free-form recap, which may include
    // thoughts copied from a private panel. With no grants, accept only a
    // literal excerpt of the public body, never a summary of player intent.
    const row = ctx.chat[floor];
    const literal = typeof summary === 'string' ? summary.trim() : '';
    if (visibility.isRestricted || row.is_user || !literal || /[<>]/.test(literal) ||
        !graph.messagePresence.get(floor)?.has(npc)) return '';
    const source = recentWriterText(rowData(row).text);
    for (const block of source.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
        if (block[2].includes(literal)) return literal;
    }
    return '';
}

globalThis.epistemicGraphInterceptor = async function (chat, contextSize, abort, type) {
    const s = getSettings();
    clearGenerationPrompts(!s.enabled || ASSISTANT_GENERATION_TYPES.has(type));
    if (!s.enabled) {
        preparingGeneration = null;
        pendingRecallContext = null;
        generationEpoch++;
        return;
    }
    // 非助手生成请求（如 quiet / impersonate / 外部 MVU 更新）仅清空注入槽，绝不覆盖等待落定的 pendingRecallContext 或打断正在进行的生成轮次
    if (!ASSISTANT_GENERATION_TYPES.has(type) || !Array.isArray(chat) || chat.length === 0) return;
    pendingRecallContext = null;
    const myEpoch = ++generationEpoch;
    const prior = regenerationSource;
    regenerationSource = null;
    const ctx = getContext();
    const pending = preparingGeneration;
    const trace = type === 'normal' && pending?.player && pending.chatId === ctx?.chatId &&
        ctx.chat?.at(-1) === pending.player ? pending : startGenerationTrace(ctx);
    trace.player = null;
    trace.epoch = myEpoch;
    preparingGeneration = trace;
    try {
        await prepareWritingTurn(chat, abort, type, s, prior, trace);
    } finally {
        if (preparingGeneration === trace) preparingGeneration = null;
    }
};

async function prepareWritingTurn(chat, abort, type, s, prior, trace) {
    const myEpoch = trace.epoch;
    const pause = reason => {
        stopBeforeRecall(trace, trace.waitTimeout ? 'wait_timeout' : 'haro', reason);
        toast(reason, 'warning');
        abort?.(true);
    };
    if (switchedOpening(trace, getContext()?.chat)) return pause(openingChanged);

    if (myEpoch !== generationEpoch) return;

    const initialChatId = getContext()?.chatId;
    if (!initialChatId || initialChatId !== trace.chatId) return;
    if (activeGraphChatId !== initialChatId) {
        const synced = await ensureChatGraphSynced(initialChatId);
        if (!synced || myEpoch !== generationEpoch) return;
    }

    const context = getContext();
    const startChatId = context?.chatId;
    if (!startChatId || startChatId !== initialChatId || activeGraphChatId !== startChatId) return;
    if (browsingOpening(context.chat)) {
        deferOpening(context);
        return;
    }
    const awaitingOpening = awaitingOpeningReply(context.chat);
    if (trace.openingSwipe != null) {
        trace.openingNote = '#0 免正文校验';
        if (awaitingOpening) {
            deferredOpeningChatId = startChatId;
            trace.openingNote += ' · 首轮跳过召回，收到首条回复后依次建图开场白与本楼';
        }
    }

    // Never join the collection of analysis/provider jobs on a foreground
    // request. A structural edit, unlike a slow provider, invalidates sources.
    const background = turnBusy(startChatId) || rubyBusy(startChatId) || detectTransAmPresence(context,globalThis).busy;
    trace.waiting = false;
    enterGenerationPhase(trace, 'prepare');
    if (background) trace.flowNote = '后台仍在处理，本次只读已确认的记忆，未等待副接口';
    const structure = reconcileFloors(context);
    if (structure) {
        try { await boundedTurnWait(structure, 300, turnController?.signal); }
        catch { return pause('楼层刚有删改，尚未确认当前分支。请在重排完成后重试。'); }
    }
    if (myEpoch !== generationEpoch || startChatId !== currentChatId()) return;
    bindCurrentPersona(context);
    const graph = graphForSend(startChatId);
    if (!background) void checkLegacyFollowups().catch(() => log('旧档核对稍后重试'));
    if (myEpoch !== generationEpoch || startChatId !== currentChatId() || !getSettings().enabled) return;
    const rawChat = Array.isArray(context.chat) ? context.chat : [];
    const precomputedFloors = graph.sourceFloors(chat, rawChat);

    const expectedPersona = personaStamp(context);
    const followState = writingPerspective(context, s, chat);
    const { activeNpc, resolvedNpc, isSceneMode } = followState;
    // 尚未选定发言角色时仍要执行严格归档过滤和隐藏待决提醒。
    if (!isSceneMode && !activeNpc && s.transamArchivePolicy !== 'strict' && !s.hideUnresolvedLedger &&
        !detectTransAmPresence(context, globalThis).patched) return;

    if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
        eventSource.makeLast?.(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
    }

    const lastRealIdx = rawChat.findLastIndex(m => !m?.is_system);
    const tailIsAssistant = lastRealIdx >= 0 && !rawChat[lastRealIdx]?.is_user;
    // In a run of consecutive assistant messages, removing the new tail
    // twice would discard the last action that still belongs to this branch.
    const alreadyRemoved = type === 'regenerate' && prior?.chatId === startChatId &&
        prior.length === rawChat.length + 1 && prior.previous === rawChat.at(-1);
    const historyType = alreadyRemoved ? 'normal' : type;
    const replacing = historyType === 'swipe' || historyType === 'regenerate';
    // Some clients keep the replaced answer in the generation copy. Exclude
    // only a verified trailing copy, before it can influence the recall query.
    const lastCopy = chat.at(-1);
    if (replacing && tailIsAssistant && chat !== rawChat && lastCopy && !lastCopy.is_user &&
        !lastCopy.is_system && precomputedFloors.at(-1) === lastRealIdx && lastCopy.mes === rawChat[lastRealIdx].mes) {
        chat.pop();
        precomputedFloors.pop();
    }
    const totalMessages = chat.length;
    const tailRawMsg = rawChat.length ? rawChat[rawChat.length - 1] : null;
    const tailIsEmptyAssistantPlaceholder = Boolean(tailRawMsg && !tailRawMsg.is_user && !tailRawMsg.is_system && !String(tailRawMsg.mes || '').trim());
    const targetFloor = ((replacing || type === 'continue') && tailIsAssistant)
        ? lastRealIdx
        : (tailIsEmptyAssistantPlaceholder ? (rawChat.length - 1) : (rawChat.length || totalMessages));
    trace.floor = targetFloor;
    traceFlow(background ? 'fast' : 'send',targetFloor,{revision:activeGraphRevision,tasks:turnTasks.size});
    const retrievalMsgId = type === 'continue' ? targetFloor : Math.max(0, targetFloor - 1);
    const beforeFloorStamp = rawChat[targetFloor] ? floorStamp(rawChat[targetFloor]) : '';

    const queryText = buildCleanQuery(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
    const turnText = currentQueryTurn(rawChat, queryText, retrievalMsgId);
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;

    let scenePrompt = '';
    let activeFacts = [];
    let coreFacts = [];
    let historicalFacts = [];
    let sceneNpcs = [];
    let sceneFocusNpcs = [];
    let usedPresentNpcs = [];
    let singleMeta = null;
    const sceneRecallDetails = [];
    const sceneMergedItems = [];
    const emittedHistoricalIds = [];

    const vectorTimeoutMs = normalizeVectorTimeoutMs(s.vectorTimeoutMs);
    const untilVector = nowMs() + vectorTimeoutMs;
    const turnVectorPromises = new Map();
    let vectorNoteAdded = false;
    const noteVectorFallback = (label, extra = { ms: vectorTimeoutMs }) => {
        if (vectorNoteAdded) return;
        vectorNoteAdded = true;
        traceFlow('vector', targetFloor, extra);
        trace.flowNote = [trace.flowNote, label].filter(Boolean).join(' · ');
    };
    const noteVectorTimeout = () => noteVectorFallback(`向量未及时返回（>${vectorTimeoutMs}ms），使用本地检索`, { ms: vectorTimeoutMs });
    const recallOpts = {
        ...s.recallV2,
        queryVector: async (provider, text) => {
            const normalizedText = String(text || '').trim();
            if (!normalizedText) return null;
            const cacheKey = `${provider?.spaceId || ''}\0${normalizedText}`;
            if (turnVectorPromises.has(cacheKey)) return await turnVectorPromises.get(cacheKey);
            const remaining = Math.ceil(untilVector - nowMs());
            if (remaining <= 0) {
                noteVectorTimeout();
                return null;
            }
            const callStartedAt = Date.now();
            const req = (async () => {
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                let graceTimer = null;
                const clearGrace = () => {
                    if (graceTimer !== null && typeof clearTimeout === 'function') {
                        clearTimeout(graceTimer);
                        graceTimer = null;
                    }
                };
                try {
                    const embedPromise = Promise.resolve(provider.embedText(normalizedText, { signal: controller?.signal }));
                    embedPromise.then(clearGrace, clearGrace);
                    const vec = await boundedTurnWait(embedPromise, remaining, controller?.signal, () => {
                        if (typeof setTimeout === 'function' && controller) {
                            graceTimer = setTimeout(() => {
                                graceTimer = null;
                                try { controller.abort(); } catch { /* ignore */ }
                            }, 3000);
                            graceTimer?.unref?.();
                        } else {
                            try { controller?.abort(); } catch { /* ignore */ }
                        }
                    });
                    if (!vec && provider?.lastFailure && provider.lastFailure.at >= callStartedAt) {
                        const f = provider.lastFailure;
                        const reason = f.kind === 'rate_limit'
                            ? '向量接口限流，使用本地检索'
                            : (f.kind === 'http' && f.status
                                ? `向量接口返回 HTTP ${f.status}，使用本地检索`
                                : (f.kind === 'dimension'
                                    ? '向量维度不匹配，使用本地检索'
                                    : '向量接口请求失败，使用本地检索'));
                        noteVectorFallback(reason, f.status ? { http: f.status } : {});
                    }
                    return vec;
                } catch {
                    noteVectorTimeout();
                    return null;
                }
            })();
            turnVectorPromises.set(cacheKey, req);
            return await req;
        },
        autoCommitments: s.autoCommitments,
        commitmentCooldown: s.commitmentCooldown
    };
    const taPresence = detectTransAmPresence(context, globalThis);
    const presetCalendar = usesTransAmCalendar(taPresence);
    // 仅当补丁版三红预设处于活跃状态且替代认知规则模块启用时才精简页脚；旧聊天残留标记不得触发精简
    const compactRules = Boolean(
        taPresence.patched &&
        (taPresence.haroRuleEnabled || taPresence.epistemicGateEnabled || taPresence.characterContinuityEnabled)
    );
    const skipOpeningRecall = awaitingOpening && !realtimeEventAt(graph, 0) && !graph.facts.size && !graph.npcs.size;
    const injectedFactsByNpc = new Map();
    const emittedReminders = [];
    const focusLines = taPresence.patched ? [] : undefined;
    const currentSceneLocation = inferLatestSceneLocation(rawChat, retrievalMsgId);
    const coordinatedPre = transamWindowCoordinated(context, s);
    const preWindow = (coordinatedPre && Number.isInteger(taPresence.historyFloors) && taPresence.historyFloors > 0)
        ? taPresence.historyFloors
        : Math.max(4, Number(s.recentWindowSize) || 16);
    const preRawCutoff = Math.max(0, totalMessages - preWindow);
    const preCutoff = s.steppedWindow ? Math.floor(preRawCutoff / 6) * 6 : preRawCutoff;
    const preFirstNarrative = recentNarrativeStart(taPresence, rawChat, historyType, s);
    const effectivePreCutoff = preFirstNarrative !== null
        ? (() => { const idx = precomputedFloors.findIndex(fl => Number.isInteger(fl) && fl >= preFirstNarrative); return idx < 0 ? totalMessages : idx; })()
        : preCutoff;
    const hiddenFloorCeiling = effectivePreCutoff > 0 && Number.isInteger(precomputedFloors[effectivePreCutoff - 1])
        ? precomputedFloors[effectivePreCutoff - 1]
        : null;
    const visibleFullFloors = computeVisibleFullFloors(chat, precomputedFloors, rawChat, effectivePreCutoff, resolvedNpc, isSceneMode, s, graph, preFirstNarrative);
    const hasNarratorFacts = graph.hasEnabledNarration();
    let recallElapsedMs = 0;
    if (!skipOpeningRecall) {
        enterGenerationPhase(trace, 'recall');
        const recallStartMs = trace.since;
        if (isSceneMode) {
            const observedPresent = resolveLatestObservedPresence(rawChat, retrievalMsgId);
            if (Array.isArray(followState.targetNpcs)) {
                sceneNpcs = followState.targetNpcs.slice(0, 4);
                sceneFocusNpcs = sceneNpcs.slice();
                usedPresentNpcs = observedPresent;
            } else {
                const scenePick = resolveSceneNpcs(rawChat, { maxFloor: retrievalMsgId, queryText, observedPresent });
                sceneNpcs = scenePick.sceneNpcs;
                sceneFocusNpcs = scenePick.focusNpcs;
                usedPresentNpcs = observedPresent;
            }
            if (sceneNpcs.length || hasNarratorFacts) scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, retrievalMsgId, queryText, {
                turnText,
                topK,
                maxPromptChars,
                recallOptions: recallOpts,
                presentNpcs: observedPresent,
                focusNpcs: sceneFocusNpcs,
                currentLocation: currentSceneLocation,
                outInjectedByNpc: injectedFactsByNpc,
                outCommitmentReminders: emittedReminders,
                outFocusLines: focusLines,
                outRecallDetails: sceneRecallDetails,
                outSceneMerged: sceneMergedItems,
                presetCalendar,
                compactRules,
                visibleFullFloors,
                fallbackToVisible: true,
                hiddenFloorCeiling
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
                queryContext: { presentNpcs, turnText },
                recallOptions: recallOpts,
                outMeta: singleMeta,
                visibleFullFloors,
                fallbackToVisible: true,
                hiddenFloorCeiling
            });
            activeFacts = res.activeFacts;
            coreFacts = Array.isArray(res.coreFacts) ? res.coreFacts : [];
            historicalFacts = res.historicalFacts;
        }
        enterGenerationPhase(trace, 'compose');
        recallElapsedMs = Math.max(0, trace.since - recallStartMs);
    } else {
        enterGenerationPhase(trace, 'compose');
    }

    // Retrieval is asynchronous; never apply a result after the user switched chats or speakers.
    if (myEpoch !== generationEpoch || !getSettings().enabled || getContext()?.chatId !== startChatId || activeGraphChatId !== startChatId) return;
    if (!samePerspective({ activeNpc: resolvedNpc, isSceneMode, personaStamp:expectedPersona }, getContext())) {
        return pause(perspectiveChanged);
    }

    const firstNarrative = recentNarrativeStart(detectTransAmPresence(context, globalThis), rawChat, historyType, s);
    if (switchedOpening(trace, getContext()?.chat)) return pause(openingChanged);
    const recentNarrativeFloors = new Set();
    const recentRows = [];
    // Strip graph markup from outbound generation copy only after async checks pass.
    for (let i = 0; i < chat.length; i++) {
        const floor = precomputedFloors[i];
        const row = chat[i];
        if (firstNarrative !== null && Number.isInteger(floor) && floor >= firstNarrative &&
            rawChat[floor] && !rawChat[floor].is_system && !row?.is_system && !(replacing && floor === targetFloor) &&
            typeof row?.mes === 'string' && !recapOnly.test(row.mes) && !row.__taHistoryCompacted) {
            recentNarrativeFloors.add(floor);
            const live = rawChat[floor];
            const continuing = type === 'continue' && i === chat.length - 1 && tailIsAssistant;
            const mes = row.is_user ? row.mes : recentWriterText(row.mes, continuing);
            if (mes !== row.mes) chat[i] = { ...row, mes };
            // ST's prompt-only regexes may already have removed ta_resolve.
            // Require a whole-body match after applying the same cleanup.
            const source = rowData(live).text;
            if (mes.trim() && !!row.is_user === !!live.is_user && (row.mes === live.mes || row.mes === source ||
                (!row.is_user && typeof source === 'string' && recentWriterText(source, continuing).trim() === mes.trim()))) {
                recentRows.push({ floor, role: row.is_user ? 'user' : 'assistant', content: mes,
                    stamp: floorStamp(live), swipe: live.swipe_id ?? 0 });
            }
            continue;
        }
        const mes = narrativeText(chat[i], type === 'continue' && i === chat.length - 1 && tailIsAssistant);
        if (mes !== chat[i]?.mes) chat[i] = { ...chat[i], mes };
    }

    const latestStory = latestStoryForTurn(rawChat, firstNarrative, replacing ? targetFloor : rawChat.length, type);
    const coordinated = transamWindowCoordinated(context, s);
    // K7: 协调模式下采用三红历史窗口楼层数作为遮蔽/缓存参考边界
    const effectiveWindow = (coordinated && Number.isInteger(taPresence.historyFloors) && taPresence.historyFloors > 0)
        ? taPresence.historyFloors
        : Math.max(4, Number(s.recentWindowSize) || 16);
    const recentWindow = effectiveWindow;
    const rawCutoff = Math.max(0, totalMessages - recentWindow);
    // In a joint session use only the preset's actual raw floor IDs. The older
    // six-row approximation must not be a second exemption for private archives.
    let cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
    if (firstNarrative !== null) {
        const first = precomputedFloors.findIndex(fl => Number.isInteger(fl) && fl >= firstNarrative);
        cutoff = first < 0 ? totalMessages : first;
    }
    const isolationMode = firstNarrative === null && s.isolationMode === 'cache_friendly' ? 'cache_friendly' : 'strict';
    const preMaskChars = chat.reduce((sum, m) => sum + (typeof m?.mes === 'string' ? m.mes.length : 0), 0);
    // #11: 记录拦截器确认位于近期窗口内的真实源楼层集合，供出站 cache_friendly 精准复用
    const windowFloors = new Set();
    for (let i = cutoff; i < chat.length; i++) {
        const fl = precomputedFloors[i];
        if (Number.isInteger(fl)) windowFloors.add(fl);
    }

    const sceneAudience = isSceneMode ? [...new Set([...sceneNpcs, ...usedPresentNpcs])] : null;
    const sceneHistoryFloors = new Map();
    const beforeProjection = coordinated && firstNarrative !== null && s.mergeAbsentPlaceholders !== false ? chat.slice() : null;
    let perspective = '';
    if (isSceneMode && graph.npcs.size) {
        for (let i = 0; i < chat.length; i++) {
            const row = chat[i];
            if (!row || row.is_system || typeof row.mes !== 'string' || (i === chat.length - 1 &&
                (row.is_user || (type === 'continue' && tailIsAssistant)))) continue;
            const floor = precomputedFloors[i];
            if (recentNarrativeFloors.has(floor)) continue;
            if (row.is_user) {
                const present = graph.effectivePresenceForFloor(floor, chat, precomputedFloors, i);
                if (present?.size && sceneAudience.some(id => !present.has(id))) {
                    chat[i] = { ...row, mes: sceneOmission };
                }
                continue;
            }
            const mes = sceneHistoryText(row.mes, floor, sceneAudience, rawChat);
            // After a mixed recap is reduced to common facts its original text
            // no longer matches TRANS-AM's floor lookup. Remember unique
            // projected copies for this generation only, then recheck grants.
            if (mes !== sceneOmission && /<(?:ta|tw)_record\b/i.test(mes)) {
                sceneHistoryFloors.set(mes, sceneHistoryFloors.has(mes) ? null : floor);
            }
            if (mes !== row.mes) chat[i] = { ...row, mes };
        }
    } else if (!isSceneMode) {
        graph.restrictSceneDetails(chat, resolvedNpc, {
            originalChat: rawChat,
            floors: precomputedFloors,
            recentNarrativeFloors,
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
                if (recentNarrativeFloors.has(floor)) continue;
                const present = graph.effectivePresenceForFloor(floor, chat, precomputedFloors, i);
                if (present?.size && !present.has(resolvedNpc)) {
                    chat[i] = { ...chat[i], mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` };
                }
            }
        }
        const shouldInjectPerspective = s.speakerMode === 'manual' || Boolean(context.groupId) || graph.npcs.has(resolvedNpc);
        if (shouldInjectPerspective) perspective = graph.perspectiveFor(resolvedNpc);
    }
    const perspectiveText = resolveHostExtensionPrompt([perspective, recentNarrativeFloors.size
        ? writerBoundary(recentRows, sceneAudience || [], isSceneMode ? '' : resolvedNpc) : ''].filter(Boolean).join('\n'), context);
    if (perspectiveText) setExtensionPrompt(PERSPECTIVE_TAG, perspectiveText, extension_prompt_types.IN_CHAT, 1);

    let injectedBuildText = '';
    let injectedMemoryText = '';
    const buildRows = taPresence.patched ? [] : undefined;
    const promiseFacts = taPresence.patched ? new Set() : undefined;
    const hasSubApiForBuild = (s.summaryApi?.mode || 'tavern') !== 'tavern' && !buildConnectionPaused(s) && !s.pauseBackground;
    const realtimeBuildMode = ['hybrid', 'background', 'inline'].includes(s.realtimeBuildMode) ? s.realtimeBuildMode : 'hybrid';
    const skipInlineBuildRules = realtimeBuildMode === 'background' && hasSubApiForBuild;
    if (realtimeBuildMode==='background' && !hasSubApiForBuild && type!=='continue') traceFlow('inlineFallback',targetFloor);

    if (type !== 'continue' && !skipInlineBuildRules) {
        const useSceneTurnTag = isSceneMode || !graph.npcs.has(resolvedNpc) || looksLikeCardTitleLabel(activeNpc);
        const turnTag = useSceneTurnTag ? 'scene' : Array.from(activeNpc, char => /[A-Za-z0-9_-]/.test(char) ? char : `u${char.codePointAt(0).toString(16)}`).join('_');
        const anchor = graph.ensureBaselineTimeAnchor(rawChat, presetCalendar);
        const knownNames = replacing ? '' : [...graph.npcs.keys()].filter(id => !graph.isNpcArchived?.(id)).slice(0, 20).join(', ');
        const excludedNames = [...graph.excludedNpcs.values()].map(n => n.name).slice(0, 50);
        const hasArchivedNpcs = graph.archivedNpcs?.size > 0;
        const calendarRule = taPresence.timelineEnabled
            ? 'storyTime 只照录本轮正文最后一个有效 <ta_time>，缺失则省略。保留原历法，不补写时间标签。回忆和计划不改变现场时间。'
            : 'storyTime 只照录正文明确的现场时间，保留原历法。时间不明则省略，不补写时间标签。回忆和计划不改变现场时间。';
        const ROLE_USER = 1;
        const continuity = turnContinuityHint(graph, {
            floor:targetFloor, prose:queryText, activeNpc:resolvedNpc, isSceneMode,
            contextNpcs:sceneAudience, factIds:activeFacts.map(row => row.factId),
            autoCommitments:s.autoCommitments !== false, outRows:buildRows, promiseFacts
        });

        if (taPresence.patched && taPresence.haroRuleEnabled) {
            // H3: 固定建图规则已在三红 ta-haro-memory（depth 4 system）缓存，本轮仅注入轻量动态约束（<100 token，user role depth 1 位于执行锁后）
            const compactLines = [
                `[HARO TURN CONSTRAINTS]`,
                `- 事实ID前缀：turn_${targetFloor}_${turnTag}_<序号>；输出位置：Slot 8（正文、所有已启用三红侧栏/尾部块及 UpdateVariable/tableEdit 之后）。`,
                `- 摘要分工：<ta_record>仅提示查漏，<ta_graph_delta>逐场核对正文尤其结尾，核实持久变化、获知原句及对应事实编号，勿重复流水账。`,
                `- 略过纯景物和重复动作。持续公共变化的 facts[].content 照录正文完整原句。重要幕后事件可无知情人，勿虚构目击或设置旁白开关。`,
                `- 认知红线：玩家发言中未说出口的心理活动、动机、计划、回忆或感受对所有 NPC 0% 可见，严禁写入 facts 或授给任何在场人物。`,
                presetCalendar ? '- ' + calendarRule : taPresence.timelineEnabled
                    ? `- storyTime：照抄本轮 <ta_time>（若省略将自动读取 <ta_time>）。`
                    : `- storyTime 基准：起始 ${anchor.baseLabel} / 最新 ${anchor.currentLabel}（第${anchor.currentFloor}楼）。`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                compactLines.push(`- "${activeNpc}" 是卡名，禁止写入 present/grants。`);
            }
            compactLines.push('- 可选 roleStates:[{"npcId":"沈星","kind":"goal","content":"沈星决定找回信件。"}]。仅逐字照录本段正文以在场本人姓名开头的明确心境整句，限 goal/motivation/concern/question/intent/concealment/emotion。勿补写心理，勿用心声、猜测或盲区真相。');
            compactLines.push('- 伤势痊愈、职务或持有者变化用 facts[].state 标明主体、字段和新值，档案仅填变动项及 quote 原句。回忆、传言、假设勿改现状。');
            if (graph.activePersonaId) compactLines.push('- 主角用 user，知情仅据获知原句填 personaGrants，主角主动关系只据上条用户原话。');
            if (knownNames) compactLines.push(`- 已有角色名（请复用）：${knownNames}（若出现稳定专属昵称/代号可在可选字段 aliases:{"真名":["昵称"]} 中记录，勿填大叔/老板/先生等通用称谓）。`);
            if (hasArchivedNpcs) compactLines.push('- 非必要勿输出花名册；已移入背景的角色除非本轮明确重新登场，否则不要写入 present/grants。');
            if (excludedNames.length) compactLines.push(`- 排除记录名单（勿建档/授权）：${excludedNames.join('、')}`);
            compactLines.push('- 已有线索的 narrative.key 可填本人获知的前序事实短编号。约定更新沿用提醒编号，quote 引本轮获知原句。');
            if (s.recallV2?.theoryOfMind !== false) compactLines.push(beliefRule);
            const filter = currentStoryFilter(s);
            if (filter && (filter.includeTags || filter.includeRegex || filter.excludeTags || filter.excludeRegex)) {
                compactLines.push(`- 正文范围：${describeAssistantStoryBody(filter)}`);
            }
            if (continuity) compactLines.push(continuity);
            injectedBuildText = compactLines.join('\n');
            setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
        } else {
            const timelineConstraint = presetCalendar ? calendarRule : `[当前剧情时间基准] 起始锚点：${anchor.baseLabel} | 最新已知时间：${anchor.currentLabel}（第${anchor.currentFloor}楼）。请延续该时间线在 storyTime 中写出本回合事件发生的具体时间。`;
            const extraConstraints = [
                `- Prefix every fact ID with this assistant turn's stable identifier: turn_${targetFloor}_${turnTag}; add a per-turn sequence number. Use actual in-story character names as npcId/present (never a card pack/title label). Reuse the same stable NPC name already present in this graph; do not create alternate names for the same person.`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                extraConstraints.push(`- Note: "${activeNpc}" is a card/edition title, NOT a character name. NEVER output "${activeNpc}" in "present", "userPresent", or "grants[].npcId"; always use each character's actual in-story name.`);
            }
            if (knownNames) {
                extraConstraints.push(`- Known NPCs already in this graph: ${knownNames}. Reuse these exact names for returning characters instead of inventing aliases or using card titles. If a distinctive nickname or codename explicitly appears, optionally record it in "aliases":{"CanonicalName":["Nickname"]} (NEVER generic titles like 大叔/老板/先生/uncle/boss).`);
            }
            if (hasArchivedNpcs) {
                extraConstraints.push('- Do not generate or inject a cast/roster list. Only name characters who are actually present in this turn; archived/background characters must stay out unless the scene explicitly brings them back.');
            }
            if (excludedNames.length) extraConstraints.push(`- Author excluded these memory owners: ${JSON.stringify(excludedNames)}. Do not register or grant them memory. Their narrative actions and physical presence may still be recorded.`);
            extraConstraints.push('- Omit incidental scenery and repeated gestures. For lasting public changes copy the complete original sentence verbatim into facts[].content. Keep important off-screen facts without inventing witnesses. Background selection is local.');
            extraConstraints.push('- Check each scene through its last line for transfers, identity or health changes, promises and outcomes, disclosures, changed relationships and revealed clues. Use only this turn’s actual prose as evidence. Tie each change to its own ID and to exactly who learned which version. If the entire turn has no new facts, include noNewFacts:true, facts:[] and grants:[].');
            if (continuity) extraConstraints.push(continuity);
            extraConstraints.push(
                `- Grant each fact only to named characters who directly experienced it or learned it through an explicit in-story source. A card or world name is not itself evidence that everyone knows its contents.`,
                `- Keep fact visibility scoped to each NPC's actual knowledge; do not grant world-level facts to all characters by default.`
            );
            if (taPresence.live) {
                extraConstraints.push(
                    `- TRANS-AM SLOT 8: Place the single closed <ta_graph_delta>...</ta_graph_delta> block at Slot 8 AFTER </ta_record>/</ta_choices>/<UpdateVariable>/<!-- <tableEdit> -->. Inner monologue (<ta_npc_inner>/<ta_inner>) may ONLY be granted to its own thinker.`
                );
            }
            injectedBuildText = `${buildGraphRulesText(s, presetCalendar)}\n\n${timelineConstraint}\n\nAdditional constraints:\n${extraConstraints.join('\n')}`;
            if (taPresence.live) {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
            } else {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1);
            }
        }
    }

    if (skipOpeningRecall) {
        // 首轮尚未建图时不执行召回与记忆注入，等待首条回复到达后依次建图 #0 与本楼
    } else if (isSceneMode) {
        if (scenePrompt) {
            injectedMemoryText = resolveHostExtensionPrompt(stripPrivatePanels(scenePrompt), context);
            setExtensionPrompt(PROMPT_TAG, injectedMemoryText, extension_prompt_types.IN_CHAT, 1);
        }
    } else if (
        !activeFacts.length &&
        !coreFacts.length &&
        !historicalFacts.length &&
        !graph.formatNpcProfileText(resolvedNpc).hasAny &&
        !graph.getNpcRelations(resolvedNpc).length &&
        !graph.getNpcChapters(resolvedNpc).length &&
        !graph.roleStateLines?.(resolvedNpc, {currentMsgId:retrievalMsgId, queryText, presentNpcs:usedPresentNpcs, currentLocation:currentSceneLocation})?.length &&
        !graph.getProactiveCommitmentsForNpc(resolvedNpc, {
            ...recallOpts,
            currentMsgId: retrievalMsgId,
            currentStoryTime: presetCalendar ? graph.calendarAt(retrievalMsgId) : undefined,
            queryText,
            presentNpcs: usedPresentNpcs,
            currentLocation: currentSceneLocation
        }).length &&
        !(hasNarratorFacts && graph.buildNarratorBlock(queryText, retrievalMsgId, Math.max(0, maxPromptChars - 240), { presetCalendar, visibleFullFloors }))
    ) {
        log(`拦截器：${resolvedNpc} 无可召回的图谱记忆`);
    } else {
        const emittedFacts = [];
        const prompt = graph.buildEpistemicPrompt({
            npcId: resolvedNpc,
            activeFacts,
            coreFacts,
            historicalFacts,
            maxPromptChars,
            recallOptions: recallOpts,
            outEmittedFacts: emittedFacts,
            outHistoricalFactIds: emittedHistoricalIds,
            outCommitmentReminders: emittedReminders,
            outFocusLines: focusLines,
            presetCalendar,
            compactRules,
            visibleFullFloors,
            hiddenFloorCeiling,
            queryText,
            queryContext: {
                presentNpcs: usedPresentNpcs,
                queryText,
                currentLocation: currentSceneLocation,
                currentMsgId: retrievalMsgId
            }
        });
        if (emittedFacts.length) {
            injectedFactsByNpc.set(resolvedNpc, emittedFacts);
        }
        injectedMemoryText = resolveHostExtensionPrompt(stripPrivatePanels(prompt), context);
        setExtensionPrompt(PROMPT_TAG, injectedMemoryText, extension_prompt_types.IN_CHAT, 1);
        if (s.debugLog) {
            console.log(MODULE, `注入 | 角色=${resolvedNpc} | 召回=${activeFacts.length} | 实际注入=${emittedFacts.length} | 楼层=${totalMessages} | 裁剪=${cutoff}\n` + injectedMemoryText);
        }
    }
    if (injectedMemoryText) {
        if (Array.isArray(focusLines)) {
            for (const row of focusLines) {
                if (!row) continue;
                if (typeof row.line === 'string') row.line = resolveHostMacroLine(row.line, context);
                if (typeof row.body === 'string') row.body = resolveHostMacroLine(row.body, context);
            }
        }
        for (const rem of emittedReminders) {
            if (rem && typeof rem.line === 'string') rem.line = resolveHostMacroLine(rem.line, context);
        }
    }

    if (!coordinated && (!taPresence.detected || s.transamWindowOwner === 'haro') &&
        s.autoHideCoveredFloors && Array.isArray(rawChat) && context?.chatId === activeGraphChatId) {
        const hideSource = replacing && tailIsAssistant ? rawChat.slice(0, targetFloor) : rawChat;
        const targets = computeSteppedHideTargets(hideSource, graph, {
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

    // In coordinated mode TRANS-AM uses raw floor IDs. Drop only placeholders
    // generated by this pass before ST charges them against the context budget.
    if (beforeProjection) {
        for (let i = cutoff - 1; i >= 0; i--) {
            const row = chat[i];
            if (!row || row === beforeProjection[i] || row.is_system || recentNarrativeFloors.has(precomputedFloors[i])) continue;
            if (row.mes === sceneOmission || row.mes === '【本角色未注意到该段细节】' ||
                row.mes === `[第${precomputedFloors[i]}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]`) chat.splice(i, 1);
        }
    } else if (!isSceneMode && s.maskAbsentHistory && s.mergeAbsentPlaceholders !== false) {
        mergeConsecutiveAbsentPlaceholders(chat, resolvedNpc);
    }

    const postMaskChars = chat.reduce((sum, m) => sum + (typeof m?.mes === 'string' ? m.mes.length : 0), 0);
    const maskedSavedChars = Math.max(0, preMaskChars - postMaskChars);
    lastInterceptorSnapshot = {
        chatId: startChatId,
        trace, readView:graph,
        personaStamp: expectedPersona,
        activeNpc: isSceneMode ? '群像同台' : resolvedNpc,
        epoch: myEpoch,
        sceneAudience,
        sceneHistoryFloors,
        recentNarrativeFloors,
        recentRows,
        historyType,
        latestStory,
        chatLength: rawChat.length,
        perspectiveText,
        isSceneMode,
        isolationMode,
        cutoff,
        windowFloors,
        maskedSavedChars,
        storyMemory: injectedMemoryText,
        buildHint: buildRows?.length || promiseFacts?.size ? {text:injectedBuildText, rows:buildRows, promiseFacts} : null,
        triggerType: type, focusLines, maxPromptChars,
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

        // Historical facts remain separate from active recall, rating and ranking.
        const historicalItems = isSceneMode
            ? sceneRecallDetails.flatMap(d => (d.historicalFacts || []).map(it => ({...it, npcId: d.npcId, emitted: false})))
            : historicalFacts.map(it => ({...it, npcId: resolvedNpc, emitted: emittedHistoricalIds.includes(it.factId)}));
        if (skipOpeningRecall) {
            traceFlow('skipRecall', targetFloor);
        } else {
            traceFlow('recall',targetFloor,{visible:visibleCount,recalled:recalledCount,selected:emittedCount,ms:Math.round(recallElapsedMs)});
        }
        const logged = recordRecallLog(startChatId, {
            ...memoryLogStore.captureBranch?.(rawChat, targetFloor, logFloorStamp),
            historicalItems,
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
            stats: generationStats(trace),
            recallSkipped: Boolean(skipOpeningRecall),
            recalledCount,
            historicalCount,
            emittedCount,
            promptChars: injectedMemoryText.length,
            promptPreview: injectedMemoryText,
            items: logItems,
            runnerUpCandidates
        });
        recordedRecallLogId = logged?.id || '';
        lastInterceptorSnapshot.recallLogId = recordedRecallLogId;
        refreshMemoryPanel();
    }

    // Codex #8 & #9 修复：仅在有实际进入提示词的条目、需回挂回复摘要的召回日志或首轮延迟建图待接管回复时，按生成回合与预期楼层绑定上下文
    pendingRecallContext = (injectedFactsByNpc.size > 0 || emittedReminders.length || recordedRecallLogId || skipOpeningRecall)
        ? {
            chatId: startChatId,
            epoch: myEpoch,
            expectedFloor: targetFloor,
            trace,
            baseChatLen: rawChat.length,
            beforeFloorStamp,
            triggerType: type,
            createdAt: Date.now(),
            replySettled: false,
            isSceneMode,
            speakerNpc: isSceneMode ? '' : resolvedNpc,
            injectedFactsByNpc,
            reminderCandidates: emittedReminders.filter(r=>injectedMemoryText.includes(r.line)),
            sentReminders: [],
            recallLogId: recordedRecallLogId
        }
        : null;
}

// Reorder only known, unmodified blocks from this turn. ST can combine the
// perspective and memory in one system message. Leave mixed prompts, provider
// prefill, continuation and tool conversations in their original positions.
function arrangeNarrative(data, chatId) {
    const { messages } = data;
    if (data.dryRun || !['normal', 'swipe', 'regenerate'].includes(data.type || 'normal') ||
        messages.some(m => m.role === 'tool' || m.tool_calls?.length || m.tool_call_id)) return;
    const rows = recentNarrativeRows(chatId);
    const player = rows.at(-1);
    const ctx = getContext();
    const matchesCopy = (row, text) => {
        if (typeof text !== 'string') return false;
        const source = row.content.trim();
        const value = text.trim();
        if (source === value) return true;
        // ST can add a name after the interceptor in both solo and group chats.
        // Only the exact live name and entire original body are accepted.
        const name = ctx?.chat?.[row.floor]?.name?.trim();
        if (!name || !value.startsWith(name)) return false;
        const rest = value.slice(name.length);
        return /^[：:]/.test(rest) && rest.slice(1).trim() === source;
    };
    // Migrated presets may put a standalone gate after the player's floor.
    // Never treat that instruction as player text, or move a real chat floor.
    const tail = messages.at(-1);
    const trailingGate = tail?.role === 'user' && tail.__taFloor == null && !tail.__taHistoryBackfilled &&
        typeof tail.content === 'string' &&
        /^\s*<ta_rule_epistemic_gate>[^<>]*<\/ta_rule_epistemic_gate>\s*$/.test(tail.content);
    const last = messages.at(trailingGate ? -2 : -1);
    if (player?.role !== 'user' || last?.role !== 'user' || last.__taFloor !== player.floor ||
        !matchesCopy(player, last.content)) return;
    const copies = new Map(rows.map(row => [row.floor, row]));
    const aligned = messages.filter(m => {
        const row = copies.get(m.__taFloor);
        return row && m !== last && m.role === row.role && !m.__taHistoryCompacted && !m.__taHistoryBackfilled &&
            [m.content, m.__taRawContentBeforeTransform].some(s => matchesCopy(row, s));
    });
    if (!aligned.some(m => m.role === 'assistant')) return;
    // The recent window can begin with a player action. Keep it next to the
    // reply, even when the following messages have been grouped by ST.
    const first = aligned[0];
    const { perspectiveText, storyMemory } = lastInterceptorSnapshot;
    if (!perspectiveText?.includes(finalTurnCue)) return;
    const system = messages.filter(m => m.role === 'system' && !m.__taHistoryBackfilled && typeof m.content === 'string');
    const views = system.filter(m => m.content.includes(perspectiveText));
    const memories = storyMemory ? system.filter(m => m.content.includes(storyMemory)) : [];
    if (views.length !== 1 || memories.length !== Number(!!storyMemory)) return;
    const owned = [...new Set([...views, ...memories])];
    if (owned.some(m => m.content.replace(perspectiveText, '').replace(storyMemory || '', '').trim())) return;
    const rule = system.filter(m => /^\s*<ta_rule_haro_memory>\s*<!-- haro-bridge v1 -->[\s\S]*?<\/ta_rule_haro_memory>\s*$/.test(m.content));
    if (rule.length === 1 && messages.indexOf(rule[0]) > messages.indexOf(first)) owned.unshift(rule[0]);
    const ordered = messages.filter(m => !owned.includes(m));
    ordered.splice(ordered.indexOf(first), 0, ...owned);
    // 1.5.0.9 gives the optional gate and execution lock the same depth and
    // role. ST concatenates them. Keep their text and priority intact.
    const lock = /^\s*(?:<ta_rule_epistemic_gate>[\s\S]*?<\/ta_rule_epistemic_gate>\s*)?<ta_rule_execution_lock>/;
    const hasLock = ordered.some(m => m.role === 'user' && !Number.isInteger(m.__taFloor) &&
        typeof m.content === 'string' && lock.test(m.content));
    if (trailingGate) {
        if (!hasLock) return;
        // Restore depth 1 alongside the lock. Keep the gate's original role
        // and contents, and leave the player as the final user for RUBY.
        ordered.splice(-2, 2, tail, last);
    }
    if (hasLock) {
        // Only the plugin's own fixed sentence moves. The player's message
        // stays the last user message, unchanged even when it contains tags.
        views[0].content = views[0].content.replace(perspectiveText, () => perspectiveText.replace('\n' + finalTurnCue, ''));
        ordered.push({ role: 'system', content: finalTurnCue });
    }
    messages.splice(0, messages.length, ...ordered);
    return first;
}

// A host may clone its request between settings callbacks. Accept an edited
// copy when it still carries our exact text or the current player's turn,
// but don't let a separate helper request revoke a valid delivery.
function matchesRecallPacket(captured, data, chat) {
    if (!captured.deliveryPass || captured.deliveryObjects.has(data) || captured.deliveryObjects.has(data.messages)) return true;
    const previous = captured.deliveryCopy;
    const floor = chat?.findLastIndex(m => m?.is_user && !m.is_system);
    const player = chat?.[floor];
    const input = typeof player?.mes === 'string' ? player.mes.trim() : '';
    return data.messages.some(m => {
        if (m.__taHistoryBackfilled || m.__taHistoryCompacted) return false;
        if (m.role === 'system') {
            const text = outgoingText(m);
            return [captured.storyMemory, previous?.memory, previous?.focus].some(part => part && text.includes(part));
        }
        if (m.role !== 'user' || !input) return false;
        if (m.__taFloor != null) return m.__taFloor === floor;
        const text = outgoingText(m).trim();
        if (text === input) return true;
        const name = player.name?.trim();
        const suffix = name && text.startsWith(name) ? text.slice(name.length) : '';
        return /^[：:]/.test(suffix) && suffix.slice(1).trim() === input;
    });
}

async function filterOutgoingArchive(data) {
    if (!Array.isArray(data?.messages) || data.messages.some(isTransAmAuxiliaryMessage)) return;
    const ctx = getContext();
    const s = getSettings();
    const chatId = ctx?.chatId;
    // Pausing Haro disables all of its outgoing transformations.
    if (!s.enabled) return;
    const startEpoch = generationEpoch;
    const writing = !data.dryRun && ASSISTANT_GENERATION_TYPES.has(data.type || 'normal');
    const captured = browsingOpening(ctx?.chat) ? null : lastInterceptorSnapshot;
    const graph = captured?.chatId === chatId && captured?.readView || graphForSend(chatId);
    const matchingTurn = writing && captured?.chatId === chatId && captured?.epoch === startEpoch &&
        captured.triggerType === (data.type || 'normal');
    const delivery = matchingTurn && matchesRecallPacket(captured, data, ctx.chat);
    if (delivery) {
        enterGenerationPhase(captured.trace, 'check');
        if (switchedOpening(captured.trace, ctx.chat)) return discardStalePrompt(data, ctx, startEpoch, openingChanged, captured);
    }
    if (writing && captured?.chatId === chatId && captured?.epoch === startEpoch &&
        !samePerspective(captured, ctx)) return discardStalePrompt(data, ctx, startEpoch);
    // Number callbacks before any asynchronous archive reads. A slow earlier
    // read cannot overwrite the receipt of a later pass.
    if (delivery) {
        (captured.deliveryObjects ??= new WeakSet()).add(data).add(data.messages);
        captured.deliveryPass = (captured.deliveryPass || 0) + 1;
    }
    const pass = captured?.deliveryPass;

    // 旧预设无法逐楼核对补充摘要。新预设先调用 historySummary 再合并。
    if (data.messages.some(m => m?.__taHistoryBackfilled && !m.__taHaroScoped)) {
        data.messages = data.messages.filter(m => !m?.__taHistoryBackfilled || m.__taHaroScoped);
    }

    // F1 兜底：对所有出站请求（含 quiet/大总结）剥离历史助手消息中残留的建图块，避免污染外部总结或其它插件
    // 第三轮#3: 续写（continue）时保留最后一条正在被续写的助手回复中的建图块，避免三红格式护栏误判其开闭状态
    const continuing = data.type === 'continue' ? data.messages.findLast(m => m?.role === 'assistant') : null;
    for (const msg of data.messages) {
        if (msg?.role !== 'assistant' || msg === continuing) continue;
        const text = outgoingText(msg);
        if (GRAPH_OPEN_RE.test(text)) {
            replaceOutgoingText(msg, part => part.replace(GRAPH_STRIP_RE, '').trimEnd());
        }
    }

    const expectedPersona = personaStamp(ctx);
    const graphReady = activeGraphChatId && activeGraphChatId === chatId;
    const { activeNpc, resolvedNpc, isSceneMode } = graphReady
        ? writingPerspective(ctx, s) : { isSceneMode: s.speakerMode === 'scene' };
    const archivePolicy = {
        strictArchive: isSceneMode || s.transamArchivePolicy === 'strict',
        haroFollowups: detectTransAmPresence(ctx, globalThis).patched,
        hideUnresolvedLedger: isSceneMode || Boolean(s.hideUnresolvedLedger),
        annotateArchive: s.transamArchivePolicy === 'annotated'
    };
    // Without a speaker there is no replacement recall. Apply the global
    // policies, but do not use coverage receipts to trim compatible archives
    // or consult a previous chat's graph while the new one is loading.
    if (!graphReady || (!isSceneMode && !activeNpc)) {
        await filterConvertedArchive(data, {}, null, archivePolicy);
        if (delivery && captured === lastInterceptorSnapshot && pass === captured.deliveryPass &&
            captured.recallLogId && captured.recallLogId === pendingRecallContext?.recallLogId) {
            enterGenerationPhase(captured.trace, 'after');
            traceFlow('checked',captured.trace?.floor,{ms:Math.round(nowMs()-(captured.trace?.start ?? nowMs()))});
            memoryLogStore?.recordOutgoing?.(chatId, captured.recallLogId, {
                recheck:true, verified:false, stats:generationStats(captured.trace)
            });
        }
        return;
    }

    // K4 + F8: 过滤所有 [TRANS-AM CHAT EVENT ARCHIVE] 归档与独立待决提醒，支持兼容/标注/严格三档
    const report = await filterConvertedArchive(data, ctx, graph, {
        ...archivePolicy,
        requireKnowledge: true,
        activeNpc: isSceneMode ? '' : resolvedNpc,
        storyFilter: currentStoryFilter(s)
    });

    // #1: 异步等待世界书后必须重新校验当前聊天、图谱、代际与发言角色，杜绝跨聊天事实泄露
    const liveCtx = getContext();
    const liveSettings = getSettings();
    if (!liveSettings.enabled || liveCtx?.chatId !== chatId || activeGraphChatId !== chatId || startEpoch !== generationEpoch ||
        !samePerspective({ activeNpc: resolvedNpc, isSceneMode, personaStamp: expectedPersona }, liveCtx)) {
        const reason = liveCtx?.chatId !== chatId || activeGraphChatId !== chatId ? '请求校验期间聊天已切换。'
            : !liveSettings.enabled ? '请求校验期间哈啰已暂停。'
            : startEpoch !== generationEpoch ? '请求已被新一轮生成替代。' : perspectiveChanged;
        if (writing) discardStalePrompt(data, ctx, startEpoch, reason, captured);
        return;
    }
    // Filtering system messages can shift the continuing assistant's position.
    const activeContinueAssistantIdx = continuing ? data.messages.indexOf(continuing) : -1;

    // K5 + H5 + 第二轮#8/#9/#10: 出站隐私收口——优先精确匹配楼层、压缩摘要不豁免、尊重 maskAbsentHistory
    if ((isSceneMode || resolvedNpc) && !['quiet', 'impersonate'].includes(data.type)) {
        const audience = isSceneMode ? currentSceneAudience(liveCtx) : null;
        const rawChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
        const isolationMode = liveSettings.isolationMode === 'cache_friendly' ? 'cache_friendly' : 'strict';
        const allowAbsentMask = liveSettings.maskAbsentHistory !== false;
        const snap = lastInterceptorSnapshot?.chatId === chatId ? lastInterceptorSnapshot : null;
        const snapWindowFloors = snap?.windowFloors instanceof Set ? snap.windowFloors : null;
        const writerStart = snap?.recentNarrativeFloors?.size && snap.epoch === startEpoch
            ? recentNarrativeStart(detectTransAmPresence(liveCtx, globalThis), rawChat, snap.historyType, liveSettings)
            : null;
        let lastUserIdx = -1;
        for (let i = data.messages.length - 1; i >= 0; i--) {
            if (data.messages[i]?.role === 'user') { lastUserIdx = i; break; }
        }
        for (let i = 0; i < data.messages.length; i++) {
            const msg = data.messages[i];
            if (msg?.__taHistoryCompacted && (msg.role === 'assistant' || msg.role === 'user')) {
                // TRANS-AM replaces the raw message after our interceptor,
                // sometimes with an encoded copy. Never rely on tag matching.
                const summary = restoreTransAmLabels(outgoingText(msg)).replace(recapOnly, '').replace(/<\/(?:ta|tw)_record\s*>\s*$/i, '').trim();
                const scoped = historySummary(chatId, msg.__taFloor, summary);
                const replacement = scoped ? '<ta_record>【历史摘要】\n' + scoped + '\n</ta_record>' : sceneOmission;
                replaceOutgoingText(msg, replacement);
                if (typeof msg.__taRawContentBeforeTransform === 'string') msg.__taRawContentBeforeTransform = replacement;
                continue;
            }
            if (msg?.role !== 'assistant') continue;
            replaceOutgoingText(msg, part => stripPrivatePanels(prepareWriterMarkup(part), !isSceneMode && i !== activeContinueAssistantIdx));
            const text = outgoingText(msg);
            if (!text) continue;
            if (i === lastUserIdx || i === activeContinueAssistantIdx) continue;
            const hasTaBlock = /<(?:ta|tw)_(?:record|npc_inner|inner|plan)\b/i.test(text);
            if (!hasTaBlock && !(isSceneMode && (msg.__taHistoryCompacted || Number.isInteger(msg.__taFloor)))) continue;

            const extractRecordBody = (txt) => {
                if (typeof txt !== 'string') return '';
                const m = txt.match(/<(?:ta|tw)_record\b[^>]*>([\s\S]*?)<\/(?:ta|tw)_record\s*>/i);
                return m ? m[1].replace(/^\s*【历史摘要】\s*/, '').trim() : '';
            };
            let floor = Number.isInteger(msg.__taFloor) ? msg.__taFloor : null;
            if (isSceneMode && floor === null && snap?.epoch === startEpoch) {
                floor = snap.sceneHistoryFloors?.get(text) ?? null;
                if (floor !== null && recapOnly.test(text)) {
                    msg.__taFloor = floor;
                    msg.__taHistoryCompacted = true;
                }
            }
            if (floor === null && rawChat.length) {
                // 第二轮#8 + 第三轮#4: 依次尝试唯一精确匹配 -> 唯一 <ta_record> 正文反查（适配未打补丁的纯提示词压缩）-> 唯一 120 字前缀匹配
                const exactMatches = [];
                for (let rIdx = 0; rIdx < rawChat.length; rIdx++) {
                    const r = rawChat[rIdx];
                    if (!r || r.is_user) continue;
                    if (r.mes === text || r.extra?.transam_history_window?.compact === text) {
                        exactMatches.push(rIdx);
                    }
                }
                if (exactMatches.length === 1) {
                    floor = exactMatches[0];
                } else if (exactMatches.length === 0) {
                    const recBody = extractRecordBody(text);
                    if (recBody.length >= 12) {
                        const recMatches = [];
                        for (let rIdx = 0; rIdx < rawChat.length; rIdx++) {
                            const r = rawChat[rIdx];
                            if (!r || r.is_user) continue;
                            const origRec = extractRecordBody(rowData(r).text);
                            if (origRec && origRec === recBody) recMatches.push(rIdx);
                        }
                        if (recMatches.length === 1) floor = recMatches[0];
                    }
                    if (floor === null) {
                        const needle = text.slice(0, 120);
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
            if (writerStart !== null && floor !== null && floor >= writerStart &&
                snap?.epoch === startEpoch && snap.isSceneMode === isSceneMode &&
                (isSceneMode || snap.activeNpc === resolvedNpc) && snap.recentNarrativeFloors?.has(floor) &&
                !msg.__taHistoryCompacted && !msg.__taHistoryBackfilled && !recapOnly.test(text)) {
                replaceOutgoingText(msg, recentWriterText);
                continue;
            }
            if (isSceneMode) {
                replaceOutgoingText(msg, sceneHistoryText(text, floor, audience, rawChat, msg.__taHistoryCompacted));
                continue;
            }
            if (floor !== null) {
                // 第二轮#9: 已被三红压缩的摘要（__taHistoryCompacted）即使落在哈罗估算窗口内也不豁免脱敏
                const inWindow = !recapOnly.test(text) && !snap?.recentNarrativeFloors?.size && isolationMode === 'cache_friendly' &&
                    !msg.__taHistoryCompacted && !msg.__taHistoryBackfilled && Boolean(snapWindowFloors?.has(floor));
                if (!inWindow) {
                    const vis = graph.getFloorVisibilityForNpc(floor, resolvedNpc);
                    // 第二轮#10: 不在场改写受 maskAbsentHistory 控制，受限事实与他方内心过滤不受影响
                    const effectiveAbsent = allowAbsentMask && vis.isAbsent;
                    const originalRecord = extractRecordBody(text);
                    const unverified = Boolean(originalRecord && (!vis.isAbsent || allowAbsentMask) &&
                        historySummary(chatId, floor, originalRecord) !== originalRecord);
                    if (effectiveAbsent || vis.isRestricted || unverified || /<(?:ta|tw)_(?:npc_inner|inner)\b/i.test(text)) {
                        replaceOutgoingText(msg, part => sanitizeTransAmBlocksForNpc(part, {
                            npcId: vis.resolvedNpc,
                            npcNames: vis.npcNames,
                            visibleLines: vis.visibleLines,
                            isAbsent: effectiveAbsent,
                            isRestricted: vis.isRestricted || unverified,
                            isSoloOwnFloor: vis.isSoloOwnFloor,
                            floor
                        }));
                    }
                }
            } else if ((isolationMode === 'strict' || recapOnly.test(text)) && i !== activeContinueAssistantIdx) {
                // 第三轮#4: 严格隔离模式下，无法核实来源楼层的未验证 <ta_record> / 内心块绝不可原样透传
                const npcObj = graph.npcs.get(resolvedNpc);
                const npcNames = npcObj ? [npcObj.id, npcObj.name, ...(npcObj.aliases || [])].filter(Boolean) : [resolvedNpc].filter(Boolean);
                replaceOutgoingText(msg, part => sanitizeTransAmBlocksForNpc(part, {
                    npcId: resolvedNpc,
                    npcNames,
                    visibleLines: [],
                    isAbsent: false,
                    isRestricted: true,
                    isSoloOwnFloor: false,
                    floor: null
                }));
            }
        }
        if ((isSceneMode || snap?.recentNarrativeFloors?.size) && data.messages.some(m => m?.content === sceneOmission)) {
            // Placeholders keep rows aligned during both transformations.
            // They have no evidentiary value and can exhaust a long chat's budget.
            data.messages = data.messages.filter((m, i) => i === lastUserIdx || i === activeContinueAssistantIdx ||
                m?.content !== sceneOmission || !['assistant', 'user'].includes(m.role));
        }
        if (data.messages.some(m => m?.__taHistoryBackfilled)) {
            data.messages = scopeHistoryBackfill(data.messages, audience, rawChat, chatId);
        }
    }

    if (delivery && switchedOpening(captured.trace, liveCtx.chat)) {
        return discardStalePrompt(data, ctx, startEpoch, openingChanged, captured);
    }
    const expected = captured?.latestStory;
    if (writing && expected && captured.chatId === chatId && captured.epoch === startEpoch &&
        expected.type === (data.type || 'normal') &&
        data.messages.some(m => typeof m.content === 'string' && (m.content.includes(finalTurnCue) ||
            /<ta_rule_(?:haro_memory|execution_lock|output_contract|core)\b/.test(m.content)))) {
        const issue = latestStoryIssue(data.messages, expected, liveCtx.chat, captured.chatLength);
        if (issue) return discardStalePrompt(data, ctx, startEpoch, issue);
    }

    const recentStart = arrangeNarrative(data, chatId);
    const recentRows = writing && captured === lastInterceptorSnapshot && captured?.storyMemory &&
        !backfillJob ? recentNarrativeRows(chatId) : [];
    const job = storyPlans.get(data);
    const logCapture = {};
    let trace;
    if (job) {
        storyPlans.delete(data);
        if (job.chatId === chatId && job.snapshot === lastInterceptorSnapshot && !backfillJob &&
            liveSettings.analysisAccess !== 'off') {
            try {
                const plan = job.resolve();
                const publicRows = plan?.items?.length ? analysisSnapshot({
                    graph, context: liveCtx, activeChat: chatId, enabled: true, access: 'public'
                }, { chatId, toIndex: liveCtx.chat.length - 1, perspective: 'public', writing: true, maxChars: 20000 })?.writer?.rows : null;
                trace = finalizeStoryContext(data, plan, job.snapshot.storyMemory, graph, publicRows || [], recentRows, logCapture);
                if (recentStart && trace?.text) {
                    // The just-inserted pair is adjacent to the actual player.
                    // Keep its roles and text intact, including when RUBY is optional.
                    const messages = data.messages;
                    const at = messages.findLastIndex(m => m.role === 'user');
                    const start = messages.indexOf(recentStart);
                    if (start >= 0 && at - 2 > start && messages[at - 2]?.role === 'system' &&
                        messages[at - 2].content === trace.rule && messages[at - 1]?.role === 'user' &&
                        messages[at - 1].content === trace.text) {
                        messages.splice(start, 0, ...messages.splice(at - 2, 2));
                    }
                }
                if (trace) job.report(trace);
            } catch (error) {
                console.warn(MODULE, '三红写作协同未完成', error);
            }
        }
    }

    if (!trace && recentRows.length) compactRecentMemory(data, captured.storyMemory, graph, recentRows, logCapture);

    // This is our final, visibility-filtered request copy, not a server receipt.
    // Require the exact locally composed block, never an arbitrary marker match.
    if (delivery && captured === lastInterceptorSnapshot) {
        const original = logCapture.ownMemory ?? captured.storyMemory;
        const moved = archivePolicy.haroFollowups && !backfillJob && (captured.focusLines?.length || captured.buildHint) && focusFollowups(data.messages, {
            ownMemory: original, focusLines: captured.focusLines, maxPromptChars: captured.maxPromptChars,
            chat: liveCtx.chat, buildHint: captured.buildHint
        });
        if (pass === captured.deliveryPass && captured.recallLogId && captured.recallLogId === pendingRecallContext?.recallLogId &&
            !pendingRecallContext.replySettled) {
            captured.deliveryObjects.add(data.messages);
            const systems = data.messages.filter(m => m?.role === 'system').map(outgoingText);
            // Preserve the exact rewritten fragments and their references even
            // across remove/restore cycles. Never reconstruct missing content.
            if (moved || logCapture.ownMemory) captured.deliveryCopy = {
                memory: moved?.memory ?? original, focus: moved?.focus, remapped: moved?.remapped,
                referencedIds: [...(logCapture.referencedIds || []), ...(moved?.referencedIds || [])]
            };
            const copy = captured.deliveryCopy;
            const rewritten = copy && systems.some(text =>
                (copy.focus && text.includes(copy.focus)) || (copy.memory && text.includes(copy.memory)));
            const parts = rewritten ? [copy.memory, copy.focus].filter(Boolean) : [original];
            const ownMemory = parts.join('\n');
            const verified = parts.every(part => {
                const matches = part ? systems.filter(text => text.includes(part)) : [];
                return matches.length === 1 && matches[0].indexOf(part) === matches[0].lastIndexOf(part);
            });
            if (captured.trace) {
                captured.trace.verifyNote = verified ? '' : diagnoseUnverifiedMemory(data, systems, parts, ownMemory);
            }
            pendingRecallContext.sentReminders = verified ? pendingRecallContext.reminderCandidates.filter(r =>
                ownMemory.includes((rewritten && copy.remapped?.get(r.line)) || r.line)) : [];
            enterGenerationPhase(captured.trace, 'after');
            traceFlow('checked',captured.trace?.floor,{ms:Math.round(nowMs()-(captured.trace?.start ?? nowMs()))});
            memoryLogStore?.recordOutgoing?.(chatId, captured.recallLogId, {
                ownMemory, verified, recheck: true, referencedIds: rewritten ? copy.referencedIds : logCapture.referencedIds,
                stats:generationStats(captured.trace)
            });
            if (typeof isMemoryCenterOpen === 'function' && isMemoryCenterOpen()) refreshMemoryPanel();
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
            const text = outgoingText(msg);
            if (!text) continue;
            if (msg.role === 'system' && text.startsWith('[TRANS-AM CHAT EVENT ARCHIVE]')) {
                transamArchiveTokens += estimateTokens(text);
            } else if (text.includes(HARO_MEMORY_MARKER) || text.includes('<epistemic_long_term_memory') ||
                (msg.role === 'system' && text.startsWith('【本轮约定与伏笔】'))) {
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

function changedMemorySource(source, chat) {
    return source.refs?.some(([i, stamp]) => chat[i] && stamp && !missingFoldedOriginal(chat[i]) && (
        floorStamp(chat[i]) !== stamp || (!source.book && source.swipe != null && source.swipe !== (chat[i].swipe_id ?? 0))
    ));
}

// Plan against the selected chat, independently of the writer's history window.
// Both preview and extraction call this, including the final check before commit.
function inspectBackfillSources(ctx, bookName, book, mode, snapshot, attemptedKeys = new Set()) {
    const { chat } = ctx;
    const storyFilter = currentStoryFilter();
    const diagnostics = {};
    const index = buildFloorCoverageIndex(snapshot);
    const onlyBook = mode === 'book';
    const books = bookName ? planSources(ctx, bookName, book, true) : [];
    const units = onlyBook ? books : mode === 'transam_gaps'
        ? planTransamGapSources(ctx, bookName, book, snapshot, { storyFilter, requireKnowledge: true, diagnostics, index, attemptedKeys })
        : planSources(ctx, bookName, book, false, { rawFirst: true, storyFilter, diagnostics });
    const branch = onlyBook ? null : reviewRealtime(snapshot, chat, index, storyFilter);
    const realtime = branch?.floors || new Set();
    const pieces = new Map();
    const pending = new Set();
    for (const jobs of [silentExtractJobs, deferredSilentJobs]) {
        for (const job of jobs.values()) {
            if (!silentFailureMatches(ctx, job, jobs === silentExtractJobs)) continue;
            pending.add(job.floor);
            if (job.userStamp) pending.add(job.floor - 1);
        }
    }
    const planned = [], covered = new Set(), missing = new Set();
    for (const unit of units) {
        if (!unit.book) unit.swipe = chat[unit.refs[0][0]]?.swipe_id ?? 0;
        const source = resolveBackfillUnit(snapshot, unit, index);
        if (source.refs.some(([floor]) => pending.has(floor))) continue;
        // A summary can cite both sides of a turn. Keep the full refs on
        // the source for validation, but count only extraction targets.
        const targets = onlyBook ? source.refs : source.refs.filter(([floor]) => !chat[floor]?.is_user);
        const status = backfillUnitStatus(snapshot, source, index);
        if (!source.book) {
            const floor = targets[0]?.[0];
            if (!pieces.has(floor)) pieces.set(floor, []);
            pieces.get(floor).push(status);
        }
        if (targets.every(([floor]) => realtime.has(floor) || branch?.noFacts.has(floor) || branch?.worldOnly?.has(floor)) || settledUnit(status)) {
            for (const [floor] of targets) covered.add(floor);
            continue;
        }
        planned.push(source);
        for (const [floor] of targets) missing.add(floor);
    }

    // Absence from a plan is never evidence of deletion. A filter, a missing
    // archive or a mode switch must not erase an earlier extraction.
    const bookStamps = new Map(books.map(s => [s.key, s.stamp]));
    const archiveKey = id => id.replace(/:\d+$/, '');
    const liveArchives = new Set(books.map(s => archiveKey(s.key)));
    const syncFloors = mode === 'transam_gaps' ? new Set(books.flatMap(s => s.refs.map(([i]) => i))) : null;
    const obsolete = new Set(), stale = new Set();
    for (const [id, event] of snapshot.events) {
        if (!onlyBook && event.npcRepair && !event.npcRepair.sourceDeleted &&
            (!syncFloors || event.npcRepair.refs?.some(([i]) => syncFloors.has(i))) && changedMemorySource(event.npcRepair, chat)) {
            obsolete.add(id);
            for (const [floor] of event.npcRepair.refs) stale.add(floor);
        }
        const old = event.backfill;
        if (!old || old.sourceDeleted || (onlyBook && (!old.book || old.book !== bookName))) continue;
        if (syncFloors && (old.book ? old.book !== bookName : !old.refs?.some(([i]) => syncFloors.has(i)))) continue;
        // A shorter edit can remove the final parts of an otherwise verified entry.
        const changedBook = old.book && old.book === bookName && liveArchives.has(archiveKey(id)) && bookStamps.get(id) !== old.stamp;
        const changedRow = changedMemorySource(old, chat);
        if (!changedBook && !changedRow) continue;
        obsolete.add(id);
        for (const [floor] of old.refs || []) stale.add(floor);
    }
    const hidden = new Set(diagnostics.hiddenFloors);
    const empty = [], userFloors = [];
    for (let i = 0; i < chat.length; i++) {
        if (hidden.has(i) || pending.has(i) || missing.has(i) || covered.has(i)) continue;
        if (!chat[i]?.is_user) empty.push(i);
        else if (realtime.has(i)) covered.add(i);
        else userFloors.push(i);
    }
    const sorted = floors => [...floors].sort((a, b) => a - b);
    const states = new Map();
    if (branch) {
        for (const floor of new Set([...covered, ...missing])) {
            if (chat[floor]?.is_user) continue;
            const parts = pieces.get(floor);
            // An archive fallback may be the only available source.
            const state = !parts && !missing.has(floor) ? 'completed' : replyStatus(branch, floor, parts);
            states.set(floor, state);
            // A summary may also cite an already reviewed neighbour. Its
            // stamp still belongs in refs, but it is not another missing row.
            if (settledUnit(state)) {
                missing.delete(floor);
                covered.add(floor);
            }
        }
    }
    const obsoleteBooks = [...obsolete].filter(id => snapshot.events.get(id)?.backfill?.book === bookName);
    const regroup = Boolean(bookName && obsoleteBooks.length > 0 && books.some(s => !settledUnit(backfillUnitStatus(snapshot, s, index))));
    const preview = {
        ...floorStatusLists(states),
        totalFloors: chat.length, plannedFloors: sorted(missing), staleFloors: sorted(stale),
        coveredFloors: sorted(covered).filter(i => !missing.has(i)), pendingFloors: sorted(pending),
        hiddenFloors: sorted(hidden), userFloors, emptyFloors: empty, archiveUnits: planned.filter(s => s.book).length
    };
    return { planned, index, obsolete, preview, diagnostics, storyFilter, regroup };
}

async function previewBackfill() {
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!chatId || chatId !== activeGraphChatId || !Array.isArray(ctx.chat)) throw Error('请等待当前聊天载入');
    if (backfillJob || detectTransAmPresence(ctx, globalThis).busy) throw Error('请等当前记忆任务结束再预览');
    const bookName = summaryBook(ctx);
    const book = bookName ? await ctx.loadWorldInfo(bookName) : null;
    if (bookName && !book) throw Error('无法读取当前聊天的总结书');
    const live = getContext();
    if (live?.chatId !== chatId || activeGraphChatId !== chatId || summaryBook(live) !== bookName ||
        backfillJob || detectTransAmPresence(live, globalThis).busy) throw Error('聊天或总结书已切换，请重新预览');
    if (floorWrite) throw Error('正在核对删楼结果，请稍后重新预览');
    const shift = unreportedDeletion(live.chat);
    let snapshot = graph;
    if (shift) {
        // Simulate a silent deletion on a detached copy; preview cannot write to the graph.
        snapshot = new LongTermEpistemicGraph(embedder);
        snapshot.deserialize(structuredClone(graph.serialize({ binaryEmbeddings: true })));
        for (const floor of [...shift.deleted].reverse()) snapshot.shiftFloorsAfterDelete(floor);
    }
    return inspectBackfillSources(live, bookName, book, 'gap', snapshot).preview;
}

function retireBackfillEvents(staged, ids) {
    if (!ids.size) return;
    const removed = new Set();
    for (const [id, fact] of staged.facts) {
        if (!ids.has(fact.eventId)) continue;
        removed.add(id);
        staged.facts.delete(id);
        for (const entity of fact.entities || []) staged.entities.get(entity)?.delete(id);
        for (const edges of staged.knowledgeEdges.values()) edges.delete(id);
        for (const p of staged.personas?.values() || []) p.knowledge.delete(id);
    }
    for (const id of ids) staged.events.delete(id);
    staged.pruneRecallLog({ factIds: removed });
    staged.removeCommitmentEvidence(v=>removed.has(v.factId));
    staged.invalidateChaptersByFactIds(removed);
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
    if (turnTasks.size || rubyBusy(chatId) || recallJudgeJob) {
        setMemoryProgress('本轮建图、评分或 RUBY 分析正在运行，请结束后再回填');
        return { succeeded:false, skippedBusy:true, completed:0 };
    }
    if (detectTransAmPresence(ctx, globalThis).busy) {
        setMemoryProgress('三红大总结正在运行，请等待其完成后再回填');
        toast('三红大总结正在运行，请稍后再启动哈罗回填', 'warning');
        return { succeeded: false, skippedBusy: true, completed: 0 };
    }
    const removal = reconcileFloors(ctx);
    if (removal) await removal;
    if (backfillJob || chatId !== currentChatId() || chatId !== activeGraphChatId) return;
    bindCurrentPersona(ctx,true);
    const bindingSnapshot = context => JSON.stringify([personaStamp(context), (context.chat || [])
        .filter(msg => msg?.is_user).map(msg => [msg.name, msg.personaId, msg.force_avatar])]);
    const expectedBinding = bindingSnapshot(ctx);
    const bookName = summaryBook(ctx);
    const onlyBook = mode === 'book';
    const s = getSettings();
    if (mode !== 'transam_gaps') {
        s.backfillMode = onlyBook ? 'book' : 'gap';
        jQuery('#eg_backfill_mode').val(s.backfillMode);
        sidebarChoices?.refresh();
        persistSettings();
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    traceFlow('backfill',-1);
    const job = backfillJob = { stop: false, chatId, controller };
    const vectorSpace = embedder.spaceId, vectorRevision = embedder.revision, rateRevision = embedder.rateRevision;
    const canEmbed = () => vectorSpace && vectorSpace === embedder.spaceId && vectorRevision === embedder.revision &&
        rateRevision === embedder.rateRevision;
    lastBackfillDiagnostics = null;
    syncHaroBridgeState();
    setMemoryProgress('正在核对当前聊天的来源');
    const setProgress = text => {
        if (backfillJob === job && getContext()?.chatId === chatId) setMemoryProgress(text, lastBackfillDiagnostics?.summary);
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
        const liveCtx = getContext();
        if (expectedBinding !== bindingSnapshot(liveCtx)) throw Error('主角身份已变化，请重新回填');
        if (detectTransAmPresence(liveCtx, globalThis).busy) throw Error('三红大总结已开始，请稍后重新回填');
        if (floorWrite || unreportedDeletion(liveCtx.chat)) throw Error('楼层已删除，请重新核对后回填');
        const state = inspectBackfillSources(liveCtx, bookName, book, mode, graph, attemptedKeys);
        lastBackfillDiagnostics = state.diagnostics;
        return state;
    }
    let completed = 0;
    let lastPlannedCount = 0;
    let lastHeadKey = '';
    let stagnantHeadCount = 0;
    const skippedKeys = new Set();
    const attemptedKeys = new Set();
    const replacementItems = new Map();
    const replacementSources = new Map();
    let replacementPlan;
    const bookSignature = sources => JSON.stringify(sources.filter(s => s.book).map(s => [s.key, s.stamp]));
    let emptyCount = 0, partialCount = 0, noFactsCount = 0;
    let skippedRefusedCount = 0;
    const presetCalendar = usesTransAmCalendar();
    const timeAnchor = graph.ensureBaselineTimeAnchor(getContext()?.chat || [], presetCalendar);
    const initialApiCfg = getSettings().summaryApi || { mode: 'tavern' };
    const modelInfo = detectProviderModelInfo(initialApiCfg, ctx);
    const budget = resolveBackfillBudget({
        batchTokens: getSettings().backfillBatchTokens,
        model: modelInfo.model,
        maxContext: modelInfo.maxContext
    });
    const baseSysForEstimate = buildBackfillSystemPrompt(presetCalendar ? calendarExtractionRules : extractionRules, {
        mode: initialApiCfg.mode,
        customSystemPrefix: initialApiCfg.customSystemPrefix
    });
    const overheadTokens = estimateBackfillTokens(baseSysForEstimate) +
        estimateBackfillTokens(`TIMELINE ANCHOR: baseline="${timeAnchor.baseLabel}", latest="${timeAnchor.currentLabel}"`) + 160;
    let effectiveInputTokens = budget.inputTokens;
    let effectiveMaxCount = budget.maxCount;
    const decodeWithKnown = (rawOut, targetBatch) => {
        const liveAnchor = graph.timeAnchor || timeAnchor;
        return decodeBatch(rawOut, targetBatch, {
            graph, presetCalendar,
            chat: getContext()?.chat,
            fallbackStoryTime: liveAnchor?.currentLabel || liveAnchor?.baseLabel || '',
            hasKnownFact: (npc, id) => {
                const resolvedNpc = graph.resolveNpcId(npc);
                const fact = graph.resolveFactRef(id);
                return Boolean(fact && graph.knowledgeAt(resolvedNpc, fact.id));
            }
        });
    };
    const runSingleAttempt = async (targetBatch, { escaped = false, bypassTransAmFetch = undefined } = {}) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const transAmActive = detectTransAmKernel() && (apiCfg.mode === 'tavern' || apiCfg.mode === 'profile');
        const useInternalEscape = escaped && !transAmActive;
        const baseSys = buildBackfillSystemPrompt(presetCalendar ? calendarExtractionRules : extractionRules, {
            mode: apiCfg.mode,
            kernelDetected: transAmActive,
            customSystemPrefix: apiCfg.customSystemPrefix
        });
        const attemptSysPrompt = escaped
            ? `${baseSys}\n\nRETRY NOTE: Previous attempt was refused or malformed. Use strictly neutral, concise, non-graphic archival summaries in "content" and shortest clean anchor substrings in "quote". Output ONLY valid JSON.`
            : baseSys;
        const rawPrompt = useInternalEscape
            ? buildEscapedBackfillPrompt(targetBatch)
            : targetBatch.map((s, i) => 'SOURCE ' + i + '\n' + s.text).join('\n\n');
        const liveAnchor = graph.timeAnchor || timeAnchor;
        const anchorHeader = presetCalendar ? 'Use the time of each source only.' : `TIMELINE ANCHOR: baseline="${liveAnchor.baseLabel}", latest="${liveAnchor.currentLabel}"`;
        const roster = [...graph.npcs.keys()].filter(id => !graph.isNpcArchived?.(id)).slice(0,50);
        const excluded = [...graph.excludedNpcs.values()].map(n=>n.name).slice(0,50);
        const trackingHint = s.autoCommitments !== false && (graph.commitments?.size || graph.facts?.size)
            ? backfillTrackingHint(graph,targetBatch) : '';
        const prompt = `${anchorHeader}${trackingHint}${graph.activePersonaId ? backfillPersonaHint(graph,targetBatch) : ''}\nKnown memory owners (reuse names, do not invent knowledge): ${JSON.stringify(roster)}\nAuthor-excluded memory owners (do not register or grant): ${JSON.stringify(excluded)}\n\n${rawPrompt}`;
        return traceApiCall(escaped ? '回填重试' : '回填提取', ctx, async diagnostics => {
            const raw = await generateSummary(apiCfg, {
                systemPrompt: attemptSysPrompt, prompt, diagnostics, graphBuild:true,
                signal: controller?.signal, timeoutMs: 300000,
                ...(bypassTransAmFetch !== undefined ? { bypassTransAmFetch } : {})
            }, ctx);
            if (!active()) return { aborted: true, decoded: [] };
            diagnostics.responseChars = raw.length;
            diagnostics.decoding = true;
            return { aborted: false, decoded: decodeWithKnown(raw, targetBatch) };
        },targetBatch[0]?.refs?.[0]?.[0]);
    };
    const isRecoverableDecodeError = err => ['MODEL_REFUSAL', 'INVALID_JSON', 'EMPTY_OUTPUT', 'MAX_TOKENS', 'MODEL_OUTPUT_LIMIT'].includes(err?.code);
    const isTransientBackfillError = err => {
        if (!err || err.name === 'AbortError') return false;
        const status = Number(err.status);
        if ([429, 500, 502, 503, 504].includes(status)) return true;
        if (err.code === 'TIMEOUT') return true;
        const msg = String(err.message || '');
        return /\b(?:429|502|503|504)\b|rate\s*limit|too\s*many\s*requests|限流|网络|fetch|超时/i.test(msg);
    };
    const isContextOverflowError = err => Number(err?.status) === 413 ||
        ((Number(err?.status) === 400 || !err?.status) && /context length|token limit|too many tokens|exceeds|maximum context/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`));
    const isSplitableBatchError = err => isRecoverableDecodeError(err) || isContextOverflowError(err) ||
        err?.code === 'TIMEOUT' || [502, 503, 504].includes(Number(err?.status));
    const sleepBackfill = ms => new Promise((resolve, reject) => {
        if (!active() || controller?.signal?.aborted) return reject(abortErr());
        const onAbort = () => { clearTimeout(timer); reject(abortErr()); };
        const timer = setTimeout(() => {
            controller?.signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        controller?.signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    const runAttemptWithBackoff = async (targetBatch, { escaped = false } = {}) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const hostMode = apiCfg.mode === 'tavern' || apiCfg.mode === 'profile';
        let bypassFlag = undefined;
        let retriedBypass = false;
        for (let attempt = 0; ; attempt++) {
            try {
                return await runSingleAttempt(targetBatch, { escaped, bypassTransAmFetch: bypassFlag });
            } catch (err) {
                if (!active() || err?.name === 'AbortError') throw err;
                const status = Number(err?.status);
                const msg = String(err?.message || '');
                const tool502 = hostMode && (status === 502 || /502|tool.*discard|unsupported.*tool/i.test(msg));
                if ((tool502 || (hostMode && err?.code === 'EMPTY_OUTPUT')) && !retriedBypass) {
                    retriedBypass = true;
                    bypassFlag = tool502 ? true : (bypassFlag === true ? false : true);
                    setProgress(tool502 ? '检测到网关 502/工具冲突，正在绕过工具注入层重试…' : '检测到接口空返回，正在切换直通模式重试…');
                    continue;
                }
                if (isTransientBackfillError(err) && attempt < 2) {
                    const retryAfter = Number(err?.retryAfterMs);
                    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
                        ? Math.min(30000, retryAfter)
                        : Math.min(8000, (status === 429 ? 1500 : 800) * Math.pow(2, attempt));
                    setProgress(`接口暂时异常（${status || err.code || '网络'}），${Math.ceil(waitMs / 1000)} 秒后重试…`);
                    await sleepBackfill(waitMs);
                    continue;
                }
                throw err;
            }
        }
    };
    try {
        while (active()) {
            const { planned: sources, index, obsolete, regroup } = await readSourcesState();
            lastPlannedCount = sources.length;
            if (regroup || replacementPlan !== undefined) {
                const signature = bookSignature(sources);
                if (replacementPlan !== undefined && (!regroup || replacementPlan !== signature)) {
                    throw Error('来源已变化，请重新回填');
                }
                replacementPlan = signature;
            }
            const eligible = sources.filter(s =>
                !skippedKeys.has(backfillAttemptId(s)) &&
                !attemptedKeys.has(backfillAttemptId(s)) &&
                (!regroup || (s.book && !replacementItems.has(s.key)))
            );
            const batch = nextBatch(eligible, graph, {
                maxTokens: effectiveInputTokens,
                overheadTokens,
                perSourceOverheadTokens: 32,
                maxCount: effectiveMaxCount,
                index
            });
            if (!batch.length && !obsolete.size && !replacementItems.size) {
                if (!sources.length && completed === 0 && !onlyBook && lastBackfillDiagnostics?.skippedFloors?.length) {
                    const liveSettings = getSettings();
                    const tailReserve = Number(liveSettings.recentWindowSize) || 16;
                    setProgress(formatEmptySmartBackfillMessage({ tailReserve, diagnostics: lastBackfillDiagnostics }));
                    return { succeeded: true, aborted: false, completed: 0, noFactsCount: 0, emptyCount: 0, partialCount: 0, skippedRefusedCount: 0, remainingSources: 0 };
                }
                break;
            }
            let decoded = [];
            let activeBatch = batch;
            if (batch.length) {
                const estTokens = estimateBatchTokens(batch, { overheadTokens, perSourceOverheadTokens: 32 });
                setProgress(`提取中：已核验 ${completed} 个来源，待处理 ${eligible.length} 个，本批 ${batch.length} 个（约 ${estTokens} tokens）…`);
                let attemptRes = null;
                let lastErr = null;
                let didCapacitySplit = false;
                while (active()) {
                    try {
                        attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: false });
                        lastErr = null;
                        break;
                    } catch (err) {
                        lastErr = err;
                        if (!active() || err?.name === 'AbortError') throw err;
                        if (err?.code === 'MODEL_REFUSAL') {
                            setProgress('检测到模型拒答，正在切换编码防拒答模式重试…');
                            try {
                                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true });
                                lastErr = null;
                                break;
                            } catch (escErr) {
                                lastErr = escErr;
                                if (!active() || escErr?.name === 'AbortError') throw escErr;
                            }
                            if (activeBatch.length > 1) {
                                activeBatch = activeBatch.slice(0, Math.ceil(activeBatch.length / 2));
                                setProgress(`编码防拒答仍受阻，本批二分拆分为 ${activeBatch.length} 条继续…`);
                                continue;
                            }
                            break;
                        }
                        if (activeBatch.length > 1 && isSplitableBatchError(err)) {
                            didCapacitySplit = true;
                            activeBatch = activeBatch.slice(0, Math.ceil(activeBatch.length / 2));
                            setProgress(`检测到截断/超限或格式异常，本批二分拆分为 ${activeBatch.length} 条继续…`);
                            continue;
                        }
                        if (activeBatch.length === 1 && isRecoverableDecodeError(err)) {
                            setProgress('检测到格式异常，正在切换编码防拒答模式重试…');
                            try {
                                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true });
                                lastErr = null;
                            } catch (escErr) {
                                lastErr = escErr;
                                if (!active() || escErr?.name === 'AbortError') throw escErr;
                            }
                        }
                        break;
                    }
                }
                if (!lastErr && didCapacitySplit && attemptRes && !attemptRes.aborted) {
                    const okTokens = estimateBatchTokens(activeBatch, { overheadTokens, perSourceOverheadTokens: 32 });
                    const targetTokens = Math.max(Math.round(okTokens * 1.2), Math.round(effectiveInputTokens * 0.6));
                    effectiveInputTokens = Math.max(2500, Math.min(effectiveInputTokens, targetTokens));
                    effectiveMaxCount = Math.max(2, activeBatch.length);
                }
                if (lastErr) {
                    if (!regroup && lastErr?.code === 'MODEL_REFUSAL' && getSettings().skipRefusedSources === true) {
                        for (const item of activeBatch) skippedKeys.add(backfillAttemptId(item));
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
            // Reused summary book keys can point to regrouped floors. Commit the replacement book atomically.
            if (regroup && batch.length) {
                if (decoded.some(item => !item.facts.length)) {
                    throw Error('新总结条目未提取到可用记忆，已保留原总结记忆，请检查后重试');
                }
                for (const item of decoded) replacementItems.set(item.event.id, item);
                for (const src of activeBatch) replacementSources.set(src.key, src);
                continue;
            }
            if (regroup) decoded = [...replacementItems.values()];
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const staged = new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
                const preservedCoreIds = new Set();
                const preservedCoreByContent = new Set();
                const affectedEventIds = new Set([...obsolete, ...decoded.map(item => item.event.id)]);
                for (const [fid, fact] of staged.facts) {
                    if (!fact.isCore || !affectedEventIds.has(fact.eventId)) continue;
                    preservedCoreIds.add(fid);
                    preservedCoreByContent.add(`${fact.eventId}::${String(fact.content || '').trim()}`);
                }
                retireBackfillEvents(staged, obsolete);
                let confirmed = 0, partial = 0, empty = 0, quiet = 0;
                for (const item of decoded) {
                    const id = item.event.id;
                    const source = (regroup ? replacementSources.get(id) : null) || activeBatch.find(s => s.key === id) || batch.find(s => s.key === id);
                    if (!source) throw Error('来源已变化，请重新回填');
                    if (!source.book) item.event.backfill.swipe = source.swipe;
                    if (!item.facts.length) {
                        const prior = staged.events.get(id)?.backfill;
                        // Store only the receipt. A second empty answer must
                        // never replace a real fact or its author edits.
                        if (!source.book && (!prior || prior.attemptOnly || prior.sourceDeleted)) {
                            if (prior?.sourceDeleted) retireBackfillEvents(staged, new Set([id]));
                            const receipt = item.event.backfill;
                            if (receipt.noNewFacts) quiet++;
                            else { receipt.attemptOnly = true; empty++; }
                            staged.events.set(id, { id, messageId: item.event.messageId, backfill: receipt });
                        } else empty++;
                        continue;
                    }
                    for (const f of item.facts) {
                        if (preservedCoreIds.has(f.id) || preservedCoreByContent.has(`${id}::${String(f.content || '').trim()}`)) {
                            f.isCore = true;
                        }
                    }
                    // A retired source with the same storage key must not be
                    // resurrected by a new response. Live partials are additive.
                    const priorReceipt = staged.events.get(id)?.backfill;
                    if (priorReceipt?.sourceDeleted || priorReceipt?.attemptOnly) retireBackfillEvents(staged, new Set([id]));
                    const previous = staged.events.has(id) ? staged.serialize({ binaryEmbeddings: true }) : null;
                    item.event.backfill.usable = true;
                    const merged = mergeBackfillItem(staged, item, getContext()?.chat);
                    const refused = await staged.ingestEvent(merged,{signal:controller?.signal,skipEmbedding:!canEmbed()});
                    if (!active()) return;
                    if (staged.activePersonaId) applyBackfillPersonaGrants(staged,merged);
                    if (s.autoCommitments !== false && merged.commitmentChanges?.length) applyBackfillCommitments(staged,merged);
                    const refusedCount = Array.isArray(refused) ? refused.length : 0;
                    if (Array.isArray(item.aliasSuggestions) && typeof staged.recordAliasCandidate === 'function') {
                        for (const sug of item.aliasSuggestions) {
                            staged.recordAliasCandidate(sug.npcId, sug.alias, item.event.messageId);
                        }
                    }
                    const receipt = staged.events.get(id)?.backfill;
                    if (!receipt) throw Error('无法核对本批记忆的来源');
                    receipt.refusedGrantCount = refusedCount;
                    for (const fid of [...(receipt.rejectedFactIds || []), ...(refused || []).map(r => r.factId)]) {
                        const rejected = staged.facts.get(fid);
                        if (rejected && !staged.hasFactHolderAtFloor(fid)) rejected.evidenceIssue = true;
                    }
                    let local;
                    if (!receipt.book && !previous && !refusedCount && !item.skippedCount) {
                        const floor = merged.event.messageId;
                        const row = getContext().chat[floor];
                        if (row && !row.is_user && !row.is_system) local = staged.reconcileAttribution(
                            () => turnEvidence(rowData(row).text, floor).prose, { floor, audit: false });
                    }
                    if (local?.activated && buildFloorCoverageIndex(staged).worldEvents.has(id)) {
                        receipt.worldOnly = true;
                        receipt.archiveComplete = false;
                        confirmed++;
                        continue;
                    }
                    receipt.archiveComplete = item.skippedCount === 0 && refusedCount === 0 && (item.epistemicGrants.length > 0 || local?.repaired > 0) &&
                        buildFloorCoverageIndex(staged).usableEvents.has(id);
                    if (receipt.archiveComplete) {
                        const floor=merged.event.messageId;
                        const original=getContext().chat[floor];
                        if (!receipt.book && original && !original.is_user && !original.is_system) {
                            staged.projectProfileChanges?.(merged.facts,floor,turnEvidence(rowData(original).text,floor).prose);
                        }
                        confirmed++;
                    } else {
                        partial++;
                        if (previous) staged.deserialize(previous);
                    }
                }
                if (active() && canEmbed() && typeof staged.ensureDistortedEmbeddings === 'function') {
                    await staged.ensureDistortedEmbeddings({signal:controller?.signal,active});
                }
                if (!active()) return;
                const { planned: verified, obsolete: stillObsolete, storyFilter } = await readSourcesState();
                if (regroup && bookSignature(verified) !== replacementPlan) throw Error('来源已变化，请重新回填');
                const verifiedByKey = new Map(verified.map(s => [s.key, s]));
                const refMismatch = decoded.some(({ event }) => {
                    const cur = verifiedByKey.get(event.id);
                    return !cur || cur.stamp !== event.backfill.stamp || cur.swipe !== event.backfill.swipe ||
                        JSON.stringify(cur.refs) !== JSON.stringify(event.backfill.refs);
                });
                if (refMismatch || [...obsolete].some(id => !stillObsolete.has(id))) throw Error('来源已变化，请重新回填');
                staged.rebuildDerivedIndexes();
                updateCoverage(staged, verified, { chat: getContext().chat, storyFilter });
                const data = staged.serialize({ binaryEmbeddings: true });
                data._floorStamps = getContext().chat.map(floorStamp);
                const saved = await persistSerializedData(chatId, data, { targetGraph: staged });
                if (saved && getContext()?.chatId === chatId && activeGraphChatId === chatId) {
                    graph.deserialize(data);
                    if (pruneCoveredSilentFailures(graph, getContext(), chatId)) scheduleRecovery();
                }
                for (const { event } of decoded) attemptedKeys.add(backfillAttemptId(verifiedByKey.get(event.id)));
                completed += confirmed;
                noFactsCount += quiet;
                emptyCount += empty;
                partialCount += partial;
                if (mounted) updateStatus();
            });
            if (regroup) {
                replacementItems.clear();
                replacementSources.clear();
                replacementPlan = undefined;
            }
            await syncGhostHiddenFloors(getContext());
        }
        const finalSkipSummary = formatBackfillSkipSummary(lastBackfillDiagnostics);
        const finalSkipSuffix = finalSkipSummary ? `（跳过：${finalSkipSummary}）` : '';
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: `老存档回填已停止（${mode}）`,
                summary: `已保存 ${completed} 个来源${skippedRefusedCount ? ` · 跳过拒答 ${skippedRefusedCount} 条` : ''}${finalSkipSuffix}`,
                stats: { mode, completed, skippedRefusedCount, aborted: true }
            });
            return { succeeded: false, aborted: true, completed };
        }
        const details = [
            emptyCount && `无事实 ${emptyCount} 个`,
            partialCount && `未完整验证 ${partialCount} 个`,
            skippedRefusedCount && `跳过拒答 ${skippedRefusedCount} 个`,
        ].filter(Boolean);
        const summary = `已核验 ${completed + noFactsCount} 个来源` +
            (noFactsCount ? `，其中 ${noFactsCount} 个确认无新增事实` : '') +
            (details.length ? '，' + details.join('，') + '，可再次补缺' : '');
        setProgress(onlyBook && !bookName ? '当前聊天没有绑定大总结世界书，可选择智能补缺' : '回填结束，' + summary);
        if (completed || noFactsCount || details.length) {
            traceFlow('backfillDone',-1,{sources:completed+noFactsCount,gaps:partialCount+skippedRefusedCount+emptyCount},
                !!(partialCount+skippedRefusedCount+emptyCount),chatId);
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: `老存档回填完成（${mode}）`,
                summary: summary + finalSkipSuffix,
                stats: { mode, completed, noFactsCount, emptyCount, partialCount, skippedRefusedCount, aborted: false }
            });
        }
        return { succeeded: true, aborted: false, completed, noFactsCount, emptyCount, partialCount, skippedRefusedCount, remainingSources: lastPlannedCount };
    } catch (e) {
        if (job.stop && e?.name === 'AbortError') {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            return { succeeded: false, aborted: true, completed };
        }
        const msg = e?.message || String(e);
        traceFlow('backfillStop',-1,{sources:completed},true,chatId);
        setProgress('回填暂停：' + msg);
        toast('记忆提取失败：' + msg, 'error');
        console.error(MODULE, '长聊天回填失败:', e);
        throw e;
    } finally {
        if (backfillJob === job) backfillJob = null;
        syncHaroBridgeState();
        refreshMemoryPanel();
        syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}

async function startNpcRepair(npcId, mode='smart') {
    if (backfillJob || turnTasks.size || rubyBusy(currentChatId()) || recallJudgeJob) throw Error('请先结束当前记忆任务或分析');
    const ctx=getContext(), chatId=ctx?.chatId;
    const target=graph.resolveNpcId(npcId);
    if(!chatId||chatId!==activeGraphChatId||!Array.isArray(ctx.chat)||!graph.npcs.has(target)) throw Error('请先打开聊天并选择人物');
    if(!['smart','full'].includes(mode)) throw Error('无效补缺范围');
    if (detectTransAmPresence(ctx, globalThis).busy) throw Error('三红大总结正在运行，请稍后再执行单人物补缺');
    const removal = reconcileFloors(ctx);
    if (removal) await removal;
    if (backfillJob || chatId !== currentChatId() || chatId !== activeGraphChatId) throw Error('聊天或当前记忆任务已切换');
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
        const current = getContext();
        const sources = planSources(current,bookName,book,false,{tailReserve:0,storyFilter:filter,rawFirst:true});
        for (const source of sources) {
            if (!source.book) source.swipe = current.chat[source.refs[0][0]]?.swipe_id ?? 0;
        }
        return sources;
    }
    try {
        progress('正在寻找「'+target+'」的历史记忆来源…');
        const all=await readSources();
        // Offline edits may remove a character from the text entirely.
        // Retire invalid evidence before choosing sources or sending alreadyKnown.
        await enqueueGraphWrite(chatId, async () => {
            if (!active()) return;
            const chat = getContext().chat;
            const obsolete = new Set();
            for (const [id, event] of graph.events) {
                const source = event.npcRepair || event.backfill;
                if (source && !source.sourceDeleted && changedMemorySource(source, chat)) obsolete.add(id);
            }
            if (!obsolete.size) return;
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            retireBackfillEvents(staged, obsolete);
            staged.rebuildDerivedIndexes();
            const data = staged.serialize({ binaryEmbeddings: true });
            data._floorStamps = chat.map(floorStamp);
            if (!await persistSerializedData(chatId, data)) throw Error('补缺来源核对保存失败');
            if (currentChatId() === chatId && activeGraphChatId === chatId) graph.deserialize(data);
        });
        if (!active()) return total;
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
            const sys = buildBackfillSystemPrompt(npcRepairRules, {
                mode: config.mode, customSystemPrefix: config.customSystemPrefix, kernelDetected: taInfo.kernel.active
            });
            const legacyKernelHeader = taInfo.kernel.active && !taInfo.patched && (config.mode === 'tavern' || config.mode === 'profile');
            const raw=await traceApiCall('单人物补缺',ctx,diagnostics=>generateSummary(config,{
                systemPrompt:sys,prompt:buildNpcRepairPrompt(graph,target,batch,{legacyKernelHeader}),
                diagnostics,graphBuild:true,signal:controller?.signal,timeoutMs:300000
            },ctx),batch[0]?.refs?.[0]?.[0]);
            if(!active())break;
            const decoded=decodeNpcRepair(raw,batch,graph.npcs.get(target),getContext()?.chat);
            const applied=await enqueueGraphWrite(chatId,async()=>{
                if(!active())return false;
                const latest=await readSources();
                const latestByKey=new Map(latest.map(s=>[s.key,s]));
                // #4: 补缺同样校验 stamp 与当前楼层 refs 一致
                if(batch.some(s=>{const cur=latestByKey.get(s.key);return !cur||cur.stamp!==s.stamp||cur.swipe!==s.swipe||JSON.stringify(cur.refs)!==JSON.stringify(s.refs);}))throw Error('剧情来源已编辑、删楼或换页，请重新补缺');
                if(!active())return false;
                const staged=new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({binaryEmbeddings:true}));
                const res=await applyNpcRepair(staged,target,decoded);
                if(!active())return false;
                if(res.added||res.reused){
                    const data=staged.serialize({binaryEmbeddings:true});
                    data._floorStamps = getContext().chat.map(floorStamp);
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
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}

// Capture the chat object and configuration revision as well as the display
// name. Changing away and back must not revive an earlier asynchronous write.
function vectorSession(chatId) {
    const chat = getContext()?.chat, space = embedder.spaceId, revision = embedder.revision;
    return {
        space, revision,
        current: () => activeGraphChatId === chatId && currentChatId() === chatId &&
            getContext()?.chat === chat && space === embedder.spaceId && revision === embedder.revision
    };
}

// Only the detached storage snapshot contains new vectors until the guarded
// write succeeds. Stopping during an IndexedDB write restores the prior data.
async function saveVectorUpdates(chatId, updates, active) {
    if (!updates.size || !active()) return 0;
    const version = graph.graphVersion;
    const data = graph.serialize({binaryEmbeddings:true,vectorUpdates:updates});
    if (lastChatFloorStamps.length) data._floorStamps = lastChatFloorStamps.map(key=>key.split('#',1)[0]);
    if (!await persistSerializedData(chatId,data,{syncBackend:false})) return 0;
    if (!active() || graph.graphVersion !== version) {
        await persistCurrentGraph(chatId,{syncBackend:false});
        return 0;
    }
    return graph.commitEmbeddingUpdates(updates);
}

const vectorFloors=new Set();
let vectorTimer=null;
function scheduleTurnVectors(floor) {
    if (!embedder.enabled || !embedder.spaceId || !Number.isInteger(floor) || typeof setTimeout!=='function') return;
    vectorFloors.add(floor);
    if (vectorTimer!=null || backgroundSuspended()) return;
    const cid=currentChatId(), epoch=turnQueueEpoch,space=embedder.spaceId,revision=embedder.revision;
    vectorTimer=setTimeout(()=>{
        vectorTimer=null;
        if (currentChatId()!==cid || turnQueueEpoch!==epoch || !getSettings().enabled || !vectorFloors.size ||
            space!==embedder.spaceId || revision!==embedder.revision) return;
        if (turnBusy(cid) || judgeDeferred(cid) || rubyBusy(cid) || detectTransAmPresence(getContext(),globalThis).busy) {
            scheduleTurnVectors(vectorFloors.values().next().value);
            return;
        }
        const floors=new Set(vectorFloors);
        vectorFloors.clear();
        queueTurnTask(cid,'vector',async signal=>{
            const active=()=>!signal?.aborted && currentChatId()===cid && epoch===turnQueueEpoch &&
                space===embedder.spaceId && revision===embedder.revision && !backgroundSuspended();
            const batch=graph.pendingEmbeddingTargets(space,embedder.dimension).filter(row=>
                floors.has(row.npc ? row.target.learnedAtMsg:graph.facts.get(row.id)?.messageId));
            for(let i=0;active() && i<batch.length;i+=12) {
                const targets=batch.slice(i,i+12);
                const vectors=await boundedTurnWait(embedder.embedTexts(targets.map(t=>t.text),{signal}),20000,signal);
                if (!vectors?.length || !active()) return;
                await enqueueGraphWrite(cid,()=>saveVectorUpdates(cid,
                    graph.embeddingUpdates(targets,vectors,space,embedder.dimension),active));
            }
        }).catch(()=>traceFlow('vector',floor,{},true,cid));
    },900);
    vectorTimer?.unref?.();
}

async function reindexVectors() {
    const chatId = getContext()?.chatId;
    if (!chatId || chatId !== activeGraphChatId || backfillJob) return;
    if (turnTasks.size || rubyBusy(chatId) || recallJudgeJob) throw Error('请先结束当前记忆任务或分析');
    const {space,current} = vectorSession(chatId);
    if (!space) { setMemoryProgress('先在向量 API 中选择连接并保存'); return; }
    const controller = new AbortController();
    const job = backfillJob = {chatId,stop:false,controller};
    let done = 0, rumors = 0, dimension = embedder.dimension;
    const active = () => backfillJob === job && !job.stop && current() &&
        (!dimension || !embedder.dimension || dimension === embedder.dimension);
    const options = {strict:true,batchSize:12,signal:controller.signal};
    try {
        // On reload a matching model name alone does not establish its shape.
        if (!dimension && ([...graph.facts.values()].some(f => f.embeddingSpace === space && f.embedding?.length) ||
            [...graph.knowledgeEdges.values()].some(edges => [...edges.values()].some(e=>e.distortedEmbeddingSpace === space)))) {
            setMemoryProgress('补向量 · 正在核对模型维度');
            dimension = (await embedder.embedText('SYNTHETIC_LOCAL_TEST',options))?.length;
            if (!active()) throw Error('向量空间已变化');
        }
        const pending = graph.pendingEmbeddingTargets(space,dimension);
        if (!pending.length) { setMemoryProgress('当前聊天的事实与传闻向量均已补齐'); return; }
        // Facts and distorted accounts share a single queue, cancellation
        // signal and retry policy. Never start another pass after a stop.
        for (let start = 0; start < pending.length && active(); start += 12) {
            const batch = pending.slice(start, start + 12);
            setMemoryProgress(`补向量 · 已保存 ${done}/${pending.length}，正在批量处理 ${start + 1}-${start + batch.length}/${pending.length}`);
            const vectors = await embedder.embedTexts(batch.map(row => row.text),options);
            if (!active()) break;
            dimension ||= vectors[0]?.length;
            const saved = await enqueueGraphWrite(chatId, async () => {
                if (!active()) return 0;
                const updates = graph.embeddingUpdates(batch,vectors,space,dimension);
                if (updates.size !== batch.length) throw Error('向量维度或记忆内容已变化，请重新补齐');
                return saveVectorUpdates(chatId,updates,active);
            });
            if (!saved) break;
            done += saved;
            rumors += batch.filter(row=>row.npc).length;
        }
        if (!job.stop && done < pending.length) throw Error('向量空间或来源已变化，请重新补齐');
        if (backfillJob === job && currentChatId() === chatId) {
            setMemoryProgress(`${job.stop ? '已停止' : '补向量完成'} · 已保存 ${done} 条（含传闻 ${rumors} 条）`);
        }
    } catch (err) {
        if (backfillJob === job && currentChatId() === chatId) {
            setMemoryProgress(`${job.stop ? '已停止' : '补向量暂停 · ' + err.message} · 已保存 ${done} 条（含传闻 ${rumors} 条）`);
        }
    } finally {
        if (backfillJob === job) backfillJob = null;
        if (done > 0 && currentChatId() === chatId) {
            recordMemoryOp(chatId, {
                opType:'reindex', title:job.stop ? '补向量已停止' : '向量索引更新',
                summary:`已保存 ${done - rumors} 条事实和 ${rumors} 条传闻的向量`,
                stats:{done,rumors,aborted:Boolean(job.stop)}
            });
        }
        syncHaroBridgeState();
        refreshMemoryPanel();
        syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}

/* ---------------------------- 聊天同步 ---------------------------- */
let blockedGraphChat = '';
let graphSyncBase = null;

function freezeGraphSync(chatId, reason) {
    if (currentChatId() !== chatId) return false;
    // Invalidate queued actions too. A later generation must not write the
    // previous chat's graph into either side of a failed restore.
    if (activeGraphChatId !== chatId && blockedGraphChat !== chatId) graph.deserialize({});
    activeGraphChatId = '';
    blockedGraphChat = chatId;
    traceFlow('conflict',-1,{},true,chatId);
    backendSyncStatus = 'error';
    backendSyncError = reason + '。已暂停本聊天图谱读写并保留原存档，请核对备份后重新打开聊天。';
    toast(backendSyncError, 'error');
    return false;
}

function graphSyncIdentity(ctx) {
    const meta = ctx?.chatMetadata;
    const envelope = meta?.[BACKEND_BACKUP_KEY];
    return { chatId:ctx?.chatId, uid:meta?.epistemic_graph_uid || '', envelope,
        stamp:JSON.stringify([meta?.main_chat,envelope?.schema,envelope?.uid,envelope?.ownerChatId,
            envelope?.revision,envelope?.updatedAt,envelope?.counts,envelope?.graph && graphSnapshotCounts(envelope.graph)]) };
}

function graphSourceChanged(ctx, prior) {
    const now = graphSyncIdentity(ctx);
    return prior?.chatId === now.chatId && (now.uid !== prior.uid || now.stamp !== prior.stamp ||
        (now.envelope !== prior.envelope && JSON.stringify(now.envelope) !== JSON.stringify(prior.envelope)));
}

// Metadata is a replica of a locally committed revision. Keep one host
// call in flight per chat and coalesce later revisions. A slow host must
// never hold the graph writer or trigger an additional extraction.
const hostBackups=new Map();
function backupIsCurrent(item) {
    const ctx=getContext();
    return ctx?.chatId===item.chatId && blockedGraphChat!==item.chatId &&
        ctx.chatMetadata?.[BACKEND_BACKUP_KEY]===item.envelope && !graphSourceChanged(ctx,item.identity);
}
function queueHostBackup(ctx, envelope, revision, floor) {
    const chatId=ctx.chatId;
    const queue=hostBackups.get(chatId) || {chatId};
    hostBackups.set(chatId,queue);
    if (queue.timer!=null && typeof clearTimeout==='function') clearTimeout(queue.timer);
    queue.timer=null;
    queue.latest={chatId,envelope,revision,floor,identity:graphSyncIdentity(ctx),attempt:0};
    return drainHostBackup(queue);
}
async function drainHostBackup(queue) {
    if (queue.busy || queue.timer!=null) return;
    const item=queue.latest;
    const {chatId,revision,floor}=item;
    if (!backupIsCurrent(item)) {
        if (hostBackups.get(chatId)===queue) hostBackups.delete(chatId);
        return;
    }
    const ctx=getContext();
    queue.busy=true;
    const start=nowMs();
    item.attempt++;
    try {
        const save=ctx.saveMetadata || ctx.saveChat;
        if (typeof save!=='function') {
            if (typeof ctx.saveMetadataDebounced==='function') {
                ctx.saveMetadataDebounced();
                traceFlow('syncPending',floor,{revision},false,chatId);
                return;
            }
            throw Error('宿主未提供可用的聊天元数据保存方法');
        }
        if (await save.call(ctx)===false) throw Error('宿主未确认保存');
        if (backupIsCurrent(item)) {
            backendSyncStatus='synced';
            backendSyncError='';
            traceFlow('sync',floor,{revision,attempt:item.attempt,ms:Math.round(nowMs()-start)},false,chatId);
        }
    } catch (err) {
        if (!backupIsCurrent(item)) return;
        backendSyncStatus='error';
        backendSyncError='后端同步失败，保留本机图谱';
        const retry=item.attempt<3 && typeof setTimeout==='function' && (ctx.saveMetadata || ctx.saveChat);
        const seconds=retry ? item.attempt===1?10:60 : 0;
        traceFlow('backup',floor,{revision,attempt:item.attempt,seconds},true,chatId);
        if (retry) {
            queue.timer=setTimeout(()=>{
                queue.timer=null;
                void drainHostBackup(queue);
            },seconds*1000);
            queue.timer?.unref?.();
        }
        log('后端同步失败，已保留本地图谱',err?.name);
    } finally {
        queue.busy=false;
        if (queue.latest!==item) void drainHostBackup(queue);
        else if (queue.timer==null && hostBackups.get(chatId)===queue) hostBackups.delete(chatId);
    }
}

async function persistSerializedData(chatId, serialized, { syncBackend = true, preserveMeta = false, targetGraph = graph } = {}) {
    if (!chatId || blockedGraphChat === chatId) return false;
    const ctx = getContext();
    if (ctx?.chatId !== chatId && activeWriteContext?.chatId !== chatId) return false;
    const hasMetaContext = Boolean(ctx?.chatMetadata && ctx.chatId === chatId);
    if (hasMetaContext && graphSourceChanged(ctx, graphSyncBase))
        return freezeGraphSync(chatId, '保存前发现聊天标识或快照已变化');
    if (activeGraphChatId === chatId) {
        // Backfill can be the first observer of a silent edit. Retain its verified
        // snapshot on the next save (e.g. a manual grant or content correction).
        const stamps = serialized._floorStamps;
        if (ctx?.chatId === chatId && Array.isArray(stamps) && stamps.length === ctx.chat?.length &&
            (stamps.length !== lastChatFloorStamps.length || stamps.some((s, i) => s !== lastChatFloorStamps[i]?.split('#', 1)[0])) &&
            stamps.every((s, i) => s === floorStamp(ctx.chat[i]))) initFloorSwipeMap(ctx.chat);
        serialized._failedRealtime = failureRows(chatId, targetGraph);
        serialized._pendingRealtime = [...interruptedTurns.values()].filter(item => item.chatId === chatId);
        // If the app closes during extraction, the reply is already in chat
        // but has not reached its inline parser. Save only its source stamps.
        if (openingWork?.source.chatId === chatId) {
            const i = serialized._pendingRealtime.findIndex(item => item.floor === 0);
            if (i >= 0) serialized._pendingRealtime[i] = { ...serialized._pendingRealtime[i], afterOpening:openingWork.reply };
        }
        serialized._staleInline = [...staleInline].map(([floor, hashes]) => [floor, [...hashes]]);
    }

    const write = activeWriteContext?.chatId === chatId ? activeWriteContext : null;
    let revision = write?.revision ?? activeGraphRevision ?? 0;
    let updatedAt = write?.updatedAt ?? activeGraphUpdatedAt ?? 0;
    if (syncBackend && !preserveMeta) { revision = Math.max(revision, 0) + 1; updatedAt = Date.now(); }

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
        _syncMeta: { uid, revision, updatedAt, counts:graphSnapshotCounts(serialized) }
    };
    const saving = graphSyncIdentity(ctx);
    if (hasMetaContext) graphSyncBase = saving;

    if (!resolveBestGraphSnapshot(localPayload,null).data) return freezeGraphSync(chatId,'待写入图谱结构不完整');
    const savedAt=nowMs();
    let saved;
    try {
        saved=uid && typeof storage.saveGraphWithUid === 'function'
            ? await storage.saveGraphWithUid(chatId, uid, localPayload, {guard:true})
            : await storage.saveGraph(chatId, localPayload);
        if (saved===false) return freezeGraphSync(chatId,'本地图谱未能保存');
    } catch (error) {
        if (error?.code==='GRAPH_CONFLICT') return freezeGraphSync(chatId,'其他窗口已保存更新的图谱');
        if (currentChatId()===chatId) unsavedGraph=chatId;
        traceFlow('saveFailed',write?.floor ?? -1,{revision},true,chatId);
        throw error;
    }
    if (write) Object.assign(write,{revision,updatedAt});
    if (currentChatId()===chatId) {
        activeGraphRevision=revision;
        activeGraphUpdatedAt=updatedAt;
        if (activeGraphChatId===chatId) publishLocal(chatId,serialized);
    }
    traceFlow(storage.memoryOnly?'memory':'stored',write?.floor ?? -1,
        {revision,ms:Math.round(nowMs()-savedAt)},!!storage.memoryOnly,chatId);
    let liveCtx = getContext();
    const isSameLiveChat = Boolean(liveCtx?.chatId === chatId && liveCtx?.chatMetadata);
    if (isSameLiveChat && graphSourceChanged(liveCtx,saving))
        return freezeGraphSync(chatId,'本地保存期间聊天标识或后端快照已变化');
    if (syncBackend && isSameLiveChat) {
        const built = await buildBackendBackupEnvelopeAsync(serialized, { uid, ownerChatId: chatId, revision, updatedAt });
        if (currentChatId() !== chatId) return true;
        liveCtx = getContext();
        if (blockedGraphChat === chatId || graphSourceChanged(liveCtx,saving))
            return freezeGraphSync(chatId,'本地保存期间聊天标识或后端快照已变化');
        if (built.reason === 'invalid_graph') return freezeGraphSync(chatId,'待备份图谱结构不完整');
        if (!built.ok) {
            if (getContext()?.chatId === chatId) {
                backendSyncStatus = 'too_large';
                backendSyncBytes = built.bytes || 0;
                backendSyncError = `超过后端快照上限 (${Math.round((built.bytes || 0) / 1024)} KB)`;
            }
            traceFlow('backup',write?.floor ?? -1,{revision},true,chatId);
            console.warn(MODULE, '轻量图谱备份超过 4MB 上限，已跳过后端同步，仅保留本地 IndexedDB:', built);
            if (uidCreated) {
                try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
            }
        } else {
            liveCtx.chatMetadata[BACKEND_BACKUP_KEY] = built.envelope;
            graphSyncBase = graphSyncIdentity(liveCtx);
            if (getContext()?.chatId === chatId) {
                backendSyncBytes = built.bytes;
                backendSyncStatus = 'pending';
                backendSyncError = '';
            }
            const floor=write?.floor ?? -1;
            const task=queueHostBackup(liveCtx,built.envelope,revision,floor);
            // A prompt host confirmation can be reflected in the same refresh.
            // Leave a slow save running independently, with no parallel retry.
            try { await boundedTurnWait(task,150,null); }
            catch { traceFlow('syncPending',floor,{revision},false,chatId); }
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
    const data = graph.serialize({ binaryEmbeddings: true });
    // Save only source fingerprints, never message text. A script can save
    // and reload the chat before any render event or generation interceptor.
    if (targetChatId === activeGraphChatId && lastChatFloorStamps.length) {
        data._floorStamps = lastChatFloorStamps.map(key => key.split('#', 1)[0]);
    }
    return persistSerializedData(targetChatId, data, options);
}

async function bindLegacyVectors({force = false, confirmed = false, revision} = {}) {
    const chatId = currentChatId();
    const skip = message => ({status:'skipped',ok:false,noticeKind:'muted',bound:0,message});
    if (!chatId || chatId !== activeGraphChatId || backfillJob) return skip('当前状态无需认领旧向量。');
    if (force && !confirmed) return skip('请先确认是否沿用未验证的向量。');
    const session = vectorSession(chatId);
    if (!session.space) throw Error('请先配置并保存向量 API');
    if (force && revision !== session.revision) return skip('向量配置已变化，请重新确认。');
    const version = graph.graphVersion;
    const legacy = graph.getLegacyUnboundVectors();
    if (!legacy.length) return skip('当前没有未绑定空间的旧向量。');
    const samples = legacy.slice(0,3).map(v=>({text:v.content,embedding:v.embedding}));
    const res = force
        ? {status:'matched', spaceId:session.space, dimension:embedder.dimension ||
            (await embedder.embedText('SYNTHETIC_LOCAL_TEST',{strict:true}))?.length}
        : await embedder.probeLegacySpace(samples);
    const changed = () => skip('聊天、向量空间或记忆已变化，请重新核对。');
    const active = () => !backfillJob && session.current() && graph.graphVersion === version;
    if (!active()) return changed();
    if (res?.status === 'matched') {
        const dim = res.dimension || samples[0].embedding.length;
        const same = () => active() && res.spaceId === session.space &&
            (res.revision == null || res.revision === session.revision) &&
            (!embedder.dimension || dim === embedder.dimension);
        if (!same()) return changed();
        const bound = await enqueueGraphWrite(chatId, async () => {
            if (!same()) return 0;
            const updates = new Map();
            graph.bindLegacyEmbeddingSpace(session.space,dim,updates);
            return saveVectorUpdates(chatId,updates,same);
        });
        if (!session.current() || (!bound && !same())) return changed();
        if (bound) {
            lastProbeStatus = `${force ? 'forced' : 'matched'} (${bound})`;
            updateStatus();
            const remaining = graph.getLegacyUnboundVectors().length;
            return {...res,ok:true,noticeKind:'ok',bound,
                message:`${force ? '已沿用当前空间' : '探针匹配成功'}，已认领 ${bound} 条旧向量。` +
                    (remaining ? `另有 ${remaining} 条未匹配，请重新补齐。` : '')};
        }
        return skip('没有符合当前模型维度的旧向量，请重新补齐。');
    }
    lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
    refreshMemoryPanel();
    if (res?.status === 'mismatch') {
        return {...res,ok:false,noticeKind:'warn',
            message:'旧向量与当前向量空间不匹配，请点击「为旧记忆补齐向量」重新生成。'};
    }
    if (res?.status === 'error') {
        return {...res,ok:false,noticeKind:'error',message:'旧向量探针校验失败。' + (res.error || '请检查接口后重试。')};
    }
    return skip('未执行旧向量认领。');
}

function scheduleLegacyProbeIfNeeded(chatId) {
    if (!chatId || chatId !== currentChatId() || !embedder.enabled || probedChatIds.has(chatId)) return;
    if (!graph.getLegacyUnboundVectors().length) return;
    probedChatIds.add(chatId);
    lastProbeStatus = 'probing';
    void bindLegacyVectors().then(result => {
        if (result.status === 'skipped' && chatId === currentChatId() && lastProbeStatus === 'probing') {
            lastProbeStatus = 'idle';
            refreshMemoryPanel();
        }
    }).catch(err => {
        if (chatId === currentChatId()) lastProbeStatus = 'error';
        log('旧向量探针失败:', err);
    });
}

let syncInFlight = null;

// Match a surviving prefix even when the host appended another turn immediately
// after deleting a middle row. Do not infer a deletion from a plain tail edit.
function restoredDeletionPlan(stamps, current) {
    if (!stamps.length) return null;
    const direct = computeDeletedFloorIndices(stamps, current);
    if (direct.exact) return direct.deleted.length ? direct : null;
    let n = 0;
    for (const stamp of stamps) if (n < current.length && stamp === current[n]) n++;
    if (n && n < stamps.length) {
        const prefix = computeDeletedFloorIndices(stamps, current.slice(0, n));
        if (prefix.exact && prefix.deleted[0] < n) return prefix;
    }
    return null;
}

function reconcileAttributionInChat(ctx, floor = null) {
    if (!ctx?.chat?.length || !graph.facts.size || browsingOpening(ctx.chat)) return false;
    const filter = currentStoryFilter();
    // v2.0.1 wrote false for both untouched and explicitly disabled rows.
    // A matching author cancellation still in local history takes precedence.
    const disabled = new Map();
    for (const op of memoryLogStore?.getLogs?.(ctx.chatId) || []) {
        if (op.opType !== 'narrator_bg' || !op.title?.startsWith('取消旁白背景 · ')) continue;
        const id = op.title.slice('取消旁白背景 · '.length);
        if (!disabled.has(id)) disabled.set(id, op.summary);
    }
    const result = graph.reconcileAttribution((idx, event) => {
        const row = ctx.chat[idx];
        if (!row || row.is_system || row.is_user || (event.swipe != null && event.swipe !== (row.swipe_id ?? 0))) return '';
        const expected = event.floorStamp || event.backfill?.refs?.find(ref => ref[0] === idx)?.[1];
        if (expected && expected !== floorStamp(row)) return '';
        return turnEvidence(rowData(row).text, idx, filter).prose;
    }, { floor, disabled });
    if (!Object.values(result).some(Boolean)) return false;
    recordMemoryOp(ctx.chatId, {
        opType: 'narrator_bg', title: '本地核验事实归属',
        summary: '纠正目击 ' + result.corrected + ' 条 · 补回亲历 ' + result.repaired + ' 条 · 启用世界背景 ' + result.activated + ' 条' +
            (result.preserved ? ' · 保留手动停用 ' + result.preserved + ' 条' : '')
    });
    return true;
}

async function reconcileStoredTurns(ctx, data, { branch = false } = {}) {
    const chatId = ctx.chatId;
    const rows = ctx.chat || [];
    const current = rows.map(floorStamp);
    const stamps = Array.isArray(data?._floorStamps) ? data._floorStamps.slice() : [];
    if (branch) stamps.length = Math.min(stamps.length, rows.length);
    staleInline = new Map();
    for (const entry of Array.isArray(data?._staleInline) ? data._staleInline : []) {
        if (!Array.isArray(entry)) continue;
        const [floor, hashes] = entry;
        if (Number.isInteger(floor) && floor >= 0 && (!branch || floor < rows.length) && Array.isArray(hashes)) {
            staleInline.set(floor, new Set(hashes));
        }
    }
    interruptedTurns = new Map();
    let waitingReply;
    if (!branch) loadFailures(ctx,data);
    for (const item of !branch && Array.isArray(data?._pendingRealtime) ? data._pendingRealtime : []) {
        if (item?.chatId !== chatId || !Number.isInteger(item.floor) || item.floor < 0) continue;
        const {afterOpening, ...source} = item;
        if (source.floor === 0 && Number.isInteger(afterOpening?.floor) && afterOpening.floor > 0) {
            waitingReply = {source, reply:afterOpening};
        }
        interruptedTurns.set(source.floor, source);
    }
    // A host may expose the chat ID and metadata before its row array has loaded.
    // Never infer a destructive clear from that transient state.
    if (!rows.length) {
        bindCurrentPersona(ctx,true);
        initFloorSwipeMap(rows);
        return true;
    }
    const plan = restoredDeletionPlan(stamps, current);
    if (plan) {
        await reconcileFloors(ctx, false, undefined, plan);
        if (currentChatId() !== chatId) return false;
        for (const floor of plan.deleted.slice().reverse()) stamps.splice(floor, 1);
    } else initFloorSwipeMap(rows);
    bindCurrentPersona(ctx,true);
    // An older host may not stamp generated messages. A reply shifted into
    // the first position by a proven deletion still needs its queued repair.
    const preview = !plan?.deleted.includes(0) && deferOpening(ctx);

    const changed = new Set();
    const paired = new Set();
    for (let i = 0; i < stamps.length; i++) {
        if (stamps[i] !== current[i]) changed.add(i);
    }
    for (const ev of graph.events.values()) {
        if (!ev.deltaStamp || ev.backfill || ev.npcRepair || !Number.isInteger(ev.messageId)) continue;
        const floor = ev.messageId;
        if (ev.floorStamp && (ev.floorStamp !== current[floor] || (ev.swipe != null && ev.swipe !== (rows[floor]?.swipe_id ?? 0)))) {
            changed.add(floor);
        } else if (ev.userStamp != null && (ev.userStamp !== current[floor - 1] ||
            ev.userSwipe !== (rows[floor - 1]?.swipe_id ?? 0))) paired.add(floor);
    }
    for (const [floor, source] of interruptedTurns) {
        if (source.stamp !== current[floor] || source.swipe !== (rows[floor]?.swipe_id ?? 0)) changed.add(floor);
        else if (source.userStamp !== null && (source.userStamp !== current[floor - 1] ||
            source.userSwipe !== (rows[floor - 1]?.swipe_id ?? 0))) paired.add(floor);
    }
    // Only replay the newly appended suffix of a recorded chat when it already
    // contains inline markup. Loading an old chat is not a bulk API extraction.
    if (stamps.length && getSettings().enabled) {
        for (let i = stamps.length; i < rows.length; i++) {
            if (canReadRealtimeReply(rows[i], true) && inlineSignature(rowData(rows[i]).text)) changed.add(i);
        }
    }
    const requeue = new Map();
    if (changed.size || paired.size) {
        await enqueueGraphWrite(chatId, async () => {
            for (const floor of changed) {
                const row = rows[floor];
                const prior = realtimeEventAt(graph, floor);
                const wasPending = interruptedTurns.has(floor);
                const source = silentSource(ctx, floor, true);
                const text = source && rowData(row).text;
                if (source && staleRevision(prior, row, source, text)) rejectInline(floor, row);
                forgetPendingTurn(floor);
                graph.invalidateChangedSources(floor, current[floor] || null);
                graph.rollbackFloor(floor,{keepManualRelations:!!row && !row.is_user && !!source && prior?.swipe === source.swipe});
                if (row?.is_user && !changed.has(floor + 1) && rows[floor + 1] &&
                    (realtimeEventAt(graph, floor + 1)?.userStamp || interruptedTurns.get(floor + 1)?.userStamp)) paired.add(floor + 1);
                if (!source || (floor === 0 && preview) || !getSettings().enabled || currentChatId() !== chatId) continue;
                const report = {};
                if (text) await parseAndApplyGraphMarkup(text, floor, graph, {
                    stamp: source.stamp, rawChat: rows, cardTitle: activeCardTitleForFilter(ctx), report,
                    canCommit: realtimeGuard(chatId, floor, source.stamp, source.swipe)
                });
                if ((prior || wasPending) && !report.hadDelta && stageSilentRecovery(source)) requeue.set(floor, source);
            }
            for (const floor of paired) if (!changed.has(floor)) {
                const source = rollbackPairedReply(ctx, floor);
                if (source) requeue.set(floor, source);
            }
            await restoreUncoveredGhostFloors(ctx);
            await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
    if (data && !preview && getSettings().enabled && graph.facts.size) {
        await enqueueGraphWrite(chatId, async () => {
            if (reconcileAttributionInChat(ctx)) await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
    let changedConfig=false;
    for (const [floor, source] of interruptedTurns) {
        if (pendingSilentTurn(ctx, floor)) continue;
        const event = realtimeEventAt(graph, floor);
        if (!silentFailureMatches(ctx, source) || (event?.coverageComplete && matchesTurn(event, source))) {
            interruptedTurns.delete(floor);
            continue;
        }
        if (source.route && source.rule && changedTurnConfig(source)) {
            interruptedTurns.delete(floor);
            recordSilentFailure(source,retryLabels.switched,null,{...source,stage:'config'});
            changedConfig=true;
            continue;
        }
        if (stageSilentRecovery(source)) requeue.set(floor, source);
    }
    if (changedConfig) await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
    let resumed;
    if (waitingReply && !openingWork && getSettings().enabled && !plan && isCardOpening(rows[0]) &&
        isOpeningResponse(rows[waitingReply.reply.floor]) && silentFailureMatches(ctx, waitingReply.source) &&
        silentFailureMatches(ctx, waitingReply.reply) && !realtimeEventAt(graph, waitingReply.reply.floor)) {
        resumed = openingWork = { ...waitingReply, profiles:[], ready:true, capturedRecall:null };
    }
    for (const source of requeue.values()) enqueueSilentTurnExtraction(chatId, source.floor, source.stamp, source);
    if (resumed) await finishOpeningWork(resumed);
    return true;
}

async function syncCurrentChatGraphImpl(chatId) {
    const context = getContext();
    if (!context || context.chatId !== chatId) return false;
    const original = graphSyncIdentity(context);
    const mainChatId = context.chatMetadata?.main_chat || null;

    let metaRes = null;
    let legacyData = null;

    if (context.chatMetadata && typeof storage.loadGraphByMeta === 'function') {
        const uid = context.chatMetadata.epistemic_graph_uid || null;
        // An already isolated branch with a backend copy must not fall back
        // to the parent alias when the local branch is missing on this device.
        const ownBackup = original.envelope?.ownerChatId === chatId;
        metaRes = await storage.loadGraphByMeta(chatId, { uid, mainChatId:ownBackup ? null : mainChatId });
        if (getContext()?.chatId !== chatId) return false;
    } else {
        legacyData = await storage.loadGraph(chatId);
        if (getContext()?.chatId !== chatId) return false;
    }

    const liveContext = getContext();
    if (!liveContext || liveContext.chatId !== chatId) return false;

    const storedBackendEnvelope = original.envelope;
    const backendEnvelope = await decodeBackendBackupEnvelope(storedBackendEnvelope);
    if (currentChatId() !== chatId) return false;
    if (graphSourceChanged(getContext(), original)) return freezeGraphSync(chatId,'载入期间聊天标识或快照已变化');
    const localRecord = metaRes || (legacyData ? { graph: legacyData } : null);
    const resolved = resolveBestGraphSnapshot(localRecord, backendEnvelope, {chatId,uid:original.uid,mainChatId});
    if (resolved.source === 'blocked') return freezeGraphSync(chatId,resolved.reason);
    blockedGraphChat = '';
    graphSyncBase = original;
    const inherited = backendEnvelope && (backendEnvelope.ownerChatId
        ? backendEnvelope.ownerChatId !== chatId : mainChatId && !metaRes);
    // A copied main chat can carry exactly the same identifiers as a rename.
    // Preserve its contents, but never let it write to the source UID.
    if (metaRes?.needsBranchClone || metaRes?.renamedFrom || inherited) {
        graph.deserialize(resolved.data);
        const fork = Boolean(mainChatId && !metaRes?.renamedFrom);
        if (fork) graph.truncateFromFloor(liveContext.chat?.length || 0);
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        const newUid = generateGraphUid();
        liveContext.chatMetadata.epistemic_graph_uid = newUid;
        graphSyncBase = graphSyncIdentity(liveContext);
        activeGraphRevision = Math.max(resolved.revision || 0, 0) + 1;
        activeGraphUpdatedAt = Date.now();
        let copied = false;
        try {
            copied = await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: true });
        } finally {
            // Keep the parent binding intact if local storage failed before the
            // clone could be committed. A retry must start from the same pair.
            const meta = liveContext.chatMetadata;
            if (!copied && meta.epistemic_graph_uid === newUid && meta[BACKEND_BACKUP_KEY] === storedBackendEnvelope) {
                if (original.uid) meta.epistemic_graph_uid = original.uid;
                else delete meta.epistemic_graph_uid;
            }
        }
        if (!copied || currentChatId() !== chatId) return false;
        activeGraphChatId = chatId;
        if (!await reconcileStoredTurns(liveContext, resolved.data, { branch: fork })) return false;
        updateStatus();
        scheduleLegacyProbeIfNeeded(chatId);
        return true;
    }

    if (resolved.source !== 'none' && resolved.data) {
        graph.deserialize(resolved.data);
        activeGraphRevision = resolved.revision || 0;
        activeGraphUpdatedAt = resolved.updatedAt || 0;
        const restoredUid = metaRes?.uid || backendEnvelope?.uid;
        if (liveContext.chatMetadata && !liveContext.chatMetadata.epistemic_graph_uid && restoredUid) {
            liveContext.chatMetadata.epistemic_graph_uid = restoredUid;
            graphSyncBase = graphSyncIdentity(liveContext);
        }
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        log('载入图谱', chatId, 'source=', resolved.source, 'rev=', activeGraphRevision, 'Facts=', graph.facts.size);

        if (resolved.needBackendSave || metaRes?.legacyKey) {
            if (!await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: activeGraphRevision > 0 })) return false;
        } else if (resolved.needLocalSave) {
            if (!await persistSerializedData(chatId, {...resolved.data}, { syncBackend: false, preserveMeta: true })) return false;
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
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        if (getSettings().autoSeed) {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        }
    }
    if (currentChatId() !== chatId || blockedGraphChat === chatId) return false;
    activeGraphChatId = chatId;
    if (!await reconcileStoredTurns(liveContext, resolved.data)) return false;
    // Upgrade a legacy graph only once, after reconciling its selected replies.
    // A later revocation, log cleanup or manual reset must not replay old runs.
    if (resolved.data && !Array.isArray(resolved.data.verifiedRecalls) && graph.facts.size &&
        memoryLogStore?.verifiedRecalls && liveContext.chat?.length) {
        const recovered = memoryLogStore.verifiedRecalls(chatId,liveContext.chat,logFloorStamp,graph);
        if (recovered.length) await enqueueGraphWrite(chatId,async()=>{
            if (graph.recordVerifiedRecalls(recovered)) await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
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
        let loaded;
        try { loaded = await syncCurrentChatGraphImpl(chatId); }
        catch (err) { return freezeGraphSync(chatId, '图谱载入失败：' + (err?.message || String(err))); }
        if (loaded && currentChatId() === chatId) {
            try { await recoverReceipt(getContext()); }
            catch { traceFlow('saveFailed',-1,{},true,chatId); }
            scheduleRecovery();
            if (published?.chatId !== chatId && !activeWriteContext) publishLocal(chatId,graph.serialize({binaryEmbeddings:true}));
            void checkLegacyFollowups().catch(() => log('旧档核对延期'));
        }
        return loaded;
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
const beliefRule = '- 可选 beliefs:[{npcId,factId,targetNpcId,stance,evidence}]。只在正文明确写出本人对他人知情的判断时记录，stance=knows|unaware|pretending|unsure。evidence 原句须含双方姓名和事物。判断可错，禁止据此授权。';
function graphRulesText(presetCalendar, allowBeliefs = true) {
    const timeRule = presetCalendar ? '' : ` Always fill concrete "storyTime" with an explicit day count or date (e.g. "第1天·雨夜" -> "第2天·清晨" or "2026年5月3日·夜", never just "晚上" or "第X楼"); if the opening turn did not specify a date or time of day, establish a clear baseline anchor on turn 1 (e.g. 第1天·开场 or 第1天·雨夜) and advance it chronologically without going backwards (unless an explicit flashback).`;
    const timeExample = presetCalendar ? '' : '<concrete story time (e.g. 第1天·夜晚 / 2026年5月3日 21:30)>';
    return `[EPISTEMIC GRAPH DELTA]
After the narrative prose, append exactly one machine-readable block. Emit it verbatim; it is stripped from display and consumed by the memory plugin.
Write fact content, entities, and keywords in the story's primary language.

<ta_graph_delta>
{"present":["<characters physically present in this scene>"],
 "trackedNpcs":["<significant named or recurring identifiable characters newly appearing or mentioned this turn; not incidental extras>"],
 "userPresent":["<characters who directly heard the user's preceding message, optional>"],
 "storyTime":"${timeExample}",
 "location":"<place>",
 "facts":[{"id":"fact_<n>","storyTime":"<optional per-fact story time if flashback/time-skip>","content":"<one concrete sentence of what objectively happened>",
           "entities":["<character|object|place>"],"keywords":["<retrieval keywords>"],
           "isSecret":<true|false>,"core":<optional true ONLY for lasting relationship/attitude turning points>,"anchor":"<3-6 char exact phrase from prose, optional for sensitive facts>",
           "supersedesFactId":"<id or shortId (e.g. f1) of the fact this new one replaces, or null>"}],
 "grants":[{"npcId":"<character>","factId":"fact_<n>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE",
            "sourceNpc":"<who told them, null if direct>","quote":"<exact line showing how they learned it>","confidence":<0-1>}]}
</ta_graph_delta>

Rules:
1. facts = only events that actually happened this turn. Never invent them.${timeRule} Set "isSecret":true ONLY for deliberate secrets/conspiracies/hidden items; ordinary dialogue and public actions are false. Set "location" ONLY to the current physical scene place; never treat a place merely mentioned in dialogue as current.
2. grants = only characters who could actually know that fact. An absent or sleeping character gets no witness grant. Quote direct evidence for each grant, especially secrets and subtle observations. Never treat a denial, a hypothetical or an earlier departure as proof of witnessing. Unvoiced user thoughts, motives, plans, memories, or internal monologue in player messages are 0% visible to all NPCs and must NEVER be recorded as known facts or granted to any character unless explicitly spoken aloud or revealed through an established card ability. Keep physical presence separate from memory registration: trackedNpcs includes plot-relevant named/recurring characters even if they gain no facts this turn, including important off-screen mentions. Incidental unnamed passersby, generic guards, waiters and crowds may be in present or facts but should not become memory owners or receive grants unless individually significant and consistently identifiable. Never invent a name; use an established unique title for a genuinely important unnamed character.
3. Keep present and userPresent accurate even with no new facts. Presence alone grants nothing. Separate an observable cue from its cause. For hearsay, record sourceNpc and set distortedContent to exactly what the listener heard. Mentioning a promise does not fulfill it.
4. A fact that replaces an earlier state (item moved, person killed, promise broken) must set supersedesFactId (you may reference existing facts by shortId like "f1").
5. Off-screen knowledge propagation (supports shortId like "f1"):
<graph_op>{"type":"TELL","from":"<speaker>","to":"<listener>","factId":"<fact id or shortId>","text":"<what was actually said>","isFalseRumor":<true|false>}</graph_op>
6. For any setting, split a plainly perceptible cue from its interpretation. On a fact, mark easy-to-miss cues with "subtle":true and set "requiresAbilities" to the exact established ability names needed to perceive or interpret it. Ordinary observations need no ability. Names are story-specific. Never invent a skill or grant everyone a detail just because they share a scene.
7. For a subtle or skilled direct observation, include "noticedCue" on the grant: the concrete opportunity, access and attention during this scene. For INFERRED, list the IDs (or shortIds like "f1") of clues already known to that character in "basisFactIds". Keep uncertain interpretations as guesses in prose. Mere presence, profession, a narrator's statement or the correct answer itself cannot supply a premise. Grant testimony separately as what the listener heard.
${allowBeliefs ? beliefRule + '\n' : ''}8. If nothing graph-worthy happened, still emit the block with empty arrays.
9. Optional fact metadata: narrative={"key":"stable plot thread identifier","status":"open|progress|partial|resolved","importance":1} only for established clues and concrete changes. Reuse a visible prior clue fact short ID as key when following it up; state={"entity":"name","field":"condition|owner|relationship|location|other","value":"explicit current value"} ONLY for durable state changes (e.g. key item relocation, injury/captivity/departure/faction shift; do NOT emit state.field="location" for casual character walks or temporary room transitions). Use supersedesFactId for replaced states; never add hypothetical future outcomes.
10. Optional v1.0 dynamic fields (only when explicitly established this turn): profilePatches:[{"npc":"<name>","role":"","appearance":"","status":"","publicTraits":"","privateTraits":"","quote":"exact supporting sentence"}] (only changed fields, never invent abilities); relations:[{"from":"<npcA>","to":"<target>","stance":"","trust":"","note":""}]; commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"","content":"","knowers":["only those who actually learned THIS change"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","factId":"supporting fact this turn","quote":"exact supporting sentence"}]. Use the reminder ID (without #) for changes. Only register accepted promises, never mere plans. A reminder, mention or deadline is not an outcome. Use inform only when someone learns an existing update. Respect character agency, do not force fulfillment.
11. Use "user" for the protagonist, never as an NPC. Optional personaGrants:[{"factId":"id","sourceType":"as in grants","quote":"exact sentence from this segment naming the protagonist or explicitly addressing you"}]. Use an existing fact only. Apply the same source and evidence rules. For relayed or inferred knowledge include the exact version in distortedContent. Presence or userPresent alone is not evidence. For relations from user require evidence quoting the player's latest explicit statement about a named character and copy the attitude verbatim into stance. Never infer it from assistant prose.
12. Optional roleStates:[{"npcId":"沈星","kind":"goal","content":"沈星决定找回信件。"}]. Only quote a full verbatim sentence of this segment's narrative starting with the present NPC's name and expressing their own goal, motivation, concern, question, intent, concealment or emotion. Omit uncertain attributions, private panels, unknown facts, player thoughts and invented motives.`;
}

function buildGraphRulesText(settings = getSettings(), presetCalendar = usesTransAmCalendar()) {
    return `${graphRulesText(presetCalendar, settings.recallV2?.theoryOfMind !== false)}\n\n${describeAssistantStoryBody(currentStoryFilter(settings))}`;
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
    const presence = detectTransAmPresence(ctx, globalThis);
    if (!presence.live && presence.detected && s.transamWindowOwner !== 'haro') return [];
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
    if (mounted && currentChatId() === ctx.chatId) updateStatus();
    else refreshMemoryPanel();
    const message = restored.length
        ? `已恢复哈啰隐藏的 ${restored.length} 楼，并已暂停哈啰自动隐藏。`
        : '当前没有由哈啰隐藏的楼层，已暂停哈啰自动隐藏。';
    toast(message, 'info');
    return { restoredCount: restored.length, restored, autoHideCoveredFloors: false, message };
}

// TRANS-AM holds the summary lock until this write completes. Never wait
// for prepareAnalysis() or for the batch event inside this callback.
function followupSession(chatId, chat, bookName, legacy) {
    const ctx = getContext();
    if (!chatId || activeGraphChatId !== chatId || ctx?.chatId !== chatId || ctx.chat !== chat ||
        !getSettings().enabled || backfillJob || rubyBusy(chatId) || floorWrite || ownedLegacyBook(ctx) !== bookName) return false;
    const ta = detectTransAmPresence(ctx, globalThis);
    return ta.modules.haroFollowups === true && (legacy
        ? !ta.busy && getSettings().autoCommitments !== false
        : ta.busy && ta.modules.followupReview === true);
}

function storeFollowups(chatId, chat, active, collect) {
    return enqueueGraphWrite(chatId, async () => {
        if (!active()) return false;
        const settings = getSettings(), version = graph.graphVersion;
        const filter = currentStoryFilter(settings);
        const sources = followupSources(graph, chat, (raw, floor) =>
            canReadRealtimeReply(chat[floor], true) ? turnEvidence(raw, floor, filter).prose : '');
        const {items, legacy, batch} = collect(sources, filter);
        if (!legacy && !items.length) return true;
        const {staged, report} = stageFollowups(graph, items, sources, settings.autoCommitments !== false);
        const {applied, promises, threads} = report;
        if (legacy) {
            staged.followupImport = {...legacy, applied};
            staged.graphVersion++;
        }
        if (!legacy) traceFlow('review',chat.length-1,{facts:applied});
        if (applied || legacy) {
            if (!active() || graph.graphVersion !== version) return false;
            const data = staged.serialize({binaryEmbeddings:true});
            if (lastChatFloorStamps.length) data._floorStamps = lastChatFloorStamps.map(s => s.split('#',1)[0]);
            if (!await persistSerializedData(chatId, data)) return false;
            // A storage call may finish after cancellation. The queue still
            // owns the unchanged source graph until this task returns.
            if (!active() || graph.graphVersion !== version) {
                await persistCurrentGraph(chatId);
                return false;
            }
            graph.facts = staged.facts;
            graph.commitments = staged.commitments;
            graph.commitmentSeq = staged.commitmentSeq;
            graph.followupImport = staged.followupImport;
            graph.graphVersion = staged.graphVersion;
        }
        const total = legacy?.total ?? items.length;
        const duplicates = legacy?.duplicates ?? 0;
        const skipped = total - applied - duplicates;
        recordMemoryOp(chatId, {
            opType:'followup_review',
            title:legacy ? '三红旧未决事项核对' : '三红大总结 · 约定与伏笔查漏',
            summary:`核对 ${total} 条 · 约定更新 ${promises} 条 · 伏笔更新 ${threads} 条` +
                (duplicates ? ` · 已有或已结清 ${duplicates} 条` : '') +
                (skipped ? ` · 未采纳 ${skipped} 条` : '') + (legacy ? '。原书保留。' : ''),
            stats:{batch, total, promises, threads, duplicates, skipped}
        });
        return true;
    });
}

async function applyFollowupReview(request = {}) {
    const {chatId, bookName, batch, floors, items, isCurrent, signal} = request;
    const chat = getContext()?.chat;
    if (!chatId || !bookName || !batch || !Array.isArray(chat) || !Array.isArray(floors) ||
        !floors.length || !Array.isArray(items) || typeof isCurrent !== 'function') return false;
    const accepted = new Set(floors);
    const epoch = turnQueueEpoch;
    const live = () => {
        try {
            return !signal?.aborted && epoch === turnQueueEpoch && followupSession(chatId, chat, bookName, false) &&
                isCurrent() === true && floors.every(i => Number.isSafeInteger(i) && i >= 0 && chat[i] &&
                    rowData(chat[i]).mark?.batch === batch);
        } catch { return false; } // The preset may have been unloaded during storage.
    };
    try {
        if (!live()) return false;
        const ok = await storeFollowups(chatId, chat, live, () => ({
            batch, items:items.filter(item => accepted.has(item?.floor))
        }));
        if (ok && live()) {
            syncHaroBridgeState();
            refreshMemoryPanel();
            return true;
        }
    } catch (error) { log('大总结约定与伏笔核对失败', error?.message); }
    return false;
}

// Empty reads are cached only for the current session. Persist a receipt
// for a nonempty ledger so that replay cannot undo a manual correction.
const legacyChecks = new WeakMap();
async function checkLegacyFollowups() {
    const ctx = getContext(), chatId = ctx?.chatId, chat = ctx?.chat;
    if (!chatId || !chat?.length || !graph.facts.size || typeof ctx.loadWorldInfo !== 'function' ||
        getSettings().autoCommitments === false || !ctx.chatMetadata?.ta_big_summary_v1?.ownerChatId) return;
    const bookName = ownedLegacyBook(ctx);
    if (!bookName) return;
    const scope = followupScope(chatId, bookName);
    if (graph.followupImport?.scope === scope) return;
    const prior = legacyChecks.get(chat);
    if (prior?.scope === scope) return prior.job;
    const epoch = turnQueueEpoch;
    const active = () => epoch === turnQueueEpoch && followupSession(chatId, chat, bookName, true);
    if (turnBusy(chatId) || !active()) return;
    const entry = {scope};
    legacyChecks.set(chat, entry);
    entry.job = (async () => {
        try {
            const book = await boundedTurnWait(ctx.loadWorldInfo(bookName), 3500, turnController?.signal);
            if (!book || !active() || turnBusy(chatId)) return;
            const ok = await storeFollowups(chatId, chat, active, (sources, storyFilter) => {
                const result = legacyFollowups({graph, context:getContext(), bookName, book, storyFilter, ...sources});
                if (!result.eligible) return {items:[]};
                return {items:result.items, legacy:{scope,total:result.total,duplicates:result.duplicates}};
            });
            if (ok && active()) {
                entry.done = true;
                if (graph.followupImport?.scope === scope) {
                    syncHaroBridgeState();
                    refreshMemoryPanel();
                }
            }
        } catch (error) {
            if (error?.name !== 'AbortError') log('旧未决事项暂时无法核对', error?.message);
        } finally {
            if (!entry.done && legacyChecks.get(chat) === entry) legacyChecks.delete(chat);
        }
    })();
    await entry.job;
}

// The preset reads totals on panel refresh, never a second copy of the records.
const followupCounts = new WeakMap();
function followupOverview(chatId) {
    if (!chatId || chatId !== currentChatId() || chatId !== activeGraphChatId ||
        !getSettings().enabled || turnBusy(chatId) || failedTail(chatId)) return null;
    const atFloor = getContext().chat.length - 1;
    let cached = followupCounts.get(graph.facts);
    if (cached?.version !== graph.graphVersion || cached.chatId !== chatId || cached.atFloor !== atFloor) {
        const pending = graph.listCommitments({atFloor}).filter(c => ['open', 'progress', 'partial'].includes(c.status)).length;
        const threads = openGraphThreads(graph, atFloor).length;
        cached = { version:graph.graphVersion, chatId, atFloor, pending, threads };
        followupCounts.set(graph.facts, cached);
    }
    return { pending:cached.pending, threads:cached.threads };
}

// Handover is an author action. Share only source-verified common knowledge,
// never the unrestricted counts' underlying records or an individual view.
function publicFollowups(chatId) {
    const ctx = getContext();
    const settings = getSettings();
    if (!chatId || chatId !== currentChatId() || chatId !== activeGraphChatId ||
        !settings.enabled || turnBusy(chatId) || failedTail(chatId)) return '';
    const snapshot = analysisSnapshot({
        graph, context: ctx, activeChat: activeGraphChatId, enabled: true, busy: false, access: settings.analysisAccess
    }, { chatId, toIndex: ctx.chat.length - 1, perspective: 'public', writing: true, followupsOnly: true, maxChars: 1200 });
    return (snapshot?.writer?.rows || []).map(row =>
        '- ' + (row.kind === 'promise' ? '待兑现约定' : '伏笔') + ' · ' + row.text).join('\n');
}

function syncHaroBridgeState() {
    const ctx = getContext() || {};
    const s = getSettings();
    const taPresenceForBridge = detectTransAmPresence(ctx, globalThis);
    const hasSubApiForBuild = (s.summaryApi?.mode || 'tavern') !== 'tavern' && !buildConnectionPaused(s) && !s.pauseBackground;
    const realtimeBuildMode = ['hybrid', 'background', 'inline'].includes(s.realtimeBuildMode) ? s.realtimeBuildMode : 'hybrid';
    const inlineBuildEnabled = (s.enabled !== false) && !(realtimeBuildMode === 'background' && hasSubApiForBuild);
    const activeNpcCount = () => Array.from(graph.npcs.keys()).filter(id => !graph.isNpcArchived?.(id)).length;
    const status = {
        enabled: s.enabled !== false,
        realtimeBuildMode,
        inlineBuildEnabled,
        backgroundFallback: realtimeBuildMode === 'background' && !hasSubApiForBuild,
        busy: turnBusy(currentChatId()),
        chatId: currentChatId(),
        activeNpc: resolveActiveNpc(),
        analysisAccess: s.analysisAccess,
        factCount: graph.facts.size,
        npcCount: activeNpcCount(),
        archivedNpcCount: graph.archivedNpcs?.size || 0,
        coveredFloorCount: graph.coveredFloors.size,
        pendingSync: pendingTransamSync?.chatId === currentChatId() ? pendingTransamSync : null,
        // 第二轮#20: 仅在检测到三红时统计阻塞楼层
        blockingHiddenCount: (taPresenceForBridge.detected && !taPresenceForBridge.patched) ? findHaroHiddenBlockingTransAm(ctx.chat).length : 0,
        invalidatedCount: invalidatedTransamBatches.filter(b => b.chatId === currentChatId()).length
    };
    publishHaroBridge({
        ...status,
        emitsEnabledChange: true,
        historyWindowOwner: s.transamWindowOwner === 'haro' ? 'haro' : 'auto',
        stageWriting(data, { chatId, resolve, report }) {
            if (!data || typeof data !== 'object' || !chatId || chatId !== currentChatId() ||
                chatId !== lastInterceptorSnapshot?.chatId || storyPlans.has(data) ||
                typeof resolve !== 'function' || typeof report !== 'function') return false;
            storyPlans.set(data, { chatId, snapshot: lastInterceptorSnapshot, resolve, report });
            return true;
        },
        flowVersion:s.enabled===false ? 0:2,
        beginLinkedStage,
        canRunBackground:()=>!getSettings().enabled || !backgroundSuspended(),
        canArchiveBatch(chatId, floors) {
            if (chatId!==activeGraphChatId || currentChatId()!==chatId || unsavedGraph===chatId ||
                !Array.isArray(floors) || !getSettings().enabled) return false;
            const ctx=getContext();
            return floors.every(floor=>{
                if (!Number.isInteger(floor) || !ctx.chat?.[floor]) return false;
                if (ctx.chat[floor].is_user) return true;
                const current=realtimeEventAt(graph,floor);
                if (!graph.isCoveredFloor(floor,ctx.chat[floor],ctx.chat) &&
                    !turnEvidence(rowData(ctx.chat[floor]).text,floor).prose) return false;
                return !pendingSilentTurn(ctx,floor) && !silentFailureMatches(ctx,failedSilentJobs.get(chatId+':'+floor),true) &&
                    !current?.reviewPending && !current?.partialDelta && !current?.incompleteExtraction;
            });
        },
        prepareAnalysis,
        isBusy: () => turnBusy(currentChatId()),
        hasSettledReply,
        followupOverview,
        publicFollowups,
        applyFollowupReview,
        getAnalysisSnapshot(request) {
            const settings = getSettings();
            // Synchronous consumers must never receive a half-shifted graph.
            if (turnBusy(request?.chatId) || failedTail(request?.chatId) || (request?.chatId === activeGraphChatId &&
                (reconcileFloors(getContext()) || browsingOpening(getContext()?.chat)))) return null;
            return analysisSnapshot({
                graph, context: getContext(), activeChat: activeGraphChatId, enabled: settings.enabled !== false,
                busy: Boolean(backfillJob), access: settings.analysisAccess, speaker: resolveActiveNpc(),
            }, request);
        },
        historySummary,
        sceneHistorySummary,
        recentNarrativeRows,
        status: () => ({ ...status, busy: turnBusy(currentChatId()), chatId: currentChatId(),
            factCount:graph.facts.size, npcCount:activeNpcCount(), archivedNpcCount:graph.archivedNpcs?.size || 0, coveredFloorCount:graph.coveredFloors.size }),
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
// A connected preset can own trimming without having an active recent window.
// Read live settings even with no chat, but never promise protection from a
// version string, saved chat mark or configured size alone.
function historyInspector(presence, chat, settings) {
    const live = Boolean(presence.live);
    const haroOwns = settings.enabled !== false && settings.transamWindowOwner === 'haro';
    const scriptReady = typeof presence.recentWindowStart === 'function';
    const direct = typeof presence.bridge?.openHistorySettings === 'function';
    return {
        detected: presence.detected, live, patched: presence.patched,
        kernelDetected: presence.kernelDetected, kernel: presence.kernel,
        presetVersion: presence.presetVersion, activeTier: presence.activeTier,
        tierColor: presence.tierColor, mvuMode: presence.mvuMode || '',
        historyFloors: presence.historyFloors, historyFold: presence.historyFold,
        historyStepped: presence.historyStepped, historyUi: presence.historyUi,
        historyShowRecord: presence.historyShowRecord, scriptReady,
        canOpenHistory: direct || (live && typeof globalThis.__TA_REQUEST_VARIATION_V1__?.openPanel === 'function'),
        hasRows: Boolean(chat?.length),
        recentNarrative: settings.enabled !== false &&
            recentNarrativeStart(presence, chat, 'normal', settings) !== null,
        modules: presence.modules, busy: presence.busy,
        coordinated: live && !haroOwns
    };
}

// A roster refresh needs a count per actor, never all their sorted memories.
// The graph revision advances on mutations, branch restores and archive changes.
let rosterCounts;
function roleMemoryCounts(chatId) {
    const version = graph.graphVersion;
    if (rosterCounts?.chatId === chatId && rosterCounts.version === version &&
        rosterCounts.factCount === graph.facts.size && rosterCounts.npcCount === graph.npcs.size) {
        return rosterCounts.counts;
    }
    const counts = new Map();
    for (const [npcId, edges] of graph.knowledgeEdges) {
        let count = 0;
        for (const [factId, edge] of edges) {
            if (!edge || edge.forgotten) continue;
            if (graph._evidenceAt(npcId, factId)) count++;
        }
        counts.set(npcId, count);
    }
    const attribution = { world:0, review:0, ordinary:0, enabled:0 };
    for (const row of graph.listNarratorCandidates()) {
        attribution[row.kind]++;
        if (row.enabled) attribution.enabled++;
    }
    rosterCounts = { chatId, version, factCount: graph.facts.size, npcCount: graph.npcs.size, counts, attribution };
    return counts;
}

async function writeRelation(from, to, patch, stamp) {
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!from || !to || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
    bindCurrentPersona(ctx);
    const expected = stamp ?? relationStamp(ctx);
    return enqueueGraphWrite(chatId, async () => {
        const live = getContext();
        bindCurrentPersona(live);
        if (backfillJob || expected !== relationStamp(live) || (!graph.npcs.has(from) && from !== graph.activePersonaId)) return false;
        const resolved = graph.resolveRelationTarget(to);
        if (!resolved || (graph.personas.has(resolved) && resolved !== graph.activePersonaId)) return false;
        const floor = Math.max(0, (live.chat?.length || 0) - 1);
        const opts = {floor,source:'manual',recordRevision:true};
        const result = patch == null ? {changed:graph.removeNpcRelation(from,to,opts)}
            : graph.updateNpcRelation(from,to,patch,opts);
        if (!result.changed) return Boolean(result.npcId);
        await persistCurrentGraph(chatId);
        const label = id => graph.personas.has(id) ? graph.personaLabel(id) : id;
        recordMemoryOp(chatId, {opType:'relation',title:'主观关系 · '+label(from)+' → '+label(result.target || to),
            summary:patch == null ? '已删除单向关系' : [patch.stance,patch.trust,patch.note].filter(Boolean).join(' / ') || '已更新单向关系'});
        updateStatus();
        return true;
    });
}

// Reuse the same filtered snapshot for the pinned counter and the open profile.
// The host description is read live and never written to the graph.
let profileCache;
function currentPersonaProfile(persona) {
    if (profileCache?.persona !== persona || profileCache?.version !== graph.graphVersion) {
        profileCache = {persona, version:graph.graphVersion, data:personaDetails(graph, '', {specialOnly:true})};
    }
    return profileCache.data;
}

function buildInspectorState(legacyVectorCount) {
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
    const protagonist = bindCurrentPersona(ctx);
    const profile = protagonist ? currentPersonaProfile(protagonist) : null;
    const counts = roleMemoryCounts(cid);
    const attribution = rosterCounts.attribution;

    return {
        chatId: cid,
        graphVersion: graph.graphVersion,
        persona: profile ? {id:profile.id, name:profile.name,
            memoryCount:profile.memories.length + profile.commitments.length} : null,
        roleFloor: (rawChat?.length || 0) - 1,
        activeSpeaker: resolveActiveNpc(),
        workflow: {
            paused:getSettings().pauseBackground===true, pending:silentExtractJobs.size+deferredSilentJobs.size,
            phase:turnActivity?.chatId===cid?turnActivity.phase:'',
            revision:activeGraphRevision, saved:unsavedGraph===cid ? 'failed':storage.memoryOnly ? 'session':backendSyncStatus
        },
        silentFailures: [...failedSilentJobs.values()]
            .filter(job => silentFailureMatches(ctx, job) && !isSilentFailureResolvedByCoverage(job, graph, ctx))
            .map(({ floor, reason, due, attempt }) => ({ floor, reason, due, attempt })),
        excludedNpcs: [...graph.excludedNpcs.values()].map(n=>({id:n.id,name:n.name})),
        archivedNpcs: Array.from(graph.npcs.values())
            .filter(n => graph.isNpcArchived?.(n.id))
            .map(n => ({
                id: n.id,
                name: n.name || n.id,
                memoryCount: counts.get(n.id) || 0,
                aliases: n.aliases || []
            })),
        archivedNpcCount: graph.archivedNpcs?.size || 0,
        attribution,
        narratorCandidateCount: attribution.world + attribution.review + attribution.ordinary,
        npcs: Array.from(graph.npcs.values()).filter(n => !graph.isNpcArchived?.(n.id)).map(n => ({
            id: n.id,
            name: n.name,
            memoryCount: counts.get(n.id) || 0,
            hasAliasCandidates: Object.values(n.aliasCandidates || {}).some(c => c?.count || c?.floors?.length),
            // Candidate-only edits need not bump the retrieval graph revision.
            candidateRevision: n.aliasCandidates ? JSON.stringify(n.aliasCandidates) : '',
            aliases: n.aliases || [],
            abilities: n.abilities || []
        })),
        factCount: graph.facts.size,
        eventCount: graph.events.size,
        legacyVectorCount,
        coveredFloorCount: graph.coveredFloors.size,
        pluginHiddenCount: pluginHidden,
        totalHiddenCount: totalHidden,
        autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors),
        transam: {
            ...historyInspector(taPresence, rawChat, getSettings()),
            followupImport: graph.followupImport && graph.followupImport.scope === followupScope(cid, ownedLegacyBook(ctx))
                ? {...graph.followupImport} : null,
            book: summaryBook(ctx),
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
    graphThinkingPlan(config) { return graphThinkingPlan(config); },
    graphConnection() {
        const {mode, model, baseUrl, apiFormat} = getSettings().summaryApi;
        return {mode, model, baseUrl, apiFormat};
    },
    openTransamHistory() {
        const presence = detectTransAmPresence(getContext(), globalThis);
        if (!presence.live) return false;
        if (typeof presence.bridge?.openHistorySettings === 'function') {
            return presence.bridge.openHistorySettings();
        }
        // Older 1.5.0.9-haro presets only expose the general console.
        const consoleApi = globalThis.__TA_REQUEST_VARIATION_V1__;
        if (typeof consoleApi?.openPanel !== 'function') return false;
        consoleApi.openPanel();
        const tab = document.getElementById('ta-console-frontend-tab');
        tab?.click();
        if (tab) requestAnimationFrame(() => {
            const page = document.getElementById('ta-console-frontend-page');
            page?.querySelector('[data-ta-quick-key="historyFloors"]')?.closest('.ta-mod-row')?.scrollIntoView({block:'center'});
        });
        return true;
    },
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
        const skipSummary = hasChat ? lastBackfillDiagnostics?.summary || '' : '';
        // Count both kinds in one pass. Vector binding can change without a
        // graph revision, so keep this local to one panel snapshot.
        let vectorCount = 0, legacyVectorCount = 0, vectorMismatchCount = 0;
        if (hasChat) {
            for (const fact of graph.facts.values()) {
                if (!fact.embedding) continue;
                if (space && fact.embedding.length && fact.embeddingSpace === space) {
                    if (embedder.dimension && fact.embedding.length !== embedder.dimension) vectorMismatchCount++;
                    else vectorCount++;
                }
                if (!fact.embeddingSpace && fact.content?.trim().length >= 8) legacyVectorCount++;
            }
        }
        return {
            chatName: ctx?.chatId || '', hasChat, progress: memoryProgress,
            backfillRevision: [generationEpoch, graph.graphVersion, silentExtractJobs.size, deferredSilentJobs.size].join('/'),
            running: !!backfillJob, npcRepairTarget:backfillJob?.kind==='npcRepair'?backfillJob.npcId:'', mode: s.backfillMode, profiles,
            factCount: hasChat ? graph.facts.size : 0,
            vectorCount, vectorMismatchCount, vectorRevision:embedder.revision,
            summaryApi: { ...s.summaryApi }, analysisApi: { ...s.analysisApi }, vectorApi: { ...s.vectorApi },
            providerProfiles: (Array.isArray(s.providerProfiles) ? s.providerProfiles : []).map(({name,kind})=>({name,kind})),
            keyStatus: Object.fromEntries(['summary','analysis','vector'].map(kind=>{ const c=s[kind+'Api']; return [kind,c?.mode==='openai-compatible' ? (c.savedApiKey ? '已永久保存' : (getSessionApiKey(kind,c) ? '已保存（当前会话）' : (validVault(c.vault) ? '旧加密密钥，需解锁或重新输入' : '未保存密钥'))) : '由酒馆管理或未启用']; })),
            settings: { ...s },
            skipSummary,
            diagnostics: hasChat ? lastBackfillDiagnostics : null,
            summaryKey: s.summaryApi?.mode || 'tavern',
            analysisKey: s.analysisApi?.mode || 'inherit',
            vectorKey: s.vectorApi?.mode || 'disabled',
            transamSubApi: typeof readTransAmSummaryApiConfig === 'function' ? readTransAmSummaryApiConfig(globalThis) : null,
            recallJudge: (() => {
                const {config} = analysisProvider(s);
                const isTavernMain = config.mode === 'tavern';
                const autoJudgeNote = isTavernMain
                    ? (s.autoJudgeRecall ? '当前使用酒馆主模型，仅支持手动评分。自动评分请在记忆分析接口选择副模型。' : '')
                    : (lastAutoJudgeNote.includes('酒馆主模型') ? '' : lastAutoJudgeNote);
                return {
                    running: Boolean(recallJudgeJob),
                    progress: recallJudgeJob?.progress || '',
                    note: autoJudgeNote,
                    deferredCount: deferredAutoJudgeLogs.size,
                    modelLabel: judgeModelLabel(config),
                    isTavernMain,
                    autoEnabled: Boolean(s.autoJudgeRecall),
                    autoFeedbackEnabled: s.autoApplyJudgeFeedback !== false
                };
            })(),
            inspector: hasChat ? Object.assign(buildInspectorState(legacyVectorCount), { skipSummary }) : {
                chatId: '', activeSpeaker: '', npcs: [], factCount: 0, eventCount: 0, legacyVectorCount: 0,
                coveredFloorCount: 0, pluginHiddenCount: 0, totalHiddenCount: 0,
                autoHideCoveredFloors: Boolean(s.autoHideCoveredFloors),
                transam: {
                    ...historyInspector(detectTransAmPresence(ctx, globalThis), null, s),
                    book: '', blockingHiddenFloors: [], blockingHiddenNeedsAction: false,
                    pendingSync: null, invalidatedBatches: [], report: null
                },
                backendSyncStatus: 'idle', backendSyncBytes: 0, backendSyncError: '',
                probeStatus: lastProbeStatus,
                skipSummary
            }
        };
    },
    async saveConfig(patch = {}) {
        const s = getSettings();
        const wasAutoHide = Boolean(s.autoHideCoveredFloors);
        const allowed = ['enabled','pauseBackground', 'memorySort', 'autoCommitments', 'commitmentCooldown', 'maskAbsentHistory', 'debugLog', 'speakerMode', 'activeSpeaker', 'recentWindowSize', 'topK', 'vectorTimeoutMs', 'isolationMode', 'steppedWindow', 'maxPromptChars', 'backfillBatchTokens', 'hideUnresolvedLedger', 'transamWindowOwner', 'transamArchivePolicy', 'analysisAccess', 'mergeAbsentPlaceholders', 'autoHideFabWithTransam', 'autoHideCoveredFloors', 'showHaroFab', 'skipRefusedSources', 'autoJudgeRecall', 'autoApplyJudgeFeedback', 'realtimeBuildMode', 'autoSeedProfileFromLore', 'uiTheme', 'includeTags', 'includeRegex', 'excludeTags', 'excludeRegex', 'recallV2'];
        if (patch.enabled === false) pauseRealtimeBuild();
        if (patch.realtimeBuildMode === 'inline') abortSilentJobsForChat();
        if (patch.autoJudgeRecall === false) {
            clearDeferredAutoJudge();
        }
        for (const key of allowed) {
            if (patch[key] !== undefined) {
                if(key==='transamWindowOwner'&&!['auto','haro'].includes(patch[key]))continue;
                if (key === 'analysisAccess' && !['off', 'public', 'npc', 'director'].includes(patch[key])) continue;
                if(key==='transamArchivePolicy'&&!['compatible','annotated','strict'].includes(patch[key]))continue;
                if(key==='realtimeBuildMode'&&!['hybrid','background','inline'].includes(patch[key]))continue;
                if (key === 'memorySort' && !['frequent','rare','newest','oldest'].includes(patch[key])) continue;
                if(key==='uiTheme'&&!['auto','transam','haro-blue','haro-mint','sakura-glow','amber-gold','violet-nebula','cyan-mech','slate-minimal','paper-light'].includes(patch[key]))continue;
                if (key === 'autoCommitments' && typeof patch[key] !== 'boolean') continue;
                if (key === 'commitmentCooldown' && (!Number.isInteger(patch[key]) || patch[key]<0 || patch[key]>100)) continue;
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
                s[key] = key === 'topK'
                    ? normalizeTopK(patch[key])
                    : key === 'backfillBatchTokens'
                        ? normalizeBackfillBatchTokens(patch[key])
                        : key === 'vectorTimeoutMs'
                            ? normalizeVectorTimeoutMs(patch[key])
                            : patch[key];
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
            jQuery('#eg_show_haro').prop('checked', s.showHaroFab !== false);
            jQuery('#eg_debug').prop('checked', Boolean(s.debugLog));
            jQuery('#eg_speaker_mode').val(s.speakerMode);
            jQuery('#eg_speaker').val(s.activeSpeaker).prop('hidden', s.speakerMode !== 'manual');
            jQuery('#eg_topk').val(s.topK);
            syncSidebarAppearance(s);
        }
        if (!wasAutoHide && s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        updateStatus();
        return { ...s };
    },
    toggleBackground() {
        const s=getSettings();
        s.pauseBackground=!s.pauseBackground;
        saveSettingsDebounced();
        traceFlow(s.pauseBackground?'paused':'running',-1);
        syncHaroBridgeState();
        if (!s.pauseBackground) resumeRecovery();
        refreshMemoryPanel();
        return s.pauseBackground;
    },
    retrySilentFailures(onlyFloor=null) {
        const ctx = getContext();
        const s = getSettings();
        const canExtract = s.realtimeBuildMode !== 'inline' && (s.summaryApi?.mode || 'tavern') !== 'tavern';
        if (!s.enabled || (!canExtract && ![...failedSilentJobs.values()].some(job=>
            job.code==='saveFailed' && silentFailureMatches(ctx,job)))) {
            throw Error('请启用哈罗，配置副接口并选择混合或纯后台建图');
        }
        let count = 0;
        for (const [key, job] of [...failedSilentJobs]) {
            if (job.chatId !== activeGraphChatId || job.chatId !== ctx?.chatId) continue;
            if (onlyFloor!==null && job.floor!==onlyFloor) continue;
            const saveOnly=job.code==='saveFailed' && matchesTurn(realtimeEventAt(graph,job.floor),job);
            if (!saveOnly && !canExtract) continue;
            failedSilentJobs.delete(key);
            if (!silentFailureMatches(ctx, job)) continue;
            if (saveOnly) {
                count++;
                void enqueueGraphWrite(ctx.chatId,async()=>{
                    if (!silentFailureMatches(getContext(),job)) return;
                    activeWriteContext.floor=job.floor;
                    if (await persistCurrentGraph(job.chatId)) traceFlow('resumeSave',job.floor);
                }).catch(()=>recordSilentFailure(job,'本地图谱保存失败',null,{stage:'save'}));
                continue;
            }
            connectionHold=null;
            enqueueSilentTurnExtraction(job.chatId, job.floor, job.stamp, undefined, true);
            count++;
        }
        refreshMemoryPanel();
        return count;
    },
    async inspectTransam() {
        const ctx = getContext(), id = ctx?.chatId, name = summaryBook(ctx || {});
        if (!id || id !== activeGraphChatId) throw Error('当前聊天尚未载入');
        const taPresence = detectTransAmPresence(ctx, globalThis);
        const blockingHiddenFloors = taPresence.detected ? findHaroHiddenBlockingTransAm(ctx?.chat) : [];
        const audit = auditMemory(graph);
        const graphAudit = {
            totals: audit.totals,
            issues: audit.issues,
            conflicts: audit.conflicts,
            stateEvolutions: audit.stateEvolutions,
            duplicates: audit.duplicates
        };
        if (!name) {
            const baseReport = {
                book: '',
                noBook: true,
                detected: taPresence.detected,
                patched: taPresence.patched,
                kernel: taPresence.kernel,
                activeTier: taPresence.activeTier,
                presetVersion: taPresence.presetVersion,
                coordinated: transamWindowCoordinated(ctx),
                historyFloors: taPresence.historyFloors,
                blockingHiddenFloors,
                validSources: 0,
                units: 0,
                converted: 0,
                backfillConverted: 0,
                realtimeCovered: 0,
                pending: 0,
                gapFloors: [],
                emptyRealtimeFloors: [],
                stale: 0,
                stalePersonalRepair: 0,
                partial: 0,
                graphAudit,
                note: '当前聊天尚未生成或绑定三红总结书，已刷新三红基础联动状态与图谱健康摘要。'
            };
            transamReport = { ...baseReport, chatId: id };
            refreshMemoryPanel();
            return baseReport;
        }
        if (typeof ctx.loadWorldInfo !== 'function') {
            throw Error('当前酒馆环境不支持读取总结世界书');
        }
        const pendingSnapshot = pendingTransamSync?.chatId === id ? pendingTransamSync : null;
        const book = await ctx.loadWorldInfo(name);
        const liveCtx = getContext() || {};
        if (!book || currentChatId() !== id || summaryBook(liveCtx) !== name) {
            throw Error('总结书不可用或聊天已切换');
        }
        const report = inspectTransamArchive(liveCtx, name, book, graph, {
            haroFollowups: getSettings().enabled && detectTransAmPresence(liveCtx, globalThis).patched,
            requireKnowledge: true,
            storyFilter: currentStoryFilter(getSettings())
        });
        report.graphAudit = graphAudit;
        // P2 #7: 异步读完总结书后重新检查三红忙碌态，且仅在未到达更新提醒且该提醒对应批次确已被本次总结书核验时，才自动消掉提醒横幅与红点
        const postPresence = detectTransAmPresence(liveCtx, globalThis);
        report.kernel = postPresence.kernel;
        transamReport = { ...report, chatId: id };
        const verifiedBatches = Array.isArray(report.verifiedBatches) ? report.verifiedBatches : [];
        const snapshotBatchVerified = !pendingSnapshot?.batch || verifiedBatches.includes(pendingSnapshot.batch);
        if (
            pendingSnapshot &&
            pendingTransamSync === pendingSnapshot &&
            !postPresence.busy &&
            report.units > 0 && report.converted + report.noFactsUnits === report.units && !report.gapFloors?.length &&
            report.pending === 0 &&
            report.stale === 0 &&
            (report.partial || 0) === 0 &&
            snapshotBatchVerified
        ) {
            pendingTransamSync = null;
            syncHaroBridgeState();
            syncHaroFab();
        }
        refreshMemoryPanel();
        return report;
    },
    async syncTransam() {
        if(backfillJob)throw Error('请先停止当前记忆任务');
        const ctx = getContext();
        if(!summaryBook(ctx||{}))throw Error('未发现三红总结书');
        if (detectTransAmPresence(ctx, globalThis).busy) {
            const report = await wandActions.inspectTransam();
            return { ...report, syncOutcome: 'busy', syncCompleted: 0 };
        }
        const chatId = ctx.chatId;
        const book = summaryBook(ctx);
        const snapshot = pendingTransamSync?.chatId === chatId ? pendingTransamSync : null;
        const verified = report => report.units > 0 && report.converted + report.noFactsUnits === report.units && !report.gapFloors?.length &&
            !report.pending && !report.stale && !report.partial &&
            (!snapshot?.batch || report.verifiedBatches?.includes(snapshot.batch)) &&
            pendingTransamSync?.chatId !== chatId && !detectTransAmPresence(getContext(), globalThis).busy;
        const before = await wandActions.inspectTransam();
        if (!before.units || (!before.pending && !before.stale && !before.partial && !before.gapFloors?.length)) {
            const inputOnly = !before.units && before.inputOnlyUnits > 0 && !before.stale;
            const syncOutcome = inputOnly ? 'input_only' : !verified(before) ? 'unverified' :
                before.noFactsUnits ? 'no_new_facts' : 'already_covered';
            if (currentChatId() === chatId && !backfillJob && syncOutcome !== 'unverified') {
                lastBackfillDiagnostics = null;
                setMemoryProgress(inputOnly ? '归档仅含用户输入，无需单独回填' : '三红归档无需重复回填');
            }
            return { ...before, syncOutcome, syncCompleted: 0 };
        }
        const res = await startBackfill('transam_gaps');
        if (currentChatId() !== chatId || summaryBook(getContext()) !== book) {
            return { ...before, syncOutcome: 'aborted', syncCompleted: 0 };
        }
        const report = await wandActions.inspectTransam();
        const syncOutcome = res?.skippedBusy ? 'busy' : res?.aborted ? 'aborted'
            : res?.succeeded && verified(report) ? (res.completed > 0 ? 'synced' : report.noFactsUnits ? 'no_new_facts' : 'already_covered') : 'unverified';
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
    inspectPersona({specialOnly = false} = {}) {
        const ctx = getContext();
        const persona = bindCurrentPersona(ctx);
        if (!persona) return null;
        const desc = ctx.powerUserSettings?.persona_description ?? ctx.personaDescription;
        const description = typeof desc === 'string' ? desc : '';
        return specialOnly ? {...currentPersonaProfile(persona), description} : personaDetails(graph, description);
    },
    inspectRelations({asOf = null} = {}) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== activeGraphChatId) return null;
        bindCurrentPersona(ctx);
        return relationView(graph,{chatId:ctx.chatId, maxFloor:Math.max(0,(ctx.chat?.length || 0)-1),
            asOf, stamp:relationStamp(ctx)});
    },
    inspectMatrix(limit = 40, options = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) return null;
        const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        bindCurrentPersona(getContext());
        return graph.knowledgeView({chatId, maxFloor, asOf:options.asOf,
            log:options.asOf == null ? wandActions.getMatrixLogState?.() : null}).page(limit, options);
    },
    inspectKnowledge(npcId, factId, asOf = null) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId) return null;
        const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        bindCurrentPersona(getContext());
        return graph.knowledgeView({chatId, maxFloor, asOf,
            log:asOf == null ? wandActions.getMatrixLogState?.() : null}).inspect(npcId, factId);
    },
    inspectNpc(npcId, { forMemoryList = false } = {}) {
        const firstActiveNpc = Array.from(graph.npcs.keys()).find(id => !graph.isNpcArchived?.(id)) || graph.npcs.keys().next().value || '';
        const target = npcId || resolveActiveNpc() || firstActiveNpc;
        if (!target) return { npcId: '', name: '', aliases: [], abilities: [], items: [], unauthorizedSecretCount: 0 };
        const resolved = graph.resolveNpcId(target);
        const npcObj = graph.npcs.get(resolved);
        const edges = graph.knowledgeEdges.get(resolved) || new Map();
        const counts = graph.getRecallCounts(resolved);
        const items = [];
        for (const [fid, stored] of edges) {
            const fact = graph.facts.get(fid);
            if (!fact) continue;
            const event = graph.events.get(fact.eventId);
            const eligible = graph._evidenceAt(resolved, fid);
            const edge = eligible || stored;
            items.push({
                factId: fact.id,
                recallCount: counts.get(fid) || 0,
                shortId: fact.shortId || fact.id,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                storyTime: graph.normalizeStoryTime(fact.timestamp),
                repairSource: event?.npcRepair || null,
                status: !eligible && !stored.forgotten && !fact.authorRevoked?.includes(resolved)
                    ? 'invalid' : graph.knowledgeStatus(resolved, fact, edge),
                sourceStamp: event?.floorStamp || event?.backfill?.stamp || event?.npcRepair?.stamp,
                swipe: event?.swipe,
                content: fact.content,
                distortedContent: edge.distortedContent || null,
                isSecret: Boolean(fact.isSecret),
                isCore: Boolean(fact.isCore),
                entities: Array.isArray(fact.entities) ? [...fact.entities] : [],
                keywords: Array.isArray(fact.keywords) ? [...fact.keywords] : [],
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc || null,
                learnedAtMsg: edge.learnedAtMsg,
                conflictRumor: edge.conflictRumor || null
            });
        }
        // The list applies its own ordering after filtering. Only the full
        // inspector needs a count of secrets outside this person's evidence.
        let unauthorizedSecretCount;
        if (!forMemoryList) {
            unauthorizedSecretCount = 0;
            items.sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.learnedAtMsg - a.learnedAtMsg));
            for (const fact of graph.facts.values()) {
                if (!fact.isSecret || graph.isFactSourceDeleted(fact)) continue;
                const edge = graph._evidenceAt(resolved, fact.id);
                if (!edge || edge.forgotten || edge.distortedContent || edge.learnedAtMsg > fact.messageId) unauthorizedSecretCount++;
            }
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
            profile: typeof graph.getNpcProfile === 'function' ? graph.getNpcProfile(resolved) : null,
            relations: graph.activePersonaId ? currentRelations(graph,resolved) : graph.getNpcRelations?.(resolved) || [],
            roleStates: graph.roleStatesAt?.(resolved, Math.max(0, (getContext()?.chat?.length || 1) - 1), true) || [],
            threads: listNpcThreads(graph,resolved,Math.max(0,(getContext()?.chat?.length || 0)-1)),
            commitments: typeof graph.listCommitments === 'function' ? graph.listCommitments({ npcId: resolved }) : [],
            chapters: typeof graph.getNpcChapters === 'function' ? graph.getNpcChapters(resolved) : [],
            items,
            ...(!forMemoryList && { unauthorizedSecretCount })
        };
    },
    async consolidateNpcChapters(npcId, { useLlm = true, minFactsPerChapter = 20, keepRecentFloors = 30 } = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        const resolved = graph.resolveNpcId(npcId);
        if (!resolved || !graph.npcs.has(resolved)) throw Error('未找到指定角色');
        const ctx = getContext();
        const currentFloor = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : null;
        const candidates = planNpcChapterCandidates(graph, resolved, {
            minFactsPerChapter,
            keepRecentFloors,
            currentFloor
        });
        if (!candidates.length) {
            return {
                ok: true,
                npcId: resolved,
                createdCount: 0,
                totalChapters: graph.getNpcChapters(resolved).length,
                usedLlm: false,
                message: `「${resolved}」暂无需压缩的早期可见记忆（保留最近 ${keepRecentFloors} 楼，每章至少 ${minFactsPerChapter} 条）`
            };
        }

        const s = getSettings();
        const {kind, config:apiCfg} = analysisProvider(s);
        const canUseLlm = Boolean(useLlm && (apiCfg.mode || 'tavern') !== 'tavern');
        const builtEntries = [];
        let usedLlmCount = 0;

        for (const cand of candidates.slice(0, 6)) {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) break;
            // 快照本章节依赖的事实可见文本与获知楼层，用于写入前防竞态二次校验（修复 #4）
            const expectedSources = (cand.items || []).map(it => ({
                factId: it.factId,
                visibleText: it.visibleText,
                sourceType: it.sourceType,
                sourceNpc: it.sourceNpc,
                distorted: it.distorted,
                learnedAtMsg: it.learnedAtMsg
            }));
            let chapter = null;
            if (canUseLlm) {
                try {
                    const msgs = buildChapterConsolidationMessages(resolved, cand);
                    const chapSys = buildBackfillSystemPrompt(msgs[0].content, {
                        mode: apiCfg.mode || 'tavern',
                        customSystemPrefix: apiCfg.customSystemPrefix || ''
                    });
                    const raw = await traceApiCall('阶段结晶',ctx,diagnostics=>generateSummary(apiCfg, {
                        kind,
                        systemPrompt: chapSys,
                        prompt: msgs[1].content,
                        diagnostics,
                        responseLength: 512,
                        timeoutMs: 60000
                    }, ctx));
                    chapter = parseChapterConsolidationResponse(raw, cand);
                    if (chapter) usedLlmCount++;
                } catch (err) {
                    log('阶段结晶 LLM 失败，降级本地启发式凝聚:', err?.message || err);
                }
            }
            if (!chapter) chapter = heuristicConsolidateChapter(resolved, cand);
            if (chapter) builtEntries.push({ chapter, expectedSources });
        }

        if (!builtEntries.length) {
            return { ok: false, npcId: resolved, createdCount: 0, totalChapters: graph.getNpcChapters(resolved).length, usedLlm: false };
        }

        let committedCount = 0;
        let skippedStaleCount = 0;
        await enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId || !graph.npcs.has(resolved)) return;
            const liveEdges = graph.knowledgeEdges.get(resolved);
            for (const { chapter, expectedSources } of builtEntries) {
                const stillValid = Boolean(liveEdges) && expectedSources.every(src => {
                    const liveFact = graph.facts.get(src.factId);
                    if (!liveFact || graph.isFactSourceDeleted(liveFact)) return false;
                    const liveEdge = graph._evidenceAt(resolved, src.factId);
                    if (!liveEdge || liveEdge.forgotten) return false;
                    const liveText = String(liveEdge.distortedContent || liveFact.content || '').replace(/\s+/g, ' ').trim().slice(0, 200);
                    const liveLearned = Number.isInteger(liveEdge.learnedAtMsg) ? liveEdge.learnedAtMsg : (Number.isInteger(liveFact.messageId) ? liveFact.messageId : 0);
                    return liveText === src.visibleText && liveLearned === src.learnedAtMsg &&
                        (liveEdge.sourceType || 'WITNESS') === src.sourceType && (liveEdge.sourceNpc || null) === src.sourceNpc &&
                        Boolean(liveEdge.distortedContent) === src.distorted;
                });
                if (!stillValid) {
                    skippedStaleCount++;
                    continue;
                }
                graph.upsertNpcChapter(resolved, chapter);
                committedCount++;
            }
            if (committedCount > 0) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'chapter',
                    title: `主观阶段结晶 · ${resolved}`,
                    summary: `新凝聚 ${committedCount} 个阶段章节（${usedLlmCount > 0 ? `AI 选取原文 ${usedLlmCount}` : '本地凝聚'}${skippedStaleCount ? ` · 跳过已变更来源 ${skippedStaleCount} 章` : ''}）`,
                    stats: { npcId: resolved, createdCount: committedCount, skippedStaleCount, usedLlmCount }
                });
                updateStatus();
            }
        });
        return {
            ok: committedCount > 0,
            npcId: resolved,
            createdCount: committedCount,
            skippedStaleCount,
            totalChapters: graph.getNpcChapters(resolved).length,
            usedLlm: usedLlmCount > 0
        };
    },
    async deleteNpcChapter(npcId, chapterId) {
        const chatId = currentChatId();
        if (!npcId || !chapterId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.deleteNpcChapter(npcId, chapterId);
            if (ok) {
                await persistCurrentGraph(chatId);
                updateStatus();
            }
            return ok;
        });
    },
    async saveNpcRelation(fromNpc, targetName, patch = {}, stamp = null) {
        return writeRelation(fromNpc,targetName,patch,stamp);
    },
    async deleteNpcRelation(fromNpc, targetName, stamp = null) {
        return writeRelation(fromNpc,targetName,null,stamp);
    },
    async saveRoleState(npcId, patch = {}) {
        const ctx = getContext();
        const chatId = currentChatId();
        const floor = (ctx?.chat?.length || 0) - 1;
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob || floor < 0) return false;
        const stamp = floorStamp(ctx.chat[floor]);
        const swipe = ctx.chat[floor].swipe_id ?? 0;
        return enqueueGraphWrite(chatId, async () => {
            const live = getContext();
            if (backfillJob || chatId !== currentChatId() || chatId !== activeGraphChatId ||
                live?.chat?.length !== floor + 1 || floorStamp(live.chat[floor]) !== stamp ||
                (live.chat[floor].swipe_id ?? 0) !== swipe || !graph.npcs.has(npcId)) return false;
            const ok = graph.updateRoleState(npcId, patch, { floor });
            if (!ok) return false;
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType:'npc_profile', floor,
                title: (patch.action === 'resolve' ? '结束心境 · ' : '更新心境 · ') + npcId });
            updateStatus();
            return true;
        });
    },
    commitmentStamp() { return relationStamp(getContext()); },
    listCommitments(opts = {}) {
        return typeof graph.listCommitments === 'function' ? graph.listCommitments(opts) : [];
    },
    async addCommitment(opts = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const floor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : 0;
            const added = graph.addCommitment({...opts, createdAtMsg:floor, source:'manual',
                createdStoryTime:graph.calendarAt(floor,usesTransAmCalendar())});
            if (!added) throw Error('请填写约定内容并指定至少一位知情角色');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, {
                opType: 'commitment',
                floor,
                title: `新增约定/伏笔 · ${added.knowers.map(id=>graph.personas?.has(id)?graph.personaLabel(id):id).join('、')}`,
                summary: added.content.slice(0, 70)
            });
            updateStatus();
            return added;
        });
    },
    async resolveCommitment(commitmentId, status = 'fulfilled', patch = {}, npcId = '') {
        const chatId = currentChatId();
        if (!commitmentId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const floor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : null;
            const own = graph.listCommitments({npcId,atFloor:floor}).find(c=>c.id===commitmentId);
            if (!own || (npcId?.startsWith('@user:') && npcId !== graph.activePersonaId)) return false;
            const update = {...patch};
            if (update.triggerTime !== undefined && update.triggerTime !== own.triggerTime) {
                update.createdStoryTime = graph.calendarAt(floor,usesTransAmCalendar());
            }
            const ok = graph.resolveCommitment(commitmentId, {
                status,floor,knowers:npcId ? [npcId] : null,patch:update,source:'manual'
            });
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'commitment',
                    floor,
                    title: ({cancelled:'约定已作废',fulfilled:'约定已兑现',breached:'已失约',
                        partial:'约定部分履行',progress:'约定进行中'})[status] || '更新约定',
                    summary: graph.commitments.get(commitmentId)?.content?.slice(0, 70) || commitmentId
                });
                updateStatus();
            }
            return ok;
        });
    },
    async applyJudgeFeedbackForLog(logId) {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) throw Error('当前聊天尚未载入');
        const entry = memoryLogStore.getEntry(cid, logId);
        if (!entry || entry.kind !== 'recall') throw Error('未找到对应的召回日志条目');
        return applyFeedbackFromRecallEntry(cid, entry, { source: 'manual' });
    },
    async clearEdgeFeedback(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.clearEdgeFeedback(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                updateStatus();
            }
            return ok;
        });
    },
    async runRecallPlayground(opts = {}) {
        const cid = currentChatId();
        if (!cid || cid !== activeGraphChatId) throw Error('当前聊天图谱尚未载入');
        const ctx = getContext();
        const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const s = getSettings();
        const queryText = String(opts.queryText || '').trim();
        const currentLocation = String(opts.currentLocation || '').trim() || inferLatestSceneLocation(rawChat, rawChat.length);
        const topK = normalizeTopK(Number(opts.topK) || s.topK);
        const maxPromptChars = Math.max(400, Math.min(20000, Number(opts.maxPromptChars) || Number(s.maxPromptChars) || 3200));
        const recallOpts = {...s.recallV2, autoCommitments:s.autoCommitments, commitmentCooldown:s.commitmentCooldown};
        const isSceneMode = Boolean(opts.isSceneMode);
        const t0 = nowMs();

        if (isSceneMode) {
            const manual = Array.isArray(opts.sceneNpcs) && opts.sceneNpcs.length;
            const observed = manual ? opts.sceneNpcs.map(n => graph.resolveNpcId(n)).filter(n => n && graph.npcs.has(n) && !graph.isNpcArchived?.(n))
                : resolveLatestObservedPresence(rawChat, rawChat.length);
            const pick = resolveSceneNpcs(rawChat, { maxFloor: rawChat.length, queryText, turnText: queryText, observedPresent: observed });
            const requested = manual ? observed : pick.sceneNpcs;
            const focusNpcs = pick.focusNpcs.filter(id => requested.includes(id));
            const outDetails = [];
            const outMerged = [];
            const outInjected = new Map();
            const wokenCommitments = [];
            const prompt = await graph.buildSceneEpistemicPrompt(requested, rawChat.length, queryText, {
                presetCalendar: usesTransAmCalendar(),
                topK,
                maxPromptChars,
                recallOptions: recallOpts,
                presentNpcs: observed,
                focusNpcs,
                currentLocation,
                outInjectedByNpc: outInjected,
                outCommitmentReminders:wokenCommitments,
                outRecallDetails: outDetails,
                outSceneMerged: outMerged
            });
            return {
                ok: true,
                isSceneMode: true,
                sceneNpcs: requested,
                focusNpcs,
                currentLocation,
                prompt,
                items: outMerged.map(recallDisplayItem),
                wokenCommitments,
                elapsedMs: Math.round(Math.max(0, nowMs() - t0))
            };
        }

        const firstActiveNpc = Array.from(graph.npcs.keys()).find(id => !graph.isNpcArchived?.(id)) || '';
        const rawSpeaker = String(opts.speaker || '').trim() || resolveActiveNpc() || firstActiveNpc;
        const resolvedNpc = graph.resolveNpcId(rawSpeaker);
        if (!resolvedNpc || !graph.npcs.has(resolvedNpc) || graph.isNpcArchived?.(resolvedNpc)) {
            throw Error('请先选择有效的活跃测试角色');
        }
        const presentNpcs = Array.isArray(opts.presentNpcs) && opts.presentNpcs.length
            ? opts.presentNpcs.map(n => graph.resolveNpcId(n)).filter(n => n && !graph.isNpcArchived?.(n))
            : resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, rawChat.length);
        const meta = {};
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText,
            currentMsgId: rawChat.length,
            topK,
            queryContext: { presentNpcs },
            recallOptions: recallOpts,
            outMeta: meta
        });
        const emitted = [];
        const wokenCommitments = [];
        const prompt = graph.buildEpistemicPrompt({
            outCommitmentReminders:wokenCommitments,
            npcId: resolvedNpc,
            activeFacts: res.activeFacts,
            coreFacts: res.coreFacts,
            historicalFacts: res.historicalFacts,
            maxPromptChars,
            recallOptions: recallOpts,
            outEmittedFacts: emitted,
            presetCalendar: usesTransAmCalendar(),
            queryText,
            queryContext: { presentNpcs, queryText, currentLocation, currentMsgId: rawChat.length }
        });
        const emittedSet = new Set(emitted.map(f => f.factId));
        const items = (res.activeFacts || []).map(it => ({ ...it, npcId: resolvedNpc, emitted: emittedSet.has(it.factId) }));
        return {
            ok: true,
            isSceneMode: false,
            speaker: resolvedNpc,
            currentLocation,
            prompt,
            items: items.map(recallDisplayItem),
            runnerUpCandidates: meta.runnerUpCandidates || [],
            wokenCommitments,
            relations: graph.activePersonaId ? currentRelations(graph,resolvedNpc) : graph.getNpcRelations(resolvedNpc),
            profile: graph.getNpcProfile(resolvedNpc),
            elapsedMs: Math.round(Math.max(0, nowMs() - t0))
        };
    },
    inspectNpcProfileHistory(npcId) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== activeGraphChatId || !graph.npcs.has(npcId)) return null;
        const floor = Math.max(0, (ctx.chat?.length || 0) - 1);
        const row = ctx.chat?.[floor];
        return {
            ...graph.getNpcProfileHistory(npcId),
            floor, chatId: ctx.chatId, stamp: floorIdentity(row), swipe: row?.swipe_id ?? 0
        };
    },
    async saveNpcProfile(npcId, profilePatch = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        const { __profileEdit: edit, ...fields } = profilePatch;
        if (edit && (edit.chatId !== chatId || edit.npcId !== npcId)) return false;
        const allHistory = edit?.scope === 'all';
        const floor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        return enqueueGraphWrite(chatId, async () => {
            if (backfillJob || !graph.npcs.has(npcId)) return false;
            const chat = getContext()?.chat;
            const row = chat?.[floor];
            if (!allHistory && (Math.max(0, (chat?.length || 0) - 1) !== floor || (edit && (
                edit.floor !== floor || edit.stamp !== floorIdentity(row) || edit.swipe !== (row?.swipe_id ?? 0)
            )))) return false;
            const current = graph.getNpcProfile(npcId);
            if (edit && Object.keys(fields).some(key => current[key] !== edit.before?.[key])) return false;
            const res = graph.updateNpcProfile(npcId, fields, {
                floor: allHistory ? null : floor,
                source: 'manual',
                recordRevision: !allHistory
            });
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'npc_profile',
                    title: `编辑角色档案 · ${res.npcId}`,
                    summary: allHistory ? '修正全部历史中的指定字段' : `从第 ${floor} 楼起生效`
                });
                updateStatus();
            }
            return Boolean(res?.npcId);
        });
    },
    async allowProfileUpdate(id,key) {
        const cid=currentChatId();
        return enqueueGraphWrite(cid,async()=>{
            const profile=graph.npcs.get(id)?.profile;
            if (!profile || !graph.getNpcProfile(id).protectedFields.includes(key)) return false;
            (profile.allowUpdates ??= []).push(key);
            profile.loreSeeded=false;
            profile.loreStatus='waiting';
            graph.graphVersion++;
            return persistCurrentGraph(cid);
        });
    },
    async seedNpcProfileFromLore(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并结束正在运行的记忆任务');
        }
        const ctx = getContext();
        const floorIndex = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : 0;
        return syncNpcProfileFromLore(chatId, npcId, { floorIndex, force: true });
    },
    async updateFact(factId, patch = {}) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            const original = fact?.content;
            const ok = graph.updateFact(factId, patch);
            if (ok) {
                if (fact) fact.authorOriginalContent ??= original;
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'fact_edit',
                    title: `精修记忆 · ${factId}`,
                    summary: typeof patch.content === 'string' ? patch.content.slice(0, 60) : '已更新秘密标记或时间'
                });
                updateStatus();
            }
            return ok;
        });
    },
    async toggleFactCore(factId, isCore) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return { ok: false, isCore: false };
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            if (!fact) return { ok: false, isCore: false };
            const nextCore = isCore === undefined ? !fact.isCore : Boolean(isCore);
            const ok = graph.setFactCore(fact.id, nextCore);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'fact_core',
                    title: `${nextCore ? '标为核心记忆' : '取消核心记忆'} · ${fact.shortId || fact.id}`,
                    summary: String(fact.content || '').slice(0, 60)
                });
                updateStatus();
            }
            return { ok, factId: fact.id, isCore: ok ? nextCore : Boolean(fact.isCore) };
        });
    },
    async editFactAndNpcEdge(factId, npcId, patch = {}) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== activeGraphChatId || backfillJob) return { ok: false, changed: false };
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            const original = fact?.content;
            const res = graph.editFactAndNpcEdge(factId, npcId, patch);
            if (res?.changed) {
                if (fact) fact.authorOriginalContent ??= original;
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'fact_edit',
                    title: `精修记忆 · ${factId}`,
                    summary: typeof patch.content === 'string' ? patch.content.slice(0, 60) : '已更新事实与角色认知边'
                });
                updateStatus();
            }
            return res;
        });
    },
    async addManualFact(opts = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const defaultFloor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : 0;
            const res = graph.addManualFact({ messageId: defaultFloor, ...opts });
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, {
                opType: 'fact_add',
                floor: Number.isInteger(Number(opts.messageId)) ? Number(opts.messageId) : defaultFloor,
                title: `手动添加记忆 · ${res.shortId}`,
                summary: String(opts.content || '').slice(0, 60)
            });
            updateStatus();
            return res;
        });
    },
    async grantManualKnowledge(npcId, factId, opts = {}) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.grantManualKnowledge(npcId, factId, opts);
            if (ok) {
                const date = opts.learnedAtMsg != null && opts.learnedAtMsg !== ''
                    ? Number(opts.learnedAtMsg) : graph.knowledgeAt(npcId, factId)?.learnedAtMsg;
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'tell',
                    floor: Number.isInteger(date) ? date : null,
                    title: `手动授予知情 · ${npcId}`,
                    summary: `已为「${npcId}」设置知情权限（${opts.sourceType || 'WITNESS'}）`
                });
                updateStatus();
            }
            return ok;
        });
    },
    beliefsFor(npcId, factId, maxFloor = Infinity) {
        return activeGraphChatId && currentChatId() === activeGraphChatId
            ? graph.beliefsFor(npcId, factId, maxFloor) : [];
    },
    async setBelief(npcId, factId, { targetNpcId, stance, evidence, observedAtMsg } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) return false;
        const floor = observedAtMsg ?? (getContext()?.chat?.length ?? 0) - 1;
        const row = getContext()?.chat?.[floor];
        if (!row) return false;
        const stamp = floorStamp(row);
        const swipe = row.swipe_id ?? 0;
        return enqueueGraphWrite(chatId, async () => {
            const live = getContext()?.chat?.[floor];
            if (chatId !== currentChatId() || chatId !== activeGraphChatId || backfillJob ||
                !live || floorStamp(live) !== stamp || (live.swipe_id ?? 0) !== swipe) return false;
            const ok = graph.recordBelief({ npcId, factId, targetNpcId, stance, evidence, observedAtMsg: floor, source: 'manual' });
            if (!ok) return false;
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'belief', floor,
                title: stance === 'clear' ? '清除主观判断' : '更新主观判断', summary: npcId + ' → ' + targetNpcId });
            updateStatus();
            return true;
        });
    },
    async resolveAuditDuplicate(keepFactId, dropFactId) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const keep = graph.resolveFactRef(keepFactId);
            const drop = graph.resolveFactRef(dropFactId);
            const ok = graph.resolveAuditDuplicate(keepFactId, dropFactId);
            if (ok) {
                const origin = graph.events.get(drop.eventId);
                const owner = graph.events.get(keep.eventId);
                if (origin?.backfill && owner?.backfill && origin !== owner &&
                    JSON.stringify(origin.backfill.refs) === JSON.stringify(owner.backfill.refs)) {
                    graph.events.set(origin.id, shareBackfillFact(origin, keep.id));
                }
                if (keep.authorRevoked?.length || drop.authorRevoked?.length) {
                    keep.authorRevoked = [...new Set([...(keep.authorRevoked || []), ...(drop.authorRevoked || [])])];
                    for (const id of keep.authorRevoked) graph.revokeKnowledge(id, keep.id);
                }
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_delete', title: '体检去重合并', summary: `已合并重复记忆 ${dropFactId} → ${keepFactId}` });
                updateStatus();
            }
            return ok;
        });
    },
    async resolveAuditConflict(newerFactId, olderFactId) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.resolveAuditConflict(newerFactId, olderFactId);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检消解状态冲突', summary: `已将 ${newerFactId} 标记为覆盖 ${olderFactId} 的最新状态` });
                updateStatus();
            }
            return ok;
        });
    },
    async chainStateEvolution(factIds = []) {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) return { ok: false, changed: false, linkedCount: 0 };
        return enqueueGraphWrite(chatId, async () => {
            const res = graph.chainStateEvolution(factIds);
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检串链历史状态', summary: `已按楼层顺序串链 ${res.linkedCount} 处历史状态演进` });
                updateStatus();
            }
            return { ok: Boolean(res?.changed), ...res };
        });
    },
    async chainAllStateEvolutions() {
        const chatId = currentChatId();
        if (!chatId || chatId !== activeGraphChatId || backfillJob) return { ok: false, changed: false, linkedCount: 0 };
        return enqueueGraphWrite(chatId, async () => {
            // P2 #11: 使用无截断上限的全量演进分组，防止超过 100 组的老存档遗漏后续分组
            const audit = auditMemory(graph, { maxItems: Infinity });
            const groups = Array.isArray(audit?.stateEvolutions) ? audit.stateEvolutions : [];
            const res = graph.chainAllStateEvolutions(groups);
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检一键串链全部历史演进', summary: `已按时间顺序串链 ${groups.length} 组共 ${res.linkedCount} 处状态变更` });
                updateStatus();
            }
            return { ok: Boolean(res?.changed), groupCount: groups.length, ...res };
        });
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
    async archiveNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        return enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) throw Error('当前聊天已切换，归档已取消');
            const resolved = graph.archiveNpc(npcId);
            if (!resolved) throw Error('未找到可移入背景的角色');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_archive', title: `移入背景角色 · ${resolved}`, summary: `已将「${resolved}」移入背景区（保留历史与别名，可随时恢复）` });
            updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
    },
    async restoreNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== activeGraphChatId || backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        return enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || activeGraphChatId !== chatId) throw Error('当前聊天已切换，恢复已取消');
            const resolved = graph.restoreNpc(npcId);
            if (!resolved) throw Error('角色未在背景区或不存在');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_restore', title: `恢复活跃角色 · ${resolved}`, summary: `已将「${resolved}」恢复到活跃角色列表` });
            updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
    },
    listNarratorCandidates(chatId) {
        const cid = chatId || currentChatId();
        if (!cid || cid !== currentChatId() || cid !== activeGraphChatId) return [];
        return typeof graph.listNarratorCandidates === 'function' ? graph.listNarratorCandidates() : [];
    },
    async setNarratorBackground(chatId, factId, enabled, secretConfirmed = false) {
        const cid = chatId || currentChatId();
        if (!cid || cid !== currentChatId() || cid !== activeGraphChatId) throw Error('聊天已切换，请重新打开旁白背景');
        const saved = await enqueueGraphWrite(cid, async () => {
            if (backfillJob) throw Error('请等待当前回填完成');
            const fact = graph.resolveFactRef(factId);
            if (!fact) throw Error('这条事实已移除，请刷新列表');
            if (enabled && fact.isSecret && !secretConfirmed) {
                throw Error('请先确认将这条秘密用于旁白');
            }
            const next = graph.setNarratorBackground(fact.id, enabled, secretConfirmed);
            await persistCurrentGraph(cid);
            recordMemoryOp(cid, {
                opType: 'narrator_bg',
                title: next ? `设为旁白背景 · ${fact.shortId || fact.id}` : `取消旁白背景 · ${fact.shortId || fact.id}`,
                summary: String(fact.content || '').slice(0, 80)
            });
            updateStatus();
            return { ok: true, factId: fact.id, enabled: next };
        });
        if (!saved?.ok) throw Error('聊天已切换，请重新打开旁白背景');
        refreshMemoryPanel();
        return saved;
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
    mergeImpact(sourceNpcId, targetNpcId) {
        return graph.mergeImpact(sourceNpcId, targetNpcId);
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
    knowledgeImpact(npcId, factId) {
        return graph.knowledgeImpact(npcId, factId);
    },
    async revokeNpcFact(npcId, factId, { mode = 'correct' } = {}) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== activeGraphChatId || backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const targetFact = graph.resolveFactRef(factId);
            const floor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
            const ok = mode === 'forget'
                ? graph.forgetKnowledge(npcId, factId, floor)
                : mode === 'correct' && graph.revokeKnowledge(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: mode === 'forget' ? 'fact_forget' : 'fact_revoke',
                    floor: mode === 'forget' ? floor : (Number.isInteger(targetFact?.messageId) ? targetFact.messageId : null),
                    title: `${mode === 'forget' ? '角色忘却' : '更正知情'} · ${npcId}`,
                    summary: mode === 'forget'
                        ? `「${npcId}」从第 ${floor} 楼起忘记 ${targetFact?.shortId || factId}`
                        : `已撤销「${npcId}」对事实 ${targetFact?.shortId || factId} 的知情权限${targetFact?.content ? `：${targetFact.content}` : ''}`
                });
            }
            updateStatus();
            return ok;
        });
    },
    bindLegacyVectors,
    auditMemory() {
        if (!currentChatId() || currentChatId() !== activeGraphChatId) throw Error('当前聊天图谱尚未载入');
        return auditMemory(graph);
    },
    exportGraphFile({ includeEmbeddings = false } = {}) {
        const ctx = getContext() || {};
        const chatId = currentChatId() || 'epistemic-graph';
        const isGroup = Boolean(ctx.groupId);
        const groupObj = isGroup && Array.isArray(ctx.groups)
            ? ctx.groups.find(g => g && g.id === ctx.groupId)
            : null;
        const groupName = groupObj?.name || ctx.name2 || '';
        const charObj = !isGroup && Array.isArray(ctx.characters) && ctx.characterId != null
            ? ctx.characters[ctx.characterId]
            : null;
        const characterName = charObj?.name || ctx.name2 || '';
        const filename = typeof buildExportFilename === 'function'
            ? buildExportFilename({ chatId, characterName, groupName, isGroup })
            : `${chatId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`;
        return {
            filename,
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
            resetTurnQueue();
            abortSilentJobsForChat(chatId);
            interruptedTurns.clear();
            staleInline.clear();
            for (const [key,item] of failedSilentJobs) if (item.chatId===chatId) failedSilentJobs.delete(key);
            try { globalThis.localStorage?.removeItem(receiptKey(chatId)); } catch { /* storage restricted */ }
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
    onPanelStateChange: open => {
        syncHaroFab();
        if (open) void checkLegacyFollowups();
    },
    async saveApis({ summary, analysis, vector, onlyKind = null }) {
        if (backfillJob) throw Error('请在当前记忆任务结束后保存连接');
        const updates = {};
        const drafts = [];
        for (const [kind, draft] of [['summary', summary], ['analysis', analysis], ['vector', vector]]) {
            if (!draft || (onlyKind && onlyKind !== kind)) continue;
            const config = normalizeProviderConfig(kind, draft);
            // A caller may submit a copy of the current persisted config.
            // A clear, replacement or session-only request overrides its old key.
            if (draft?.apiKey !== undefined || draft?.rememberDirect === false || draft?.rememberVault) delete config.savedApiKey;
            updates[kind + 'Api'] = config;
            drafts.push([kind, config, { ...draft }]);
        }
        // Serialize API saves; a delayed host save must not roll back a newer edit.
        await enqueueProviderSave(async () => {
            const settings = getSettings();
            for (const [kind, config, draft] of drafts) {
                if (config.mode !== 'openai-compatible') continue;
                const previous = settings[kind + 'Api'];
                if (draft.rememberDirect === false && draft.apiKey === undefined && sameVaultBinding(previous, config) && previous.savedApiKey) {
                    draft.apiKey = previous.savedApiKey;
                }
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
            await saveProviderChanges(settings, updates, () => {
                for (const [kind, config, draft] of drafts) {
                    if (config.mode === 'openai-compatible') setSessionApiKey(kind, config, draft.apiKey);
                }
            });
        });
        if (summary && (!onlyKind || onlyKind==='summary')) resumeRecovery(true);
        syncHaroBridgeState();
        refreshMemoryPanel();
    },
    async unlockProviderKey(kind, passphrase) {
        if (!['summary','analysis','vector'].includes(kind)) throw Error('无效接口类型');
        const c = getSettings()[kind+'Api'];
        if (c?.mode !== 'openai-compatible') throw Error('请先保存自定义接口');
        const key = await decryptProviderKey(kind,c,c.vault,passphrase);
        if (getSettings()[kind+'Api'] !== c) throw Error('接口配置已变化，请重新选择要解锁的密钥。');
        setSessionApiKey(kind,c,key);
        if (kind==='summary') resumeRecovery(true);
        refreshMemoryPanel();
    },
    async manageProviderProfile(kind, action, name) {
        if (!['summary','analysis','vector'].includes(kind) || !['save','load','delete'].includes(action)) throw Error('无效配置操作');
        if (backfillJob) throw Error('记忆任务运行中，无法切换配置');
        name = String(name || '').trim().slice(0,80);
        if (!name) throw Error('请输入或选择配置名称');
        await enqueueProviderSave(async()=>{
            const s=getSettings();
            const list=Array.isArray(s.providerProfiles)?s.providerProfiles:[];
            const existing=list.find(p=>p.kind===kind&&p.name===name);
            const updates = {};
            if(action==='save') {
                const current=s[kind+'Api'];
                const config=normalizeProviderConfig(kind,current);
                if (config.mode !== 'openai-compatible') throw Error('仅自定义接口支持本地配置档');
                if(validVault(current.vault)) config.vault=current.vault;
                const rest=list.filter(p=>p.kind!==kind||p.name!==name);
                if(rest.length>=40) throw Error('最多保存 40 个配置档');
                updates.providerProfiles=[...rest,{kind,name,config}];
            } else {
                if(!existing) throw Error('配置档不存在');
                if(action==='delete') updates.providerProfiles=list.filter(p=>p!==existing);
                else {
                    const config=normalizeProviderConfig(kind,existing.config);
                    if(validVault(existing.config.vault)) config.vault=existing.config.vault;
                    updates[kind+'Api']=config;
                }
            }
            await saveProviderChanges(s, updates, () => {
                if (action === 'load') setSessionApiKey(kind, updates[kind+'Api'], null);
            });
        });
        syncHaroBridgeState();
        return wandActions.getState();
    },
    testApi(kind, draft) {
        const normalized = normalizeProviderConfig(kind, draft);
        const settings = getSettings();
        const {kind:account, config} = kind === 'analysis'
            ? analysisProvider(settings, normalized) : {kind, config:normalized};
        const saved = settings[account+'Api'];
        let key = account === kind ? draft.apiKey : undefined;
        if (key === undefined && sameVaultBinding(saved, config)) {
            key = getSessionApiKey(account, saved) || undefined;
            if (key === undefined && validVault(saved.vault)) throw Error('旧加密密钥尚未解锁：请重新填写 API Key 后测试，或先解锁旧密钥');
        }
        const ctx = getContext();
        if (kind === 'vector') return testProviderApi(kind, config, ctx, key);
        const label = kind === 'analysis' ? '记忆分析接口测试' : '建图与回填接口测试';
        return traceApiCall(label,ctx,diagnostics=>testProviderApi(account,config,ctx,key,diagnostics),null,true);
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
        return previewBackfillFloor(message, filter, idx);
    },
    getMatrixLogState(maxFloor = Infinity) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== activeGraphChatId) return null;
        return memoryLogStore?.getMatrixLogState?.(ctx.chatId, ctx.chat, logFloorStamp, graph, maxFloor) ?? null;
    },
    resolveLogMatrixCell(logId, npcId, factId) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== activeGraphChatId) return null;
        return memoryLogStore?.resolveLogMatrixCell?.(ctx.chatId, logId, npcId, factId, ctx.chat, logFloorStamp, graph) ?? null;
    },
    getLogSummary() {
        const cid = currentChatId();
        return cid && memoryLogStore ? memoryLogStore.getSummary(cid) : {};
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
            timeline: memoryLogStore.timeline?.(cid) || [],
            sessionOnly: memoryLogStore.hasVolatileLogs?.(cid),
            summary: memoryLogStore.getSummary(cid)
        };
    },
    clearLogs() {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) return false;
        const ok = memoryLogStore.clearChat(cid);
        clearDeferredAutoJudge();
        settledRecallLogIds.clear();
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
        await waitBeforeManualJudge();
        const cid = currentChatId();
        if (!cid) throw Error('请先打开聊天');
        if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const job = recallJudgeJob = { chatId: cid, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在 AI 评分…', isAuto: false };
        refreshMemoryPanel();
        try {
            return await runRecallJudgeSingle(cid, logId, { signal: controller?.signal, isAuto: false, ownedJob: job });
        } finally {
            if (recallJudgeJob === job) { recallJudgeJob = null; notifyTurnWaiters(); drainDeferredSilentJobs(); }
            refreshMemoryPanel();
            drainDeferredAutoJudge();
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
    previewBackfill,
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
          <button id="eg_open_history" class="menu_button" type="button">历史与角色知情</button>
        </div>
      </div>

      <details class="eg-dev-drawer">
        <summary>高级调试</summary>
        <div class="eg-dev-body">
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
              <select id="eg_backfill_mode" class="text_pole"><option value="gap">智能补缺（默认）</option><option value="book">仅世界书</option></select>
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

    $('#eg_enabled').on('change', function () {
        s.enabled = Boolean($(this).prop('checked'));
        if (!s.enabled) pauseRealtimeBuild();
        persistSettings();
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
    $('#eg_topk').on('change', function () {
        s.topK = normalizeTopK($(this).val());
        $(this).val(s.topK);
        persistSettings();
        refreshMemoryPanel();
    });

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
    $('#eg_open_history').on('click', () => launchCenter('settings'));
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
            const chatId = currentChatId();
            if (!chatId || chatId !== activeGraphChatId || backfillJob) return;
            const version = graph.graphVersion;
            if (!await askConfirmation(document.getElementById('eg_panel_root'),'清空本聊记忆？',
                '此操作会移除当前聊天的整个记忆图谱。建议先导出备份。','清空记忆')) return;
            if (chatId !== currentChatId() || activeGraphChatId !== chatId || graph.graphVersion !== version || backfillJob) {
                toast('聊天或记忆已变化，请重新核对。','warning');
                return;
            }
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
        const recallOpts = {...s.recallV2, autoCommitments:s.autoCommitments, commitmentCooldown:s.commitmentCooldown};
        const recentWindow = Math.max(4, Number(s.recentWindowSize) || 16);
        const rawCutoff = Math.max(0, history.length - recentWindow);
        const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        const previewVisibleFullFloors = computeVisibleFullFloors(history, floors, chat, cutoff, resolvedNpc, isSceneMode, s, graph);
        if (isSceneMode) {
            const query = buildCleanQuery(history, floors, '', true, currentStoryFilter(s));
            const observedPresent = resolveLatestObservedPresence(chat, chat.length);
            const { sceneNpcs, focusNpcs } = resolveSceneNpcs(chat, { maxFloor: chat.length, queryText: query, observedPresent });
            const previewInjected = new Map();
            const previewDetails = [];
            const previewMerged = [];
            const t0 = nowMs();
            const scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, chat.length, query, {
                turnText: currentQueryTurn(chat, query, chat.length),
                presetCalendar: usesTransAmCalendar(),
                topK: Number(s.topK) || 8,
                maxPromptChars: Number(s.maxPromptChars) || 3200,
                recallOptions: recallOpts,
                presentNpcs: observedPresent,
                focusNpcs,
                currentLocation: inferLatestSceneLocation(chat,chat.length-1),
                outInjectedByNpc: previewInjected,
                outRecallDetails: previewDetails,
                outSceneMerged: previewMerged,
                visibleFullFloors: previewVisibleFullFloors,
                fallbackToVisible: true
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
            queryContext: { presentNpcs, turnText: currentQueryTurn(chat, query, chat.length) },
            recallOptions: recallOpts,
            outMeta: previewMeta,
            visibleFullFloors: previewVisibleFullFloors,
            fallbackToVisible: true
        });
        const elapsedMs = Math.max(0, nowMs() - t0);
        const previewContext = { ...recallOpts, currentMsgId: Math.max(0, chat.length - 1), queryText: query,
            currentLocation:inferLatestSceneLocation(chat,chat.length-1),presentNpcs };
        if (!res.activeFacts.length && !res.historicalFacts.length && !graph.roleStateLines?.(resolvedNpc,previewContext)?.length &&
            !graph.getProactiveCommitmentsForNpc(resolvedNpc,previewContext).length) {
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
        const prompt = graph.buildEpistemicPrompt({ queryContext: previewContext, queryText: query, visibleFullFloors: previewVisibleFullFloors, presetCalendar: usesTransAmCalendar(), npcId: resolvedNpc, activeFacts: res.activeFacts, coreFacts: res.coreFacts, historicalFacts: res.historicalFacts, maxPromptChars: Number(s.maxPromptChars) || 3200, recallOptions: recallOpts, outEmittedFacts: emittedFacts });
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
                b.turnBoost ? '本轮提问+' + b.turnBoost : '',
                b.referenceBoost ? '近期指代+' + b.referenceBoost : '',
                b.mmrSelected ? 'MMR' : '',
                b.fromEpisode ? `段+${b.episodeBoost}` : '',
                b.anchorBoost ? '线索+' + b.anchorBoost : '',
                b.pathBoost ? ({episode:'相邻事件', entity:'共享实体', chain:'多跳关联'}[b.pathKind] + '+' + b.pathBoost) : '',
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
    const taSuffix = taPresence.live ? ` · 三红${taPresence.activeTier || ''}${taPresence.patched ? '联动' : '协调'}` : '';
    const tooltip = s.enabled === false
        ? '哈罗记忆库：已暂停（点击打开 / 拖拽贴边）'
        : (backfillJob
            ? `哈罗记忆库：${memoryProgress || '正在提取/同步…'}`
            : `哈罗记忆库：${graph.facts.size} 条记忆 · 历史裁剪标记 ${graph.coveredFloors.size} 楼 · 小幽灵 ${pluginHidden} 楼 · ${syncText}${taSuffix}`);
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
        ? `${graph.npcs.size} 位角色 · ${graph.facts.size} 条记忆 · 历史裁剪标记 ${graph.coveredFloors.size} 楼 · 小幽灵隐藏 ${pluginHidden} 楼`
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
        `NPC ${graph.npcs.size}　事件 ${graph.events.size}　事实 ${graph.facts.size}　认知边 ${edges}　历史裁剪标记 ${graph.coveredFloors.size} 楼　小幽灵隐藏 ${pluginHidden} 楼　后端：${syncLabel}`
    ];
    if (extra) detailLines.push(extra);
    $('#eg_status')
        .text(extra ? `${pillText} · ${extra}` : pillText)
        .attr('title', detailLines.join(' | '));
}

let sidebarChoices = null;
function syncSidebarAppearance(settings) {
    const sidebar = document.getElementById('eg_panel_root');
    if (!sidebar) return;
    sidebar.dataset.uiTheme = settings.uiTheme || 'auto';
    if (typeof syncHostTone === 'function') syncHostTone(sidebar);
    sidebarChoices?.refresh();
}
function mountPanel() {
    if (typeof jQuery === 'undefined') return false;
    if (document.getElementById('eg_panel_root')) return true;
    const target = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!target) return false;
    target.insertAdjacentHTML('beforeend', panelHtml());
    bindPanel();
    sidebarChoices?.destroy();
    if (typeof mountChoices === 'function') sidebarChoices = mountChoices(document.getElementById('eg_panel_root'));
    syncSidebarAppearance(getSettings());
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
        globalThis.addEventListener?.('transam:ruby-settled', ({detail}) => {
            if (detail?.chatId !== currentChatId()) return;
            drainDeferredSilentJobs();
            drainDeferredAutoJudge();
        });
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
                if (covCheck.inputOnly || covCheck.filteredOnly) return;
                if (covCheck.covered || covCheck.reviewed) {
                    const retained = covCheck.reviewed;
                    recordMemoryOp(cid, {
                        opType: 'transam_batch',
                        title: `三红大总结归档 · 批次 ${batchName || '?'}（${retained ? '已核验' : '已自动交接'}）`,
                        summary: retained ? `新增 ${count} 楼归档，含已确认无新增的内容，保留摘要，无需重复同步` :
                            `新增 ${count} 楼归档，哈罗实时图谱已全覆盖，出站自动滤除，无需重复同步`,
                        stats: { batch: batchName, count, autoCovered: !retained, noFactsCount: covCheck.noFactsFloors?.length || 0 }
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
                    ...covCheck,
                    at: Date.now()
                };
                const gaps = covCheck.gapFloors;
                const gapHint = gaps.length
                    ? `${gaps.length} 条回复待补（#${gaps.slice(0,6).join('、#')}${gaps.length > 6 ? '…' : ''}）`
                    : '';
                recordMemoryOp(cid, {
                    opType: 'transam_batch',
                    title: `三红大总结归档 · 批次 ${pendingTransamSync.batch || '?'}`,
                    summary: `新增 ${count} 条归档消息，${gapHint || '等待同步到哈罗图谱'}`,
                    stats: { batch: pendingTransamSync.batch, count: pendingTransamSync.count, gapCount: pendingTransamSync.gapFloors?.length || 0 }
                });
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
                toast(
                    gapHint
                        ? `三红新增归档，${gapHint}，可在哈罗记忆中心一键补缺`
                        : `三红新增 ${count} 条归档消息，可在哈罗记忆中心一键同步`,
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
                        summary: `因来源变化恢复 ${restoredFloors.length} 楼原文，标记 ${res.markedEvents} 个归档事件失效并停用召回`,
                        stats: { batch, restoredFloors: restoredFloors.length, markedEvents: res.markedEvents }
                    });
                    syncHaroBridgeState();
                    updateStatus();
                    toast(`三红第 ${batch || '?'} 批归档来源变化，已恢复 ${restoredFloors.length} 楼原文，对应记忆已停用`, 'warning');
                });
            },
            'transam:history-change': () => refreshMemoryPanel(),
            'transam:history-fold-change': () => refreshMemoryPanel(),
            'transam:tier-change': () => {
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
            },
            'transam:busy-change': () => {
                syncHaroBridgeState();
                refreshMemoryPanel();
                if (!detectTransAmPresence(getContext(), globalThis).busy) {
                    drainDeferredSilentJobs();
                    drainDeferredAutoJudge();
                }
            }
        }, globalThis);

        // Before SillyTavern filters is_system messages out of coreChat.
        if (event_types.GENERATION_AFTER_COMMANDS) {
            eventSource.on(event_types.GENERATION_AFTER_COMMANDS, releaseRecentGhosts);
        }
        if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
            eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, filterOutgoingArchive);
        }

        for (const type of new Set([event_types.PERSONA_CHANGED, event_types.PERSONA_RENAMED, event_types.PERSONA_UPDATED].filter(Boolean))) {
            eventSource.on(type, async () => {
                const chatId = currentChatId();
                if (!chatId || chatId !== activeGraphChatId) return;
                await enqueueGraphWrite(chatId,async () => {
                    const before = graph.graphVersion;
                    bindCurrentPersona(getContext(),true);
                    if (graph.graphVersion !== before) await persistCurrentGraph(chatId);
                    refreshMemoryPanel();
                });
            });
        }

        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, async () => {
                generationEpoch++;
                published = null;
                unsavedGraph = '';
                deferredOpeningChatId = '';
                resetTurnQueue();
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
                abortSilentJobsForChat();
                interruptedTurns.clear();
                staleInline.clear();
                settledRecallLogIds.clear();
                activeGraphChatId = '';
                profileCache = null;
                activeGraphRevision = 0;
                activeGraphUpdatedAt = 0;
                backendSyncStatus = 'idle';
                backendSyncBytes = 0;
                backendSyncError = '';
                lastProbeStatus = 'idle';
                transamReport=null;
                lastBackfillDiagnostics = null;
                pendingTransamSync = null;
                lastTokenBreakdown = null;
                lastInterceptorSnapshot = null;
                pendingRecallContext = null;
                floorSwipeMap.clear();
                lastChatFloorStamps = [];
                trackedFloors = [];
                floorWrite = null;
                setMemoryProgress('可开始或继续当前聊天的回填');
                clearGenerationPrompts();
                await writeQueue;
                await syncCurrentChatGraph();
            });
        }

        const trackHandler = handler => (...args) => watchTurnTask(currentChatId(), () => handler(...args));
        let receiveTurn;
        const finishGeneratedTurn = (name, index = null) => {
            const floor = resolvePendingRecallTarget(getContext(), pendingRecallContext, index, { requireChangedStamp:true });
            if (floor !== null && receiveTurn) return receiveTurn(floor);
            settlePendingRecallFallback(name, index);
            return persistFallbackRecall(pendingRecallContext);
        };
        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED,(type,options,dry)=>{
                if (dry || options?.quiet_prompt || !ASSISTANT_GENERATION_TYPES.has(type||'normal') || !getSettings().enabled) return;
                foregroundChat=currentChatId();
                if (foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(foregroundExpiry);
                foregroundExpiry=setTimeout(releaseForeground,300000);
                foregroundExpiry?.unref?.();
            });
        }
        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, () => {
                releaseForeground();
                regenerationSource = null;
                clearGenerationPrompts();
                return finishGeneratedTurn('generation_ended');
            });
        }
        if (event_types.CHARACTER_MESSAGE_RENDERED) {
            eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (messageIndex) => {
                if (!event_types.GENERATION_ENDED) return finishGeneratedTurn('character_message_rendered', messageIndex);
            });
        }
        if (event_types.GENERATION_STOPPED) {
            eventSource.on(event_types.GENERATION_STOPPED, () => {
                releaseForeground();
                const reason = '收到酒馆停止事件，宿主未提供发起方或具体原因。';
                const preparing = preparingGeneration;
                const stopped = pendingRecallContext || lastInterceptorSnapshot;
                if (preparing && preparing.chatId === currentChatId() && !browsingOpening(getContext()?.chat)) {
                    // Retire only the waiting writer. The graph queue must
                    // still be able to finish and serve a subsequent retry.
                    preparingGeneration = null;
                    generationEpoch++;
                    notifyTurnWaiters();
                    stopBeforeRecall(preparing, 'host', reason);
                } else if (stopped?.recallLogId && stopped.epoch === generationEpoch) {
                    traceFlow('stopped',stopped.trace?.floor,{},true);
                    memoryLogStore?.recordOutgoing?.(stopped.chatId, stopped.recallLogId, {
                        failed:true, unlessSettled:!pendingRecallContext, stats:generationStats(stopped.trace, 'host', reason)
                    });
                    refreshMemoryPanel();
                }
                regenerationSource = null;
                pendingRecallContext = null;
                clearGenerationPrompts();
            });
        }

        if (event_types.MESSAGE_RECEIVED) {
            ingestReply = async (ctx, messageIndex, capturedRecall, batch = null) => {
                const epoch = turnQueueEpoch;
                const reply = bindRecallReply(ctx,capturedRecall,messageIndex);
                try {
                    await ingestTurnGraph(ctx, messageIndex, capturedRecall, batch, reply);
                } finally {
                    if (epoch === turnQueueEpoch) finishRecallReply(capturedRecall);
                }
            };
            const ingestTurnGraph = async (ctx, messageIndex, capturedRecall, batch, reply) => {
                const opening = batch && messageIndex === 0;
                const chatId = ctx.chatId;
                const msg = ctx.chat[messageIndex];
                const messageText = rowData(msg).text;
                if (!messageText) return;
                captureGeneratedSwipe(capturedRecall, messageIndex, msg.swipe_id ?? 0);
                initFloorSwipeMap(ctx.chat);
                let needSilentFallback = false;
                let appearingUnseededNpcs = [];
                let refusedGrantObjects = [];
                let msgStamp = floorStamp(msg);
                let source = silentSource(ctx, messageIndex, true);
                if (source) Object.assign(source,bindTurnConfig(source));
                const filter = currentStoryFilter();
                const receipt = turnEvidence(messageText,messageIndex,filter);
                traceFlow('reply',messageIndex,{body:receipt.prose.length,input:ctx.chat[messageIndex-1]?.is_user ? ctx.chat[messageIndex-1].mes?.length : 0});
                if (!source) return;
                const failed=failedSilentJobs.get(chatId+':'+messageIndex);
                if (!capturedRecall && silentFailureMatches(ctx,failed,true)) {
                    traceFlow('duplicate',messageIndex);
                    return;
                }
                const canCommit = realtimeGuard(chatId, messageIndex, msgStamp, msg.swipe_id ?? 0, { filter, expectedProse: receipt.prose });
                const pending = pendingSilentTurn(ctx, messageIndex);
                if (!pending) forgetPendingTurn(messageIndex);
                failedSilentJobs.delete(`${chatId}:${messageIndex}`);
                await enqueueGraphWrite(chatId, async () => {
                    if (!canCommit()) {
                        if (currentChatId() === chatId && activeGraphChatId === chatId && getSettings().enabled) traceFlow('rejected', messageIndex);
                        return;
                    }
                    const liveCtx = getContext();
                    const liveRec = reconcileLiveTurnSource(liveCtx, source, { allowArchived: true, filter, expectedProse: receipt.prose });
                    if (liveRec.ok && liveRec.rebound) {
                        source = bindTurnConfig({ ...source, ...liveRec.live });
                        msgStamp = source.stamp;
                        traceFlow('rebound', messageIndex);
                    }
                    activeWriteContext.floor=messageIndex;
                    const markupReport = {};
                    let changed = archiveGeneratedSwipe(capturedRecall);
                    const prior = realtimeEventAt(graph, messageIndex);
                    if (opening) {
                        // Older versions could save a different greeting before
                        // play. Its calendar and archive must not follow a swipe.
                        if (graph.timeAnchor?.baseFloor === 0 && graph.timeAnchor.currentFloor === 0) graph.timeAnchor = null;
                        graph.ensureBaselineTimeAnchor(liveCtx?.chat || ctx.chat, usesTransAmCalendar());
                        const invalidated = graph.invalidateChangedSources(0, msgStamp);
                        changed ||= Boolean(invalidated.markedEvents || invalidated.releasedCoverage);
                    }
                    const continuing = capturedRecall?.triggerType === 'continue' && capturedRecall.expectedFloor === messageIndex;
                    // Some hosts replace the tail via MESSAGE_RECEIVED alone. Do not let a
                    // missing delta on that branch leave the discarded reply in memory.
                    if (pending || ((prior?.silent || prior?.independentReply) && matchesTurn(prior, source))) {
                        markupReport.hadDelta = true;
                    } else {
                        const stale = staleRevision(prior, msg, source, messageText);
                        if (stale) rejectInline(messageIndex, msg);
                        if (!opening && prior?.floorStamp && prior.floorStamp !== source.stamp) graph.invalidateChangedSources(messageIndex, source.stamp);
                        if (prior && (stale || (prior.swipe !== undefined && prior.swipe !== source.swipe) ||
                            (prior.floorStamp && prior.floorStamp !== source.stamp && !readTurnDeltas(messageText).parts.length))) {
                            graph.rollbackFloor(messageIndex,{keepVerifiedRecalls:continuing && prior.swipe === source.swipe});
                            changed = true;
                        }
                        changed = await parseAndApplyGraphMarkup(messageText, messageIndex, graph, {
                            canCommit, stamp: msgStamp, rawChat: liveCtx?.chat || ctx.chat, cardTitle: activeCardTitleForFilter(liveCtx || ctx),
                            keepVerifiedRecalls:continuing, report: markupReport
                        }) || changed;
                    }
                    if (!canCommit()) {
                        if (currentChatId() === chatId && activeGraphChatId === chatId && getSettings().enabled) traceFlow('rejected', messageIndex);
                        return;
                    }
                    recordMarkupReport(chatId, messageIndex, markupReport, '实时建图');
                    const liveSettings = getSettings();
                    // 修复 #12：按本楼实际登场参与者（participants）触发世界书建档，避免场外 trackedNpcs 提前建档或跳过已回填角色
                    appearingUnseededNpcs = collectUnseededParticipants(markupReport.participants, graph);
                    refusedGrantObjects = Array.isArray(markupReport.refusedGrantObjects) ? markupReport.refusedGrantObjects : [];
                    const hasSubApi = (liveSettings.summaryApi?.mode || 'tavern') !== 'tavern';
                    const bMode = ['hybrid', 'background', 'inline'].includes(liveSettings.realtimeBuildMode) ? liveSettings.realtimeBuildMode : 'hybrid';
                    // 修复 #7：若回复已含合法内联 <ta_graph_delta>（如三红输出），background 模式下也不再重复触发后台静默抽取
                    if (!msg.is_system && liveSettings.enabled && hasSubApi && !markupReport.hadDelta && (bMode === 'background' || bMode === 'hybrid')) {
                        needSilentFallback = stageSilentRecovery(source);
                        changed ||= needSilentFallback;
                    }
                    const noBody={invalid_rule_fallback:'rules',excluded_empty:'excluded',include_miss:'missing',
                        empty_after_default_strip:'emptyBody',compact_only:'compact'};
                    const code = pending ? 'duplicate' : markupReport.noNewFacts ? 'empty' :
                        !receipt.prose ? (noBody[receipt.status] || 'emptyBody') :
                        markupReport.hadDelta ? 'inline' : needSilentFallback ? (markupReport.reviewGaps?'partial':'pending') : 'unavailable';
                    traceFlow(code,messageIndex,reportCounts(markupReport),['missing','rules','unavailable','partial','emptyBody','compact'].includes(code));
                    // Codex #8/#9/#10/#11 修复：仅在哈罗开启、匹配生成回合预期楼层、使用正文提取规则（排除 <ta_choices>/侧栏），且发言人明确时记录 recallLog
                    if (liveSettings.enabled &&
                        capturedRecall &&
                        capturedRecall.chatId === chatId) {
                        const prose = reply?.prose ?? extractQueryFloorText(msg,currentStoryFilter(liveSettings),messageIndex).text;
                        const delivered = !memoryLogStore || capturedRecall.replyVerified;
                        if (reply?.bound && recordCompletedRecall(ctx,capturedRecall,messageIndex,delivered)) changed = true;
                        if (delivered && prose && capturedRecall.injectedFactsByNpc?.size && typeof graph.detectMentionedFactIds === 'function' && typeof graph.recordRecallUsage === 'function') {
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
                // Resolve ability-based refusals from the character book before
                // asking for missing evidence. Other profiles follow extraction.
                const postCtx = getContext();
                const postRec = reconcileLiveTurnSource(postCtx, source, { allowArchived: true, filter, expectedProse: receipt.prose });
                if (postRec.ok && postRec.rebound) {
                    source = bindTurnConfig({ ...source, ...postRec.live });
                    msgStamp = source.stamp;
                    traceFlow('rebound', messageIndex);
                } else if (postRec.reason === 'prose_changed' && needSilentFallback && postRec.live && !pending) {
                    source = bindTurnConfig({ ...source, ...postRec.live });
                    msgStamp = source.stamp;
                    traceFlow('rebound', messageIndex);
                }
                const seedFirst = refusedGrantObjects.length > 0;
                if (!msg.is_system && (seedFirst || !needSilentFallback) && appearingUnseededNpcs.length && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
                    const options = {expectedStamp:msgStamp, source, expectedProse:receipt.prose, filter, refusedGrants:refusedGrantObjects};
                    if (opening) batch.profiles.push({ids:appearingUnseededNpcs, options});
                    else enqueueNpcLoreProfileSync(chatId, appearingUnseededNpcs, messageIndex, options);
                }
                if (needSilentFallback) enqueueSilentTurnExtraction(chatId, messageIndex, msgStamp, source);
                if (batch && !opening) {
                    const openRec = reconcileLiveTurnSource(getContext(), batch.source, { allowArchived: true });
                    if (openRec.ok) {
                        for (const {ids,options} of batch.profiles) {
                            enqueueNpcLoreProfileSync(chatId, ids, 0, openRec.rebound
                                ? { ...options, expectedStamp: openRec.live.stamp, source: openRec.live }
                                : options);
                        }
                    }
                }
                if (!opening && postRec.ok) lastSettledReply = postRec.live;
            };
            if (event_types.MESSAGE_SENT) {
                eventSource.on(event_types.MESSAGE_SENT, index => {
                    const ctx = getContext();
                    if (!ctx?.chat?.[index]?.is_user || !getSettings().enabled || !awaitingOpeningReply(ctx.chat)) return;
                    deferredOpeningChatId = ctx.chatId;
                    if (preparingGeneration?.player !== ctx.chat[index]) {
                        preparingGeneration = startGenerationTrace(ctx, ctx.chat[index]);
                    }
                });
            }
            receiveTurn = trackHandler(async rawMessageIndex => {
                const messageIndex = Number(rawMessageIndex);
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId || !Number.isInteger(messageIndex) || messageIndex < 0) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (messageIndex > 0 && (deferredOpeningChatId === chatId || openingWork?.source.chatId === chatId) &&
                    !isOpeningResponse(initCtx.chat?.[messageIndex])) return;
                // Only a real reply can consume a pending generation receipt.
                clearGenerationPrompts();
                const matchedRecallFloor = resolvePendingRecallTarget(initCtx, pendingRecallContext, messageIndex);
                const capturedRecall = matchedRecallFloor !== null ? pendingRecallContext : null;
                if (capturedRecall) pendingRecallContext = null;
                if (activeGraphChatId !== chatId && !await ensureChatGraphSynced(chatId)) return;
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!getSettings().enabled || !canReadRealtimeReply(msg, true)) return;
                if (ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                const initialSource = silentSource(ctx, messageIndex, true);
                const removal = reconcileFloors(ctx);
                if (removal) await removal;
                if (currentChatId() !== chatId || activeGraphChatId !== chatId || !getSettings().enabled) return;
                const liveCtx = getContext();
                const liveMsg = liveCtx?.chat?.[messageIndex];
                if (liveMsg !== msg) {
                    const rec = reconcileLiveTurnSource(liveCtx, initialSource, { allowArchived: true });
                    if (!rec.ok) {
                        traceFlow('rejected', messageIndex);
                        return;
                    }
                    traceFlow('rebound', messageIndex);
                }
                if (updateOpeningReply(liveCtx, messageIndex, capturedRecall)) return;
                if (messageIndex > 0 && deferredOpeningChatId === chatId) {
                    if (!isOpeningResponse(liveMsg) || switchedOpening(capturedRecall?.trace, liveCtx.chat)) return;
                    const reply = silentSource(liveCtx, messageIndex, true);
                    if (!reply) return;
                    return ingestFirstReply(liveCtx, reply, capturedRecall);
                }
                await ingestReply(liveCtx, messageIndex, capturedRecall);
            });
            eventSource.on(event_types.MESSAGE_RECEIVED, (index,type)=>{
                if (type==='quiet' || type==='impersonate') return;
                const ctx=getContext();
                const floor=Number(index);
                if (floor>0 && !isOpeningResponse(ctx?.chat?.[floor])) return;
                if (floor>0) releaseForeground();
                // Tauri awaits this callback before rendering. Capture a small
                // crash-recovery receipt first and keep provider/storage waits
                // off its typed generation events. Untyped hosts may await us.
                if (!['normal','regenerate','continue','swipe'].includes(type) || !(floor>0) ||
                    !ctx?.chatId || !getSettings().enabled) return receiveTurn(index);
                const source=silentSource(ctx,floor,true);
                if (!source) return;
                const receipt=saveReceipt(ctx,source);
                void receiveTurn(index).then(()=>forgetReceipt(ctx,receipt),()=>{
                    if (silentFailureMatches(getContext(),source)) recordSilentFailure(source,'本地写入未完成',null,{stage:'save'});
                });
            });
        }

        if (event_types.MESSAGE_SWIPED) {
            eventSource.on(event_types.MESSAGE_SWIPED, trackHandler(async (rawIndex) => {
                const messageIndex = Number(rawIndex);
                if (!Number.isInteger(messageIndex) || messageIndex < 0) return;
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                if (msg.is_user) return handlePlayerRevision(ctx, messageIndex);
                if (updateOpeningReply(ctx, messageIndex)) return;
                traceFlow('swipe',messageIndex);
                const previousStamp = lastChatFloorStamps[messageIndex]?.split('#',1)[0];
                const prevSwipeId = floorSwipeMap.get(messageIndex) ?? 0;
                const nextSwipeId = msg?.swipe_id ?? 0;
                if (prevSwipeId === nextSwipeId && pendingSilentTurn(ctx, messageIndex)) return;
                forgetPendingTurn(messageIndex);
                initFloorSwipeMap(ctx.chat);
                let needSilentSwipeRebuild = false;
                const swipeMsgStamp = floorStamp(msg);
                const source = silentSource(ctx, messageIndex, true);
                const canCommit = realtimeGuard(chatId, messageIndex, swipeMsgStamp, msg.swipe_id ?? 0);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    // Capture coverage before invalidating the old source. A swipe ID can be
                    // reused, and a cancelled or deferred extraction leaves an empty snapshot.
                    const stale = prevSwipeId === nextSwipeId &&
                        staleRevision(realtimeEventAt(graph, messageIndex), msg, source, rowData(msg).text);
                    if (stale) rejectInline(messageIndex, msg);
                    // A quiet reply may carry only a directed impression, an author's edit,
                    // or a new version of an older fact. These snapshots need a matching
                    // source too, but must not manufacture a fact just to survive a swipe.
                    const restored = graph.switchSwipeBranch(messageIndex, prevSwipeId, nextSwipeId, snap => {
                        if (stale || !source || !silentFailureMatches(ctx, source, true)) return false;
                        if (!snap.events.length) {
                            const manual = snap.relationStamp === source.stamp && snap.relationOps?.length > 0 &&
                                snap.relationOps.every(([, , op]) => op.source === 'manual');
                            const recalled = snap.recallStamp === source.stamp && snap.verifiedRecalls?.length > 0;
                            return !snap.facts.length && (manual || recalled) &&
                                (!snap.relationOps?.length || manual) && (!snap.verifiedRecalls?.length || recalled);
                        }
                        const quiet = snap.events.some(([, ev]) => ev.noNewFacts && !ev.partialDelta && !ev.incompleteExtraction &&
                            ev.reviewFilter === extractQueryFloorText(msg, currentStoryFilter()).filterSignature);
                        return Boolean(quiet || snap.facts.length || snap.relationOps?.length || snap.personaEdges?.length || snap.verifiedRecalls?.length) &&
                            snap.events.every(([, ev]) => matchesTurn(ev, source)) &&
                            (snap.coveredPairs || []).every(([floor, stamp]) =>
                                ctx.chat[floor]?.is_user && floorStamp(ctx.chat[floor]) === stamp);
                    },previousStamp);
                    graph.invalidateChangedSources(messageIndex, swipeMsgStamp);
                    if (restored && getSettings().enabled) reconcileAttributionInChat(ctx, messageIndex);
                    const swipeReport = {};
                    if (!restored) {
                        const rawText = rowData(msg).text;
                        if (rawText && getSettings().enabled && canReadRealtimeReply(msg, true)) {
                            await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { canCommit, stamp: swipeMsgStamp, rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx), report: swipeReport });
                        }
                        const liveSettings = getSettings();
                        const hasSubApi = (liveSettings.summaryApi?.mode || 'tavern') !== 'tavern';
                        const bMode = ['hybrid', 'background', 'inline'].includes(liveSettings.realtimeBuildMode) ? liveSettings.realtimeBuildMode : 'hybrid';
                        if (!msg.is_user && !msg.is_system && liveSettings.enabled && hasSubApi && !swipeReport.hadDelta && (bMode === 'background' || bMode === 'hybrid')) {
                            needSilentSwipeRebuild = stageSilentRecovery(source);
                        }
                    }
                    recordMemoryOp(chatId, {
                        opType: 'swipe',
                        floor: messageIndex,
                        title: `换页切换 · 第 ${messageIndex} 楼`,
                        summary: `分支 ${prevSwipeId} → ${nextSwipeId}（${restored ? '恢复已有快照' : (needSilentSwipeRebuild ? '已调度后台静默重建' : `重新解析 ${swipeReport.ingestedFacts || 0} 条事实`)}）`,
                        stats: { prevSwipeId, nextSwipeId, restored: Boolean(restored), ingestedFacts: swipeReport.ingestedFacts || 0 }
                    });
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
                if (needSilentSwipeRebuild && source) {
                    enqueueSilentTurnExtraction(chatId, messageIndex, source.stamp, source);
                }
            }));
        }

        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, trackHandler(async (rawIndex) => {
                const messageIndex = Number(rawIndex);
                if (!Number.isInteger(messageIndex) || messageIndex < 0) return;
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || activeGraphChatId !== chatId) return;
                if (msg.is_user) return handlePlayerRevision(ctx, messageIndex);
                if (updateOpeningReply(ctx, messageIndex)) return;
                const source = silentSource(ctx, messageIndex, true);
                // Folding/restoring the same selected original is not a content edit.
                if (pendingSilentTurn(ctx, messageIndex) ||
                    (source && matchesTurn(realtimeEventAt(graph, messageIndex), source))) return;
                forgetPendingTurn(messageIndex);
                initFloorSwipeMap(ctx.chat);
                let needSilentEditRebuild = false;
                traceFlow('edited',messageIndex);
                const editMsgStamp = floorStamp(msg);
                const canCommit = realtimeGuard(chatId, messageIndex, editMsgStamp, msg.swipe_id ?? 0);
                await enqueueGraphWrite(chatId, async () => {
                    const affectedFloors = new Set([messageIndex]);
                    for (const ev of graph.events.values()) {
                        if (!ev.backfill && ev.messageId === messageIndex && Array.isArray(ev.coveredPairFloors)) {
                            for (const pIdx of ev.coveredPairFloors) affectedFloors.add(pIdx);
                        }
                    }
                    const rawText = rowData(msg).text;
                    if (staleRevision(realtimeEventAt(graph, messageIndex), msg, source, rawText)) rejectInline(messageIndex, msg);
                    graph.invalidateChangedSources(messageIndex, editMsgStamp);
                    graph.rollbackFloor(messageIndex,{keepManualRelations:true});
                    const editReport = {};
                    if (rawText && getSettings().enabled && canReadRealtimeReply(msg, true)) {
                        await parseAndApplyGraphMarkup(rawText, messageIndex, graph, { canCommit, stamp: editMsgStamp, rawChat: ctx.chat, cardTitle: activeCardTitleForFilter(ctx), report: editReport });
                    }
                    const liveSettings = getSettings();
                    const hasSubApi = (liveSettings.summaryApi?.mode || 'tavern') !== 'tavern';
                    const bMode = ['hybrid', 'background', 'inline'].includes(liveSettings.realtimeBuildMode) ? liveSettings.realtimeBuildMode : 'hybrid';
                    if (!msg.is_user && !msg.is_system && liveSettings.enabled && hasSubApi && !editReport.hadDelta && (bMode === 'background' || bMode === 'hybrid')) {
                        needSilentEditRebuild = stageSilentRecovery(source);
                    }
                    recordMemoryOp(chatId, {
                        opType: 'edit_floor',
                        floor: messageIndex,
                        title: `编辑楼层 · 第 ${messageIndex} 楼`,
                        summary: needSilentEditRebuild
                            ? '已回滚旧图谱并调度后台静默重建'
                            : `已回滚旧图谱并重新解析（写入 ${editReport.ingestedFacts || 0} 条事实）`,
                        stats: { ingestedFacts: editReport.ingestedFacts || 0 }
                    });
                    await restoreUncoveredGhostFloors(ctx, [...affectedFloors]);
                    await persistCurrentGraph(chatId);
                    if (mounted && currentChatId() === chatId) updateStatus();
                });
                if (needSilentEditRebuild && source) {
                    enqueueSilentTurnExtraction(chatId, messageIndex, source.stamp, source);
                }
            }));
        }

        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, trackHandler(async (arg) => {
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                if (!ctx || ctx.chatId !== chatId || activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return;
                await reconcileFloors(ctx, true, arg);
            }));
        }

        if (event_types.CHAT_DELETED) {
            eventSource.on(event_types.CHAT_DELETED, async (deletedChatId) => {
                const targetId = deletedChatId || currentChatId();
                if (targetId) {
                    abortSilentJobsForChat(targetId);
                    for (const [key,item] of failedSilentJobs) if (item.chatId===targetId) failedSilentJobs.delete(key);
                    try { globalThis.localStorage?.removeItem(receiptKey(targetId)); } catch { /* restricted storage */ }
                    await storage.deleteGraph(targetId);
                    memoryLogStore?.clearChat(targetId);
                }
            });
        }

        for (const name of new Set([event_types.WORLDINFO_UPDATED,event_types.WORLDINFO_SETTINGS_UPDATED,
            event_types.CHARACTER_EDITED].filter(Boolean))) {
            eventSource.on(name,recheckRecentProfiles);
        }
        globalThis.addEventListener?.('online',()=>resumeRecovery());
        globalThis.document?.addEventListener?.('visibilitychange',()=>resumeRecovery());
        await syncCurrentChatGraph();
        observeChatRemovals();
        tryMount();

        console.log(MODULE, '初始化完成');
    } catch (err) {
        console.error(MODULE, '初始化异常:', err);
    }
});
