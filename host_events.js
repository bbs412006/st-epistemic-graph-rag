// Haro runtime · Subscribe to host events once and translate them into domain commands.
import { ASSISTANT_GENERATION_TYPES, MODULE, bindTurnConfig, clearGenerationPrompts, currentChatId, currentStoryFilter, getSettings, log, toast } from './runtime_config.js';
import { ensureDisplayHideRegex } from './display_regex.js';
import { getContext } from '../../../extensions.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { abortSilentJobsForChat, drainDeferredSilentJobs, forgetPendingTurn, recordSilentFailure, resumeRecovery, stageSilentRecovery } from './task_recovery.js';
import { drainDeferredAutoJudge } from './judge_queue.js';
import { detectTransAmPresence, subscribeTransAmEvents } from './transam_bridge.js';
import { abortActiveRerank, archiveState, buildState, floorState, guardState, jobState, panelState, promptState, storeState } from './runtime_state.js';
import { findRealtimeGapFloorsSync } from './backfill_inspection.js';
import { graph, storage } from './runtime_session.js';
import { generationStats, memoryLogStore, recordMarkupReport, recordMemoryOp, reportCounts, startGenerationTrace, stopBeforeRecall, traceFlow } from './diagnostics.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { createWriteAudit } from './write_audit.js';
import { syncHaroFab, tryMount, updateStatus } from './sidebar.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { eventSource, event_types } from '../../../../script.js';
import { releaseRecentGhosts, switchedOpening } from './history_window.js';
import { filterOutgoingArchive } from './request_delivery.js';
import { activeCardTitleForFilter, bindCurrentPersona, canReadRealtimeReply, looksLikeCardTitleLabel, pendingSilentTurn, realtimeGuard, reconcileLiveTurnSource, silentFailureMatches, silentSource, turnEvidence, usesTransAmCalendar } from './turn_source.js';
import { notifyTurnWaiters, releaseForeground, watchTurnTask } from './turn_lifecycle.js';
import { ensureChatGraphSynced, syncCurrentChatGraph } from './graph_sync.js';
import { archiveGeneratedSwipe, bindRecallReply, captureGeneratedSwipe, finishRecallReply, persistFallbackRecall, recordCompletedRecall, resolvePendingRecallTarget, settlePendingRecallFallback } from './recall_receipts.js';
import { awaitingOpeningReply, browsingOpening, deferOpening, forgetReceipt, ingestFirstReply, isOpeningResponse, receiptKey, saveReceipt, updateOpeningReply } from './opening_turn.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp, rowData } from './floor_source.js';
import { initFloorSwipeMap, observeChatRemovals, reconcileFloors } from './branch_sync.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { handleBranchEvent, handleChatChange } from './branch_events.js';
import { reviseSelectedTurn } from './branch_revision.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup, peekInlineCandidateNpcs } from './graph_extraction.js';
import { applyLoreSeedToNpc, collectUnseededParticipants, enqueueNpcLoreProfileSync, evaluateLoreSeedNeed, prepareTurnLoreSeeds, recheckRecentProfiles } from './profile_tasks.js';
import { syncGhostHiddenFloors } from './ghost_tasks.js';
import { checkReplyConsistency, storeGuardRecord } from './consistency_guard.js';
import { abortCoexistBackdropJobs, enqueueCoexistBackdropSync, pruneInvalidatedCoexistBackdrops } from './coexist_tasks.js';

function _heBindTransAmEvents() {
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
            const settings = getSettings();
            const isCoexist = settings.transamArchivePolicy === 'coexist';
            const covCheck = floors.length > 0
                ? findRealtimeGapFloorsSync(floors, ctx?.chat, graph, currentStoryFilter(settings))
                : { covered: false, gapFloors: [] };
            if (covCheck.inputOnly || covCheck.filteredOnly) return;
            if (covCheck.covered || covCheck.reviewed) {
                const retained = covCheck.reviewed;
                recordMemoryOp(cid, {
                    opType: 'transam_batch',
                    title: `三红大总结归档 · 批次 ${batchName || '?'}（${isCoexist ? '协同共存' : (retained ? '已核验' : '已自动交接')}）`,
                    summary: isCoexist
                        ? `新增 ${count} 楼归档，保留三红大总结并按哈罗知情边界出站脱敏，无需重复同步`
                        : (retained
                            ? `新增 ${count} 楼归档，含已确认无新增的内容，保留摘要，无需重复同步`
                            : `新增 ${count} 楼归档，哈罗实时图谱已全覆盖，出站自动滤除，无需重复同步`),
                    stats: { batch: batchName, count, coexist: isCoexist, autoCovered: !retained, noFactsCount: covCheck.noFactsFloors?.length || 0 }
                });
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
                if (isCoexist && settings.coexistApiRefine !== false) {
                    enqueueCoexistBackdropSync(cid, { batches: batchName ? [batchName] : null });
                }
                return;
            }
            if (isCoexist && floors.length > 0) {
                const filteredSet = new Set(Array.isArray(covCheck.filteredFloors) ? covCheck.filteredFloors : []);
                const actionableUnbuilt = (Array.isArray(covCheck.unbuiltFloors) ? covCheck.unbuiltFloors : [])
                    .filter(fl => !filteredSet.has(fl));
                if (actionableUnbuilt.length === 0) {
                    recordMemoryOp(cid, {
                        opType: 'transam_batch',
                        title: `三红大总结归档 · 批次 ${batchName || '?'}（协同共存）`,
                        summary: `新增 ${count} 楼归档，相关楼层均已建图，保留三红大总结并本地防剧透，无需补缺`,
                        stats: { batch: batchName, count, coexist: true, partialCount: covCheck.partialFloors?.length || 0 }
                    });
                    syncHaroBridgeState();
                    refreshMemoryPanel();
                    syncHaroFab();
                    if (settings.coexistApiRefine !== false) {
                        enqueueCoexistBackdropSync(cid, { batches: batchName ? [batchName] : null });
                    }
                    return;
                }
                archiveState.pendingTransamSync = {
                    chatId: cid,
                    batch: batchName,
                    count,
                    floors,
                    ...covCheck,
                    gapFloors: actionableUnbuilt,
                    partialFloors: [],
                    unbuiltFloors: actionableUnbuilt,
                    at: Date.now()
                };
                const unbuiltHint = `${actionableUnbuilt.length} 楼尚未建图（#${actionableUnbuilt.slice(0, 6).join('、#')}${actionableUnbuilt.length > 6 ? '…' : ''}）`;
                recordMemoryOp(cid, {
                    opType: 'transam_batch',
                    title: `三红大总结归档 · 批次 ${batchName || '?'}（协同共存）`,
                    summary: `新增 ${count} 条归档消息，${unbuiltHint}，可按需补齐图谱以增强防剧透`,
                    stats: { batch: batchName, count, coexist: true, gapCount: actionableUnbuilt.length }
                });
                syncHaroBridgeState();
                refreshMemoryPanel();
                syncHaroFab();
                toast(`三红新增归档，有 ${unbuiltHint}，可在哈罗记忆中心按需补齐`, 'info');
                if (settings.coexistApiRefine !== false) {
                    enqueueCoexistBackdropSync(cid, { batches: batchName ? [batchName] : null });
                }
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
            abortCoexistBackdropJobs();
            await enqueueGraphWrite(cid, async () => {
                if (currentChatId() !== cid || storeState.activeGraphChatId !== cid) return;
                const res = graph.markTransamBatchInvalidated(batch, restoredFloors);
                const prunedBackdrops = pruneInvalidatedCoexistBackdrops(graph, batch);
                if (res.markedEvents > 0 || res.releasedCoverage > 0 || prunedBackdrops > 0) {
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
                if (getSettings().transamArchivePolicy === 'coexist' && getSettings().coexistApiRefine !== false) {
                    enqueueCoexistBackdropSync();
                }
            }
        }
    }, globalThis);
}

function _heBindGenerationLifecycle(getReceiveTurn) {
    const finishGeneratedTurn = (name, index = null) => {
        const receiveTurn = getReceiveTurn();
        const ctx = getContext();
        const floor = resolvePendingRecallTarget(ctx, promptState.pendingRecallContext, index, { requireChangedStamp:true });
        if (floor !== null && receiveTurn) {
            if (!rowData(ctx?.chat?.[floor]).text.trim()) return;
            return receiveTurn(floor, { allowEmptyRecall: false });
        }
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
}

function _heRecordRecallUsageOnReply(ctx, chatId, messageIndex, msg, capturedRecall, reply, liveSettings) {
    if (!liveSettings.enabled || !capturedRecall || capturedRecall.chatId !== chatId) return false;
    let changed = false;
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
    return changed;
}

async function _heIngestTurnGraph(ctx, messageIndex, capturedRecall, batch, reply) {
    const opening = batch && messageIndex === 0;
    const chatId = ctx.chatId;
    const msg = ctx.chat[messageIndex];
    const messageText = rowData(msg).text;
    if (!messageText) return;
    const replacing = floorState.floorSwipeMap.has(messageIndex);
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
    const sharedLore = {};
    const seededDone = new Set();
    let preloadedLore = null;
    const pendingRollbackFloor = (replacing || opening || Boolean(realtimeEventAt(graph, messageIndex))) ? messageIndex : null;
    if (!pending && !msg.is_system && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
        const inlineCandidates = peekInlineCandidateNpcs(messageText, messageIndex, ctx.chat);
        const protag = graph.activePersonaId ? graph.npcs.get(graph.activePersonaId) : null;
        if (protag && !inlineCandidates.includes(protag.id)) {
            inlineCandidates.unshift(protag.id);
        }
        if (inlineCandidates.length) {
            try {
                preloadedLore = await prepareTurnLoreSeeds(ctx, chatId, inlineCandidates, {
                    floorIndex: messageIndex,
                    pendingRollbackFloor,
                    encounterText: receipt.prose,
                    shared: sharedLore,
                    allowLlm: !opening,
                    targetGraph: graph,
                    canCommit,
                    cardTitle: activeCardTitleForFilter(ctx)
                });
            } catch (err) {
                log('新角色建图前世界书预拉取失败，继续建图:', err?.message || err);
            }
        }
    }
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
        const markupReport = {writeAudit:createWriteAudit('实时建图'+
            (msg.swipe_id>0 ? ' 第'+(msg.swipe_id+1)+'个回复' : ''))};
        let changed = archiveGeneratedSwipe(capturedRecall);
        const prior = realtimeEventAt(graph, messageIndex);
        if (opening) {
            // Older versions could save a different greeting before
            // play. Its calendar and archive must not follow a swipe.
            if (graph.timeAnchor?.baseFloor === 0 && graph.timeAnchor.currentFloor === 0) graph.timeAnchor = null;
            graph.ensureBaselineTimeAnchor(liveCtx?.chat || ctx.chat, usesTransAmCalendar());
        }
        const continuing = capturedRecall?.triggerType === 'continue' && capturedRecall.expectedFloor === messageIndex;
        // Some hosts replace the tail via MESSAGE_RECEIVED alone. Do not let a
        // missing delta on that branch leave the discarded reply in memory.
        if (pending || ((prior?.silent || prior?.independentReply) && matchesTurn(prior, source))) {
            markupReport.hadDelta = true;
        } else {
            const revision = reviseSelectedTurn(liveCtx,messageIndex,'received',source,{
                continuing, replacing:replacing || opening
            });
            changed ||= revision.changed;
            const appliedSeeds = new Set();
            const applySeed = id => {
                const resolved = graph.npcs.has(id) ? id : graph.resolveNpcId?.(id);
                if (!resolved || appliedSeeds.has(resolved)) return;
                const npc = graph.npcs.get(resolved);
                if (!npc) return;
                const need = evaluateLoreSeedNeed(graph, npc, { allowLlm: !opening, canUseSubApi: true });
                if (!need.needsSeed) return;
                appliedSeeds.add(resolved);
                const r = applyLoreSeedToNpc(graph, resolved, preloadedLore, {
                    floor: messageIndex, recordRevision: true, chatId
                });
                if (r?.changed) changed = true;
                if (r?.applied && !r.hasStages && !r.hasLockedStages && !r.needsLlm && (!r.partial || r.llmAttempted)) {
                    seededDone.add(resolved);
                }
            };
            if (preloadedLore && graph.activePersonaId) {
                applySeed(graph.activePersonaId);
            }
            const onSeedNpcs = preloadedLore ? (ids => { for (const id of ids) applySeed(id); }) : null;
            changed = await parseAndApplyGraphMarkup(messageText, messageIndex, graph, {
                canCommit, stamp: msgStamp, rawChat: liveCtx?.chat || ctx.chat, cardTitle: activeCardTitleForFilter(liveCtx || ctx),
                keepVerifiedRecalls:continuing, report: markupReport, onSeedNpcs
            }) || changed;
        }
        if (!canCommit()) {
            if (currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled) traceFlow('rejected', messageIndex);
            return;
        }
        const evidence = graph.floorEvidence?.(messageIndex);
        if (evidence?.gap) traceFlow(evidence.reason,messageIndex,{facts:evidence.facts,grants:evidence.held},true);
        const liveSettings = getSettings();
        refusedGrantObjects = Array.isArray(markupReport.refusedGrantObjects) ? markupReport.refusedGrantObjects : [];
        const refusedIds = new Set(refusedGrantObjects.map(g => graph.resolveNpcId(g?.npcId)).filter(Boolean));
        const touchedNpcs = [...(markupReport.participants || []), ...(markupReport.trackedNpcs || []), ...(markupReport.createdNpcs || [])];
        appearingUnseededNpcs = collectUnseededParticipants(touchedNpcs, graph)
            .filter(id => !seededDone.has(id) || refusedIds.has(id));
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
        if (_heRecordRecallUsageOnReply(ctx, chatId, messageIndex, msg, capturedRecall, reply, liveSettings)) {
            changed = true;
        }
        if (!msg.is_system && liveSettings.enabled && liveSettings.consistencyGuard !== false &&
            messageIndex >= 1 && receipt.prose) {
            const prevUserRow = ctx.chat?.[messageIndex - 1]?.is_user ? ctx.chat[messageIndex - 1] : null;
            const guardRes = checkReplyConsistency(graph, {
                floor: messageIndex,
                prose: receipt.prose,
                activeNpc: capturedRecall?.speakerNpc || msg.name || '',
                sceneNpcs: capturedRecall?.isSceneMode ? [...(capturedRecall.injectedFactsByNpc?.keys?.() || [])] : [],
                presentNpcs: [...(graph.messagePresence.get(messageIndex) || []), ...(markupReport.participants || [])],
                isSceneMode: Boolean(capturedRecall?.isSceneMode),
                recentPublicText: prevUserRow?.mes || ''
            });
            if (guardRes.findings.length > 0) {
                const stored = storeGuardRecord(guardState, chatId, {
                    floor: messageIndex,
                    stamp: msgStamp,
                    swipe: msg.swipe_id ?? 0,
                    findings: guardRes.findings
                });
                if (stored) {
                    recordMemoryOp(chatId, {
                        opType: 'consistency_guard',
                        floor: messageIndex,
                        title: `一致性守卫 · 第 ${messageIndex} 楼（${stored.findings.length} 项）`,
                        summary: stored.findings.map(f => f.summary).join('；'),
                        stats: {
                            guardRecordId: stored.id,
                            floor: messageIndex,
                            stamp: msgStamp,
                            swipe: msg.swipe_id ?? 0,
                            elapsedMs: guardRes.elapsedMs,
                            guardStatus: 'pending',
                            findings: stored.findings.map(f => ({
                                id: f.id,
                                kind: f.kind,
                                severity: f.severity,
                                npcId: f.npcId,
                                npcName: f.npcName,
                                summary: f.summary,
                                excerpt: f.excerpt
                            }))
                        }
                    });
                }
            }
        }
        markupReport.followUp=needSilentFallback;
        try {
            if (changed) {
                markupReport.saved=false;
                markupReport.saved=await persistCurrentGraph(chatId);
            }
        } finally {
            recordMarkupReport(chatId, messageIndex, markupReport, '实时建图');
        }
        if (changed) await syncGhostHiddenFloors(getContext());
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
        const options = {expectedStamp:msgStamp, source, expectedProse:receipt.prose, filter, refusedGrants:refusedGrantObjects, shared:sharedLore};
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
}

export async function registerHostEvents() {
    try {
        console.log(MODULE, 'jQuery ready，开始初始化');
        const bootSettings = getSettings();
        if (bootSettings.autoSeedProfileFromLore === false) bootSettings.autoSeedProfileFromLore = true;
        try { ensureDisplayHideRegex(getContext()); } catch (err) { log('自动注册显示正则失败:', err); }
        syncHaroBridgeState();
        _heBindTransAmEvents();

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
                let seedProtagId = '';
                await enqueueGraphWrite(chatId,async () => {
                    const before = graph.graphVersion;
                    const person = bindCurrentPersona(getContext(),true);
                    if (person?.id && evaluateLoreSeedNeed(graph, person, { allowLlm: true, canUseSubApi: true }).needsSeed) {
                        seedProtagId = person.id;
                    }
                    if (graph.graphVersion !== before) await persistCurrentGraph(chatId);
                    refreshMemoryPanel();
                });
                if (seedProtagId && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
                    enqueueNpcLoreProfileSync(chatId, [seedProtagId], null);
                }
            });
        }

        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, handleChatChange);
        }

        const trackHandler = handler => (...args) => watchTurnTask(currentChatId(), () => handler(...args));
        let receiveTurn;
        _heBindGenerationLifecycle(() => receiveTurn);

        if (event_types.MESSAGE_RECEIVED) {
            buildState.ingestReply = async (ctx, messageIndex, capturedRecall, batch = null) => {
                const epoch = jobState.turnQueueEpoch;
                const reply = bindRecallReply(ctx, capturedRecall, messageIndex, { allowEmpty: true });
                try {
                    await _heIngestTurnGraph(ctx, messageIndex, capturedRecall, batch, reply);
                } finally {
                    if (epoch === jobState.turnQueueEpoch) finishRecallReply(capturedRecall, { allowEmpty: true });
                }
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
            receiveTurn = trackHandler(async (rawMessageIndex, opts = {}) => {
                const allowEmptyRecall = opts?.allowEmptyRecall !== false;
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
                let capturedRecall = matchedRecallFloor !== null ? promptState.pendingRecallContext : null;
                if (capturedRecall && !allowEmptyRecall) {
                    const prose = extractQueryFloorText(initCtx.chat?.[messageIndex], currentStoryFilter(), messageIndex).text.trim();
                    if (!prose) capturedRecall = null;
                }
                if (capturedRecall) {
                    promptState.pendingRecallContext = null;
                }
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
                void receiveTurn(index).then(()=>forgetReceipt(ctx,receipt),err=>{
                    console.error(MODULE, '实时建图处理异常:', err);
                    if (silentFailureMatches(getContext(),source)) {
                        const saveStage = storeState.unsavedGraph === source.chatId ||
                            err?.code === 'GRAPH_STORAGE_TIMEOUT' || err?.code === 'GRAPH_STORAGE_BLOCKED';
                        recordSilentFailure(
                            source,
                            saveStage ? '本地写入未完成' : '实时建图写入异常',
                            null,
                            { stage: saveStage ? 'save' : 'write' },
                            err
                        );
                    }
                });
            });
        }

        for (const [event, kind] of [
            [event_types.MESSAGE_SWIPED, 'swipe'],
            [event_types.MESSAGE_EDITED, 'edit'],
            [event_types.MESSAGE_DELETED, 'delete']
        ]) {
            if (event) eventSource.on(event, trackHandler(arg => handleBranchEvent(kind,arg)));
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
