// Haro runtime · Narrative windows, folding and viewer-safe history.
import { ASSISTANT_GENERATION_TYPES, getSettings, log } from './runtime_config.js';
import { getContext } from '../../../extensions.js';
import { browsingOpening } from './opening_turn.js';
import { promptState, storeState } from './runtime_state.js';
import { GRAPH_BLOCKS_RE, detectTransAmPresence, normalizeTransAmStoryMarkup, stripPrivatePanels } from './transam_bridge.js';
import { restoreRecentHaroHiddenFloors } from './ghost_hide.js';
import { setDomMessageGhost } from './ghost_tasks.js';
import { graph } from './runtime_session.js';
import { floorStamp, rowData } from './floor_source.js';
import { outgoingText, replaceOutgoingText } from './outgoing_text.js';
import { prepareWriterMarkup, resolveActiveNpc, resolveLatestObservedPresence, resolveSceneNpcs, writingPerspective } from './writing_context.js';

function nativeChronicleRecentStart(rows, count, settings) {
    const nc = settings?.nativeChronicle;
    if (!nc || nc.enabled === false) return null;
    const keepRecentRaw = Math.min(50, Math.max(2, Math.trunc(Number(nc.keepRecentRawFloors)) || 5));
    let kept = 0;
    let first = null;
    for (let i = count - 1; i >= 0; i--) {
        const row = rows[i];
        if (!row || row.is_system) continue;
        first = i;
        kept++;
        if (kept >= keepRecentRaw) break;
    }
    return first;
}

// Recent narrative is visible to the writer. It never grants knowledge to an NPC.
// Count real ST rows, including hidden rows, exactly as the preset does.
// When TRANS-AM's ta-history-window is off (or yielded to Haro native chronicles),
// use Haro's keepRecentRawFloors so recent continuity protection stays active.
export function recentNarrativeStart(presence, rows, type, settings) {
    if (!Array.isArray(rows) || !presence) return null;
    const tail = rows.at(-1);
    const replacing = (type === 'swipe' || type === 'regenerate') && tail && !tail.is_user && !tail.is_system;
    const count = rows.length - (replacing ? 1 : 0);
    if (count <= 0) return null;
    const hasPresetWindow = Boolean(
        presence.historyWindowEnabled &&
        typeof presence.recentWindowStart === 'function' &&
        Number.isInteger(presence.historyFloors) &&
        presence.historyFloors > 0
    );
    const nativeChronicleEnabled = Boolean(settings?.nativeChronicle && settings.nativeChronicle.enabled !== false);
    const haroOwnsChronicleWindow = nativeChronicleEnabled && (graph?.floorSummaries?.size || 0) > 0;
    if (hasPresetWindow && !haroOwnsChronicleWindow) {
        try {
            const first = presence.recentWindowStart(count);
            if (!Number.isSafeInteger(first) || first < 0 || first >= count) return null;
            return first;
        } catch { return null; } // e.g. a preset was unloaded during generation
    }
    if (presence.patched && haroOwnsChronicleWindow && (!presence.historyWindowEnabled || hasPresetWindow)) {
        return nativeChronicleRecentStart(rows, count, settings);
    }
    return null;
}

export async function releaseRecentGhosts(type, options, dryRun) {
    const s = getSettings();
    if (dryRun || !s.enabled || !ASSISTANT_GENERATION_TYPES.has(type)) return;
    const ctx = getContext();
    if (!ctx?.chatId || !ctx.chat?.length || browsingOpening(ctx.chat)) return;
    // SillyTavern removes a regenerated answer from live chat before the
    // interceptor runs. A swipe only removes it from the generation copy.
    promptState.regenerationSource = type === 'regenerate'
        ? { chatId: ctx.chatId, length: ctx.chat.length, previous: ctx.chat.at(-2) } : null;
    const first = recentNarrativeStart(detectTransAmPresence(ctx, globalThis), ctx.chat, type, s);
    if (first === null) return;
    const restored = restoreRecentHaroHiddenFloors(ctx, first, { updateDom: setDomMessageGhost });
    if (restored.length) {
        try { await ctx.saveChat?.(); } catch (err) { log('恢复近期历史失败', err); }
    }
}

export const finalTurnCue = '[TA_DYNAMIC] 本轮接续：从当前分支最近一条正文结尾的动作、位置和物品归属接起，再回应玩家本轮输入。旧摘要、记忆或建议与正文冲突时，以最近正文为准，不重演已完成的动作。区分玩家言行与未表露的意图，只写各人据其所知会有的反应。按情境回应到期约定或相关线索，勿强行兑现或揭谜。遵守三红本轮输出规则。';
export function writerBoundary(rows, audience, single) {
    const lines = [
        '[哈啰 · 近期正文与角色认知] 近期全文供作者接续。记忆未摘录的亲历仍然有效，没说出口的想法只属于本人。',
        '在场只代表有机会感知。离场后只能看到回来时的结果，转述只知道听到的版本。凭可察觉的端倪试探，别把猜测写成证实，也别为秘密补造线索。'
    ];
    const scope = people => {
        if (!people?.size) return '';
        if (single) return people.has(single) ? '在场' : '未记录在场';
        const names = audience.filter(id => people.has(id) && !/[\r\n<>\[\]]/.test(id) && id.length <= 32);
        return names.length ? '记录在场者有' + names.slice(0, 8).join('、') : '';
    };
    let n = 0;
    for (let i = rows.length - 1; i >= 0 && n < 4; i--) {
        const { role, floor } = rows[i];
        if (role !== 'assistant') continue;
        n++;
        const scene = scope(graph.messagePresence.get(floor));
        const previous = rows[i - 1];
        // A deletion shifts messageId but intentionally leaves the event ID
        // stable. Do not infer who heard the player from the later scene.
        let heard = '';
        if (previous?.role === 'user' && previous.floor === floor - 1) {
            for (const event of graph.events.values()) {
                if (event.messageId !== floor || event.backfill || event.npcRepair || !Array.isArray(event.userMsgPresent)) continue;
                heard = scope(new Set(event.userMsgPresent));
                break;
            }
        }
        if (!scene && !heard) continue;
        lines.push((n === 1 ? '最近一条回复' : '倒数第' + n + '条回复') + '：' +
            [scene, heard && '该回复前的玩家发言时' + heard].filter(Boolean).join('；') + '。');
    }
    return [...lines, finalTurnCue].join('\n');
}

// Supply only the current generation's cleaned copies. A deleted/reused floor,
// edited message, or selected alternate invalidates the whole alignment.
export function recentNarrativeRows(chatId) {
    const snap = promptState.lastInterceptorSnapshot;
    const ctx = getContext();
    if (!chatId || !snap?.recentRows?.length || chatId !== storeState.activeGraphChatId || chatId !== ctx?.chatId ||
        chatId !== snap.chatId || snap.epoch !== promptState.generationEpoch || !getSettings().enabled ||
        snap.chatLength !== ctx.chat?.length) return [];
    for (const row of snap.recentRows) {
        const live = ctx.chat[row.floor];
        if (!live || live.is_system || (live.swipe_id ?? 0) !== row.swipe || floorStamp(live) !== row.stamp) return [];
    }
    return snap.recentRows.map(({ floor, role, content }) => ({ floor, role, content }));
}
export const recapOnly = /^\s*<(?:ta|tw)_record\b[^>]*>\s*【历史摘要】/i;
export function recentWriterText(text, continuing = false) {
    // Keep normal prose and speech. Do not reintroduce recaps or private panels into the writer window.
    const prepared=prepareWriterMarkup(text);
    return stripPrivatePanels(continuing ? prepared : prepared.replace(GRAPH_BLOCKS_RE,'')).replace(/<((?:ta|tw)_(?:plan|record|hub|choices|resolve|parallel|pw)|ta_graph_delta|graph_op|thinking|think|thought|cot)\b[^>]*>(?:[\s\S]*?<\/\1\s*>|(?:(?!<(?:ta|tw)_(?:zh|source)\b)[\s\S])*)/gi, (block, tag) => {
        if (!continuing || !/^(?:ta_graph_delta|graph_op|(?:ta|tw)_record)$/i.test(tag)) return '';
        // P12 needs the open/closed state to resume generation. Preserve the
        // bracket/quote state of a partial JSON block without replaying facts.
        const opening = '<' + tag + '>';
        const record = /_record$/i.test(tag);
        if (/<\/\w+\s*>$/.test(block)) return opening + (record ? '' : '{}') + '</' + tag + '>';
        const body = block.slice(block.indexOf('>') + 1);
        return opening + (record ? '' : body.replace(/"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|[^"{}[\],:\s]+/g, value =>
            value.startsWith('"') ? (/^"(?:\\[\s\S]|[^"\\])*"$/.test(value) ? '""' : '"') : '0'));
    });
}

// Verify the selected branch against the actual assistant content, not a
// matching sentence in memory, a recap, or the preset's pre-transform copy.
// Never inject a second copy from live chat: that would bypass prompt-only
// regexes and the host's context budget.
function storySegments(text) {
    text = recentWriterText(normalizeTransAmStoryMarkup(text));
    const normalize = s => s.replace(/[\s¦\u200b\ufeff]+/g, '');
    const parts = Array.from(text.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/gi),
        m => normalize(m[2])).filter(Boolean);
    // Plain replies and prompt-only regexes that unwrap the story are valid.
    // A standalone panel, archive or graph block is never a replacement.
    if (!parts.length && !/<\/?(?:ta_|tw_|graph_op\b)/i.test(text)) {
        const plain = normalize(text);
        if (plain) return [plain];
    }
    return parts;
}

// Floor zero is never a completeness check, even if it lacks greeting
// metadata or a deletion moved a generated message into the first slot.
export function latestStoryForTurn(raw, start, end, type) {
    if (start === null) return null;
    for (let floor = end - 1; floor >= Math.max(1, start); floor--) {
        const live = raw[floor];
        if (!live || live.is_system || live.is_user || live.extra?.tool_invocations?.length ||
            live.extra?.type === 'narrator') continue;
        const source = rowData(live).text;
        if (typeof source !== 'string') continue;
        const parts = storySegments(source);
        if (parts.length) return { floor, parts, type, swipe:live.swipe_id ?? 0, stamp:floorStamp(live) };
    }
    return null;
}

// Only compare literal portions of macros. ST can expand them between the
// interceptor and the prompt, and evaluating them twice could change state.
function matchesStoryPart(value, wanted) {
    if (value === wanted) return true;
    wanted = wanted.replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '{{$1}}');
    if (!wanted.includes('{{')) return value.includes(wanted);
    let at = 0;
    for (const literal of wanted.split(/\{\{[^{}]+\}\}/)) {
        if (!literal) continue;
        const index = value.indexOf(literal, at);
        if (index < 0) return false;
        at = index + literal.length;
    }
    return at > 0;
}

export const openingChanged = '生成期间切换了开场白，已停止旧分支的请求。请在当前分支重试。';

export function switchedOpening(trace, rows) {
    return trace?.openingSwipe != null && (!rows?.[0] || rows[0].is_user ||
        (rows[0].swipe_id ?? 0) !== trace.openingSwipe);
}

export function latestStoryIssue(messages, expected, raw, length) {
    const label = '#' + expected.floor + ' 楼';
    const row = raw[expected.floor];
    if (raw.length !== length || !row || row.is_system || row.is_user || (row.swipe_id ?? 0) !== expected.swipe ||
        floorStamp(row) !== expected.stamp) {
        return '生成期间聊天或 ' + label + '的选中回复发生变化，已停止生成。请确认当前分支后重试。';
    }
    let remaining = expected.parts.length;
    let sawBody = false;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role !== 'assistant' || m.tool_calls?.length || m.tool_call_id ||
            m.__taHistoryCompacted || m.__taHistoryBackfilled) continue;
        const text = outgoingText(m);
        if (!text.trim()) continue;
        if (Number.isInteger(m.__taFloor) && m.__taFloor !== expected.floor) break;
        const parts = storySegments(text);
        if (parts.length) sawBody = true;
        for (let j = parts.length - 1; j >= 0; j--) {
            if (!matchesStoryPart(parts[j], expected.parts[remaining - 1])) continue;
            if (--remaining === 0) return '';
        }
        // Unmarked provider prefills may follow the actual assistant row.
        if (m.__taFloor === expected.floor && remaining === expected.parts.length) break;
    }
    return sawBody
        ? label + '的正文与当前分支不一致或有缺段，已停止生成。请检查该楼和提示词正则。'
        : '请求里缺少 ' + label + '的正文，已停止生成。请检查可用上下文和历史窗口。';
}

// Use the full cast, even if only four characters fit the recall budget.
export function currentSceneAudience(ctx) {
    const snap = promptState.lastInterceptorSnapshot;
    if (snap?.chatId === ctx.chatId && snap.epoch === promptState.generationEpoch && snap.sceneAudience) return snap.sceneAudience;
    const observedPresent = resolveLatestObservedPresence(ctx.chat);
    const { sceneNpcs } = resolveSceneNpcs(ctx.chat, { observedPresent });
    return [...new Set([...sceneNpcs, ...observedPresent])];
}

// An undefined return leaves single-character history to its existing policy.
// An empty string is a deliberate refusal to supply a shared summary.
export function sceneHistorySummary(chatId, floor) {
    const ctx = getContext();
    if (!chatId || chatId !== storeState.activeGraphChatId || ctx?.chatId !== chatId || !Number.isInteger(floor) ||
        !ctx.chat?.[floor]) return '';
    const s = getSettings();
    const speaker = resolveActiveNpc();
    if (s.speakerMode !== 'scene' && !(s.speakerMode === 'follow' && !ctx.groupId &&
        graph.npcs.size > 0 && !graph.npcs.has(speaker && graph.resolveNpcId(speaker)))) return undefined;
    return graph.sceneFloorVisibility(floor, currentSceneAudience(ctx), ctx.chat[floor]).lines.join('；');
}

export const sceneOmission = '[本段无可共享的现场记录]';

export function sceneHistoryText(text, floor, audience, rawChat, compacted = false) {
    const { restricted, lines } = graph.sceneFloorVisibility(floor, audience, rawChat[floor]);
    const summary = lines.join('；');
    if (compacted || /^\s*<(?:ta|tw)_record\b[^>]*>\s*【历史摘要】/i.test(text)) {
        return summary ? '<ta_record>【历史摘要】\n' + summary + '\n</ta_record>' : sceneOmission;
    }
    if (restricted) return summary || sceneOmission;
    // A public narrative can coexist with an omniscient recap, parallel cutaway or inner voice.
    return text.replace(/<((?:ta|tw)_(?:npc_inner|inner|plan|record|parallel|pw))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
        (_, tag) => summary && /_record$/i.test(tag) ? '<' + tag + '>' + summary + '</' + tag + '>' : '').trim() || sceneOmission;
}

export function scopeHistoryBackfill(messages, audience, rawChat, chatId, skipFloors = null) {
    return messages.filter(msg => {
        if (!msg?.__taHistoryBackfilled) return true;
        if (msg.role !== 'system') return false;
        const rows = [];
        // Rebuild from the graph, never trust a scoped flag, free-form header or
        // text that could have been cut in the middle during context trimming.
        for (const match of outgoingText(msg).matchAll(/^\[#(\d+) (?:AI|用户)\] ([^\r\n]*)/gm)) {
            const floor = Number(match[1]) - 1;
            if (skipFloors?.has?.(floor)) continue;
            const row = rawChat[floor];
            if (!row) continue;
            const line = audience ? graph.sceneFloorVisibility(floor, audience, row).lines.join('；')
                : historySummary(chatId, floor, match[2]);
            if (line) rows.push('[#' + (floor + 1) + (row.is_user ? ' 用户] ' : ' AI] ') + line);
        }
        if (!rows.length) {
            replaceOutgoingText(msg, '');
            return Array.isArray(msg.content) && msg.content.length > 0;
        }
        replaceOutgoingText(msg, [audience ? '【早先历史摘要补充 · 共同见闻】' : '【早先历史摘要补充 · 角色认知】', ...rows].join('\n'));
        return true;
    });
}


// 预设的窗口外摘要在普通历史遮蔽后才被拼接，不能直接重放全知原文。
export function historySummary(chatId, floor, summary) {
    const ctx = getContext();
    if (!chatId || chatId !== storeState.activeGraphChatId || ctx?.chatId !== chatId ||
        !Number.isInteger(floor) || !ctx.chat?.[floor]) return '';
    const s = getSettings();
    const { resolvedNpc: npc, isSceneMode } = writingPerspective(ctx, s);
    if (isSceneMode) return sceneHistorySummary(chatId, floor) || '';
    if (!npc) return '';
    const visibility = graph.getFloorVisibilityForNpc(floor, npc);
    if (visibility.isAbsent && s.maskAbsentHistory !== false) return '';
    if (visibility.visibleLines.length) return visibility.visibleLines.join('；');
    // Presence alone cannot authorize a free-form recap, which may include
    // thoughts copied from a private panel. With no grants, accept only a
    // literal excerpt of the public body, never a summary of player intent.
    const row = ctx.chat[floor];
    const literal = typeof summary === 'string' ? summary.trim() : '';
    if (visibility.isRestricted || row.is_user || !literal || /[<>]/.test(literal) ||
        !graph.messagePresence.get(floor)?.has(npc)) return '';
    const source = recentWriterText(rowData(row).text);
    for (const block of source.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
        if (block[2].includes(literal)) return literal;
    }
    return '';
}
