// Five-verdict memory self-healing engine:
// - hit: distinguish scene-scoped vs global reinforcement
// - noise: reversible per-NPC merge of redundant duplicate facts into a richer master
// - stale: reversible auto-linking to a newer visible superseding fact
// - miss: distinguish retrieval miss (exists in visible subgraph) vs extraction/grant miss
// All automated mutations protect manual edits and record undoable entries in autoLeakCorrections.
import { cloneEvidence, EDGE_PRIORITY } from './knowledge_history.js';
import { isManualProtectedEdge, leakPairKey } from './leak_review.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';
import { wordSegmenter } from './graph_primitives.js';

const HEAL_STOPWORDS = new Set([
    '我们', '你们', '他们', '她们', '自己', '这里', '那里', '什么', '怎么', '为什么', '哪里', '哪个',
    '时候', '现在', '刚才', '今天', '昨天', '明天', '已经', '还是', '可以', '不能', '没有', '不是',
    '知道', '记得', '听说', '看到', '觉得', '认为', '真的', '到底', '一下', '那个', '这个', '事情',
    '东西', '地方', '关于', '之前', '以后', '然后', '但是', '因为', '所以', '如果', '虽然', '就是',
    '一个', '一些', '这种', '那种', '这样', '那样', '突然', '慢慢', '轻轻', '微微', '似乎', '好像'
]);

function tokenizeContent(text, excludeSet = new Set()) {
    const out = new Set();
    if (!text) return out;
    const low = String(text).toLowerCase();
    for (const part of wordSegmenter.segment(low)) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || seg.length > 16 || /^\d+$/.test(seg)) continue;
        if (HEAL_STOPWORDS.has(seg) || excludeSet.has(seg)) continue;
        out.add(seg);
    }
    // Intl.Segmenter often splits domain/fiction Chinese compound words (e.g. 偏殿北门, 旧缆绳, 落锁)
    // into 1-char segments. Add CJK bigrams per contiguous Han span so Chinese subsumption & stale
    // detection stay dictionary-independent.
    for (const m of low.matchAll(/\p{Script=Han}{2,}/gu)) {
        const span = m[0];
        for (let i = 0; i <= span.length - 2; i++) {
            const bi = span.slice(i, i + 2);
            if (HEAL_STOPWORDS.has(bi) || excludeSet.has(bi)) continue;
            out.add(bi);
        }
    }
    return out;
}

function tokenJaccardAndCover(aSet, bSet) {
    if (!aSet.size || !bSet.size) return { jaccard: 0, coverA: 0 };
    let inter = 0;
    for (const t of aSet) if (bSet.has(t)) inter++;
    const union = aSet.size + bSet.size - inter;
    return {
        jaccard: union > 0 ? inter / union : 0,
        coverA: inter / aSet.size
    };
}

function selfNameSetForNpc(graph, npcId) {
    const npc = graph?.npcs?.get(npcId);
    return new Set([npcId, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])]
        .map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
}

function wouldCreateSupersessionCycle(graph, olderId, newerId) {
    if (!olderId || !newerId || olderId === newerId) return true;
    const seen = new Set([olderId]);
    let cur = graph.facts?.get(olderId)?.supersedesFactId;
    while (cur && !seen.has(cur)) {
        if (cur === newerId) return true;
        seen.add(cur);
        cur = graph.facts?.get(cur)?.supersedesFactId;
    }
    const fwdSeen = new Set([newerId]);
    let fwd = graph.facts?.get(newerId)?.supersededBy;
    while (fwd && !fwdSeen.has(fwd)) {
        if (fwd === olderId) return true;
        fwdSeen.add(fwd);
        fwd = graph.facts?.get(fwd)?.supersededBy;
    }
    return false;
}

/**
 * 命中（hit）作用域判定：
 * - global：核心记忆、重要秘密/伏笔、带状态演变的长期事实，或已在多个不同场景/楼层段被命中的记忆；
 * - scene：仅在当前局部场景/地点偶发命中的普通事实，仅强化该场景触发词与温和局部增益，避免永久虚高污染其他场景。
 */
export function classifyHitScope(graph, entry = {}, fact = null, edge = null) {
    if (!fact) return 'scene';
    if (fact.isCore || fact.isSecret || fact.narrative?.status === 'open' || fact.state || fact.roleChange) {
        return 'global';
    }
    if ((fact.importance || 0) >= 4) return 'global';
    const prevHits = Number(edge?.hitCount) || 0;
    const currentLoc = String(entry?.currentLocation || '').trim();
    const factLoc = String(graph?.events?.get(fact.eventId)?.location || '').trim();
    // 跨地点被复用或多次稳定命中 -> 晋升为 global 强化
    if (prevHits >= 1 && (!currentLoc || !factLoc || currentLoc !== factLoc)) return 'global';
    if (prevHits >= 2) return 'global';
    return 'scene';
}

/**
 * 过期（stale）自愈：
 * 在同一角色的可见子图中，自动查找更新楼层中共享状态槽位或核心主题的替代事实，
 * 建立可逆的 supersededBy / supersedesFactId 关联（严格保护人工编辑与核心记忆）。
 */
export function autoHealStaleMemories(graph, targets = [], { flagFloor = 0, logId = '' } = {}) {
    const summary = { checked: 0, linked: 0, changed: false, details: [] };
    if (!graph?.facts || !Array.isArray(targets) || !targets.length) return summary;
    const activeFloor = Number.isInteger(flagFloor) ? flagFloor : Infinity;

    for (const item of targets) {
        const rawNpc = item?.npcId;
        const rawFactId = item?.factId;
        if (!rawNpc || !rawFactId) continue;
        const npcId = graph.npcs?.has(rawNpc) ? rawNpc : graph.resolveNpcId?.(rawNpc);
        const fact = graph.resolveFactRef ? graph.resolveFactRef(rawFactId) : graph.facts.get(rawFactId);
        const edge = npcId && fact ? graph.knowledgeEdges?.get(npcId)?.get(fact.id) : null;
        if (!npcId || !fact || !edge || edge.forgotten || isEdgeLeakQuarantined(edge)) continue;
        summary.checked++;
        if (isManualProtectedEdge(edge, fact) || fact.isCore || fact.supersededBy || fact.authorOriginalContent || fact.isEpisode) continue;
        if (edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.conflictRumor) continue;

        const selfNames = selfNameSetForNpc(graph, npcId);
        const factStateKey = fact.state && typeof graph._normalizeStateKey === 'function'
            ? graph._normalizeStateKey(fact.state, fact.messageId)
            : '';
        const factEntities = new Set((Array.isArray(fact.entities) ? fact.entities : [])
            .map(e => String(e || '').trim().toLowerCase())
            .filter(e => e.length >= 2 && !selfNames.has(e)));
        const factTokens = tokenizeContent(fact.content, selfNames);

        const npcEdges = graph.knowledgeEdges.get(npcId);
        let best = null;
        for (const [candId] of npcEdges || []) {
            if (candId === fact.id) continue;
            const cand = graph.facts.get(candId);
            if (!cand || cand.isEpisode || cand.sourceDeleted || graph.isFactSourceDeleted?.(cand)) continue;
            if (!Number.isInteger(cand.messageId) || cand.messageId <= (fact.messageId ?? -1)) continue;
            if (Number.isFinite(activeFloor) && cand.messageId > activeFloor) continue;
            if (cand.supersedesFactId || cand.authorOriginalContent || cand.isFalseRumor || cand.inferenceTarget) continue;
            const candEdge = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(npcId, candId, activeFloor)
                : npcEdges.get(candId);
            if (!candEdge || candEdge.forgotten || isEdgeLeakQuarantined(candEdge)) continue;
            if (candEdge.distortedContent || candEdge.sourceType === 'RUMOR_FALSE' || candEdge.conflictRumor) continue;
            if (wouldCreateSupersessionCycle(graph, fact.id, cand.id)) continue;

            const candStateKey = cand.state && typeof graph._normalizeStateKey === 'function'
                ? graph._normalizeStateKey(cand.state, cand.messageId)
                : '';
            const sameStateKey = Boolean(factStateKey && candStateKey && factStateKey === candStateKey);

            let sharedEntities = 0;
            for (const ce of (Array.isArray(cand.entities) ? cand.entities : [])) {
                const low = String(ce || '').trim().toLowerCase();
                if (low && factEntities.has(low)) sharedEntities++;
            }
            const candTokens = tokenizeContent(cand.content, selfNames);
            const { jaccard, coverA } = tokenJaccardAndCover(factTokens, candTokens);

            // Require either exact stateKey match, or clear shared subject + strong topical overlap without identical text
            if (String(cand.content || '').trim() === String(fact.content || '').trim()) continue;
            const score = (sameStateKey ? 3.0 : 0) + sharedEntities * 0.8 + jaccard * 1.6 + coverA * 0.6;
            const qualified = sameStateKey || (sharedEntities >= 1 && (jaccard >= 0.28 || coverA >= 0.45));
            if (!qualified) continue;
            if (!best || score > best.score || (score === best.score && cand.messageId > best.cand.messageId)) {
                best = { cand, score, sameStateKey };
            }
        }

        if (!best) continue;
        const replacement = best.cand;
        fact.supersededBy = replacement.id;
        replacement.supersedesFactId = fact.id;

        if (!(graph.autoLeakCorrections instanceof Map)) graph.autoLeakCorrections = new Map();
        const pKey = leakPairKey(npcId, fact.id);
        const rec = {
            id: `sh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'stale_link',
            npcId,
            factId: fact.id,
            targetFactId: replacement.id,
            targetShortId: replacement.shortId || replacement.id,
            shortId: fact.shortId || fact.id,
            content: String(fact.content || '').slice(0, 140),
            factFloor: Number.isInteger(fact.messageId) ? fact.messageId : 0,
            targetFloor: Number.isInteger(replacement.messageId) ? replacement.messageId : 0,
            flagFloor: Number.isInteger(flagFloor) ? flagFloor : 0,
            reason: String(item?.reason || '裁判标记过时旧状态').slice(0, 120),
            reviewReason: `已自动关联第${replacement.messageId}楼替代事实 ${replacement.shortId || replacement.id}（${best.sameStateKey ? '同状态槽位更新' : '同主题后续更新'}）`,
            ...(logId ? { logId: String(logId).slice(0, 64) } : {}),
            ts: Date.now(),
            cascadedCount: 0,
            addedAuthorRevoked: false,
            restorableEdges: []
        };
        graph.autoLeakCorrections.set(pKey, rec);
        while (graph.autoLeakCorrections.size > 64) {
            const oldest = graph.autoLeakCorrections.keys().next().value;
            if (!oldest) break;
            graph.autoLeakCorrections.delete(oldest);
        }
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
        summary.linked++;
        summary.changed = true;
        summary.details.push({
            npcId,
            factId: fact.id,
            replacementId: replacement.id,
            reviewReason: rec.reviewReason
        });
    }
    return summary;
}

/**
 * 冗余（noise）自愈：
 * 当裁判标记 noise 且同一角色可见子图中已存在语义高度重复且更完整的主事实时，
 * 自动对该角色认知边施加可逆合并标记（edge.mergedInto = masterFactId），使其退出常规召回，
 * 绝不删除原事实且保护人工编辑与核心记忆。
 */
export function autoHealNoiseDuplicates(graph, targets = [], { flagFloor = 0, logId = '' } = {}) {
    const summary = { checked: 0, merged: 0, changed: false, details: [] };
    if (!graph?.facts || !Array.isArray(targets) || !targets.length) return summary;
    const activeFloor = Number.isInteger(flagFloor) ? flagFloor : Infinity;

    for (const item of targets) {
        const rawNpc = item?.npcId;
        const rawFactId = item?.factId;
        if (!rawNpc || !rawFactId) continue;
        const npcId = graph.npcs?.has(rawNpc) ? rawNpc : graph.resolveNpcId?.(rawNpc);
        const fact = graph.resolveFactRef ? graph.resolveFactRef(rawFactId) : graph.facts.get(rawFactId);
        const edge = npcId && fact ? graph.knowledgeEdges?.get(npcId)?.get(fact.id) : null;
        if (!npcId || !fact || !edge || edge.forgotten || edge.mergedInto || isEdgeLeakQuarantined(edge)) continue;
        summary.checked++;
        if (isManualProtectedEdge(edge, fact) || fact.isCore || fact.isEpisode || fact.consolidatedInto || fact.narrative?.status === 'open') continue;
        if (edge.distortedContent || edge.conflictRumor || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED') continue;

        const selfNames = selfNameSetForNpc(graph, npcId);
        const cleanFactText = String(fact.content || '').replace(/\s+/gu, '').trim();
        const factTokens = tokenizeContent(fact.content, selfNames);
        if (!cleanFactText || factTokens.size < 2) continue;
        const factEnts = (Array.isArray(fact.entities) ? fact.entities : [])
            .map(e => String(e || '').trim().toLowerCase())
            .filter(e => e.length >= 2 && !selfNames.has(e));
        const edgePrio = EDGE_PRIORITY[edge.sourceType] || 0;

        const npcEdges = graph.knowledgeEdges.get(npcId);
        let bestMaster = null;
        for (const [candId] of npcEdges || []) {
            if (candId === fact.id) continue;
            const cand = graph.facts.get(candId);
            if (!cand || cand.sourceDeleted || graph.isFactSourceDeleted?.(cand) || cand.supersededBy) continue;
            if (Number.isFinite(activeFloor) && cand.messageId > activeFloor) continue;
            const candEdge = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(npcId, candId, activeFloor)
                : npcEdges.get(candId);
            if (!candEdge || candEdge.forgotten || candEdge.mergedInto || isEdgeLeakQuarantined(candEdge)) continue;
            if (candEdge.distortedContent || candEdge.conflictRumor || candEdge.sourceType === 'RUMOR_FALSE') continue;
            if ((EDGE_PRIORITY[candEdge.sourceType] || 0) < edgePrio) continue;

            const cleanCandText = String(cand.content || '').replace(/\s+/gu, '').trim();
            const candLower = cleanCandText.toLowerCase();
            if (factEnts.some(e => !candLower.includes(e))) continue;

            const exactDup = cleanCandText === cleanFactText;
            const candTokens = tokenizeContent(cand.content, selfNames);
            const { jaccard, coverA } = tokenJaccardAndCover(factTokens, candTokens);
            const strippedFact = cleanFactText.replace(/[。！？.!?，,；;]+$/gu, '');
            const literalSubsumed = strippedFact.length >= 6 && cleanCandText.length >= cleanFactText.length && cleanCandText.includes(strippedFact);
            const strictSubsumed = cleanCandText.length >= cleanFactText.length && (
                literalSubsumed ||
                (coverA >= 0.85 && jaccard >= 0.45)
            );
            const nearDuplicate = jaccard >= 0.72 && (cleanCandText.length >= cleanFactText.length || (candEdge.hitCount || 0) > (edge.hitCount || 0) || cand.isCore);
            if (!exactDup && !strictSubsumed && !nearDuplicate) continue;

            // Tie-breaker for identical duplicates: keep earlier or higher-hit or core fact as master
            if (exactDup && !cand.isCore && (candEdge.hitCount || 0) <= (edge.hitCount || 0) &&
                ((cand.messageId ?? 0) > (fact.messageId ?? 0) || (cand.messageId === fact.messageId && cand.id > fact.id))) {
                continue;
            }
            const quality = (cand.isCore ? 2 : 0) + (candEdge.hitCount || 0) * 0.5 + jaccard + (cleanCandText.length > cleanFactText.length ? 0.25 : 0);
            if (!bestMaster || quality > bestMaster.quality) {
                bestMaster = { cand, quality };
            }
        }

        if (!bestMaster) continue;
        const master = bestMaster.cand;
        const snap = cloneEvidence(edge);
        edge.mergedInto = master.id;

        if (!(graph.autoLeakCorrections instanceof Map)) graph.autoLeakCorrections = new Map();
        const pKey = leakPairKey(npcId, fact.id);
        const rec = {
            id: `nm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'noise_merge',
            npcId,
            factId: fact.id,
            targetFactId: master.id,
            targetShortId: master.shortId || master.id,
            shortId: fact.shortId || fact.id,
            content: String(fact.content || '').slice(0, 140),
            factFloor: Number.isInteger(fact.messageId) ? fact.messageId : 0,
            targetFloor: Number.isInteger(master.messageId) ? master.messageId : 0,
            flagFloor: Number.isInteger(flagFloor) ? flagFloor : 0,
            reason: String(item?.reason || '裁判标记冗余重复记忆').slice(0, 120),
            reviewReason: `检测到与第${master.messageId}楼主记忆 ${master.shortId || master.id} 高度重复，已自动合并退出常规召回`,
            ...(logId ? { logId: String(logId).slice(0, 64) } : {}),
            ts: Date.now(),
            cascadedCount: 0,
            addedAuthorRevoked: false,
            restorableEdges: [{ npcId, factId: fact.id, edge: snap }]
        };
        graph.autoLeakCorrections.set(pKey, rec);
        while (graph.autoLeakCorrections.size > 64) {
            const oldest = graph.autoLeakCorrections.keys().next().value;
            if (!oldest) break;
            graph.autoLeakCorrections.delete(oldest);
        }
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
        summary.merged++;
        summary.changed = true;
        summary.details.push({
            npcId,
            factId: fact.id,
            masterId: master.id,
            reviewReason: rec.reviewReason
        });
    }
    return summary;
}

/**
 * 漏召回（miss）归因诊断：
 * 明确区分：
 * - retrievalMisses：事实已存在于角色可见子图中，但排序/词法未召回（应学习触发词）；
 * - extractionMisses：裁判指出的遗漏或回复中的高显著已知实体/旧线索在角色子图中完全缺失（可能为建图遗漏或归属漏授，需回填/补缺而非乱学无关词）。
 */
export function diagnoseMissedRecall(graph, entry = {}, replyText = '') {
    const retrievalMisses = [];
    const extractionMisses = [];
    if (!graph || !entry) return { retrievalMisses, extractionMisses };

    const floor = Number.isInteger(entry.retrievalMsgId)
        ? entry.retrievalMsgId
        : (Number.isInteger(entry.floor) ? entry.floor : Infinity);
    const speaker = !entry.isSceneMode && entry.speaker
        ? (graph.npcs?.has(entry.speaker) ? entry.speaker : graph.resolveNpcId?.(entry.speaker))
        : '';
    const missedList = Array.isArray(entry.aiEval?.missedCandidates) ? entry.aiEval.missedCandidates : [];
    for (const m of missedList) {
        const npcId = m?.npcId ? (graph.npcs?.has(m.npcId) ? m.npcId : graph.resolveNpcId?.(m.npcId)) : speaker;
        const fact = m?.factId ? (graph.resolveFactRef ? graph.resolveFactRef(m.factId) : graph.facts?.get(m.factId)) : null;
        const edge = npcId && fact && typeof graph._evidenceAt === 'function'
            ? graph._evidenceAt(npcId, fact.id, floor)
            : (npcId && fact ? graph.knowledgeEdges?.get(npcId)?.get(fact.id) : null);
        if (fact && edge && !edge.forgotten && !isEdgeLeakQuarantined(edge)) {
            retrievalMisses.push({
                npcId,
                factId: fact.id,
                shortId: fact.shortId || fact.id,
                kind: 'retrieval_miss',
                triggers: Array.isArray(m.triggers) ? m.triggers : []
            });
        } else {
            extractionMisses.push({
                npcId: npcId || speaker || '',
                factId: fact?.id || m?.factId || '',
                kind: fact ? 'grant_miss' : 'extraction_miss',
                hint: String(m?.reason || m?.content || m?.factId || '缺失事实或未授权').slice(0, 120)
            });
        }
    }

    // Check explicit judge note / missedSummary mentioning unextracted/missing facts when no visible candidate covered it
    const noteText = [entry.aiEval?.missedSummary, entry.aiEval?.overallNote, entry.aiEval?.diagnosis, entry.aiEval?.suggestion].filter(Boolean).join(' ').trim();
    if (speaker && noteText && /(?:未建图|未录入|缺失|漏记|没记录|未入库|未提取|未授权)/u.test(noteText) && !extractionMisses.length) {
        extractionMisses.push({
            npcId: speaker,
            factId: '',
            kind: 'extraction_miss',
            hint: noteText.slice(0, 120)
        });
    }

    // Also inspect replyText for explicit references to older matrix facts the speaker actually participated in at an earlier floor without a grant
    if (speaker && replyText && extractionMisses.length < 3) {
        const selfNames = selfNameSetForNpc(graph, speaker);
        const replyTokens = tokenizeContent(replyText, selfNames);
        if (replyTokens.size >= 3) {
            for (const fact of graph.facts?.values() || []) {
                if (extractionMisses.length >= 3) break;
                if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
                if (!Number.isInteger(fact.messageId) || fact.messageId >= floor) continue;
                if (fact.isSecret || fact.authorRevoked?.includes(speaker)) continue;
                const hasEdge = graph.knowledgeEdges?.get(speaker)?.has(fact.id);
                if (hasEdge) continue;
                const ev = graph.events?.get(fact.eventId);
                const wasPresent = Boolean(ev?.participants?.includes(speaker) || graph.messagePresence?.get(fact.messageId)?.has(speaker));
                if (!wasPresent) continue;
                const fToks = tokenizeContent(fact.content, selfNames);
                if (fToks.size < 3) continue;
                const { coverA } = tokenJaccardAndCover(fToks, replyTokens);
                if (coverA >= 0.65) {
                    extractionMisses.push({
                        npcId: speaker,
                        factId: fact.id,
                        shortId: fact.shortId || fact.id,
                        kind: 'grant_miss',
                        hint: `第${fact.messageId}楼在场事件未授知情：${String(fact.content || '').slice(0, 80)}`
                    });
                }
            }
        }
    }

    return { retrievalMisses, extractionMisses };
}
