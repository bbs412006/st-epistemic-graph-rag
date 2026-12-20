// Per-edge feedback and revocable chapter summaries.
import { buildSelfNameSet } from './recall_signals.js';
import { extractFeedbackTriggerTerms } from './epistemic_feedback.js';
import { forgetFeedback } from './recall_feedback.js';
import { sanitizeProfileText } from './graph_primitives.js';
import { buildChapterId } from './chapter_consolidation.js';


export function applyJudgeFeedback(graph, {
    queryText = '',
    speaker = '',
    isSceneMode = false,
    missedCandidates = [],
    itemMarks = {}
} = {}) {
    let triggersAdded = 0;
    let noiseUpdated = 0;
    let hitsReset = 0;

    const resolveTargetPair = (rawKey, fallbackNpc) => {
        const str = String(rawKey || '').trim();
        if (!str) return null;
        const sep = str.indexOf('::');
        const rawNpc = sep > 0 ? str.slice(0, sep) : fallbackNpc;
        const rawFact = sep > 0 ? str.slice(sep + 2) : str;
        const npcId = graph.resolveNpcId(rawNpc);
        const fact = graph.resolveFactRef(rawFact);
        if (!npcId || !fact) return null;
        const edge = graph.knowledgeEdges.get(npcId)?.get(fact.id);
        if (!edge || edge.forgotten) return null;
        return { npcId, fact, edge };
    };

    // 1) 漏召回候选自动学习触发词
    for (const cand of (Array.isArray(missedCandidates) ? missedCandidates : [])) {
        const ownerNpc = cand?.npcId || (!isSceneMode ? speaker : '');
        const pair = resolveTargetPair(cand?.factId || cand?.shortId, ownerNpc);
        if (!pair) continue;
        const selfNames = buildSelfNameSet(graph, pair.npcId);
        const visibleText = pair.edge.distortedContent || pair.fact.content || '';
        const newTerms = extractFeedbackTriggerTerms(queryText, visibleText, selfNames, 4);
        if (!newTerms.length) continue;
        const cur = Array.isArray(pair.edge.learnedTriggers) ? [...pair.edge.learnedTriggers] : [];
        const curLower = new Set(cur.map(t => t.toLowerCase()));
        for (const t of newTerms) {
            if (curLower.has(t.toLowerCase())) continue;
            cur.push(t);
            curLower.add(t.toLowerCase());
            triggersAdded++;
        }
        if (cur.length) {
            pair.edge.learnedTriggers = cur.slice(-8);
            pair.edge.noiseCount = 0;
        }
    }

    // 2) 命中 / 噪声标记反馈
    if (itemMarks && typeof itemMarks === 'object') {
        for (const [key, mark] of Object.entries(itemMarks)) {
            if (mark !== 'noise' && mark !== 'hit') continue;
            const pair = resolveTargetPair(key, !isSceneMode ? speaker : '');
            if (!pair) continue;
            if (mark === 'noise') {
                pair.edge.noiseCount = Math.min(5, (Number(pair.edge.noiseCount) || 0) + 1);
                noiseUpdated++;
            } else if (mark === 'hit' && (Number(pair.edge.noiseCount) || 0) > 0) {
                pair.edge.noiseCount = 0;
                hitsReset++;
            }
        }
    }

    const changed = triggersAdded > 0 || noiseUpdated > 0 || hitsReset > 0;
    if (changed) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return { changed, triggersAdded, noiseUpdated, hitsReset };
}

export function clearEdgeFeedback(graph, npcId, factId) {
    const resolved = graph.resolveNpcId(npcId);
    const fact = graph.resolveFactRef(factId);
    const edge = resolved && fact ? graph.knowledgeEdges.get(resolved)?.get(fact.id) : null;
    if (!edge) return false;
    forgetFeedback(graph,resolved,fact.id);
    delete edge.learnedTriggers;
    delete edge.noiseCount;
    graph.graphVersion++;
    return true;
}

// ==================== v1.0 Phase 3：千楼角色主观阶段结晶 ====================
export function getNpcChapters(graph, npcId) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const list = resolved ? graph.npcs.get(resolved)?.chapters : null;
    if (!Array.isArray(list)) return [];
    return list.map(ch => ({
        ...ch,
        floorRange: Array.isArray(ch.floorRange) ? [...ch.floorRange] : [0, 0],
        storyTimeRange: Array.isArray(ch.storyTimeRange) ? [...ch.storyTimeRange] : [],
        factIds: Array.isArray(ch.factIds) ? [...ch.factIds] : []
    }));
}

export function upsertNpcChapter(graph, npcId, chapterSpec = {}) {
    const resolved = graph.ensureNpc(npcId);
    if (!resolved || !chapterSpec || typeof chapterSpec !== 'object') return null;
    const summary = sanitizeProfileText(chapterSpec.summary, 280);
    if (!summary) return null;
    const rawRange = Array.isArray(chapterSpec.floorRange) && chapterSpec.floorRange.length >= 2
        ? [Math.max(0, Number(chapterSpec.floorRange[0]) || 0), Math.max(0, Number(chapterSpec.floorRange[1]) || 0)]
        : [0, 0];
    const floorRange = rawRange[0] <= rawRange[1] ? rawRange : [rawRange[1], rawRange[0]];
    const factIds = [...new Set((Array.isArray(chapterSpec.factIds) ? chapterSpec.factIds : []).map(x => String(x || '').trim()).filter(Boolean))];
    const npcEdges = graph.knowledgeEdges.get(resolved);
    let maxLearnedAtMsg = Number.isInteger(chapterSpec.maxLearnedAtMsg) ? chapterSpec.maxLearnedAtMsg : floorRange[1];
    if (npcEdges && factIds.length) {
        for (const fid of factIds) {
            const edge = npcEdges.get(fid);
            if (edge && Number.isInteger(edge.learnedAtMsg)) {
                maxLearnedAtMsg = Math.max(maxLearnedAtMsg, edge.learnedAtMsg);
            }
        }
    }
    const npc = graph.npcs.get(resolved);
    if (!Array.isArray(npc.chapters)) npc.chapters = [];
    const id = (typeof chapterSpec.id === 'string' && chapterSpec.id.trim())
        ? chapterSpec.id.trim()
        : buildChapterId(resolved, floorRange[0], floorRange[1], factIds);
    const record = {
        id,
        floorRange,
        maxLearnedAtMsg,
        ...(typeof chapterSpec.evidenceDigest === 'string' && { evidenceDigest: chapterSpec.evidenceDigest }),
        storyTimeRange: Array.isArray(chapterSpec.storyTimeRange) ? chapterSpec.storyTimeRange.slice(0, 2).map(s => sanitizeProfileText(s, 40)).filter(Boolean) : [],
        title: sanitizeProfileText(chapterSpec.title, 48) || `第${floorRange[0]}-${floorRange[1]}楼阶段记忆`,
        summary,
        factIds,
        source: ['llm', 'heuristic', 'manual'].includes(chapterSpec.source) ? chapterSpec.source : 'heuristic',
        updatedAtMsg: floorRange[1]
    };
    const existingIdx = npc.chapters.findIndex(c => c?.id === id);
    if (existingIdx >= 0) npc.chapters[existingIdx] = record;
    else npc.chapters.push(record);
    npc.chapters.sort((a, b) => (a.floorRange[0] - b.floorRange[0]) || (a.floorRange[1] - b.floorRange[1]));
    graph.graphVersion++;
    return record;
}

export function deleteNpcChapter(graph, npcId, chapterId) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    if (!npc || !Array.isArray(npc.chapters) || !chapterId) return false;
    const before = npc.chapters.length;
    npc.chapters = npc.chapters.filter(c => c?.id !== chapterId);
    if (npc.chapters.length !== before) {
        graph.graphVersion++;
        return true;
    }
    return false;
}

export function invalidateChaptersAtFloor(graph, floorIndex) {
    if (!Number.isInteger(floorIndex)) return 0;
    let removed = 0;
    for (const npc of graph.npcs.values()) {
        if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
        const before = npc.chapters.length;
        npc.chapters = npc.chapters.filter(ch => {
            const [s, e] = Array.isArray(ch?.floorRange) ? ch.floorRange : [0, -1];
            const maxL = Number.isInteger(ch?.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
            return !(s <= floorIndex && floorIndex <= e) && maxL !== floorIndex;
        });
        removed += before - npc.chapters.length;
    }
    return removed;
}

export function invalidateChaptersFromFloor(graph, minFloor) {
    if (!Number.isInteger(minFloor)) return 0;
    let removed = 0;
    for (const npc of graph.npcs.values()) {
        if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
        const before = npc.chapters.length;
        npc.chapters = npc.chapters.filter(ch => {
            const e = Array.isArray(ch?.floorRange) ? ch.floorRange[1] : Infinity;
            const maxL = Number.isInteger(ch?.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
            return e < minFloor && maxL < minFloor;
        });
        removed += before - npc.chapters.length;
    }
    return removed;
}

export function invalidateChaptersByFactIds(graph, factIds, onlyNpcId = null) {
    if (!factIds || !factIds.size) return 0;
    let removed = 0;
    const targetNpcs = onlyNpcId
        ? [graph.npcs.get(graph.resolveNpcId(onlyNpcId))].filter(Boolean)
        : [...graph.npcs.values()];
    for (const npc of targetNpcs) {
        if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
        const before = npc.chapters.length;
        npc.chapters = npc.chapters.filter(ch =>
            !Array.isArray(ch?.factIds) || !ch.factIds.some(fid => factIds.has(fid))
        );
        removed += before - npc.chapters.length;
    }
    return removed;
}

export function shiftChaptersAfterDelete(graph, deletedIndex) {
    if (!Number.isInteger(deletedIndex)) return;
    for (const npc of graph.npcs.values()) {
        if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
        const next = [];
        for (const ch of npc.chapters) {
            if (!Array.isArray(ch?.floorRange) || ch.floorRange.length < 2) continue;
            const [s, e] = ch.floorRange;
            const maxL = Number.isInteger(ch.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
            if ((s <= deletedIndex && deletedIndex <= e) || maxL === deletedIndex) continue;
            next.push({
                ...ch,
                floorRange: [s > deletedIndex ? s - 1 : s, e > deletedIndex ? e - 1 : e],
                maxLearnedAtMsg: maxL > deletedIndex ? maxL - 1 : maxL,
                updatedAtMsg: Number.isInteger(ch.updatedAtMsg) && ch.updatedAtMsg > deletedIndex ? ch.updatedAtMsg - 1 : ch.updatedAtMsg
            });
        }
        npc.chapters = next;
    }
}
