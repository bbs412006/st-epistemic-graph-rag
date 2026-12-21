// Haro runtime · Subscribe to host events once and translate them into domain commands.
import { ASSISTANT_GENERATION_TYPES, MODULE, bindTurnConfig, clearGenerationPrompts, currentChatId, currentStoryFilter, getSettings, log, toast } from './runtime_config.js';
import { ensureDisplayHideRegex } from './display_regex.js';
import { getContext } from '../../../extensions.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { abortSilentJobsForChat, drainDeferredSilentJobs, forgetPendingTurn, recordSilentFailure, rejectInline, resumeRecovery, stageSilentRecovery } from './task_recovery.js';
import { drainDeferredAutoJudge } from './judge_queue.js';
import { detectTransAmPresence, subscribeTransAmEvents } from './transam_bridge.js';
import { abortActiveRerank, archiveState, buildState, floorState, jobState, panelState, promptState, scoreState, storeState } from './runtime_state.js';
import { findRealtimeGapFloorsSync } from './backfill_tasks.js';
import { graph, storage } from './runtime_session.js';
import { generationStats, memoryLogStore, recordMarkupReport, recordMemoryOp, reportCounts, setMemoryProgress, startGenerationTrace, stopBeforeRecall, traceFlow } from './diagnostics.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { syncHaroFab, tryMount, updateStatus } from './sidebar.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { eventSource, event_types } from '../../../../script.js';
import { releaseRecentGhosts, switchedOpening } from './history_window.js';
import { filterOutgoingArchive } from './request_delivery.js';
import { activeCardTitleForFilter, bindCurrentPersona, canReadRealtimeReply, looksLikeCardTitleLabel, pendingSilentTurn, realtimeGuard, reconcileLiveTurnSource, silentFailureMatches, silentSource, staleRevision, turnEvidence, usesTransAmCalendar } from './turn_source.js';
import { notifyTurnWaiters, releaseForeground, resetTurnQueue, watchTurnTask } from './turn_lifecycle.js';
import { ensureChatGraphSynced, syncCurrentChatGraph } from './graph_sync.js';
import { archiveGeneratedSwipe, bindRecallReply, captureGeneratedSwipe, finishRecallReply, persistFallbackRecall, recordCompletedRecall, resolvePendingRecallTarget, settlePendingRecallFallback } from './recall_receipts.js';
import { awaitingOpeningReply, browsingOpening, deferOpening, forgetReceipt, ingestFirstReply, isOpeningResponse, receiptKey, saveReceipt, updateOpeningReply } from './opening_turn.js';
import { extractQueryFloorText, floorStamp, rowData } from './backfill.js';
import { handlePlayerRevision, initFloorSwipeMap, observeChatRemovals, reconcileAttributionInChat, reconcileFloors } from './branch_sync.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { readTurnDeltas } from './graph_ingest.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup } from './graph_extraction.js';
import { collectUnseededParticipants, enqueueNpcLoreProfileSync, recheckRecentProfiles } from './profile_tasks.js';
import { restoreUncoveredGhostFloors, syncGhostHiddenFloors } from './ghost_tasks.js';

export async function registerHostEvents() {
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
                if (!cid || cid !== storeState.activeGraphChatId) return;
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
                archiveState.pendingTransamSync = {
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
                    title: `三红大总结归档 · 批次 ${archiveState.pendingTransamSync.batch || '?'}`,
                    summary: `新增 ${count} 条归档消息，${gapHint || '等待同步到哈罗图谱'}`,
                    stats: { batch: archiveState.pendingTransamSync.batch, count: archiveState.pendingTransamSync.count, gapCount: archiveState.pendingTransamSync.gapFloors?.length || 0 }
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
                if (!cid || cid !== storeState.activeGraphChatId) return;
                // 第二轮#2: 强绑定源聊天 ID，杜绝切聊竞态下把聊天 A 的失效楼层应用到聊天 B
                if (detail?.chatId && detail.chatId !== cid) return;
                const batch = detail?.batch || '';
                const restoredFloors = Array.isArray(detail?.restoredFloors) ? detail.restoredFloors : [];
                await enqueueGraphWrite(cid, async () => {
                    if (currentChatId() !== cid || storeState.activeGraphChatId !== cid) return;
                    const res = graph.markTransamBatchInvalidated(batch, restoredFloors);
                    if (res.markedEvents > 0 || res.releasedCoverage > 0) {
                        await persistCurrentGraph(cid);
                    }
                    archiveState.invalidatedTransamBatches.push({
                        chatId: cid,
                        batch,
                        restoredFloors,
                        markedEvents: res.markedEvents,
                        at: Date.now()
                    });
                    if (archiveState.invalidatedTransamBatches.length > 20) archiveState.invalidatedTransamBatches = archiveState.invalidatedTransamBatches.slice(-20);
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
                if (!chatId || chatId !== storeState.activeGraphChatId) return;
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
                storeState.snapshotConflict = null;
                storeState.recoveryHistory = null;
                storeState.blockedGraphChat = '';
                storeState.sessionEpoch++;
                promptState.generationEpoch++;
                abortActiveRerank();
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
                panelState.profileCache = null;
                storeState.activeGraphRevision = 0;
                storeState.activeGraphUpdatedAt = 0;
                storeState.backendSyncStatus = 'idle';
                storeState.backendSyncBytes = 0;
                storeState.backendSyncError = '';
                panelState.lastProbeStatus = 'idle';
                archiveState.transamReport=null;
                archiveState.lastBackfillDiagnostics = null;
                archiveState.pendingTransamSync = null;
                promptState.lastTokenBreakdown = null;
                promptState.lastInterceptorSnapshot = null;
                promptState.pendingRecallContext = null;
                floorState.floorSwipeMap.clear();
                floorState.lastChatFloorStamps = [];
                floorState.trackedFloors = [];
                floorState.floorWrite = null;
                setMemoryProgress('可开始或继续当前聊天的回填');
                clearGenerationPrompts();
                await storeState.writeQueue;
                await syncCurrentChatGraph();
            });
        }

        const trackHandler = handler => (...args) => watchTurnTask(currentChatId(), () => handler(...args));
        let receiveTurn;
        const finishGeneratedTurn = (name, index = null) => {
            const floor = resolvePendingRecallTarget(getContext(), promptState.pendingRecallContext, index, { requireChangedStamp:true });
            if (floor !== null && receiveTurn) return receiveTurn(floor);
            settlePendingRecallFallback(name, index);
            return persistFallbackRecall(promptState.pendingRecallContext);
        };
        if (event_types.GENERATION_STARTED) {
            eventSource.on(event_types.GENERATION_STARTED,(type,options,dry)=>{
                if (dry || options?.quiet_prompt || !ASSISTANT_GENERATION_TYPES.has(type||'normal') || !getSettings().enabled) return;
                jobState.foregroundChat=currentChatId();
                if (jobState.foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(jobState.foregroundExpiry);
                jobState.foregroundExpiry=setTimeout(releaseForeground,300000);
                jobState.foregroundExpiry?.unref?.();
            });
        }
        if (event_types.GENERATION_ENDED) {
            eventSource.on(event_types.GENERATION_ENDED, () => {
                releaseForeground();
                promptState.regenerationSource = null;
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
                abortActiveRerank();
                releaseForeground();
                const reason = '收到酒馆停止事件，宿主未提供发起方或具体原因。';
                const preparing = jobState.preparingGeneration;
                const stopped = promptState.pendingRecallContext || promptState.lastInterceptorSnapshot;
                if (preparing && preparing.chatId === currentChatId() && !browsingOpening(getContext()?.chat)) {
                    // Retire only the waiting writer. The graph queue must
                    // still be able to finish and serve a subsequent retry.
                    jobState.preparingGeneration = null;
                    promptState.generationEpoch++;
                    notifyTurnWaiters();
                    stopBeforeRecall(preparing, 'host', reason);
                } else if (stopped?.recallLogId && stopped.epoch === promptState.generationEpoch) {
                    traceFlow('stopped',stopped.trace?.floor,{},true);
                    memoryLogStore?.recordOutgoing?.(stopped.chatId, stopped.recallLogId, {
                        failed:true, unlessSettled:!promptState.pendingRecallContext, stats:generationStats(stopped.trace, 'host', reason)
                    });
                    refreshMemoryPanel();
                }
                promptState.regenerationSource = null;
                promptState.pendingRecallContext = null;
                clearGenerationPrompts();
            });
        }

        if (event_types.MESSAGE_RECEIVED) {
            buildState.ingestReply = async (ctx, messageIndex, capturedRecall, batch = null) => {
                const epoch = jobState.turnQueueEpoch;
                const reply = bindRecallReply(ctx,capturedRecall,messageIndex);
                try {
                    await ingestTurnGraph(ctx, messageIndex, capturedRecall, batch, reply);
                } finally {
                    if (epoch === jobState.turnQueueEpoch) finishRecallReply(capturedRecall);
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
                const failed=buildState.failedSilentJobs.get(chatId+':'+messageIndex);
                if (!capturedRecall && silentFailureMatches(ctx,failed,true)) {
                    traceFlow('duplicate',messageIndex);
                    return;
                }
                const canCommit = realtimeGuard(chatId, messageIndex, msgStamp, msg.swipe_id ?? 0, { filter, expectedProse: receipt.prose });
                const pending = pendingSilentTurn(ctx, messageIndex);
                if (!pending) forgetPendingTurn(messageIndex);
                buildState.failedSilentJobs.delete(`${chatId}:${messageIndex}`);
                await enqueueGraphWrite(chatId, async () => {
                    if (!canCommit()) {
                        if (currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled) traceFlow('rejected', messageIndex);
                        return;
                    }
                    const liveCtx = getContext();
                    const liveRec = reconcileLiveTurnSource(liveCtx, source, { allowArchived: true, filter, expectedProse: receipt.prose });
                    if (liveRec.ok && liveRec.rebound) {
                        source = bindTurnConfig({ ...source, ...liveRec.live });
                        msgStamp = source.stamp;
                        traceFlow('rebound', messageIndex);
                    }
                    storeState.activeWriteContext.floor=messageIndex;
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
                        if (currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled) traceFlow('rejected', messageIndex);
                        return;
                    }
                    recordMarkupReport(chatId, messageIndex, markupReport, '实时建图');
                    const evidence = graph.floorEvidence?.(messageIndex);
                    if (evidence?.gap) traceFlow(evidence.reason,messageIndex,{facts:evidence.facts,grants:evidence.held},true);
                    const liveSettings = getSettings();
                    // 修复 #12：按本楼实际登场参与者（participants）触发世界书建档，避免场外 trackedNpcs 提前建档或跳过已回填角色
                    appearingUnseededNpcs = collectUnseededParticipants(markupReport.participants, graph);
                    refusedGrantObjects = Array.isArray(markupReport.refusedGrantObjects) ? markupReport.refusedGrantObjects : [];
                    const hasSubApi = (liveSettings.summaryApi?.mode || 'tavern') !== 'tavern';
                    const bMode = ['hybrid', 'background', 'inline'].includes(liveSettings.realtimeBuildMode) ? liveSettings.realtimeBuildMode : 'hybrid';
                    // 修复 #7：若回复已含合法内联 <ta_graph_delta>（如三红输出），background 模式下也不再重复触发后台静默抽取
                    if (!msg.is_system && liveSettings.enabled && hasSubApi && receipt.status!=='unclosed_plan' && !markupReport.hadDelta && (bMode === 'background' || bMode === 'hybrid')) {
                        needSilentFallback = stageSilentRecovery(source);
                        changed ||= needSilentFallback;
                    }
                    const noBody={unclosed_plan:'planOpen',invalid_rule_fallback:'rules',excluded_empty:'excluded',include_miss:'missing',
                        empty_after_default_strip:'emptyBody',compact_only:'compact'};
                    const code = pending ? 'duplicate' : markupReport.noNewFacts ? 'empty' :
                        !receipt.prose ? (noBody[receipt.status] || 'emptyBody') :
                        markupReport.hadDelta ? 'inline' : needSilentFallback ? (markupReport.reviewGaps?'partial':'pending') : 'unavailable';
                    traceFlow(code,messageIndex,reportCounts(markupReport),['planOpen','missing','rules','unavailable','partial','emptyBody','compact'].includes(code));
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
                    if (panelState.mounted && currentChatId() === chatId) updateStatus();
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
                if (!opening && postRec.ok) jobState.lastSettledReply = postRec.live;
            };
            if (event_types.MESSAGE_SENT) {
                eventSource.on(event_types.MESSAGE_SENT, index => {
                    const ctx = getContext();
                    if (!ctx?.chat?.[index]?.is_user || !getSettings().enabled || !awaitingOpeningReply(ctx.chat)) return;
                    buildState.deferredOpeningChatId = ctx.chatId;
                    if (jobState.preparingGeneration?.player !== ctx.chat[index]) {
                        jobState.preparingGeneration = startGenerationTrace(ctx, ctx.chat[index]);
                    }
                });
            }
            receiveTurn = trackHandler(async rawMessageIndex => {
                const messageIndex = Number(rawMessageIndex);
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId || !Number.isInteger(messageIndex) || messageIndex < 0) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (messageIndex > 0 && (buildState.deferredOpeningChatId === chatId || buildState.openingWork?.source.chatId === chatId) &&
                    !isOpeningResponse(initCtx.chat?.[messageIndex])) return;
                // Only a real reply can consume a pending generation receipt.
                clearGenerationPrompts();
                const matchedRecallFloor = resolvePendingRecallTarget(initCtx, promptState.pendingRecallContext, messageIndex);
                const capturedRecall = matchedRecallFloor !== null ? promptState.pendingRecallContext : null;
                if (capturedRecall) promptState.pendingRecallContext = null;
                if (storeState.activeGraphChatId !== chatId && !await ensureChatGraphSynced(chatId)) return;
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!getSettings().enabled || !canReadRealtimeReply(msg, true)) return;
                if (ctx?.chatId !== chatId || storeState.activeGraphChatId !== chatId) return;
                const initialSource = silentSource(ctx, messageIndex, true);
                const removal = reconcileFloors(ctx);
                if (removal) await removal;
                if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || !getSettings().enabled) return;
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
                if (messageIndex > 0 && buildState.deferredOpeningChatId === chatId) {
                    if (!isOpeningResponse(liveMsg) || switchedOpening(capturedRecall?.trace, liveCtx.chat)) return;
                    const reply = silentSource(liveCtx, messageIndex, true);
                    if (!reply) return;
                    return ingestFirstReply(liveCtx, reply, capturedRecall);
                }
                await buildState.ingestReply(liveCtx, messageIndex, capturedRecall);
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
                abortActiveRerank();
                const messageIndex = Number(rawIndex);
                if (!Number.isInteger(messageIndex) || messageIndex < 0) return;
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (storeState.activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || storeState.activeGraphChatId !== chatId) return;
                if (msg.is_user) return handlePlayerRevision(ctx, messageIndex);
                if (updateOpeningReply(ctx, messageIndex)) return;
                traceFlow('swipe',messageIndex);
                const previousStamp = floorState.lastChatFloorStamps[messageIndex]?.split('#',1)[0];
                const prevSwipeId = floorState.floorSwipeMap.get(messageIndex) ?? 0;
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
                    if (panelState.mounted && currentChatId() === chatId) updateStatus();
                });
                if (needSilentSwipeRebuild && source) {
                    enqueueSilentTurnExtraction(chatId, messageIndex, source.stamp, source);
                }
            }));
        }

        if (event_types.MESSAGE_EDITED) {
            eventSource.on(event_types.MESSAGE_EDITED, trackHandler(async (rawIndex) => {
                abortActiveRerank();
                const messageIndex = Number(rawIndex);
                if (!Number.isInteger(messageIndex) || messageIndex < 0) return;
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (messageIndex === 0 && deferOpening(initCtx)) return;
                if (storeState.activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                const msg = ctx?.chat?.[messageIndex];
                if (!msg || ctx?.chatId !== chatId || storeState.activeGraphChatId !== chatId) return;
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
                    if (panelState.mounted && currentChatId() === chatId) updateStatus();
                });
                if (needSilentEditRebuild && source) {
                    enqueueSilentTurnExtraction(chatId, messageIndex, source.stamp, source);
                }
            }));
        }

        if (event_types.MESSAGE_DELETED) {
            eventSource.on(event_types.MESSAGE_DELETED, trackHandler(async (arg) => {
                abortActiveRerank();
                const initCtx = getContext();
                const chatId = initCtx?.chatId;
                if (!chatId) return;
                if (storeState.activeGraphChatId !== chatId) {
                    const synced = await ensureChatGraphSynced(chatId);
                    if (!synced) return;
                }
                const ctx = getContext();
                if (!ctx || ctx.chatId !== chatId || storeState.activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return;
                await reconcileFloors(ctx, true, arg);
            }));
        }

        if (event_types.CHAT_DELETED) {
            eventSource.on(event_types.CHAT_DELETED, async (deletedChatId) => {
                const targetId = deletedChatId || currentChatId();
                if (targetId) {
                    abortSilentJobsForChat(targetId);
                    for (const [key,item] of buildState.failedSilentJobs) if (item.chatId===targetId) buildState.failedSilentJobs.delete(key);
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
}
