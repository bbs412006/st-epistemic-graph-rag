// Haro runtime · Panel commands. No DOM event subscription lives here.
import { turnVectorLookup, vectorWaitPlan } from './vector_recall.js';
import { snapshotReviewState, snapshotExamples, exportSnapshotSide } from './sync_recovery.js';
import { displayRegexHealth, ensureDisplayHideRegex } from './display_regex.js';
import { fetchProviderModels, getSessionApiKey, graphThinkingPlan, normalizeProviderConfig, readTransAmSummaryApiConfig, setSessionApiKey, testProviderApi } from './provider_api.js';
const isDirectProviderMode = mode => mode === 'openai-compatible' || mode === 'rerank-api';
import { EXTENSION_NAME, formatSeconds, normalizeCommitmentCooldown, normalizeMaxPromptChars, normalizeNativeChronicleSettings, normalizeRecentWindowSize, normalizeRerankMinScore, normalizeRerankTimeoutMs, buildRoute, currentChatId, currentStoryFilter, getSettings, log, normalizeBackfillBatchTokens, normalizeTopK, normalizeVectorTimeoutMs, persistSettings } from './runtime_config.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { getContext } from '../../../extensions.js';
import * as extensionHost from '../../../extensions.js';
import * as hostScript from '../../../../script.js';
import { createExtensionUpdater, installedExtension } from './extension_update.js';
import { abortActiveRerank, chronicleHooks, floorState, guardState, jobState, archiveState, buildState, panelState, promptState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { armGuardRegeneration, dismissGuardFinding } from './consistency_guard.js';
import { syncCurrentChatGraph, ensureChatGraphSynced } from './graph_sync.js';
import { embedder, graph, saveProviderChanges, storage } from './runtime_session.js';
import { decryptProviderKey, encryptProviderKey, sameVaultBinding, validVault } from './provider_vault.js';
import { analysisProvider } from './judge_tasks.js';
import { applyFeedbackFromRecallEntry, clearDeferredAutoJudge, drainDeferredAutoJudge, isRecallEntryAlreadyRated, judgeModelLabel, runRecallJudgeBatch, runRecallJudgeSingle, stopRecallJudgeJob, waitBeforeManualJudge } from './judge_queue.js';
import { buildInspectorState, historyInspector, inspectNpcAddressForms, writeRelation } from './panel_inspector.js';
import { bindCurrentPersona, pauseRealtimeBuild, relationStamp, silentFailureMatches, usesTransAmCalendar } from './turn_source.js';
import { abortSilentJobsForChat, drainDeferredSilentJobs, recordSilentFailure, resumeRecovery } from './task_recovery.js';
import { saveSettings, saveSettingsDebounced } from '../../../../script.js';
import { restorePluginHiddenFloors, setDomMessageGhost, syncGhostHiddenFloors } from './ghost_tasks.js';
import { logFloorStamp, memoryLogStore, nowMs, recallDisplayItem, recordMemoryOp, setMemoryProgress, traceApiCall, traceFlow } from './diagnostics.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { enqueueSilentTurnExtraction, settlePendingFloor, defaultGraphRulesText } from './graph_extraction.js';
import { confirmedCandidate } from './floor_coverage.js';
import { hasManualHideMark, floorStamp, summaryBook } from './floor_source.js';
import { formatBackfillSkipSummary, previewBackfillFloor } from './backfill_sources.js';
import { acceptTransamArchiveGaps, inspectTransamArchive } from './archive_coverage.js';
import { shareBackfillFact } from './backfill_merge.js';
import { findHaroHiddenBlockingTransAm, restoreGhostHiddenFloors } from './ghost_hide.js';
import { auditMemory } from './memory_audit.js';
import { computeVisibleFullFloors, inferLatestSceneLocation, resolveActiveNpc, resolveLatestObservedPresence, resolveSceneNpcs, resolveVisiblePresentNpcsForNpc, transamWindowCoordinated } from './writing_context.js';
import { previewBackfill } from './backfill_inspection.js';
import { startBackfill, stopMemoryJob } from './backfill_tasks.js';
import { reconcileTransamSyncState } from './transam_sync_state.js';
import { abortCoexistBackdropJobs, enqueueCoexistBackdropSync, runCoexistBackdropSync } from './coexist_tasks.js';
import { startNpcRepair } from './npc_repair_task.js';
import { currentRelations, inspectRelationPair, listNpcThreads, relationView } from './persona_link.js';
import { beginManualJob, finishManualJob, manualTask, resetTurnQueue, rubyBusy } from './turn_lifecycle.js';
import { applyLoreSeedToNpc, consolidateChapters, prepareTurnLoreSeeds, setNpcLoreStage, syncNpcProfileFromLore } from './profile_tasks.js';
import { floorIdentity } from './branch_sync.js';
import { bindLegacyVectors, reindexVectors } from './vector_tasks.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { buildExportFilename, exportGraphJson as exportGraphJsonImpl } from './graph_io.js';
import { exportGraphJson, importGraphJson } from './graph_commands.js';
import { receiptKey } from './opening_turn.js';
import { BACKEND_BACKUP_MAX_BYTES } from './backend_sync.js';
import { buildPersistedDataSnapshot } from './persisted_data_view.js';
import { exportPublicChroniclesForWorldbook, normalizeFloorChronicle } from './floor_chronicles.js';
import { checkLegacyFollowups } from './followup_tasks.js';
import { enqueueProviderSave } from './provider_settings_save.js';
import { calendarExtractionRules, extractionRules } from './extraction_rules.js';
import { buildSilentTurnExtractionMessages } from './lore_profile_sync.js';
import { RERANK_SYSTEM_RULES } from './recall_reranker.js';
import { RECALL_JUDGE_RULES } from './recall_judge.js';
import { PROFILE_REVIEW_RULES } from './profile_review.js';
import { npcRepairRules } from './npc_repair.js';
import {
    DEFAULT_CHAPTER_CONSOLIDATION_TEMPLATE,
    DEFAULT_FLOOR_CHRONICLE_RULES,
    DEFAULT_GRANT_REVIEW_RULES,
    DEFAULT_INLINE_CONSOLIDATION_TEMPLATE,
    DEFAULT_LORE_PROFILE_RULES,
    DEFAULT_PERSPECTIVE_TEMPLATE,
    DEFAULT_RECALL_SCENE_RULES,
    DEFAULT_RECALL_SINGLE_RULES,
    DEFAULT_RELATION_REVIEW_RULES,
    MAX_CUSTOM_PROMPT_CHARS,
    PROMPT_DEFINITIONS,
    PROMPT_KEYS,
    normalizeCustomPrompts
} from './prompt_registry.js';

let extensionUpdater;

export const wandActions = {
    extensionUpdater() {
        if (typeof extensionHost === 'undefined' || !extensionHost.extensionTypes) return null;
        return extensionUpdater ??= createExtensionUpdater({
            target: () => installedExtension(extensionHost.extensionTypes, EXTENSION_NAME),
            headers: () => hostScript.getRequestHeaders(),
        });
    },
    updateBlockReason() {
        if (hostScript.isGenerating?.() || hostScript.is_send_press || jobState.foregroundChat || jobState.preparingGeneration) {
            return '正文正在生成，请等本轮结束。';
        }
        if (storeState.unsavedGraph || (storage.memoryOnly && storeState.activeGraphRevision > 0 && storeState.backendSyncStatus !== 'synced')) {
            return '记忆尚未保存，请先检查存储状态。';
        }
        if (storeState.graphWrites.size || storeState.syncInFlight || floorState.floorWrite || panelState.activeDuringProviderSave ||
            archiveState.backfillJob || scoreState.recallJudgeJob || jobState.turnTasks.size || buildState.silentExtractJobs.size ||
            jobState.linkedStages.size || rubyBusy(currentChatId()) || detectTransAmPresence(getContext(), globalThis).busy) {
            return '正在处理记忆或联动任务，请等任务结束。';
        }
        return '';
    },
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
    repairDisplayRegex() {
        const ctx=getContext();
        ensureDisplayHideRegex(ctx,{enable:true});
        return displayRegexHealth(ctx);
    },
    getState() {
        const ctx = getContext();
        const s = getSettings();
        if (ctx?.chatId && storeState.activeGraphChatId !== ctx.chatId && !storeState.syncInFlight && storeState.blockedGraphChat!==ctx.chatId) {
            void ensureChatGraphSynced(ctx.chatId);
        }
        const hasChat = !!ctx?.chatId && ctx.chatId === storeState.activeGraphChatId;
        const manager = ctx?.ConnectionManagerRequestService;
        const profiles = manager && ctx.extensionSettings?.connectionManager?.profiles &&
            !ctx.extensionSettings.disabledExtensions?.includes('connection-manager')
            ? manager.getSupportedProfiles().map(({ id, name }) => ({ id, name })) : [];
        const space = embedder.spaceId;
        const skipSummary = hasChat ? archiveState.lastBackfillDiagnostics?.summary || '' : '';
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
            chatName: ctx?.chatId || '', hasChat, progress: panelState.memoryProgress,
            backfillRevision: [promptState.generationEpoch, graph.graphVersion, buildState.silentExtractJobs.size, buildState.deferredSilentJobs.size].join('/'),
            running: !!archiveState.backfillJob, npcRepairTarget:archiveState.backfillJob?.kind==='npcRepair'?archiveState.backfillJob.npcId:'', mode: s.backfillMode, profiles,
            factCount: hasChat ? graph.facts.size : 0,
            snapshotReview:snapshotReviewState(ctx?.chatId),
            recoveryHistory:hasChat && storeState.recoveryHistory?.chatId===ctx.chatId ?
                {token:storeState.recoveryHistory.token,revisions:[...storeState.recoveryHistory.revisions]} : null,
            storageBlocked:Boolean(ctx?.chatId && storeState.blockedGraphChat===ctx.chatId),
            displayRegex:typeof displayRegexHealth==='function' ? displayRegexHealth(ctx) : null,
            vectorBudget:vectorWaitPlan(s,embedder).budget,
            vectorCount, vectorMismatchCount, vectorRevision:embedder.revision,
            summaryApi: { ...s.summaryApi }, analysisApi: { ...s.analysisApi }, vectorApi: { ...s.vectorApi }, rerankApi: { ...s.rerankApi },
            providerProfiles: (Array.isArray(s.providerProfiles) ? s.providerProfiles : []).map(({name,kind})=>({name,kind})),
            keyStatus: Object.fromEntries(['summary','analysis','vector','rerank'].map(kind=>{
                const c=s[kind+'Api'];
                if (kind==='rerank' && (!String(c?.baseUrl||'').trim() || !String(c?.model||'').trim())) return [kind,'未配置（沿用记忆分析接口）'];
                return [kind,isDirectProviderMode(c?.mode) ? (c.savedApiKey ? '已永久保存' : (getSessionApiKey(kind,c) ? '已保存（当前会话）' : (validVault(c.vault) ? '旧加密密钥，需解锁或重新输入' : '未保存密钥'))) : '由酒馆管理或未启用'];
            })),
            settings: { ...s },
            customPrompts: { ...(s.customPrompts || {}) },
            prompts: wandActions.getPromptCatalog(),
            skipSummary,
            diagnostics: hasChat ? archiveState.lastBackfillDiagnostics : null,
            summaryKey: s.summaryApi?.mode || 'tavern',
            analysisKey: s.analysisApi?.mode || 'inherit',
            vectorKey: s.vectorApi?.mode || 'disabled',
            rerankKey: s.rerankApi?.mode || 'rerank-api',
            transamSubApi: typeof readTransAmSummaryApiConfig === 'function' ? readTransAmSummaryApiConfig(globalThis) : null,
            recallJudge: (() => {
                const {config} = analysisProvider(s);
                const isTavernMain = config.mode === 'tavern';
                const autoJudgeNote = isTavernMain
                    ? (s.autoJudgeRecall ? '当前使用酒馆主模型，仅支持手动评分。自动评分请在记忆分析接口选择副模型。' : '')
                    : (scoreState.lastAutoJudgeNote.includes('酒馆主模型') ? '' : scoreState.lastAutoJudgeNote);
                const activeJudge = scoreState.recallJudgeJob || scoreState.autoJudgeActive;
                return {
                    running: Boolean(activeJudge),
                    manualRunning: Boolean(scoreState.recallJudgeJob),
                    autoRunning: Boolean(scoreState.autoJudgeActive),
                    progress: activeJudge?.progress || '',
                    note: autoJudgeNote,
                    deferredCount: scoreState.deferredAutoJudgeLogs.size,
                    queuedCount: scoreState.queuedAutoJudgeLogs.size,
                    cooldownUntil: scoreState.autoJudgeCooldownUntil > Date.now() ? scoreState.autoJudgeCooldownUntil : 0,
                    modelLabel: judgeModelLabel(config),
                    isTavernMain,
                    autoEnabled: Boolean(s.autoJudgeRecall),
                    autoMode: s.autoJudgeMode === 'smart' ? 'smart' : 'always',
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
                backendSyncStatus: storeState.blockedGraphChat===ctx?.chatId?'error':'idle', backendSyncBytes: 0,
                backendSyncError: storeState.blockedGraphChat===ctx?.chatId ? storeState.backendSyncError : '',
                probeStatus: panelState.lastProbeStatus,
                skipSummary
            }
        };
    },
    async saveConfig(patch = {}) {
        const s = getSettings();
        const wasAutoHide = Boolean(s.autoHideCoveredFloors);
        const allowed = ['enabled','pauseBackground', 'memorySort', 'autoCommitments', 'commitmentCooldown', 'consistencyGuard', 'maskAbsentHistory', 'debugLog', 'speakerMode', 'activeSpeaker', 'recentWindowSize', 'topK', 'vectorTimeoutMs', 'vectorWaitMode', 'isolationMode', 'steppedWindow', 'maxPromptChars', 'backfillBatchTokens', 'hideUnresolvedLedger', 'transamWindowOwner', 'transamArchivePolicy', 'coexistApiRefine', 'analysisAccess', 'mergeAbsentPlaceholders', 'autoHideFabWithTransam', 'autoHideCoveredFloors', 'showHaroFab', 'skipRefusedSources', 'autoJudgeRecall', 'autoJudgeMode', 'autoApplyJudgeFeedback', 'realtimeBuildMode', 'uiTheme', 'includeTags', 'includeRegex', 'excludeTags', 'excludeRegex', 'recallV2', 'llmRerank', 'llmRerankSmart', 'llmRerankTimeoutMs', 'llmRerankMinScore', 'nativeChronicle'];
        if (patch.enabled === false) abortActiveRerank();
        if (patch.enabled === false || patch.pauseBackground === true || patch.coexistApiRefine === false ||
            (patch.transamArchivePolicy && patch.transamArchivePolicy !== 'coexist')) {
            abortCoexistBackdropJobs();
        }
        if (patch.enabled === false || patch.pauseBackground === true || patch.nativeChronicle?.enabled === false) {
            chronicleHooks?.abortJobs?.();
        }
        if (patch.llmRerank === false && s.llmRerank) promptState.rerankLruCache?.clear();
        if (patch.enabled === false) pauseRealtimeBuild();
        if (patch.realtimeBuildMode === 'inline') abortSilentJobsForChat();
        if (patch.autoJudgeRecall === false) {
            clearDeferredAutoJudge();
        }
        for (const key of allowed) {
            if (patch[key] !== undefined) {
                if (key==='vectorWaitMode' && !['auto','fixed','fast'].includes(patch[key])) continue;
                if (key==='vectorTimeoutMs' || key==='vectorWaitMode') delete s.vectorPreviousLimit;
                if (key === 'autoJudgeMode' && !['always', 'smart'].includes(patch[key])) continue;
                if(key==='transamWindowOwner'&&!['auto','haro'].includes(patch[key]))continue;
                if (key === 'analysisAccess' && !['off', 'public', 'npc', 'director'].includes(patch[key])) continue;
                if(key==='transamArchivePolicy'&&!['coexist','compatible','annotated','strict'].includes(patch[key]))continue;
                if(key==='realtimeBuildMode'&&!['hybrid','background','inline'].includes(patch[key]))continue;
                if (key === 'memorySort' && !['frequent','rare','newest','oldest'].includes(patch[key])) continue;
                if(key==='uiTheme'&&!['auto','transam','haro-blue','haro-mint','sakura-glow','amber-gold','violet-nebula','cyan-mech','slate-minimal','paper-light'].includes(patch[key]))continue;
                if ((key === 'autoCommitments' || key === 'consistencyGuard' || key === 'coexistApiRefine') && typeof patch[key] !== 'boolean') continue;
                if (key === 'commitmentCooldown' && (!Number.isInteger(patch[key]) || patch[key]<0 || patch[key]>100)) continue;
                if (key === 'recallV2') {
                    if (patch.recallV2 && typeof patch.recallV2 === 'object') {
                        const prev = s.recallV2 && typeof s.recallV2 === 'object' ? { ...s.recallV2 } : {};
                        for (const k of ['queryExpansion', 'mmr', 'strength', 'salience', 'episodes', 'episodeHeaders', 'theoryOfMind', 'reunionAnchor', 'rrfFusion', 'episodeLlmSummary']) {
                            if (typeof patch.recallV2[k] === 'boolean') prev[k] = patch.recallV2[k];
                        }
                        s.recallV2 = prev;
                    }
                    continue;
                }
                if (key === 'nativeChronicle') {
                    if (patch.nativeChronicle && typeof patch.nativeChronicle === 'object' && !Array.isArray(patch.nativeChronicle)) {
                        const prev = normalizeNativeChronicleSettings(s.nativeChronicle);
                        s.nativeChronicle = normalizeNativeChronicleSettings({ ...prev, ...patch.nativeChronicle });
                    }
                    continue;
                }
                if (key === 'llmRerank' || key === 'llmRerankSmart') {
                    if (typeof patch[key] === 'boolean') s[key] = patch[key];
                    continue;
                }
                if (key === 'llmRerankTimeoutMs') {
                    s[key] = normalizeRerankTimeoutMs(patch[key]);
                    continue;
                }
                if (key === 'llmRerankMinScore') {
                    s.llmRerankMinScore = normalizeRerankMinScore(patch[key]);
                    continue;
                }
                s[key] = key === 'topK'
                    ? normalizeTopK(patch[key])
                    : key === 'recentWindowSize'
                        ? normalizeRecentWindowSize(patch[key])
                        : key === 'maxPromptChars'
                            ? normalizeMaxPromptChars(patch[key])
                            : key === 'commitmentCooldown'
                                ? normalizeCommitmentCooldown(patch[key])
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
            uiHooks.syncSidebarAppearance(s);
        }
        if (!wasAutoHide && s.autoHideCoveredFloors) {
            await syncGhostHiddenFloors(getContext());
        }
        if (patch.transamArchivePolicy !== undefined) {
            reconcileTransamSyncState(getContext(), { notify: false });
        }
        if (s.enabled && s.transamArchivePolicy === 'coexist' && s.coexistApiRefine !== false &&
            (patch.transamArchivePolicy === 'coexist' || patch.coexistApiRefine === true)) {
            enqueueCoexistBackdropSync(currentChatId());
        }
        uiHooks.updateStatus();
        return { ...s };
    },
    toggleBackground() {
        const s=getSettings();
        s.pauseBackground=!s.pauseBackground;
        saveSettingsDebounced();
        traceFlow(s.pauseBackground?'paused':'running',-1);
        syncHaroBridgeState();
        if (s.pauseBackground) {
            abortCoexistBackdropJobs();
            chronicleHooks?.abortJobs?.();
        }
        else {
            resumeRecovery();
            if (s.enabled && s.transamArchivePolicy === 'coexist' && s.coexistApiRefine !== false) {
                enqueueCoexistBackdropSync(currentChatId());
            }
        }
        refreshMemoryPanel();
        return s.pauseBackground;
    },
    retrySilentFailures(onlyFloor=null) {
        const ctx = getContext();
        const s = getSettings();
        const canExtract = s.realtimeBuildMode !== 'inline' && (s.summaryApi?.mode || 'tavern') !== 'tavern';
        if (!s.enabled || (!canExtract && ![...buildState.failedSilentJobs.values()].some(job=>
            job.code==='saveFailed' && silentFailureMatches(ctx,job)))) {
            throw Error('请启用哈罗，配置副接口并选择混合或纯后台建图');
        }
        let count = 0;
        for (const [key, job] of [...buildState.failedSilentJobs]) {
            if (job.chatId !== storeState.activeGraphChatId || job.chatId !== ctx?.chatId) continue;
            if (onlyFloor!==null && job.floor!==onlyFloor) continue;
            const saveOnly=job.code==='saveFailed' && matchesTurn(realtimeEventAt(graph,job.floor),job);
            if (!saveOnly && !canExtract) continue;
            buildState.failedSilentJobs.delete(key);
            if (!silentFailureMatches(ctx, job)) continue;
            if (saveOnly) {
                count++;
                void enqueueGraphWrite(ctx.chatId,async()=>{
                    if (!silentFailureMatches(getContext(),job)) return;
                    storeState.activeWriteContext.floor=job.floor;
                    if (await persistCurrentGraph(job.chatId)) traceFlow('resumeSave',job.floor);
                }).catch(()=>recordSilentFailure(job,'本地图谱保存失败',null,{stage:'save'}));
                continue;
            }
            buildState.connectionHold=null;
            enqueueSilentTurnExtraction(job.chatId, job.floor, job.stamp, undefined, true);
            count++;
        }
        refreshMemoryPanel();
        return count;
    },
    async inspectTransam() {
        const ctx = getContext(), id = ctx?.chatId, name = summaryBook(ctx || {});
        if (!id || id !== storeState.activeGraphChatId) throw Error('当前聊天尚未载入');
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
            archiveState.transamReport = { ...baseReport, chatId: id };
            refreshMemoryPanel();
            return baseReport;
        }
        if (typeof ctx.loadWorldInfo !== 'function') {
            throw Error('当前酒馆环境不支持读取总结世界书');
        }
        const pendingSnapshot = archiveState.pendingTransamSync?.chatId === id ? archiveState.pendingTransamSync : null;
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
        archiveState.transamReport = { ...report, chatId: id };
        const synced = reconcileTransamSyncState(liveCtx, { report, pendingSnapshot, notify: false });
        if (synced.changed) {
            syncHaroBridgeState();
            uiHooks.syncHaroFab();
        }
        refreshMemoryPanel();
        return report;
    },
    async syncTransam() {
        if(archiveState.backfillJob)throw Error('请先停止当前记忆任务');
        const ctx = getContext();
        if(!summaryBook(ctx||{}))throw Error('未发现三红总结书');
        if (detectTransAmPresence(ctx, globalThis).busy) {
            const report = await wandActions.inspectTransam();
            return { ...report, syncOutcome: 'busy', syncCompleted: 0 };
        }
        const chatId = ctx.chatId;
        const book = summaryBook(ctx);
        const snapshot = archiveState.pendingTransamSync?.chatId === chatId ? archiveState.pendingTransamSync : null;
        const verified = report => report.units > 0 && report.converted + report.noFactsUnits === report.units && !report.gapFloors?.length &&
            !report.pending && !report.stale && !report.partial &&
            (!snapshot?.batch || report.verifiedBatches?.includes(snapshot.batch)) &&
            archiveState.pendingTransamSync?.chatId !== chatId && !detectTransAmPresence(getContext(), globalThis).busy;
        const before = await wandActions.inspectTransam();
        const s = getSettings();
        const isCoexist = s.transamArchivePolicy === 'coexist';
        const wantBackdrops = isCoexist && s.coexistApiRefine !== false;
        const beforeFilteredSet = new Set(Array.isArray(before.filteredFloors) ? before.filteredFloors : []);
        const beforeUnbuilt = (Array.isArray(before.unbuiltFloors) ? before.unbuiltFloors : []).filter(fl => !beforeFilteredSet.has(fl));
        const coexistNoBackfillNeeded = Boolean(isCoexist && before.units > 0 && !before.stale && beforeUnbuilt.length === 0);
        const isBackdropFailure = res => Boolean(
            res &&
            !res.processed &&
            (res.failed > 0 || (res.ok === false && !['busy', 'aborted', 'tavern_only', 'refine_off'].includes(res.reason)))
        );
        const recordSyncSummary = (payload) => {
            if (currentChatId() === chatId) {
                archiveState.lastTransamSyncResult = { chatId, at: Date.now(), ...payload };
            }
        };
        if (!before.units || coexistNoBackfillNeeded || (!before.pending && !before.stale && !before.partial && !before.gapFloors?.length)) {
            let backdropRes = null;
            if (wantBackdrops && before.coexistBackdrops?.pending > 0) {
                backdropRes = await runCoexistBackdropSync(chatId, { manual: true });
            }
            const after = backdropRes && (backdropRes.processed > 0 || backdropRes.failed > 0)
                ? await wandActions.inspectTransam()
                : before;
            const inputOnly = !after.units && after.inputOnlyUnits > 0 && !after.stale;
            const backdropFailed = isBackdropFailure(backdropRes);
            const syncOutcome = backdropRes?.reason === 'busy' ? 'busy'
                : backdropRes?.reason === 'aborted' ? 'aborted'
                : backdropFailed ? 'backdrop_failed'
                : backdropRes?.processed > 0 ? 'synced'
                : inputOnly ? 'input_only'
                : coexistNoBackfillNeeded ? 'already_covered'
                : !verified(after) ? 'unverified'
                : after.noFactsUnits ? 'no_new_facts' : 'already_covered';
            if (backdropRes && !backdropRes.processed && !backdropRes.failed) {
                recordSyncSummary({
                    kind: 'backdrop',
                    title: '协同共存 · 精细宏观底稿生成',
                    outcome: syncOutcome,
                    summary: backdropFailed
                        ? `生成未完成：${backdropRes.lastError || '请检查记忆分析接口'}`
                        : (backdropRes.lastError || '当前所有归档底稿均已就绪，无需重复生成'),
                    model: backdropRes.model || '',
                    processed: 0,
                    skipped: backdropRes.skipped || 0,
                    failed: 0,
                    lastError: backdropRes.lastError || '',
                    items: Array.isArray(backdropRes.items) ? backdropRes.items : []
                });
            } else if (!backdropRes) {
                recordSyncSummary({
                    kind: isCoexist ? 'backdrop' : 'backfill',
                    title: isCoexist ? '协同共存 · 状态核验' : '三红大总结同步补缺',
                    outcome: syncOutcome,
                    summary: inputOnly
                        ? '归档仅含用户输入，无需单独回填'
                        : (isCoexist ? '所有已建图归档与宏观底稿均已就绪，无需重复操作' : '实时图谱已全覆盖，无需重复抽取'),
                    beforeGaps: [],
                    afterGaps: [],
                    completedUnits: 0,
                    items: []
                });
            }
            if (currentChatId() === chatId && !archiveState.backfillJob && syncOutcome !== 'unverified') {
                archiveState.lastBackfillDiagnostics = null;
                setMemoryProgress(backdropFailed
                    ? `宏观底稿生成失败：${backdropRes.lastError || '请检查记忆分析接口'}`
                    : (backdropRes?.processed > 0
                        ? `已生成 ${backdropRes.processed} 条协同共存纯净宏观底稿`
                        : (inputOnly ? '归档仅含用户输入，无需单独回填' : '三红归档无需重复回填')));
            }
            refreshMemoryPanel();
            return { ...after, syncOutcome, syncCompleted: backdropRes?.processed || 0, coexistBackdropResult: backdropRes };
        }
        const beforeGapList = isCoexist ? [...beforeUnbuilt] : (Array.isArray(before.gapFloors) ? [...before.gapFloors] : []);
        const res = await startBackfill('transam_gaps');
        if (currentChatId() !== chatId || summaryBook(getContext()) !== book) {
            return { ...before, syncOutcome: 'aborted', syncCompleted: 0 };
        }
        let backdropRes = null;
        if (wantBackdrops && !res?.aborted && !res?.skippedBusy) {
            backdropRes = await runCoexistBackdropSync(chatId, { manual: true });
        }
        const report = await wandActions.inspectTransam();
        const afterFilteredSet = new Set(Array.isArray(report.filteredFloors) ? report.filteredFloors : []);
        const afterUnbuilt = (Array.isArray(report.unbuiltFloors) ? report.unbuiltFloors : []).filter(fl => !afterFilteredSet.has(fl));
        const afterGapList = isCoexist ? [...afterUnbuilt] : (Array.isArray(report.gapFloors) ? [...report.gapFloors] : []);
        const resolvedFloors = beforeGapList.filter(fl => !afterGapList.includes(fl));
        const coexistDone = Boolean(isCoexist && !report.stale && afterUnbuilt.length === 0);
        const backdropFailed = isBackdropFailure(backdropRes);
        const syncOutcome = res?.skippedBusy || backdropRes?.reason === 'busy' ? 'busy'
            : (res?.aborted || backdropRes?.reason === 'aborted') ? 'aborted'
            : (backdropFailed && coexistDone) ? 'backdrop_failed'
            : (res?.succeeded && (verified(report) || coexistDone))
                ? ((res.completed > 0 || backdropRes?.processed > 0) ? 'synced' : report.noFactsUnits ? 'no_new_facts' : 'already_covered')
                : 'unverified';
        const parts = [];
        if (Number(res?.completed) > 0) parts.push(`补齐 ${res.completed} 单元`);
        if (resolvedFloors.length > 0) parts.push(`已结清 #${resolvedFloors.slice(0, 6).join('、#')}${resolvedFloors.length > 6 ? '…' : ''}`);
        if (afterGapList.length > 0) parts.push(`仍待补 ${afterGapList.length} 楼（#${afterGapList.slice(0, 6).join('、#')}${afterGapList.length > 6 ? '…' : ''}）`);
        if (backdropRes?.processed > 0) parts.push(`生成 ${backdropRes.processed} 条宏观底稿`);
        if (backdropRes?.failed > 0) parts.push(`底稿失败 ${backdropRes.failed} 条`);
        if (!parts.length) {
            parts.push(syncOutcome === 'aborted' ? '已停止同步'
                : syncOutcome === 'busy' ? '三红运行中，未执行'
                : syncOutcome === 'already_covered' || syncOutcome === 'no_new_facts' ? '归档已核验，无新增缺口'
                : '本次同步未新增有效记忆');
        }
        recordSyncSummary({
            kind: 'backfill',
            title: isCoexist ? '协同共存 · 补缺与底稿生成' : '三红大总结同步补缺',
            outcome: syncOutcome,
            summary: parts.join(' · '),
            model: backdropRes?.model || '',
            completedUnits: Number(res?.completed) || 0,
            beforeGaps: beforeGapList,
            afterGaps: afterGapList,
            resolvedFloors,
            processed: backdropRes?.processed || 0,
            failed: backdropRes?.failed || 0,
            lastError: backdropRes?.lastError || '',
            items: Array.isArray(backdropRes?.items) ? backdropRes.items : []
        });
        refreshMemoryPanel();
        return { ...report, syncOutcome, syncCompleted: (Number(res?.completed) || 0) + (backdropRes?.processed || 0), coexistBackdropResult: backdropRes };
    },
    async refreshCoexistBackdrops({ force = false } = {}) {
        const ctx = getContext();
        const chatId = ctx?.chatId;
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请等待当前聊天载入');
        if (!summaryBook(ctx)) throw Error('未发现三红总结书');
        const res = await runCoexistBackdropSync(chatId, { manual: true, force: Boolean(force) });
        if (currentChatId() === chatId && !res.processed && !res.failed) {
            archiveState.lastTransamSyncResult = {
                chatId,
                at: Date.now(),
                kind: 'backdrop',
                title: force ? '协同共存 · 全部底稿重新生成' : '协同共存 · 精细宏观底稿生成',
                outcome: res.ok ? 'already_covered' : 'backdrop_failed',
                summary: res.lastError || (res.skipped > 0 ? `已跳过 ${res.skipped} 条无需拆分的归档` : '暂无需要重新生成的精细宏观底稿'),
                model: res.model || '',
                processed: 0,
                skipped: res.skipped || 0,
                failed: 0,
                lastError: res.lastError || '',
                items: Array.isArray(res.items) ? res.items : []
            };
        }
        const report = await wandActions.inspectTransam();
        return { ...report, coexistBackdropResult: res };
    },
    async acceptTransamGaps() {
        if (archiveState.backfillJob) throw Error('请先停止当前记忆任务');
        const ctx = getContext();
        const chatId = ctx?.chatId;
        const bookName = summaryBook(ctx || {});
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请等待当前聊天载入');
        if (!bookName) throw Error('未发现三红总结书');
        if (detectTransAmPresence(ctx, globalThis).busy) throw Error('三红大总结运行中，请稍后再操作');
        if (typeof ctx.loadWorldInfo !== 'function') throw Error('当前酒馆环境不支持读取总结世界书');
        const book = await ctx.loadWorldInfo(bookName);
        const liveCtx = getContext() || {};
        if (!book || currentChatId() !== chatId || summaryBook(liveCtx) !== bookName) {
            throw Error('总结书不可用或聊天已切换');
        }
        const storyFilter = currentStoryFilter(getSettings());
        const outcome = await enqueueGraphWrite(chatId, async () => {
            const current = getContext() || {};
            if (currentChatId() !== chatId || summaryBook(current) !== bookName) {
                throw Error('总结书不可用或聊天已切换');
            }
            const res = acceptTransamArchiveGaps(current, bookName, book, graph, { storyFilter });
            if (res.acceptedFloors.length || res.acceptedUnits) {
                await persistCurrentGraph(chatId);
            }
            return res;
        });
        const finalCtx = getContext() || {};
        if (currentChatId() !== chatId || summaryBook(finalCtx) !== bookName) {
            return { acceptedFloors: outcome.acceptedFloors, acceptedUnits: outcome.acceptedUnits };
        }
        reconcileTransamSyncState(finalCtx, { book, bookName, notify: false });
        const report = await wandActions.inspectTransam();
        if (outcome.acceptedFloors.length || outcome.acceptedUnits) {
            const floorLabel = outcome.acceptedFloors.length
                ? `楼层 #${outcome.acceptedFloors.slice(0, 8).join('、#')}${outcome.acceptedFloors.length > 8 ? '…' : ''}`
                : `${outcome.acceptedUnits} 条部分覆盖归档`;
            archiveState.lastTransamSyncResult = {
                chatId,
                at: Date.now(),
                kind: 'accept_gaps',
                title: '已保留现有记忆并清除缺口提醒',
                outcome: 'synced',
                summary: `零 API 收口 ${outcome.acceptedFloors.length} 楼 / ${outcome.acceptedUnits} 条归档（${floorLabel}）`,
                resolvedFloors: [...outcome.acceptedFloors],
                afterGaps: [],
                items: []
            };
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: '已确认保留现有记忆并清除缺口提醒',
                summary: `零 API 消耗收口 ${outcome.acceptedFloors.length} 楼 / ${outcome.acceptedUnits} 条归档（${floorLabel}）`,
                stats: { acceptedFloors: outcome.acceptedFloors, acceptedUnits: outcome.acceptedUnits }
            });
        }
        syncHaroBridgeState();
        refreshMemoryPanel();
        uiHooks.syncHaroFab();
        return { ...report, acceptedFloors: outcome.acceptedFloors, acceptedUnits: outcome.acceptedUnits };
    },
    dismissLastTransamResult() {
        archiveState.lastTransamSyncResult = null;
        refreshMemoryPanel();
    },
    dismissPendingSync() {
        archiveState.pendingTransamSync = null;
        syncHaroBridgeState();
        refreshMemoryPanel();
        uiHooks.syncHaroFab();
        return true;
    },
    dismissInvalidatedBatches() {
        const cid = currentChatId();
        archiveState.invalidatedTransamBatches = archiveState.invalidatedTransamBatches.filter(b => b.chatId !== cid);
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
        uiHooks.updateStatus();
        return { releasedCount: released.length, floors: released, message: `已释放 ${released.length} 个阻塞三红大总结的哈罗隐藏楼层。` };
    },
    inspectRelations({asOf = null} = {}) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId) return null;
        bindCurrentPersona(ctx);
        return relationView(graph,{chatId:ctx.chatId, maxFloor:Math.max(0,(ctx.chat?.length || 0)-1),
            asOf, stamp:relationStamp(ctx)});
    },
    inspectRelationPair(idA, idB, {asOf = null} = {}) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId || !idA || !idB) return null;
        bindCurrentPersona(ctx);
        const maxFloor = Math.max(0, (ctx.chat?.length || 0) - 1);
        const floor = asOf == null || asOf === '' ? null : Math.min(maxFloor, Math.max(0, Math.floor(Number(asOf) || 0)));
        return inspectRelationPair(graph, idA, idB, floor);
    },
    inspectMatrix(limit = 40, options = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) return null;
        const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        bindCurrentPersona(getContext());
        return graph.knowledgeView({chatId, maxFloor, asOf:options.asOf,
            log:options.asOf == null ? wandActions.getMatrixLogState?.() : null}).page(limit, options);
    },
    inspectKnowledge(npcId, factId, asOf = null) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) return null;
        const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        bindCurrentPersona(getContext());
        const detail = graph.knowledgeView({chatId, maxFloor, asOf,
            log:asOf == null ? wandActions.getMatrixLogState?.() : null}).inspect(npcId, factId);
        if (detail && typeof graph.getEpistemicEvolution === 'function') {
            const cutoff = asOf == null ? maxFloor : asOf;
            const arc = graph.getEpistemicEvolution(npcId, factId, cutoff);
            if (arc?.hasEvolution) detail.epistemicArc = arc;
        }
        return detail;
    },
    inspectNpc(npcId, { forMemoryList = false } = {}) {
        const activeProtag = graph.activePersonaId && graph.npcs.has(graph.activePersonaId) && !graph.isNpcArchived?.(graph.activePersonaId) ? graph.activePersonaId : '';
        const firstActiveNpc = activeProtag || Array.from(graph.npcs.keys()).find(id => !graph.isNpcArchived?.(id)) || graph.npcs.keys().next().value || '';
        const target = npcId || resolveActiveNpc() || firstActiveNpc;
        if (!target) return { npcId: '', name: '', aliases: [], abilities: [], items: [], unauthorizedSecretCount: 0, addressForms: { selfTitle: '', outgoing: [], incoming: [] } };
        const resolved = graph.resolveNpcId(target);
        const npcObj = graph.npcs.get(resolved);
        const edges = graph.knowledgeEdges.get(resolved) || new Map();
        const counts = graph.getRecallCounts(resolved);
        const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        const items = [];
        const tierSummary = { core: 0, long_term: 0, episodic: 0, transient: 0, compacted: 0 };
        const openQuestions = [];
        const openQSeen = new Set();
        for (const [fid, stored] of edges) {
            const fact = graph.facts.get(fid);
            if (!fact) continue;
            const event = graph.events.get(fact.eventId);
            const eligible = graph._evidenceAt(resolved, fid);
            const edge = eligible || stored;
            const memoryTier = typeof graph.classifyMemoryTier === 'function' ? graph.classifyMemoryTier(fact, edge) : (fact.isCore ? 'core' : 'episodic');
            const compacted = fact.compacted && typeof fact.compacted === 'object' ? { ...fact.compacted } : null;
            const status = !eligible && !stored.forgotten && !fact.authorRevoked?.includes(resolved)
                ? 'invalid' : graph.knowledgeStatus(resolved, fact, edge);
            if (!['forgotten', 'revoked', 'invalid'].includes(status)) {
                if (Object.hasOwn(tierSummary, memoryTier)) tierSummary[memoryTier]++;
                if (compacted) tierSummary.compacted++;
            }
            let epistemicArc = null;
            const maybeEvo = eligible && !['forgotten', 'revoked', 'invalid'].includes(status) && (
                (Array.isArray(stored.history) && stored.history.length > 0) ||
                Boolean(fact.supersedesFactId) ||
                (Array.isArray(edge.basisFactIds) && edge.basisFactIds.length > 0) ||
                Boolean(edge.conflictRumor) ||
                edge.sourceType === 'INFERRED' ||
                edge.sourceType === 'RUMOR_FALSE'
            );
            if (maybeEvo && typeof graph.getEpistemicEvolution === 'function') {
                const arc = graph.getEpistemicEvolution(resolved, fid, maxFloor);
                if (arc?.hasEvolution) {
                    epistemicArc = arc;
                    if (openQuestions.length < 3 && Array.isArray(arc.openQuestions)) {
                        for (const q of arc.openQuestions) {
                            if (q && !openQSeen.has(q) && openQuestions.length < 3) {
                                openQSeen.add(q);
                                openQuestions.push({ text: q, factId: fid, shortId: fact.shortId || fid, messageId: fact.messageId });
                            }
                        }
                    }
                }
            }
            items.push({
                factId: fact.id,
                recallCount: counts.get(fid) || 0,
                shortId: fact.shortId || fact.id,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                storyTime: graph.normalizeStoryTime(fact.timestamp),
                repairSource: event?.npcRepair || null,
                status,
                sourceStamp: event?.floorStamp || event?.backfill?.stamp || event?.npcRepair?.stamp,
                swipe: event?.swipe,
                content: fact.content,
                distortedContent: edge.distortedContent || null,
                isSecret: Boolean(fact.isSecret),
                isCore: Boolean(fact.isCore),
                memoryTier,
                manualTier: fact.memoryTier || '',
                compacted,
                ...(epistemicArc ? { epistemicArc } : {}),
                entities: Array.isArray(fact.entities) ? [...fact.entities] : [],
                keywords: Array.isArray(fact.keywords) ? [...fact.keywords] : [],
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc || null,
                learnedAtMsg: edge.learnedAtMsg,
                conflictRumor: edge.conflictRumor || null,
                hitCount: Number(edge.hitCount) || 0,
                noiseCount: Number(edge.noiseCount) || 0,
                staleCount: Number(edge.staleCount) || 0,
                learnedTriggers: Array.isArray(edge.learnedTriggers) ? [...edge.learnedTriggers] : [],
                negativeTriggers: Array.isArray(edge.negativeTriggers) ? [...edge.negativeTriggers] : [],
                leakFlag: edge.leakFlag && typeof edge.leakFlag === 'object' ? { ...edge.leakFlag } : null
            });
        }
        const leakAlerts = items
            .filter(it => it.leakFlag && (!it.leakFlag.status || it.leakFlag.status === 'quarantined') && !['forgotten', 'revoked', 'invalid'].includes(it.status))
            .map(it => ({
                factId: it.factId,
                shortId: it.shortId,
                messageId: it.messageId,
                content: it.distortedContent || it.content || '',
                floor: it.leakFlag.floor,
                status: it.leakFlag.status || 'quarantined',
                reason: it.leakFlag.reason || '裁判标记越界知识',
                reviewStatus: it.leakFlag.reviewStatus || '',
                reviewReason: it.leakFlag.reviewReason || '',
                logId: it.leakFlag.logId || ''
            }));
        const autoLeakCorrections = typeof graph.listAutoLeakCorrections === 'function'
            ? graph.listAutoLeakCorrections(resolved)
            : [];
        const npcLearnedAliases = typeof graph.getLearnedAliasesForNpc === 'function'
            ? graph.getLearnedAliasesForNpc(resolved)
            : [];
        const compactedCount = items.filter(it => Boolean(it.compacted)).length;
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
        let emptyReason='';
        if (!items.length && resolved) {
            let seen=false, mentioned=false, rejected=false;
            for (const e of graph.events.values()) {
                if (e.sourceDeleted || e.backfill?.sourceDeleted || e.npcRepair?.sourceDeleted) continue;
                if (e.rejectedPairs?.some(p=>p.npcId===resolved)) { rejected=true; break; }
                if (e.participants?.includes(resolved)) seen=true;
                if (e.trackedNpcs?.includes(resolved)) mentioned=true;
            }
            emptyReason=rejected?'有获知引文未通过核验，可在日志中查看原因。':
                seen?'已有出场记录，暂未核实本人亲历、目击或听闻的事件。':
                mentioned?'正文曾提到这个角色，暂未找到本人获知事件的证据。':'暂无已核实的角色记忆。';
        }
        const aliasInfo = typeof graph.inspectNpcAliases === 'function'
            ? graph.inspectNpcAliases(resolved)
            : { aliasMeta: [], aliasCandidates: [] };
        const rawCommitments = typeof graph.listCommitments === 'function' ? graph.listCommitments({ npcId: resolved }) : [];
        let commitments = rawCommitments;
        const hasCausalCommitment = rawCommitments.some(c => !['fulfilled', 'cancelled', 'breached'].includes(c.status) &&
            ((Array.isArray(c.prerequisites) && c.prerequisites.length > 0) || (Array.isArray(c.dependsOnIds) && c.dependsOnIds.length > 0)));
        if (hasCausalCommitment && typeof graph.evaluateCommitmentCausality === 'function') {
            const visibleRows = typeof graph.collectCommitmentVisibleFacts === 'function'
                ? graph.collectCommitmentVisibleFacts(resolved, maxFloor)
                : null;
            commitments = rawCommitments.map(c => {
                if (['fulfilled', 'cancelled', 'breached'].includes(c.status)) return c;
                if (!c.prerequisites?.length && !c.dependsOnIds?.length) return c;
                const causality = graph.evaluateCommitmentCausality(c.id, resolved, maxFloor, visibleRows ? { visibleRows } : {});
                return causality ? { ...c, causality } : c;
            });
        }
        return {
            npcId: resolved,
            name: npcObj?.name || resolved,
            aliases: npcObj?.aliases || [],
            aliasMeta: aliasInfo.aliasMeta,
            aliasCandidates: aliasInfo.aliasCandidates,
            abilities: npcObj?.abilities || [],
            profile: typeof graph.getNpcProfile === 'function' ? graph.getNpcProfile(resolved) : null,
            continuity: typeof graph.getCharacterContinuity === 'function' ? graph.getCharacterContinuity(resolved, maxFloor) : null,
            relations: currentRelations(graph,resolved),
            addressForms: inspectNpcAddressForms(resolved),
            threads: listNpcThreads(graph,resolved,maxFloor),
            commitments,
            chapters: typeof graph.getNpcChapters === 'function' ? graph.getNpcChapters(resolved) : [],
            items,
            tierSummary,
            openQuestions,
            leakAlerts,
            autoLeakCorrections,
            learnedAliases: npcLearnedAliases,
            compactedCount,
            ...(emptyReason && {emptyReason}),
            ...(!forMemoryList && { unauthorizedSecretCount })
        };
    },
    async consolidateNpcChapters(npcId, { useLlm = true, minFactsPerChapter = 20, keepRecentFloors = 30 } = {}) {
        return manualTask('chapter',graph.resolveNpcId(npcId),[useLlm,minFactsPerChapter,keepRecentFloors],
            (signal,valid)=>consolidateChapters(npcId,{useLlm,minFactsPerChapter,keepRecentFloors},signal,valid));
    },
    async deleteNpcChapter(npcId, chapterId) {
        const chatId = currentChatId();
        if (!npcId || !chapterId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.deleteNpcChapter(npcId, chapterId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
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
    async promoteAddressVariant({ kind = '', npcId = '', from = '', target = '', term = '', stamp = null } = {}) {
        const ctx = getContext(), chatId = ctx?.chatId;
        const cleanTerm = String(term || '').trim();
        if (!cleanTerm || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        bindCurrentPersona(ctx);
        const expected = stamp ?? relationStamp(ctx);
        return enqueueGraphWrite(chatId, async () => {
            const live = getContext();
            bindCurrentPersona(live);
            if (archiveState.backfillJob || expected !== relationStamp(live)) return false;
            const floor = Math.max(0, (live.chat?.length || 0) - 1);
            const label = id => graph.npcs.get(id)?.name || id;
            if (kind === 'selfTitle') {
                if (!npcId || !graph.npcs.has(npcId)) return false;
                const res = graph.updateNpcProfile(npcId, { selfTitle: cleanTerm }, {
                    floor, source: 'manual', recordRevision: true, promote: true, allowAbilities: false
                });
                if (!res?.changed) return false;
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'profile',
                    title: `称呼设定 · ${label(npcId)}`,
                    summary: `已将「${cleanTerm}」设为最近常用自称`
                });
                uiHooks.updateStatus();
                return true;
            }
            if (kind === 'relation') {
                if (!from || !target || !graph.npcs.has(from)) return false;
                const res = graph.updateNpcRelation(from, target, { addressAs: cleanTerm }, {
                    floor, source: 'manual', recordRevision: true, promote: true
                });
                if (!res?.changed) return false;
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'relation',
                    title: `称呼设定 · ${label(from)} → ${label(res.target || target)}`,
                    summary: `已将「${cleanTerm}」设为最近常用称呼`
                });
                uiHooks.updateStatus();
                return true;
            }
            return false;
        });
    },
    async removeAddressVariant({ kind = '', npcId = '', from = '', target = '', term = '', stamp = null } = {}) {
        const ctx = getContext(), chatId = ctx?.chatId;
        const cleanTerm = String(term || '').trim();
        if (!cleanTerm || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        bindCurrentPersona(ctx);
        const expected = stamp ?? relationStamp(ctx);
        return enqueueGraphWrite(chatId, async () => {
            const live = getContext();
            bindCurrentPersona(live);
            if (archiveState.backfillJob || expected !== relationStamp(live)) return false;
            let ok = false;
            if (kind === 'selfTitle' && npcId) {
                ok = Boolean(graph.removeSelfTitleVariant?.(npcId, cleanTerm)?.changed);
            } else if (kind === 'relation' && from && target) {
                ok = Boolean(graph.removeAddressVariant?.(from, target, cleanTerm)?.changed);
            }
            if (!ok) return false;
            await persistCurrentGraph(chatId);
            uiHooks.updateStatus();
            return true;
        });
    },
    commitmentStamp() { return relationStamp(getContext()); },
    listCommitments(opts = {}) {
        return typeof graph.listCommitments === 'function' ? graph.listCommitments(opts) : [];
    },
    async addCommitment(opts = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const floor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : 0;
            const added = graph.addCommitment({...opts, createdAtMsg:floor, source:'manual',
                createdStoryTime:graph.calendarAt(floor,usesTransAmCalendar())});
            if (!added) throw Error('请填写约定内容并指定至少一位知情角色');
            const settled = settlePendingFloor(graph, floor, ctx);
            await persistCurrentGraph(chatId);
            if (settled) await syncGhostHiddenFloors(getContext());
            if (settled) reconcileTransamSyncState(getContext(), { notify: false });
            recordMemoryOp(chatId, {
                opType: 'commitment',
                floor,
                title: `新增约定/伏笔 · ${added.knowers.map(id=>graph.npcs.get(id)?.name || id).join('、')}`,
                summary: added.content.slice(0, 70)
            });
            uiHooks.updateStatus();
            return added;
        });
    },
    async resolveCommitment(commitmentId, status = 'fulfilled', patch = {}, npcId = '') {
        const chatId = currentChatId();
        if (!commitmentId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const floor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : null;
            const own = graph.listCommitments({npcId,atFloor:floor}).find(c=>c.id===commitmentId);
            if (!own) return false;
            const update = {...patch};
            if (update.triggerTime !== undefined && update.triggerTime !== own.triggerTime) {
                update.createdStoryTime = graph.calendarAt(floor,usesTransAmCalendar());
            }
            const ok = graph.resolveCommitment(commitmentId, {
                status,floor,knowers:npcId ? [npcId] : null,patch:update,source:'manual'
            });
            if (ok) {
                const settled = Number.isInteger(floor) && settlePendingFloor(graph, floor, ctx);
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                recordMemoryOp(chatId, {
                    opType: 'commitment',
                    floor,
                    title: ({cancelled:'约定已作废',fulfilled:'约定已兑现',breached:'已失约',
                        partial:'约定部分履行',progress:'约定进行中'})[status] || '更新约定',
                    summary: graph.commitments.get(commitmentId)?.content?.slice(0, 70) || commitmentId
                });
                uiHooks.updateStatus();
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
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.clearEdgeFeedback(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async dismissEdgeLeakFlag(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.dismissEdgeLeakFlag(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async removeLearnedAlias(term, npcId = '') {
        const chatId = currentChatId();
        if (!term || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.removeLearnedAlias(term, npcId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async undoAutoLeakCorrection(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { ok: false, restoredCount: 0 };
        return enqueueGraphWrite(chatId, async () => {
            const res = graph.undoAutoLeakCorrection(npcId, factId);
            if (res?.ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'leak_review_undo',
                    floor: Number.isInteger(res.record?.factFloor) ? res.record.factFloor : null,
                    title: `撤销越界自动纠正 · ${res.record?.shortId || factId}`,
                    summary: `已还原「${npcId}」等共 ${res.restoredCount} 条记忆授权，后续同轮评分不再重复撤销`,
                    stats: { npcId, factId, restoredCount: res.restoredCount }
                });
                uiHooks.updateStatus();
            }
            return res || { ok: false, restoredCount: 0 };
        });
    },
    async confirmAutoLeakCorrection(npcId, factId) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.confirmAutoLeakCorrection(npcId, factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async compactLowValueMemories(options = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { compacted: 0, changed: false };
        return enqueueGraphWrite(chatId, async () => {
            const maxFloor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
            const res = graph.compactTransientMemories({ currentFloor: maxFloor, ...options });
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'memory_compact',
                    floor: maxFloor,
                    title: '长期记忆可逆精简',
                    summary: `已将 ${res.compacted} 条老化低价值临时记忆移出常规召回（原记录完整保留，可随时一键恢复）`,
                    stats: { compacted: res.compacted, checked: res.checked }
                });
                uiHooks.updateStatus();
            }
            return res || { compacted: 0, changed: false };
        });
    },
    async restoreCompactedFact(factId) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.restoreCompactedMemory(factId);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async restoreAllCompactedFacts() {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return 0;
        return enqueueGraphWrite(chatId, async () => {
            const count = graph.restoreAllCompactedMemories();
            if (count > 0) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return count;
        });
    },
    async setFactMemoryTier(factId, tier) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.setFactMemoryTier(factId, tier);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async compareRecallLog(logId) {
        const cid = currentChatId();
        if (!cid || cid !== storeState.activeGraphChatId || !memoryLogStore) throw Error('当前聊天图谱尚未载入');
        const entry = memoryLogStore.getEntry(cid, logId);
        if (!entry || entry.kind !== 'recall' || entry.recallSkipped) throw Error('未找到可对比的召回日志');
        const s = getSettings();
        const topK = normalizeTopK(s.topK);
        const maxPromptChars = normalizeMaxPromptChars(Number(s.maxPromptChars) || 3200);
        const floor = Number.isInteger(entry.retrievalMsgId)
            ? entry.retrievalMsgId
            : (Number.isInteger(entry.floor) ? entry.floor : 0);
        const queryText = String(entry.queryText || '');
        const scopedText = (Number.isInteger(entry.queryStart) && entry.queryStart >= 0 && entry.queryStart < queryText.length)
            ? queryText.slice(entry.queryStart)
            : queryText;
        const querySegments = scopedText ? { currentText: scopedText, recentTexts: [] } : null;
        const recallOpts = { ...s.recallV2, queryVector: null, autoCommitments: false };
        const presentNpcs = Array.isArray(entry.presentNpcs) ? entry.presentNpcs : [];
        let afterItems = [];
        if (entry.isSceneMode) {
            const requested = (Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : [])
                .map(n => graph.resolveNpcId(n))
                .filter(n => n && graph.npcs.has(n));
            if (!requested.length) throw Error('该日志缺少群像角色列表');
            const outMerged = [];
            await graph.buildSceneEpistemicPrompt(requested, floor, queryText, {
                presetCalendar: usesTransAmCalendar(),
                topK,
                maxPromptChars,
                recallOptions: recallOpts,
                presentNpcs,
                turnText: scopedText,
                ...(querySegments ? { querySegments } : {}),
                outSceneMerged: outMerged,
                customPrompts: s.customPrompts
            });
            afterItems = outMerged.map(recallDisplayItem);
        } else {
            const resolvedNpc = graph.resolveNpcId(entry.speaker);
            if (!resolvedNpc || !graph.npcs.has(resolvedNpc)) throw Error('未找到日志对应的活跃角色');
            const res = await graph.retrieveContextForNpc({
                npcId: resolvedNpc,
                queryText,
                currentMsgId: floor,
                topK,
                queryContext: { presentNpcs, turnText: scopedText, ...(querySegments ? { querySegments } : {}) },
                recallOptions: recallOpts
            });
            const emitted = [];
            graph.buildEpistemicPrompt({
                npcId: resolvedNpc,
                activeFacts: res.activeFacts,
                coreFacts: res.coreFacts,
                historicalFacts: res.historicalFacts,
                maxPromptChars,
                recallOptions: recallOpts,
                outEmittedFacts: emitted,
                presetCalendar: usesTransAmCalendar(),
                queryText,
                queryContext: { presentNpcs, queryText, currentMsgId: floor },
                customPrompts: s.customPrompts
            });
            const emittedSet = new Set(emitted.map(f => f.factId));
            afterItems = (res.activeFacts || []).map(it => ({
                factId: it.factId,
                shortId: it.shortId || it.factId,
                npcId: resolvedNpc,
                messageId: it.messageId,
                effectiveText: it.effectiveText || '',
                score: Math.round((Number(it.score) || 0) * 1000) / 1000,
                scoreBreakdown: it.scoreBreakdown || null,
                emitted: emittedSet.has(it.factId)
            }));
        }
        const keyOf = it => (entry.isSceneMode && it.npcId ? `${it.npcId}::${it.factId}` : String(it.factId));
        const beforeEmitted = (Array.isArray(entry.items) ? entry.items : []).filter(it => it?.emitted);
        const afterEmitted = afterItems.filter(it => it?.emitted);
        const beforeMap = new Map(beforeEmitted.map(it => [keyOf(it), it]));
        const afterMap = new Map(afterEmitted.map(it => [keyOf(it), it]));
        const promoted = afterEmitted.filter(it => !beforeMap.has(keyOf(it)));
        const demoted = beforeEmitted.filter(it => !afterMap.has(keyOf(it)));
        const keptCount = afterEmitted.length - promoted.length;
        return {
            ok: true,
            logId,
            beforeCount: beforeEmitted.length,
            afterCount: afterEmitted.length,
            keptCount,
            promoted: promoted.slice(0, 8),
            demoted: demoted.slice(0, 8),
            afterItems: afterEmitted.slice(0, 10)
        };
    },
    async runRecallPlayground(opts = {}) {
        const cid = currentChatId();
        if (!cid || cid !== storeState.activeGraphChatId) throw Error('当前聊天图谱尚未载入');
        const ctx = getContext();
        const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const s = getSettings();
        const queryText = String(opts.queryText || '').trim();
        const currentLocation = String(opts.currentLocation || '').trim() || inferLatestSceneLocation(rawChat, rawChat.length);
        const topK = normalizeTopK(Number(opts.topK) || s.topK);
        const maxPromptChars = normalizeMaxPromptChars(Number(opts.maxPromptChars) || Number(s.maxPromptChars) || 3200);
        // A sandbox query can use the configured vector policy, but never a
        // paid language-model rerank or an actual turn's logs and counters.
        const version = graph.graphVersion;
        const current = () => currentChatId() === cid && storeState.activeGraphChatId === cid && graph.graphVersion === version;
        const lookup = turnVectorLookup(s, null, cid, current);
        const recallOpts = { ...s.recallV2, queryVector:lookup.queryVector,
            autoCommitments:s.autoCommitments, commitmentCooldown:s.commitmentCooldown };
        const checkView = () => {
            if (!current()) throw Error('聊天或图谱已变化，请重新预演');
        };
        const isSceneMode = Boolean(opts.isSceneMode);
        const playgroundSegments = queryText ? { currentText: queryText, recentTexts: [] } : null;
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
            const reunionAnchors = [];
            const prompt = await graph.buildSceneEpistemicPrompt(requested, rawChat.length, queryText, {
                presetCalendar: usesTransAmCalendar(),
                topK,
                maxPromptChars,
                recallOptions: recallOpts,
                presentNpcs: observed,
                focusNpcs, turnText: queryText,
                ...(playgroundSegments ? { querySegments: playgroundSegments } : {}),
                currentLocation,
                outInjectedByNpc: outInjected,
                outCommitmentReminders:wokenCommitments,
                outRecallDetails: outDetails,
                outSceneMerged: outMerged,
                outReunionAnchors: reunionAnchors,
                customPrompts: s.customPrompts
            });
            checkView();
            return {
                ok: true,
                isSceneMode: true,
                sceneNpcs: requested,
                focusNpcs,
                currentLocation,
                prompt,
                items: outMerged.map(recallDisplayItem),
                wokenCommitments,
                reunionAnchors,
                elapsedMs: Math.round(Math.max(0, nowMs() - t0))
            };
        }

        const activeProtag = graph.activePersonaId && graph.npcs.has(graph.activePersonaId) && !graph.isNpcArchived?.(graph.activePersonaId) ? graph.activePersonaId : '';
        const firstActiveNpc = activeProtag || Array.from(graph.npcs.keys()).find(id => !graph.isNpcArchived?.(id)) || '';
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
            queryContext: { presentNpcs, turnText: queryText, ...(playgroundSegments ? { querySegments: playgroundSegments } : {}) },
            recallOptions: recallOpts,
            outMeta: meta
        });
        checkView();
        const emitted = [];
        const wokenCommitments = [];
        const reunionAnchors = [];
        const prompt = graph.buildEpistemicPrompt({
            outCommitmentReminders:wokenCommitments,
            outReunionAnchors: reunionAnchors,
            npcId: resolvedNpc,
            activeFacts: res.activeFacts,
            coreFacts: res.coreFacts,
            historicalFacts: res.historicalFacts,
            maxPromptChars,
            recallOptions: recallOpts,
            outEmittedFacts: emitted,
            presetCalendar: usesTransAmCalendar(),
            queryText,
            queryContext: { presentNpcs, queryText, currentLocation, currentMsgId: rawChat.length },
            customPrompts: s.customPrompts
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
            reunionAnchors,
            relations: currentRelations(graph, resolvedNpc),
            profile: graph.getNpcProfile(resolvedNpc),
            elapsedMs: Math.round(Math.max(0, nowMs() - t0))
        };
    },
    explainRecallMiss(opts = {}) {
        const cid = currentChatId();
        if (!cid || cid !== storeState.activeGraphChatId) {
            return { ok: false, error: '当前聊天图谱尚未载入', results: [] };
        }
        const ctx = getContext();
        const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const s = getSettings();
        const topK = normalizeTopK(Number(opts.topK) || s.topK);
        const maxPromptChars = normalizeMaxPromptChars(Number(opts.maxPromptChars) || Number(s.maxPromptChars) || 3200);
        const logEntry = opts.logId && memoryLogStore ? memoryLogStore.getEntry(cid, opts.logId) : null;
        const activeProtag = graph.activePersonaId && graph.npcs.has(graph.activePersonaId) && !graph.isNpcArchived?.(graph.activePersonaId) ? graph.activePersonaId : '';
        const firstActiveNpc = activeProtag || Array.from(graph.npcs.keys()).find(id => !graph.isNpcArchived?.(id)) || '';
        const rawSpeaker = String(opts.speaker || logEntry?.speaker || '').trim() || resolveActiveNpc() || firstActiveNpc;
        const resolvedNpc = graph.resolveNpcId(rawSpeaker);
        const turnQuery = String(opts.queryText ?? logEntry?.queryText ?? '').trim();
        const currentMsgId = Number.isInteger(opts.currentMsgId)
            ? opts.currentMsgId
            : (Number.isInteger(logEntry?.retrievalMsgId) ? logEntry.retrievalMsgId : rawChat.length);
        const presentNpcs = Array.isArray(opts.presentNpcs) && opts.presentNpcs.length
            ? opts.presentNpcs
            : (Array.isArray(logEntry?.presentNpcs) && logEntry.presentNpcs.length
                ? logEntry.presentNpcs
                : (resolvedNpc ? resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, currentMsgId) : []));
        const sliceLen = Math.min(rawChat.length, Number.isFinite(currentMsgId) ? currentMsgId : rawChat.length);
        const chatSlice = rawChat.slice(0, sliceLen);
        const floors = chatSlice.map((_, i) => i);
        const recentWindow = Math.max(4, Number(s.recentWindowSize) || 16);
        const rawCutoff = Math.max(0, chatSlice.length - recentWindow);
        const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        const visibleFloors = (chatSlice.length && resolvedNpc && !opts.ignoreRecentWindow && typeof computeVisibleFullFloors === 'function')
            ? computeVisibleFullFloors(chatSlice, floors, rawChat, cutoff, resolvedNpc, false, s, graph)
            : null;
        return graph.diagnoseFactRecall({
            npcId: resolvedNpc,
            target: String(opts.target || '').trim(),
            turnQuery,
            currentMsgId,
            topK,
            maxPromptChars,
            queryContext: { presentNpcs, turnText: turnQuery, queryText: turnQuery },
            recallOptions: { ...s.recallV2, autoCommitments: false },
            visibleFullFloors: visibleFloors instanceof Set && visibleFloors.size ? visibleFloors : null,
            hiddenFloorCeiling: null
        });
    },
    dismissGuardFinding(opts = {}) {
        const cid = currentChatId();
        if (!cid) return { ok: false, error: '未打开聊天' };
        const floor = Number.isInteger(Number(opts.floor)) ? Number(opts.floor) : null;
        const recordId = String(opts.recordId || '').trim();
        const logId = String(opts.logId || '').trim();
        dismissGuardFinding(guardState, cid, { floor, recordId });
        if (logId && memoryLogStore?.updateOpStats) {
            memoryLogStore.updateOpStats(cid, logId, { guardStatus: 'dismissed' });
        }
        refreshMemoryPanel();
        return { ok: true };
    },
    armGuardRegenerate(opts = {}) {
        const cid = currentChatId();
        if (!cid) return { ok: false, triggered: false, error: '未打开聊天' };
        const floor = Number.isInteger(Number(opts.floor)) ? Number(opts.floor) : null;
        const recordId = String(opts.recordId || '').trim();
        const logId = String(opts.logId || '').trim();
        const entry = logId && memoryLogStore ? memoryLogStore.getEntry(cid, logId) : null;
        const fallbackFindings = Array.isArray(entry?.stats?.findings) ? entry.stats.findings.map(f => ({
            ...f,
            calibrationHint: f.kind === 'secret_leak'
                ? `【视角校准】${f.npcName || f.npcId || '该角色'}对未亲历的隐秘事项不知情，若上轮口误请自然圆回试探、猜测或转移话题。`
                : `【状态校准】${f.summary || '请按既有角色状态保持连续性。'}`
        })) : [];
        const armed = armGuardRegeneration(guardState, cid, { floor, recordId, findings: fallbackFindings });
        if (!armed.ok) {
            return { ok: false, triggered: false, error: '该条告警已过期或无可注入校准项' };
        }
        if (logId && memoryLogStore?.updateOpStats) {
            memoryLogStore.updateOpStats(cid, logId, { guardStatus: 'armed' });
        }
        let triggered = false;
        const ctx = getContext();
        const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const lastRealIdx = rawChat.findLastIndex(m => m && !m.is_system);
        const canAutoRegen = Number.isInteger(armed.floor) && lastRealIdx === armed.floor && !rawChat[lastRealIdx]?.is_user;
        if (canAutoRegen) {
            try {
                if (typeof hostScript?.Generate === 'function') {
                    void hostScript.Generate('regenerate');
                    triggered = true;
                } else if (typeof globalThis?.Generate === 'function') {
                    void globalThis.Generate('regenerate');
                    triggered = true;
                } else if (typeof document !== 'undefined') {
                    const btn = document.querySelector('#option_regenerate');
                    if (btn && typeof btn.click === 'function') {
                        btn.click();
                        triggered = true;
                    }
                }
            } catch {
                triggered = false;
            }
        }
        refreshMemoryPanel();
        return {
            ok: true,
            triggered,
            floor: armed.floor,
            message: triggered ? '已携带状态校准触发重生成' : '纠偏校准已就绪，请点击重生成即可生效'
        };
    },
    inspectNpcDetails(npcId) {
        const ctx=getContext();
        if (!ctx?.chatId || ctx.chatId!==storeState.activeGraphChatId || !graph.npcs.has(npcId)) return null;
        const floor=Math.max(0,(ctx.chat?.length || 0)-1);
        const structured = graph.getStructuredNpcProfile(npcId,floor);
        if (!structured) return null;
        return {
            ...structured,
            continuity: typeof graph.getCharacterContinuity === 'function' ? graph.getCharacterContinuity(npcId, floor) : null
        };
    },
    inspectNpcProfileHistory(npcId) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId || !graph.npcs.has(npcId)) return null;
        const floor = Math.max(0, (ctx.chat?.length || 0) - 1);
        const row = ctx.chat?.[floor];
        return {
            ...graph.getNpcProfileHistory(npcId),
            activity:graph.getNpcActivity(npcId,floor), revision:graph.graphVersion,
            floor, chatId: ctx.chatId, stamp: floorIdentity(row), swipe: row?.swipe_id ?? 0
        };
    },
    async saveNpcProfile(npcId, profilePatch = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        const { __profileEdit: edit, ...fields } = profilePatch;
        if (edit && (edit.chatId !== chatId || edit.npcId !== npcId)) return false;
        const allHistory = edit?.scope === 'all';
        const floor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
        return enqueueGraphWrite(chatId, async () => {
            if (archiveState.backfillJob || !graph.npcs.has(npcId)) return false;
            const chat = getContext()?.chat;
            const row = chat?.[floor];
            if (!allHistory && (Math.max(0, (chat?.length || 0) - 1) !== floor || (edit && (
                edit.floor !== floor || edit.stamp !== floorIdentity(row) || edit.swipe !== (row?.swipe_id ?? 0)
            )))) return false;
            const current = graph.getNpcProfile(npcId);
            const view = edit?.structured ? {...current,...graph.getStructuredNpcProfile(npcId,floor).fields} : current;
            if (edit && Object.keys(fields).some(key => (view[key] ?? '') !== (edit.before?.[key] ?? ''))) return false;
            const res = graph.updateNpcProfile(npcId, fields, {
                projected:Object.keys(fields).filter(key=>(view[key] ?? '')!==(current[key] ?? '')),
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
                uiHooks.updateStatus();
            }
            return Boolean(res?.npcId);
        });
    },
    async allowProfileUpdate(id,key) {
        const cid=currentChatId();
        return enqueueGraphWrite(cid,async()=>{
            const profile=graph.npcs.get(id)?.profile;
            const current=graph.getNpcProfile(id);
            if (!profile || (!current.protectedFields.includes(key) && !current.manualFields?.includes(key))) return false;
            const list = (profile.allowUpdates ??= []);
            if (!list.includes(key)) list.push(key);
            profile.loreSeeded=false;
            profile.loreStatus='waiting';
            graph.graphVersion++;
            return persistCurrentGraph(cid);
        });
    },
    async seedNpcProfileFromLore(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) {
            throw Error('请先打开聊天并结束正在运行的记忆任务');
        }
        const ctx = getContext();
        const floorIndex = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : 0;
        return manualTask('profiles',npcId,floorIndex,signal=>
            syncNpcProfileFromLore(chatId,npcId,{floorIndex,force:true,signal}));
    },
    async setNpcLoreStage(npcId, stageId) {
        const chatId = currentChatId();
        if (!npcId || !stageId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) {
            throw Error('请先打开聊天并结束正在运行的记忆任务');
        }
        const ctx = getContext();
        const floorIndex = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : 0;
        return manualTask('profiles', npcId, floorIndex, signal =>
            setNpcLoreStage(chatId, npcId, stageId, { signal }));
    },
    async updateFact(factId, patch = {}) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            const original = fact?.content;
            const ok = graph.updateFact(factId, patch);
            if (ok) {
                if (fact) fact.authorOriginalContent ??= original;
                const settled = Number.isInteger(fact?.messageId) && settlePendingFloor(graph, fact.messageId, getContext());
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                recordMemoryOp(chatId, {
                    opType: 'fact_edit',
                    title: `精修记忆 · ${factId}`,
                    summary: typeof patch.content === 'string' ? patch.content.slice(0, 60) : '已更新秘密标记或时间'
                });
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async toggleFactCore(factId, isCore) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { ok: false, isCore: false };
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
                uiHooks.updateStatus();
            }
            return { ok, factId: fact.id, isCore: ok ? nextCore : Boolean(fact.isCore) };
        });
    },
    async editFactAndNpcEdge(factId, npcId, patch = {}) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { ok: false, changed: false };
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            const original = fact?.content;
            const res = graph.editFactAndNpcEdge(factId, npcId, patch);
            let tierChanged = false;
            if (patch.memoryTier !== undefined && typeof graph.setFactMemoryTier === 'function') {
                tierChanged = Boolean(graph.setFactMemoryTier(factId, patch.memoryTier));
            }
            const changed = Boolean(res?.changed || tierChanged);
            if (changed) {
                if (fact && res?.changed) fact.authorOriginalContent ??= original;
                const settled = Number.isInteger(fact?.messageId) && settlePendingFloor(graph, fact.messageId, getContext());
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                recordMemoryOp(chatId, {
                    opType: 'fact_edit',
                    title: `精修记忆 · ${factId}`,
                    summary: typeof patch.content === 'string' ? patch.content.slice(0, 60) : '已更新事实与角色认知边'
                });
                uiHooks.updateStatus();
            }
            return { ...(res || { ok: Boolean(fact) }), ok: Boolean(res?.ok || tierChanged), changed };
        });
    },
    async addManualFact(opts = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async () => {
            const ctx = getContext();
            const defaultFloor = Array.isArray(ctx?.chat) && ctx.chat.length ? Math.max(0, ctx.chat.length - 1) : 0;
            const floor = Number.isInteger(Number(opts.messageId)) ? Number(opts.messageId) : defaultFloor;
            const res = graph.addManualFact({ messageId: defaultFloor, ...opts });
            const settled = settlePendingFloor(graph, floor, ctx);
            await persistCurrentGraph(chatId);
            if (settled) await syncGhostHiddenFloors(getContext());
            recordMemoryOp(chatId, {
                opType: 'fact_add',
                floor,
                title: `手动添加记忆 · ${res.shortId}`,
                summary: String(opts.content || '').slice(0, 60)
            });
            uiHooks.updateStatus();
            return res;
        });
    },
    async grantManualKnowledge(npcId, factId, opts = {}) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const fact = graph.resolveFactRef(factId);
            const ok = graph.grantManualKnowledge(npcId, factId, opts);
            if (ok) {
                const date = opts.learnedAtMsg != null && opts.learnedAtMsg !== ''
                    ? Number(opts.learnedAtMsg) : graph.knowledgeAt(npcId, factId)?.learnedAtMsg;
                const settled = Number.isInteger(fact?.messageId) && settlePendingFloor(graph, fact.messageId, getContext());
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                reconcileTransamSyncState(getContext(), { notify: false });
                recordMemoryOp(chatId, {
                    opType: 'tell',
                    floor: Number.isInteger(date) ? date : null,
                    title: `手动授予知情 · ${npcId}`,
                    summary: `已为「${npcId}」设置知情权限（${opts.sourceType || 'WITNESS'}）`
                });
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    beliefsFor(npcId, factId, maxFloor = Infinity) {
        return storeState.activeGraphChatId && currentChatId() === storeState.activeGraphChatId
            ? graph.beliefsFor(npcId, factId, maxFloor) : [];
    },
    async setBelief(npcId, factId, { targetNpcId, stance, evidence, observedAtMsg } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        const floor = observedAtMsg ?? (getContext()?.chat?.length ?? 0) - 1;
        const row = getContext()?.chat?.[floor];
        if (!row) return false;
        const stamp = floorStamp(row);
        const swipe = row.swipe_id ?? 0;
        return enqueueGraphWrite(chatId, async () => {
            const live = getContext()?.chat?.[floor];
            if (chatId !== currentChatId() || chatId !== storeState.activeGraphChatId || archiveState.backfillJob ||
                !live || floorStamp(live) !== stamp || (live.swipe_id ?? 0) !== swipe) return false;
            const ok = graph.recordBelief({ npcId, factId, targetNpcId, stance, evidence, observedAtMsg: floor, source: 'manual' });
            if (!ok) return false;
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'belief', floor,
                title: stance === 'clear' ? '清除主观判断' : '更新主观判断', summary: npcId + ' → ' + targetNpcId });
            uiHooks.updateStatus();
            return true;
        });
    },
    async resolveAuditDuplicate(keepFactId, dropFactId) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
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
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async resolveAuditConflict(newerFactId, olderFactId) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.resolveAuditConflict(newerFactId, olderFactId);
            if (ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检消解状态冲突', summary: `已将 ${newerFactId} 标记为覆盖 ${olderFactId} 的最新状态` });
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async chainStateEvolution(factIds = []) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { ok: false, changed: false, linkedCount: 0 };
        return enqueueGraphWrite(chatId, async () => {
            const res = graph.chainStateEvolution(factIds);
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检串链历史状态', summary: `已按楼层顺序串链 ${res.linkedCount} 处历史状态演进` });
                uiHooks.updateStatus();
            }
            return { ok: Boolean(res?.changed), ...res };
        });
    },
    async chainAllStateEvolutions() {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return { ok: false, changed: false, linkedCount: 0 };
        return enqueueGraphWrite(chatId, async () => {
            // P2 #11: 使用无截断上限的全量演进分组，防止超过 100 组的老存档遗漏后续分组
            const audit = auditMemory(graph, { maxItems: Infinity });
            const groups = Array.isArray(audit?.stateEvolutions) ? audit.stateEvolutions : [];
            const res = graph.chainAllStateEvolutions(groups);
            if (res?.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'fact_edit', title: '体检一键串链全部历史演进', summary: `已按时间顺序串链 ${groups.length} 组共 ${res.linkedCount} 处状态变更` });
                uiHooks.updateStatus();
            }
            return { ok: Boolean(res?.changed), groupCount: groups.length, ...res };
        });
    },
    async addNpc(name) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) throw Error('请先打开聊天并结束记忆任务');
        const cleanName = typeof name === 'string' ? name.trim() : '';
        let preloadedLore = null;
        if (cleanName && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
            const resolvedBefore = graph.resolveNpcId(cleanName);
            if (!graph.npcs.has(resolvedBefore)) {
                try {
                    preloadedLore = await prepareTurnLoreSeeds(getContext(), chatId, [cleanName], {
                        floorIndex: null,
                        encounterText: '',
                        allowLlm: true,
                        allowExcluded: true,
                        targetGraph: graph
                    });
                } catch (err) {
                    log('新增角色世界书预拉取失败，继续登记角色:', cleanName, err?.message || err);
                }
            }
        }
        return enqueueGraphWrite(chatId, async()=>{
            if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || archiveState.backfillJob) {
                throw Error('请先打开聊天并结束记忆任务');
            }
            const resolvedBefore = graph.resolveNpcId(name);
            const existed = graph.npcs.has(resolvedBefore);
            const id=graph.addTrackedNpc(name);
            if (!id) throw Error('角色添加失败');
            if (!existed && preloadedLore) {
                applyLoreSeedToNpc(graph, id, preloadedLore, { floor: null, recordRevision: false, chatId });
            }
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_add', title: `新增跟踪角色 · ${id}`, summary: `已登记角色「${id}」` });
            uiHooks.updateStatus();
            return id;
        });
    },
    async deleteNpc(npcId) {
        const chatId=currentChatId();
        if (!chatId || chatId!==storeState.activeGraphChatId || archiveState.backfillJob) throw Error('请先打开聊天并结束记忆任务');
        return enqueueGraphWrite(chatId, async()=>{
            const ok=graph.removeNpc(npcId);
            if(ok) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, { opType: 'npc_delete', title: `删除角色 · ${npcId}`, summary: `已移除角色「${npcId}」并加入排除自动登记名单` });
            }
            uiHooks.updateStatus();
            return ok;
        });
    },
    async archiveNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        return enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) throw Error('当前聊天已切换，归档已取消');
            const resolved = graph.archiveNpc(npcId);
            if (!resolved) throw Error('未找到可移入背景的角色');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_archive', title: `移入背景角色 · ${resolved}`, summary: `已将「${resolved}」移入背景区（保留历史与别名，可随时恢复）` });
            uiHooks.updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
    },
    async restoreNpc(npcId) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        return enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) throw Error('当前聊天已切换，恢复已取消');
            const resolved = graph.restoreNpc(npcId);
            if (!resolved) throw Error('角色未在背景区或不存在');
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, { opType: 'npc_restore', title: `恢复活跃角色 · ${resolved}`, summary: `已将「${resolved}」恢复到活跃角色列表` });
            uiHooks.updateStatus();
            return { ok: true, chatId, npcId: resolved };
        });
    },
    listNarratorCandidates(chatId) {
        const cid = chatId || currentChatId();
        if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId) return [];
        return typeof graph.listNarratorCandidates === 'function' ? graph.listNarratorCandidates() : [];
    },
    async setNarratorBackground(chatId, factId, enabled, secretConfirmed = false, expected = null) {
        const cid = chatId || currentChatId();
        if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId) throw Error('聊天已切换，请重新打开事实详情');
        const saved = await enqueueGraphWrite(cid, async () => {
            if (archiveState.backfillJob) throw Error('请等待当前回填完成');
            const fact = graph.resolveFactRef(factId);
            if (!fact) throw Error('这条事实已移除，请刷新列表');
            if (expected) {
                const event=graph.events.get(fact.eventId);
                if (!event || graph.isFactSourceDeleted(fact) || fact.content!==expected.content ||
                    fact.messageId!==expected.messageId || (event.swipe ?? event.backfill?.swipe)!==expected.swipe ||
                    (event.floorStamp || event.backfill?.stamp || event.npcRepair?.stamp)!==expected.sourceStamp)
                    throw Error('记录或分支已变化，请重新打开事实详情。');
            }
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
            uiHooks.updateStatus();
            return { ok: true, factId: fact.id, enabled: next };
        });
        if (!saved?.ok) throw Error('聊天已切换，请重新打开事实详情');
        refreshMemoryPanel();
        return saved;
    },
    async saveNpcMeta(npcId, { aliases = [], abilities = [] } = {}) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const resolved = graph.registerNpc(npcId, npcId, []);
            if (!resolved) return false;
            const npcObj = graph.npcs.get(resolved);
            if (npcObj) {
                const next=Array.isArray(aliases) ? [...new Set(aliases.map(a => String(a).trim()).filter(Boolean))] : [];
                for (const alias of Object.keys(npcObj.autoAliases || {})) if (!next.includes(alias)) delete npcObj.autoAliases[alias];
                npcObj.aliases = next;
            }
            graph.setAbilities(resolved, Array.isArray(abilities) ? abilities : []);
            await persistCurrentGraph(chatId);
            uiHooks.updateStatus();
            return true;
        });
    },
    async acceptAliasCandidate(npcId, alias) {
        const chatId = currentChatId();
        if (!npcId || !alias || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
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
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    async rejectAliasCandidate(npcId, alias) {
        const chatId = currentChatId();
        if (!npcId || !alias || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        if (typeof graph.rejectAliasCandidate !== 'function') return false;
        return enqueueGraphWrite(chatId, async () => {
            const ok = graph.rejectAliasCandidate(npcId, alias);
            if (ok) {
                await persistCurrentGraph(chatId);
                uiHooks.updateStatus();
            }
            return ok;
        });
    },
    mergeImpact(sourceNpcId, targetNpcId) {
        return graph.mergeImpact(sourceNpcId, targetNpcId);
    },
    async mergeNpcs(sourceNpcId, targetNpcId, { keepSourceAsAlias = true } = {}) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) throw Error('请先打开聊天并结束记忆任务');
        if (typeof graph.mergeNpcs !== 'function') throw Error('当前版本暂不支持合并角色');
        return enqueueGraphWrite(chatId, async () => {
            const res = graph.mergeNpcs(sourceNpcId, targetNpcId, { keepSourceAsAlias });
            await persistCurrentGraph(chatId);
            recordMemoryOp(chatId, {
                opType: 'npc_merge',
                title: `合并角色 · ${res.mergedFrom} → ${res.mergedInto}`,
                summary: `已合并 ${res.movedEdges} 条认知边、${res.updatedEvents} 个事件${res.addedAlias ? `，并收编别名「${res.addedAlias}」` : ''}`
            });
            uiHooks.updateStatus();
            return res;
        });
    },
    async deleteFact(factId) {
        const chatId = currentChatId();
        if (!factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const targetFact = graph.resolveFactRef(factId);
            const ok = graph.removeFact(factId);
            if (ok) {
                const settled = Number.isInteger(targetFact?.messageId) && settlePendingFloor(graph, targetFact.messageId, getContext());
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                recordMemoryOp(chatId, {
                    opType: 'fact_delete',
                    floor: Number.isInteger(targetFact?.messageId) ? targetFact.messageId : null,
                    title: `删除事实 · ${targetFact?.shortId || factId}`,
                    summary: targetFact?.content || `已删除事实 ${factId}`
                });
            }
            uiHooks.updateStatus();
            return ok;
        });
    },
    knowledgeImpact(npcId, factId) {
        return graph.knowledgeImpact(npcId, factId);
    },
    async revokeNpcFact(npcId, factId, { mode = 'correct' } = {}) {
        const chatId = currentChatId();
        if (!npcId || !factId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
        return enqueueGraphWrite(chatId, async () => {
            const targetFact = graph.resolveFactRef(factId);
            const floor = Math.max(0, (getContext()?.chat?.length || 0) - 1);
            const ok = mode === 'forget'
                ? graph.forgetKnowledge(npcId, factId, floor)
                : mode === 'correct' && graph.revokeKnowledge(npcId, factId);
            if (ok) {
                const settled = Number.isInteger(targetFact?.messageId) && settlePendingFloor(graph, targetFact.messageId, getContext());
                await persistCurrentGraph(chatId);
                if (settled) await syncGhostHiddenFloors(getContext());
                recordMemoryOp(chatId, {
                    opType: mode === 'forget' ? 'fact_forget' : 'fact_revoke',
                    floor: mode === 'forget' ? floor : (Number.isInteger(targetFact?.messageId) ? targetFact.messageId : null),
                    title: `${mode === 'forget' ? '角色忘却' : '更正知情'} · ${npcId}`,
                    summary: mode === 'forget'
                        ? `「${npcId}」从第 ${floor} 楼起忘记 ${targetFact?.shortId || factId}`
                        : `已撤销「${npcId}」对事实 ${targetFact?.shortId || factId} 的知情权限${targetFact?.content ? `：${targetFact.content}` : ''}`
                });
            }
            uiHooks.updateStatus();
            return ok;
        });
    },
    bindLegacyVectors,
    auditMemory() {
        if (!currentChatId() || currentChatId() !== storeState.activeGraphChatId) throw Error('当前聊天图谱尚未载入');
        return auditMemory(graph);
    },
    snapshotExamples, exportSnapshotSide,
    async restoreSnapshotSide(side,token) {
        const chatId=currentChatId();
        const allowed=()=>chatId && currentChatId()===chatId && storeState.blockedGraphChat===chatId &&
            token && token===snapshotReviewState(chatId)?.token && storeState.snapshotConflict?.canChoose &&
            !storeState.syncInFlight && !archiveState.backfillJob;
        if (!['local','backend'].includes(side) || !allowed()) throw Error('当前冲突已变化，请重新核对');
        await storeState.writeQueue;
        if (!allowed()) throw Error('聊天已切换或存档已变化');
        const ok=await syncCurrentChatGraph({side,token});
        if (!ok || currentChatId()!==chatId || storeState.activeGraphChatId!==chatId)
            throw Error(currentChatId()===chatId && storeState.backendSyncError || '恢复未完成，请重新核对');
        return true;
    },
    async exportUpgradeCopy() {
        const cid=currentChatId();
        if (!cid || storeState.activeGraphChatId!==cid || storeState.upgradeCopyChat!==cid) throw Error('当前聊天没有本机升级副本');
        const recent=await storage.upgradeCopy(cid,null,{read:true,version:300});
        const before=recent || await storage.upgradeCopy(cid,null,{read:true});
        if (!before || cid!==currentChatId() || storeState.activeGraphChatId!==cid) throw Error('聊天已变化，未导出');
        const old=new LongTermEpistemicGraph();
        old.deserialize(before);
        return {filename:recent?'Haro-before-3.0.0.json':'Haro-before-2.1.0.json',json:exportGraphJsonImpl(old,{includeEmbeddings:false})};
    },
    exportGraphFile({ includeEmbeddings = false } = {}) {
        if (storeState.blockedGraphChat && storeState.blockedGraphChat===currentChatId())
            throw Error('存档冲突时请分别导出本机和酒馆副本');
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
        if (archiveState.backfillJob) throw Error('回填期间不能导入图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开聊天');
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
        uiHooks.updateStatus();
        return res;
    },
    async clearGraph() {
        if (archiveState.backfillJob) throw Error('回填期间不能清空图谱');
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开聊天');
        let clearedFacts = 0;
        await enqueueGraphWrite(chatId, async () => {
            clearedFacts = graph.facts.size;
            resetTurnQueue();
            stopRecallJudgeJob();
            abortSilentJobsForChat(chatId);
            chronicleHooks?.abortJobs?.();
            buildState.interruptedTurns.clear();
            buildState.staleInline.clear();
            for (const [key,item] of buildState.failedSilentJobs) if (item.chatId===chatId) buildState.failedSilentJobs.delete(key);
            try { globalThis.localStorage?.removeItem(receiptKey(chatId)); } catch { /* storage restricted */ }
            const uid=getContext()?.chatMetadata?.epistemic_graph_uid;
            graph.deserialize({});
            if (!await persistCurrentGraph(chatId)) throw Error('清空未能保存，已保留原副本');
            await storage.upgradeCopy?.(chatId,null,{remove:true,version:300});
            await storage.upgradeCopy?.(chatId,null,{remove:true});
            if (uid) await storage.recoveryPairs?.(chatId,uid,{remove:true});
            if (currentChatId()!==chatId) return;
            storeState.recoveryHistory=null;
            storeState.upgradeCopyChat='';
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
        uiHooks.updateStatus();
        return true;
    },
    unhidePluginFloors: restorePluginHiddenFloors,
    onPanelStateChange: open => {
        uiHooks.syncHaroFab();
        if (open) void checkLegacyFollowups();
    },
    async saveApis({ summary, analysis, vector, rerank, onlyKind = null }) {
        if (archiveState.backfillJob) throw Error('请在当前记忆任务结束后保存连接');
        const updates = {};
        const drafts = [];
        const currentSettings = getSettings();
        for (const [kind, draft] of [['summary', summary], ['analysis', analysis], ['vector', vector], ['rerank', rerank]]) {
            if (!draft || (onlyKind && onlyKind !== kind)) continue;
            const prev = currentSettings[kind + 'Api'];
            const isBlankRerank = kind === 'rerank' && !String(draft.baseUrl || '').trim() && !String(draft.model || '').trim();
            if (isBlankRerank) {
                if (onlyKind === 'rerank' && !String(prev?.baseUrl || '').trim() && !String(prev?.model || '').trim()) {
                    normalizeProviderConfig(kind, draft);
                }
                const clearedMode = ['rerank-api', 'openai-compatible'].includes(draft.mode) ? draft.mode : 'rerank-api';
                const config = { mode: clearedMode, baseUrl: '', model: '' };
                updates.rerankApi = config;
                drafts.push([kind, config, { ...draft, apiKey: null, _prev: prev }]);
                continue;
            }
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
                if (!isDirectProviderMode(config.mode) || !config.baseUrl) continue;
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
                    if (isDirectProviderMode(config.mode)) {
                        if (config.baseUrl) setSessionApiKey(kind, config, draft.apiKey);
                        else if (draft._prev?.baseUrl) setSessionApiKey(kind, draft._prev, null);
                    }
                }
            });
        });
        if (updates.rerankApi || updates.analysisApi) promptState.rerankLruCache?.clear();
        if (updates.summaryApi || updates.analysisApi) {
            archiveState.coexistLastError = '';
            archiveState.coexistFailures?.clear?.();
        }
        if (summary && (!onlyKind || onlyKind==='summary')) resumeRecovery(true);
        syncHaroBridgeState();
        refreshMemoryPanel();
    },
    async unlockProviderKey(kind, passphrase) {
        if (!['summary','analysis','vector','rerank'].includes(kind)) throw Error('无效接口类型');
        const c = getSettings()[kind+'Api'];
        if (!isDirectProviderMode(c?.mode) || !c?.baseUrl) throw Error('请先保存自定义接口');
        const key = await decryptProviderKey(kind,c,c.vault,passphrase);
        if (getSettings()[kind+'Api'] !== c) throw Error('接口配置已变化，请重新选择要解锁的密钥。');
        setSessionApiKey(kind,c,key);
        if (kind==='summary') resumeRecovery(true);
        refreshMemoryPanel();
    },
    async manageProviderProfile(kind, action, name) {
        if (!['summary','analysis','vector','rerank'].includes(kind) || !['save','load','delete'].includes(action)) throw Error('无效配置操作');
        if (archiveState.backfillJob) throw Error('记忆任务运行中，无法切换配置');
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
                if (!isDirectProviderMode(config.mode)) throw Error('仅自定义接口支持本地配置档');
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
        if ((kind === 'rerank' || kind === 'analysis') && action === 'load') promptState.rerankLruCache?.clear();
        if (kind === 'summary' && action === 'load') resumeRecovery(true);
        syncHaroBridgeState();
        return wandActions.getState();
    },
    testApi(kind, draft, loadTest=false) {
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
        if (kind === 'vector') {
            const info={loadTest};
            return Promise.resolve(testProviderApi(kind,config,ctx,key,info)).then(result=>{
                if (!Number.isFinite(info.elapsedMs)) return result;
                const outcome=loadTest ? '模拟召回' : '短文本';
                const {mode,budget,limit}=vectorWaitPlan(settings,embedder);
                const suffix=mode==='fast'?' · 极速模式只读缓存':
                    info.elapsedMs>limit?' · 超出设置上限 '+formatSeconds(limit):
                    info.elapsedMs>budget?' · 超出当前自动等待 '+formatSeconds(budget)+'，可改用固定上限':'';
                return `${result} · ${outcome} ${info.inputChars} 字 · ${formatSeconds(info.elapsedMs)}${suffix}`;
            });
        }
        const label = kind === 'analysis' ? '记忆分析接口测试' : (kind === 'rerank' ? '召回精排接口测试' : '建图与回填接口测试');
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
        const result=previewBackfillFloor(message, filter, idx);
        if (result.candidate && confirmedCandidate(graph,message,idx,result.candidate)) {
            return {...result,confirmed:true,reason:'已核对并补提下方正文。原计划标签仍未闭合，原楼继续保留。'};
        }
        if (result.candidate) {
            const epoch=storeState.sessionEpoch, cid=ctx.chatId, route=buildRoute();
            const stamp=floorStamp(message), swipe=message.swipe_id??0, text=result.candidate;
            const savedFilter=JSON.stringify(currentStoryFilter());
            const current=()=>{
                const live=getContext(), row=live?.chat?.[idx];
                return live?.chatId===cid && row===message && epoch===storeState.sessionEpoch &&
                    floorStamp(row)===stamp && (row.swipe_id??0)===swipe && buildRoute()===route &&
                    !row?.is_user && !row?.is_system && !row?.is_hidden && !hasManualHideMark(row) &&
                    JSON.stringify(currentStoryFilter())===savedFilter;
            };
            result.recover=async()=>{
                if (!current() || previewBackfillFloor(message,currentStoryFilter(),idx).candidate!==text)
                    throw Error('聊天、候选、接口或正文规则已变化，请保存设置后重新预览');
                return startBackfill('gap',{floor:idx,stamp,swipe,text,current});
            };
        }
        return result;
    },
    getMatrixLogState(maxFloor = Infinity) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId) return null;
        return memoryLogStore?.getMatrixLogState?.(ctx.chatId, ctx.chat, logFloorStamp, graph, maxFloor) ?? null;
    },
    resolveLogMatrixCell(logId, npcId, factId) {
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId) return null;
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
                    hitFactsCount: 0, noiseFactsCount: 0, leakFactsCount: 0, staleFactsCount: 0,
                    learnedTriggerTotal: 0, avoidTriggerTotal: 0, learnedAliasCount: 0,
                    learnedAliases: [], leakAlertCount: 0, hitRate: null, noiseRate: null, tuningTips: []
                }
            };
        }
        const baseSummary = memoryLogStore.getSummary(cid);
        let learnedTriggerTotal = 0;
        let avoidTriggerTotal = 0;
        let leakAlertCount = 0;
        let autoLeakCorrectionCount = 0;
        let learnedAliases = [];
        if (cid === storeState.activeGraphChatId && graph?.knowledgeEdges) {
            for (const edges of graph.knowledgeEdges.values()) {
                for (const edge of edges.values()) {
                    if (!edge || edge.forgotten) continue;
                    if (Array.isArray(edge.learnedTriggers)) learnedTriggerTotal += edge.learnedTriggers.length;
                    if (Array.isArray(edge.negativeTriggers)) avoidTriggerTotal += edge.negativeTriggers.length;
                    if (edge.leakFlag && (!edge.leakFlag.status || edge.leakFlag.status === 'quarantined')) leakAlertCount++;
                }
            }
            autoLeakCorrectionCount = graph.autoLeakCorrections instanceof Map ? graph.autoLeakCorrections.size : 0;
            if (graph.learnedAliases instanceof Map && graph.learnedAliases.size > 0) {
                learnedAliases = Array.from(graph.learnedAliases.values())
                    .sort((a, b) => (Number(Boolean(a.legacyUnscoped)) - Number(Boolean(b.legacyUnscoped))) || (b.count - a.count) || (b.floor - a.floor))
                    .slice(0, 32)
                    .map(a => ({ ...a }));
            }
        }
        const marksTotal = (baseSummary.hitFactsCount || 0) + (baseSummary.noiseFactsCount || 0) +
            (baseSummary.leakFactsCount || 0) + (baseSummary.staleFactsCount || 0);
        const hitRate = marksTotal >= 3 ? Math.round(((baseSummary.hitFactsCount || 0) / marksTotal) * 100) : null;
        const noiseRate = marksTotal >= 3 ? Math.round(((baseSummary.noiseFactsCount || 0) / marksTotal) * 100) : null;
        const s = getSettings();
        const tuningTips = [];
        if ((baseSummary.ratedCount || 0) >= 3) {
            if (noiseRate != null && noiseRate >= 35 && Number(s.topK) > 5) {
                const nextK = Math.max(5, Number(s.topK) - 2);
                tuningTips.push({
                    id: 'lower_topk',
                    label: `下调 topK → ${nextK}`,
                    text: `近期冗余率 ${noiseRate}%，可把默认召回条数 (topK) 从 ${s.topK} 下调至 ${nextK}`,
                    patch: { topK: nextK }
                });
            }
            if ((baseSummary.missedFactsCount || 0) >= 3 && Number(s.topK) < 12) {
                const nextK = Math.min(12, Number(s.topK) + 2);
                tuningTips.push({
                    id: 'raise_topk',
                    label: `上调 topK → ${nextK}`,
                    text: `近期存在 ${baseSummary.missedFactsCount} 次漏召回，可把 topK 从 ${s.topK} 上调至 ${nextK}`,
                    patch: { topK: nextK }
                });
            }
            if ((baseSummary.missedFactsCount || 0) >= 2 && !s.llmRerank) {
                tuningTips.push({
                    id: 'enable_rerank',
                    label: '开启召回精排',
                    text: '存在多次排序漏召回，建议开启「召回精排」改善候选排序',
                    patch: { llmRerank: true }
                });
            }
            if ((baseSummary.ratedCount || 0) >= 5 && s.autoJudgeRecall && s.autoJudgeMode !== 'smart' &&
                (baseSummary.avgScore ?? 0) >= 4.2 && (baseSummary.lowScoreCount || 0) === 0) {
                tuningTips.push({
                    id: 'smart_judge',
                    label: '切到智能按需',
                    text: `召回均分已达 ★${baseSummary.avgScore}，可切换「智能按需」评分节省接口调用`,
                    patch: { autoJudgeMode: 'smart' }
                });
            }
        }
        return {
            chatId: cid,
            entries: memoryLogStore.getLogs(cid),
            timeline: memoryLogStore.timeline?.(cid) || [],
            sessionOnly: memoryLogStore.hasVolatileLogs?.(cid),
            summary: {
                ...baseSummary,
                learnedTriggerTotal,
                avoidTriggerTotal,
                learnedAliasCount: learnedAliases.length,
                learnedAliases,
                leakAlertCount,
                autoLeakCorrectionCount,
                hitRate,
                noiseRate,
                tuningTips
            }
        };
    },
    clearLogs() {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) return false;
        const ok = memoryLogStore.clearChat(cid);
        clearDeferredAutoJudge();
        scoreState.settledRecallLogIds.clear();
        scoreState.judgeLruCache?.clear(`${cid}::`);
        refreshMemoryPanel();
        return ok;
    },
    exportRecallLogs({ onlyRated = false } = {}) {
        const cid = currentChatId();
        if (!cid || !memoryLogStore) throw Error('当前没有可导出的聊天日志');
        return memoryLogStore.exportRecall(cid, { onlyRated });
    },
    async judgeRecallLog(logId) {
        if (archiveState.backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
        if (scoreState.recallJudgeJob) throw Error('已有召回评分任务正在运行');
        const route = await waitBeforeManualJudge();
        const cid = currentChatId();
        if (!cid) throw Error('请先打开聊天');
        if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
        const forceRefresh = isRecallEntryAlreadyRated(memoryLogStore?.getEntry?.(cid, logId));
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const job = beginManualJob('judge',{ chatId: cid, route, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在 AI 评分…', isAuto: false });
        refreshMemoryPanel();
        try {
            return await runRecallJudgeSingle(cid, logId, { signal: controller?.signal, isAuto: false, ownedJob: job, force: forceRefresh });
        } finally {
            finishManualJob(job);
            drainDeferredSilentJobs();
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
    getPromptCatalog() {
        const s = getSettings();
        const presetCalendar = usesTransAmCalendar();
        const allowBeliefs = s.recallV2?.theoryOfMind !== false;
        const defaults = {
            inlineGraph: typeof defaultGraphRulesText === 'function'
                ? defaultGraphRulesText(presetCalendar, allowBeliefs, { hybridLight: false, protagonistName: '{{protagonistName}}' })
                : '',
            inlineGraphLight: typeof defaultGraphRulesText === 'function'
                ? defaultGraphRulesText(presetCalendar, allowBeliefs, { hybridLight: true, protagonistName: '{{protagonistName}}' })
                : '',
            silentExtract: typeof buildSilentTurnExtractionMessages === 'function'
                ? (buildSilentTurnExtractionMessages({ personaName: '{{personaName}}', allowBeliefs, presetCalendar })?.[0]?.content || '')
                : '',
            perspectiveGuard: DEFAULT_PERSPECTIVE_TEMPLATE,
            recallSingleRules: DEFAULT_RECALL_SINGLE_RULES,
            recallSceneRules: DEFAULT_RECALL_SCENE_RULES,
            episodeConsolidate: DEFAULT_INLINE_CONSOLIDATION_TEMPLATE,
            llmRerank: typeof RERANK_SYSTEM_RULES === 'string' ? RERANK_SYSTEM_RULES : '',
            backfillExtract: presetCalendar
                ? (typeof calendarExtractionRules === 'string' ? calendarExtractionRules : '')
                : (typeof extractionRules === 'string' ? extractionRules : ''),
            grantReview: DEFAULT_GRANT_REVIEW_RULES,
            relationReview: DEFAULT_RELATION_REVIEW_RULES,
            profileReview: typeof PROFILE_REVIEW_RULES === 'string' ? PROFILE_REVIEW_RULES : '',
            loreProfileSync: DEFAULT_LORE_PROFILE_RULES,
            chapterConsolidate: DEFAULT_CHAPTER_CONSOLIDATION_TEMPLATE,
            npcRepair: typeof npcRepairRules === 'string' ? npcRepairRules : '',
            recallJudge: typeof RECALL_JUDGE_RULES === 'string' ? RECALL_JUDGE_RULES : '',
            floorChronicle: DEFAULT_FLOOR_CHRONICLE_RULES
        };
        const customMap = normalizeCustomPrompts(s.customPrompts);
        return PROMPT_DEFINITIONS.map(def => {
            const defaultText = String(defaults[def.key] || '');
            const customText = customMap[def.key] || '';
            return {
                key: def.key,
                label: def.label,
                group: def.group,
                description: def.description,
                placeholders: [...def.placeholders],
                defaultText,
                customText,
                value: customText || defaultText,
                isCustom: Boolean(customText)
            };
        });
    },
    async savePrompt(key, text) {
        if (!PROMPT_KEYS.has(key)) throw Error('无效的提示词标识');
        const s = getSettings();
        const catalogBefore = wandActions.getPromptCatalog();
        const entry = catalogBefore.find(item => item.key === key);
        const defaultNorm = String(entry?.defaultText || '').replace(/\r\n/g, '\n').trim();
        const cleaned = String(text ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_CUSTOM_PROMPT_CHARS);
        const next = normalizeCustomPrompts(s.customPrompts);
        if (!cleaned || (defaultNorm && cleaned === defaultNorm)) {
            delete next[key];
        } else {
            next[key] = cleaned;
        }
        s.customPrompts = next;
        if (key === 'llmRerank') promptState.rerankLruCache?.clear();
        if (key === 'recallJudge') scoreState.judgeLruCache?.clear();
        if (typeof saveSettings === 'function') {
            try { await saveSettings(); } catch { persistSettings(); }
        } else {
            persistSettings();
        }
        refreshMemoryPanel();
        return {
            key,
            isCustom: Boolean(next[key]),
            catalog: wandActions.getPromptCatalog()
        };
    },
    resetPrompt(key) {
        return wandActions.savePrompt(key, '');
    },
    getTransAmSummaryApi() {
        return typeof readTransAmSummaryApiConfig === 'function' ? readTransAmSummaryApiConfig(globalThis) : null;
    },
    getPersistedData(dbInventory = null) {
        const ctx = getContext() || {};
        const cid = currentChatId();
        const s = getSettings();
        const keyStatus = Object.fromEntries(['summary', 'analysis', 'vector', 'rerank'].map(kind => {
            const c = s[kind + 'Api'];
            if (kind === 'rerank' && (!String(c?.baseUrl || '').trim() || !String(c?.model || '').trim())) return [kind, '未配置（沿用记忆分析接口）'];
            return [kind, isDirectProviderMode(c?.mode) ? (c.savedApiKey ? '已永久保存' : (getSessionApiKey(kind, c) ? '已保存（当前会话）' : (validVault(c.vault) ? '旧加密密钥' : '未保存密钥'))) : '由酒馆管理或未启用'];
        }));
        const logSnap = cid && memoryLogStore ? {
            summary: memoryLogStore.getSummary(cid),
            sessionOnly: Boolean(memoryLogStore.hasVolatileLogs?.(cid))
        } : { summary: null, sessionOnly: false };
        let logsBytes = 0;
        let openingReceiptCount = 0;
        let hasFabPos = false;
        try {
            const ls = globalThis.localStorage;
            if (ls) {
                if (cid) {
                    const rawLogs = ls.getItem('eg_memory_logs_v1:' + cid);
                    if (typeof rawLogs === 'string') {
                        logsBytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(rawLogs).length : rawLogs.length;
                    }
                    const rawReceipts = ls.getItem(receiptKey(cid));
                    if (typeof rawReceipts === 'string') {
                        const parsed = JSON.parse(rawReceipts);
                        if (Array.isArray(parsed)) openingReceiptCount = parsed.length;
                    }
                }
                hasFabPos = Boolean(ls.getItem('eg_haro_fab_pos_v1') || ls.getItem('haro_fab_pos'));
            }
        } catch { /* ignore restricted storage */ }
        return buildPersistedDataSnapshot({
            graph,
            chat: Array.isArray(ctx?.chat) ? ctx.chat : null,
            chatId: cid,
            uid: ctx?.chatMetadata?.epistemic_graph_uid || '',
            revision: storeState.activeGraphRevision || 0,
            updatedAt: storeState.activeGraphUpdatedAt || 0,
            storageMode: storage?.memoryOnly ? 'session' : 'indexeddb',
            backendSyncStatus: storeState.backendSyncStatus || 'idle',
            backendSyncBytes: storeState.backendSyncBytes || 0,
            backendSyncError: storeState.backendSyncError || '',
            backendMaxBytes: BACKEND_BACKUP_MAX_BYTES,
            hasUpgradeCopy: Boolean(cid && cid === storeState.upgradeCopyChat),
            hasConflict: Boolean(cid && storeState.snapshotConflict?.chatId === cid),
            logsSummary: logSnap.summary,
            logsBytes,
            logsSessionOnly: logSnap.sessionOnly,
            openingReceiptCount,
            hasFabPos,
            settings: s,
            keyStatus,
            dbInventory
        });
    },
    async saveFloorChronicle(floor, draft = {}) {
        if (archiveState.backfillJob) throw Error('回填任务运行中，请稍后再编辑纪要');
        const ctx = getContext() || {};
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开并等待当前聊天载入');
        const fl = Number(floor);
        if (!Number.isInteger(fl) || fl < 0) throw Error('无效楼层编号');
        return enqueueGraphWrite(chatId, async () => {
            const prev = typeof graph.getFloorSummary === 'function' ? graph.getFloorSummary(fl) : null;
            const liveMsg = Array.isArray(ctx.chat) ? ctx.chat[fl] : null;
            const normalized = normalizeFloorChronicle({
                ...(prev || {}),
                ...(draft && typeof draft === 'object' ? draft : {}),
                floor: fl,
                manualEdited: true,
                source: 'manual',
                updatedAt: Date.now()
            }, {
                floor: fl,
                sourceStamp: prev?.sourceStamp || (liveMsg ? floorStamp(liveMsg) : ''),
                swipeId: prev?.swipeId ?? (liveMsg?.swipe_id ?? 0)
            });
            if (!normalized || !Array.isArray(normalized.segments) || normalized.segments.length === 0) {
                throw Error('纪要正文不能为空');
            }
            const saved = graph.setFloorSummary(fl, normalized, { force: true });
            if (!saved) throw Error('保存每楼纪要失败');
            if (!await persistCurrentGraph(chatId)) throw Error('当前聊天已切换，纪要未保存');
            recordMemoryOp(chatId, {
                opType: 'chronicle_edit',
                floor: fl,
                title: `编辑每楼纪要 · #${fl} (${saved.codeIndex})`,
                summary: saved.overview || `${saved.totalChars} 字`
            });
            uiHooks.updateStatus?.();
            refreshMemoryPanel('data');
            return saved;
        });
    },
    async deleteFloorChronicle(floor) {
        if (archiveState.backfillJob) throw Error('回填任务运行中，请稍后再删除纪要');
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开并等待当前聊天载入');
        const fl = Number(floor);
        if (!Number.isInteger(fl) || fl < 0) throw Error('无效楼层编号');
        return enqueueGraphWrite(chatId, async () => {
            const prev = typeof graph.getFloorSummary === 'function' ? graph.getFloorSummary(fl) : null;
            const ok = typeof graph.deleteFloorSummary === 'function' ? graph.deleteFloorSummary(fl) : false;
            if (ok) {
                if (!await persistCurrentGraph(chatId)) throw Error('当前聊天已切换，删除未保存');
                recordMemoryOp(chatId, {
                    opType: 'chronicle_delete',
                    floor: fl,
                    title: `删除每楼纪要 · #${fl}${prev?.codeIndex ? ` (${prev.codeIndex})` : ''}`,
                    summary: prev?.overview || `已删除第 ${fl} 楼纪要`
                });
            }
            uiHooks.updateStatus?.();
            refreshMemoryPanel('data');
            return ok;
        });
    },
    async regenerateFloorChronicle(floor) {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开并等待当前聊天载入');
        const fl = Number(floor);
        if (!Number.isInteger(fl) || fl < 0) throw Error('无效楼层编号');
        const fn = chronicleHooks?.regenerateFloor;
        if (typeof fn !== 'function') throw Error('当前环境尚未接入每楼纪要重跑模块');
        const res = await fn(chatId, fl);
        refreshMemoryPanel('data');
        return res;
    },
    async backfillMissingChronicles() {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开并等待当前聊天载入');
        const fn = chronicleHooks?.backfillMissing;
        if (typeof fn !== 'function') throw Error('当前环境尚未接入缺失纪要补齐模块');
        const res = await fn(chatId);
        refreshMemoryPanel('data');
        return res;
    },
    async exportChroniclesWorldbook() {
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) throw Error('请先打开并等待当前聊天载入');
        const safeId = String(chatId).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'chronicles';
        const filename = `Haro-chronicles-worldbook-${safeId}.json`;
        const buildWorldbookJson = (entries, worldbook = null) => JSON.stringify(
            worldbook && typeof worldbook === 'object'
                ? worldbook
                : { entries: Object.fromEntries(entries.map((entry, idx) => [String(idx), entry])) },
            null,
            2
        );
        const fn = chronicleHooks?.exportWorldbook;
        if (typeof fn === 'function') {
            const res = await fn(chatId);
            if (res?.ok && res.savedToHost !== false) return res;
            if (Array.isArray(res?.entries) && res.entries.length > 0) {
                return {
                    ok: false,
                    fallbackDownload: true,
                    count: res.entries.length,
                    entries: res.entries,
                    filename,
                    json: buildWorldbookJson(res.entries, res.worldbook),
                    message: res.message || ''
                };
            }
            if (res && res.count === 0) return res;
        }
        const entries = exportPublicChroniclesForWorldbook(graph);
        if (!entries.length) {
            return { ok: false, count: 0, entries: [], message: '当前没有可导出的公开每楼纪要（全私密楼层已自动剔除）' };
        }
        return {
            ok: false,
            fallbackDownload: true,
            count: entries.length,
            entries,
            filename,
            json: buildWorldbookJson(entries),
            message: '已生成纯净版世界书 JSON（已自动过滤私密段与秘密词条）'
        };
    },
    async inspectStorageInventory() {
        if (!storage || typeof storage.listSavedChatsSummary !== 'function') return null;
        try {
            return await storage.listSavedChatsSummary();
        } catch {
            return null;
        }
    },
    previewBackfill,
    previewBackfillFloor,
    formatBackfillSkipSummary,
    start: startBackfill, stop: stopMemoryJob, reindex: reindexVectors, repairNpc:startNpcRepair,
};
