// Retrieve only authorized facts, then combine lexical and semantic evidence.
import { deriveSecondOrderAwareness, normalizeRecallV2Options } from './recall_signals.js';
import { collectVisibleEvidence } from './recall_candidates.js';
import { scoreLocalEvidence, fuseVectorScores } from './recall_scoring.js';
import { selectRecallSeeds } from './recall_selection.js';
import { expandEvidenceLinks } from './recall_expansion.js';
import { summarizeEpistemicArc } from './epistemic_evolution.js';

function hasMatchingVectors(visible, space) {
    for (const { fact, edge } of visible.values()) {
        if (edge.distortedContent
            ? edge.distortedEmbedding && edge.distortedEmbeddingSpace === space
            : fact.embedding && fact.embeddingSpace === space) return true;
    }
    return false;
}

function makeAbortError(message = 'Aborted') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

/**
 * 核心：受角色知情边界严格限制的混合 GraphRAG 检索（含 2-Hop 与失真边向量）
 */
export async function retrieveContextForNpc(graph, { npcId, queryText = '', currentMsgId, topK = 8, queryContext = null, recallOptions = null, outMeta = null, visibleFullFloors = null, hiddenFloorCeiling = null, fallbackToVisible = true, rerankCandidates = null, signal = null }) {
    if (signal?.aborted) throw makeAbortError();
    topK = Math.max(1, Math.min(24, Math.trunc(Number(topK)) || 8));
    const presentList = Array.isArray(queryContext?.presentNpcs) ? [...queryContext.presentNpcs] : [];
    const resolvedNpc = graph.resolveNpcId(npcId);
    if (!resolvedNpc || graph.archivedNpcs.has(resolvedNpc)) {
        if (outMeta && typeof outMeta === 'object') {
            Object.assign(outMeta, { npcId: resolvedNpc || '', visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [], candidateFloorScores: {} });
        }
        return { activeFacts: [], historicalFacts: [] };
    }
    const npcEdges = graph.knowledgeEdges.get(resolvedNpc);
    if (!npcEdges || npcEdges.size === 0) {
        if (outMeta && typeof outMeta === 'object') {
            Object.assign(outMeta, { npcId: resolvedNpc, visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [], candidateFloorScores: {} });
        }
        return { activeFacts: [], historicalFacts: [] };
    }

    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);
    if (recallOptions?.includeCompacted === true) rOpts.includeCompacted = true;
    const view = {
        graph, resolvedNpc, npcEdges, queryText, queryContext, currentMsgId, topK, rOpts,
        visibleFullFloors, hiddenFloorCeiling, fallbackToVisible
    };
    const evidence = collectVisibleEvidence(view);
    const { visible, querySignals } = evidence;

    const provider = graph.embedder;
    const space = provider?.spaceId, revision = provider?.revision;
    const version = graph.graphVersion;
    const current = () => graph.graphVersion === version && graph.knowledgeEdges.get(resolvedNpc) === npcEdges;
    const retryLocal = () => {
        if (typeof recallOptions?.onInvalidated === 'function') {
            // A live scene replays every recipient against the new publication.
            // Discard this pass instead of also repeating each role in isolation.
            recallOptions.onInvalidated();
            return { activeFacts: [], historicalFacts: [] };
        }
        return retrieveContextForNpc(graph, {
            npcId, queryText, currentMsgId, topK, queryContext, outMeta,
            recallOptions: { ...(recallOptions ?? graph.recallOptions), skipQueryVector: true },
            visibleFullFloors, hiddenFloorCeiling, fallbackToVisible, signal
        });
    };
    const canRankByVector = !recallOptions?.skipQueryVector && space && hasMatchingVectors(visible, space);
    // Start the transport before lexical scoring. A scene queues all its
    // queries in this tick, then runs the same local pass for each view.
    const pendingVector = !canRankByVector ? null : typeof recallOptions?.queryVector === 'function'
        ? recallOptions.queryVector(provider,querySignals.vectorQueryText,()=>
            graph.embedder===provider && current())
        : provider.embedText(querySignals.vectorQueryText);
    // Let the provider start fetch, not just queue its abort guard.
    if (pendingVector?.dispatched) {
        await pendingVector.dispatched;
        if (signal?.aborted) throw makeAbortError();
    }
    const vector = { provider, space, revision, canRankByVector };
    const local = scoreLocalEvidence(view, evidence, vector);
    const { candidateMap, rarity, isTemporalRetrospective } = local;
    const rawVector = canRankByVector ? await pendingVector : null;
    if (signal?.aborted) throw makeAbortError();
    // A pending vector lookup may outlive a correction, deletion or grant.
    // Re-read permissions once, locally, without another paid lookup.
    if (canRankByVector && !current()) return retryLocal();
    const fused = fuseVectorScores(view, evidence, vector, local, rawVector);
    const { vectorComparisons, dimensionMismatch, useRrf, effectiveIsChitchat } = fused;
    const selection = selectRecallSeeds(view, evidence, vector, local, fused);
    const { activePoolSorted, hasNonEmptyQuery, passesDirectRelevanceGate, coreFacts, latestHiddenFloor, seedPool } = selection;
    let { sortedSeeds } = selection;

    // Only the authorized pool can cross the optional scoring boundary. Never
    // accept IDs, text or evidence supplied by an adapter as a source of facts.
    let usedLlmRerank = false;
    let rerankCached = false;
    let rerankFallback = false;
    const rerankRejectedIds = new Set();
    if (signal?.aborted) throw makeAbortError();
    if (typeof rerankCandidates === 'function' && !effectiveIsChitchat && seedPool.length > 1) {
        const rerankPool = seedPool.slice(0, Math.min(seedPool.length, Math.max(topK * 3, 24)));
        const localIds = sortedSeeds.map(c => c.factId);
        const localPool = new Map(rerankPool.map(c => [c.factId, c]));
        const isAuthorized = () => current() && !signal?.aborted &&
            rerankPool.every(item => graph._liveRecall(resolvedNpc, item, currentMsgId ?? Infinity));
        if (!isAuthorized()) return retryLocal();
        try {
            const rr = await rerankCandidates({
                npcId: resolvedNpc,
                queryText,
                querySegments: queryContext?.querySegments || null,
                candidates: rerankPool, isAuthorized, localIds,
                topK,
                signal
            });
            if (signal?.aborted) throw makeAbortError();
            if (rr && rr.ok && Array.isArray(rr.items)) {
                const accepted = new Set();
                sortedSeeds = rr.items.filter(item => {
                    const id = item?.factId;
                    if (!localPool.has(id) || accepted.has(id)) return false;
                    accepted.add(id);
                    return true;
                }).slice(0, topK).map((ranked, index) => {
                    const it = localPool.get(ranked.factId);
                    const rawLocal = Number(it.score) || 0;
                    const llmScoreNum = Number(ranked.llmRerankScore ?? ranked.scoreBreakdown?.llmScore);
                    if (!Number.isFinite(llmScoreNum)) return it;
                    const llmNorm = Math.max(0, Math.min(1, llmScoreNum / 3));
                    const calibrated = Math.round((0.25 + 0.70 * llmNorm + Math.min(0.05, Math.max(0, rawLocal) * 0.05)) * 10000) / 10000;
                    const rawRerank = Number(ranked.scoreBreakdown?.rerankScore);
                    return {
                        ...it,
                        score: calibrated, llmRerankScore: llmScoreNum,
                        scoreBreakdown: {
                            ...(it.scoreBreakdown || {}),
                            localRank: localIds.indexOf(it.factId) + 1,
                            llmRank: index + 1,
                            localScore: Math.round(rawLocal * 1000) / 1000,
                            llmScore: Math.round(llmScoreNum * 100) / 100,
                            ...(Number.isFinite(rawRerank) ? { rerankScore: Math.round(rawRerank * 1000) / 1000 } : {})
                        }
                    };
                });
                usedLlmRerank = true;
                rerankCached = Boolean(rr.cached);
                const keptByRerank = new Set(sortedSeeds.map(x => x.factId));
                for (const c of rerankPool) {
                    if (!keptByRerank.has(c.factId)) rerankRejectedIds.add(c.factId);
                }
            } else if (rr && rr.fallback) {
                rerankFallback = true;
            }
        } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            rerankFallback = true;
        }
        if (signal?.aborted) throw makeAbortError();
        if (!isAuthorized()) return retryLocal();
    }

    const { activeFacts, links } = expandEvidenceLinks(view, evidence, local, selection, {
        effectiveIsChitchat, sortedSeeds, usedLlmRerank, rerankRejectedIds,
        queryVec: fused.queryVec, space: vector.space
    });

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

    // 方向三：人物认知演变摘要（仅对最终入选的少量活跃事实计算，严格限定 <= currentMsgId 本人视角）
    const arcCutoff = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    for (const item of activeFacts) {
        const arc = summarizeEpistemicArc(graph, resolvedNpc, item.factId, arcCutoff);
        item.epistemicArc = arc;
        if (arc.promptNote) item.epistemicNote = arc.promptNote;
    }

    const histLimit = isTemporalRetrospective ? 6 : 3;
    const activeFactIdSet = new Set(activeFacts.map(f => f.factId));
    const hasSelectedActiveSuccessor = (histFactId) => {
        let curr = graph.facts.get(histFactId);
        const seen = new Set([histFactId]);
        while (curr && curr.supersededBy && !seen.has(curr.supersededBy)) {
            seen.add(curr.supersededBy);
            if (activeFactIdSet.has(curr.supersededBy)) return true;
            curr = graph.facts.get(curr.supersededBy);
        }
        return false;
    };
    let historicalPool = Array.from(candidateMap.values())
        .filter(c => c.isSupersededInNpcMind);
    // Codex #5 修复：将闲聊拦截与相关性门槛同步应用到过往历史状态，杜绝纯寒暄轮反手注入过时旧状态
    if (hasNonEmptyQuery && visible.size > 6) {
        if (effectiveIsChitchat) {
            historicalPool = historicalPool.filter(c => Boolean(c.scoreBreakdown?.currentTurnLearnedTriggerHit));
        } else if (!querySignals.isAnaphora && !isTemporalRetrospective) {
            historicalPool = historicalPool.filter(c => passesDirectRelevanceGate(c) || hasSelectedActiveSuccessor(c.factId));
        }
    }
    const historicalFacts = historicalPool
        .sort((a, b) => b.score - a.score)
        .slice(0, histLimit);
    if (isTemporalRetrospective && historicalFacts.length > 1) {
        historicalFacts.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
    }

    // Pre-truncation wide graph floor scores from the already-perspective-authorized
    // activePoolSorted (up to top 32 unique non-visible floors, respecting chitchat,
    // direct-relevance without isCore bypass, and non-distorted epistemic gates).
    const passesWideDirectGate = (c) => {
        if (!c) return false;
        if (!c.isCore) return passesDirectRelevanceGate(c);
        return passesDirectRelevanceGate({ ...c, isCore: false });
    };
    const candidateFloorScores = {};
    if (hasNonEmptyQuery && Array.isArray(activePoolSorted) && activePoolSorted.length > 0) {
        let takenFloors = 0;
        for (const c of activePoolSorted) {
            if (!c || !visible.has(c.factId)) continue;
            const fl = c.messageId;
            if (!Number.isInteger(fl) || fl < 0) continue;
            if (visibleFullFloors instanceof Set && visibleFullFloors.has(fl)) continue;
            const vEntry = visible.get(c.factId);
            const edge = vEntry?.edge;
            if (edge && (edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED')) continue;
            if (effectiveIsChitchat) {
                if (!c.scoreBreakdown?.currentTurnLearnedTriggerHit) continue;
            } else if (!querySignals.isAnaphora && !isTemporalRetrospective && !passesWideDirectGate(c)) {
                continue;
            }
            const rawScore = Number(c.score);
            if (!Number.isFinite(rawScore) || rawScore <= 0) continue;
            const clamped = Math.round(Math.min(1, Math.max(0, rawScore)) * 10000) / 10000;
            if (clamped <= 0) continue;
            if (!(fl in candidateFloorScores)) {
                if (takenFloors >= 32) break;
                takenFloors++;
                candidateFloorScores[fl] = clamped;
            } else if (clamped > candidateFloorScores[fl]) {
                candidateFloorScores[fl] = clamped;
            }
        }
    }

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
            isTemporalRetrospective,
            isChitchat: effectiveIsChitchat,
            usedRrf: useRrf,
            usedLlmRerank,
            rerankCached,
            rerankFallback,
            expandedTerms: [...querySignals.expandedTerms],
            presentNpcs: presentList,
            usedVector: vectorComparisons > 0,
            vectorComparisons, dimensionMismatch,
            ...(Number.isFinite(latestHiddenFloor) ? { latestHiddenFloor } : {}),
            runnerUpCandidates,
            candidateFloorScores
        });
    }
    return { activeFacts, coreFacts, historicalFacts, candidateFloorScores };
}
