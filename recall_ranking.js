import { GENERIC_EXPANSION_STOPWORDS, CHITCHAT_STOPWORDS, computeHubDamp } from './recall_terms.js';

/**
 * P1 #8: 叙事弧线伪相关反馈（Pre-MMR PRF，仅限当前角色可见子图）：
 * 从初排高置信 Top-3 种子中提取高稀有度实体桥接与 ±3 楼跨事件时间近邻，
 * 在 MMR 选取之前柔和提升深埋在远期或关联事件里的线索，且严格不越权、不超越 Top-1、不抬同事件簇。
 */
export function computeNarrativeArcPRF({
    candidateMap,
    visible,
    byTerm,
    rarityFn,
    selfNames,
    queryConcepts = null,
    usedVector = false
}) {
    const boosts = new Map();
    if (!candidateMap || candidateMap.size < 8 || !visible || visible.size < 8) return boosts;

    const activeCands = [];
    for (const c of candidateMap.values()) {
        if (!c.isSupersededInNpcMind) activeCands.push(c);
    }
    if (activeCands.length < 4) return boosts;
    activeCands.sort((a, b) => b.score - a.score || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0));

    const seeds = activeCands.slice(0, 3).filter(s => {
        const b = s.scoreBreakdown || {};
        const lex = (b.topicLexical || 0) > 0 ? b.topicLexical : (b.lexical || 0);
        const vec = usedVector ? Math.max(0, b.vector || 0) : 0;
        const con = b.concept || 0;
        return lex >= 0.18 || vec >= 0.32 || con >= 0.35;
    });
    if (!seeds.length) return boosts;

    const topScore = activeCands[0].score;
    const seedIds = new Set(seeds.map(s => s.factId));
    const seedEventIds = new Set(seeds.map(s => visible.get(s.factId)?.fact?.eventId).filter(Boolean));
    const entityBridgeMap = new Map(); // term -> { weight, eventIds: Set<string> }

    for (let idx = 0; idx < seeds.length; idx++) {
        const s = seeds[idx];
        const vEntry = visible.get(s.factId);
        if (!vEntry || vEntry.edge?.distortedContent) continue;
        const sEv = vEntry.fact?.eventId || '';
        const rankDecay = idx === 0 ? 1.0 : (idx === 1 ? 0.65 : 0.45);
        const rawEnts = Array.isArray(s.entities) ? s.entities : [];
        for (const ent of rawEnts) {
            const term = typeof ent === 'string' ? ent.trim().toLowerCase() : '';
            if (term.length < 2 || selfNames?.has(term) || GENERIC_EXPANSION_STOPWORDS.has(term) || CHITCHAT_STOPWORDS.has(term)) continue;
            const df = byTerm?.get(term)?.length || 0;
            if (df < 2 || df > visible.size * 0.25) continue;
            const r = rarityFn(term);
            if (r < 1.8) continue;
            const damp = computeHubDamp(df, visible.size, { softRatio: 0.08, hardRatio: 0.22 });
            const w = Math.min(0.08, 0.018 * r * rankDecay * damp);
            const prev = entityBridgeMap.get(term);
            if (!prev) {
                entityBridgeMap.set(term, { weight: w, eventIds: new Set(sEv ? [sEv] : []) });
            } else {
                if (w > prev.weight) prev.weight = w;
                if (sEv) prev.eventIds.add(sEv);
            }
        }
    }

    const seedFloors = seeds.map((s, idx) => ({
        floor: s.messageId,
        eventId: visible.get(s.factId)?.fact?.eventId || '',
        decay: idx === 0 ? 1.0 : (idx === 1 ? 0.6 : 0.4)
    })).filter(x => Number.isFinite(x.floor));

    const hasQueryConcepts = queryConcepts instanceof Set && queryConcepts.size > 0;
    for (const cand of activeCands) {
        if (seedIds.has(cand.factId)) continue;
        const vEntry = visible.get(cand.factId);
        if (!vEntry) continue;
        const candEv = vEntry.fact?.eventId || '';
        let gain = 0;

        // 1) 稀有实体桥接（跳过与唯一源种子同 eventId 的候选，防止把同事件簇挤占多样性）
        if (entityBridgeMap.size > 0 && !vEntry.edge?.distortedContent) {
            for (const [term, info] of entityBridgeMap) {
                if (!vEntry.terms?.has(term)) continue;
                if (candEv && info.eventIds.size === 1 && info.eventIds.has(candEv)) continue;
                gain += info.weight;
            }
        }

        // 2) ±3 楼跨事件时间近邻（仅在长对话图谱或已有稀有实体桥接时给予柔和增益，防止小图谱中无关邻楼反超字面/高显著度命中）
        if ((gain > 0 || visible.size >= 16) && Number.isFinite(cand.messageId) && !(candEv && seedEventIds.has(candEv))) {
            let bestProx = 0;
            for (const sf of seedFloors) {
                const dist = Math.abs(cand.messageId - sf.floor);
                if (dist >= 1 && dist <= 3) {
                    const prox = (0.03 / dist) * sf.decay;
                    if (prox > bestProx) bestProx = prox;
                }
            }
            gain += bestProx;
        }

        // 3) 概念槽共振（若查询与候选命中相同概念槽且已有桥接/近邻证据，额外轻微增益）
        if (gain > 0 && hasQueryConcepts && vEntry.concepts?.size) {
            let cHit = false;
            for (const cId of queryConcepts) {
                if (vEntry.concepts.has(cId)) { cHit = true; break; }
            }
            if (cHit) gain += 0.015;
        }

        if (gain > 0) {
            const capped = Math.min(0.11, gain);
            // 严禁 PRF 让非种子反超 Top-1 精确命中
            const maxSafe = Math.max(0, (topScore - 1e-4) - cand.score);
            const finalBoost = Math.min(capped, maxSafe);
            if (finalBoost >= 0.005) boosts.set(cand.factId, finalBoost);
        }
    }

    return boosts;
}

/**
 * P2 #12 + Codex #9: 可选 RRF（Reciprocal Rank Fusion）排名融合
 * 仅在同时启用向量与词法通道且显式开启 rrfFusion 时使用，仅让具备真实向量的事实参与向量榜。
 * 严格限定在当前角色可见的未过时事实子图内计算，返回归一化到 [0, 1] 的 Map<factId, number>。
 */
export function computeRrfScores(entries, { k = 60 } = {}) {
    const out = new Map();
    if (!Array.isArray(entries) || entries.length === 0) return out;
    const vecRanked = entries
        .filter(e => (e.hasRealVector !== undefined ? e.hasRealVector : true) && Number(e.rawVectorSimilarity ?? e.similarity) > 0)
        .sort((a, b) => ((Number(b.rawVectorSimilarity ?? b.similarity) - Number(a.rawVectorSimilarity ?? a.similarity)) || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0)));
    const lexRanked = entries
        .filter(e => Number(e.lexicalScore) > 0)
        .sort((a, b) => (b.lexicalScore - a.lexicalScore) || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0));

    const vecRank = new Map();
    for (let i = 0; i < vecRanked.length; i++) vecRank.set(vecRanked[i].factId, i + 1);
    const lexRank = new Map();
    for (let i = 0; i < lexRanked.length; i++) lexRank.set(lexRanked[i].factId, i + 1);

    const maxPossible = (vecRanked.length > 0 ? 1 / (k + 1) : 0) + (lexRanked.length > 0 ? 1 / (k + 1) : 0);
    if (maxPossible <= 0) return out;

    for (const e of entries) {
        const rv = vecRank.get(e.factId);
        const rl = lexRank.get(e.factId);
        if (!rv && !rl) continue;
        const raw = (rv ? 1 / (k + rv) : 0) + (rl ? 1 / (k + rl) : 0);
        out.set(e.factId, Math.min(1, raw / maxPossible));
    }
    return out;
}

/**
 * 计算两条候选事实之间的基础相似度（纯文本词集 + 同空间向量，不含动态同事件惩罚，便于跨轮缓存复用）。
 */
function computeBasePairSimilarity(a, b, { visible, embedder, space }) {
    const va = visible.get(a.factId);
    const vb = visible.get(b.factId);
    let sim = 0;

    // 1) 同空间向量相似度
    if (embedder && space && va && vb) {
        const vecA = va.edge.distortedContent
            ? (va.edge.distortedEmbeddingSpace === space ? va.edge.distortedEmbedding : null)
            : (va.fact.embeddingSpace === space ? va.fact.embedding : null);
        const vecB = vb.edge.distortedContent
            ? (vb.edge.distortedEmbeddingSpace === space ? vb.edge.distortedEmbedding : null)
            : (vb.fact.embeddingSpace === space ? vb.fact.embedding : null);
        if (vecA && vecB && vecA.length === vecB.length) {
            sim = Math.max(0, embedder.cosineSimilarity(vecA, vecB));
        }
    }

    // 2) 词集 Jaccard（无向量时作为主相似度，有向量时取较大值兜底近义文本）
    if (va && vb && va.terms.size > 0 && vb.terms.size > 0) {
        let inter = 0;
        const [smaller, larger] = va.terms.size <= vb.terms.size ? [va.terms, vb.terms] : [vb.terms, va.terms];
        for (const t of smaller) {
            if (larger.has(t)) inter++;
        }
        const union = va.terms.size + vb.terms.size - inter;
        const jaccard = union > 0 ? inter / union : 0;
        if (jaccard > sim) sim = jaccard;
    }

    return Math.min(1, sim);
}

/**
 * ② MMR（Maximal Marginal Relevance）多样性去重选取
 * P3 优化：增量维护每个候选与已选集合的最大基础相似度（每轮仅与最新选中的 1 条计算），
 * 将复杂度从 O(pool × K²) 降至 O(pool × K)，并将动态同事件惩罚独立叠加。
 */
export function selectWithMMR(sortedCandidates, {
    leadIndex = 0,
    topK = 8,
    visible,
    embedder = null,
    space = null,
    lambda = 0.70,
    sameEventFloor = 0.65,
    poolMultiplier = 4
} = {}) {
    if (!Array.isArray(sortedCandidates) || sortedCandidates.length <= 1 || topK <= 0) {
        return Array.isArray(sortedCandidates) ? sortedCandidates.slice(0, topK) : [];
    }

    const poolSize = Math.min(sortedCandidates.length, Math.max(topK * poolMultiplier, 32));
    const pool = sortedCandidates.slice(0, poolSize);
    const maxScore = Math.max(1e-9, pool[0].score || 0);

    const selected = [];
    const remaining = pool.map(cand => ({
        cand,
        normScore: Math.max(0, (cand.score || 0) / maxScore),
        eventId: visible.get(cand.factId)?.fact?.eventId || '',
        maxBaseSim: 0
    }));
    const eventCounts = new Map();

    // 精确查询沿用最高分。仅综合查询可指定同一候选池内的独立来源。
    const firstItem = remaining.splice(leadIndex > 0 && leadIndex < remaining.length ? leadIndex : 0, 1)[0];
    selected.push(firstItem.cand);
    if (firstItem.eventId) eventCounts.set(firstItem.eventId, 1);
    let lastPicked = firstItem.cand;

    while (selected.length < topK && remaining.length > 0) {
        let bestIdx = 0;
        let bestMmr = -Infinity;

        for (let i = 0; i < remaining.length; i++) {
            const entry = remaining[i];
            // 增量更新：仅与上一轮刚选入的那 1 条计算基础相似度
            const pairBaseSim = computeBasePairSimilarity(entry.cand, lastPicked, { visible, embedder, space });
            if (pairBaseSim > entry.maxBaseSim) entry.maxBaseSim = pairBaseSim;

            let maxSim = entry.maxBaseSim;
            // 动态叠加同事件惩罚下限（同事件已选条目越多惩罚越强）
            const sameEvCount = entry.eventId ? (eventCounts.get(entry.eventId) || 0) : 0;
            if (sameEvCount > 0) {
                const floorSim = sameEvCount >= 2 ? 0.92 : Math.max(sameEventFloor, 0.82);
                if (floorSim > maxSim) maxSim = floorSim;
            }

            const mmr = lambda * entry.normScore - (1 - lambda) * maxSim;
            if (mmr > bestMmr + 1e-12 || (Math.abs(mmr - bestMmr) <= 1e-12 && entry.cand.score > remaining[bestIdx].cand.score)) {
                bestMmr = mmr;
                bestIdx = i;
            }
        }

        const chosen = remaining.splice(bestIdx, 1)[0];
        selected.push(chosen.cand);
        lastPicked = chosen.cand;
        if (chosen.eventId) eventCounts.set(chosen.eventId, (eventCounts.get(chosen.eventId) || 0) + 1);
    }

    return selected;
}
