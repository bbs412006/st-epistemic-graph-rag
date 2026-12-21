// Derive query inputs before any external vector call. Reused by sandbox and live writing.
import { extractQueryFloorText, extractAssistantStoryText } from './story_filter.js';

export function clipQueryRow(text, limit) {
    if (text.length <= limit) return text;
    const start = Math.floor(limit / 3);
    return text.slice(0, start) + '…' + text.slice(start + 1 - limit);
}

const STRUCTURED_STATUS_PANEL_RE = /<(?:magazine_status|status|hud|panel|location_bar|char_status)\b[^>]*>[\s\S]*?<\/(?:magazine_status|status|hud|panel|location_bar|char_status)\s*>/gi;

export function recallWindow(chat, floors, npc, isSceneMode, storyFilter, isKnownAbsent) {
    const lines = [];
    const filter = storyFilter;
    for (let i = chat.length - 1; i >= 0 && lines.length < 2; i--) {
        if (chat[i]?.is_system) continue;
        if (!isSceneMode && npc && isKnownAbsent(npc, floors[i])) continue;
        const resolved = extractQueryFloorText(chat[i], filter, floors[i]);
        const cleaned = chat[i]?.is_user
            ? resolved.text
            : String(resolved.text || '').replace(STRUCTURED_STATUS_PANEL_RE, '').trim();
        if (cleaned) lines.unshift({ floor: floors[i], text: cleaned, user: Boolean(chat[i]?.is_user) });
    }
    return { ...formatRecallWindow(lines), rows: lines };
}

export function queryFromWindow(...args) {
    return recallWindow(...args).queryText;
}

export function querySegmentsFromWindow(...args) {
    return recallWindow(...args).querySegments;
}

function formatRecallWindow(rows) {
    const lines = rows.map(row => row.text);
    const querySegments = {
        currentText: clipQueryRow(lines.at(-1) || '', 1200),
        recentTexts: lines.slice(0, -1).map(text => clipQueryRow(text, 1200))
    };
    // Keep the premise and the unfinished action. A long player message must
    // leave some space for the previous scene, even with a very short reply.
    if (lines.length < 2) return { queryText: clipQueryRow(lines[0] || '', 1500), querySegments };
    const latest = clipQueryRow(lines[1], 1499 - Math.min(480, lines[0].length));
    return { queryText: clipQueryRow(lines[0], 1499 - latest.length) + '\n' + latest, querySegments };
}

// A scene is a list of recipients, not a shared grant to the previous scene.
// Use only the verified player turn for an entrant, including a deliberately
// empty turn on continue. Never recover it from an assistant's last paragraph.
export function queryForRecipient(graph, npc, present, text, { turnText, queryRows, querySegments }) {
    const allowed = row => {
        const cast = graph.messagePresence?.get(row.floor);
        return !cast?.size || cast.has(npc);
    };
    if (!present.includes(npc)) {
        const standalone = turnText == null && !querySegments && !queryRows && !text.includes('\n');
        const current = queryRows && (!queryRows.at(-1)?.user || !allowed(queryRows.at(-1)))
            ? '' : (turnText ?? (standalone ? text : ''));
        return { ...formatRecallWindow([{text: current}]), turnText: current, presentNpcs: [npc] };
    }
    const view = queryRows ? formatRecallWindow(queryRows.filter(allowed)) : { queryText: text, querySegments };
    return { ...view, turnText: queryRows?.length && !allowed(queryRows.at(-1)) ? '' : turnText, presentNpcs: present };
}

export function visibleFullFloors(chat, precomputedFloors, rawChat, cutoff, resolvedNpc, isSceneMode, settings, targetGraph, firstNarrative = null) {
    const visibleFullFloors = new Set();
    if (!Array.isArray(chat) || chat.length === 0) return visibleFullFloors;
    const resolvedTargetNpc = resolvedNpc && targetGraph?.resolveNpcId ? targetGraph.resolveNpcId(resolvedNpc) : resolvedNpc;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const floorIdx = Array.isArray(precomputedFloors) ? precomputedFloors[i] : i;
        if (floorIdx == null || floorIdx < 0) continue;
        if (Number.isInteger(firstNarrative) && floorIdx < firstNarrative) continue;
        if (i < cutoff && targetGraph?.isCoveredFloor?.(floorIdx, m, rawChat)) continue;
        if (m.is_system || rawChat?.[floorIdx]?.is_system) continue;
        if (!isSceneMode && settings?.maskAbsentHistory && resolvedTargetNpc) {
            const absent = typeof targetGraph?.isKnownAbsent === 'function'
                ? targetGraph.isKnownAbsent(resolvedTargetNpc, floorIdx)
                : (() => {
                    const present = targetGraph?.messagePresence?.get(floorIdx);
                    return Boolean(present?.size > 0 && !present.has(resolvedTargetNpc));
                })();
            if (absent) continue;
        }
        const mesText = typeof m.mes === 'string' ? m.mes : '';
        const isCompressedSummaryFloor = Boolean(
            m.__taHistoryCompacted ||
            (m.extra?.transam_history_window?.compact && mesText === m.extra.transam_history_window.compact) ||
            (!m.is_user && /<(?:ta|tw)_record\b/i.test(mesText) && !extractAssistantStoryText(mesText).text.trim())
        );
        if (isCompressedSummaryFloor) continue;
        visibleFullFloors.add(floorIdx);
    }
    return visibleFullFloors;
}

export function dedupSceneRunnerUps(rawRunnerUps = [], focusNpcs = []) {
    const focusSet = new Set(Array.isArray(focusNpcs) ? focusNpcs : []);
    const sorted = [...rawRunnerUps].sort((a, b) =>
        (Number(focusSet.has(b?.npcId)) - Number(focusSet.has(a?.npcId))) ||
        ((b?.score || 0) - (a?.score || 0))
    );
    const seen = new Set();
    const out = [];
    for (const rc of sorted) {
        if (!rc?.factId) continue;
        // 同一 factId 且相同可见正文仅保留最高分/焦点角色副本；失真不同版本保持独立
        const key = `${rc.factId}\u0000${String(rc.effectiveText || '').trim()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(rc);
        if (out.length >= 10) break;
    }
    return out;
}
