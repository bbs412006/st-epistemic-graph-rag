// Haro runtime · Versioned TRANS-AM and RUBY capabilities.
import { getContext } from '../../../extensions.js';
import { currentChatId, getSettings } from './runtime_config.js';
import { detectTransAmPresence, dispatchBridgeEvent, publishHaroBridge } from './transam_bridge.js';
import { buildConnectionPaused } from './task_recovery.js';
import { graph } from './runtime_session.js';
import { backgroundSuspended, beginLinkedStage, turnBusy } from './turn_lifecycle.js';
import { resolveActiveNpc } from './writing_context.js';
import { archiveState, buildState, promptState, storeState, uiHooks } from './runtime_state.js';
import { findHaroHiddenBlockingTransAm } from './ghost_hide.js';
import { prepareScope, acquireAnalysis, failedTail, hasSettledReply, prepareAnalysis, scopedReadiness } from './task_readiness.js';
import { realtimeEventAt } from './turn_identity.js';
import { pendingSilentTurn, silentFailureMatches, turnEvidence } from './turn_source.js';
import { rowData } from './floor_source.js';
import { applyFollowupReview, followupOverview, publicFollowups } from './followup_tasks.js';
import { reconcileFloors } from './branch_sync.js';
import { browsingOpening } from './opening_turn.js';
import { analysisSnapshot } from './analysis_snapshot.js';
import { historySummary, recentNarrativeRows, sceneHistorySummary } from './history_window.js';
import { openMemoryCenter } from './memory_panel.js';

export function syncHaroBridgeState() {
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
        pendingSync: archiveState.pendingTransamSync?.chatId === currentChatId() ? archiveState.pendingTransamSync : null,
        // 第二轮#20: 仅在检测到三红时统计阻塞楼层
        blockingHiddenCount: (taPresenceForBridge.detected && !taPresenceForBridge.patched) ? findHaroHiddenBlockingTransAm(ctx.chat).length : 0,
        invalidatedCount: archiveState.invalidatedTransamBatches.filter(b => b.chatId === currentChatId()).length
    };
    publishHaroBridge({
        ...status,
        emitsEnabledChange: true,
        historyWindowOwner: s.transamWindowOwner === 'haro' ? 'haro' : 'auto',
        stageWriting(data, { chatId, resolve, report }) {
            if (!data || typeof data !== 'object' || !chatId || chatId !== currentChatId() ||
                chatId !== promptState.lastInterceptorSnapshot?.chatId || promptState.storyPlans.has(data) ||
                typeof resolve !== 'function' || typeof report !== 'function') return false;
            promptState.storyPlans.set(data, { chatId, snapshot: promptState.lastInterceptorSnapshot, resolve, report });
            return true;
        },
        capabilities:{scopedReadiness:true,scopedTasks:1},
        prepareScope, acquireAnalysis,
        readiness:scopedReadiness,
        flowVersion:s.enabled===false ? 0:2,
        beginLinkedStage,
        canRunBackground:()=>!getSettings().enabled || !backgroundSuspended(),
        canArchiveBatch(chatId, floors) {
            if (chatId!==storeState.activeGraphChatId || currentChatId()!==chatId || storeState.unsavedGraph===chatId ||
                !Array.isArray(floors) || !getSettings().enabled) return false;
            const ctx=getContext();
            return floors.every(floor=>{
                if (!Number.isInteger(floor) || !ctx.chat?.[floor]) return false;
                if (ctx.chat[floor].is_user) return true;
                if (graph.floorEvidence?.(floor).gap) return false;
                const current=realtimeEventAt(graph,floor);
                if (!graph.isCoveredFloor(floor,ctx.chat[floor],ctx.chat) &&
                    !turnEvidence(rowData(ctx.chat[floor]).text,floor).prose) return false;
                return !pendingSilentTurn(ctx,floor) && !silentFailureMatches(ctx,buildState.failedSilentJobs.get(chatId+':'+floor),true) &&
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
            const scoped=request?.purpose==='analysis';
            if (scoped && !request.branch) return null;
            if ((scoped ? !scopedReadiness(request).ready : turnBusy(request?.chatId) || failedTail(request?.chatId)) || (request?.chatId === storeState.activeGraphChatId &&
                (reconcileFloors(getContext()) || browsingOpening(getContext()?.chat)))) return null;
            return analysisSnapshot({
                graph, context: getContext(), activeChat: storeState.activeGraphChatId, enabled: settings.enabled !== false,
                busy: Boolean(archiveState.backfillJob), access: settings.analysisAccess, speaker: resolveActiveNpc(),
            }, request);
        },
        historySummary,
        sceneHistorySummary,
        recentNarrativeRows,
        status: () => ({ ...status, enabled:getSettings().enabled !== false, activeNpc:resolveActiveNpc(),
            analysisAccess:getSettings().analysisAccess, busy: turnBusy(currentChatId()), chatId: currentChatId(),
            factCount:graph.facts.size, npcCount:activeNpcCount(), archivedNpcCount:graph.archivedNpcs?.size || 0, coveredFloorCount:graph.coveredFloors.size }),
        openCenter: (tab) => {
            try { openMemoryCenter?.(tab); } catch { /* ignore */ }
        },
        syncTransam: () => uiHooks.wandActions.syncTransam(),
        inspectTransam: () => uiHooks.wandActions.inspectTransam()
    }, globalThis);
    dispatchBridgeEvent('haro:status', status, globalThis);
    return status;
}
