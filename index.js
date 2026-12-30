// Composition root. Wire upward callbacks before the host can issue its first event.
import { registerHostEvents } from './host_events.js';
import { interceptGeneration } from './writing_turn.js';
import { graph } from './runtime_session.js';
import { importGraphJson, seedMvpWarehouseScenario } from './graph_commands.js';
import { looksLikeCardTitleLabel } from './turn_source.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup } from './graph_extraction.js';
import { clearDeferredAutoJudge, drainDeferredAutoJudge, stopRecallJudgeJob, sweepUnratedRecentRecalls } from './judge_queue.js';
import { scheduleTurnVectors } from './vector_tasks.js';
import { applyLoreSeedToNpc, clearLoreSeedCache, collectUnseededParticipants, drainProfileBacklog, enqueueNpcLoreProfileSync, evaluateLoreSeedNeed, prepareTurnLoreSeeds, runTurnProfiles, setNpcLoreStage } from './profile_tasks.js';
import { abortSilentJobsForChat, failureRows, forgetPendingTurn, recordSilentFailure, resumeRecovery, retryLabels } from './task_recovery.js';
import { syncHaroFab, syncSidebarAppearance, updateStatus } from './sidebar.js';
import { initFloorSwipeMap } from './branch_sync.js';
import { addSnapshotContributor } from './graph_commit.js';
import { floorStamp } from './floor_source.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { wandActions } from './panel_actions.js';
import { isOpen as isMemoryPanelOpen, refreshMemoryPanel } from './memory_panel.js';
import {
    abortChronicleJobs,
    backfillMissingChronicles,
    exportPublicChroniclesToWorldbook,
    regenerateFloorChronicle,
    scheduleFloorChronicle
} from './chronicle_tasks.js';
import { buildState, chronicleHooks, floorState, profileHooks, recoveryHooks, runtimeBus, scoreHooks, syncHooks, uiHooks } from './runtime_state.js';

export { graph, seedMvpWarehouseScenario, importGraphJson, looksLikeCardTitleLabel, parseAndApplyGraphMarkup };

Object.assign(scoreHooks, { clearDeferredAutoJudge, drainDeferredAutoJudge, stopRecallJudgeJob, sweepUnratedRecentRecalls });
Object.assign(recoveryHooks, { abortSilentJobsForChat, enqueueSilentTurnExtraction, forgetPendingTurn, recordSilentFailure, resumeRecovery, retryLabels, scheduleTurnVectors });
Object.assign(profileHooks, { applyLoreSeedToNpc, clearLoreSeedCache, collectUnseededParticipants, drainProfileBacklog, enqueueNpcLoreProfileSync, evaluateLoreSeedNeed, prepareTurnLoreSeeds, runTurnProfiles, setNpcLoreStage });
Object.assign(uiHooks, { syncHaroFab, syncSidebarAppearance, updateStatus, wandActions });
Object.assign(syncHooks, { failureRows, initFloorSwipeMap, syncHaroBridgeState });
Object.assign(chronicleHooks, {
    scheduleFloor: scheduleFloorChronicle,
    regenerateFloor: regenerateFloorChronicle,
    backfillMissing: backfillMissingChronicles,
    abortJobs: abortChronicleJobs,
    exportWorldbook: exportPublicChroniclesToWorldbook
});

// Register snapshot metadata contributor at composition root so graph_commit
// stays decoupled from task-recovery internals.
addSnapshotContributor('runtime-recovery', ({ chatId, serialized, ctx, targetGraph }) => {
    const stamps = serialized._floorStamps;
    if (ctx?.chatId === chatId && Array.isArray(stamps) && stamps.length === ctx.chat?.length &&
        (stamps.length !== floorState.lastChatFloorStamps.length || stamps.some((s, i) => s !== floorState.lastChatFloorStamps[i]?.split('#', 1)[0])) &&
        stamps.every((s, i) => s === floorStamp(ctx.chat[i]))) {
        initFloorSwipeMap(ctx.chat);
    }
    serialized._failedRealtime = failureRows(chatId, targetGraph);
    serialized._pendingRealtime = [...buildState.interruptedTurns.values()].filter(item => item.chatId === chatId);
    if (buildState.openingWork?.source.chatId === chatId) {
        const i = serialized._pendingRealtime.findIndex(item => item.floor === 0);
        if (i >= 0) serialized._pendingRealtime[i] = { ...serialized._pendingRealtime[i], afterOpening: buildState.openingWork.reply };
    }
    serialized._staleInline = [...buildState.staleInline].map(([floor, hashes]) => [floor, [...hashes]]);
});

runtimeBus.on('ui:dirty', ({ slice } = {}) => {
    if (isMemoryPanelOpen()) refreshMemoryPanel(slice || 'all');
});
runtimeBus.on('chat:changed', () => {
    abortChronicleJobs();
});

globalThis.epistemicGraphInterceptor = interceptGeneration;
jQuery(registerHostEvents);
