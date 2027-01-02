// Haro runtime · Verify and account for the final outgoing memory packet.
import { currentSceneAudience, finalTurnCue, historySummary, latestStoryIssue, openingChanged, recapOnly, recentNarrativeRows, recentNarrativeStart, recentWriterText, sceneHistoryText, sceneOmission, scopeHistoryBackfill, switchedOpening } from './history_window.js';
import { getContext } from '../../../extensions.js';
import { archiveState, promptState, storeState } from './runtime_state.js';
import { validChronicleDelivery } from './floor_chronicles.js';
import { compactFocusedRecaps, focusFollowups } from './followup_focus.js';
import { isTransAmAuxiliaryMessage, outgoingText, replaceOutgoingText } from './outgoing_text.js';
import { rowData } from './floor_source.js';
import { ASSISTANT_GENERATION_TYPES, MODULE, currentChatId, getSettings } from './runtime_config.js';
import { browsingOpening } from './opening_turn.js';
import { graphForSend } from './graph_commit.js';
import { enterGenerationPhase, generationStats, memoryLogStore, nowMs, traceFlow } from './diagnostics.js';
import { diagnoseUnverifiedMemory, discardStalePrompt, perspectiveChanged, prepareWriterMarkup, samePerspective, writingPerspective } from './writing_context.js';
import { GRAPH_OPEN_RE, GRAPH_STRIP_RE, HARO_MEMORY_MARKER, detectTransAmPresence, estimateTokens, normalizeTransAmStoryMarkup, restoreTransAmLabels, sanitizeTransAmBlocksForNpc, stripPrivatePanels } from './transam_bridge.js';
import { personaStamp } from './turn_source.js';
import { analysisSnapshot } from './analysis_snapshot.js';
import { recentEvidence, compactRecentMemory, finalizeStoryContext } from './story_context.js';
import { isOpen as isMemoryCenterOpen, refreshMemoryPanel } from './memory_panel.js';

function matchesNarrativeRow(ctx, row, text, { allowNormalizedStory = false } = {}) {
    if (typeof text !== 'string') return false;
    const source = row.content.trim();
    let value = text.trim();
    if (source === value) return true;
    // ST can add a name after the interceptor in both solo and group chats.
    // Only the exact live name and entire original body are accepted.
    const name = ctx?.chat?.[row.floor]?.name?.trim();
    if (name && value.startsWith(name)) {
        const rest = value.slice(name.length);
        if (/^[：:]/.test(rest)) {
            value = rest.slice(1).trim();
            if (value === source) return true;
        }
    }
    if (allowNormalizedStory && row.role === 'assistant') {
        const normSource = normalizeTransAmStoryMarkup(source).trim();
        const normValue = normalizeTransAmStoryMarkup(value).trim();
        if (normSource && normSource === normValue) return true;
    }
    return false;
}

// When TRANS-AM's ta-history-window is off or yields to Haro (historyWindowOwner='haro'),
// its script skips stamping __taFloor. Annotate verified recent rows conservatively from
// newest to oldest so arrangeNarrative and compactRecentMemory keep full alignment.
function stampRecentNarrativeFloors(messages, rows, ctx) {
    if (!Array.isArray(messages) || !messages.length || !Array.isArray(rows) || !rows.length) return;
    if (rows.every(row => messages.some(m => m && m.role === row.role && m.__taFloor === row.floor))) return;
    const isTrailingGate = m => m?.role === 'user' && m.__taFloor == null && !m.__taHistoryBackfilled &&
        typeof m.content === 'string' &&
        /^\s*<ta_rule_epistemic_gate>[^<>]*<\/ta_rule_epistemic_gate>\s*$/.test(m.content);
    let cursor = messages.length - 1;
    if (isTrailingGate(messages[cursor])) cursor--;
    const matched = [];
    for (let r = rows.length - 1; r >= 0; r--) {
        const row = rows[r];
        let found = -1;
        for (let j = cursor; j >= 0; j--) {
            const m = messages[j];
            if (!m || m.role !== row.role || m.__taHistoryCompacted || m.__taHistoryBackfilled ||
                m.tool_calls?.length || m.tool_call_id) continue;
            if (Number.isInteger(m.__taFloor)) {
                if (m.__taFloor === row.floor) {
                    found = j;
                    break;
                }
                continue;
            }
            const candidates = [outgoingText(m), m.__taRawContentBeforeTransform];
            if (candidates.some(s => matchesNarrativeRow(ctx, row, s, { allowNormalizedStory: true }))) {
                found = j;
                break;
            }
        }
        if (found >= 0) {
            matched.push([found, row.floor]);
            cursor = found - 1;
        }
    }
    for (const [idx, floor] of matched) {
        if (!Number.isInteger(messages[idx].__taFloor)) {
            messages[idx].__taFloor = floor;
        }
    }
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
    const matchesCopy = (row, text) => matchesNarrativeRow(ctx, row, text, { allowNormalizedStory: true });
    // Migrated presets may put a standalone gate after the player's floor.
    // Never treat that instruction as player text, or move a real chat floor.
    const tail = messages.at(-1);
    const trailingGate = tail?.role === 'user' && tail.__taFloor == null && !tail.__taHistoryBackfilled &&
        typeof tail.content === 'string' &&
        /^\s*<ta_rule_epistemic_gate>[^<>]*<\/ta_rule_epistemic_gate>\s*$/.test(tail.content);
    const last = messages.at(trailingGate ? -2 : -1);
    if (player?.role !== 'user' || last?.role !== 'user' || last.__taFloor !== player.floor ||
        !matchesCopy(player, outgoingText(last))) return;
    const copies = new Map(rows.map(row => [row.floor, row]));
    const aligned = messages.filter(m => {
        const row = copies.get(m.__taFloor);
        return row && m !== last && m.role === row.role && !m.__taHistoryCompacted && !m.__taHistoryBackfilled &&
            [outgoingText(m), m.__taRawContentBeforeTransform].some(s => matchesCopy(row, s));
    });
    if (!aligned.some(m => m.role === 'assistant')) return;
    // The recent window can begin with a player action. Keep it next to the
    // reply, even when the following messages have been grouped by ST.
    const first = aligned[0];
    const { perspectiveText, storyMemory } = promptState.lastInterceptorSnapshot;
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

export async function filterOutgoingArchive(data) {
    if (!Array.isArray(data?.messages) || data.messages.some(isTransAmAuxiliaryMessage)) return;
    const ctx = getContext();
    const s = getSettings();
    const chatId = ctx?.chatId;
    // Pausing Haro disables all of its outgoing transformations.
    if (!s.enabled) return;
    const startEpoch = promptState.generationEpoch;
    const writing = !data.dryRun && ASSISTANT_GENERATION_TYPES.has(data.type || 'normal');
    const captured = browsingOpening(ctx?.chat) ? null : promptState.lastInterceptorSnapshot;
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
    if (delivery) {
        const current = graphForSend(chatId);
        if (captured.chronicleEvidence && !validChronicleDelivery(current, ctx.chat, captured.chronicleEvidence))
            return discardStalePrompt(data, ctx, startEpoch, '已选纪要的原楼、分支或知情范围已变化，请重新生成。', captured);
        if (captured.evidence && !current.validDeliveryEvidence(captured.evidence))
            return discardStalePrompt(data, ctx, startEpoch, '选入的记忆已撤回或被修订，请重新生成。', captured);
    }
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
    const graphReady = storeState.activeGraphChatId && storeState.activeGraphChatId === chatId;
    const { activeNpc, resolvedNpc, isSceneMode } = graphReady
        ? writingPerspective(ctx, s) : { isSceneMode: s.speakerMode === 'scene' };
    const haroFollowups = detectTransAmPresence(ctx, globalThis).patched;
    if (!graphReady || (!isSceneMode && !activeNpc)) {
        if (delivery && captured === promptState.lastInterceptorSnapshot && pass === captured.deliveryPass &&
            captured.recallLogId && captured.recallLogId === promptState.pendingRecallContext?.recallLogId) {
            enterGenerationPhase(captured.trace, 'after');
            traceFlow('checked',captured.trace?.floor,{ms:Math.round(nowMs()-(captured.trace?.start ?? nowMs()))});
            memoryLogStore?.recordOutgoing?.(chatId, captured.recallLogId, {
                recheck:true, verified:false, stats:generationStats(captured.trace)
            });
        }
        return;
    }

    const liveCtx = getContext();
    const liveSettings = getSettings();
    if (!liveSettings.enabled || liveCtx?.chatId !== chatId || storeState.activeGraphChatId !== chatId || startEpoch !== promptState.generationEpoch ||
        !samePerspective({ activeNpc: resolvedNpc, isSceneMode, personaStamp: expectedPersona }, liveCtx)) {
        const reason = liveCtx?.chatId !== chatId || storeState.activeGraphChatId !== chatId ? '请求校验期间聊天已切换。'
            : !liveSettings.enabled ? '请求校验期间哈啰已暂停。'
            : startEpoch !== promptState.generationEpoch ? '请求已被新一轮生成替代。' : perspectiveChanged;
        if (writing) discardStalePrompt(data, ctx, startEpoch, reason, captured);
        return;
    }
    if (delivery && captured.evidence && !graphForSend(chatId).validDeliveryEvidence(captured.evidence))
        return discardStalePrompt(data,ctx,startEpoch,'请求核对期间记忆已撤回或被修订，请重新生成。',captured);
    // Filtering system messages can shift the continuing assistant's position.
    const activeContinueAssistantIdx = continuing ? data.messages.indexOf(continuing) : -1;

    // K5 + H5 + 第二轮#8/#9/#10: 出站隐私收口——优先精确匹配楼层、压缩摘要不豁免、尊重 maskAbsentHistory
    if ((isSceneMode || resolvedNpc) && !['quiet', 'impersonate'].includes(data.type)) {
        const audience = isSceneMode ? currentSceneAudience(liveCtx) : null;
        const rawChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
        const isolationMode = liveSettings.isolationMode === 'cache_friendly' ? 'cache_friendly' : 'strict';
        const allowAbsentMask = liveSettings.maskAbsentHistory !== false;
        const snap = promptState.lastInterceptorSnapshot?.chatId === chatId ? promptState.lastInterceptorSnapshot : null;
        const snapWindowFloors = snap?.windowFloors instanceof Set ? snap.windowFloors : null;
        const writerStart = snap?.recentNarrativeFloors?.size && snap.epoch === startEpoch
            ? recentNarrativeStart(detectTransAmPresence(liveCtx, globalThis), rawChat, snap.historyType, liveSettings, graph)
            : null;
        if (writerStart !== null && !data.dryRun) {
            stampRecentNarrativeFloors(data.messages, recentNarrativeRows(chatId), liveCtx);
        }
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
            data.messages = scopeHistoryBackfill(data.messages, audience, rawChat, chatId, snap?.chronicleTrimmedFloors);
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
    const recentRows = writing && captured === promptState.lastInterceptorSnapshot && captured?.storyMemory &&
        !archiveState.backfillJob ? recentNarrativeRows(chatId) : [];
    const job = promptState.storyPlans.get(data);
    const logCapture = {};
    let trace;
    if (job) {
        promptState.storyPlans.delete(data);
        if (job.chatId === chatId && job.snapshot === promptState.lastInterceptorSnapshot && !archiveState.backfillJob &&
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
    if (delivery && captured === promptState.lastInterceptorSnapshot) {
        const original = logCapture.ownMemory ?? captured.storyMemory;
        const moved = haroFollowups && !archiveState.backfillJob && (captured.focusLines?.length || captured.buildHint) && focusFollowups(data.messages, {
            ownMemory: original, focusLines: captured.focusLines,
            // Chronicles already have their own budget. Moving existing rows
            // may spend only the remaining ordinary memory allowance.
            maxPromptChars: captured.maxPromptChars + (captured.chronicleChars ? captured.chronicleChars + 1 : 0),
            chat: liveCtx.chat, buildHint: captured.buildHint
        });
        if (haroFollowups && !isSceneMode && !archiveState.backfillJob) {
            compactFocusedRecaps(data.messages, (moved || captured.deliveryCopy)?.focus,
                captured.focusLines, graph, resolvedNpc);
        }
        if (pass === captured.deliveryPass && captured.recallLogId && captured.recallLogId === promptState.pendingRecallContext?.recallLogId &&
            !promptState.pendingRecallContext.replySettled) {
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
            promptState.pendingRecallContext.sentReminders = verified ? promptState.pendingRecallContext.reminderCandidates.filter(r =>
                ownMemory.includes((rewritten && copy.remapped?.get(r.line)) || r.line)) : [];
            enterGenerationPhase(captured.trace, 'after');
            traceFlow('checked',captured.trace?.floor,{ms:Math.round(nowMs()-(captured.trace?.start ?? nowMs()))});
            const followups = verified ? [...(captured.focusLines || []).filter(r => r.kind === 'thread' || r.kind === 'promise'),
                ...promptState.pendingRecallContext.sentReminders.map(r => ({...r, kind:'promise', owners:[r.npcId]}))]
                .map(row => ({...row, line:(rewritten && copy.remapped?.get(row.line)) || row.line})) : [];
            memoryLogStore?.recordOutgoing?.(chatId, captured.recallLogId, {
                ownMemory, verified, recheck: true, followups,
                recent: verified && recentRows.length ? recentEvidence(data.messages, recentRows) : null,
                referencedIds: rewritten ? copy.referencedIds : logCapture.referencedIds,
                stats:generationStats(captured.trace)
            });
            if (typeof isMemoryCenterOpen === 'function' && isMemoryCenterOpen()) refreshMemoryPanel();
        }
    }

    // F10 + 第二轮#21: 估算本轮出站各部分 token 占比（含每楼原生纪要与静态规则）
    if (!['quiet', 'impersonate'].includes(data.type)) {
        let chronicleTokens = 0;
        let haroMemoryTokens = 0;
        let haroBuildRulesTokens = 0;
        let historyTokens = 0;
        let episodeHeaderTokens = 0;
        let tomAnnotationTokens = 0;
        for (const msg of data.messages) {
            const text = outgoingText(msg);
            if (!text) continue;
            if (text.includes(HARO_MEMORY_MARKER) || text.includes('<epistemic_long_term_memory') ||
                (msg.role === 'system' && (text.startsWith('【本轮约定与伏笔】') || text.startsWith('【本轮记忆重点】')))) {
                const chronBlocks = text.match(/<haro_chronicles\b[^>]*>[\s\S]*?<\/haro_chronicles>/g);
                const chronTok = chronBlocks ? estimateTokens(chronBlocks.join('\n')) : 0;
                chronicleTokens += chronTok;
                haroMemoryTokens += Math.max(0, estimateTokens(text) - chronTok);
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
        const snap = promptState.lastInterceptorSnapshot?.chatId === chatId ? promptState.lastInterceptorSnapshot : null;
        const resolvedChronicleTokens = chronicleTokens || snap?.chronicleTokens || 0;
        const resolvedMemoryTokens = haroMemoryTokens || Math.max(0, (snap?.memoryTokens || 0) - resolvedChronicleTokens);
        promptState.lastTokenBreakdown = {
            chatId,
            activeNpc: isSceneMode ? '群像同台' : resolvedNpc,
            chronicleTokens: resolvedChronicleTokens,
            haroMemoryTokens: resolvedMemoryTokens,
            haroBuildRulesTokens: haroBuildRulesTokens || snap?.buildRulesTokens || 0,
            episodeHeaderTokens,
            tomAnnotationTokens,
            historyTokens,
            maskedSavedTokens: snap ? Math.ceil((snap.maskedSavedChars || 0) * 0.65) : 0,
            updatedAt: Date.now()
        };
    }
}
