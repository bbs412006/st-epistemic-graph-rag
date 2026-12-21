// Retrieve only authorized facts, then combine lexical and semantic evidence.
import { RECALL_V2_WEIGHTS, buildNpcEpisodes, buildRecallQuerySignals, buildRecallStrengthIndex, buildSelfNameSet, computeHubDamp, computeNarrativeArcPRF, computeRoleSalience, computeRrfScores, deriveSecondOrderAwareness, detectAnaphoraQuery, extractConceptSlots, normalizeRecallV2Options, scoreNpcEpisodes, selectWithMMR } from './recall_signals.js';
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
    const conceptDf = new Map();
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
        const focalFieldTerms = new Set();
        const strongFieldTerms = new Set();
        const keywordFieldTerms = new Set();
        const secondaryFieldTerms = new Set();
        if (!edge.distortedContent) {
            const literal = text.toLowerCase();
            const namedEntities = new Set(fact.entities || []);
            const focalSet = new Set((fact.focalEntities || []).map(x => typeof x === 'string' ? x.trim().toLowerCase() : '').filter(Boolean));
            const secondarySet = new Set((fact.secondaryEntities || []).map(x => typeof x === 'string' ? x.trim().toLowerCase() : '').filter(Boolean));
            const keywordSet = new Set(fact.keywords || []);
            for (const label of new Set([...namedEntities, ...(fact.focalEntities || []), ...keywordSet])) {
                if (typeof label !== 'string') continue;
                const term = label.trim().toLowerCase();
                if (!term || (!fact.authorTags && !containsLabel(literal, term))) continue;
                terms.add(term);
                if (containsLabel(query, term)) queryTerms.add(term);
                if (focalSet.has(term)) {
                    if (!entities.includes(label)) entities.push(label);
                    focalFieldTerms.add(term);
                    strongFieldTerms.add(term);
                } else if (namedEntities.has(label)) {
                    entities.push(label);
                    if (secondarySet.has(term)) {
                        secondaryFieldTerms.add(term);
                    } else {
                        strongFieldTerms.add(term);
                    }
                } else if (keywordSet.has(label)) {
                    keywordFieldTerms.add(term);
                }
            }
        }
        if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
            for (const lt of edge.learnedTriggers) {
                const cleanLt = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
                if (!cleanLt) continue;
                terms.add(cleanLt);
                focalFieldTerms.add(cleanLt);
                strongFieldTerms.add(cleanLt);
                if (query.includes(cleanLt)) queryTerms.add(cleanLt);
            }
        }
        const concepts = extractConceptSlots(text);
        for (const cId of concepts) {
            conceptDf.set(cId, (conceptDf.get(cId) || 0) + 1);
        }
        visible.set(factId, { fact, edge, text, terms, entities, focalFieldTerms, strongFieldTerms, keywordFieldTerms, secondaryFieldTerms, concepts });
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
    let wSalience = rOpts.salience ? RECALL_V2_WEIGHTS.v2.salience : 0;
    const wStrength = rOpts.strength ? RECALL_V2_WEIGHTS.v2.strength : 0;
    const extraUsed = wSalience + wStrength;
    const baseScale = extraUsed > 0 ? (1 - extraUsed) / 1.0 : 1.0;
    let wVector = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.vector : RECALL_V2_WEIGHTS.v1.vector * baseScale;
    let wLexical = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.lexical : RECALL_V2_WEIGHTS.v1.lexical * baseScale;
    let wRecency = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.recency : RECALL_V2_WEIGHTS.v1.recency * baseScale;

    // P1 #5: 时间回溯意图路由（“最早/当初/始末/演变/追溯”等）压低近因偏差，释放权重给重要度与相关度
    const isTemporalRetrospective = Boolean(querySignals.isTemporalRetrospective);
    if (isTemporalRetrospective && wRecency > 0.02) {
        const freed = wRecency - 0.02;
        wRecency = 0.02;
        wSalience += freed * 0.55;
        if (canRankByVector) {
            wVector += freed * 0.25;
            wLexical += freed * 0.20;
        } else {
            wLexical += freed * 0.45;
        }
    }

    const rarity = term => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
    const conceptRarity = cId => Math.log((1 + visible.size) / (conceptDf.get(cId) || 1));
    const queryConcepts = querySignals.queryConcepts instanceof Set ? querySignals.queryConcepts : new Set();
    let queryConceptIdfMass = 0;
    for (const cId of queryConcepts) {
        if (conceptDf.get(cId) > 0) queryConceptIdfMass += conceptRarity(cId);
    }

    // P1 #7: 识别查询中命中的独立结构化实体集合，用于多实体协同奖励
    const knownEntityTerms = new Set();
    for (const vEntry of visible.values()) {
        if (vEntry.strongFieldTerms) {
            for (const st of vEntry.strongFieldTerms) knownEntityTerms.add(st);
        }
    }
    const queryEntities = [];
    for (const [qTerm, qWeight] of weightedTerms) {
        if (qWeight < 0.45 || selfNameTokens.has(qTerm) || NON_TOPIC_TOKENS.has(qTerm)) continue;
        if (knownEntityTerms.has(qTerm) && (byTerm.get(qTerm)?.length || 0) > 0) {
            queryEntities.push(qTerm);
        }
    }

    // P0 #3: 自适应词法饱和 τ（按查询 IDF 总量缩放，防止长查询把所有事实压扁在 0.8~0.9 区间）
    let queryIdfMass = 0;
    let topicQueryIdfMass = 0;
    for (const [qTerm, qWeight] of weightedTerms) {
        if (!qWeight || !(byTerm.get(qTerm)?.length > 0)) continue;
        const r = rarity(qTerm) * qWeight;
        queryIdfMass += r;
        if (!selfNameTokens.has(qTerm) && !NON_TOPIC_TOKENS.has(qTerm)) {
            topicQueryIdfMass += r;
        }
    }
    const lexicalTau = Math.min(8.5, Math.max(1.0, 1.0 + 0.25 * Math.max(0, queryIdfMass - 3.0)));
    const topicLexicalTau = Math.min(7.5, Math.max(1.0, 1.0 + 0.25 * Math.max(0, topicQueryIdfMass - 2.5)));

    const currentTurnTextLower = (typeof queryContext?.querySegments?.currentText === 'string' && queryContext.querySegments.currentText.trim())
        ? queryContext.querySegments.currentText.trim().toLowerCase()
        : (typeof querySignals.turnInput === 'string' && querySignals.turnInput.trim() ? querySignals.turnInput.trim().toLowerCase() : query);
    const currentTurnTerms = querySignals.currentTerms || null;

    function combine(similarity, lexicalScore, conceptScore, base, salience, multiplier, adjustment) {
        const directRel = Math.max(0, similarity, lexicalScore, conceptScore * 0.65);
        const gate = 0.25 + 0.75 * Math.min(1, directRel / 0.25);
        return Math.max(0, (wVector * similarity + base + salience * gate) * multiplier + adjustment);
    }

    const scorePartsByFact = new Map();
    for (const [factId, { fact, edge, text, terms, entities, focalFieldTerms, strongFieldTerms, keywordFieldTerms, secondaryFieldTerms, concepts, thread }] of visible) {
        const isSupersededInNpcMind = supersededIds.has(factId);

        let overlap = 0;
        let topicOverlap = 0;
        for (const term of terms) {
            const weight = weightedTerms.get(term);
            if (weight) {
                // P0 #4 + P2 #11: 结构化字段加权（焦点主实体/学习词 ×1.75、普通实体 ×1.55、关键词 ×1.30、次要实体 ×1.10、正文分词 ×1.0）
                const fieldMult = focalFieldTerms?.has(term)
                    ? 1.75
                    : (strongFieldTerms?.has(term)
                        ? 1.55
                        : (keywordFieldTerms?.has(term)
                            ? 1.30
                            : (secondaryFieldTerms?.has(term) ? 1.10 : 1.0)));
                const contrib = rarity(term) * weight * fieldMult;
                overlap += contrib;
                if (!selfNameTokens.has(term) && !NON_TOPIC_TOKENS.has(term)) topicOverlap += contrib;
            }
        }
        const lexicalScore = overlap / (lexicalTau + overlap);
        const topicLexicalScore = topicOverlap / (topicLexicalTau + topicOverlap);

        // P1 #6: 基础概念槽语义泛化分
        let conceptScore = 0;
        if (queryConceptIdfMass > 0 && concepts?.size) {
            let cOverlap = 0;
            for (const cId of queryConcepts) {
                if (concepts.has(cId) && conceptDf.get(cId) > 0) {
                    cOverlap += conceptRarity(cId);
                }
            }
            if (cOverlap > 0) conceptScore = cOverlap / (queryConceptIdfMass + 0.6);
        }

        const rawAge = Math.max(0, (currentMsgId ?? 0) - (edge.learnedAtMsg || 0));
        const stInfo = strengthIndex?.get(factId) || null;
        const rawStrength = stInfo ? stInfo.rawStrength : 0;
        const strengthNorm = stInfo ? stInfo.strengthNorm : 0;
        const effectiveAge = rOpts.strength ? (rawAge / (1 + rawStrength)) : rawAge;
        const recencyScore = 1 / (1 + 0.004 * effectiveAge);

        const salienceScore = rOpts.salience
            ? computeRoleSalience({ fact, edge, visibleText: text, selfNames, thread })
            : 0;

        // P1 #7 + P2 #11: 多实体协同奖励（命中焦点主实体额外 1.15×）
        let coordBonus = 0;
        if (queryEntities.length >= 2 && Math.max(lexicalScore, conceptScore * 0.65) >= 0.12) {
            let matchedEntCount = 0;
            let matchedEntRarity = 0;
            for (const qe of queryEntities) {
                if (strongFieldTerms?.has(qe) || (edge.distortedContent && terms.has(qe))) {
                    matchedEntCount++;
                    const focalBoost = focalFieldTerms?.has(qe) ? 1.15 : 1.0;
                    matchedEntRarity += rarity(qe) * focalBoost;
                }
            }
            if (matchedEntCount >= 2) {
                const cov = matchedEntCount / queryEntities.length;
                const avgR = matchedEntRarity / matchedEntCount;
                coordBonus = Math.min(
                    0.14,
                    (0.045 * (matchedEntCount - 1) + 0.035 * cov) * Math.min(1.25, avgR / 2.2)
                );
            }
        }

        const conceptWeight = (!canRankByVector && lexicalScore < 0.15) ? 0.16 : 0.06;
        const conceptBoost = conceptScore * conceptWeight;

        const statusMultiplier = isSupersededInNpcMind ? 0.35 : 1.0;
        const priority = thread ? 0.05 * thread.importance : 0;
        const noisePenalty = Math.min(0.18, (Number(edge.noiseCount) || 0) * 0.045);
        const learnedTriggerHit = Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.some(lt => {
            const l = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
            return Boolean(l && (containsLabel(topicQuery, l) || (!querySignals.focusText && weightedTerms.has(l))));
        });
        // Codex #6 修复：闲聊豁免仅认当前轮命中的学习触发词
        const currentTurnLearnedTriggerHit = Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.some(lt => {
            const l = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
            if (!l) return false;
            return Boolean((currentTurnTerms ? currentTurnTerms.has(l) : false) || containsLabel(currentTurnTextLower, l));
        });
        const feedbackBoost = learnedTriggerHit ? 0.12 : 0;
        const turnBoost = querySignals.turnBoost?.get(factId) || 0;
        const referenceBoost = querySignals.referenceBoost?.get(factId) || 0;
        const base = wLexical * lexicalScore + wRecency * recencyScore + turnBoost + referenceBoost + conceptBoost + coordBonus;
        const baseNoLex = wRecency * recencyScore + turnBoost + referenceBoost + conceptBoost + coordBonus;
        const salience = wSalience * salienceScore + wStrength * strengthNorm;
        const adjustment = priority * statusMultiplier + feedbackBoost * statusMultiplier - noisePenalty;
        const finalScore = combine(lexicalScore, lexicalScore, conceptScore, base, salience, statusMultiplier, adjustment);
        const candObj = {
            factId,
            shortId: fact.shortId || factId,
            messageId: fact.messageId,
            orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
            effectiveText: text,
            entities,
            ...(!edge.distortedContent && fact.importance ? { importance: fact.importance } : {}),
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
                ...(isTemporalRetrospective ? { isTemporal: true } : {}),
                ...(conceptScore > 0 ? { concept: Math.round(conceptScore * 1000) / 1000 } : {}),
                ...(coordBonus > 0 ? { coordBonus: Math.round(coordBonus * 1000) / 1000 } : {}),
                ...(turnBoost && { turnBoost }),
                ...(referenceBoost && { referenceBoost: Math.round(referenceBoost * 1000) / 1000 }),
                ...(learnedTriggerHit ? { learnedTriggerHit: true } : {}),
                ...(currentTurnLearnedTriggerHit ? { currentTurnLearnedTriggerHit: true } : {}),
                ...(noisePenalty > 0 ? { noisePenalty: Math.round(noisePenalty * 1000) / 1000 } : {})
            }
        };
        candidateMap.set(factId, candObj);
        scorePartsByFact.set(factId, {
            candidate: candObj,
            lexicalScore,
            conceptScore,
            base,
            baseNoLex,
            salience,
            statusMultiplier,
            adjustment
        });
        if (canRankByVector) {
            const stored = edge.distortedContent
                ? (edge.distortedEmbeddingSpace === space && edge.distortedEmbedding)
                : (fact.embeddingSpace === space && fact.embedding);
            if (stored) vectorRows.push({ candidate: candObj, stored, lexicalScore, conceptScore, base, salience, statusMultiplier, adjustment });
        }
    }
    const rawVector = canRankByVector ? await pendingVector : null;
    if (signal?.aborted) throw makeAbortError();
    // A pending vector lookup may outlive a correction, deletion or grant.
    // Re-read permissions once, locally, without another paid lookup.
    if (canRankByVector && (graph.graphVersion !== versionBeforeVector || graph.knowledgeEdges.get(resolvedNpc) !== npcEdges)) {
        return retrieveContextForNpc(graph, {
            npcId, queryText, currentMsgId, topK, queryContext, outMeta,
            recallOptions: { ...(recallOptions ?? graph.recallOptions), skipQueryVector: true },
            visibleFullFloors, hiddenFloorCeiling, fallbackToVisible, rerankCandidates, signal
        });
    }
    const queryVec = rawVector && graph.embedder === provider && space === provider.spaceId &&
        provider.revision === revision && validEmbedding(rawVector, provider.dimension) ? rawVector : null;
    let vectorComparisons = 0, dimensionMismatch = false;
    const realVecMap = new Map();

    if (queryVec) {
        for (const row of vectorRows) {
            if (row.stored.length !== queryVec.length) { dimensionMismatch = true; continue; }
            const score = provider.cosineSimilarity(queryVec, row.stored);
            if (!Number.isFinite(score)) continue;
            realVecMap.set(row.candidate.factId, score);
            row.candidate.score = combine(score, row.lexicalScore, row.conceptScore, row.base, row.salience, row.statusMultiplier, row.adjustment);
            row.candidate.scoreBreakdown.vector = Math.round(score * 1000) / 1000;
            row.candidate.scoreBreakdown.hasRealVector = true;
            vectorComparisons++;
        }
    }

    // P2 #12 + Codex #9: 可选 RRF 排名融合（仅让真正具备向量的事实参与向量榜，未嵌入事实不重复计分）
    const useRrf = Boolean(rOpts.rrfFusion && queryVec && vectorComparisons > 0);
    if (useRrf) {
        const rrfInput = [];
        for (const [fId, parts] of scorePartsByFact) {
            if (parts.candidate.isSupersededInNpcMind) continue;
            const hasRealVector = realVecMap.has(fId);
            const rawVec = hasRealVector ? realVecMap.get(fId) : null;
            rrfInput.push({
                factId: fId,
                lexicalScore: parts.lexicalScore,
                similarity: hasRealVector ? rawVec : parts.lexicalScore,
                hasRealVector,
                rawVectorSimilarity: rawVec
            });
        }
        const rrfScoreMap = computeRrfScores(rrfInput, { k: 24 });
        for (const [fId, parts] of scorePartsByFact) {
            if (parts.candidate.isSupersededInNpcMind) continue;
            const rrfVal = rrfScoreMap.get(fId) || 0;
            const rawVec = realVecMap.has(fId) ? realVecMap.get(fId) : 0;
            const directRel = Math.max(0, rawVec, parts.lexicalScore, parts.conceptScore * 0.65);
            const gate = 0.25 + 0.75 * Math.min(1, directRel / 0.25);
            parts.candidate.score = Math.max(0, ((wVector + wLexical) * rrfVal + parts.baseNoLex + parts.salience * gate) * parts.statusMultiplier + parts.adjustment);
            parts.candidate.scoreBreakdown.rrf = Math.round(rrfVal * 1000) / 1000;
        }
    }

    // Codex #3/#6 兜底：若当前轮存在极强真实向量语义命中（>= 0.68），推翻初步闲聊判定；纯闲聊停用词触发的 learnedTrigger 不得翻盘成非闲聊
    let effectiveIsChitchat = Boolean(querySignals.isChitchat);
    if (effectiveIsChitchat && realVecMap.size > 0) {
        for (const [fId, sim] of realVecMap) {
            const c = candidateMap.get(fId);
            if (c && !c.isSupersededInNpcMind && sim >= 0.68) {
                effectiveIsChitchat = false;
                break;
            }
        }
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

    const focusedPath = rankEvidencePaths({ query: topicQuery, visible, candidateMap, selfNames, options: rOpts });
    const ranked = Array.from(candidateMap.values())
        .filter(c => !c.isSupersededInNpcMind)
        .sort((a, b) => b.score - a.score || a.factId.localeCompare(b.factId));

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
        if (b.focusedPath || b.learnedTriggerHit || (b.turnBoost || 0) > 0 || (b.referenceBoost || 0) > 0 ||
            (b.threadBoost || 0) > 0 || (b.anchorBoost || 0) > 0 || (b.pathBoost || 0) > 0 ||
            (b.episodeBoost || 0) > 0) return true;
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
            leadIndex: overviewLead(seedPool, topicQuery, visible, selfNames),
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

    // P2 #10 + Codex #1/#8: 可选决策模型式 LLM 精排钩子（仅作用于当前角色已隔离的可见候选，中止即抛错，其他失败静默回退本地 sortedSeeds）
    let usedLlmRerank = false;
    let rerankCached = false;
    let rerankFallback = false;
    const rerankRejectedIds = new Set();
    if (signal?.aborted) throw makeAbortError();
    if (typeof rerankCandidates === 'function' && !effectiveIsChitchat && seedPool.length > 1) {
        const rerankPool = seedPool.slice(0, Math.min(seedPool.length, Math.max(topK * 3, 24)));
        try {
            const rr = await rerankCandidates({
                npcId: resolvedNpc,
                queryText,
                querySegments: queryContext?.querySegments || null,
                candidates: rerankPool,
                topK,
                signal
            });
            if (signal?.aborted) throw makeAbortError();
            if (rr && rr.ok && Array.isArray(rr.items)) {
                sortedSeeds = rr.items.map(it => {
                    const rawLocal = Number(it.score) || 0;
                    const llmScoreNum = Number(it.llmRerankScore ?? it.scoreBreakdown?.llmScore);
                    if (!Number.isFinite(llmScoreNum)) return it;
                    const llmNorm = Math.max(0, Math.min(1, llmScoreNum / 3));
                    const calibrated = Math.round((0.25 + 0.70 * llmNorm + Math.min(0.05, Math.max(0, rawLocal) * 0.05)) * 10000) / 10000;
                    return {
                        ...it,
                        score: calibrated,
                        scoreBreakdown: {
                            ...(it.scoreBreakdown || {}),
                            localScore: Math.round(rawLocal * 1000) / 1000,
                            llmScore: Math.round(llmScoreNum * 100) / 100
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
    }

    // 近期隐藏主线保底（Recent Hidden Spine）：长聊天存在大量已隐藏历史时，防止中近期主线全部被远古/高频词挤出（闲聊轮或精排零命中时不强塞）
    const spineCandidatePool = (effectiveIsChitchat || usedLlmRerank)
        ? []
        : (hasVisibleFilter
            ? nonVisibleCandidates
            : (Number.isInteger(hiddenFloorCeiling) ? activePoolSorted.filter(c => c.messageId <= hiddenFloorCeiling) : []));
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
    // never traverse superseded, invisible, or LLM-reranker-rejected facts.
    // Codex #6 修复：纯闲聊轮跳过 hop 邻居扩展与同楼拉齐，防止非豁免事实借道绕过闲聊拦截
    const links = [];
    if (!effectiveIsChitchat) {
        const neighbors = new Map();
        const npcLower = resolvedNpc.toLowerCase();
        const addPath = (id, term, hop, weight, origin) => {
            const candidate = candidateMap.get(id);
            if (!candidate || selectedIds.has(id) || rerankRejectedIds.has(id) || redundant.has(id) || candidate.isSupersededInNpcMind || weight <= 0) return;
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
            return term && term !== npcLower && !selfNames.has(term) && linked?.length >= 2 &&
                !(visible.size >= 6 && linked.length * 2 > visible.size);
        };
        const bridgeWeight = (term) => {
            const df = byTerm.get(term)?.length || 1;
            const r = rarity(term);
            return (r * r) * computeHubDamp(df, visible.size, { softRatio: 0.06, hardRatio: 0.22 });
        };
        const hop1SeedMap = new Map();
        for (const seed of sortedSeeds.slice(0, 3)) hop1SeedMap.set(seed.factId, seed);
        if (!usedLlmRerank) {
            for (const seed of visibleBridgeSeeds) {
                if (!hop1SeedMap.has(seed.factId)) hop1SeedMap.set(seed.factId, seed);
            }
        }
        let seedIdx = 0;
        for (const seed of hop1SeedMap.values()) {
            const seedRankDecay = 1 / (1 + 0.55 * seedIdx++);
            const sb = seed.scoreBreakdown;
            const hasSignal = !sb || (sb.lexical || 0) > 0 || (sb.vector || 0) >= 0.3 ||
                (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
                (sb.anchorBoost || 0) > 0 || (sb.pathBoost || 0) > 0 || sb.learnedTriggerHit ||
                (sb.concept || 0) >= 0.35 || Number.isFinite(Number(sb.llmScore));
            if (!hasSignal) continue;
            const anchors = new Set(seed.entities.map(name => name.trim().toLowerCase()));
            for (const term of visible.get(seed.factId).terms) {
                if (queryTerms.has(term) && term.length > 1 && (!querySignals.focusText || containsLabel(topicQuery, term))) anchors.add(term);
            }
            for (const term of anchors) {
                if (!allowedTerm(term)) continue;
                const bw = bridgeWeight(term);
                for (const id of byTerm.get(term)) {
                    addPath(id, term, 1, bw * Math.max(0, seed.score) * seedRankDecay * 0.75, seed.factId);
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
                const bw = bridgeWeight(ent);
                for (const id of byTerm.get(ent)) {
                    if (id === h1Id) continue;
                    addPath(id, ent, 2, Math.min(1, pathWeight(info)) * bw * 0.45, h1Id);
                }
            }
        }
        for (const [id, info] of neighbors.entries()) {
            const baseFact = candidateMap.get(id);
            const strongest = [...info.paths.values()].sort((a, b) => b.weight - a.weight)[0];
            const weight = pathWeight(info);
            links.push({
                fact: { ...baseFact, score: baseFact.score * (info.hop === 1 ? 0.75 : 0.45) },
                via: strongest.term, weight, fromVisibleBridge: Boolean(info.fromVisibleBridge)
            });
        }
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

        // 同楼层核心事实拉齐（Sibling Fact Pull-in）：严格限定在同一可见子图与同一 eventId 内，且不复活被精排显式淘汰的事实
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
                if (selectedIds.has(c.factId) || rerankRejectedIds.has(c.factId) || redundant.has(c.factId) || c.isSupersededInNpcMind) continue;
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

        if (hasVisibleFilter && fallbackToVisible && !usedLlmRerank) {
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
            runnerUpCandidates
        });
    }
    return { activeFacts, coreFacts, historicalFacts };
}
