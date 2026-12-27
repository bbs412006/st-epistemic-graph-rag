// Per-edge feedback and revocable chapter summaries.
import { buildSelfNameSet } from './recall_signals.js';
import { extractFeedbackTriggerTerms, sanitizeFeedbackTerms } from './epistemic_feedback.js';
import { aliasKey, forgetFeedback, forgetLeakFlag, forgetLearnedAlias, isValidAliasCanonical, npcHasVisibleCanonical } from './recall_feedback.js';
import { sanitizeProfileText } from './graph_primitives.js';
import { buildChapterId } from './chapter_consolidation.js';


export function applyJudgeFeedback(graph, {
    queryText = '',
    queryStart = null,
    floor = 0,
    logId = '',
    speaker = '',
    isSceneMode = false,
    missedCandidates = [],
    itemMarks = {},
    itemVerdicts = {},
    aliasHints = []
} = {}) {
    let triggersAdded = 0;
    let avoidAdded = 0;
    let noiseUpdated = 0;
    let hitsReset = 0;
    let hitsBoosted = 0;
    let staleUpdated = 0;
    let leaksFlagged = 0;
    let aliasesAdded = 0;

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

    const appendUnique = (targetArr, terms, cap) => {
        const cur = Array.isArray(targetArr) ? [...targetArr] : [];
        const curLower = new Set(cur.map(t => t.toLowerCase()));
        let added = 0;
        for (const t of terms) {
            if (curLower.has(t.toLowerCase())) continue;
            cur.push(t);
            curLower.add(t.toLowerCase());
            added++;
        }
        return { list: cur.slice(-cap), added };
    };

    // 1) 漏召回候选自动学习触发词（优先使用裁判提炼词，回退当前轮分词）
    for (const cand of (Array.isArray(missedCandidates) ? missedCandidates : [])) {
        const ownerNpc = cand?.npcId || (!isSceneMode ? speaker : '');
        const pair = resolveTargetPair(cand?.factId || cand?.shortId, ownerNpc);
        if (!pair) continue;
        const selfNames = buildSelfNameSet(graph, pair.npcId);
        const visibleText = pair.edge.distortedContent || pair.fact.content || '';
        const judgeTerms = sanitizeFeedbackTerms(cand?.triggers, visibleText, selfNames, 4);
        const newTerms = judgeTerms.length
            ? judgeTerms
            : extractFeedbackTriggerTerms(queryText, visibleText, selfNames, 4, queryStart);
        if (!newTerms.length) continue;
        const { list, added } = appendUnique(pair.edge.learnedTriggers, newTerms, 10);
        if (list.length) {
            pair.edge.learnedTriggers = list;
            pair.edge.noiseCount = 0;
            triggersAdded += added;
        }
    }

    // 2) 四态判决（hit / noise / stale / leak）反馈
    if (itemMarks && typeof itemMarks === 'object') {
        for (const [key, mark] of Object.entries(itemMarks)) {
            if (!['noise', 'hit', 'stale', 'leak'].includes(mark)) continue;
            const pair = resolveTargetPair(key, !isSceneMode ? speaker : '');
            if (!pair) continue;
            const verdict = itemVerdicts?.[key];
            const selfNames = buildSelfNameSet(graph, pair.npcId);
            const visibleText = pair.edge.distortedContent || pair.fact.content || '';
            if (mark === 'noise') {
                pair.edge.noiseCount = Math.min(5, (Number(pair.edge.noiseCount) || 0) + 1);
                noiseUpdated++;
                const avoidTerms = sanitizeFeedbackTerms(verdict?.avoidTerms, '', selfNames, 3, { skipExisting: false });
                if (avoidTerms.length) {
                    const { list, added } = appendUnique(pair.edge.negativeTriggers, avoidTerms, 6);
                    if (list.length) pair.edge.negativeTriggers = list;
                    avoidAdded += added;
                }
            } else if (mark === 'hit') {
                if ((Number(pair.edge.noiseCount) || 0) > 0) {
                    pair.edge.noiseCount = 0;
                    hitsReset++;
                }
                delete pair.edge.staleCount;
                const prevHit = Number(pair.edge.hitCount) || 0;
                const nextHit = Math.min(6, prevHit + 1);
                if (nextHit > prevHit) {
                    pair.edge.hitCount = nextHit;
                    hitsBoosted++;
                }
                const hitTriggers = sanitizeFeedbackTerms(verdict?.triggers, visibleText, selfNames, 3);
                if (hitTriggers.length) {
                    const { list, added } = appendUnique(pair.edge.learnedTriggers, hitTriggers, 10);
                    if (list.length) pair.edge.learnedTriggers = list;
                    triggersAdded += added;
                }
            } else if (mark === 'stale') {
                const prevStale = Number(pair.edge.staleCount) || 0;
                const nextStale = Math.min(3, prevStale + 1);
                if (nextStale > prevStale) {
                    pair.edge.staleCount = nextStale;
                    staleUpdated++;
                }
            } else if (mark === 'leak') {
                if (!pair.edge.leakFlag) leaksFlagged++;
                pair.edge.leakFlag = {
                    floor: Number.isInteger(floor) ? floor : 0,
                    status: 'quarantined',
                    reason: String(verdict?.reason || '裁判标记越界知识').slice(0, 120),
                    ...(logId ? { logId: String(logId).slice(0, 64) } : {})
                };
            }
        }
    }

    // 3) 角色级代称学习（严格按角色与首次习得楼层隔离，仅允许指向该角色可见实体）
    if (Array.isArray(aliasHints) && aliasHints.length) {
        if (!(graph.learnedAliases instanceof Map)) graph.learnedAliases = new Map();
        const learnedFloor = Number.isInteger(floor) ? floor : 0;
        for (const hint of aliasHints) {
            const term = typeof hint?.term === 'string' ? hint.term.trim().slice(0, 24) : '';
            const canonical = typeof hint?.canonical === 'string' ? hint.canonical.trim().slice(0, 32) : '';
            if (term.length < 2 || canonical.length < 2 || term.toLowerCase() === canonical.toLowerCase()) continue;
            const rawOwner = hint?.npcId || (!isSceneMode ? speaker : '');
            const ownerNpc = rawOwner ? graph.resolveNpcId(rawOwner) : '';
            if (!ownerNpc || !graph.npcs?.has(ownerNpc)) continue;
            if (!isValidAliasCanonical(graph, canonical)) continue;
            if (!npcHasVisibleCanonical(graph, ownerNpc, canonical, learnedFloor)) continue;
            const k = aliasKey(ownerNpc, term);
            const cur = graph.learnedAliases.get(k);
            if (!cur) aliasesAdded++;
            const firstFloor = cur && Number.isInteger(cur.floor) ? Math.min(cur.floor, learnedFloor) : learnedFloor;
            const lastFloor = Math.max(cur && Number.isInteger(cur.lastFloor) ? cur.lastFloor : firstFloor, learnedFloor);
            graph.learnedAliases.set(k, {
                npcId: ownerNpc,
                term,
                canonical,
                count: (cur?.count || 0) + 1,
                floor: firstFloor,
                lastFloor,
                direct: true,
                ...(cur?.manual ? { manual: true } : {})
            });
        }
        while (graph.learnedAliases.size > 128) {
            const first = graph.learnedAliases.keys().next().value;
            if (!first) break;
            graph.learnedAliases.delete(first);
        }
    }

    const changed = triggersAdded > 0 || avoidAdded > 0 || noiseUpdated > 0 || hitsReset > 0 ||
        hitsBoosted > 0 || staleUpdated > 0 || leaksFlagged > 0 || aliasesAdded > 0;
    if (changed) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return { changed, triggersAdded, avoidAdded, noiseUpdated, hitsReset, hitsBoosted, staleUpdated, leaksFlagged, aliasesAdded };
}

export function clearEdgeFeedback(graph, npcId, factId) {
    const resolved = graph.resolveNpcId(npcId);
    const fact = graph.resolveFactRef(factId);
    const edge = resolved && fact ? graph.knowledgeEdges.get(resolved)?.get(fact.id) : null;
    if (!edge) return false;
    forgetFeedback(graph,resolved,fact.id);
    delete edge.learnedTriggers;
    delete edge.negativeTriggers;
    delete edge.noiseCount;
    delete edge.hitCount;
    delete edge.staleCount;
    delete edge.leakFlag;
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function dismissEdgeLeakFlag(graph, npcId, factId) {
    const resolved = graph.resolveNpcId(npcId);
    const fact = graph.resolveFactRef(factId);
    const edge = resolved && fact ? graph.knowledgeEdges.get(resolved)?.get(fact.id) : null;
    if (!edge || !edge.leakFlag) return false;
    forgetLeakFlag(graph, resolved, fact.id);
    delete edge.leakFlag;
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function removeLearnedAlias(graph, term, npcId = '') {
    return forgetLearnedAlias(graph, term, npcId);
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
