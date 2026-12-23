// A shared display row is allowed only after per-recipient relevance and
// an independent check of the current evidence for every holder.
import { threadHint } from './narrative_threads.js';

export function filterSceneEvidence({ graph, rawByNpc, queries, currentMsgId, npcs, topK, focusSet }) {
    for (const rec of rawByNpc) {
        const live = item => graph._liveRecall(rec.npc, item, currentMsgId ?? Infinity);
        rec.activeFacts = rec.activeFacts.filter(live);
        rec.historicalFacts = rec.historicalFacts.filter(live);
    }

    // 群像相关性噪声过滤：仅作用于真实打分条目（带 scoreBreakdown），绝不干扰单元测试 mock 或指代追问
    // A stronger result in an inaccessible scene must not raise another
    // recipient's relevance threshold or override their chitchat gate.
    const statsByQuery = new Map();
    const itemTopicLex = (it) => {
        const b = it?.scoreBreakdown;
        if (!b) return 0;
        return Number.isFinite(Number(b.topicLexical)) ? Number(b.topicLexical) : (Number(b.lexical) || 0);
    };
    for (const rec of rawByNpc) {
        const key = queries.get(rec.npc).queryText;
        const stats = statsByQuery.get(key) || { bestSceneScore: 0, bestSceneLexical: 0, anyAnaphora: false, anyUsedVector: false };
        stats.anyAnaphora ||= Boolean(rec.meta?.isAnaphora);
        stats.anyUsedVector ||= Boolean(rec.meta?.usedVector);
        for (const item of rec.activeFacts) {
            stats.bestSceneScore = Math.max(stats.bestSceneScore, Number(item?.score) || 0);
            stats.bestSceneLexical = Math.max(stats.bestSceneLexical, itemTopicLex(item));
            stats.anyAnaphora ||= Boolean(item?.scoreBreakdown?.isAnaphora);
        }
        statsByQuery.set(key, stats);
    }

    const filterNpcActiveFacts = (rec) => {
        const key = queries.get(rec.npc).queryText;
        const { bestSceneScore, bestSceneLexical, anyAnaphora, anyUsedVector } = statsByQuery.get(key);
        const hasQueryText = Boolean(key.trim());
        const list = rec.activeFacts;
        if (!list.length || !hasQueryText || anyAnaphora) return list;
        const hasScored = list.some(it => it && typeof it.scoreBreakdown === 'object' && it.scoreBreakdown !== null);
        if (!hasScored) return list;

        const usedVec = Boolean(rec.meta?.usedVector || anyUsedVector);
        const seedOnlyList = list.filter(x => !x?.isHopExpanded);
        const effectivePoolSize = Number.isFinite(Number(rec.meta?.candidatePoolCount))
            ? Number(rec.meta.candidatePoolCount)
            : (Number(rec.meta?.visibleCount) || seedOnlyList.length);
        const minTopicLex = bestSceneLexical > 0
            ? Math.min(usedVec ? 0.20 : 0.14, bestSceneLexical * (usedVec ? 0.24 : 0.18))
            : 0;
        const smallPoolLimit = usedVec ? 4 : 6;
        const keptSeeds = [];
        const keptSeedEntities = new Set();
        const keptEventIds = new Set();
        const deferredSeeds = [];
        const hopCandidates = [];
        const registerKept = (it) => {
            keptSeeds.push(it);
            const fObj = graph.facts.get(it.factId);
            if (fObj?.eventId) keptEventIds.add(fObj.eventId);
            if (Array.isArray(it.entities)) {
                for (const ent of it.entities) {
                    if (typeof ent === 'string' && ent.trim()) keptSeedEntities.add(ent.trim().toLowerCase());
                }
            }
        };

        for (const it of list) {
            if (!it?.scoreBreakdown || it.isCore || it.isRecentSpine || it.isEpisodeAnchor || it.isParentPulled || it.drilledDetails?.length) {
                registerKept(it);
                continue;
            }
            if (it.scoreBreakdown.focusedPath || it.scoreBreakdown.identityBoost || it.scoreBreakdown.reunionBoost || (it.scoreBreakdown.timeBoost || 0) > 0) {
                registerKept(it);
                continue;
            }
            if (it.isHopExpanded && !it.isSiblingPulled) {
                hopCandidates.push(it);
                continue;
            }
            // Codex #8 修复：已由副 API 语义精排显式通过的种子直接保留，避免本地字面阈值反手推翻语义判断
            const passedLlmRerank = Boolean(
                rec.meta?.usedLlmRerank &&
                Number.isFinite(Number(it.llmRerankScore ?? it.scoreBreakdown?.llmScore))
            );
            if (passedLlmRerank) {
                registerKept(it);
                continue;
            }
            const lex = itemTopicLex(it);
            const sc = Number(it.score) || 0;
            const sb = it.scoreBreakdown;
            const hasDirectSignal = (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
                Boolean(sb.learnedTriggerHit) || (sb.episodeBoost || 0) > 0;
            const hasSalientThread = !rec.isCompanion && !usedVec && (sb.threadBoost || 0) > 0 && sc >= bestSceneScore * 0.65;
            let keep = false;
            if (rec.isCompanion) {
                // 非本轮焦点的同场伴随角色：仅保留确实与本轮话题/焦点实体相关的高信噪比记忆，滤除无关早期噪音
                keep = hasDirectSignal || (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.45, bestSceneScore * 0.82));
            } else if (npcs.length >= 2) {
                if (bestSceneLexical > 0) {
                    // 小候选池保留非伴随角色记忆（避免裁掉开局私有秘密），进入多话题长聊后再滤除零相关尾随噪声
                    keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                        (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.38, bestSceneScore * 0.74));
                } else {
                    keep = !usedVec || sc >= bestSceneScore * 0.72;
                }
            } else {
                if (bestSceneLexical > 0) {
                    keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                        (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.36, bestSceneScore * 0.70));
                } else {
                    keep = true;
                }
            }
            if (keep) {
                registerKept(it);
            } else {
                deferredSeeds.push(it);
            }
        }

        // 同事件连贯性保护：若另一条候选与已命中的核心事实属于同一事件（同一场戏的先后动作），一并保留防止断章取义
        if (keptEventIds.size > 0 && deferredSeeds.length > 0) {
            for (const it of deferredSeeds) {
                const fObj = graph.facts.get(it.factId);
                if (fObj?.eventId && keptEventIds.has(fObj.eventId)) {
                    registerKept(it);
                }
            }
        }

        // 对单角色场景或显式焦点角色做平滑保底；无向量时避免仅凭 1 条字面擦边命中就饿死召回量，同时绝不复活伴随角色的无关噪声
        const shouldFloorNpc = npcs.length === 1 || focusSet.has(rec.npc);
        if (shouldFloorNpc) {
            const minKeep = !usedVec
                ? (npcs.length === 1 ? Math.min(4, topK, seedOnlyList.length) : Math.min(3, topK, seedOnlyList.length))
                : (keptSeeds.length === 0
                    ? (npcs.length === 1 ? Math.min(3, seedOnlyList.length) : Math.min(2, seedOnlyList.length))
                    : (npcs.length === 1 && bestSceneLexical === 0 ? Math.min(3, seedOnlyList.length) : 0));
            if (keptSeeds.length < minKeep) {
                const seedIds = new Set(keptSeeds.map(x => x.factId));
                for (const it of seedOnlyList) {
                    if (keptSeeds.length >= minKeep) break;
                    if (!seedIds.has(it.factId)) {
                        registerKept(it);
                        seedIds.add(it.factId);
                    }
                }
            }
        }

        const keptHops = [];
        const maxHops = rec.isCompanion ? 1 : 4;
        for (const hop of hopCandidates) {
            if (keptHops.length >= maxHops) break;
            const via = typeof hop.viaEntity === 'string' ? hop.viaEntity.trim().toLowerCase() : '';
            const lex = itemTopicLex(hop);
            if (hop.fromVisibleBridge || (keptSeeds.length > 0 && (lex > 0 || !via || keptSeedEntities.has(via)))) {
                keptHops.push(hop);
            }
        }
        return [...keptSeeds, ...keptHops];
    };

    const filteredByNpc = rawByNpc.map(rec => ({ rec, filteredActive: filterNpcActiveFacts(rec) }));
    // Keep the empty-list fallback and visibility synchronization inside
    // each query. One recalled version cannot revive a different account.
    const groups = new Map();
    for (const entry of filteredByNpc) {
        const key = queries.get(entry.rec.npc).queryText;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
    }
    for (const group of groups.values()) {
        if (group.every(x => x.filteredActive.length === 0)) {
            const top = group.flatMap(row => row.rec.activeFacts.filter(x => !x?.isHopExpanded)
                .map(item => ({ row, item })))
                .sort((a, b) => (Number(b.item.score) || 0) - (Number(a.item.score) || 0))
                .slice(0, 2);
            for (const { row, item } of top) row.filteredActive.push(item);
        }
        if (group.length < 2) continue;
        const account = item => JSON.stringify([item.factId, item.effectiveText]);
        const shared = new Set(group.flatMap(x => x.filteredActive.map(account)));
        for (const { rec, filteredActive } of group) {
            const existing = new Set(filteredActive.map(it => it.factId));
            for (const item of rec.activeFacts) {
                if (!existing.has(item.factId) && shared.has(account(item))) {
                    filteredActive.push(item);
                    existing.add(item.factId);
                }
            }
        }
    }
    return filteredByNpc;
}

export function groupSceneEvidence({ graph, filteredByNpc, currentMsgId, focusSet, outRecallDetails }) {
    const factHolders = new Map(); // factId -> { holders: Set<npc>, items: Map<npc, item> }
    for (const { rec, filteredActive } of filteredByNpc) {
        if (Array.isArray(outRecallDetails)) {
            outRecallDetails.push({
                npcId: rec.npc,
                activeFacts: filteredActive,
                historicalFacts: rec.historicalFacts,
                meta: rec.meta
            });
        }
        for (const item of filteredActive) {
            if (!factHolders.has(item.factId)) {
                factHolders.set(item.factId, { holders: new Set(), items: new Map() });
            }
            const entry = factHolders.get(item.factId);
            entry.holders.add(rec.npc);
            entry.items.set(rec.npc, item);
        }
    }

    const sharedEntries = [];
    const privateEntriesByNpc = new Map();
    const pushPrivate = (npc, entry) => {
        if (!privateEntriesByNpc.has(npc)) privateEntriesByNpc.set(npc, []);
        privateEntriesByNpc.get(npc).push(entry);
    };

    for (const [factId, { holders, items }] of factHolders) {
        const fact = graph.facts.get(factId);
        // 仅将「无失真、无冲突传言、非虚假谣言/未证实推测且可见正文完全一致」的多角色合并为共有事实；
        // 只合并亲历。即使转述与原文完全一致，也要保留听说者和消息来源。
        const shareableGroups = new Map();
        const strictlyPrivate = [];
        for (const npc of holders) {
            const item = items.get(npc);
            const edge = graph._evidenceAt(npc, factId, currentMsgId);
            const canShare = !edge?.distortedContent &&
                !item.conflictRumor &&
                // A's guess about B is private even when both saw the event.
                !(item.injectSecondOrder && item.secondOrderAware?.some(a => a.stance)) &&
                ['ACTOR', 'WITNESS'].includes(item.sourceType);
            if (!canShare) {
                strictlyPrivate.push({ npc, item, edge });
                continue;
            }
            const shareKey = JSON.stringify([
                String(item.effectiveText || '').trim(),
                Boolean(item.globallyOutdatedButNpcUnaware)
            ]);
            if (!shareableGroups.has(shareKey)) shareableGroups.set(shareKey, []);
            shareableGroups.get(shareKey).push(npc);
        }

        for (const group of shareableGroups.values()) {
            // 组内按焦点角色优先、得分从高到低排序，取最具代表性的样本
            const sortedGroup = [...group].sort((a, b) =>
                (Number(focusSet.has(b)) - Number(focusSet.has(a))) ||
                ((items.get(b)?.score || 0) - (items.get(a)?.score || 0))
            );
            const sample = items.get(sortedGroup[0]);
            const chronologicalFact = fact || {
                id: factId,
                messageId: sample.messageId,
                orderIndex: sample.orderIndex ?? 0,
                timestamp: sample.timestamp
            };
            if (group.length >= 2) {
                const maxScore = Math.max(...group.map(n => Number(items.get(n)?.score) || 0));
                const hasFocus = group.some(n => focusSet.has(n));
                const isCore = group.some(n => Boolean(items.get(n)?.isCore));
                const sharedDetails = [];
                const seenDetailIds = new Set();
                for (const hNpc of group) {
                    const it = items.get(hNpc);
                    if (!Array.isArray(it?.drilledDetails)) continue;
                    for (const dc of it.drilledDetails) {
                        if (!dc?.factId || seenDetailIds.has(dc.factId)) continue;
                        seenDetailIds.add(dc.factId);
                        const childFact = graph.facts.get(dc.factId);
                        let allHoldersSafe = Boolean(childFact && !graph.isFactSourceDeleted?.(childFact));
                        if (allHoldersSafe) {
                            for (const checkNpc of group) {
                                const hEdge = graph._evidenceAt(checkNpc, dc.factId, currentMsgId);
                                if (!hEdge || hEdge.distortedContent || hEdge.conflictRumor ||
                                    !['ACTOR', 'WITNESS'].includes(hEdge.sourceType) ||
                                    (hEdge.learnedAtMsg ?? childFact.messageId ?? 0) > currentMsgId) {
                                    allHoldersSafe = false;
                                    break;
                                }
                            }
                        }
                        if (allHoldersSafe) {
                            sharedDetails.push(dc);
                        } else if (childFact && !graph.isFactSourceDeleted?.(childFact)) {
                            for (const checkNpc of group) {
                                const hEdge = graph._evidenceAt(checkNpc, dc.factId, currentMsgId);
                                if (!hEdge || (hEdge.learnedAtMsg ?? childFact.messageId ?? 0) > currentMsgId) continue;
                                const list = privateEntriesByNpc.get(checkNpc) || [];
                                if (!list.some(pe => pe.factId === dc.factId)) {
                                    pushPrivate(checkNpc, {
                                        factId: dc.factId,
                                        item: {
                                            ...dc,
                                            effectiveText: hEdge.distortedContent || childFact.content || dc.effectiveText,
                                            sourceType: hEdge.sourceType,
                                            sourceNpc: hEdge.sourceNpc,
                                            confidence: hEdge.confidence,
                                            ...(hEdge.conflictRumor && { conflictRumor: hEdge.conflictRumor })
                                        },
                                        fact: childFact,
                                        edge: hEdge,
                                        score: Number(it?.score) || 0,
                                        isCore: Boolean(childFact.isCore),
                                        hasFocus: focusSet.has(checkNpc)
                                    });
                                }
                            }
                        }
                    }
                }
                sharedDetails.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
                sharedEntries.push({
                    factId,
                    holders: new Set(group), // 保留 npcs 出现顺序（保证如 甲、丙 共知 顺序稳定）
                    threadLabel: group.every(n => threadHint(items.get(n)) === threadHint(sample)) ? threadHint(sample) : '',
                    sample,
                    ...(sharedDetails.length ? { drilledDetails: sharedDetails } : {}),
                    fact: chronologicalFact,
                    edge: null,
                    score: maxScore,
                    isCore,
                    hasFocus
                });
            } else {
                const npc = group[0];
                const item = items.get(npc);
                const edge = graph._evidenceAt(npc, factId, currentMsgId) || { learnedAtMsg: item.learnedAtMsg };
                pushPrivate(npc, {
                    factId,
                    item,
                    ...(Array.isArray(item?.drilledDetails) && item.drilledDetails.length ? { drilledDetails: item.drilledDetails } : {}),
                    fact: chronologicalFact,
                    edge,
                    score: Number(item?.score) || 0,
                    isCore: Boolean(item?.isCore),
                    hasFocus: focusSet.has(npc)
                });
            }
        }

        for (const { npc, item, edge } of strictlyPrivate) {
            const chronologicalFact = fact || {
                id: factId,
                messageId: item.messageId,
                orderIndex: item.orderIndex ?? 0,
                timestamp: item.timestamp
            };
            pushPrivate(npc, {
                factId,
                item,
                ...(Array.isArray(item?.drilledDetails) && item.drilledDetails.length ? { drilledDetails: item.drilledDetails } : {}),
                fact: chronologicalFact,
                edge: edge || { learnedAtMsg: item.learnedAtMsg },
                score: Number(item?.score) || 0,
                isCore: Boolean(item?.isCore),
                hasFocus: focusSet.has(npc)
            });
        }
    }

    return { sharedEntries, privateEntriesByNpc, factHolders };
}
