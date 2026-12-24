import { GENERIC_EXPANSION_STOPWORDS } from './recall_terms.js';

const EPISODE_SOURCE_LABEL = Object.freeze({
    ACTOR: '你亲历',
    WITNESS: '你目击',
    INFERRED: '你推测',
    HEARSAY: '你听闻',
    RUMOR_FALSE: '传言'
});

function dayKeySignature(dayKey) {
    if (!dayKey) return '';
    if (dayKey.kind === 'day') return `d:${dayKey.day}`;
    if (dayKey.kind === 'gregorian' || dayKey.kind === 'monthday') return `e:${dayKey.epochDays}`;
    return '';
}

function setJaccard(setA, setB) {
    if (!setA.size || !setB.size) return 0;
    let inter = 0;
    const [s, l] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    for (const v of s) if (l.has(v)) inter++;
    const union = setA.size + setB.size - inter;
    return union > 0 ? inter / union : 0;
}

/**
 * ⑤ 构建当前角色视角的派生事件段（绝不读取客观 event.participants，全部来自当前角色可见子图）。
 * 切段条件：楼层间隔 > 12，或故事时间跨天，或相邻可见实体集合 Jaccard < 0.20（间隔 > 2 楼），或单段达到 24 条。
 */
export function buildNpcEpisodes({
    visible,
    supersededIds = null,
    selfNames = null,
    embedder = null,
    space = null,
    parseStoryDayKeyFn = null
}) {
    if (!visible || visible.size === 0) return [];

    const ordered = [];
    for (const [factId, entry] of visible) {
        if (supersededIds?.has(factId)) continue;
        const { fact, edge, text, terms, entities } = entry;
        const floor = Number.isFinite(fact.messageId) ? fact.messageId : (edge.learnedAtMsg ?? 0);
        const orderIndex = Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0;
        const ts = edge.distortedContent ? '' : (fact.timestamp || '');
        const daySig = (ts && typeof parseStoryDayKeyFn === 'function')
            ? dayKeySignature(parseStoryDayKeyFn(ts))
            : '';

        // 仅提取当前角色可见的实体集合（扭曲传话仅取扭曲文本中长度>=2的词项，绝不读取客观 fact.entities）
        const visEnts = new Set();
        if (edge.distortedContent) {
            for (const t of terms) {
                if (t.length >= 2 && !selfNames?.has(t) && !GENERIC_EXPANSION_STOPWORDS.has(t)) {
                    visEnts.add(t);
                }
            }
        } else {
            for (const e of entities || []) {
                const low = typeof e === 'string' ? e.trim().toLowerCase() : '';
                if (low.length >= 2 && !selfNames?.has(low) && !GENERIC_EXPANSION_STOPWORDS.has(low)) {
                    visEnts.add(low);
                }
            }
            if (visEnts.size === 0) {
                for (const t of terms) {
                    if (t.length >= 2 && !selfNames?.has(t) && !GENERIC_EXPANSION_STOPWORDS.has(t)) {
                        visEnts.add(t);
                    }
                }
            }
        }

        const vec = (embedder && space)
            ? (edge.distortedContent
                ? (edge.distortedEmbeddingSpace === space ? edge.distortedEmbedding : null)
                : (fact.embeddingSpace === space ? fact.embedding : null))
            : null;

        ordered.push({ factId, floor, orderIndex, daySig, visEnts, terms, sourceType: edge.sourceType || 'WITNESS', vec });
    }

    ordered.sort((a, b) => a.floor - b.floor || a.orderIndex - b.orderIndex || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0));
    if (!ordered.length) return [];

    const rawSegments = [];
    let curSeg = [ordered[0]];

    for (let i = 1; i < ordered.length; i++) {
        const prev = ordered[i - 1];
        const curr = ordered[i];
        const gap = curr.floor - prev.floor;
        const dayChanged = Boolean(prev.daySig && curr.daySig && prev.daySig !== curr.daySig);
        const lowOverlap = gap > 2 && prev.visEnts.size > 0 && curr.visEnts.size > 0 && setJaccard(prev.visEnts, curr.visEnts) < 0.20;
        const tooBig = curSeg.length >= 24;

        if (gap > 12 || dayChanged || lowOverlap || tooBig) {
            rawSegments.push(curSeg);
            curSeg = [curr];
        } else {
            curSeg.push(curr);
        }
    }
    rawSegments.push(curSeg);

    const episodes = [];
    for (let idx = 0; idx < rawSegments.length; idx++) {
        const items = rawSegments[idx];
        const factIds = [];
        const visibleEntities = new Set();
        const termSet = new Set();
        const entityFreq = new Map();
        const sourceCounts = new Map();
        let vecSum = null;
        let vecCount = 0;

        for (const it of items) {
            factIds.push(it.factId);
            for (const e of it.visEnts) {
                visibleEntities.add(e);
                entityFreq.set(e, (entityFreq.get(e) || 0) + 1);
            }
            for (const t of it.terms) termSet.add(t);
            sourceCounts.set(it.sourceType, (sourceCounts.get(it.sourceType) || 0) + 1);
            if (it.vec && it.vec.length > 0) {
                if (!vecSum) vecSum = new Float32Array(it.vec.length);
                if (vecSum.length === it.vec.length) {
                    for (let d = 0; d < it.vec.length; d++) vecSum[d] += it.vec[d];
                    vecCount++;
                }
            }
        }

        let centroidVec = null;
        if (vecSum && vecCount > 0) {
            let norm = 0;
            for (let d = 0; d < vecSum.length; d++) norm += vecSum[d] * vecSum[d];
            norm = Math.sqrt(norm);
            if (norm > 0) {
                for (let d = 0; d < vecSum.length; d++) vecSum[d] /= norm;
                centroidVec = vecSum;
            }
        }

        let dominantSourceType = 'WITNESS';
        let bestSrcCount = -1;
        for (const [st, cnt] of sourceCounts) {
            if (cnt > bestSrcCount) { bestSrcCount = cnt; dominantSourceType = st; }
        }

        const topEnts = [...entityFreq.entries()]
            .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
            .slice(0, 2)
            .map(([e]) => e);
        const floorStart = items[0].floor;
        const floorEnd = items[items.length - 1].floor;
        const rangeLabel = floorStart === floorEnd ? `第${floorStart}楼` : `第${floorStart}–${floorEnd}楼`;
        const srcLabel = EPISODE_SOURCE_LABEL[dominantSourceType] || '你已知';
        const title = topEnts.length
            ? `${rangeLabel} · ${topEnts.join(' / ')}（${srcLabel}）`
            : `${rangeLabel}（${srcLabel}）`;

        episodes.push({
            id: `ep_${idx}`,
            floorStart,
            floorEnd,
            factIds,
            visibleEntities,
            termSet,
            dominantSourceType,
            centroidVec,
            title
        });
    }

    return episodes;
}

/**
 * ⑤ 两阶段事件段打分与协同增益：
 * 先挑出与当前查询最相关的 Top-3 事件段，再给段内成员计算 episodeBoost，
 * 同时调用方保留全局直接打分 Top-3K 候选兜底，绝不会因选错段而漏召回。
 */
export function scoreNpcEpisodes({
    episodes,
    candidateMap,
    visible,
    weightedTerms,
    rarityFn,
    queryVec = null,
    embedder = null,
    topEpisodes = 2
}) {
    if (!Array.isArray(episodes) || episodes.length === 0) {
        return { selectedEpisodes: [], memberBoosts: new Map(), factEpisodeMeta: new Map() };
    }

    const factEpisodeMeta = new Map();
    const scoredEps = [];

    for (const ep of episodes) {
        for (const fId of ep.factIds) {
            factEpisodeMeta.set(fId, {
                episodeId: ep.id,
                episodeTitle: ep.title,
                floorStart: ep.floorStart,
                floorEnd: ep.floorEnd
            });
        }
        // 只对包含 >= 2 条事实且跨越 >= 2 个不同 eventId 的事件段启用段级上下文协同，
        // 绝不把同一事件里的近义重复事实打包互相抬分（以免破坏 MMR 去重）
        if (ep.factIds.length < 2) continue;
        const distinctEventIds = new Set();
        for (const fId of ep.factIds) {
            const evId = visible?.get(fId)?.fact?.eventId || fId;
            distinctEventIds.add(evId);
        }
        if (distinctEventIds.size < 2) continue;

        let overlap = 0;
        for (const [term, weight] of weightedTerms) {
            if (ep.termSet.has(term)) overlap += rarityFn(term) * weight;
        }
        const epLex = overlap / (1 + overlap);

        let epVec = epLex;
        if (queryVec && ep.centroidVec && embedder && ep.centroidVec.length === queryVec.length) {
            epVec = Math.max(0, embedder.cosineSimilarity(queryVec, ep.centroidVec));
        }

        let maxMemberScore = 0;
        let maxSalience = 0;
        let maxMemberDirect = 0;
        let anchorFactId = null;
        let anchorEventId = null;
        for (const fId of ep.factIds) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            const dRel = Math.max(cand.scoreBreakdown?.vector || 0, cand.scoreBreakdown?.lexical || 0);
            if (cand.score > maxMemberScore) {
                maxMemberScore = cand.score;
            }
            if (dRel > maxMemberDirect) {
                maxMemberDirect = dRel;
                anchorFactId = fId;
                anchorEventId = visible?.get(fId)?.fact?.eventId || fId;
            }
            const sal = cand.scoreBreakdown?.salience || 0;
            if (sal > maxSalience) maxSalience = sal;
        }

        // 必须段内存在真实强命中锚点事实，才允许该段进入 Top-2 协同提权
        if (maxMemberDirect < 0.48) continue;

        const anchorScore = anchorFactId ? (candidateMap.get(anchorFactId)?.score || 0) : maxMemberScore;
        const epScore = 0.35 * epVec + 0.30 * epLex + 0.30 * maxMemberScore + 0.05 * maxSalience;
        scoredEps.push({ ep, epScore, epLex, epVec, maxMemberScore, anchorScore, maxMemberDirect, anchorFactId, anchorEventId });
    }

    scoredEps.sort((a, b) => b.epScore - a.epScore || a.ep.floorStart - b.ep.floorStart);
    const selectedEpisodes = scoredEps.slice(0, topEpisodes);
    const memberBoosts = new Map();

    for (let rank = 0; rank < selectedEpisodes.length; rank++) {
        const { ep, epScore, anchorEventId, anchorScore } = selectedEpisodes[rank];
        const rankDecay = rank === 0 ? 1.0 : 0.72;
        // 仅对与段锚点不同 eventId 的高重要度补充事实提权，每段最多提权 2 条（且互不同 eventId），避免杂鱼刷屏
        const companions = [];
        for (const fId of ep.factIds) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            const evId = visible?.get(fId)?.fact?.eventId || fId;
            if (evId === anchorEventId) continue;
            const sal = cand.scoreBreakdown?.salience ?? 0.5;
            const dRel = Math.max(cand.scoreBreakdown?.vector || 0, cand.scoreBreakdown?.lexical || 0);
            // 仅提权段内高重要度核心事实（如亲历秘密/关键结论）或本身已有相关度支撑的同段事实
            if (sal < 0.58 && dRel < 0.25) continue;
            companions.push({ fId, evId, sal, dRel, priority: sal * 0.65 + dRel * 0.35 });
        }
        companions.sort((a, b) => b.priority - a.priority || (a.fId < b.fId ? -1 : a.fId > b.fId ? 1 : 0));

        const boostedEvents = new Set();
        let boostedCount = 0;
        for (const comp of companions) {
            if (boostedCount >= 2) break;
            if (boostedEvents.has(comp.evId)) continue;
            boostedEvents.add(comp.evId);
            const cand = candidateMap.get(comp.fId);
            const rawBoost = 0.30 * epScore * rankDecay * (0.45 + 0.55 * comp.sal);
            // Codex #13 修复：补充事实的最终分绝不超过触发该段的直接查询锚点（anchorFactId）自身得分
            const maxAllowedBoost = Math.max(0, (anchorScore - 0.005) - (cand?.score || 0));
            const boost = Math.min(rawBoost, maxAllowedBoost);
            if (boost <= 0) continue;
            const prev = memberBoosts.get(comp.fId) || 0;
            if (boost > prev) memberBoosts.set(comp.fId, boost);
            boostedCount++;
        }
    }

    return { selectedEpisodes, memberBoosts, factEpisodeMeta };
}
