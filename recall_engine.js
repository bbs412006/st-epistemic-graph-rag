// Retrieve only authorized facts, then combine lexical and semantic evidence.
import { RECALL_V2_WEIGHTS, buildNpcEpisodes, buildRecallQuerySignals, buildRecallStrengthIndex, buildSelfNameSet, computeRoleSalience, deriveSecondOrderAwareness, detectAnaphoraQuery, normalizeRecallV2Options, scoreNpcEpisodes, selectWithMMR } from './recall_signals.js';
import { visibleLexicon } from './recall_lexicon.js';
import { parseStoryDayKey, validEmbedding, words } from './graph_primitives.js';
import { containsLabel, rankEvidencePaths, retainFocusedPath } from './recall_paths.js';
import { wakeNpcThreads } from './narrative_threads.js';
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
    const relevant = pool.slice(0,32).filter(c=>c.score >= top.score * .85 &&
        anchors.filter(e=>containsLabel(c.effectiveText.toLowerCase(),e)).length >= 2);
    if (relevant.filter(c=>visible.get(c.factId)?.fact?.eventId === event).length < 3) return 0;
    const independent = relevant.find(c => {
        const source = visible.get(c.factId);
        return source?.fact?.eventId && source.fact.eventId !== event && !source.edge.distortedContent &&
            ['ACTOR','WITNESS'].includes(c.sourceType);
    });
    if (!independent) return 0;
    independent.scoreBreakdown.overviewLead = true;
    return pool.indexOf(independent);
}

/**
 * 核心：受角色知情边界严格限制的混合 GraphRAG 检索（含 2-Hop 与失真边向量）
 */
export async function retrieveContextForNpc(graph, { npcId, queryText = '', currentMsgId, topK = 8, queryContext = null, recallOptions = null, outMeta = null, visibleFullFloors = null, hiddenFloorCeiling = null, fallbackToVisible = true }) {
    topK = Math.max(1, Math.min(24, Math.trunc(Number(topK)) || 8));
    const presentList = Array.isArray(queryContext?.presentNpcs) ? [...queryContext.presentNpcs] : [];
    const resolvedNpc = graph.resolveNpcId(npcId);
    if (!resolvedNpc || graph.archivedNpcs.has(resolvedNpc)) {
        if (outMeta && typeof outMeta === 'object') {
            Object.assign(outMeta, { npcId: resolvedNpc || '', visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [] });
        }
        return { activeFacts: [], historicalFacts: [] };
    }
    const npcEdges = graph.knowledgeEdges.get(resolvedNpc);
    if (!npcEdges || npcEdges.size === 0) {
        if (outMeta && typeof outMeta === 'object') {
            Object.assign(outMeta, { npcId: resolvedNpc, visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [] });
        }
        return { activeFacts: [], historicalFacts: [] };
    }

    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);
    const visible = new Map();
    const byTerm = new Map();
    const query = queryText.toLowerCase();

    // 仅收集当前角色可见词典，防止未获知实体的词频/分词影响已知子图排序
    const visibleDictTerms = [];
    for (const npc of graph.npcs.values()) {
        if (npc.id) visibleDictTerms.push(npc.id);
        if (npc.name) visibleDictTerms.push(npc.name);
        if (Array.isArray(npc.aliases)) visibleDictTerms.push(...npc.aliases);
    }
    for (const factId of npcEdges.keys()) {
        const fact = graph.facts.get(factId);
        const edge = graph._evidenceAt(resolvedNpc, factId, currentMsgId ?? Infinity);
        if (!edge) continue;
        visible.set(factId, { fact, edge });
        if (!edge.distortedContent) {
            if (Array.isArray(fact.entities)) visibleDictTerms.push(...fact.entities);
            if (Array.isArray(fact.keywords)) visibleDictTerms.push(...fact.keywords);
        }
        if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
            visibleDictTerms.push(...edge.learnedTriggers);
        }
    }

    // Thousands of visible facts can share the same cast, location and keywords.
    // Deduplicate before walking the trie, keeping the dictionary local to this role.
    const lexicon=visibleLexicon(npcEdges,visibleDictTerms);
    const dictionary=lexicon.dictionary;
    const queryTerms = words(query, dictionary);

    for (const [factId, { fact, edge }] of visible) {
        const text = edge.distortedContent || fact.content;
        // Tokenization depends on the NPC's visible dictionary. Never reuse
        // a global fact cache populated under another NPC's knowledge.
        const terms = lexicon.read(fact,text);

        if (edge.conflictRumor?.distortedContent) {
            for (const ct of words(edge.conflictRumor.distortedContent, dictionary)) {
                terms.add(ct);
            }
        }

        const entities = [];
        if (!edge.distortedContent) {
            const literal = text.toLowerCase();
            const namedEntities = new Set(fact.entities || []);
            for (const label of new Set([...namedEntities, ...(fact.keywords || [])])) {
                if (typeof label !== 'string') continue;
                const term = label.trim().toLowerCase();
                if (!term || (!fact.authorTags && !containsLabel(literal, term))) continue;
                terms.add(term);
                if (containsLabel(query, term)) queryTerms.add(term);
                if (namedEntities.has(label)) entities.push(label);
            }
        }
        if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
            for (const lt of edge.learnedTriggers) {
                const cleanLt = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
                if (!cleanLt) continue;
                terms.add(cleanLt);
                if (query.includes(cleanLt)) queryTerms.add(cleanLt);
            }
        }
        visible.set(factId, { fact, edge, text, terms, entities });
        for (const term of terms) {
            const bucket = byTerm.get(term);
            if (bucket) bucket.push(factId);
            else byTerm.set(term, [factId]);
        }
    }

    // 先判定角色视角下已被新事实覆盖的旧事实，供查询扩展与后续打分共用
    // P1 修复：若角色对新事实仅拿到部分披露/失真转述，需验证可见文本确实传达了状态变更才退化旧认知
    const supersededIds = new Set();
    for (const [factId, { fact }] of visible) {
        if (!fact.supersededBy) continue;
        let curr = fact;
        const visited = new Set([fact.id]);
        while (curr && curr.supersededBy && !visited.has(curr.supersededBy)) {
            visited.add(curr.supersededBy);
            const nextVisible = visible.get(curr.supersededBy);
            if (nextVisible && graph._doesVisibleEdgeConveyStateSupersession(fact, nextVisible)) {
                supersededIds.add(factId);
                break;
            }
            curr = graph.facts.get(curr.supersededBy);
        }
    }

    const turn = (queryContext?.turnText ?? query.trim().split('\n').at(-1)).toLowerCase();
    wakeNpcThreads(graph, resolvedNpc, visible, {
        floor: currentMsgId, query: turn, anaphora: detectAnaphoraQuery(turn), supersededIds
    });
    // 阶段 1 - ① 场景查询扩展（严格限定在当前角色可见子图内）
    const querySignals = buildRecallQuerySignals({
        graph: graph,
        resolvedNpc,
        queryText,
        baseQueryTerms: queryTerms,
        currentMsgId,
        visible,
        byTerm,
        dictionary,
        tokenizeFn: words,
        supersededIds,
        queryContext,
        enabled: rOpts.queryExpansion
    });
    const weightedTerms = querySignals.weightedTerms;
    const topicQuery = querySignals.focusText?.toLowerCase() || query;

    const provider = graph.embedder;
    const space = provider?.spaceId, revision = provider?.revision;
    const versionBeforeVector=graph.graphVersion;
    const canRankByVector = !recallOptions?.skipQueryVector && space && Array.from(visible.values()).some(({ fact, edge }) =>
        edge.distortedContent
            ? (edge.distortedEmbedding && edge.distortedEmbeddingSpace === space)
            : (fact.embedding && fact.embeddingSpace === space)
    );
    // Start the transport before lexical scoring. A scene queues all its
    // queries in this tick, then runs the same local pass for each view.
    const pendingVector = !canRankByVector ? null : typeof recallOptions?.queryVector === 'function'
        ? recallOptions.queryVector(provider,querySignals.vectorQueryText,()=>
            graph.embedder===provider && graph.graphVersion===versionBeforeVector && graph.knowledgeEdges.get(resolvedNpc)===npcEdges)
        : provider.embedText(querySignals.vectorQueryText);
    // Let the provider start fetch, not just queue its abort guard.
    if (pendingVector?.dispatched) await pendingVector.dispatched;
    const vectorRows = [];
    const candidateMap = new Map();

    // 阶段 2 - ③ 记忆强度索引（仅看 <= currentMsgId 且 >= 当前认知边 learnedAtMsg 的历史提及）+ ④ 自指名字集
    const strengthIndex = rOpts.strength
        ? buildRecallStrengthIndex(graph.recallLog, resolvedNpc, currentMsgId, 300, npcEdges)
        : null;
    const selfNames = buildSelfNameSet(graph, resolvedNpc);
    const selfNameTokens = new Set(selfNames);
    for (const sn of selfNames) {
        for (const piece of words(sn, null)) selfNameTokens.add(piece);
    }
    const NON_TOPIC_TOKENS = new Set([
        '我', '你', '他', '她', '它', '们', '这', '那', '里', '上', '下', '中',
        '一', '个', '不', '也', '很', '再', '又', '还', '才', '说', '问', '看', '去', '来', '做', '有', '没'
    ]);

    // 动态组装权重：同时开启 strength & salience 时启用 v2 权重；单项关闭时平滑退回，全关则严格等于 v1
    const wSalience = rOpts.salience ? RECALL_V2_WEIGHTS.v2.salience : 0;
    const wStrength = rOpts.strength ? RECALL_V2_WEIGHTS.v2.strength : 0;
    const extraUsed = wSalience + wStrength;
    const baseScale = extraUsed > 0 ? (1 - extraUsed) / 1.0 : 1.0;
    const wVector = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.vector : RECALL_V2_WEIGHTS.v1.vector * baseScale;
    const wLexical = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.lexical : RECALL_V2_WEIGHTS.v1.lexical * baseScale;
    const wRecency = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.recency : RECALL_V2_WEIGHTS.v1.recency * baseScale;

    const rarity = term => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
    function combine(similarity, lexicalScore, base, salience, multiplier, adjustment) {
        const directRel=Math.max(0,similarity,lexicalScore);
        const gate=.25+.75*Math.min(1,directRel/.25);
        return Math.max(0,(wVector*similarity + base + salience*gate)*multiplier + adjustment);
    }
    for (const [factId, { fact, edge, text, terms, entities, thread }] of visible) {
        const isSupersededInNpcMind = supersededIds.has(factId);

        let overlap = 0;
        let topicOverlap = 0;
        for (const term of terms) {
            const weight = weightedTerms.get(term);
            if (weight) {
                const contrib = rarity(term) * weight;
                overlap += contrib;
                if (!selfNameTokens.has(term) && !NON_TOPIC_TOKENS.has(term)) topicOverlap += contrib;
            }
        }
        const lexicalScore = overlap / (1 + overlap);
        const topicLexicalScore = topicOverlap / (1 + topicOverlap);

        const rawAge = Math.max(0, (currentMsgId ?? 0) - (edge.learnedAtMsg || 0));
        const stInfo = strengthIndex?.get(factId) || null;
        const rawStrength = stInfo ? stInfo.rawStrength : 0;
        const strengthNorm = stInfo ? stInfo.strengthNorm : 0;
        const effectiveAge = rOpts.strength ? (rawAge / (1 + rawStrength)) : rawAge;
        const recencyScore = 1 / (1 + 0.004 * effectiveAge);

        const salienceScore = rOpts.salience
            ? computeRoleSalience({ fact, edge, visibleText: text, selfNames, thread })
            : 0;

        const statusMultiplier = isSupersededInNpcMind ? 0.35 : 1.0;
        const priority = thread ? 0.05 * thread.importance : 0;
        const noisePenalty = Math.min(0.18, (Number(edge.noiseCount) || 0) * 0.045);
        const learnedTriggerHit = Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.some(lt => {
            const l = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
            return Boolean(l && (containsLabel(topicQuery, l) || (!querySignals.focusText && weightedTerms.has(l))));
        });
        const feedbackBoost = learnedTriggerHit ? 0.12 : 0;
        const turnBoost = querySignals.turnBoost?.get(factId) || 0;
        const referenceBoost = querySignals.referenceBoost?.get(factId) || 0;
        const base=wLexical * lexicalScore + wRecency * recencyScore + turnBoost + referenceBoost;
        const salience=wSalience * salienceScore + wStrength * strengthNorm;
        const adjustment=priority * statusMultiplier + feedbackBoost * statusMultiplier - noisePenalty;
        const finalScore=combine(lexicalScore,lexicalScore,base,salience,statusMultiplier,adjustment);
        candidateMap.set(factId, {
            factId,
            shortId: fact.shortId || factId,
            messageId: fact.messageId,
            orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
            effectiveText: text,
            entities,
            timestamp: edge.distortedContent ? `第${edge.learnedAtMsg}楼获知` : fact.timestamp,
            learnedAtMsg: edge.learnedAtMsg,
            sourceType: edge.sourceType,
            sourceNpc: edge.sourceNpc,
            confidence: edge.confidence,
            ...(edge.conflictRumor && { conflictRumor: edge.conflictRumor }),
            isCore: Boolean(fact.isCore),
            isSupersededInNpcMind,
            globallyOutdatedButNpcUnaware: Boolean(fact.supersededBy && !isSupersededInNpcMind),
            isHopExpanded: false,
            viaEntity: null,
            score: finalScore,
            scoreBreakdown: {
                lexical: Math.round(lexicalScore * 1000) / 1000,
                topicLexical: Math.round(topicLexicalScore * 1000) / 1000,
                recency: Math.round(recencyScore * 1000) / 1000,
                salience: Math.round(salienceScore * 1000) / 1000,
                ...(thread && { threadStatus: thread.status, threadBoost: priority }),
                strength: Math.round(strengthNorm * 1000) / 1000,
                mentionCount: stInfo ? stInfo.mentionCount : 0,
                episodeBoost: 0,
                expanded: querySignals.expandedTerms.length > 0,
                isAnaphora: querySignals.isAnaphora,
                ...(turnBoost && { turnBoost }),
                ...(referenceBoost && { referenceBoost: Math.round(referenceBoost * 1000) / 1000 }),
                ...(learnedTriggerHit ? { learnedTriggerHit: true } : {}),
                ...(noisePenalty > 0 ? { noisePenalty: Math.round(noisePenalty * 1000) / 1000 } : {})
            }
        });
        if (canRankByVector) {
            const stored = edge.distortedContent
                ? (edge.distortedEmbeddingSpace === space && edge.distortedEmbedding)
                : (fact.embeddingSpace === space && fact.embedding);
            if (stored) vectorRows.push({candidate:candidateMap.get(factId),stored,lexicalScore,base,salience,statusMultiplier,adjustment});
        }
    }
    const rawVector=canRankByVector ? await pendingVector : null;
    // A pending vector lookup may outlive a correction, deletion or grant.
    // Re-read permissions once, locally, without another paid lookup.
    if (canRankByVector && (graph.graphVersion!==versionBeforeVector || graph.knowledgeEdges.get(resolvedNpc)!==npcEdges)) {
        return retrieveContextForNpc(graph,{npcId,queryText,currentMsgId,topK,queryContext,outMeta,
            recallOptions:{...(recallOptions ?? graph.recallOptions),skipQueryVector:true},
            visibleFullFloors,hiddenFloorCeiling,fallbackToVisible});
    }
    const queryVec = rawVector && graph.embedder === provider && space === provider.spaceId &&
        provider.revision === revision && validEmbedding(rawVector,provider.dimension) ? rawVector : null;
    let vectorComparisons = 0, dimensionMismatch = false;

    if (queryVec) for (const row of vectorRows) {
        if (row.stored.length!==queryVec.length) { dimensionMismatch=true; continue; }
        const score=provider.cosineSimilarity(queryVec,row.stored);
        if (!Number.isFinite(score)) continue;
        row.candidate.score=combine(score,row.lexicalScore,row.base,row.salience,row.statusMultiplier,row.adjustment);
        row.candidate.scoreBreakdown.vector=Math.round(score*1000)/1000;
        vectorComparisons++;
    }

    // 阶段 3 - ⑤ 角色视角事件段两阶段召回（仅在当前角色可见事实 > 400 时启用，同时保留全局直接路径兜底）
    const rankSpace = vectorComparisons && !dimensionMismatch ? space : '';
    if (rOpts.episodes && visible.size > 400) {
        const epCacheKey = `${resolvedNpc}|${visible.size}|${graph.factSeq}|${graph.graphVersion}|${rankSpace}|${currentMsgId ?? 'inf'}`;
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

    const focusedPath = rankEvidencePaths({ query: topicQuery, visible, candidateMap, selfNames, options: rOpts });
    const ranked = Array.from(candidateMap.values())
        .filter(c => !c.isSupersededInNpcMind)
        .sort((a, b) => b.score - a.score || a.factId.localeCompare(b.factId));

    const redundant = rOpts.mmr ? redundantEvidence(ranked, visible, graph.knowledgeEdges) : new Set();
    const activePoolSorted = redundant.size ? ranked.filter(c => !redundant.has(c.factId)) : ranked;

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

    // 阶段 1 - ② MMR 多样性去重选取（候选池 = Top-3 事件段内增益事实 ∪ 全局直接 Top-3K）
    const sortedSeeds = rOpts.mmr
        ? selectWithMMR(seedPool, {
            leadIndex: overviewLead(seedPool, topicQuery, visible, selfNames),
            topK,
            visible,
            embedder: graph.embedder,
            space:rankSpace
        })
        : seedPool.slice(0, topK);
    retainFocusedPath(sortedSeeds, seedPool, focusedPath);

    if (rOpts.mmr) {
        for (const s of sortedSeeds) {
            if (s.scoreBreakdown) s.scoreBreakdown.mmrSelected = true;
        }
    }

    // 近期隐藏主线保底（Recent Hidden Spine）：长聊天存在大量已隐藏历史时，防止中近期主线全部被远古/高频词挤出
    const spineCandidatePool = hasVisibleFilter
        ? nonVisibleCandidates
        : (Number.isInteger(hiddenFloorCeiling) ? activePoolSorted.filter(c => c.messageId <= hiddenFloorCeiling) : []);
    const spineQuota = (latestHiddenFloor >= 20 && spineCandidatePool.length > topK)
        ? Math.min(2, Math.floor(topK / 3))
        : 0;
    if (spineQuota > 0 && sortedSeeds.length > 3) {
        const spineWindowMin = latestHiddenFloor - 22;
        const inWindowCount = sortedSeeds.filter(c => c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor).length;
        const neededSpine = spineQuota - inWindowCount;
        if (neededSpine > 0) {
            const seedIdSet = new Set(sortedSeeds.map(s => s.factId));
            const spinePool = spineCandidatePool
                .filter(c => !seedIdSet.has(c.factId) && c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor)
                .map(c => ({
                    cand: c,
                    spineScore: (c.score || 0) + (c.messageId / Math.max(1, latestHiddenFloor)) * 0.08
                }))
                .sort((a, b) => b.spineScore - a.spineScore)
                .slice(0, neededSpine);
            let replaceIdx = sortedSeeds.length - 1;
            for (const { cand } of spinePool) {
                while (
                    replaceIdx >= 3 && (
                        (sortedSeeds[replaceIdx].messageId >= spineWindowMin && sortedSeeds[replaceIdx].messageId <= latestHiddenFloor) ||
                        Boolean(sortedSeeds[replaceIdx].scoreBreakdown?.focusedPath)
                    )
                ) {
                    replaceIdx--;
                }
                if (replaceIdx >= 3) {
                    sortedSeeds[replaceIdx] = { ...cand, isRecentSpine: true };
                    replaceIdx--;
                }
            }
        }
    }

    const selectedIds = new Set(sortedSeeds.map(s => s.factId));
    const activeFacts = [...sortedSeeds];
    for (const cf of coreFacts) {
        if (!selectedIds.has(cf.factId)) {
            selectedIds.add(cf.factId);
            activeFacts.push(cf);
        }
    }

    // Rank paths before expanding them; aggregate independent evidence and
    // never traverse superseded or invisible facts.
    const neighbors = new Map();
    const npcLower = resolvedNpc.toLowerCase();
    const addPath = (id, term, hop, weight, origin) => {
        const candidate = candidateMap.get(id);
        if (!candidate || selectedIds.has(id) || redundant.has(id) || candidate.isSupersededInNpcMind || weight <= 0) return;
        if (hasVisibleFilter && visibleFullFloors.has(candidate.messageId) && !isVisibleFloorExempt(candidate)) return;
        if (!neighbors.has(id)) neighbors.set(id, { paths: new Map(), hop, fromVisibleBridge: false });
        const entry = neighbors.get(id);
        entry.hop = Math.min(entry.hop, hop);
        if (visibleBridgeIds.has(origin)) entry.fromVisibleBridge = true;
        const key = JSON.stringify([origin, term, hop]);
        const old = entry.paths.get(key);
        if (!old || old.weight < weight) entry.paths.set(key, { term, weight });
    };
    const allowedTerm = term => {
        const linked = byTerm.get(term);
        return term && term !== npcLower && linked?.length >= 2 &&
            !(visible.size >= 6 && linked.length * 2 > visible.size);
    };
    const hop1SeedMap = new Map();
    for (const seed of sortedSeeds.slice(0, 3)) hop1SeedMap.set(seed.factId, seed);
    for (const seed of visibleBridgeSeeds) {
        if (!hop1SeedMap.has(seed.factId)) hop1SeedMap.set(seed.factId, seed);
    }
    for (const seed of hop1SeedMap.values()) {
        const sb = seed.scoreBreakdown;
        const hasSignal = !sb || (sb.lexical || 0) > 0 || (sb.vector || 0) >= 0.3 ||
            (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
            (sb.anchorBoost || 0) > 0 || (sb.pathBoost || 0) > 0 || sb.learnedTriggerHit;
        if (!hasSignal) continue;
        const anchors = new Set(seed.entities.map(name => name.trim().toLowerCase()));
        for (const term of visible.get(seed.factId).terms) {
            if (queryTerms.has(term) && term.length > 1 && (!querySignals.focusText || containsLabel(topicQuery, term))) anchors.add(term);
        }
        for (const term of anchors) {
            if (!allowedTerm(term)) continue;
            for (const id of byTerm.get(term)) {
                addPath(id, term, 1, rarity(term) * Math.max(0, seed.score) * 0.75, seed.factId);
            }
        }
    }
    const pathWeight = entry => [...entry.paths.values()].reduce((sum, path) => sum + path.weight, 0);
    const rankedHop1 = [...neighbors.entries()].sort((a, b) =>
        pathWeight(b[1]) - pathWeight(a[1]) ||
        candidateMap.get(b[0]).score - candidateMap.get(a[0]).score ||
        a[0].localeCompare(b[0])).slice(0, 4);
    for (const [h1Id, info] of rankedHop1) {
        const h1Entry = visible.get(h1Id);
        if (!h1Entry) continue;
        for (const ent of new Set(h1Entry.entities.map(e => e.trim().toLowerCase()))) {
            if (!allowedTerm(ent) || rarity(ent) < 1.1) continue;
            for (const id of byTerm.get(ent)) {
                if (id === h1Id) continue;
                addPath(id, ent, 2, Math.min(1, pathWeight(info)) * rarity(ent) * 0.45, h1Id);
            }
        }
    }
    const links = [...neighbors.entries()].map(([id, info]) => {
        const baseFact = candidateMap.get(id);
        const strongest = [...info.paths.values()].sort((a, b) => b.weight - a.weight)[0];
        const weight = pathWeight(info);
        return { fact: { ...baseFact, score: baseFact.score * (info.hop === 1 ? 0.75 : 0.45) },
            via: strongest.term, weight, fromVisibleBridge: Boolean(info.fromVisibleBridge) };
    });
    links.sort((a, b) => b.weight - a.weight || b.fact.score - a.fact.score ||
        a.fact.factId.localeCompare(b.fact.factId));
    for (const link of links.slice(0, 4)) {
        if (!selectedIds.has(link.fact.factId)) {
            selectedIds.add(link.fact.factId);
            activeFacts.push({
                ...link.fact,
                isHopExpanded: true,
                viaEntity: link.via,
                ...(link.fromVisibleBridge ? { fromVisibleBridge: true } : {})
            });
        }
    }

    // 同楼层核心事实拉齐（Sibling Fact Pull-in）：严格限定在同一可见子图与同一 eventId 内，零越权泄密
    const siblingTriggerMap = new Map();
    for (const s of coreFacts) {
        if (s.messageId >= 0) siblingTriggerMap.set(s.factId, s);
    }
    if (topK >= 3) {
        for (const s of sortedSeeds.slice(0, 3)) {
            if (s.messageId >= 0 && !siblingTriggerMap.has(s.factId)) siblingTriggerMap.set(s.factId, s);
        }
        for (const s of sortedSeeds) {
            if (s.isRecentSpine && s.messageId >= 0 && !siblingTriggerMap.has(s.factId)) {
                siblingTriggerMap.set(s.factId, s);
            }
        }
    }
    let siblingPulledCount = 0;
    const maxSiblingPulls = 2;
    for (const seed of siblingTriggerMap.values()) {
        if (siblingPulledCount >= maxSiblingPulls) break;
        if (visible.get(seed.factId)?.edge?.distortedContent) continue;
        const seedEventId = graph.facts.get(seed.factId)?.eventId;
        let bestSibling = null;
        let maxOrderSibling = null;
        for (const c of candidateMap.values()) {
            if (c.messageId !== seed.messageId) continue;
            if (seedEventId && graph.facts.get(c.factId)?.eventId !== seedEventId) continue;
            if (selectedIds.has(c.factId) || redundant.has(c.factId) || c.isSupersededInNpcMind) continue;
            if (hasVisibleFilter && visibleFullFloors.has(c.messageId) && !isVisibleFloorExempt(c)) continue;
            if (visible.get(c.factId)?.edge?.distortedContent) continue;
            if (c.orderIndex === seed.orderIndex + 1) {
                bestSibling = c;
                break;
            }
            if (!maxOrderSibling || c.orderIndex > maxOrderSibling.orderIndex || (c.orderIndex === maxOrderSibling.orderIndex && c.score > maxOrderSibling.score)) {
                maxOrderSibling = c;
            }
        }
        const chosen = bestSibling || maxOrderSibling;
        if (chosen) {
            selectedIds.add(chosen.factId);
            activeFacts.push({
                ...chosen,
                isHopExpanded: true,
                isSiblingPulled: true,
                score: Math.max(chosen.score || 0, (seed.score || 0) * 0.88)
            });
            siblingPulledCount++;
        }
    }

    if (hasVisibleFilter && fallbackToVisible) {
        if (nonVisibleCandidates.length === 0 && activeFacts.length === 0 && visibleCandidates.length > 0) {
            for (const vc of visibleCandidates.slice(0, topK)) {
                if (!selectedIds.has(vc.factId)) {
                    selectedIds.add(vc.factId);
                    activeFacts.push({ ...vc, score: (vc.score || 0) * 0.78, isVisibleFallback: true });
                }
            }
        } else if (activeFacts.length < Math.min(2, topK) && visibleBridgeSeeds.length > 0) {
            const needed = Math.min(2, topK) - activeFacts.length;
            const fallbackSeeds = visibleBridgeSeeds
                .filter(c => !selectedIds.has(c.factId))
                .map(c => ({ ...c, score: (c.score || 0) * 0.78, isVisibleFallback: true }))
                .sort((a, b) => b.score - a.score)
                .slice(0, needed);
            for (const fb of fallbackSeeds) {
                selectedIds.add(fb.factId);
                activeFacts.push(fb);
            }
        }
    }

    // One allowance per character. Links and same-event siblings compete
    // for the tail, never displacing the best hit or the retained story spine.
    // Explicit pins have their own four-slot limit and prompt character budget.
    const pins = new Set(coreFacts.map(f => f.factId));
    const normal = activeFacts.filter(f => !pins.has(f.factId));
    if (normal.length > topK) {
        const primary = normal.filter(f => !f.isHopExpanded);
        const extras = normal.filter(f => f.isHopExpanded);
        const reserve = Math.min(2, Math.floor(topK / 3), extras.length);
        const keep = new Set(primary.slice(0, Math.min(3, topK - reserve)));
        for (const f of primary) {
            if (keep.size < topK && (f.isRecentSpine || f.scoreBreakdown?.focusedPath)) keep.add(f);
        }
        for (const f of primary) {
            if (keep.size < topK - reserve) keep.add(f);
        }
        const sibling = extras.find(f => f.isSiblingPulled);
        const bridge = extras.find(f => f.fromVisibleBridge);
        for (const f of [bridge, sibling, ...extras, ...primary]) {
            if (f && keep.size < topK) keep.add(f);
        }
        const kept = activeFacts.filter(f => pins.has(f.factId) || keep.has(f));
        activeFacts.splice(0, activeFacts.length, ...kept);
    }

    // 仅对最终选中的少量活跃事实提取前 6 个稀有词项供回复落定检测复用，避免在万级主循环内排序
    for (const item of activeFacts) {
        const vEntry = visible.get(item.factId);
        if (vEntry?.terms?.size) {
            item.rareTerms = [...vEntry.terms]
                .filter(t => t.length >= 2)
                .sort((a, b) => rarity(b) - rarity(a))
                .slice(0, 6);
        }
    }

    // 阶段 4 - ⑥ 二阶认知标注（仅针对已选中的活跃事实与当前在场其他角色，零额外字段/请求）
    if (rOpts.theoryOfMind && Array.isArray(queryContext?.presentNpcs) && queryContext.presentNpcs.length >= 2) {
        const { byFactId } = deriveSecondOrderAwareness({
            graph: graph,
            resolvedNpc,
            selectedFacts: activeFacts,
            presentNpcs: queryContext.presentNpcs,
            currentMsgId,
            maxAnnotations: 3
        });
        for (const item of activeFacts) {
            const tom = byFactId.get(item.factId);
            if (tom && tom.entries.length > 0) {
                item.secondOrderAware = tom.entries;
                item.injectSecondOrder = tom.inject;
            }
        }
    }

    const historicalFacts = Array.from(candidateMap.values())
        .filter(c => c.isSupersededInNpcMind)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);

    if (outMeta && typeof outMeta === 'object') {
        const finalActiveIds = new Set(activeFacts.map(f => f.factId));
        const runnerUpCandidates = activePoolSorted
            .filter(c => !finalActiveIds.has(c.factId))
            .slice(0, 10)
            .map(c => ({
                factId: c.factId,
                shortId: c.shortId || c.factId,
                npcId: resolvedNpc,
                messageId: c.messageId,
                effectiveText: c.effectiveText,
                sourceType: c.sourceType,
                score: Math.round((c.score || 0) * 1000) / 1000
            }));
        Object.assign(outMeta, {
            npcId: resolvedNpc,
            visibleCount: visible.size,
            candidatePoolCount: seedPool.length,
            // Diagnostics may describe association candidates even when
            // K=1 leaves no room to emit a second item.
            linkedFactIds: links.slice(0, 4).map(link => link.fact.factId),
            isAnaphora: Boolean(querySignals.isAnaphora),
            expandedTerms: [...querySignals.expandedTerms],
            presentNpcs: presentList,
            usedVector: vectorComparisons > 0,
            vectorComparisons, dimensionMismatch,
            ...(Number.isFinite(latestHiddenFloor) ? { latestHiddenFloor } : {}),
            runnerUpCandidates
        });
    }
    return { activeFacts, coreFacts, historicalFacts };
}
