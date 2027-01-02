// Haro runtime · Prepare the generation from committed evidence.
import { turnVectorLookup } from './vector_recall.js';
import { ASSISTANT_GENERATION_TYPES, BUILD_PROMPT_TAG, MODULE, PERSPECTIVE_TAG, PROMPT_TAG, analysisRoute, clearGenerationPrompts, currentChatId, currentStoryFilter, getSettings, log, normalizeNativeChronicleSettings, toast } from './runtime_config.js';
import { abortActiveRerank, buildState, guardState, jobState, promptState, storeState } from './runtime_state.js';
import { collectPendingGuardCalibration } from './consistency_guard.js';
import { createRerankTurn } from './rerank_turn.js';
import { getContext } from '../../../extensions.js';
import { enterGenerationPhase, generationStats, logFloorStamp, memoryLogStore, recordRecallLog, startGenerationTrace, stopBeforeRecall, traceFlow } from './diagnostics.js';
import { latestStoryForTurn, openingChanged, recapOnly, recentNarrativeStart, recentWriterText, sceneHistoryText, sceneOmission, switchedOpening, writerBoundary } from './history_window.js';
import { ensureChatGraphSynced } from './graph_sync.js';
import { awaitingOpeningReply, browsingOpening, deferOpening } from './opening_turn.js';
import { boundedTurnWait, rubyBusy, turnBusy } from './turn_lifecycle.js';
import { detectTransAmPresence, estimateTokens, mergeConsecutiveAbsentPlaceholders, stripPrivatePanels } from './transam_bridge.js';
import { reconcileFloors, selectedRoleReader } from './branch_sync.js';
import { bindCurrentPersona, bindPersonaOnTarget, looksLikeCardTitleLabel, personaStamp, usesTransAmCalendar } from './turn_source.js';
import { enqueueGraphWrite, graphForSend } from './graph_commit.js';
import { checkLegacyFollowups } from './followup_tasks.js';
import { computeVisibleFullFloors, currentQueryTurn, inferLatestSceneLocation, narrativeText, perspectiveChanged, resolveHostExtensionPrompt, resolveHostMacroLine, resolveLatestObservedPresence, resolveSceneNpcs, resolveVisiblePresentNpcsForNpc, samePerspective, transamWindowCoordinated, writingPerspective } from './writing_context.js';
import { eventSource, event_types, extension_prompt_types, setExtensionPrompt } from '../../../../script.js';
import { filterOutgoingArchive } from './request_delivery.js';
import { describeAssistantStoryBody } from './story_filter.js';
import { floorStamp, isReadableChatRow, rowData } from './floor_source.js';
import { turnContinuityHint, buildDynamicStateAnchors } from './turn_local.js';
import { realtimeEventAt } from './turn_identity.js';
import { buildConnectionPaused } from './task_recovery.js';
import { characterRules, characterRoster } from './character_contract.js';
import { buildGraphRulesText } from './graph_extraction.js';
import { applyGhostHideToFloors, computeSteppedHideTargets } from './ghost_hide.js';
import { setDomMessageGhost } from './ghost_tasks.js';
import { recallWindow, dedupSceneRunnerUps } from './recall_pipeline.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { applyChronicleRerankSelection, selectFloorChroniclesForRecall } from './floor_chronicles.js';

function _wtNativeChronicleState(graph, s) {
    const nc = normalizeNativeChronicleSettings(s?.nativeChronicle);
    const enabled = Boolean(nc.enabled);
    const hasChronicles = Boolean(graph?.floorSummaries instanceof Map && graph.floorSummaries.size > 0);
    const active = enabled && hasChronicles;
    return {
        active,
        enabled,
        hasChronicles,
        keepRecentRaw: nc.keepRecentRawFloors,
        recallMaxCount: nc.recallMaxCount,
        recallMaxChars: nc.recallMaxChars,
        recentBridgeCount: nc.recentBridgeCount,
        llmRerank: nc.llmRerank
    };
}

// Exclude stale, hidden or missing sources even outside the preset's window.
function excludedChronicleFloors(graph, rawChat) {
    const excluded = new Set();
    for (const floor of graph.floorSummaries.keys()) {
        const msg = rawChat[floor];
        if (!isReadableChatRow(msg, {allowUser:true}) || !graph.hasValidFloorSummary(floor, msg)) excluded.add(floor);
    }
    return excluded;
}

function _wtComputeChronicleTrimmableFloors(chat, precomputedFloors, rawChat, graph, keepRecentRaw, excluded) {
    const trimmable = new Set();
    if (!Array.isArray(chat) || !chat.length || typeof graph?.hasValidFloorSummary !== 'function') return trimmable;
    const visibleIndices = [];
    for (let i = 0; i < chat.length; i++) {
        const row = chat[i];
        const fl = precomputedFloors[i];
        if (!row || row.is_system || (Number.isInteger(fl) && rawChat?.[fl]?.is_system)) continue;
        visibleIndices.push(i);
    }
    const olderCount = Math.max(0, visibleIndices.length - keepRecentRaw);
    for (let k = 0; k < olderCount; k++) {
        const idx = visibleIndices[k];
        const fl = precomputedFloors[idx];
        if (!Number.isInteger(fl) || fl < 0) continue;
        // Pass 1 (fail-closed): trim older floors that directly have a verified valid chronicle.
        if (graph.floorSummaries.has(fl) && !excluded.has(fl)) {
            trimmable.add(fl);
        }
    }
    // Pass 2: in alternating SillyTavern chats, chronicles live on assistant floors and embed the
    // preceding user input. Trim an older user floor when its immediately following assistant floor
    // (fl + 1) is already in trimmable, preserving fail-closed if fl has an explicit stale summary
    // or a mismatched coveredFloors stamp.
    for (let k = 0; k < olderCount; k++) {
        const idx = visibleIndices[k];
        const fl = precomputedFloors[idx];
        if (!Number.isInteger(fl) || fl < 0 || trimmable.has(fl)) continue;
        const row = rawChat?.[fl] ?? chat[idx];
        if (!row?.is_user) continue;
        if (graph.floorSummaries?.has?.(fl)) continue;
        const nextRow = rawChat?.[fl + 1] ?? (precomputedFloors[idx + 1] === fl + 1 ? chat[idx + 1] : null);
        if (!nextRow || nextRow.is_user || nextRow.is_system) continue;
        if (!trimmable.has(fl + 1)) continue;
        if (graph.coveredFloors?.has?.(fl) && graph.coveredFloors.get(fl) !== floorStamp(row)) continue;
        const nextEv = realtimeEventAt(graph, fl + 1);
        if (nextEv?.userStamp && nextEv.userStamp !== floorStamp(row)) continue;
        trimmable.add(fl);
    }
    return trimmable;
}

function _wtParseFloorKey(rawFloor) {
    if (typeof rawFloor === 'number') return Number.isInteger(rawFloor) && rawFloor >= 0 ? rawFloor : -1;
    if (typeof rawFloor === 'string' && /^\d+$/.test(rawFloor.trim())) {
        const n = Number(rawFloor.trim());
        return Number.isInteger(n) && n >= 0 ? n : -1;
    }
    return -1;
}

function _wtHasDirectScoreSignal(item) {
    if (!item?.isCore) return true;
    const b = item.scoreBreakdown;
    if (!b || typeof b !== 'object') return true;
    if (b.focusedPath || b.identityBoost || b.reunionBoost || b.learnedTriggerHit || b.currentTurnLearnedTriggerHit ||
        (b.turnBoost || 0) > 0 || (b.referenceBoost || 0) > 0 || (b.threadBoost || 0) > 0 ||
        (b.anchorBoost || 0) > 0 || (b.pathBoost || 0) > 0 || (b.episodeBoost || 0) > 0 ||
        (b.timeBoost || 0) > 0 || (b.llmScore || 0) > 0) return true;
    const lex = (b.topicLexical || 0) > 0 ? b.topicLexical : (b.lexical || 0);
    const vec = b.hasRealVector === true ? Math.max(0, b.vector || 0) : 0;
    const concept = b.concept || 0;
    return lex >= 0.10 || vec >= 0.24 || concept >= 0.35;
}

function _wtBuildFactScoreByFloor(graph, groups = [], wideCandidateFloorMaps = []) {
    const map = new Map();
    if (Array.isArray(groups)) {
        for (const group of groups) {
            if (!Array.isArray(group)) continue;
            for (const item of group) {
                if (!item || typeof item !== 'object') continue;
                if (item.distortedContent || item.sourceType === 'RUMOR_FALSE' || item.sourceType === 'INFERRED') continue;
                if (!_wtHasDirectScoreSignal(item)) continue;
                const fact = item.factId ? graph?.facts?.get?.(item.factId) : null;
                if (fact && (fact.isFalseRumor || fact.inferenceTarget)) continue;
                const fl = Number.isInteger(fact?.messageId)
                    ? fact.messageId
                    : (Number.isInteger(item.messageId) ? item.messageId : null);
                if (fl === null || fl < 0) continue;
                const score = Number(item.score);
                if (!Number.isFinite(score) || score <= 0) continue;
                const clamped = Math.min(1, score);
                if (clamped > (map.get(fl) || 0)) map.set(fl, clamped);
            }
        }
    }
    const wideList = Array.isArray(wideCandidateFloorMaps)
        ? wideCandidateFloorMaps
        : (wideCandidateFloorMaps ? [wideCandidateFloorMaps] : []);
    for (const mapLike of wideList) {
        if (!mapLike || typeof mapLike !== 'object') continue;
        const entries = mapLike instanceof Map ? mapLike.entries() : Object.entries(mapLike);
        for (const [rawFl, rawSc] of entries) {
            const fl = _wtParseFloorKey(rawFl);
            if (fl < 0) continue;
            const score = Number(rawSc);
            if (!Number.isFinite(score) || score <= 0) continue;
            const damped = Math.min(1, score * 0.85);
            if (damped > (map.get(fl) || 0)) map.set(fl, damped);
        }
    }
    return map;
}

function _wtBuildHookBoostByFloor(graph, viewerId, wokenHits = [], cutoff = Infinity) {
    const hookBoostByFloor = new Map();
    if (!graph || !Array.isArray(wokenHits) || !wokenHits.length) return hookBoostByFloor;
    for (const hit of wokenHits) {
        const cmt = hit?.commitment || hit;
        const rawFid = cmt?.factId;
        if (!rawFid) continue;
        const fact = graph.facts?.get?.(rawFid) || graph.resolveFactRef?.(rawFid) || null;
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
        const fl = fact.messageId;
        if (!Number.isInteger(fl) || fl < 0) continue;
        if (Number.isFinite(cutoff) && fl > cutoff) continue;
        const isRestrictedFact = Boolean(fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget);
        if (viewerId) {
            if (fact.authorRevoked?.includes?.(viewerId)) continue;
            const edge = graph._evidenceAt?.(viewerId, fact.id, cutoff);
            if (edge && (edge.forgotten || edge.confidence === 0 || edge.conflictRumor || (edge.leakFlag && (!edge.leakFlag.status || edge.leakFlag.status === 'quarantined')))) continue;
            if (isRestrictedFact && (!edge || edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED')) continue;
        }
        const rawScore = Number(hit?.score);
        const boost = Number.isFinite(rawScore) && rawScore > 0
            ? Math.min(0.22, Math.max(0.18, Math.round((0.18 + Math.min(1, rawScore / 10) * 0.04) * 1000) / 1000))
            : 0.18;
        if (boost > (hookBoostByFloor.get(fl) || 0)) hookBoostByFloor.set(fl, boost);
    }
    return hookBoostByFloor;
}

function _wtApplySceneProjectionAndMasking({
    chat, rawChat, precomputedFloors, graph, context, s, type, historyType, replacing, targetFloor,
    tailIsAssistant, totalMessages, isSceneMode, resolvedNpc, sceneNpcs, usedPresentNpcs, taPresence, firstNarrative
}) {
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
        : Math.max(2, Number(s.recentWindowSize) || 16);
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
        if (shouldInjectPerspective) perspective = graph.perspectiveFor(resolvedNpc, s.customPrompts);
    }
    const perspectiveText = resolveHostExtensionPrompt([perspective, recentNarrativeFloors.size
        ? writerBoundary(recentRows, sceneAudience || [], isSceneMode ? '' : resolvedNpc) : ''].filter(Boolean).join('\n'), context);
    if (perspectiveText) setExtensionPrompt(PERSPECTIVE_TAG, perspectiveText, extension_prompt_types.IN_CHAT, 1);

    return {
        recentNarrativeFloors, recentRows, latestStory, coordinated, cutoff, isolationMode,
        preMaskChars, windowFloors, sceneAudience, sceneHistoryFloors, beforeProjection, perspectiveText
    };
}

function _wtComposeBuildRulesAndConsolidation({
    graph, context, s, type, replacing, targetFloor, retrievalMsgId, rawChat, activeNpc, resolvedNpc,
    isSceneMode, sceneAudience, usedPresentNpcs, queryText, turnText, activeFacts, visibleFullFloors,
    taPresence, presetCalendar, startChatId
}) {
    let injectedBuildText = '';
    const buildRows = taPresence.patched ? [] : undefined;
    const promiseFacts = taPresence.patched ? new Set() : undefined;
    const hasSubApiForBuild = (s.summaryApi?.mode || 'tavern') !== 'tavern' && !buildConnectionPaused(s) && !s.pauseBackground;
    const realtimeBuildMode = ['hybrid', 'background', 'inline'].includes(s.realtimeBuildMode) ? s.realtimeBuildMode : 'hybrid';
    const skipInlineBuildRules = realtimeBuildMode === 'background' && hasSubApiForBuild;
    if (realtimeBuildMode==='background' && !hasSubApiForBuild && type!=='continue') traceFlow('inlineFallback',targetFloor);

    promptState.promptedConsolidation = null;
    graph._lastPromptedConsolidationKey = null;
    graph._lastPromptedConsolidation = null;
    if (type !== 'continue' && !skipInlineBuildRules) {
        const useSceneTurnTag = isSceneMode || !graph.npcs.has(resolvedNpc) || looksLikeCardTitleLabel(activeNpc);
        const turnTag = useSceneTurnTag ? 'scene' : Array.from(activeNpc, char => /[A-Za-z0-9_-]/.test(char) ? char : `u${char.codePointAt(0).toString(16)}`).join('_');
        const anchor = graph.ensureBaselineTimeAnchor(rawChat, presetCalendar);
        const knownNames = replacing ? '' : characterRoster(graph,turnText || queryText,targetFloor,
            isSceneMode ? sceneAudience : [resolvedNpc,...usedPresentNpcs],20).join(', ');
        const excludedNames = [...graph.excludedNpcs.values()].map(n => n.name).slice(0, 50);
        const hasArchivedNpcs = graph.archivedNpcs?.size > 0;
        const protagonistName = graph.activePersonaId
            ? (graph.npcs.get(graph.activePersonaId)?.name || graph.activePersonaId)
            : '';
        const calendarRule = taPresence.timelineEnabled
            ? 'storyTime 只照录本轮正文最后一个有效 <ta_time>，缺失则省略。保留原历法，不补写时间标签。回忆和计划不改变现场时间。'
            : 'storyTime 只照录正文明确的现场时间，保留原历法。时间不明则省略，不补写时间标签。回忆和计划不改变现场时间。';
        const ROLE_USER = 1;
        const continuity = turnContinuityHint(graph, {
            floor:targetFloor, prose:queryText, activeNpc:resolvedNpc, isSceneMode,
            contextNpcs:sceneAudience, factIds:activeFacts.map(row => row.factId),
            autoCommitments:s.autoCommitments !== false, outRows:buildRows, promiseFacts
        });
        const stateAnchorAudience = isSceneMode
            ? (sceneAudience || []).filter(Boolean)
            : (resolvedNpc && graph.npcs.has(resolvedNpc) ? [resolvedNpc] : []);
        const dynamicStateAnchor = stateAnchorAudience.length && typeof buildDynamicStateAnchors === 'function'
            ? buildDynamicStateAnchors(graph, {
                floor: targetFloor,
                candidateIds: stateAnchorAudience,
                includeItems: false
            })
            : '';

        let consolidatePrompt = '';
        if (s.inlineConsolidateEnabled !== false && !replacing && typeof graph.findPendingConsolidationGroups === 'function') {
            const requiredAudience = isSceneMode
                ? (sceneAudience || []).filter(Boolean)
                : (resolvedNpc && graph.npcs.has(resolvedNpc) ? [resolvedNpc] : []);
            if (requiredAudience.length) {
                const pendingGroups = graph.findPendingConsolidationGroups({
                    visibleFullFloors,
                    currentMsgId: retrievalMsgId
                });
                const safeGroup = pendingGroups.find(g =>
                    requiredAudience.every(npc => Array.isArray(g.knowers) && g.knowers.includes(npc))
                );
                if (safeGroup) {
                    consolidatePrompt = graph.buildInlineConsolidationPrompt?.(safeGroup, s.customPrompts?.episodeConsolidate) || '';
                    if (consolidatePrompt) {
                        const knowersSig = safeGroup.facts?.[0]
                            ? graph.computeFactKnowersSignature?.(safeGroup.facts[0].id, retrievalMsgId) || ''
                            : '';
                        const promptedRecord = knowersSig ? {
                            chatId: startChatId,
                            key: safeGroup.key,
                            knowersSig,
                            childFactIds: safeGroup.facts.map(f => f.id),
                            knowers: Array.isArray(safeGroup.knowers) ? [...safeGroup.knowers] : [],
                            floor: targetFloor
                        } : null;
                        promptState.promptedConsolidation = promptedRecord;
                        graph._lastPromptedConsolidationKey = safeGroup.key;
                        graph._lastPromptedConsolidation = promptedRecord;
                    }
                }
            }
        }

        if (taPresence.patched && taPresence.haroRuleEnabled) {
            // H3: 固定建图规则已在三红 ta-haro-memory（depth 4 system）缓存，本轮仅注入轻量动态约束（<100 token，user role depth 1 位于执行锁后）
            const compactLines = [
                `[HARO TURN CONSTRAINTS]`,
                `- 事实ID前缀：turn_${targetFloor}_${turnTag}_<序号>；输出位置：Slot 8（正文、所有已启用三红侧栏/尾部块及 UpdateVariable/tableEdit 之后）。`,
                `- 强制授权：只要 facts 非空，严禁把 grants 留空；每条事实的亲历者（ACTOR，含当前发言角色、独自行动者与主角）和明确目击者（WITNESS）须逐条写入 grants，npcId 须用剧情原文/中文真名（禁用拼音代号如 su_qing），quote 摘含角色名的正文逐字原句；普通 ACTOR/WITNESS 勿填 distortedContent/sourceNpc/noticedCue，present 不会自动授权。`,
                taPresence.historyWindowEnabled
                    ? `- 摘要分工：<ta_record>仅提示查漏，<ta_graph_delta>逐场核对正文尤其结尾，核实持久变化、获知原句及对应事实编号，勿重复流水账。单回合切场把较早同场者填入 earlierPresent，明确远程通讯参与的 ACTOR 可标 remote:true。`
                    : `- 逐场核对：<ta_graph_delta>逐场核对正文尤其结尾，核实持久变化、获知原句及对应事实编号，勿重复流水账。单回合切场把较早同场者填入 earlierPresent，明确远程通讯参与的 ACTOR 可标 remote:true。`,
                `- 略过纯景物和重复动作。单纯离场只更新在场名单，未见、未闻、不知情只限制授权，不单列事实。持续公共变化的 facts[].content 照录正文完整原句。无人在场的纯幕后事件可无知情人，勿虚构目击或设置旁白开关。`,
                `- 认知红线：玩家发言中未说出口的心理活动、动机、计划、回忆或感受对所有 NPC 0% 可见，严禁写入 facts 或授给任何在场人物。`,
                presetCalendar ? '- ' + calendarRule : taPresence.timelineEnabled
                    ? `- storyTime：照抄本轮 <ta_time>（若省略将自动读取 <ta_time>）。`
                    : `- storyTime 基准：起始 ${anchor.baseLabel} / 最新 ${anchor.currentLabel}（第${anchor.currentFloor}楼）。`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                compactLines.push(`- "${activeNpc}" 是卡名，禁止写入 present/grants。`);
            }
            compactLines.push(characterRules({allowBeliefs:s.recallV2?.theoryOfMind!==false}));
            compactLines.push('- 伤势变化/痊愈、职务任免、物品易手/消耗或跨地离场用 facts[].state 沿用实体和字段，填新值及 supersedesFactId。profilePatches 填首次明确或增量变化的身份(identity)、势力(affiliation)、职衔(role)、特色自称(selfTitle，普通“我”留空)、外貌穿戴、处境情绪、性格，附具名 quote 原句，值摘原词，未知略。逐人核对亲历、接收和目击，确知者各给 grants，旁人不知情勿合写。回忆、传言、假设勿改现状。');
            if (protagonistName) compactLines.push(`- 主角「${protagonistName}」（可用真名或 user）与其他角色同等建图与授权，持久变化写 profilePatches / facts[].state 并附 quote，主角主动关系据正文或用户原话。`);
            if (knownNames) compactLines.push(`- 已有角色名（请复用）：${knownNames}（稳定跨场景昵称/外号写进 aliases:{"真名":["昵称"]}；勿填大叔/老板等泛称，师兄/大人/笨蛋等互称改填 relations[].addressAs）。`);
            if (hasArchivedNpcs) compactLines.push('- 非必要勿输出花名册；已移入背景的角色除非本轮明确重新登场，否则不要写入 present/grants。');
            if (excludedNames.length) compactLines.push(`- 排除记录名单（勿建档/授权）：${excludedNames.join('、')}`);
            compactLines.push('- 已有线索的 narrative.key 可填本人获知的前序事实短编号。约定更新沿用提醒编号，quote 引本轮获知原句，履约含交付者、物件与接收者。');
            const filter = currentStoryFilter(s);
            if (filter && (filter.includeTags || filter.includeRegex || filter.excludeTags || filter.excludeRegex)) {
                compactLines.push(`- 正文范围：${describeAssistantStoryBody(filter)}`);
            }
            if (continuity) compactLines.push(continuity);
            if (dynamicStateAnchor) compactLines.push(dynamicStateAnchor);
            injectedBuildText = compactLines.join('\n') + consolidatePrompt;
            setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
        } else {
            const hybridLight = realtimeBuildMode === 'hybrid' && hasSubApiForBuild;
            const timelineConstraint = presetCalendar ? calendarRule : `[当前剧情时间基准] 起始锚点：${anchor.baseLabel} | 最新已知时间：${anchor.currentLabel}（第${anchor.currentFloor}楼）。请延续该时间线在 storyTime 中写出本回合事件发生的具体时间。`;
            const extraConstraints = [
                `- 事实ID前缀：turn_${targetFloor}_${turnTag}_<序号>；仅使用剧情真实角色名（禁写角色卡/版本标题），同一人物复用图中原名。`,
                `- 强制授权：只要 facts 非空，grants 不可留空；每条事实的亲历者（ACTOR，含当前发言角色、独自行动者与主角）和明确目击者（WITNESS）须逐条用剧情原文/中文真名（禁用拼音代号如 su_qing）写入 grants 并附具名逐字原句，present 不会自动授权。`
            ];
            if (activeNpc && !context.groupId && s.speakerMode === 'follow' && looksLikeCardTitleLabel(activeNpc)) {
                extraConstraints.push(`- 注意：「${activeNpc}」是角色卡/版本标题而非人物名，严禁写入 present、earlierPresent、userPresent 或 grants[].npcId，请使用真实角色名。`);
            }
            if (protagonistName) {
                extraConstraints.push(`- 当前主角「${protagonistName}」（可用真名或 user）与其他角色同等建图与授权。`);
            }
            if (knownNames) {
                extraConstraints.push(`- 已有角色名（请优先复用）：${knownNames}。`);
            }
            if (hasArchivedNpcs) {
                extraConstraints.push('- 勿输出全员花名册；已移入背景的角色除非本轮明确重新登场，否则不要写入 present/grants。');
            }
            if (excludedNames.length) extraConstraints.push(`- 排除记录名单（勿建档或授权记忆，物理在场与动作可记）：${excludedNames.join('、')}`);
            if (continuity) extraConstraints.push(continuity);
            if (dynamicStateAnchor && !hybridLight) extraConstraints.push(dynamicStateAnchor);
            if (taPresence.live) {
                extraConstraints.push(
                    `- 三红 Slot 8：将唯一闭合的 <ta_graph_delta>...</ta_graph_delta> 放在 </ta_record>/</ta_choices>/<UpdateVariable>/<!-- <tableEdit> --> 之后的 Slot 8；<ta_npc_inner>/<ta_inner> 仅可授给本人。`
                );
            }
            injectedBuildText = `${buildGraphRulesText(s, presetCalendar, { hybridLight, protagonistName })}\n\n${timelineConstraint}\n\n[本轮附加约束]\n${extraConstraints.join('\n')}${consolidatePrompt}`;
            if (taPresence.live) {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1, false, ROLE_USER);
            } else {
                setExtensionPrompt(BUILD_PROMPT_TAG, injectedBuildText, extension_prompt_types.IN_CHAT, 1);
            }
        }
    }
    return { injectedBuildText, buildRows, promiseFacts };
}

function _wtInjectMemoryAndTrimHistory({
    chat, rawChat, precomputedFloors, graph, context, s, replacing, targetFloor, retrievalMsgId,
    tailIsAssistant, totalMessages, isSceneMode, resolvedNpc, skipOpeningRecall, scenePrompt,
    readVoiceSource, activeFacts, coreFacts, historicalFacts, maxPromptChars, recallOpts,
    injectedFactsByNpc, emittedHistoricalIds, emittedReminders, focusLines, presetCalendar,
    compactRules, visibleFullFloors, hiddenFloorCeiling, queryText, usedPresentNpcs,
    currentSceneLocation, taPresence, coordinated, cutoff, beforeProjection, recentNarrativeFloors,
    startChatId, sceneAudience, outReunionAnchors, outGuardCalibration,
    recalledChronicles = null, chronicleMeta = null, nativeChronicleActive = false, chronicleTrimmableFloors = null,
    wokenCommitments = null
}) {
    let injectedMemoryText = '';
    if (skipOpeningRecall) {
        // 首轮尚未建图时不执行召回与记忆注入，等待首条回复到达后依次建图 #0 与本楼
    } else if (isSceneMode) {
        if (scenePrompt) {
            injectedMemoryText = resolveHostExtensionPrompt(stripPrivatePanels(scenePrompt), context);
        }
    } else {
        const emittedFacts = [];
        const prompt = graph.buildEpistemicPrompt({
            npcId: resolvedNpc, readVoiceSource, skipEmpty:true,
            activeFacts,
            coreFacts,
            historicalFacts,
            maxPromptChars,
            recallOptions: recallOpts,
            outEmittedFacts: emittedFacts,
            outHistoricalFactIds: emittedHistoricalIds,
            outCommitmentReminders: emittedReminders,
            outReunionAnchors,
            outFocusLines: focusLines,
            outMeta: chronicleMeta,
            recalledChronicles,
            wokenCommitments,
            presetCalendar,
            compactRules,
            customPrompts: s.customPrompts,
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
        if (s.debugLog) {
            console.log(MODULE, `注入 | 角色=${resolvedNpc} | 召回=${activeFacts.length} | 实际注入=${emittedFacts.length} | 纪要=${chronicleMeta?.chronicleCount || 0} | 楼层=${totalMessages} | 裁剪=${cutoff}\n` + injectedMemoryText);
        }
    }
    if (!skipOpeningRecall && s.consistencyGuard !== false) {
        const guardCal = collectPendingGuardCalibration(guardState, {
            chatId: startChatId || context?.chatId || '',
            rawChat,
            targetFloor,
            isSceneMode,
            resolvedNpc,
            sceneNpcs: isSceneMode ? (sceneAudience || []) : [],
            isRegen: replacing,
            floorStampFn: floorStamp
        });
        if (guardCal?.text) {
            if (outGuardCalibration && typeof outGuardCalibration === 'object') {
                Object.assign(outGuardCalibration, guardCal);
            }
            const safeCal = resolveHostExtensionPrompt(stripPrivatePanels(guardCal.text), context);
            if (safeCal) {
                injectedMemoryText = injectedMemoryText ? `${injectedMemoryText}\n${safeCal}` : safeCal;
            }
        }
    }
    if (injectedMemoryText) {
        setExtensionPrompt(PROMPT_TAG, injectedMemoryText, extension_prompt_types.IN_CHAT, 1);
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

    // Native Per-Floor Chronicles NEVER mutate msg.is_system; chat rows stay 100% visible in SillyTavern.
    if (!nativeChronicleActive && !coordinated && !taPresence.detected &&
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

    // #3: 单次倒序遍历同时按原始 precomputedFloors / beforeProjection 完成裁剪与协调占位清理，
    // 防止 chat.splice() 后下标错位导致 beforeProjection / precomputedFloors 失配；
    // 原生纪要启用时禁用旧版 legacy 裁剪，严格遵守 keepRecentRawFloors。
    const hasChronicleTrim = Boolean(chronicleTrimmableFloors && chronicleTrimmableFloors.size > 0);
    const hasLegacyTrim = !nativeChronicleActive && !coordinated && cutoff > 0;
    if (hasChronicleTrim || hasLegacyTrim || beforeProjection) {
        const legacyLimit = hasLegacyTrim ? Math.min(Math.max(0, cutoff), chat.length) : 0;
        for (let i = chat.length - 1; i >= 0; i--) {
            const fl = precomputedFloors[i];
            const row = chat[i];
            const trimByChronicle = Boolean(chronicleTrimmableFloors?.has(fl));
            const trimByLegacy = hasLegacyTrim && i < legacyLimit && graph.isCoveredFloor(fl, row, rawChat);
            const dropCoordinatedPlaceholder = Boolean(
                beforeProjection &&
                i < cutoff &&
                row &&
                row !== beforeProjection[i] &&
                !row.is_system &&
                !recentNarrativeFloors.has(fl) &&
                (row.mes === sceneOmission || row.mes === '【本角色未注意到该段细节】' ||
                    row.mes === `[第${fl}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]`)
            );
            if (trimByChronicle || trimByLegacy || dropCoordinatedPlaceholder) {
                chat.splice(i, 1);
            }
        }
    }
    if (!beforeProjection && !isSceneMode && s.maskAbsentHistory && s.mergeAbsentPlaceholders !== false) {
        mergeConsecutiveAbsentPlaceholders(chat, resolvedNpc);
    }

    return injectedMemoryText;
}

function _wtRecordTurnReceipt({
    startChatId, trace, graph, rawChat, chat, expectedPersona, resolvedNpc, myEpoch, isSceneMode,
    sceneNpcs, sceneFocusNpcs, sceneAudience, sceneHistoryFloors, recentNarrativeFloors, recentRows,
    historyType, latestStory, perspectiveText, isolationMode, cutoff, windowFloors, preMaskChars,
    injectedMemoryText, injectedBuildText, buildRows, promiseFacts, type, focusLines, maxPromptChars,
    targetFloor, retrievalMsgId, beforeFloorStamp, usedPresentNpcs, queryText, turnText,
    skipOpeningRecall, recallElapsedMs, sceneRecallDetails, sceneMergedItems, injectedFactsByNpc,
    activeFacts, historicalFacts, singleMeta, emittedHistoricalIds, emittedReminders,
    reunionAnchors = [], guardCalibration = null, chronicleMeta = null, chronicleTrimmableFloors = null
}) {
    const postMaskChars = chat.reduce((sum, m) => sum + (typeof m?.mes === 'string' ? m.mes.length : 0), 0);
    const maskedSavedChars = Math.max(0, preMaskChars - postMaskChars);
    promptState.lastInterceptorSnapshot = {
        chatId: startChatId,
        trace, readView:graph,
        evidence:graph.captureDeliveryEvidence(chronicleMeta?.relationEvidence
            ? [...injectedFactsByNpc, ...chronicleMeta.relationEvidence] : injectedFactsByNpc, retrievalMsgId),
        chronicleEvidence:chronicleMeta?.delivery,
        chronicleTrimmedFloors: chronicleTrimmableFloors?.size ? new Set(chronicleTrimmableFloors) : null,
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
        ...(chronicleMeta?.chronicleCount > 0 ? {
            chronicleCount: chronicleMeta.chronicleCount,
            chronicleChars: chronicleMeta.chronicleChars,
            chronicleTokens: Math.ceil((Number(chronicleMeta.chronicleChars) || 0) * 0.65),
            chronicleFloors: chronicleMeta.chronicleFloors,
            chronicleExpandedDedupedFacts: chronicleMeta.chronicleExpandedDedupedFacts || 0,
            ...(chronicleMeta.chronicleBridgeCount > 0 ? { chronicleBridgeCount: chronicleMeta.chronicleBridgeCount } : {}),
            ...(chronicleMeta.chronicleHookBoostedCount > 0 ? { chronicleHookBoostedCount: chronicleMeta.chronicleHookBoostedCount } : {}),
            ...(chronicleMeta.chronicleCoreferenceBoosted ? { chronicleCoreferenceBoosted: true } : {}),
            ...(chronicleMeta.chronicleRareCharHits > 0 ? { chronicleRareCharHits: chronicleMeta.chronicleRareCharHits } : {})
        } : {}),
        ...(chronicleMeta?.chronicleRerankUsed ? { chronicleRerankUsed: true } : {}),
        ...(chronicleMeta?.chronicleRerankCached ? { chronicleRerankCached: true } : {}),
        ...(chronicleMeta?.chronicleRerankFallback ? { chronicleRerankFallback: true } : {}),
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
            traceFlow('recall',targetFloor,{
                visible:visibleCount,recalled:recalledCount,selected:emittedCount,
                ...(chronicleMeta?.chronicleCount > 0 ? { chronicles: chronicleMeta.chronicleCount } : {}),
                ms:Math.round(recallElapsedMs)
            });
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
            // Preserve the boundary, not another copy of the player's text.
            ...(turnText && queryText.endsWith(turnText) && {queryStart:queryText.length-turnText.length}),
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
            ...(maskedSavedChars > 0 ? { maskedSavedChars } : {}),
            items: logItems,
            runnerUpCandidates,
            ...(reunionAnchors?.length ? { reunionAnchors } : {}),
            ...(guardCalibration?.text ? { guardCalibration } : {}),
            ...((chronicleMeta?.chronicleCount > 0 || chronicleMeta?.chronicleRerankUsed || chronicleMeta?.chronicleRerankFallback) ? {
                chronicleCount: chronicleMeta.chronicleCount || 0,
                chronicleChars: chronicleMeta.chronicleChars || 0,
                chronicleFloors: Array.isArray(chronicleMeta.chronicleFloors) ? chronicleMeta.chronicleFloors : [],
                chronicleExpandedDedupedFacts: chronicleMeta.chronicleExpandedDedupedFacts || 0,
                chronicleTotalEligible: chronicleMeta.chronicleTotalEligible ?? (chronicleMeta.chronicleCount || 0),
                chronicleBelowThreshold: Boolean(chronicleMeta.chronicleBelowThreshold),
                ...(chronicleMeta.chronicleBridgeCount > 0 ? { chronicleBridgeCount: chronicleMeta.chronicleBridgeCount } : {}),
                ...(chronicleMeta.chronicleRerankUsed ? { chronicleRerankUsed: true } : {}),
                ...(chronicleMeta.chronicleRerankCached ? { chronicleRerankCached: true } : {}),
                ...(chronicleMeta.chronicleRerankFallback ? { chronicleRerankFallback: true } : {}),
                ...(chronicleMeta.chronicleHookBoostedCount > 0 ? { chronicleHookBoostedCount: chronicleMeta.chronicleHookBoostedCount } : {}),
                ...(chronicleMeta.chronicleCoreferenceBoosted ? { chronicleCoreferenceBoosted: true } : {}),
                ...(chronicleMeta.chronicleRareCharHits > 0 ? { chronicleRareCharHits: chronicleMeta.chronicleRareCharHits } : {}),
                chronicleItems: Array.isArray(chronicleMeta.chronicleItems) ? chronicleMeta.chronicleItems : []
            } : {})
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

async function prepareWritingTurn(chat, abort, type, s, prior, trace, localRetry = false) {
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
        catch (err) {
            if (err?.code === 'TURN_TIMEOUT') trace.waitTimeout = true;
            return pause('楼层刚有删改，尚未确认当前分支。请在重排完成后重试。');
        }
    }
    if (myEpoch !== promptState.generationEpoch || startChatId !== currentChatId()) return;
    const writeActive = Boolean(startChatId && (storeState.activeWriteContext?.chatId === startChatId || storeState.unsavedGraph === startChatId));
    if (!writeActive) bindCurrentPersona(context);
    const graph = graphForSend(startChatId);
    if (writeActive) {
        bindPersonaOnTarget(graph, context);
        void enqueueGraphWrite(startChatId, () => {
            const liveCtx = getContext();
            if (liveCtx?.chatId === startChatId) bindCurrentPersona(liveCtx);
            return true;
        });
    }
    if (!background && !localRetry) void checkLegacyFollowups().catch(() => log('旧档核对稍后重试'));
    if (myEpoch !== promptState.generationEpoch || startChatId !== currentChatId() || !getSettings().enabled) return;
    const rawChat = Array.isArray(context.chat) ? context.chat : [];
    const precomputedFloors = graph.sourceFloors(chat, rawChat);

    const expectedPersona = personaStamp(context);
    const followState = writingPerspective(context, s, chat);
    const { activeNpc, resolvedNpc, isSceneMode } = followState;
    if (!isSceneMode && !activeNpc && !detectTransAmPresence(context, globalThis).patched) return;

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
    if (!localRetry && replacing && tailIsAssistant && chat !== rawChat && lastCopy && !lastCopy.is_user &&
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

    const { queryText, querySegments, rows: queryRows } = recallWindow(
        chat, precomputedFloors, resolvedNpc, isSceneMode, currentStoryFilter(s), (npc, floor) => {
            const cast = graph.messagePresence.get(floor);
            return cast?.size && !cast.has(npc);
        });
    const readVoiceSource = selectedRoleReader(rawChat,currentStoryFilter(s));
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

    const taPresence = detectTransAmPresence(context, globalThis);
    const presetCalendar = usesTransAmCalendar(taPresence);
    // 仅当补丁版三红预设处于活跃状态且替代认知规则模块启用时才精简页脚；旧聊天残留标记不得触发精简
    const compactRules = Boolean(
        taPresence.patched &&
        (taPresence.haroRuleEnabled || taPresence.epistemicGateEnabled || taPresence.characterContinuityEnabled)
    );
    const hasMeaningfulNpc = [...graph.npcs.values()].some(n => {
        if (!n) return false;
        if (!n.isProtagonist) return true;
        const p = n.profile;
        return Boolean(p && (p.loreSeeded || p.identity || p.role || p.affiliation || p.appearance || p.health || p.status || p.items || p.publicTraits || p.privateTraits || p.abilities?.length)) ||
            Boolean(n.relations && Object.keys(n.relations).length) ||
            Boolean(n.chapters?.length);
    });
    const skipOpeningRecall = awaitingOpening && !realtimeEventAt(graph, 0) && !graph.facts.size && !hasMeaningfulNpc;
    const injectedFactsByNpc = new Map();
    const emittedReminders = [];
    const reunionAnchors = [];
    const guardCalibration = {};
    const focusLines = taPresence.patched ? [] : undefined;
    const currentSceneLocation = inferLatestSceneLocation(rawChat, retrievalMsgId, graph);
    const ncState = _wtNativeChronicleState(graph, s);
    const coordinatedPre = transamWindowCoordinated(context, s);
    const preWindow = (coordinatedPre && Number.isInteger(taPresence.historyFloors) && taPresence.historyFloors > 0)
        ? taPresence.historyFloors
        : Math.max(2, Number(s.recentWindowSize) || 16);
    const preRawCutoff = Math.max(0, totalMessages - preWindow);
    const preCutoff = s.steppedWindow ? Math.floor(preRawCutoff / 6) * 6 : preRawCutoff;
    const preFirstNarrative = recentNarrativeStart(taPresence, rawChat, historyType, s, graph);
    const effectivePreCutoff = preFirstNarrative !== null
        ? (() => { const idx = precomputedFloors.findIndex(fl => Number.isInteger(fl) && fl >= preFirstNarrative); return idx < 0 ? totalMessages : idx; })()
        : preCutoff;
    const visibleLegacyCutoff = (ncState.active && !coordinatedPre) ? 0 : effectivePreCutoff;
    let hiddenFloorCeiling = (ncState.active && !coordinatedPre && preFirstNarrative === null)
        ? null
        : (effectivePreCutoff > 0 && Number.isInteger(precomputedFloors[effectivePreCutoff - 1])
            ? precomputedFloors[effectivePreCutoff - 1]
            : null);
    const visibleFullFloors = computeVisibleFullFloors(chat, precomputedFloors, rawChat, visibleLegacyCutoff, resolvedNpc, isSceneMode, s, graph, preFirstNarrative);

    const excludedFloors = ncState.active ? excludedChronicleFloors(graph, rawChat) : null;
    const chronicleTrimmableFloors = ncState.active
        ? _wtComputeChronicleTrimmableFloors(chat, precomputedFloors, rawChat, graph, ncState.keepRecentRaw, excludedFloors)
        : new Set();
    if (chronicleTrimmableFloors.size > 0) {
        let maxTrimmed = hiddenFloorCeiling ?? -Infinity;
        for (const fl of chronicleTrimmableFloors) {
            visibleFullFloors.delete(fl);
            if (fl > maxTrimmed) maxTrimmed = fl;
        }
        if (Number.isFinite(maxTrimmed)) hiddenFloorCeiling = maxTrimmed;
    }
    const chronicleCutoff = Number.isInteger(targetFloor)
        ? targetFloor
        : (Number.isFinite(retrievalMsgId) ? retrievalMsgId + 1 : Infinity);
    let recalledChronicles = null;
    let singleWokenCommitments = null;
    const chronicleMeta = {};

    const hasNarratorFacts = graph.hasEnabledNarration();
    let recallElapsedMs = 0;
    const viewVersion = graph.graphVersion;
    const published = storeState.published;
    const revision = storeState.activeGraphRevision;
    let invalidated = false;
    const viewCurrent = () => !invalidated && graph.graphVersion === viewVersion && storeState.published === published &&
        storeState.activeGraphRevision === revision;
    const needsRerankSourceGuard = s.llmRerank === true || (ncState.active && ncState.llmRerank === true);
    const sourceStamps = needsRerankSourceGuard ? queryRows.filter(row => rawChat[row.floor]).map(({ floor }) => [floor, floorStamp(rawChat[floor])]) : [];
    const sourcesCurrent = () => sourceStamps.every(([floor, stamp]) => getContext()?.chat?.[floor] && floorStamp(getContext().chat[floor]) === stamp);
    const reranking = createRerankTurn({
        chatId: startChatId, epoch: myEpoch, floor: trace?.floor, settings: s, context, background: background || localRetry, maxPromptChars,
        isCurrent: () => viewCurrent() && sourcesCurrent() &&
            samePerspective({ activeNpc: resolvedNpc, isSceneMode, personaStamp: expectedPersona }, getContext())
    });
    const { callback: llmRerankCb, chronicleCallback, signal: rerankSignal, active: isGenerationStillActive } = reranking;
    const chronicleMinRerankScore = Math.max(0.8, Math.round(((Number(s.llmRerankMinScore) || 1.5) * 0.8) * 10) / 10);
    const lookup = turnVectorLookup(s, trace, startChatId,
        () => isGenerationStillActive() && graph.embedder?.spaceId, rerankSignal);
    const recallOpts = {
        ...s.recallV2,
        queryVector: lookup.queryVector,
        skipQueryVector: localRetry,
        onInvalidated() { invalidated = true; },
        autoCommitments: s.autoCommitments,
        commitmentCooldown: s.commitmentCooldown
    };
    try {
        if (!skipOpeningRecall) {
            enterGenerationPhase(trace, 'recall');
            const recallStartMs = trace.since;
            if (isSceneMode) {
                const observedPresent = resolveLatestObservedPresence(rawChat, retrievalMsgId, graph);
                const isCutawayScene = Boolean(followState.isCutaway && Array.isArray(followState.targetNpcs) && followState.targetNpcs.length);
                if (Array.isArray(followState.targetNpcs)) {
                    sceneNpcs = followState.targetNpcs.slice(0, 4);
                    sceneFocusNpcs = sceneNpcs.slice();
                    usedPresentNpcs = isCutawayScene ? sceneNpcs.slice() : observedPresent;
                } else {
                    const scenePick = resolveSceneNpcs(rawChat, { maxFloor: retrievalMsgId, queryText, observedPresent, view: graph });
                    sceneNpcs = scenePick.sceneNpcs;
                    sceneFocusNpcs = scenePick.focusNpcs;
                    usedPresentNpcs = observedPresent;
                }
                if (sceneNpcs.length || hasNarratorFacts || ncState.active) scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, retrievalMsgId, queryText, {
                    turnText, readVoiceSource,
                    querySegments, queryRows,
                    rerankCandidates: llmRerankCb,
                    signal: rerankSignal,
                    topK,
                    maxPromptChars,
                    recallOptions: recallOpts,
                    presentNpcs: usedPresentNpcs,
                    focusNpcs: sceneFocusNpcs,
                    currentLocation: currentSceneLocation,
                    outInjectedByNpc: injectedFactsByNpc,
                    outCommitmentReminders: emittedReminders,
                    outReunionAnchors: reunionAnchors,
                    outFocusLines: focusLines,
                    outRecallDetails: sceneRecallDetails,
                    outSceneMerged: sceneMergedItems,
                    outMeta: chronicleMeta,
                    chronicleRecall: ncState.active ? {
                        enabled: true,
                        ...(isCutawayScene ? { sceneAudience: sceneNpcs } : {}),
                        querySegments,
                        cutoff: chronicleCutoff, excludedFloors,
                        maxCount: ncState.recallMaxCount,
                        maxChars: ncState.recallMaxChars,
                        recentBridgeCount: ncState.recentBridgeCount,
                        rerankChronicles: ncState.llmRerank ? chronicleCallback : null,
                        minRerankScore: chronicleMinRerankScore
                    } : null,
                    presetCalendar,
                    compactRules,
                    customPrompts: s.customPrompts,
                    visibleFullFloors,
                    fallbackToVisible: true,
                    hiddenFloorCeiling
                });
            } else {
                const presentNpcs = resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, retrievalMsgId, graph);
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
                if (ncState.active) {
                    const factScoreByFloor = _wtBuildFactScoreByFloor(
                        graph,
                        [activeFacts, coreFacts, historicalFacts],
                        [res.candidateFloorScores || singleMeta?.candidateFloorScores]
                    );
                    const cmtNpc = graph.resolveNpcId?.(resolvedNpc) || resolvedNpc;
                    singleWokenCommitments = typeof graph.getProactiveCommitmentsForNpc === 'function'
                        ? graph.getProactiveCommitmentsForNpc(cmtNpc, {
                            autoCommitments: recallOpts?.autoCommitments,
                            commitmentCooldown: recallOpts?.commitmentCooldown,
                            currentMsgId: retrievalMsgId,
                            queryText,
                            presentNpcs: usedPresentNpcs,
                            currentLocation: currentSceneLocation || '',
                            currentStoryTime: graph.calendarAt?.(retrievalMsgId, presetCalendar) || ''
                        })
                        : [];
                    const singleHookCutoff = Math.min(retrievalMsgId, Number.isFinite(chronicleCutoff) ? chronicleCutoff - 1 : Infinity);
                    const hookBoostByFloor = _wtBuildHookBoostByFloor(graph, cmtNpc, singleWokenCommitments, singleHookCutoff);
                    recalledChronicles = selectFloorChroniclesForRecall(graph, {
                        queryText,
                        querySegments,
                        activeId: resolvedNpc,
                        sceneAudience: null,
                        isSceneMode: false,
                        visibleFullFloors,
                        cutoff: chronicleCutoff, excludedFloors,
                        factScoreByFloor,
                        maxCount: ncState.recallMaxCount,
                        maxChars: ncState.recallMaxChars,
                        recentBridgeCount: ncState.recentBridgeCount,
                        locationHint: currentSceneLocation || '',
                        hookBoostByFloor
                    });
                    if (
                        ncState.llmRerank &&
                        typeof chronicleCallback === 'function' &&
                        recalledChronicles &&
                        !recalledChronicles.belowThreshold &&
                        !recalledChronicles.meta?.isChitchat &&
                        recalledChronicles.shortlist?.length > 1 &&
                        !rerankSignal?.aborted
                    ) {
                        let rr;
                        try {
                            rr = await chronicleCallback({
                                queryText,
                                querySegments,
                                activeLabel: resolvedNpc,
                                shortlist: recalledChronicles.shortlist,
                                maxSelect: ncState.recallMaxCount,
                                isAuthorized: () => viewCurrent() && isGenerationStillActive()
                            });
                        } catch (err) {
                            if (err?.name === 'AbortError' || rerankSignal?.aborted) throw err;
                            rr = { ok: false, fallback: true, reason: err?.message || 'error' };
                        }
                        if (rerankSignal?.aborted) {
                            const abortErr = new Error('Aborted');
                            abortErr.name = 'AbortError';
                            throw abortErr;
                        }
                        if (rr?.ok && rr.scoresByFloor && !rr.skipped) {
                            recalledChronicles = applyChronicleRerankSelection(recalledChronicles, rr, {
                                maxCount: ncState.recallMaxCount,
                                maxChars: ncState.recallMaxChars,
                                minRerankScore: chronicleMinRerankScore
                            });
                        } else if (rr?.fallback) {
                            recalledChronicles = {
                                ...recalledChronicles,
                                rerank: { used: false, fallback: true, reason: rr.reason || '' }
                            };
                        }
                    }
                }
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
        reranking.release();
    }

    // Retrieval is asynchronous; never apply a result after the user switched chats or speakers.
    if (!isGenerationStillActive() || !sourcesCurrent()) return;
    if (!samePerspective({ activeNpc: resolvedNpc, isSceneMode, personaStamp:expectedPersona }, getContext())) {
        return pause(perspectiveChanged);
    }

    if (!localRetry && !skipOpeningRecall) trace.precisionNote = reranking.note();
    if (!viewCurrent()) {
        // Another role may have completed before a concurrent graph publication.
        // Rebuild the whole scene from one committed view, without more API calls.
        if (localRetry) return;
        trace.precisionNote = '图谱或知情权变化，本轮已按最新权限在本地重算';
        return prepareWritingTurn(chat, abort, type, getSettings(), prior, trace, true);
    }
    lookup.finish(isSceneMode ? sceneRecallDetails.some(detail=>detail.meta?.usedVector) : singleMeta?.usedVector);

    const firstNarrative = recentNarrativeStart(detectTransAmPresence(context, globalThis), rawChat, historyType, s, graph);
    if (switchedOpening(trace, getContext()?.chat)) return pause(openingChanged);
    const {
        recentNarrativeFloors, recentRows, latestStory, coordinated, cutoff, isolationMode,
        preMaskChars, windowFloors, sceneAudience, sceneHistoryFloors, beforeProjection, perspectiveText
    } = _wtApplySceneProjectionAndMasking({
        chat, rawChat, precomputedFloors, graph, context, s, type, historyType, replacing, targetFloor,
        tailIsAssistant, totalMessages, isSceneMode, resolvedNpc, sceneNpcs, usedPresentNpcs, taPresence, firstNarrative
    });
    if (chronicleTrimmableFloors.size > 0 && windowFloors instanceof Set) {
        for (const fl of chronicleTrimmableFloors) windowFloors.delete(fl);
    }

    const { injectedBuildText, buildRows, promiseFacts } = _wtComposeBuildRulesAndConsolidation({
        graph, context, s, type, replacing, targetFloor, retrievalMsgId, rawChat, activeNpc, resolvedNpc,
        isSceneMode, sceneAudience, usedPresentNpcs, queryText, turnText, activeFacts, visibleFullFloors,
        taPresence, presetCalendar, startChatId
    });

    const injectedMemoryText = _wtInjectMemoryAndTrimHistory({
        chat, rawChat, precomputedFloors, graph, context, s, replacing, targetFloor, retrievalMsgId,
        tailIsAssistant, totalMessages, isSceneMode, resolvedNpc, skipOpeningRecall, scenePrompt,
        readVoiceSource, activeFacts, coreFacts, historicalFacts, maxPromptChars, recallOpts,
        injectedFactsByNpc, emittedHistoricalIds, emittedReminders, focusLines, presetCalendar,
        compactRules, visibleFullFloors, hiddenFloorCeiling, queryText, usedPresentNpcs,
        currentSceneLocation, taPresence, coordinated, cutoff, beforeProjection, recentNarrativeFloors,
        startChatId, sceneAudience, outReunionAnchors: reunionAnchors, outGuardCalibration: guardCalibration,
        recalledChronicles, chronicleMeta, nativeChronicleActive: ncState.active, chronicleTrimmableFloors,
        wokenCommitments: singleWokenCommitments
    });
    if (singleMeta && (chronicleMeta.chronicleCount > 0 || chronicleMeta.chronicleRerankUsed || chronicleMeta.chronicleRerankFallback)) {
        Object.assign(singleMeta, chronicleMeta);
    }

    _wtRecordTurnReceipt({
        startChatId, trace, graph, rawChat, chat, expectedPersona, resolvedNpc, myEpoch, isSceneMode,
        sceneNpcs, sceneFocusNpcs, sceneAudience, sceneHistoryFloors, recentNarrativeFloors, recentRows,
        historyType, latestStory, perspectiveText, isolationMode, cutoff, windowFloors, preMaskChars,
        injectedMemoryText, injectedBuildText, buildRows, promiseFacts, type, focusLines, maxPromptChars,
        targetFloor, retrievalMsgId, beforeFloorStamp, usedPresentNpcs, queryText, turnText,
        skipOpeningRecall, recallElapsedMs, sceneRecallDetails, sceneMergedItems, injectedFactsByNpc,
        activeFacts, historicalFacts, singleMeta, emittedHistoricalIds, emittedReminders,
        reunionAnchors, guardCalibration, chronicleMeta, chronicleTrimmableFloors
    });
}
