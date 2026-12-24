import { buildNpcEpisodes, computeNarrativeArcPRF, scoreNpcEpisodes, selectWithMMR } from './recall_signals.js';
import { parseStoryDayKey } from './graph_primitives.js';
import { containsLabel, rankEvidencePaths, retainFocusedPath } from './recall_paths.js';
import { rankCharacterEvidence } from './recall_character.js';
import { redundantEvidence } from './memory_equivalence.js';

// In a broad recap, a burst of similarly labelled details from one
// event should not always lead. Promote one comparably relevant independent
// account, retaining the original lead and the same bounded MMR pool.
function overviewLead(pool, query, visible, selfNames) {
    if (pool.length < 4 || !/(?:全部|所有|梳理|汇总|整理|全貌|复盘|来龙去脉|总体|综述|recap|overview|summari[zs]e)/iu.test(query)) return 0;
    const top = pool[0], event = visible.get(top.factId)?.fact?.eventId;
    if (!event || !top.score || top.scoreBreakdown?.focusedPath) return 0;
    const labels = [...new Set(top.entities.slice(0,32).map(e=>e.toLowerCase()))]
        .filter(e=>e.length >= 2 && !selfNames.has(e) && containsLabel(query,e));
    const anchors = labels.filter(e=>!labels.some(other=>other!==e && other.includes(e)));
    if (anchors.length < 2) return 0;
    const matches = pool.slice(0,32).filter(c=>c.score >= top.score * .80 &&
        anchors.filter(e=>containsLabel(c.effectiveText.toLowerCase(),e)).length >= 2);
    const relevant = matches.filter(c=>c.score >= top.score * .85);
    if (relevant.filter(c=>visible.get(c.factId)?.fact?.eventId === event).length < 3) return 0;
    const independent = relevant.find(c => {
        const source = visible.get(c.factId);
        return source?.fact?.eventId && source.fact.eventId !== event && !source.edge.distortedContent &&
            ['ACTOR','WITNESS'].includes(c.sourceType);
    });
    if (!independent) return 0;
    // Carry only a boolean to the budget step. The anchors themselves belong
    // to this recipient and should not be compared across scene participants.
    for (const candidate of matches) candidate.scoreBreakdown.overviewMatch = true;
    independent.scoreBreakdown.overviewLead = true;
    return pool.indexOf(independent);
}

// A retrospective question about an outcome can match the lead-in more
// literally than the discovery. Break a near tie only on an existing
// episode link from this speaker, keeping the setup for context.
function outcomeLead(pool,query) {
    const focus=query.trim().split('\n').at(-1);
    if (pool.length<2 || !/当年|当时|当初|那晚|那次|后来|最终|最后|当晚|当日|那天|往事|曾经/u.test(focus) ||
        !/查出|查明|揭开|揭晓|结果|真相|结论|发现了什么|究竟|到底|幕后|真凶/u.test(focus) ||
        /最先|最早|开头|起初|最初|第一次/u.test(focus)) return 0;
    const lead=pool[0];
    const resolved=text=>/确认|证实|查明|查出|揭晓|揭开|弄清|破获|真相是|原来是|最终发现|查清/.test(text) &&
        !/没|未|猜|据说|或许|怀疑|假如|如果|以为|可能|并非|似乎|听说|传闻|[?？]/.test(text);
    if (!lead.score || resolved(lead.effectiveText)) return 0;
    const matches=pool.slice(1,5).filter(c=>{
        const path=c.scoreBreakdown;
        return path?.pathKind==='episode' && path.pathOrigin===lead.factId &&
            c.score>=lead.score*.93 && c.messageId>lead.messageId && c.messageId-lead.messageId<=3 &&
            path.pathTerm && containsLabel(focus,path.pathTerm) && resolved(c.effectiveText);
    });
    return matches.length===1 ? pool.indexOf(matches[0]) : 0;
}

export function selectRecallSeeds(view, evidence, vector, local, fused) {
    const { graph, queryText, currentMsgId, topK, visibleFullFloors, hiddenFloorCeiling, fallbackToVisible, resolvedNpc, rOpts } = view;
    const { visible, byTerm, supersededIds, querySignals, weightedTerms, topicQuery } = evidence;
    const { space } = vector;
    const { candidateMap, selfNames, isTemporalRetrospective, rarity, queryConcepts } = local;
    const { queryVec, vectorComparisons, dimensionMismatch, effectiveIsChitchat } = fused;
    // 阶段 3 - ⑤ 角色视角事件段两阶段召回（仅在当前角色可见事实 > 400 时启用，同时保留全局直接路径兜底）
    const rankSpace = vectorComparisons && !dimensionMismatch ? space : '';
    if (rOpts.episodes && visible.size > 400) {
        let maxVisibleFloor = -1;
        for (const entry of visible.values()) {
            const fl = Number(entry?.fact?.messageId);
            if (Number.isFinite(fl) && fl > maxVisibleFloor) maxVisibleFloor = fl;
        }
        const epCacheKey = `${resolvedNpc}|${visible.size}|${supersededIds.size}|${maxVisibleFloor}|${graph.factSeq}|${graph.graphVersion}|${rankSpace}`;
        let episodes = graph._episodeCache.get(epCacheKey);
        if (!episodes) {
            episodes = buildNpcEpisodes({
                visible,
                supersededIds,
                selfNames,
                embedder: graph.embedder,
                space:rankSpace,
                parseStoryDayKeyFn: parseStoryDayKey
            });
            graph._episodeCache.set(epCacheKey, episodes);
            if (graph._episodeCache.size > 16) {
                const oldestKey = graph._episodeCache.keys().next().value;
                graph._episodeCache.delete(oldestKey);
            }
        }

        const { memberBoosts, factEpisodeMeta } = scoreNpcEpisodes({
            episodes,
            candidateMap,
            visible,
            weightedTerms,
            rarityFn: rarity,
            queryVec,
            embedder: graph.embedder,
            topEpisodes: 2
        });

        // 给已选事件段成员施加协同增益，同时将段元数据挂在候选上供 episodeHeaders 呈现
        for (const [fId, meta] of factEpisodeMeta) {
            const cand = candidateMap.get(fId);
            if (!cand) continue;
            cand.episodeId = meta.episodeId;
            cand.episodeTitle = meta.episodeTitle;
        }
        for (const [fId, boost] of memberBoosts) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            cand.score += boost;
            if (cand.scoreBreakdown) {
                cand.scoreBreakdown.episodeBoost = Math.round(boost * 1000) / 1000;
                cand.scoreBreakdown.fromEpisode = true;
            }
        }
    }

    // P1 #8: 叙事弧线伪相关反馈（Pre-MMR PRF），在 MMR 之前柔和提升稀有桥接与 ±3 楼跨事件近邻
    if (!effectiveIsChitchat && !querySignals.isAnaphora && visible.size >= 8) {
        const prfBoosts = computeNarrativeArcPRF({
            candidateMap,
            visible,
            byTerm,
            rarityFn: rarity,
            selfNames,
            queryConcepts,
            usedVector: vectorComparisons > 0
        });
        for (const [fId, boost] of prfBoosts) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            cand.score += boost;
            if (cand.scoreBreakdown) {
                cand.scoreBreakdown.prfBoost = Math.round(boost * 1000) / 1000;
            }
        }
    }

    if (!effectiveIsChitchat) rankCharacterEvidence(view,evidence,candidateMap);
    const focusedPath = rankEvidencePaths({ query: topicQuery, visible, candidateMap, selfNames, options: rOpts });
    const ranked = Array.from(candidateMap.values())
        .filter(c => !c.isSupersededInNpcMind)
        .sort((a, b) => b.score - a.score || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0));

    const redundant = rOpts.mmr ? redundantEvidence(ranked, visible, graph.knowledgeEdges) : new Set();
    let activePoolSorted = redundant.size ? ranked.filter(c => !redundant.has(c.factId)) : ranked;

    // P0 #2 + Codex #3/#5/#6: 闲聊识别与零命中静默门控
    // - 纯闲聊轮：仅放行当前轮学词豁免与显式置顶 isCore，彻底消除闲聊噪音；
    // - 非闲聊轮：仅当该角色可见库中无任何一条事实达到直接相关门槛（彻底离题/无匹配）时静默回退至 core/当前轮学词，
    //   若有直接命中则保留完整排序池以兼容 v2.3.2 的近楼豁免（subtle/secret/open/rumor）、Recent Hidden Spine 与路径填充。
    const hasNonEmptyQuery = typeof queryText === 'string' && queryText.trim().length > 0;
    const passesDirectRelevanceGate = (c) => {
        if (c.isCore) return true;
        const b = c.scoreBreakdown || {};
        if (b.focusedPath || b.identityBoost || b.reunionBoost || b.learnedTriggerHit || (b.turnBoost || 0) > 0 || (b.referenceBoost || 0) > 0 ||
            (b.threadBoost || 0) > 0 || (b.anchorBoost || 0) > 0 || (b.pathBoost || 0) > 0 ||
            (b.episodeBoost || 0) > 0 || (b.timeBoost || 0) > 0) return true;
        const vEntry = visible.get(c.factId);
        const lexRel = (b.topicLexical || 0) > 0 ? b.topicLexical : (b.lexical || 0);
        const vecRel = (vectorComparisons > 0 && b.hasRealVector === true) ? Math.max(0, b.vector || 0) : 0;
        const conceptRel = b.concept || 0;
        const isHighPriorityOpen = Boolean(
            vEntry && !vEntry.edge?.distortedContent &&
            vEntry.fact?.narrative?.status === 'open' &&
            (vEntry.fact.narrative.importance || 0) >= 3 &&
            Math.max(lexRel, vecRel, conceptRel * 0.5) >= 0.08
        );
        if (isHighPriorityOpen) return true;
        if (conceptRel >= 0.35) return true;
        return vectorComparisons > 0
            ? (lexRel >= 0.10 || vecRel >= 0.24)
            : (lexRel >= 0.12);
    };
    if (hasNonEmptyQuery && visible.size > 6) {
        if (effectiveIsChitchat) {
            activePoolSorted = activePoolSorted.filter(c => Boolean(c.scoreBreakdown?.currentTurnLearnedTriggerHit || c.isCore));
        } else if (!querySignals.isAnaphora) {
            const hasAnyDirectHit = activePoolSorted.some(c => !c.isCore && passesDirectRelevanceGate(c));
            if (!hasAnyDirectHit) {
                activePoolSorted = activePoolSorted.filter(c => Boolean(c.isCore || c.scoreBreakdown?.currentTurnLearnedTriggerHit));
            }
        }
    }

    const isVisibleFloorExempt = (cand) => {
        if (!cand) return false;
        if (cand.isCore) return true;
        const entry = visible.get(cand.factId);
        const fact = entry?.fact;
        const edge = entry?.edge;
        if (!fact || !edge) return false;
        if (fact.isSecret || fact.subtle || fact.narrative?.status === 'open' || entry.thread) return true;
        if (edge.distortedContent || edge.conflictRumor) return true;
        if (edge.sourceType === 'INFERRED' || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'HEARSAY') return true;
        return false;
    };

    const rawVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
    const strictlyNonVisible = rawVisibleFilter
        ? activePoolSorted.filter(c => !visibleFullFloors.has(c.messageId))
        : activePoolSorted;
    const hasVisibleFilter = rawVisibleFilter && (!fallbackToVisible || strictlyNonVisible.length > 0);
    const nonVisibleCandidates = hasVisibleFilter
        ? activePoolSorted.filter(c => !visibleFullFloors.has(c.messageId) || isVisibleFloorExempt(c))
        : activePoolSorted;
    const visibleCandidates = hasVisibleFilter
        ? activePoolSorted.filter(c => visibleFullFloors.has(c.messageId) && !isVisibleFloorExempt(c))
        : [];
    const visibleBridgeSeeds = visibleCandidates.slice(0, 3);
    const visibleBridgeIds = new Set(visibleBridgeSeeds.map(s => s.factId));
    const corePool = activePoolSorted.filter(c => c.isCore);
    const coreFacts = corePool
        .slice()
        .sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.score - a.score))
        .slice(0, 4);

    let latestHiddenFloor = -Infinity;
    if (hasVisibleFilter) {
        for (const c of nonVisibleCandidates) {
            if (Number.isFinite(c.messageId) && c.messageId > latestHiddenFloor) {
                latestHiddenFloor = c.messageId;
            }
        }
    } else if (Number.isInteger(hiddenFloorCeiling)) {
        for (const c of activePoolSorted) {
            if (Number.isFinite(c.messageId) && c.messageId <= hiddenFloorCeiling && c.messageId > latestHiddenFloor) {
                latestHiddenFloor = c.messageId;
            }
        }
    }

    const seedPool = hasVisibleFilter ? nonVisibleCandidates : activePoolSorted;

    // 阶段 1 - ② MMR 多样性去重选取（时间回溯意图下适当放宽 lambda 保留同线关键节点）
    let sortedSeeds = rOpts.mmr
        ? selectWithMMR(seedPool, {
            leadIndex: overviewLead(seedPool, topicQuery, visible, selfNames) || outcomeLead(seedPool,topicQuery),
            topK,
            visible,
            embedder: graph.embedder,
            space: rankSpace,
            ...(isTemporalRetrospective ? { lambda: 0.78 } : {})
        })
        : seedPool.slice(0, topK);
    if (!effectiveIsChitchat) retainFocusedPath(sortedSeeds, seedPool, focusedPath);

    if (rOpts.mmr) {
        for (const s of sortedSeeds) {
            if (s.scoreBreakdown) s.scoreBreakdown.mmrSelected = true;
        }
    }
    return { redundant, activePoolSorted, hasNonEmptyQuery, passesDirectRelevanceGate, isVisibleFloorExempt,
        hasVisibleFilter, nonVisibleCandidates, visibleCandidates, visibleBridgeSeeds,
        visibleBridgeIds, coreFacts, latestHiddenFloor, seedPool, sortedSeeds };
}
