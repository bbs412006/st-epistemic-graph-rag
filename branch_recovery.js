// Rollback, selection of a swipe, deletion, truncation and dependent evidence.
import {aliasSnapshot, updateAliasSources} from './alias_sources.js';
import { retractProfileSources } from './role_profiles.js';
import { addEvidence, cloneEvidence, removeEvidence, shiftEvidence } from './knowledge_history.js';
import { feedbackSnapshot, removeFeedback, restoreFeedback, shiftAliasesAfterFloorDeletion } from './recall_feedback.js';
import { rollbackAutoLeakCorrectionsAtFloor, shiftAutoLeakCorrectionsAfterDelete, truncateAutoLeakCorrectionsFromFloor } from './leak_review.js';
import { rollbackCompactedAtFloor, shiftCompactedAfterDelete, truncateCompactedFromFloor } from './memory_tiers.js';
import { emptyNpcProfile, hasOwn, sanitizeSelfTitle } from './graph_primitives.js';
import { mergeUsageLogs } from './address_usage.js';
import { readRelation } from './relation_history.js';
import { copyBeliefs, updateAllBeliefs } from './perspective_beliefs.js';
import { receiptSnapshot } from './recall_counts.js';
import { appendCommitment, normalizeCommitment, rebaseCommitment, snapshotCommitments } from './commitment_history.js';
import { reconcileConsolidatedEpisodes, unconsolidateEpisodesTouching } from './episode_consolidation.js';

function formatSummaryCode(floor) {
    return 'H' + String(Math.max(0, Number.isInteger(floor) ? floor : 0)).padStart(4, '0');
}

function cloneSummary(rec) {
    if (!rec || typeof rec !== 'object') return null;
    return {
        ...rec,
        segments: Array.isArray(rec.segments)
            ? rec.segments.map(seg => ({
                ...seg,
                participants: Array.isArray(seg?.participants) ? [...seg.participants] : [],
                factIds: Array.isArray(seg?.factIds) ? [...seg.factIds] : []
            }))
            : []
    };
}


/**
 * D5 / #10：三红某大总结批次因删楼失效后，保留已转换记忆记录供面板审计并标记 sourceDeleted（停用召回/注入），
 * 同时释放恢复楼层的覆盖标记、清理失效事实的 recallLog 并失效事件段缓存。
 */
export function markTransamBatchInvalidated(graph, batchId, restoredFloors = [], currentStamp = null, currentSwipe = null) {
    let markedEvents = 0;
    const invalidatedEventIds = new Set();
    const needle = batchId ? JSON.stringify(String(batchId)) : '';
    const restoredSet = new Set((Array.isArray(restoredFloors) ? restoredFloors : []).filter(Number.isInteger));
    const hasOverlap = (refs) => restoredSet.size > 0 && Array.isArray(refs) &&
        refs.some(([f, stamp]) => restoredSet.has(f) && (currentStamp === null || stamp !== currentStamp));
    const wrongSwipe = source => currentSwipe != null && source.swipe != null &&
        source.swipe !== currentSwipe && Array.isArray(source.refs) &&
        source.refs.some(pair => restoredSet.has(pair?.[0]));
    for (const ev of graph.events.values()) {
        if (ev.backfill && (batchId || !ev.backfill.sourceDeleted)) {
            // Retiring a summary does not retire a direct extraction of
            // its unchanged original. Edits still check the row stamp.
            if (batchId && currentStamp === null && !ev.backfill.book &&
                String(ev.id).startsWith('eg-backfill:["chat",')) continue;
            const hitBatch = (batchId && (
                ev.backfill.batch === batchId ||
                (Array.isArray(ev.backfill.contributingBatches) && ev.backfill.contributingBatches.includes(batchId)) ||
                (needle && String(ev.id).includes(needle))
            )) || hasOverlap(ev.backfill.refs) ||
                (!ev.backfill.book && wrongSwipe(ev.backfill));
            if (hitBatch) {
                ev.backfill.sourceDeleted = true;
                invalidatedEventIds.add(ev.id);
                markedEvents++;
            }
        }
        if (ev.npcRepair && (batchId || !ev.npcRepair.sourceDeleted)) {
            const hitRepair = (ev.npcRepair.sourceKind === 'summary' && batchId && (
                (Array.isArray(ev.npcRepair.contributingBatches) && ev.npcRepair.contributingBatches.includes(batchId)) ||
                (needle && String(ev.npcRepair.sourceKey || '').includes(needle))
            )) || ((currentStamp !== null || ev.npcRepair.sourceKind === 'summary') && hasOverlap(ev.npcRepair.refs)) ||
                (ev.npcRepair.sourceKind !== 'summary' && wrongSwipe(ev.npcRepair));
            if (hitRepair) {
                ev.npcRepair.sourceDeleted = true;
                invalidatedEventIds.add(ev.id);
                markedEvents++;
            }
        }
    }
    if (invalidatedEventIds.size > 0) {
        retractProfileSources(graph,invalidatedEventIds);
        const invalidatedFactIds = new Set();
        for (const fact of graph.facts.values()) {
            if (invalidatedEventIds.has(fact.eventId)) invalidatedFactIds.add(fact.id);
        }
        if (invalidatedFactIds.size > 0) {
            unconsolidateEpisodesTouching(graph, { factIds: invalidatedFactIds });
            graph.pruneRecallLog({ factIds: invalidatedFactIds });
            graph.removeCommitmentEvidence(v=>invalidatedFactIds.has(v.factId));
            graph.pruneRelationFactIds(invalidatedFactIds);
            graph.invalidateChaptersByFactIds(invalidatedFactIds);
        }
    }
    let releasedCoverage = 0;
    let invalidatedSummaries = 0;
    for (const f of restoredSet) {
        if (graph.floorSummaries instanceof Map && graph.floorSummaries.has(f)) {
            const rec = graph.floorSummaries.get(f);
            if (rec && (currentStamp !== null || currentSwipe != null)) {
                const stampMismatch = currentStamp !== null && rec.sourceStamp !== currentStamp;
                const swipeMismatch = currentSwipe != null && Number.isInteger(rec.swipeId) && rec.swipeId !== Number(currentSwipe);
                if (swipeMismatch || (!rec.manualEdited && stampMismatch)) {
                    graph.floorSummaries.delete(f);
                    invalidatedSummaries++;
                }
            }
        }
        if (currentStamp !== null && graph.coveredFloors.get(f) === currentStamp) {
            // An equal-text swipe invalidates its old receipt, but must not
            // remove independent coverage from the newly selected candidate.
            if (!markedEvents || [...graph.events.values()].some(event => !event.backfill && !event.npcRepair &&
                event.messageId === f && event.floorStamp === currentStamp && event.swipe === currentSwipe)) continue;
        }
        if (graph.coveredFloors.delete(f)) releasedCoverage++;
        graph.invalidateChaptersAtFloor(f);
    }
    if (markedEvents > 0 || releasedCoverage > 0 || invalidatedSummaries > 0) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return { markedEvents, releasedCoverage, ...(invalidatedSummaries ? { invalidatedSummaries } : {}) };
}

export function rebuildDerivedIndexes(graph) {
    reconcileConsolidatedEpisodes(graph);
    graph.entities = new Map();
    graph.factsByFloor = new Map();
    graph.factsByStateKey = new Map();
    const isLiveFact = (id) => {
        if (!id) return false;
        const f = graph.facts.get(id);
        return Boolean(f && !graph.isFactSourceDeleted?.(f));
    };
    for (const fact of graph.facts.values()) {
        if (fact.supersededBy && !isLiveFact(fact.supersededBy)) {
            fact.supersededBy = null;
        }
        if (!graph.factsByFloor.has(fact.messageId)) graph.factsByFloor.set(fact.messageId, new Set());
        graph.factsByFloor.get(fact.messageId).add(fact.id);
        if (fact.state) graph._indexFactState(fact);
        for (const ent of fact.entities || []) {
            if (!graph.entities.has(ent)) graph.entities.set(ent, new Set());
            graph.entities.get(ent).add(fact.id);
        }
    }
    for (const fact of graph.facts.values()) {
        if (fact.supersedesFactId && graph.facts.has(fact.supersedesFactId) && isLiveFact(fact.id)) {
            graph.facts.get(fact.supersedesFactId).supersededBy = fact.id;
        }
    }
    for (const npcEdges of graph.knowledgeEdges.values()) {
        for (const edge of npcEdges.values()) {
            if (edge?.mergedInto && !isLiveFact(edge.mergedInto)) {
                delete edge.mergedInto;
            }
        }
    }
    if (graph.autoLeakCorrections instanceof Map && graph.autoLeakCorrections.size) {
        for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
            if (!rec) { graph.autoLeakCorrections.delete(k); continue; }
            if (rec.kind === 'stale_link' || rec.kind === 'noise_merge') {
                if (!isLiveFact(rec.factId) || (rec.targetFactId && !isLiveFact(rec.targetFactId))) {
                    graph.autoLeakCorrections.delete(k);
                }
            }
        }
    }
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
}

function pruneAddressCandidates(graph, mapFloor) {
    if (!(graph?._addressCandidates instanceof Map) || !graph._addressCandidates.size) return;
    for (const [key, floors] of [...graph._addressCandidates.entries()]) {
        const next = new Set();
        for (const f of floors || []) {
            const mapped = mapFloor(f);
            if (Number.isInteger(mapped) && mapped >= 0) next.add(mapped);
        }
        if (next.size) graph._addressCandidates.set(key, next);
        else graph._addressCandidates.delete(key);
    }
}

export function rollbackFloor(graph, floorIndex, { keepManualRelations = false, keepVerifiedRecalls = false, pruneRelationFacts = false, keepManualFloorSummary = true } = {}) {
    unconsolidateEpisodesTouching(graph, { floorIndex });
    const touchedNpcs = new Set();
    const removedEventIds = new Set();
    const pairedFloorsToClear = new Set();
    for (const [evId, ev] of graph.events) {
        if (!ev.backfill && (ev.messageId === floorIndex || ev.npcRepair?.refs?.some(([i])=>i===floorIndex))) {
            removedEventIds.add(evId);
            for (const list of [ev.participants, ev.earlierParticipants, ev.trackedNpcs]) {
                if (Array.isArray(list)) for (const nid of list) if (nid) touchedNpcs.add(nid);
            }
            if (Array.isArray(ev.coveredPairFloors)) {
                for (const pIdx of ev.coveredPairFloors) {
                    if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                }
            }
            graph.events.delete(evId);
        } else if (!ev.backfill && Array.isArray(ev.coveredPairFloors) && ev.coveredPairFloors.includes(floorIndex)) {
            ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx !== floorIndex);
        }
    }
    const removedFactIds = new Set();
    for (const [fId, fact] of graph.facts) {
        const ev = graph.events.get(fact.eventId);
        if (removedEventIds.has(fact.eventId) || (!ev?.backfill && fact.messageId === floorIndex)) {
            removedFactIds.add(fId);
            graph.facts.delete(fId);
        }
    }
    const removedPairs = new Map();
    for (const [npcId, npcEdges] of graph.knowledgeEdges) {
        for (const [fId, edge] of npcEdges) {
            if (removedFactIds.has(fId)) {
                npcEdges.delete(fId);
                touchedNpcs.add(npcId);
                continue;
            }
            const kept = removeEvidence(edge, at => at === floorIndex);
            if (kept === edge) continue;
            touchedNpcs.add(npcId);
            if (kept) {
                npcEdges.set(fId, kept);
                graph.invalidateChaptersByFactIds(new Set([fId]), npcId);
            } else {
                npcEdges.delete(fId);
                if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                removedPairs.get(npcId).add(fId);
            }
        }
    }
    for (const nid of graph.messagePresence.get(floorIndex) || []) touchedNpcs.add(nid);
    for (const [nid, npc] of graph.npcs) {
        if (npc?.profile?.revisions?.some(r => r.floor === floorIndex)) touchedNpcs.add(nid);
    }
    for (const row of graph.beliefObservations) {
        if (row.observedAtMsg === floorIndex) {
            if (row.npcId) touchedNpcs.add(row.npcId);
            if (row.targetNpcId) touchedNpcs.add(row.targetNpcId);
        }
    }
    graph.messagePresence.delete(floorIndex);
    graph.coveredFloors.delete(floorIndex);
    if (graph.floorSummaries instanceof Map && graph.floorSummaries.has(floorIndex)) {
        const existingSummary = graph.floorSummaries.get(floorIndex);
        if (!keepManualFloorSummary || existingSummary?.manualEdited !== true) {
            graph.floorSummaries.delete(floorIndex);
        }
    }
    for (const pIdx of pairedFloorsToClear) {
        graph.coveredFloors.delete(pIdx);
    }
    graph.beliefObservations = graph.beliefObservations.filter(row =>
        row.observedAtMsg !== floorIndex && !removedFactIds.has(row.factId) &&
        !removedPairs.get(row.npcId)?.has(row.factId));
    graph.recallLog.delete(floorIndex);
    // A continued reply can rebuild all earlier segments on this floor.
    // Temporarily detach their receipts before pruning the old facts.
    if (!keepVerifiedRecalls) {
        removeFeedback(graph,r=>r.floor===floorIndex);
        rollbackAutoLeakCorrectionsAtFloor(graph, floorIndex);
        rollbackCompactedAtFloor(graph, floorIndex);
    }
    const retainedReceipts = [];
    for (const [id, row] of graph.verifiedRecalls) {
        if (row.floor !== floorIndex) continue;
        if (keepVerifiedRecalls) retainedReceipts.push(row);
        graph.verifiedRecalls.delete(id);
    }
    updateAliasSources(graph,at=>at===floorIndex?null:at);
    pruneAddressCandidates(graph, at => at === floorIndex ? null : at);
    if (removedFactIds.size > 0 || removedPairs.size > 0) {
        graph.pruneRecallLog({ factIds: removedFactIds, removedPairs });
        graph.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        if (pruneRelationFacts && removedFactIds.size > 0) graph.pruneRelationFactIds(removedFactIds);
    }
    for (const row of retainedReceipts) graph.verifiedRecalls.set(row.id, row);
    graph.rollbackProfileAtFloor(floorIndex);
    graph.rollbackRelationsAtFloor(floorIndex, keepManualRelations);
    graph.rollbackCommitmentsAtFloor(floorIndex);
    if (removedFactIds.size > 0) graph.invalidateChaptersByFactIds(removedFactIds);
    for (const [nid, fSet] of removedPairs) {
        graph.invalidateChaptersByFactIds(fSet, nid);
    }
    graph.invalidateChaptersAtFloor(floorIndex);
    if (touchedNpcs.size) graph.pruneOrphanAutoNpcs?.(touchedNpcs);
    graph.rebuildDerivedIndexes();
    graph.recomputeCurrentStoryTime();
}

export function switchSwipeBranch(graph, floorIndex, oldSwipeId, newSwipeId, canRestore = null, previousStamp = null) {
    const oldKey = String(oldSwipeId ?? 0);
    const newKey = String(newSwipeId ?? 0);

    const snapEvents = [];
    const snapEventIds = new Set();
    const snapCoveredPairs = [];
    const seenPairFloors = new Set();
    const snapNpcIds = new Set();
    for (const [evId, ev] of graph.events) {
        if (!ev.backfill && !ev.npcRepair && ev.messageId === floorIndex) {
            snapEventIds.add(evId);
            for (const list of [ev.participants, ev.earlierParticipants, ev.trackedNpcs]) {
                if (Array.isArray(list)) for (const nid of list) if (nid) snapNpcIds.add(nid);
            }
            snapEvents.push([
                evId,
                {
                    ...ev,
                    participants: Array.isArray(ev.participants) ? [...ev.participants] : ev.participants,
                    ...(Array.isArray(ev.earlierParticipants) ? { earlierParticipants: [...ev.earlierParticipants] } : {}),
                    ...(Array.isArray(ev.coveredPairFloors) ? { coveredPairFloors: [...ev.coveredPairFloors] } : {})
                }
            ]);
            if (Array.isArray(ev.coveredPairFloors)) {
                for (const pIdx of ev.coveredPairFloors) {
                    if (pIdx !== floorIndex && !seenPairFloors.has(pIdx) && graph.coveredFloors.has(pIdx)) {
                        seenPairFloors.add(pIdx);
                        snapCoveredPairs.push([pIdx, graph.coveredFloors.get(pIdx)]);
                    }
                }
            }
        }
    }
    const snapFacts = [];
    const snapFactIds = new Set();
    for (const [fId, fact] of graph.facts) {
        if (graph.events.get(fact.eventId)?.npcRepair) continue; // re-review edited/swiped sources, never restore stale repair
        if (snapEventIds.has(fact.eventId) || (!graph.events.get(fact.eventId)?.backfill && fact.messageId === floorIndex)) {
            snapFactIds.add(fId);
            snapFacts.push([fId, { ...fact }]);
        }
    }
    const snapEdges = [];
    for (const [npcId, npcEdges] of graph.knowledgeEdges) {
        for (const [fId, edge] of npcEdges) {
            if (graph.events.get(graph.facts.get(fId)?.eventId)?.npcRepair) continue;
            // Facts born on this branch travel with the full edge. For a
            // pre-existing fact, stash only evidence tied to this floor.
            const saved = snapFactIds.has(fId) ? edge :
                edge.history?.length || edge.conflictRumor
                    ? removeEvidence(edge, at => at !== floorIndex)
                    : edge.learnedAtMsg === floorIndex ? edge : null;
            if (saved) {
                snapEdges.push([npcId, fId, cloneEvidence(saved)]);
                snapNpcIds.add(npcId);
            }
        }
    }
    const snapBeliefs = graph.beliefObservations.filter(row =>
        row.observedAtMsg === floorIndex || snapFactIds.has(row.factId) ||
        graph.knowledgeEdges.get(row.npcId)?.get(row.factId)?.learnedAtMsg === floorIndex);
    const snapPresence = graph.messagePresence.has(floorIndex) ? new Set(graph.messagePresence.get(floorIndex)) : null;
    if (snapPresence) for (const nid of snapPresence) snapNpcIds.add(nid);
    const snapCovered = graph.coveredFloors.has(floorIndex) ? graph.coveredFloors.get(floorIndex) : undefined;
    const snapFloorSummary = graph.floorSummaries instanceof Map && graph.floorSummaries.has(floorIndex)
        ? cloneSummary(graph.floorSummaries.get(floorIndex))
        : null;
    const receipts = [...graph.verifiedRecalls.values()].filter(row => row.floor === floorIndex);
    const snapRecallLog = graph.recallLog.has(floorIndex)
        ? Array.from(graph.recallLog.get(floorIndex).entries()).map(([nid, set]) => [nid, Array.from(set)])
        : null;
    const aliasOps=aliasSnapshot(graph,floorIndex);
    const snapProfileOps = [];
    const snapNpcMetaOps = [];
    const snapRelationOps = [];
    const snapSelfTitleLogOps = [];
    const snapAddressLogOps = [];
    for (const [npcId, npc] of graph.npcs) {
        const stLogAtFloor = Array.isArray(npc?.profile?.selfTitleLog)
            ? npc.profile.selfTitleLog.filter(e => e && e.floor === floorIndex && e.source !== 'lorebook')
            : [];
        if (stLogAtFloor.length) {
            snapSelfTitleLogOps.push([npcId, stLogAtFloor.map(e => ({ ...e }))]);
            snapNpcIds.add(npcId);
        }
        const revs = npc?.profile?.revisions?.filter(r => r.floor === floorIndex);
        if (revs?.length) snapNpcIds.add(npcId);
        // Preserve each source on a mixed story/lore/manual floor.
        for (const rev of revs || []) {
            const next = {};
            for (const key of Object.keys(rev.prev || {})) {
                next[key] = hasOwn(rev.next, key) ? rev.next[key] : (npc.profile[key] || null);
            }
            snapProfileOps.push([npcId, {
                ...rev,
                prev: { ...rev.prev },
                next,
                ...(rev.loreSeeded ? {
                    loreEntryHash: npc.profile.loreEntryHash || '',
                    loreStatus: npc.profile.loreStatus || '',
                    ...(npc.profile.loreLlmTriedHash ? { loreLlmTriedHash: npc.profile.loreLlmTriedHash } : {})
                } : {})
            }]);
        }
    }
    for (const npcId of snapNpcIds) {
        const npc = graph.npcs.get(npcId);
        if (!npc) continue;
        const loreRelations = [];
        for (const [target, rel] of Object.entries(npc.relations || {})) {
            const history = rel?.historyVersion === 2 ? rel : readRelation(rel);
            const loreRev = history?.revisions?.find(r => r && r.source === 'lorebook');
            if (loreRev?.next) loreRelations.push([target, { ...loreRev.next }]);
        }
        const hasMeta = npc.origin === 'auto' ||
            (Array.isArray(npc.profile?.loreStages) && npc.profile.loreStages.length > 0) ||
            loreRelations.length > 0;
        if (!hasMeta) continue;
        snapNpcMetaOps.push([npcId, {
            name: npc.name || npcId,
            ...(npc.origin ? { origin: npc.origin } : {}),
            ...(Array.isArray(npc.aliases) && npc.aliases.length ? { aliases: [...npc.aliases] } : {}),
            ...(Array.isArray(npc.profile?.loreStages) && npc.profile.loreStages.length ? {
                loreStages: npc.profile.loreStages.map(st => ({ ...st, ...(st.fields ? { fields: { ...st.fields } } : {}) })),
                ...(npc.profile.activeLoreStageId ? { activeLoreStageId: npc.profile.activeLoreStageId } : {})
            } : {}),
            ...(loreRelations.length ? { loreRelations } : {})
        }]);
    }
    for (const [owner, person] of graph._relationOwners()) {
        for (const [target, rel] of Object.entries(person?.relations || {})) {
            const history = rel?.historyVersion === 2 ? rel : readRelation(rel);
            const addrAtFloor = Array.isArray(history?.addressLog)
                ? history.addressLog.filter(e => e && e.floor === floorIndex && e.source !== 'lorebook')
                : [];
            if (addrAtFloor.length) {
                snapAddressLogOps.push([owner, target, addrAtFloor.map(e => ({ ...e }))]);
            }
            for (const rev of history?.revisions || []) {
                if (rev.floor !== floorIndex || rev.source === 'lorebook') continue;
                // A later relation state never belongs to an older swipe.
                const next = { ...rev.next };
                if (Array.isArray(next.keyFactIds)) next.keyFactIds = [...next.keyFactIds];
                snapRelationOps.push([owner, target, { ...rev, next }]);
            }
        }
    }
    if (!graph.swipeBranches.has(floorIndex)) {
        graph.swipeBranches.set(floorIndex, new Map());
    }
    graph.swipeBranches.get(floorIndex).set(oldKey, {
        events: snapEvents,
        facts: snapFacts,
        edges: snapEdges,
        presence: snapPresence,
        ...(snapBeliefs.length && { beliefObservations: copyBeliefs(snapBeliefs) }),
        covered: snapCovered,
        ...(snapCoveredPairs.length ? { coveredPairs: snapCoveredPairs } : {}),
        ...(snapFloorSummary ? { floorSummary: snapFloorSummary } : {}),
        ...feedbackSnapshot([...graph.judgeFeedback],floorIndex),
        ...receiptSnapshot({verifiedRecalls:receipts,recallStamp:previousStamp},floorIndex),
        ...(snapRecallLog && snapRecallLog.length ? { recallLog: snapRecallLog } : {}),
        ...(aliasOps.length && {aliasOps}),
        ...(snapProfileOps.length ? { profileOps: snapProfileOps } : {}),
        ...(snapNpcMetaOps.length ? { npcMetaOps: snapNpcMetaOps } : {}),
        ...(snapRelationOps.length ? { relationOps: snapRelationOps } : {}),
        ...(snapSelfTitleLogOps.length ? { selfTitleLogOps: snapSelfTitleLogOps } : {}),
        ...(snapAddressLogOps.length ? { addressLogOps: snapAddressLogOps } : {}),
        ...(previousStamp && !snapEvents.length && snapRelationOps.length && {relationStamp:previousStamp}),
        ...snapshotCommitments(graph.commitments,floorIndex)
    });
    while (graph.swipeBranches.size > 3) {
        const oldestFloor = graph.swipeBranches.keys().next().value;
        graph.swipeBranches.delete(oldestFloor);
    }

    graph.rollbackFloor(floorIndex, { keepManualFloorSummary: false });

    const targetSnap = graph.swipeBranches.get(floorIndex)?.get(newKey);
    if (!targetSnap || (canRestore && !canRestore(targetSnap))) return false;

    if (Array.isArray(targetSnap.npcMetaOps) && targetSnap.npcMetaOps.length) {
        for (const [nid, meta] of targetSnap.npcMetaOps) {
            if (!nid || !meta || graph.findExcludedNpc?.(nid)) continue;
            const ensured = graph.ensureNpc(nid, meta.name || nid, meta.aliases || [], meta.origin ? { origin: meta.origin } : null);
            if (!ensured) continue;
            if (Array.isArray(meta.loreStages) && meta.loreStages.length) {
                graph.updateNpcProfile(ensured, {}, {
                    recordRevision: false,
                    source: 'lorebook',
                    loreStages: meta.loreStages,
                    ...(meta.activeLoreStageId ? { activeLoreStageId: meta.activeLoreStageId } : {})
                });
            }
        }
    }
    for (const [owner,alias,min,verified] of targetSnap.aliasOps || []) {
        if (graph.npcs.has(owner)) graph.recordAliasCandidate(owner,alias,floorIndex,{minFloorsToPromote:min,verified});
    }
    for (const [evId, ev] of targetSnap.events) {
        graph.events.set(evId, { ...ev });
    }
    for (const [fId, fact] of targetSnap.facts) {
        graph.facts.set(fId, { ...fact });
    }
    for (const [npcId, fId, edge] of targetSnap.edges) {
        const fact = graph.facts.get(fId);
        if (!fact || fact.authorRevoked?.includes(npcId) || !graph.ensureNpc(npcId)) continue;
        const edges = graph.knowledgeEdges.get(npcId);
        const base = edges.get(fId);
        edges.set(fId, base ? addEvidence(base, edge) : cloneEvidence(edge));
    }
    // Legacy branches stored a separate rumor rather than testimony.
    for (const [npcId, fId, rumor] of targetSnap.rumors || []) {
        const edges = graph.knowledgeEdges.get(npcId);
        const edge = edges?.get(fId);
        if (edge && !graph.facts.get(fId)?.authorRevoked?.includes(npcId)) {
            edges.set(fId, addEvidence(edge, { ...rumor, factId: fId }));
        }
    }
    if (targetSnap.presence) {
        graph.messagePresence.set(floorIndex, new Set(targetSnap.presence));
    }
    for (const belief of targetSnap.beliefObservations || []) graph.recordBelief(belief);
    if (targetSnap.covered !== undefined) {
        graph.coveredFloors.set(floorIndex, targetSnap.covered);
    }
    if (Array.isArray(targetSnap.coveredPairs)) {
        for (const [pIdx, pStamp] of targetSnap.coveredPairs) {
            if (Number.isInteger(pIdx)) {
                graph.coveredFloors.set(pIdx, pStamp);
            }
        }
    }
    if (targetSnap.floorSummary && graph.floorSummaries instanceof Map) {
        const curSummary = graph.floorSummaries.get(floorIndex);
        if (!curSummary?.manualEdited || targetSnap.floorSummary.manualEdited) {
            graph.floorSummaries.set(floorIndex, cloneSummary({
                ...targetSnap.floorSummary,
                floor: floorIndex,
                codeIndex: formatSummaryCode(floorIndex)
            }));
        }
    }
    if (Array.isArray(targetSnap.recallLog) && targetSnap.recallLog.length) {
        const restoredMap = new Map();
        for (const [nid, ids] of targetSnap.recallLog) {
            if (Array.isArray(ids) && ids.length) restoredMap.set(nid, new Set(ids));
        }
        if (restoredMap.size > 0) graph.recallLog.set(floorIndex, restoredMap);
    }
    if (Array.isArray(targetSnap.profileOps) && targetSnap.profileOps.length) {
        for (const [nid, op] of targetSnap.profileOps) {
            if (!nid || !op?.next) continue;
            graph.updateNpcProfile(nid, op.next, {
                floor: floorIndex,
                source: op.source || 'story',
                originEvent:op.originEvent??null,
                proofs:op.proofs,
                recordRevision: true,
                ...(op.stageId ? { stageId: op.stageId } : {}),
                ...(op.stageLabel ? { stageLabel: op.stageLabel } : {}),
                ...(Number.isInteger(op.stageOrder) ? { stageOrder: op.stageOrder } : {}),
                ...(op.abilityOps && {allowAbilities:true, abilityOps:op.abilityOps}),
                ...(op.loreSeeded ? {
                    loreSeeded: true,
                    ...(op.loreEntryHash ? { loreEntryHash: op.loreEntryHash } : {}),
                    ...(op.loreStatus ? { loreStatus: op.loreStatus } : {}),
                    ...(op.loreLlmTriedHash ? { loreLlmTriedHash: op.loreLlmTriedHash } : {})
                } : {})
            });
        }
    }
    if (Array.isArray(targetSnap.selfTitleLogOps) && targetSnap.selfTitleLogOps.length) {
        for (const [nid, entries] of targetSnap.selfTitleLogOps) {
            const npc = graph.npcs.get(nid);
            if (!npc || !Array.isArray(entries) || !entries.length) continue;
            if (!npc.profile || typeof npc.profile !== 'object') npc.profile = emptyNpcProfile();
            const merged = mergeUsageLogs(npc.profile.selfTitleLog, entries, sanitizeSelfTitle);
            if (merged.length) npc.profile.selfTitleLog = merged;
        }
    }
    if (Array.isArray(targetSnap.npcMetaOps) && targetSnap.npcMetaOps.length) {
        for (const [nid, meta] of targetSnap.npcMetaOps) {
            if (!nid || !Array.isArray(meta?.loreRelations) || !graph.npcs.has(nid)) continue;
            for (const [target, relPatch] of meta.loreRelations) {
                if (!target || !graph.npcs.has(target)) continue;
                const existing = graph.npcs.get(nid)?.relations?.[target];
                if (!existing) {
                    graph._writeRelation(nid, target, relPatch, { floor: 0, source: 'lorebook', restore: true });
                }
            }
        }
    }
    if (Array.isArray(targetSnap.relationOps) && targetSnap.relationOps.length) {
        for (const [nid, target, op] of targetSnap.relationOps) {
            if (!nid || !target || !op) continue;
            graph._writeRelation(nid, target, op.next || op, {
                floor: floorIndex, source: op.source || 'story',
                evidence: op.evidence, originEvent: op.originEvent,
                restore: true, remove: op.remove === true
            });
        }
    }
    if (Array.isArray(targetSnap.addressLogOps) && targetSnap.addressLogOps.length) {
        for (const [owner, target, entries] of targetSnap.addressLogOps) {
            const person = graph.npcs.get(owner) || graph.personas?.get?.(owner);
            const rel = person?.relations?.[target];
            if (!rel || !Array.isArray(entries) || !entries.length) continue;
            const mergedLog = mergeUsageLogs(rel.addressLog, entries);
            const normalized = readRelation({ ...rel, addressLog: mergedLog });
            if (normalized) person.relations[target] = normalized;
        }
    }
    for (const c of targetSnap.commitmentsCreated || []) {
        const saved = normalizeCommitment(c);
        if (saved) graph.commitments.set(saved.id,saved);
    }
    for (const row of targetSnap.commitmentsResolved || []) {
        const prior = graph.commitments.get(row.id);
        if (!prior) continue;
        if (row.version) {
            const restored = appendCommitment(prior,row.version);
            if (restored) graph.commitments.set(row.id,restored);
        } else graph.resolveCommitment(row.id,{status:row.status,floor:floorIndex});
    }
    restoreFeedback(graph,targetSnap,floorIndex);
    graph.recordVerifiedRecalls(targetSnap.verifiedRecalls);
    graph.recordCommitmentReminders(floorIndex,targetSnap.commitmentReminders);
    graph.rebuildDerivedIndexes();
    graph.recomputeCurrentStoryTime();
    return true;
}

export function shiftFloorsAfterDelete(graph, deletedIndex) {
    // A multi-floor summary cannot prove which sentences survived. Retire
    // the affected receipts while refs still identify the deleted row,
    // even when no TRANS-AM invalidation event follows the splice.
    graph.markTransamBatchInvalidated('', [deletedIndex]);
    const preRollbackFactIds = new Set(graph.facts.keys());
    graph.rollbackFloor(deletedIndex, { pruneRelationFacts: true, keepManualFloorSummary: false });
    const deletedFactIds = new Set();
    for (const fId of preRollbackFactIds) {
        if (!graph.facts.has(fId)) deletedFactIds.add(fId);
    }
    graph.swipeBranches.delete(deletedIndex);

    updateAllBeliefs(graph, row => {
        if (row.observedAtMsg === deletedIndex) return null;
        if (row.observedAtMsg > deletedIndex) row.observedAtMsg--;
        return row;
    });
    const orphanedEventIds = new Set();
    for (const [evId, ev] of graph.events) {
        if (typeof ev.messageId === 'number' && ev.messageId > deletedIndex) {
            ev.messageId -= 1;
        }
        if (Array.isArray(ev.npcRepair?.refs)) {
            const hadRefs = ev.npcRepair.refs.length > 0;
            ev.npcRepair.refs = ev.npcRepair.refs
                .filter(([idx]) => idx !== deletedIndex)
                .map(([idx, stamp]) => [idx > deletedIndex ? idx - 1 : idx, stamp]);
            if (ev.npcRepair.refs.length) {
                const floors = ev.npcRepair.refs.map(([idx]) => idx);
                ev.npcRepair.floorRange = [Math.min(...floors), Math.max(...floors)];
            } else if (hadRefs) {
                orphanedEventIds.add(evId);
                graph.events.delete(evId);
                continue;
            }
        }
        if (Array.isArray(ev.backfill?.refs)) {
            const hadRefs = ev.backfill.refs.length > 0;
            ev.backfill.refs = ev.backfill.refs
                .filter(([idx]) => idx !== deletedIndex)
                .map(([idx, stamp]) => [idx > deletedIndex ? idx - 1 : idx, stamp]);
            // #5: 若某回填事件的所有来源楼层都被删空（例如整段删尾），同步清理该事件与事实，避免残留孤儿事实
            if (hadRefs && ev.backfill.refs.length === 0) {
                orphanedEventIds.add(evId);
                graph.events.delete(evId);
                continue;
            }
            if (ev.backfill.refs.length > 0 && ev.messageId === deletedIndex) {
                ev.messageId = Math.max(...ev.backfill.refs.map(([idx]) => idx));
            }
        }
        if (Array.isArray(ev.coveredPairFloors)) {
            ev.coveredPairFloors = ev.coveredPairFloors
                .filter(idx => idx !== deletedIndex)
                .map(idx => (idx > deletedIndex ? idx - 1 : idx));
        }
    }

    unconsolidateEpisodesTouching(graph, { floorIndex: deletedIndex });
    const removedFactIds = new Set();
    for (const [fId, fact] of graph.facts) {
        if (orphanedEventIds.has(fact.eventId)) {
            removedFactIds.add(fId);
            graph.facts.delete(fId);
            continue;
        }
        if (typeof fact.messageId === 'number' && fact.messageId > deletedIndex) {
            fact.messageId -= 1;
        } else if (typeof fact.messageId === 'number' && fact.messageId === deletedIndex) {
            const ev = graph.events.get(fact.eventId);
            if (ev?.backfill?.refs?.length) {
                fact.messageId = Math.max(...ev.backfill.refs.map(([idx]) => idx));
            }
        }
        if (fact.isEpisode) {
            if (Array.isArray(fact.floorRange) && fact.floorRange.length >= 2) {
                fact.floorRange = [
                    fact.floorRange[0] > deletedIndex ? fact.floorRange[0] - 1 : fact.floorRange[0],
                    fact.floorRange[1] > deletedIndex ? fact.floorRange[1] - 1 : fact.floorRange[1]
                ];
            }
            if (Number.isInteger(fact.createdAtMsgId) && fact.createdAtMsgId > deletedIndex) {
                fact.createdAtMsgId -= 1;
            }
        }
    }
    for (const npcEdges of graph.knowledgeEdges.values()) {
        for (const [fId, edge] of npcEdges) {
            if (removedFactIds.has(fId)) {
                npcEdges.delete(fId);
                continue;
            }
            npcEdges.set(fId, shiftEvidence(edge, deletedIndex));
        }
    }

    const shiftMapKeys = (map) => {
        const next = new Map();
        for (const [k, v] of map) {
            if (k === deletedIndex) continue;
            next.set(k > deletedIndex ? k - 1 : k, v);
        }
        return next;
    };
    graph.personaFloors = shiftMapKeys(graph.personaFloors);
    graph._personaCache = null;
    graph.messagePresence = shiftMapKeys(graph.messagePresence);
    graph.coveredFloors = shiftMapKeys(graph.coveredFloors);
    if (graph.floorSummaries instanceof Map && graph.floorSummaries.size) {
        const nextSummaries = new Map();
        for (const [k, rec] of graph.floorSummaries) {
            if (k === deletedIndex || !rec) continue;
            const nextFloor = k > deletedIndex ? k - 1 : k;
            const cloned = cloneSummary(rec);
            if (nextFloor !== k) {
                cloned.floor = nextFloor;
                cloned.codeIndex = formatSummaryCode(nextFloor);
            }
            nextSummaries.set(nextFloor, cloned);
        }
        graph.floorSummaries = nextSummaries;
    }
    graph.recallLog = shiftMapKeys(graph.recallLog);
    removeFeedback(graph,r=>r.floor===deletedIndex);
    for (const r of graph.judgeFeedback.values()) if (r.floor>deletedIndex) r.floor--;
    shiftAliasesAfterFloorDeletion(graph, deletedIndex);
    shiftAutoLeakCorrectionsAfterDelete(graph, deletedIndex);
    shiftCompactedAfterDelete(graph, deletedIndex);
    for (const row of graph.verifiedRecalls.values()) if (row.floor > deletedIndex) row.floor--;
    updateAliasSources(graph,at=>at>deletedIndex?at-1:at);
    pruneAddressCandidates(graph, at => at === deletedIndex ? null : (at > deletedIndex ? at - 1 : at));
    if (removedFactIds.size > 0) {
        graph.pruneRecallLog({ factIds: removedFactIds });
        graph.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        graph.pruneRelationFactIds(removedFactIds);
    }
    graph.shiftProfileRevisionsAfterDelete(deletedIndex);
    graph.shiftRelationsAfterDelete(deletedIndex);
    graph.shiftCommitmentsAfterDelete(deletedIndex);
    if (removedFactIds.size > 0) graph.invalidateChaptersByFactIds(removedFactIds);
    graph.shiftChaptersAfterDelete(deletedIndex);
    // 第三轮#2: 删楼后不仅平移 swipeBranches 键，还必须同步重算快照内部的 event/fact/edge/coveredPairs/beliefObservations 楼层坐标
    const allDeletedFactIds = new Set([...deletedFactIds, ...removedFactIds]);
    if (allDeletedFactIds.size > 0) {
        updateAllBeliefs(graph, row => allDeletedFactIds.has(row.factId) ? null : row);
    }
    const shiftIdx = (idx) => (typeof idx === 'number' && idx > deletedIndex ? idx - 1 : idx);
    const rebaseSwipeSnap = (snap) => {
        if (!snap || typeof snap !== 'object') return snap;
        const { floorSummary: rawFloorSummary, ...snapRest } = snap;
        const nextEvents = (Array.isArray(snap.events) ? snap.events : []).map(([evId, ev]) => {
            const nextEv = { ...ev };
            if (typeof nextEv.messageId === 'number') nextEv.messageId = shiftIdx(nextEv.messageId);
            if (Array.isArray(nextEv.coveredPairFloors)) {
                nextEv.coveredPairFloors = nextEv.coveredPairFloors
                    .filter(idx => idx !== deletedIndex)
                    .map(shiftIdx);
            }
            if (Array.isArray(nextEv.backfill?.refs)) {
                nextEv.backfill = {
                    ...nextEv.backfill,
                    refs: nextEv.backfill.refs
                        .filter(([idx]) => idx !== deletedIndex)
                        .map(([idx, stamp]) => [shiftIdx(idx), stamp])
                };
            }
            if (Array.isArray(nextEv.npcRepair?.refs)) {
                const nextRefs = nextEv.npcRepair.refs
                    .filter(([idx]) => idx !== deletedIndex)
                    .map(([idx, stamp]) => [shiftIdx(idx), stamp]);
                const fls = nextRefs.map(([idx]) => idx);
                nextEv.npcRepair = {
                    ...nextEv.npcRepair,
                    refs: nextRefs,
                    ...(fls.length ? { floorRange: [Math.min(...fls), Math.max(...fls)] } : {})
                };
            }
            return [evId, nextEv];
        });
        const nextFacts = (Array.isArray(snap.facts) ? snap.facts : []).map(([fId, fact]) => [
            fId,
            {
                ...fact,
                ...(typeof fact?.messageId === 'number' ? { messageId: shiftIdx(fact.messageId) } : {})
            }
        ]);
        const nextEdges = (snap.edges || [])
            .filter(([, fId]) => !allDeletedFactIds.has(fId))
            .map(([npcId, fId, edge]) => [npcId, fId, shiftEvidence(edge, deletedIndex)])
            .filter(([, , edge]) => edge);
        const nextCoveredPairs = Array.isArray(snap.coveredPairs)
            ? snap.coveredPairs
                .filter(([pIdx]) => pIdx !== deletedIndex)
                .map(([pIdx, pStamp]) => [shiftIdx(pIdx), pStamp])
            : undefined;
        const nextFloorSummary = rawFloorSummary && typeof rawFloorSummary === 'object'
            ? (() => {
                const oldFl = Number(rawFloorSummary.floor);
                if (oldFl === deletedIndex) return undefined;
                const cloned = cloneSummary(rawFloorSummary);
                if (Number.isInteger(oldFl) && oldFl > deletedIndex) {
                    cloned.floor = oldFl - 1;
                    cloned.codeIndex = formatSummaryCode(oldFl - 1);
                }
                return cloned;
            })()
            : undefined;
        const nextProfileOps = Array.isArray(snap.profileOps)
            ? snap.profileOps.map(([nid, op]) => [nid, { ...op, floor: shiftIdx(op.floor) }])
            : undefined;
        const nextNpcMetaOps = Array.isArray(snap.npcMetaOps)
            ? snap.npcMetaOps.map(([nid, meta]) => [nid, {
                ...meta,
                ...(Array.isArray(meta?.loreStages) ? {
                    loreStages: meta.loreStages.map(st =>
                        st?.unlocked && Number.isInteger(st.unlockedFloor) && st.unlockedFloor > deletedIndex
                            ? { ...st, unlockedFloor: shiftIdx(st.unlockedFloor) }
                            : st
                    )
                } : {})
            }])
            : undefined;
        const nextRelationOps = Array.isArray(snap.relationOps)
            ? snap.relationOps.map(([nid, target, op]) => [nid, target, { ...op, floor: shiftIdx(op.floor) }])
            : undefined;
        const nextCommitmentsCreated = snap.commitmentsCreated?.map(normalizeCommitment).filter(Boolean)
            .map(c=>rebaseCommitment(c,v=>v.floor===deletedIndex,shiftIdx,r=>r.floor===deletedIndex)).filter(Boolean);
        const nextCommitmentsResolved = snap.commitmentsResolved?.map(r=>({...r,floor:shiftIdx(r.floor),
            ...(r.version && {version:{...r.version,floor:shiftIdx(r.version.floor)}})}));
        return {
            ...snapRest,
            events: nextEvents,
            facts: nextFacts,
            edges: nextEdges,
            ...(snap.rumors && { rumors: snap.rumors.map(([npc, id, rumor]) =>
                [npc, id, { ...rumor, learnedAtMsg: shiftIdx(rumor.learnedAtMsg) }]) }),
            ...(nextCoveredPairs ? { coveredPairs: nextCoveredPairs } : {}),
            ...(nextFloorSummary ? { floorSummary: nextFloorSummary } : {}),
            ...(nextProfileOps ? { profileOps: nextProfileOps } : {}),
            ...(nextNpcMetaOps ? { npcMetaOps: nextNpcMetaOps } : {}),
            ...(nextRelationOps ? { relationOps: nextRelationOps } : {}),
            ...(snap.contributions && {contributions:snap.contributions.map(([k,r])=>[k,{...r,floor:shiftIdx(r.floor)}])}),
            ...(snap.verifiedRecalls && { verifiedRecalls:snap.verifiedRecalls.map(r=>({...r, floor:shiftIdx(r.floor)})) }),
            ...(snap.commitmentReminders && {commitmentReminders:snap.commitmentReminders.map(r=>({...r,floor:shiftIdx(r.floor)}))}),
            ...(nextCommitmentsCreated ? { commitmentsCreated: nextCommitmentsCreated } : {}),
            ...(nextCommitmentsResolved ? { commitmentsResolved: nextCommitmentsResolved } : {})
        };
    };
    const nextSwipes = new Map();
    for (const [k, branchMap] of graph.swipeBranches) {
        if (k === deletedIndex) continue;
        const rebasedBranches = new Map();
        for (const [swipeKey, snap] of branchMap) {
            rebasedBranches.set(swipeKey, rebaseSwipeSnap(snap));
        }
        nextSwipes.set(k > deletedIndex ? k - 1 : k, rebasedBranches);
    }
    graph.swipeBranches = nextSwipes;
    graph.rebuildDerivedIndexes();
    if (graph.timeAnchor && Number.isInteger(graph.timeAnchor.baseFloor) && graph.timeAnchor.baseFloor > deletedIndex) {
        graph.timeAnchor.baseFloor -= 1;
    }
    graph.recomputeCurrentStoryTime();
}

export function truncateFromFloor(graph, minFloor) {
    unconsolidateEpisodesTouching(graph, { minFloor });
    const touchedNpcs = new Set();
    const removedEventIds = new Set();
    const pairedFloorsToClear = new Set();
    for (const [evId, ev] of graph.events) {
        const markEvNpcs = () => {
            for (const list of [ev.participants, ev.earlierParticipants, ev.trackedNpcs]) {
                if (Array.isArray(list)) for (const nid of list) if (nid) touchedNpcs.add(nid);
            }
        };
        if (ev.backfill && Array.isArray(ev.backfill.refs)) {
            const keptRefs = ev.backfill.refs.filter(([idx]) => idx < minFloor);
            ev.backfill.refs = keptRefs;
            if (!keptRefs.length || ev.messageId >= minFloor) {
                markEvNpcs();
                for (const [pIdx] of keptRefs) {
                    if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                }
                removedEventIds.add(evId);
                graph.events.delete(evId);
            }
        } else if (ev.messageId >= minFloor) {
            markEvNpcs();
            removedEventIds.add(evId);
            if (Array.isArray(ev.coveredPairFloors)) {
                for (const pIdx of ev.coveredPairFloors) {
                    if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                }
            }
            graph.events.delete(evId);
        } else if (Array.isArray(ev.coveredPairFloors)) {
            ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx < minFloor);
        }
        if (ev.npcRepair && Array.isArray(ev.npcRepair.refs) && !removedEventIds.has(evId)) {
            const keptRefs = ev.npcRepair.refs.filter(([idx]) => idx < minFloor);
            if (!keptRefs.length) {
                markEvNpcs();
                removedEventIds.add(evId);
                graph.events.delete(evId);
            } else if (keptRefs.length !== ev.npcRepair.refs.length) {
                ev.npcRepair.refs = keptRefs;
                const floors = keptRefs.map(([idx]) => idx);
                ev.npcRepair.floorRange = [Math.min(...floors), Math.max(...floors)];
            }
        }
    }
    const removedFactIds = new Set();
    for (const [fId, fact] of graph.facts) {
        if (removedEventIds.has(fact.eventId) || fact.messageId >= minFloor) {
            removedFactIds.add(fId);
            graph.facts.delete(fId);
        }
    }
    const removedPairs = new Map();
    for (const [npcId, npcEdges] of graph.knowledgeEdges) {
        for (const [fId, edge] of npcEdges) {
            if (removedFactIds.has(fId)) {
                npcEdges.delete(fId);
                touchedNpcs.add(npcId);
                continue;
            }
            const kept = removeEvidence(edge, at => at >= minFloor);
            if (kept === edge) continue;
            touchedNpcs.add(npcId);
            if (kept) {
                npcEdges.set(fId, kept);
                graph.invalidateChaptersByFactIds(new Set([fId]), npcId);
            } else {
                npcEdges.delete(fId);
                if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                removedPairs.get(npcId).add(fId);
            }
        }
    }
    for (const at of graph.personaFloors.keys()) if (at >= minFloor) graph.personaFloors.delete(at);
    graph._personaCache = null;
    for (const k of [...graph.messagePresence.keys()]) {
        if (k >= minFloor) {
            for (const nid of graph.messagePresence.get(k) || []) touchedNpcs.add(nid);
            graph.messagePresence.delete(k);
        }
    }
    for (const [nid, npc] of graph.npcs) {
        if (npc?.profile?.revisions?.some(r => r.floor >= minFloor)) touchedNpcs.add(nid);
    }
    for (const k of [...graph.coveredFloors.keys()]) {
        if (k >= minFloor || pairedFloorsToClear.has(k)) graph.coveredFloors.delete(k);
    }
    if (graph.floorSummaries instanceof Map) {
        for (const k of [...graph.floorSummaries.keys()]) {
            if (k >= minFloor) graph.floorSummaries.delete(k);
        }
    }
    for (const [floor, branches] of graph.swipeBranches) {
        if (floor >= minFloor) {
            graph.swipeBranches.delete(floor);
        } else {
            for (const branch of branches.values()) {
                branch.edges = (branch.edges || [])
                    .filter(([, id]) => !removedFactIds.has(id))
                    .map(([npcId, id, edge]) => [npcId, id, removeEvidence(edge, at => at >= minFloor)])
                    .filter(([, , edge]) => edge);
                if (Array.isArray(branch.beliefObservations)) {
                    branch.beliefObservations = branch.beliefObservations.filter(row =>
                        row && row.observedAtMsg < minFloor && !removedFactIds.has(row.factId));
                }
            }
        }
    }
    removeFeedback(graph,r=>r.floor>=minFloor);
    truncateAutoLeakCorrectionsFromFloor(graph, minFloor);
    truncateCompactedFromFloor(graph, minFloor);
    for (const [id,row] of graph.verifiedRecalls) if (row.floor >= minFloor) graph.verifiedRecalls.delete(id);
    for (const k of [...graph.recallLog.keys()]) {
        if (k >= minFloor) graph.recallLog.delete(k);
    }
    if (removedFactIds.size > 0 || removedPairs.size > 0) {
        graph.pruneRecallLog({ factIds: removedFactIds, removedPairs });
        graph.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        if (removedFactIds.size > 0) graph.pruneRelationFactIds(removedFactIds);
    }
    updateAliasSources(graph,at=>at>=minFloor?null:at);
    pruneAddressCandidates(graph, at => at >= minFloor ? null : at);
    if (removedEventIds.size > 0) retractProfileSources(graph, removedEventIds);
    graph.rollbackProfileFromFloor(minFloor);
    updateAllBeliefs(graph, row => row.observedAtMsg >= minFloor || removedFactIds.has(row.factId) ? null : row);
    graph.rollbackRelationsFromFloor(minFloor);
    graph.rollbackCommitmentsFromFloor(minFloor);
    if (removedFactIds.size > 0) graph.invalidateChaptersByFactIds(removedFactIds);
    for (const [nid, fSet] of removedPairs) {
        graph.invalidateChaptersByFactIds(fSet, nid);
    }
    graph.invalidateChaptersFromFloor(minFloor);
    if (touchedNpcs.size) graph.pruneOrphanAutoNpcs?.(touchedNpcs);
    graph.rebuildDerivedIndexes();
    graph.recomputeCurrentStoryTime();
}
