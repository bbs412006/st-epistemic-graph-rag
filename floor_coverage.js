// Distinguish reviewed work from actual knowledge coverage on this branch.
import { hasManualHideMark, missingFoldedOriginal, floorStamp, rowData } from './floor_source.js';
import { splitSource, resolveBackfillUnit, factSource, sameBackfillOrigin, buildRawFloorSource,
    invalidStoryFilterError } from './backfill_sources.js';
import { sceneOnly } from './fact_policy.js';
import { validHolder } from './floor_evidence.js';
import { compileBackfillStoryFilter } from './story_filter.js';
import { GRAPH_OPEN_RE } from './transam_bridge.js';

// A confirmed candidate settles just its own parts. No permission to
// process another branch, suppress the saved raw message or read its plan.
export function confirmedCandidate(graph, message, floor, candidate, index = null) {
    if (!candidate || !message || message.is_user || message.is_system || message.is_hidden ||
        hasManualHideMark(message) || missingFoldedOriginal(message)) return false;
    const stamp=floorStamp(message);
    const units=splitSource({key:JSON.stringify(['chat',floor]), refs:[[floor,stamp]],
        text:(message.name || 'assistant')+'：'+candidate},'');
    index ||= buildFloorCoverageIndex(graph);
    return units.length>0 && units.every(unit=>{
        unit.swipe=message.swipe_id??0;
        const source=resolveBackfillUnit(graph,unit,index);
        return graph.events.get(source.key)?.backfill?.confirmedBody===true &&
            settledUnit(backfillUnitStatus(graph,source,index));
    });
}

// A receipt proves that a source was processed. It only covers a floor when
// the current branch still has the corresponding fact and a usable grant.
export function buildFloorCoverageIndex(graph, { requireKnowledge = true } = {}) {
    const known = new Set();
    for (const [npc, edges] of graph?.knowledgeEdges || []) {
        if (!npc || graph.excludedNpcs?.has(npc)) continue;
        for (const [id, edge] of edges) {
            if (validHolder(graph,id,npc,edge)) known.add(id);
        }
    }
    const usableEvents = new Set(), incidental=new Set(), substantive=new Set();
    // A supported personal action can settle extraction while the original
    // prose remains necessary. It never authorizes ghost hiding.
    const profileEvents=new Set(), unresolved=new Set();
    // A verified public event can settle extraction, but it cannot authorize
    // hiding the original or retiring a summary. Mixed/pending rows stay open.
    const worldEvents = new Set(), otherEvents = new Set();
    for (const fact of graph?.facts?.values() || []) {
        if (!fact?.id || !fact.eventId || !fact.content?.trim() || fact.sourceDeleted) continue;
        if (!known.has(fact.id) && sceneOnly(fact) && !graph.hasFactHolderAtFloor?.(fact.id)) {
            incidental.add(fact.eventId);
            continue;
        }
        substantive.add(fact.eventId);
        const profileBacked = Boolean(fact.sheetProof && !fact.isSecret && !fact.evidenceIssue && !fact.authorRevoked?.length &&
            !fact.authorOriginalContent);
        if (!known.has(fact.id) && !profileBacked) unresolved.add(fact.eventId);
        if (profileBacked && !known.has(fact.id)) profileEvents.add(fact.eventId);
        if (fact.worldVerified === true && !fact.isSecret && !fact.evidenceIssue && !fact.authorRevoked?.length &&
            !fact.authorOriginalContent && !known.has(fact.id)) worldEvents.add(fact.eventId);
        else otherEvents.add(fact.eventId);
        if (!requireKnowledge || known.has(fact.id)) usableEvents.add(fact.eventId);
    }
    const realtime = [];
    const rawFloors = new Set();
    for (const event of graph?.events?.values() || []) {
        if (!event || event.npcRepair || event.sourceDeleted || event.backfill?.sourceDeleted) continue;
        // The same directly evidenced fact can be backed by both an archive
        // and its original row. Keep both receipts, but store only one fact.
        if (event.backfill?.sharedFactIds?.some(id => {
            const fact = graph.facts.get(id);
            if (!fact?.content?.trim() || fact.sourceDeleted || (requireKnowledge && !known.has(id))) return false;
            const owner = graph.events.get(fact.eventId);
            const source = factSource(owner);
            return source && !source.sourceDeleted && !owner.sourceDeleted &&
                sameBackfillOrigin(source, event.backfill, fact.messageId);
        })) usableEvents.add(event.id);
        if (!event.backfill) {
            if (Number.isInteger(event.messageId) && event.messageId >= 0) realtime.push(event);
        } else if (!event.backfill.book) {
            for (const [floor] of event.backfill.refs || []) rawFloors.add(floor);
        }
    }
    for (const id of incidental) {
        const e=graph.events.get(id);
        if (substantive.has(id) || !e || e.npcRepair || e.sourceDeleted || e.segmentIds?.length || e.segmentOf ||
            e.rejectedPairs?.length || e.reviewPending || e.partialDelta || e.incompleteExtraction || e.refusedGrantCount ||
            e.backfill?.book || e.backfill?.sharedFactIds?.length || e.backfill?.refusedGrantCount ||
            e.backfill?.rejectedFactIds?.length) incidental.delete(id);
    }
    for (const id of worldEvents) {
        const event = graph.events.get(id);
        if (otherEvents.has(id) || !event || event.rejectedPairs?.length || event.segmentIds?.length ||
            event.partialDelta || event.incompleteExtraction || event.reviewPending || event.refusedGrantCount ||
            event.backfill?.book || event.backfill?.sharedFactIds?.length || event.backfill?.refusedGrantCount ||
            event.backfill?.rejectedFactIds?.length) worldEvents.delete(id);
    }
    for (const id of profileEvents) {
        const event = graph.events.get(id);
        if (unresolved.has(id) || usableEvents.has(id) || !event || event.rejectedPairs?.length || event.segmentIds?.length ||
            event.partialDelta || event.incompleteExtraction || event.reviewPending || event.refusedGrantCount ||
            event.backfill?.book || event.backfill?.sharedFactIds?.length || event.backfill?.refusedGrantCount ||
            event.backfill?.rejectedFactIds?.length) profileEvents.delete(id);
    }
    if (requireKnowledge) {
        for (const event of realtime) {
            if (!graph.floorEvidence?.(event.messageId, known).gap) continue;
            usableEvents.delete(event.id);
            worldEvents.delete(event.id);
            profileEvents.delete(event.id);
        }
    }
    return { usableEvents, worldEvents, profileEvents, incidental, realtime, rawFloors };
}

export function completeBackfillUnit(graph, unit, index = null) {
    return backfillUnitStatus(graph, unit, index) === 'completed';
}

// A verified empty extraction settles work, but cannot certify an archive,
// hide prose or grant anybody knowledge. Keep this separate from coverage.
export function settledUnit(status) {
    return status === 'completed' || status === 'noFacts' || status === 'worldOnly' || status === 'profileOnly';
}

export function backfillUnitStatus(graph, unit, index = null) {
    index ||= buildFloorCoverageIndex(graph);
    unit = resolveBackfillUnit(graph, unit, index);
    const event = graph?.events?.get(unit.key);
    const receipt = event?.backfill;
    if (!receipt || receipt.sourceDeleted || event.sourceDeleted || event.npcRepair ||
        (receipt.swipe != null && unit.swipe != null && receipt.swipe !== unit.swipe) ||
        !unit.stamp || receipt.stamp !== unit.stamp || (receipt.book || '') !== (unit.book || '')) return 'unbuilt';
    // Legacy book receipts may only carry the signature over stable refs.
    // Always check mapped refs too when present, especially after deletions.
    if (receipt.refs || !unit.book) {
        if (!Array.isArray(receipt.refs) || !unit.refs?.length || receipt.refs.length !== unit.refs.length ||
            !receipt.refs.every((ref, i) => ref?.[0] === unit.refs[i][0] && ref?.[1] === unit.refs[i][1])) return 'unbuilt';
    }
    if (event.reviewPending) return 'partial';
    if (!unit.book && index.incidental?.has(unit.key)) return 'noFacts';
    if (!unit.book && receipt.profileOnly && index.profileEvents?.has(unit.key)) return 'profileOnly';
    if (!unit.book && receipt.worldOnly && index.worldEvents?.has(unit.key)) return 'worldOnly';
    if (receipt.archiveComplete === false || receipt.refusedGrantCount > 0) return 'partial';
    if (!unit.book && receipt.noNewFacts === true && !receipt.usable && !index.usableEvents.has(unit.key)) return 'noFacts';
    return receipt.usable && index.usableEvents.has(unit.key) ? 'completed' : 'partial';
}

// Cache branch validation for the whole inspection, including overlapping
// archives. Never combine one event's stamp with another event's grants.
function verifiedRealtime(graph, chat, index, compiledFilter, stamps = null) {
    const floors = new Set(), empty = new Set(), noFacts = new Set(), worldOnly = new Set(), profileOnly = new Set();
    const currentStamp = floor => chat ? (chat[floor] ? floorStamp(chat[floor]) : null)
        : stamps?.get(floor) || graph.coveredFloors?.get(floor);
    for (const event of index.realtime) {
        if (event.segmentOf) continue;
        const floor = event.messageId;
        const row = chat?.[floor];
        if (!event.floorStamp || event.floorStamp !== currentStamp(floor) ||
            (row && event.swipe != null && (row.swipe_id ?? 0) !== event.swipe)) continue;
        const user = chat?.[floor - 1];
        if (event.userStamp != null && (currentStamp(floor - 1) !== event.userStamp ||
            (chat && !user?.is_user) || (user && event.userSwipe != null && (user.swipe_id ?? 0) !== event.userSwipe))) continue;
        if (row && !buildRawFloorSource(floor, row, event.floorStamp, compiledFilter).ok) continue;
        const pairs = Array.isArray(event.coveredPairFloors) ? event.coveredPairFloors : [];
        if (index.profileEvents?.has(event.id)) { profileOnly.add(floor); continue; }
        if (index.worldEvents?.has(event.id)) {
            worldOnly.add(floor);
            continue;
        }
        if (index.incidental?.has(event.id) && (!event.reviewFilter || event.reviewFilter===compiledFilter.signature)) {
            noFacts.add(floor);
            continue;
        }
        if (event.noNewFacts === true && event.metadataOnly && !event.partialDelta && !event.reviewPending &&
            !event.incompleteExtraction && !pairs.length && !index.usableEvents.has(event.id) &&
            (!event.reviewFilter || event.reviewFilter === compiledFilter.signature)) {
            noFacts.add(floor);
            continue;
        }
        // The final scene owns the turn receipt. An earlier scene can hold
        // the only new fact if the final continuation was uneventful.
        const usable = index.usableEvents.has(event.id) || event.segmentIds?.some(id => {
            const part = graph.events.get(id);
            return part && part.segmentOf === event.id && part.messageId === floor && part.floorStamp === event.floorStamp &&
                part.swipe === event.swipe && part.userStamp === event.userStamp && part.userSwipe === event.userSwipe &&
                index.usableEvents.has(id);
        });
        if (!usable || event.coverageComplete === false || event.partialDelta ||
            event.incompleteExtraction || event.reviewPending || event.refusedGrantCount > 0 ||
            (event.silent && !pairs.includes(floor))) {
            if (row && !row.is_user) empty.add(floor);
            continue;
        }
        floors.add(floor);
        // Only the immediately preceding input can be verified this way.
        // Older events store the input stamp in the ledger, not on the event.
        if (floor < 1 || row?.is_user || (chat && !user?.is_user) || !pairs.includes(floor - 1)) continue;
        const stamp = event.userStamp ?? graph.coveredFloors?.get(floor - 1);
        if (stamp && stamp === currentStamp(floor - 1) && (!user || rowData(user).text.trim())) floors.add(floor - 1);
    }
    return { floors, empty, noFacts, worldOnly, profileOnly };
}

export function reviewRealtime(graph, chat, index, storyFilter = null) {
    if (index.branch && index.branch.chat === chat && index.branch.storyFilter === storyFilter) return index.branch;
    const compiled = compileBackfillStoryFilter(storyFilter);
    index.branch = { chat, storyFilter, compiled, ...verifiedRealtime(graph, chat, index, compiled) };
    return index.branch;
}

export function effectiveRealtimeFloors(graph, chat, { storyFilter = null, index = null } = {}) {
    if (!graph || !Array.isArray(chat)) return new Set();
    const branch = reviewRealtime(graph, chat, index || buildFloorCoverageIndex(graph), storyFilter);
    if (!branch.compiled.valid) throw invalidStoryFilterError(branch.compiled);
    return branch.floors;
}

export function updateCoverage(graph, sources, { chat = null, storyFilter = null } = {}) {
    const index = buildFloorCoverageIndex(graph);
    const compiled = compileBackfillStoryFilter(storyFilter);
    if (!compiled.valid) throw invalidStoryFilterError(compiled);
    const stamps = new Map();
    const complete = new Set(), incomplete = new Set();
    for (const unit of sources) {
        for (const [floor, stamp] of unit.refs) stamps.set(floor, stamp);
        // An archive receipt concerns the summary, never all the raw floors.
        if (unit.book) continue;
        const target = completeBackfillUnit(graph, unit, index) ? complete : incomplete;
        for (const [floor] of unit.refs) target.add(floor);
    }
    const { floors } = verifiedRealtime(graph, chat, index, compiled, stamps);
    // A job may cover only one batch. Preserve valid raw evidence outside it,
    // checking all segments against the live story when available.
    for (const floor of index.rawFloors) {
        if (chat) {
            const row = chat[floor];
            if (row && completeRawFloor(floor, row, floorStamp(row), graph, index, compiled)) floors.add(floor);
        } else if (complete.has(floor) && !incomplete.has(floor)) {
            floors.add(floor);
        }
    }
    for (const floor of graph.coveredFloors.keys()) {
        if (!floors.has(floor)) graph.coveredFloors.delete(floor);
    }
    for (const floor of floors) {
        const stamp = chat ? floorStamp(chat[floor]) : stamps.get(floor);
        if (stamp) graph.coveredFloors.set(floor, stamp);
    }
}

// Fold every part of a long reply into one status. If only some of the
// parts have a receipt the floor is partial, even if those parts were empty.
export function replyStatus(branch, floor, parts = []) {
    if (branch.floors.has(floor)) return 'completed';
    if (parts.length && parts.every(settledUnit)) {
        if (parts.includes('profileOnly')) return 'profileOnly';
        if (parts.every(part => part === 'worldOnly' || part === 'noFacts') && parts.includes('worldOnly')) return 'worldOnly';
        return parts.every(part => part === 'noFacts') ? 'noFacts' : 'completed';
    }
    if (branch.profileOnly?.has(floor)) return 'profileOnly';
    if (branch.worldOnly?.has(floor)) return 'worldOnly';
    if (branch.noFacts.has(floor)) return 'noFacts';
    if (branch.empty.has(floor) || parts.some(part => part !== 'unbuilt')) return 'partial';
    // A broken block can fail before a graph event is created.
    return GRAPH_OPEN_RE.test(rowData(branch.chat[floor]).text) ? 'partial' : 'unbuilt';
}

export function floorStatusLists(states) {
    const result = { completedFloors: [], noFactsFloors: [], partialFloors: [], unbuiltFloors: [] };
    for (const [floor, status] of states) (result[status + 'Floors'] ??= []).push(floor);
    for (const list of Object.values(result)) list.sort((a, b) => a - b);
    return result;
}

export function rawPartStatuses(floor, msg, stamp, graph, index, compiledFilter) {
    if (!index.rawFloors.has(floor)) return [];
    const raw = buildRawFloorSource(floor, msg, stamp, compiledFilter);
    if (!raw.ok) return [];
    return splitSource(raw.source, '').map(unit =>
        backfillUnitStatus(graph, { ...unit, swipe: msg.swipe_id ?? 0 }, index));
}

export function completeRawFloor(floor, msg, stamp, graph, index, compiledFilter) {
    const parts = rawPartStatuses(floor, msg, stamp, graph, index, compiledFilter);
    return parts.length > 0 && parts.every(status => status === 'completed');
}
