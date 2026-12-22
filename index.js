// Composition root. Wire upward callbacks before the host can issue its first event.
import { registerHostEvents } from './host_events.js';
import { interceptGeneration } from './writing_turn.js';
import { graph } from './runtime_session.js';
import { importGraphJson, seedMvpWarehouseScenario } from './graph_commands.js';
import { looksLikeCardTitleLabel } from './turn_source.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup } from './graph_extraction.js';
import { clearDeferredAutoJudge, drainDeferredAutoJudge, stopRecallJudgeJob } from './judge_queue.js';
import { scheduleTurnVectors } from './vector_tasks.js';
import { applyLoreSeedToNpc, collectUnseededParticipants, drainProfileBacklog, enqueueNpcLoreProfileSync, prepareTurnLoreSeeds, runTurnProfiles } from './profile_tasks.js';
import { abortSilentJobsForChat, failureRows, forgetPendingTurn, recordSilentFailure, resumeRecovery, retryLabels } from './task_recovery.js';
import { syncHaroFab, syncSidebarAppearance, updateStatus } from './sidebar.js';
import { initFloorSwipeMap } from './branch_sync.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { wandActions } from './panel_actions.js';
import { profileHooks, recoveryHooks, scoreHooks, syncHooks, uiHooks } from './runtime_state.js';

export { graph, seedMvpWarehouseScenario, importGraphJson, looksLikeCardTitleLabel, parseAndApplyGraphMarkup };

Object.assign(scoreHooks, { clearDeferredAutoJudge, drainDeferredAutoJudge, stopRecallJudgeJob });
Object.assign(recoveryHooks, { abortSilentJobsForChat, enqueueSilentTurnExtraction, forgetPendingTurn, recordSilentFailure, resumeRecovery, retryLabels, scheduleTurnVectors });
Object.assign(profileHooks, { applyLoreSeedToNpc, collectUnseededParticipants, drainProfileBacklog, enqueueNpcLoreProfileSync, prepareTurnLoreSeeds, runTurnProfiles });
Object.assign(uiHooks, { syncHaroFab, syncSidebarAppearance, updateStatus, wandActions });
Object.assign(syncHooks, { failureRows, initFloorSwipeMap, syncHaroBridgeState });

globalThis.epistemicGraphInterceptor = interceptGeneration;
jQuery(registerHostEvents);
