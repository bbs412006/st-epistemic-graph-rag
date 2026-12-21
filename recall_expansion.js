import { computeHubDamp } from './recall_signals.js';
import { containsLabel } from './recall_paths.js';

export function expandEvidenceLinks(view, evidence, local, selection, ranked) {
    const { graph, topK, visibleFullFloors, hiddenFloorCeiling, fallbackToVisible, resolvedNpc } = view;
    const { visible, byTerm, queryTerms, querySignals, topicQuery } = evidence;
    const { candidateMap, selfNames, rarity } = local;
    const { redundant, activePoolSorted, isVisibleFloorExempt, hasVisibleFilter, nonVisibleCandidates,
        visibleCandidates, visibleBridgeSeeds, visibleBridgeIds, coreFacts, latestHiddenFloor } = selection;
    const { effectiveIsChitchat, sortedSeeds, usedLlmRerank, rerankRejectedIds } = ranked;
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
    return { activeFacts, links };
}
