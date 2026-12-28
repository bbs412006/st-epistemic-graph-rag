import { RECALL_V2_WEIGHTS, buildRecallStrengthIndex, buildSelfNameSet, computeRoleSalience, computeRrfScores } from './recall_signals.js';
import { formatRelativeTimeOffset, parseStoryDayKey, validEmbedding, words } from './graph_primitives.js';
import { containsLabel } from './recall_paths.js';
import { inferRelationPolarity, RELATION_POLARITY_META } from './relation_history.js';
import { classifyMemoryTier, collectProtectedAnchorFactIds } from './memory_tiers.js';

const RELATION_POLARITY_WEIGHT = Object.freeze(Object.fromEntries(
    Object.entries(RELATION_POLARITY_META).map(([k, v]) => [k, v.weight])
));

// Score the authorized account while the query vector is in flight.
export function scoreLocalEvidence(view, evidence, vector) {
    const { graph, currentMsgId, queryContext, resolvedNpc, npcEdges, rOpts } = view;
    const { visible, byTerm, conceptDf, query, supersededIds, querySignals, weightedTerms, topicQuery } = evidence;
    const { space, canRankByVector } = vector;
    const vectorRows = [];
    const candidateMap = new Map();
    const foldedCandidates = [];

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

    // 阶段 2: 关系感知召回索引（严格限定在 resolvedNpc 本人当前有效关系与已授权 visible 事实池内）
    const activeRelationTargets = new Map();
    const relationAnchorFacts = new Map();
    if (!querySignals.isChitchat && typeof graph.getNpcRelationsAtFloor === 'function') {
        const npcRels = graph.getNpcRelationsAtFloor(resolvedNpc, currentMsgId, false) || {};
        const presentSet = new Set();
        for (const rawP of (Array.isArray(queryContext?.presentNpcs) ? queryContext.presentNpcs : [])) {
            const p = typeof rawP === 'string' ? rawP.trim() : '';
            if (!p) continue;
            presentSet.add(p);
            const resP = graph.resolveNpcId?.(p);
            if (resP) presentSet.add(resP);
        }
        const ownerObj = graph.npcs?.get?.(resolvedNpc);
        for (const [targetId, rel] of Object.entries(npcRels)) {
            if (!targetId || targetId === resolvedNpc || !rel || typeof rel !== 'object') continue;
            if (!rel.kind && !rel.stance && !rel.trust && !rel.note && !rel.keyFactIds?.length) continue;
            const targetNpc = graph.npcs?.get?.(targetId);
            const targetName = targetNpc?.name || targetId;
            const rawLabels = [
                targetId,
                targetName,
                ...(typeof graph.getUniqueAliasesForNpc === 'function' ? (graph.getUniqueAliasesForNpc(targetId) || []) : [])
            ];
            const labels = [...new Set(rawLabels
                .map(l => (typeof l === 'string' ? l.trim().toLowerCase() : ''))
                .filter(l => l.length >= 2))];
            const isPresent = presentSet.has(targetId) || presentSet.has(targetName);
            const isMentioned = labels.some(lbl => containsLabel(currentTurnTextLower, lbl) || containsLabel(topicQuery, lbl));
            if (!isPresent && !isMentioned) continue;

            const pol = rel.polarity || inferRelationPolarity(rel);
            const basePolWeight = RELATION_POLARITY_WEIGHT[pol] ?? 0.45;
            const weight = Math.min(1.0, basePolWeight + (isMentioned ? 0.10 : 0));
            activeRelationTargets.set(targetId, { targetId, targetName, weight, labels });

            const anchorIds = new Set(Array.isArray(rel.keyFactIds) ? rel.keyFactIds : []);
            const storedRec = ownerObj?.relations?.[targetId];
            if (Array.isArray(storedRec?.revisions)) {
                for (const rev of storedRec.revisions) {
                    if (!rev || rev.revoked) continue;
                    if (Number.isFinite(currentMsgId) && Number.isInteger(rev.floor) && rev.floor > currentMsgId) continue;
                    if (rev.evidenceFactId) anchorIds.add(rev.evidenceFactId);
                    if (Array.isArray(rev.keyFactIds)) {
                        for (const fid of rev.keyFactIds) anchorIds.add(fid);
                    }
                }
            }
            for (const fid of anchorIds) {
                if (!fid || !visible.has(fid) || supersededIds.has(fid)) continue;
                const prev = relationAnchorFacts.get(fid);
                if (!prev || prev.weight < weight) {
                    relationAnchorFacts.set(fid, { weight, targetId, targetName });
                }
            }
        }
    }

    // 相对时间词定向加权（昨天/昨晚/前天/今天）
    const currentStoryTime = graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '';
    const currentFloor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : null;
    const asksYesterday = !querySignals.isChitchat && /昨天|昨日|昨晚|昨夜|前一晚|昨天晚上/.test(currentTurnTextLower);
    const asksNight = asksYesterday && /晚|夜/.test(currentTurnTextLower);
    const asksDayBeforeYesterday = !querySignals.isChitchat && /前天|前晚|前日/.test(currentTurnTextLower);
    const asksToday = !querySignals.isChitchat && /今天|今早|今晚|刚才|刚刚/.test(currentTurnTextLower);
    const hasRelativeTimeCue = Boolean(currentStoryTime && (asksYesterday || asksDayBeforeYesterday || asksToday));

    function combine(similarity, lexicalScore, conceptScore, base, salience, multiplier, adjustment) {
        const directRel = Math.max(0, similarity, lexicalScore, conceptScore * 0.65);
        const gate = 0.25 + 0.75 * Math.min(1, directRel / 0.25);
        return Math.max(0, (wVector * similarity + base + salience * gate) * multiplier + adjustment);
    }

    const tierAnchors = collectProtectedAnchorFactIds(graph);
    const scorePartsByFact = rOpts.rrfFusion && canRankByVector ? new Map() : null;
    for (const [factId, { fact, edge, text, terms, entities, focalFieldTerms, strongFieldTerms, keywordFieldTerms, secondaryFieldTerms, concepts, thread }] of visible) {
        const isSupersededInNpcMind = supersededIds.has(factId);

        let overlap = 0;
        let topicOverlap = 0;
        for (const term of terms) {
            const weight = weightedTerms.get(term);
            if (weight) {
                // P0 #4 + P2 #11: 结构化字段加权（焦点主实体/学习词 ×1.75、普通实体 ×1.55、关键词 ×1.30、次要实体/复合尾词 ×1.10、正文分词 ×1.0）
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

        let timeBoost = 0;
        if (hasRelativeTimeCue && fact.timestamp && !edge.distortedContent && !fact.isEpisode) {
            const rel = formatRelativeTimeOffset(fact.timestamp, currentStoryTime, {
                factFloor: fact.messageId,
                currentFloor
            });
            if (asksYesterday && rel === '昨天') {
                timeBoost += 0.22;
                if (asksNight) {
                    const parsed = parseStoryDayKey(fact.timestamp);
                    if ((parsed?.periodRank != null && (parsed.periodRank >= 1080 || parsed.periodRank <= 240)) ||
                        /(?:夜|晚|黄昏|傍晚|凌晨|午夜|子夜)/.test(fact.timestamp)) {
                        timeBoost += 0.12;
                    }
                }
            } else if (asksDayBeforeYesterday && rel === '前天') {
                timeBoost += 0.25;
            } else if (asksToday && rel.startsWith('今天')) {
                timeBoost += 0.15;
            }
        }

        const conceptWeight = (!canRankByVector && lexicalScore < 0.15) ? 0.16 : 0.06;
        const conceptBoost = conceptScore * conceptWeight;

        const staleCount = Math.max(0, Math.min(3, Number(edge.staleCount) || 0));
        const staleMultiplier = staleCount >= 2 ? 0.40 : (staleCount === 1 ? 0.60 : 1.0);
        const statusMultiplier = (isSupersededInNpcMind ? 0.35 : 1.0) * staleMultiplier;
        const priority = thread ? 0.05 * thread.importance : 0;
        const NOISE_PENALTIES = [0, 0.05, 0.11, 0.18, 0.26, 0.35];
        const noisePenalty = NOISE_PENALTIES[Math.max(0, Math.min(5, Number(edge.noiseCount) || 0))];
        const hitCount = Math.max(0, Math.min(6, Number(edge.hitCount) || 0));
        let hitBoost = 0;
        if (!querySignals.isChitchat && hitCount > 0) {
            if (edge.hitScope === 'scene') {
                const factLoc = String(graph.events?.get(fact.eventId)?.location || '').trim().toLowerCase();
                const curLoc = String(queryContext?.currentLocation || '').trim().toLowerCase();
                const sameScene = Boolean(factLoc && curLoc && (curLoc.includes(factLoc) || factLoc.includes(curLoc)));
                const entHit = entities.some(e => {
                    const low = String(e || '').trim().toLowerCase();
                    return low.length >= 2 && !selfNameTokens.has(low) && containsLabel(currentTurnTextLower, low);
                });
                hitBoost = (sameScene || entHit)
                    ? Math.min(0.14, hitCount * 0.035)
                    : Math.min(0.05, hitCount * 0.015);
            } else {
                hitBoost = Math.min(0.14, hitCount * 0.035);
            }
        }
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
        const avoidTriggerHit = !learnedTriggerHit && Array.isArray(edge.negativeTriggers) && edge.negativeTriggers.some(nt => {
            const n = typeof nt === 'string' ? nt.trim().toLowerCase() : '';
            return Boolean(n && (containsLabel(currentTurnTextLower, n) || containsLabel(topicQuery, n)));
        });
        const avoidPenalty = avoidTriggerHit ? 0.14 : 0;
        if (edge.leakFlag && (!edge.leakFlag.status || edge.leakFlag.status === 'quarantined')) continue;
        const feedbackBoost = learnedTriggerHit ? 0.12 : 0;
        const turnBoost = querySignals.turnBoost?.get(factId) || 0;
        const referenceBoost = querySignals.referenceBoost?.get(factId) || 0;
        let relationBoost = 0;
        if (!querySignals.isChitchat && !isSupersededInNpcMind) {
            const directAnchor = relationAnchorFacts.get(factId);
            if (directAnchor) {
                relationBoost = 0.14 * directAnchor.weight;
            } else if (activeRelationTargets.size > 0 && (fact.category === 'relation' || concepts?.has('relationship_emotion'))) {
                const textLower = text.toLowerCase();
                let maxTargetWeight = 0;
                for (const info of activeRelationTargets.values()) {
                    const hit = info.labels.some(lbl =>
                        strongFieldTerms?.has(lbl) ||
                        entities.some(e => e.toLowerCase() === lbl) ||
                        containsLabel(textLower, lbl)
                    );
                    if (hit && info.weight > maxTargetWeight) maxTargetWeight = info.weight;
                }
                if (maxTargetWeight > 0) relationBoost = 0.08 * maxTargetWeight;
            }
            if (relationBoost > 0) {
                relationBoost = Math.min(0.18, relationBoost);
                if (noisePenalty > 0) relationBoost *= Math.max(0.25, 1 - noisePenalty * 4);
            }
        }
        const memoryTier = classifyMemoryTier(graph, fact, edge, { anchors: tierAnchors });
        const tierMultiplier = (visible.size >= 16 && !querySignals.isChitchat && memoryTier === 'transient' && !learnedTriggerHit) ? 0.88 : 1.0;
        const tierSalienceBonus = (visible.size >= 16 && !querySignals.isChitchat && memoryTier === 'long_term') ? 0.02 : 0;
        const effectiveStatusMultiplier = statusMultiplier * tierMultiplier;
        const base = wLexical * lexicalScore + wRecency * recencyScore + turnBoost + referenceBoost + conceptBoost + coordBonus + timeBoost + relationBoost;
        const baseNoLex = wRecency * recencyScore + turnBoost + referenceBoost + conceptBoost + coordBonus + timeBoost + relationBoost;
        const salience = wSalience * salienceScore + wStrength * strengthNorm + hitBoost + tierSalienceBonus;
        const adjustment = priority * effectiveStatusMultiplier + feedbackBoost * effectiveStatusMultiplier - noisePenalty - avoidPenalty;
        const finalScore = combine(lexicalScore, lexicalScore, conceptScore, base, salience, effectiveStatusMultiplier, adjustment);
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
            memoryTier,
            ...(fact.isEpisode ? { isEpisode: true } : {}),
            ...(Array.isArray(fact.floorRange) ? { floorRange: fact.floorRange } : {}),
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
                memoryTier,
                ...(thread && { threadStatus: thread.status, threadBoost: priority }),
                strength: Math.round(strengthNorm * 1000) / 1000,
                mentionCount: stInfo ? stInfo.mentionCount : 0,
                episodeBoost: 0,
                expanded: querySignals.expandedTerms.length > 0,
                isAnaphora: querySignals.isAnaphora,
                ...(isTemporalRetrospective ? { isTemporal: true } : {}),
                ...(timeBoost > 0 ? { timeBoost: Math.round(timeBoost * 1000) / 1000 } : {}),
                ...(relationBoost > 0 ? { relationBoost: Math.round(relationBoost * 1000) / 1000 } : {}),
                ...(conceptScore > 0 ? { concept: Math.round(conceptScore * 1000) / 1000 } : {}),
                ...(coordBonus > 0 ? { coordBonus: Math.round(coordBonus * 1000) / 1000 } : {}),
                ...(turnBoost && { turnBoost }),
                ...(referenceBoost && { referenceBoost: Math.round(referenceBoost * 1000) / 1000 }),
                ...(learnedTriggerHit ? { learnedTriggerHit: true } : {}),
                ...(currentTurnLearnedTriggerHit ? { currentTurnLearnedTriggerHit: true } : {}),
                ...(hitBoost > 0 ? { hitBoost: Math.round(hitBoost * 1000) / 1000 } : {}),
                ...(noisePenalty > 0 ? { noisePenalty: Math.round(noisePenalty * 1000) / 1000 } : {}),
                ...(avoidPenalty > 0 ? { avoidPenalty: Math.round(avoidPenalty * 1000) / 1000 } : {}),
                ...(staleMultiplier < 1 ? { staleMultiplier } : {})
            }
        };

        const parentEntry = fact.consolidatedInto ? visible.get(fact.consolidatedInto) : null;
        if (parentEntry?.fact?.isEpisode && !isSupersededInNpcMind && !supersededIds.has(fact.consolidatedInto)) {
            const folded = {
                ...candObj,
                fact,
                edge,
                terms,
                text,
                parentEpisodeId: fact.consolidatedInto,
                vectorSim: 0
            };
            foldedCandidates.push(folded);
            if (canRankByVector) {
                const stored = edge.distortedContent
                    ? (edge.distortedEmbeddingSpace === space && edge.distortedEmbedding)
                    : (fact.embeddingSpace === space && fact.embedding);
                if (stored) vectorRows.push({ folded, stored });
            }
        } else {
            candidateMap.set(factId, candObj);
            scorePartsByFact?.set(factId, {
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
    }
    return { vectorRows, candidateMap, foldedCandidates, selfNames, wVector, wLexical, isTemporalRetrospective, rarity,
        queryConcepts, combine, scorePartsByFact, relationAnchorFacts };
}

// Only candidates with a comparable embedding participate in vector ranks.
export function fuseVectorScores(view, evidence, vector, local, rawVector) {
    const { graph, rOpts } = view;
    const { querySignals } = evidence;
    const { provider, space, revision } = vector;
    const { vectorRows, candidateMap, wVector, wLexical, combine, scorePartsByFact } = local;
    const queryVec = rawVector && graph.embedder === provider && space === provider.spaceId &&
        provider.revision === revision && validEmbedding(rawVector, provider.dimension) ? rawVector : null;
    let vectorComparisons = 0, dimensionMismatch = false;
    const realVecMap = new Map();

    if (queryVec) {
        for (const row of vectorRows) {
            if (row.stored.length !== queryVec.length) { dimensionMismatch = true; continue; }
            const score = provider.cosineSimilarity(queryVec, row.stored);
            if (!Number.isFinite(score)) continue;
            if (row.folded) {
                row.folded.vectorSim = score;
                continue;
            }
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
    return { queryVec, vectorComparisons, dimensionMismatch, useRrf, effectiveIsChitchat };
}
