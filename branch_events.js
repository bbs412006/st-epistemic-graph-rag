// Haro runtime · One entry for explicit edits, swipes, deletions and chat resets.
import { getContext } from '../../../extensions.js';
import { abortActiveRerank, archiveState, buildState, floorState, guardState, panelState, profileHooks, promptState, rotateChatSession, runtimeBus, scoreState, storeState, uiHooks } from './runtime_state.js';
import { invalidateGuardRecords } from './consistency_guard.js';
import { currentChatId, currentStoryFilter, getSettings, clearGenerationPrompts } from './runtime_config.js';
import { ensureChatGraphSynced, syncCurrentChatGraph } from './graph_sync.js';
import { resetTurnQueue } from './turn_lifecycle.js';
import { graph } from './runtime_session.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { deferOpening, updateOpeningReply } from './opening_turn.js';
import { handlePlayerRevision, initFloorSwipeMap, reconcileAttributionInChat, reconcileFloors } from './branch_sync.js';
import { affectedTurnFloors, reviseSelectedTurn } from './branch_revision.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { floorStamp, rowData } from './floor_source.js';
import { activeCardTitleForFilter, canReadRealtimeReply, pendingSilentTurn, realtimeGuard, silentFailureMatches, silentSource, turnEvidence } from './turn_source.js';
import { abortSilentJobsForChat, forgetPendingTurn, stageSilentRecovery } from './task_recovery.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup, peekInlineCandidateNpcs } from './graph_extraction.js';
import { restoreUncoveredGhostFloors } from './ghost_tasks.js';
import { recordMemoryOp, setMemoryProgress, traceFlow } from './diagnostics.js';
import { abortCoexistBackdropJobs } from './coexist_tasks.js';

// Coalesce only not-yet-started edits to the same row. If A → B → C happens
// behind another write, the live graph still belongs to A, never to B.
const pendingRevisions = new Map();

function recordBranchRevision(chatId, change, restored, scheduled, count) {
    const {floor, kind, previousSwipe, swipe} = change;
    if (kind === 'swipe') {
        const result = restored ? '恢复已有快照' : scheduled ? '已调度后台静默重建' : `重新解析 ${count} 条事实`;
        recordMemoryOp(chatId, {opType:'swipe',floor,title:`换页切换 · 第 ${floor} 楼`,
            summary:`分支 ${previousSwipe} → ${swipe}（${result}）`,
            stats:{prevSwipeId:previousSwipe,nextSwipeId:swipe,restored,ingestedFacts:count}});
    } else {
        recordMemoryOp(chatId, {opType:'edit_floor',floor,title:`编辑楼层 · 第 ${floor} 楼`,
            summary:scheduled ? '已回滚旧图谱并调度后台静默重建' : `已回滚旧图谱并重新解析（写入 ${count} 条事实）`,
            stats:{ingestedFacts:count}});
    }
}

export async function handleBranchEvent(kind, arg) {
    abortActiveRerank();
    const floor = Number(arg);
    const initial = getContext(), chatId = initial?.chatId, epoch = storeState.sessionEpoch;
    if (!chatId) return;
    if (kind !== 'delete') {
        if (!Number.isInteger(floor) || floor < 0 || (floor === 0 && deferOpening(initial))) return;
    }
    if (storeState.activeGraphChatId !== chatId && !await ensureChatGraphSynced(chatId)) return;
    const ctx = getContext();
    if (storeState.sessionEpoch !== epoch || ctx?.chatId !== chatId ||
        storeState.activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return;
    if (kind === 'delete') {
        invalidateGuardRecords(guardState, chatId, { minFloor: Number.isInteger(floor) && floor >= 0 ? floor : 0 });
        return reconcileFloors(ctx,true,arg);
    }
    const msg = ctx.chat[floor];
    if (!msg) return;
    if (msg.is_user) return handlePlayerRevision(ctx,floor);
    if (updateOpeningReply(ctx,floor)) return;
    const source = silentSource(ctx,floor,true);
    const queued = pendingRevisions.get(floor);
    const previous = queued?.rows === ctx.chat ? queued : null;
    const swipe = msg.swipe_id ?? 0;
    const previousSwipe = previous?.previousSwipe ?? floorState.floorSwipeMap.get(floor) ?? 0;
    const previousStamp = previous?.previousStamp ?? floorState.lastChatFloorStamps[floor]?.split('#',1)[0];
    if (!previous && previousSwipe === swipe && (pendingSilentTurn(ctx,floor) ||
        (kind === 'edit' && matchesTurn(realtimeEventAt(graph,floor),source)))) return;
    if (previousSwipe !== swipe) kind = 'swipe';
    invalidateGuardRecords(guardState, chatId, { floor });
    const stamp = floorStamp(msg), rows = ctx.chat;
    const change = {floor,kind,previousSwipe,previousStamp,swipe,rows};
    pendingRevisions.set(floor,change);
    forgetPendingTurn(floor);
    initFloorSwipeMap(rows);
    const stillSelected = () => {
        const live = getContext();
        const row = live?.chat?.[floor];
        return storeState.sessionEpoch === epoch && live?.chatId === chatId && live.chat === rows &&
            row && (row.swipe_id ?? 0) === swipe && floorStamp(row) === stamp &&
            (!source || silentFailureMatches(live,source,true));
    };
    const canCommit = realtimeGuard(chatId,floor,stamp,swipe);
    const sharedLore = {};
    let preloadedLore = null;
    const likelyRestored = kind === 'swipe' && Boolean(graph.swipeSnapshots?.get(floor)?.has(swipe));
    const filter = currentStoryFilter();
    const rawText = canReadRealtimeReply(msg, true) ? rowData(msg).text : '';
    const receiptProse = rawText ? turnEvidence(rawText, floor, filter).prose : '';
    if (!likelyRestored && rawText && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false && profileHooks.prepareTurnLoreSeeds) {
        const candidates = peekInlineCandidateNpcs(rawText, floor, rows);
        const protag = graph.activePersonaId ? graph.npcs.get(graph.activePersonaId) : null;
        if (protag && !candidates.includes(protag.id)) candidates.unshift(protag.id);
        if (candidates.length) {
            try {
                preloadedLore = await profileHooks.prepareTurnLoreSeeds(ctx, chatId, candidates, {
                    floorIndex: floor,
                    pendingRollbackFloor: floor,
                    encounterText: receiptProse,
                    shared: sharedLore,
                    allowLlm: true,
                    targetGraph: graph,
                    canCommit,
                    cardTitle: activeCardTitleForFilter(ctx)
                });
            } catch { /* fallback to post-commit profile sync */ }
        }
    }
    let appearingUnseeded = [];
    let refusedGrantObjects = [];
    let wasRestored = false;
    try {
        const scheduled = await enqueueGraphWrite(chatId,async()=>{
            if (pendingRevisions.get(floor) !== change || !stillSelected()) return false;
            pendingRevisions.delete(floor);
            const affected = affectedTurnFloors(floor);
            traceFlow(kind === 'swipe' ? 'swipe' : 'edited',floor);
            const {restored} = reviseSelectedTurn(ctx,floor,kind,source,change);
            wasRestored = Boolean(restored);
            const report = {};
            let rebuild = false;
            if (restored && getSettings().enabled) reconcileAttributionInChat(ctx,floor);
            if (!restored && getSettings().enabled && canReadRealtimeReply(msg,true)) {
                const text = rowData(msg).text;
                const seededDone = new Set();
                const appliedSeeds = new Set();
                const applySeed = id => {
                    const resolved = graph.npcs.has(id) ? id : graph.resolveNpcId?.(id);
                    if (!resolved || appliedSeeds.has(resolved)) return;
                    const npc = graph.npcs.get(resolved);
                    if (!npc) return;
                    const need = profileHooks.evaluateLoreSeedNeed?.(graph, npc, { allowLlm: true, canUseSubApi: true });
                    if (need && !need.needsSeed) return;
                    appliedSeeds.add(resolved);
                    const r = profileHooks.applyLoreSeedToNpc?.(graph, resolved, preloadedLore, {
                        floor, recordRevision: true, chatId
                    });
                    if (r?.applied && !r.hasStages && !r.hasLockedStages && !r.needsLlm && (!r.partial || r.llmAttempted)) {
                        seededDone.add(resolved);
                    }
                };
                if (preloadedLore && graph.activePersonaId) applySeed(graph.activePersonaId);
                const onSeedNpcs = preloadedLore ? (ids => { for (const id of ids) applySeed(id); }) : null;
                if (text) await parseAndApplyGraphMarkup(text,floor,graph,{
                    canCommit, stamp, rawChat:rows, cardTitle:activeCardTitleForFilter(ctx), report, onSeedNpcs
                });
                refusedGrantObjects = Array.isArray(report.refusedGrantObjects) ? report.refusedGrantObjects : [];
                const refusedIds = new Set(refusedGrantObjects.map(g => graph.resolveNpcId(g?.npcId)).filter(Boolean));
                const touched = [...(report.participants || []), ...(report.trackedNpcs || []), ...(report.createdNpcs || [])];
                appearingUnseeded = (profileHooks.collectUnseededParticipants?.(touched, graph) || [])
                    .filter(id => !seededDone.has(id) || refusedIds.has(id));
                if (!report.hadDelta && stillSelected()) rebuild = stageSilentRecovery(source);
            }
            if (!stillSelected()) return false;
            recordBranchRevision(chatId,change,restored,rebuild,report.ingestedFacts || 0);
            await restoreUncoveredGhostFloors(ctx,affected);
            if (!stillSelected()) return false;
            await persistCurrentGraph(chatId);
            if (panelState.mounted && currentChatId() === chatId) uiHooks.updateStatus();
            return rebuild;
        });
        const seedFirst = refusedGrantObjects.length > 0;
        if (!wasRestored && (seedFirst || !scheduled) && appearingUnseeded.length && stillSelected() &&
            getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
            profileHooks.enqueueNpcLoreProfileSync?.(chatId, appearingUnseeded, floor, {
                expectedStamp: stamp, source, expectedProse: receiptProse, filter,
                refusedGrants: refusedGrantObjects, shared: sharedLore
            });
        }
        if (scheduled && source && stillSelected()) enqueueSilentTurnExtraction(chatId,floor,stamp,source);
    } finally {
        if (pendingRevisions.get(floor) === change) pendingRevisions.delete(floor);
    }
}

export async function handleChatChange() {
    storeState.snapshotConflict = null;
    storeState.recoveryHistory = null;
    storeState.blockedGraphChat = '';
    const epoch = ++storeState.sessionEpoch;
    rotateChatSession(currentChatId());
    runtimeBus?.emit?.('chat:changed', { epoch, chatId: currentChatId() });
    pendingRevisions.clear();
    guardState.armedRegenHint = null;
    promptState.regenerationSource = null;
    promptState.generationEpoch++;
    abortActiveRerank();
    abortCoexistBackdropJobs();
    profileHooks.clearLoreSeedCache?.();
    promptState.rerankLruCache?.clear();
    scoreState.judgeLruCache?.clear();
    storeState.published = null;
    storeState.unsavedGraph = '';
    buildState.deferredOpeningChatId = '';
    resetTurnQueue();
    if (archiveState.backfillJob) {
        archiveState.backfillJob.stop = true;
        try { archiveState.backfillJob.controller?.abort(); } catch { /* ignore */ }
        archiveState.backfillJob = null;
    }
    if (scoreState.recallJudgeJob) {
        scoreState.recallJudgeJob.stop = true;
        try { scoreState.recallJudgeJob.controller?.abort(); } catch { /* ignore */ }
        scoreState.recallJudgeJob = null;
    }
    abortSilentJobsForChat();
    buildState.interruptedTurns.clear();
    buildState.staleInline.clear();
    scoreState.settledRecallLogIds.clear();
    storeState.activeGraphChatId = '';
    storeState.activeGraphRevision = 0;
    storeState.activeGraphUpdatedAt = 0;
    storeState.backendSyncStatus = 'idle';
    storeState.backendSyncBytes = 0;
    storeState.backendSyncError = '';
    panelState.lastProbeStatus = 'idle';
    archiveState.transamReport=null;
    archiveState.lastBackfillDiagnostics = null;
    archiveState.pendingTransamSync = null;
    archiveState.coexistLastError = '';
    archiveState.lastTransamSyncResult = null;
    promptState.lastTokenBreakdown = null;
    promptState.lastInterceptorSnapshot = null;
    promptState.pendingRecallContext = null;
    promptState.promptedConsolidation = null;
    floorState.floorSwipeMap.clear();
    floorState.lastChatFloorStamps = [];
    floorState.trackedFloors = [];
    floorState.floorWrite = null;
    setMemoryProgress('可开始或继续当前聊天的回填');
    clearGenerationPrompts();
    await storeState.writeQueue;
    if (epoch === storeState.sessionEpoch) await syncCurrentChatGraph();
}
