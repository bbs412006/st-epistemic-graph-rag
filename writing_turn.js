// Haro runtime · Prepare the generation from committed evidence.
import { turnVectorLookup } from './vector_recall.js';
import { ASSISTANT_GENERATION_TYPES, BUILD_PROMPT_TAG, MODULE, PERSPECTIVE_TAG, PROMPT_TAG, analysisRoute, clearGenerationPrompts, currentChatId, currentStoryFilter, getSettings, log, toast } from './runtime_config.js';
import { abortActiveRerank, archiveState, buildState, jobState, promptState, storeState } from './runtime_state.js';
import { rerankCandidatesWithLlm } from './recall_reranker.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary } from './provider_api.js';
import { getContext } from '../../../extensions.js';
import { enterGenerationPhase, generationStats, logFloorStamp, memoryLogStore, recordRecallLog, startGenerationTrace, stopBeforeRecall, traceFlow } from './diagnostics.js';
import { latestStoryForTurn, openingChanged, recapOnly, recentNarrativeStart, recentWriterText, sceneHistoryText, sceneOmission, switchedOpening, writerBoundary } from './history_window.js';
import { ensureChatGraphSynced } from './graph_sync.js';
import { awaitingOpeningReply, browsingOpening, deferOpening } from './opening_turn.js';
import { boundedTurnWait, rubyBusy, turnBusy } from './turn_lifecycle.js';
import { detectTransAmPresence, estimateTokens, mergeConsecutiveAbsentPlaceholders, stripPrivatePanels } from './transam_bridge.js';
import { reconcileFloors } from './branch_sync.js';
import { bindCurrentPersona, looksLikeCardTitleLabel, personaStamp, usesTransAmCalendar } from './turn_source.js';
import { graphForSend } from './graph_commit.js';
import { checkLegacyFollowups } from './followup_tasks.js';
import { buildCleanQuery, buildQuerySegments, computeVisibleFullFloors, currentQueryTurn, inferLatestSceneLocation, narrativeText, perspectiveChanged, resolveHostExtensionPrompt, resolveHostMacroLine, resolveLatestObservedPresence, resolveSceneNpcs, resolveVisiblePresentNpcsForNpc, samePerspective, transamWindowCoordinated, writingPerspective } from './writing_context.js';
import { eventSource, event_types, extension_prompt_types, setExtensionPrompt } from '../../../../script.js';
import { filterOutgoingArchive } from './request_delivery.js';
import { describeAssistantStoryBody, floorStamp, rowData, turnContinuityHint } from './backfill.js';
import { realtimeEventAt } from './turn_identity.js';
import { buildConnectionPaused } from './task_recovery.js';
import { beliefRule, buildGraphRulesText } from './graph_extraction.js';
import { applyGhostHideToFloors, computeSteppedHideTargets } from './ghost_hide.js';
import { setDomMessageGhost } from './ghost_tasks.js';
import { dedupSceneRunnerUps } from './recall_pipeline.js';
import { refreshMemoryPanel } from './memory_panel.js';

export async function interceptGeneration(chat, contextSize, abort, type) {
    const s = getSettings();
    clearGenerationPrompts(!s.enabled || ASSISTANT_GENERATION_TYPES.has(type));
    if (!s.enabled) {
        abortActiveRerank();
        jobState.preparingGeneration = null;
        promptState.pendingRecallContext = null;
        promptState.generationEpoch++;
        return;
    }
    // 非助手生成请求（如 quiet / impersonate / 外部 MVU 更新）仅清空注入槽，绝不覆盖等待落定的 pendingRecallContext 或打断正在进行的生成轮次
    if (!ASSISTANT_GENERATION_TYPES.has(type) || !Array.isArray(chat) || chat.length === 0) return;
    abortActiveRerank();
    promptState.pendingRecallContext = null;
    const myEpoch = ++promptState.generationEpoch;
    const prior = promptState.regenerationSource;
    promptState.regenerationSource = null;
    const ctx = getContext();
    const pending = jobState.preparingGeneration;
    const trace = type === 'normal' && pending?.player && pending.chatId === ctx?.chatId &&
        ctx.chat?.at(-1) === pending.player ? pending : startGenerationTrace(ctx);
    trace.player = null;
    trace.epoch = myEpoch;
    jobState.preparingGeneration = trace;
    try {
        await prepareWritingTurn(chat, abort, type, s, prior, trace);
    } finally {
        if (jobState.preparingGeneration === trace) jobState.preparingGeneration = null;
    }
}

async function prepareWritingTurn(chat, abort, type, s, prior, trace) {
    const myEpoch = trace.epoch;
    const pause = reason => {
        stopBeforeRecall(trace, trace.waitTimeout ? 'wait_timeout' : 'haro', reason);
        toast(reason, 'warning');
        abort?.(true);
    };
    if (switchedOpening(trace, getContext()?.chat)) return pause(openingChanged);

    if (myEpoch !== promptState.generationEpoch) return;

    const initialChatId = getContext()?.chatId;
    if (!initialChatId || initialChatId !== trace.chatId) return;
    if (storeState.activeGraphChatId !== initialChatId) {
        const synced = await ensureChatGraphSynced(initialChatId);
        if (!synced || myEpoch !== promptState.generationEpoch) return;
    }

    const context = getContext();
    const startChatId = context?.chatId;
    if (!startChatId || startChatId !== initialChatId || storeState.activeGraphChatId !== startChatId) return;
    if (browsingOpening(context.chat)) {
        deferOpening(context);
        return;
    }
    const awaitingOpening = awaitingOpeningReply(context.chat);
    if (trace.openingSwipe != null) {
        trace.openingNote = '#0 免正文校验';
        if (awaitingOpening) {
            buildState.deferredOpeningChatId = startChatId;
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
        try { await boundedTurnWait(structure, 300, jobState.turnController?.signal); }
        catch { return pause('楼层刚有删改，尚未确认当前分支。请在重排完成后重试。'); }
    }
    if (myEpoch !== promptState.generationEpoch || startChatId !== currentChatId()) return;
    bindCurrentPersona(context);
    const graph = graphForSend(startChatId);
    if (!background) void checkLegacyFollowups().catch(() => log('旧档核对稍后重试'));
    if (myEpoch !== promptState.generationEpoch || startChatId !== currentChatId() || !getSettings().enabled) return;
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
    traceFlow(background ? 'fast' : 'send',targetFloor,{revision:storeState.activeGraphRevision,tasks:jobState.turnTasks.size});
    const retrievalMsgId = type === 'continue' ? targetFloor : Math.max(0, targetFloor - 1);
    const beforeFloorStamp = rawChat[targetFloor] ? floorStamp(rawChat[targetFloor]) : '';

    const queryText = buildCleanQuery(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
    const querySegments = buildQuerySegments(chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s));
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

    const lookup=turnVectorLookup(s,trace,startChatId,()=>myEpoch===promptState.generationEpoch &&
        startChatId===currentChatId() && getSettings().enabled && graph.embedder?.spaceId);
    const recallOpts = {
        ...s.recallV2,
        queryVector:lookup.queryVector,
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
    // Codex #1 + P2 #10: 为本轮生成创建专属精排 AbortController，并在每次精排请求（含粗排+细排）前强校验发起聊天与生成轮次
    const rerankController = typeof AbortController === 'function' ? new AbortController() : null;
    promptState.activeRerankController = rerankController;
    const rerankSignal = rerankController?.signal || null;
    const isGenerationStillActive = () => Boolean(
        myEpoch === promptState.generationEpoch &&
        getSettings().enabled &&
        getContext()?.chatId === startChatId &&
        storeState.activeGraphChatId === startChatId &&
        !rerankSignal?.aborted
    );
    const makeStaleAbortError = () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        return err;
    };
    const rerankProvider = analysisProvider(s);
    const canRunLlmRerank = Boolean(
        s.llmRerank === true &&
        (rerankProvider?.config?.mode || 'tavern') !== 'tavern' &&
        typeof rerankCandidatesWithLlm === 'function' &&
        !archiveState.backfillJob &&
        !background
    );
    const guardedGenerateSummaryForRerank = async (cfgArg, reqArg, ctxArg) => {
        if (!isGenerationStillActive() || reqArg?.signal?.aborted) {
            throw makeStaleAbortError();
        }
        return generateSummary(cfgArg, { ...reqArg, kind: rerankProvider.kind }, ctxArg);
    };
    const llmRerankCb = canRunLlmRerank
        ? ({ npcId, queryText: qText, querySegments: qSegs, candidates, topK: kLim, signal }) => {
            if (!isGenerationStillActive() || signal?.aborted) {
                throw makeStaleAbortError();
            }
            return rerankCandidatesWithLlm({
                chatId: startChatId,
                npcId,
                queryText: qText,
                querySegments: qSegs,
                candidates,
                topK: kLim,
                summaryApi: rerankProvider.config,
                generateSummaryFn: guardedGenerateSummaryForRerank,
                buildSystemPromptFn: typeof buildBackfillSystemPrompt === 'function' ? buildBackfillSystemPrompt : null,
                ctx: context,
                cache: promptState.rerankLruCache,
                minScore: Number(s.llmRerankMinScore) || 1.5,
                signal: signal || rerankSignal
            });
        }
        : null;
    try {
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
                    querySegments,
                    rerankCandidates: llmRerankCb,
                    signal: rerankSignal,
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
                    queryContext: { presentNpcs, turnText, querySegments },
                    recallOptions: recallOpts,
                    rerankCandidates: llmRerankCb,
                    signal: rerankSignal,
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
    } catch (err) {
        if (err?.name === 'AbortError' || rerankSignal?.aborted || !isGenerationStillActive()) return;
        throw err;
    } finally {
        if (promptState.activeRerankController === rerankController) promptState.activeRerankController = null;
    }

    lookup.finish(isSceneMode ? sceneRecallDetails.some(detail=>detail.meta?.usedVector) : singleMeta?.usedVector);
    // Retrieval is asynchronous; never apply a result after the user switched chats or speakers.
    if (myEpoch !== promptState.generationEpoch || !getSettings().enabled || getContext()?.chatId !== startChatId || storeState.activeGraphChatId !== startChatId) return;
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
            if (graph.activePersonaId) compactLines.push('- 主角用 user，持久变化写 facts[].state 并附 quote。只给 NPC 授权。主角主动关系只据用户原话。');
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
        s.autoHideCoveredFloors && Array.isArray(rawChat) && context?.chatId === storeState.activeGraphChatId) {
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
    promptState.lastInterceptorSnapshot = {
        chatId: startChatId,
        trace, readView:graph,
        evidence:graph.captureDeliveryEvidence(injectedFactsByNpc,retrievalMsgId),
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
        promptState.lastInterceptorSnapshot.recallLogId = recordedRecallLogId;
        refreshMemoryPanel();
    }

    // Codex #8 & #9 修复：仅在有实际进入提示词的条目、需回挂回复摘要的召回日志或首轮延迟建图待接管回复时，按生成回合与预期楼层绑定上下文
    promptState.pendingRecallContext = (injectedFactsByNpc.size > 0 || emittedReminders.length || recordedRecallLogId || skipOpeningRecall)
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
            analysisRoute: analysisRoute(),
            recallLogId: recordedRecallLogId
        }
        : null;
}
