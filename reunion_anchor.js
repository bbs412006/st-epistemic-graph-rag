// Deterministic, zero-cost reunion absence anchor for long-running roleplay.
// Strictly epistemic-safe: never discloses off-screen events or secrets.
import { escapeXmlCloseTags, parseStoryDayKey } from './graph_primitives.js';
import { characterContinuityState } from './character_sheet.js';

export const DEFAULT_REUNION_MIN_FLOOR_GAP = 12;
export const DEFAULT_REUNION_MIN_STORY_DAYS = 3;

const HIDDEN_PHYSICAL_RE = /暗伤|内伤|隐疾|秘密|隐瞒|暗中|隐藏|伪装|不可见|私密/u;

function cleanShort(text, maxLen = 22) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length <= maxLen ? clean : clean.slice(0, maxLen - 1) + '…';
}

function npcHasKnownFactAtFloor(graph, npcId, floor, valueText, maxFloor) {
    const edges = graph?.knowledgeEdges?.get(npcId);
    if (!edges || !edges.size) return false;
    const normVal = String(valueText || '').trim().toLowerCase();
    for (const [fid] of edges) {
        const fact = graph.facts?.get(fid);
        if (!fact || graph.isFactSourceDeleted?.(fact)) continue;
        if (Number.isInteger(floor) && fact.messageId !== floor) continue;
        const edge = graph._evidenceAt ? graph._evidenceAt(npcId, fid, maxFloor) : edges.get(fid);
        if (!edge || edge.forgotten || edge.confidence === 0) continue;
        const vis = String(edge.distortedContent || fact.content || '').toLowerCase();
        if (!normVal || vis.includes(normVal) || (normVal.length >= 2 && vis.includes(normVal.slice(0, 2)))) {
            return true;
        }
    }
    return false;
}

function pickPublicVisibleReunionCue(graph, viewerNpcId, lastPresentFloor, currentFloor, presentNpcs = []) {
    if (!graph || !viewerNpcId || !Number.isInteger(lastPresentFloor)) return '';
    const checkCutoff = Math.max(0, currentFloor - 1);
    const activeProtag = graph.activePersonaId && graph.npcs?.has(graph.activePersonaId) ? graph.activePersonaId : '';
    const targets = [];
    if (activeProtag && activeProtag !== viewerNpcId) targets.push(activeProtag);
    for (const p of Array.isArray(presentNpcs) ? presentNpcs : []) {
        const id = graph.resolveNpcId ? graph.resolveNpcId(p) : p;
        if (id && id !== viewerNpcId && !targets.includes(id) && graph.npcs?.has(id) && !graph.isNpcArchived?.(id)) {
            targets.push(id);
        }
    }

    for (const targetId of targets.slice(0, 2)) {
        const state = characterContinuityState(graph, targetId, checkCutoff);
        if (!state?.dynamic) continue;
        const targetLabel = graph.isProtagonistId?.(targetId)
            ? '主角'
            : (graph.npcs?.get(targetId)?.name || targetId);

        for (const kind of ['health', 'outfit']) {
            const slot = state.dynamic[kind];
            const val = String(slot?.value || '').trim();
            const fl = Number.isInteger(slot?.floor) ? slot.floor : -1;
            if (!val || fl <= lastPresentFloor || fl >= currentFloor) continue;
            if (HIDDEN_PHYSICAL_RE.test(val)) continue;
            // Verify no secret fact backs this exact floor slot
            let secretBacked = false;
            for (const f of graph.facts?.values() || []) {
                if (!f || f.messageId !== fl || graph.isFactSourceDeleted?.(f)) continue;
                if (f.isSecret && String(f.content || '').includes(val)) {
                    secretBacked = true;
                    break;
                }
            }
            if (secretBacked) continue;
            if (npcHasKnownFactAtFloor(graph, viewerNpcId, fl, val, checkCutoff)) continue;
            const brief = cleanShort(val, 16);
            if (!brief) continue;
            return cleanShort(`久别未见：${targetLabel}当前${brief}`, 26);
        }
    }
    return '';
}

/**
 * 计算角色在 currentFloor 重新出场时的“久别重逢缺席锚定”。
 * - 纯本地计算，不维护额外冷却表：当轮参演后下轮间隔变为 1，天然退场；重生成/换页严格幂等。
 */
export function computeReunionAnchor(graph, npcId, currentFloor, {
    minFloorGap = DEFAULT_REUNION_MIN_FLOOR_GAP,
    minStoryDays = DEFAULT_REUNION_MIN_STORY_DAYS,
    presentNpcs = [],
    currentStoryTime = '',
    presetCalendar = false
} = {}) {
    if (!graph || !npcId || !Number.isInteger(currentFloor) || currentFloor <= 0) return null;
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    if (!resolvedNpc || !graph.npcs?.has(resolvedNpc)) return null;
    if (graph.archivedNpcs?.has(resolvedNpc) || graph.findExcludedNpc?.(resolvedNpc)) return null;
    if (graph.isProtagonistId?.(resolvedNpc)) return null;

    let lastPresentFloor = -1;
    let lastLocation = '';
    let lastStoryTime = '';

    // 1) Scan messagePresence for floors strictly before currentFloor
    if (graph.messagePresence instanceof Map) {
        for (const [fl, pres] of graph.messagePresence) {
            if (!Number.isInteger(fl) || fl < 0 || fl >= currentFloor) continue;
            if (pres && pres.has(resolvedNpc) && fl > lastPresentFloor) {
                lastPresentFloor = fl;
            }
        }
    }

    // 2) Scan non-deleted story events to verify presence & pick non-secret location/time
    const eventsByFloor = new Map();
    for (const ev of graph.events?.values() || []) {
        if (!ev || ev.npcRepair || graph.isEventSourceDeleted?.(ev)) continue;
        const fl = Number.isInteger(ev.messageId) ? ev.messageId : -1;
        if (fl < 0 || fl >= currentFloor) continue;
        const present = (Array.isArray(ev.participants) && ev.participants.includes(resolvedNpc)) ||
            Boolean(graph.messagePresence?.get(fl)?.has(resolvedNpc));
        if (!present) continue;
        // Skip secret-only events invisible to this NPC so we never leak off-screen location/time
        const evFacts = [...(graph.facts?.values() || [])].filter(f => f.eventId === ev.id && !graph.isFactSourceDeleted?.(f));
        if (evFacts.length && evFacts.every(f => f.isSecret)) {
            const visibleAny = evFacts.some(f => {
                const edge = graph._evidenceAt?.(resolvedNpc, f.id, currentFloor - 1);
                return Boolean(edge && !edge.forgotten && edge.confidence !== 0);
            });
            if (!visibleAny) continue;
        }
        if (fl > lastPresentFloor) lastPresentFloor = fl;
        if (!eventsByFloor.has(fl)) eventsByFloor.set(fl, []);
        eventsByFloor.get(fl).push(ev);
    }

    // Never appeared before -> first meeting, not a reunion
    if (lastPresentFloor < 0) return null;

    const latestEvents = eventsByFloor.get(lastPresentFloor) || [];
    for (let i = latestEvents.length - 1; i >= 0; i--) {
        const ev = latestEvents[i];
        if (!lastLocation && typeof ev.location === 'string' && ev.location.trim()) {
            lastLocation = cleanShort(ev.location.trim(), 20);
        }
        if (!lastStoryTime && typeof ev.timestamp === 'string' && ev.timestamp.trim()) {
            const norm = typeof graph.normalizeStoryTime === 'function'
                ? graph.normalizeStoryTime(ev.timestamp)
                : ev.timestamp.trim();
            if (norm && !/^第\d+楼$/u.test(norm)) lastStoryTime = cleanShort(norm, 20);
        }
    }

    const gapFloors = currentFloor - lastPresentFloor;
    let effCurrentTime = String(
        currentStoryTime ||
        graph.calendarAt?.(currentFloor, Boolean(presetCalendar)) ||
        graph.timeAnchor?.currentLabel ||
        ''
    ).trim();
    if (!parseStoryDayKey(effCurrentTime)) {
        let bestTimeFloor = -1;
        let bestTimeStr = '';
        for (const ev of graph.events?.values() || []) {
            if (!ev || ev.npcRepair || graph.isEventSourceDeleted?.(ev)) continue;
            const fl = Number.isInteger(ev.messageId) ? ev.messageId : -1;
            if (fl < 0 || fl >= currentFloor || fl < bestTimeFloor) continue;
            const ts = typeof ev.timestamp === 'string' ? ev.timestamp.trim() : '';
            if (!ts || !parseStoryDayKey(ts)) continue;
            bestTimeFloor = fl;
            bestTimeStr = ts;
        }
        if (bestTimeStr) effCurrentTime = bestTimeStr;
    }
    const curDay = parseStoryDayKey(effCurrentTime);
    const lastDay = parseStoryDayKey(lastStoryTime);
    let gapDays = null;
    if (curDay && lastDay && curDay.kind === lastDay.kind) {
        if (curDay.kind === 'day' && Number.isFinite(curDay.day) && Number.isFinite(lastDay.day) && curDay.day > lastDay.day) {
            gapDays = curDay.day - lastDay.day;
        } else if (curDay.kind === 'gregorian' && Number.isFinite(curDay.epochDays) && Number.isFinite(lastDay.epochDays) && curDay.epochDays > lastDay.epochDays) {
            gapDays = curDay.epochDays - lastDay.epochDays;
        }
    }

    const floorTriggered = gapFloors >= Math.max(1, Number(minFloorGap) || DEFAULT_REUNION_MIN_FLOOR_GAP);
    const dayTriggered = gapDays !== null && gapDays >= Math.max(1, Number(minStoryDays) || DEFAULT_REUNION_MIN_STORY_DAYS);
    if (!floorTriggered && !dayTriggered) return null;

    const ctxBits = [lastStoryTime, lastLocation].filter(Boolean).join('·');
    const gapText = `缺席 ${gapFloors} 楼${gapDays !== null && gapDays > 0 ? `（间隔 ${gapDays} 天）` : ''}`;
    const visibleCue = pickPublicVisibleReunionCue(graph, resolvedNpc, lastPresentFloor, currentFloor, presentNpcs);
    const line = escapeXmlCloseTags(
        `[久别重逢锚定] 上次出场停在 #${lastPresentFloor}${ctxBits ? `（${ctxBits}）` : ''}，此后${gapText}，期间本人未在场之事均不知情，自然承接久别重逢感。${visibleCue ? `（${visibleCue}）` : ''}`
    );

    return {
        npcId: resolvedNpc,
        lastPresentFloor,
        gapFloors,
        gapDays,
        lastLocation,
        lastStoryTime,
        visibleCue,
        line
    };
}
