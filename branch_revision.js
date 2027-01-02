// Haro runtime · Shared evidence rules for live replacements and offline edits.
// Mutations below run inside the graph writer. They never start a provider job.
import { floorStamp, rowData } from './floor_source.js';
import { extractQueryFloorText } from './story_filter.js';
import { currentStoryFilter } from './runtime_config.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { graph } from './runtime_session.js';
import { readTurnDeltas } from './graph_ingest.js';
import { silentFailureMatches, staleRevision } from './turn_source.js';
import { rejectInline } from './task_recovery.js';

export function affectedTurnFloors(floor) {
    const affected = new Set([floor]);
    for (const event of graph.events.values()) {
        if (!event.backfill && event.messageId === floor && Array.isArray(event.coveredPairFloors)) {
            for (const paired of event.coveredPairFloors) affected.add(paired);
        }
    }
    return [...affected];
}

// A matching swipe number alone cannot restore a fact, relationship or receipt.
function acceptsBranchSnapshot(ctx, source, snapshot) {
    if (!source || !silentFailureMatches(ctx,source,true)) return false;
    if (!snapshot.events.length) {
        const manual = snapshot.relationStamp === source.stamp && snapshot.relationOps?.length &&
            snapshot.relationOps.every(([, , op]) => op.source === 'manual');
        const recalled = snapshot.recallStamp === source.stamp && snapshot.verifiedRecalls?.length;
        return !snapshot.facts.length && Boolean(manual || recalled) &&
            (!snapshot.relationOps?.length || !!manual) && (!snapshot.verifiedRecalls?.length || !!recalled);
    }
    const quiet = snapshot.events.some(([, ev]) => ev.noNewFacts && !ev.partialDelta && !ev.incompleteExtraction &&
        ev.reviewFilter === extractQueryFloorText(ctx.chat[source.floor],currentStoryFilter(),source.floor).filterSignature);
    return Boolean(quiet || snapshot.facts.length || snapshot.relationOps?.length || snapshot.edges?.length ||
        snapshot.verifiedRecalls?.length) && snapshot.events.every(([, ev]) => matchesTurn(ev,source)) &&
        (snapshot.coveredPairs || []).every(([floor,stamp]) => ctx.chat[floor]?.is_user && floorStamp(ctx.chat[floor]) === stamp);
}

// Same-branch edits preserve manual relationships. Switching candidates must
// snapshot the old one first. A continuation keeps its own verified receipts.
export function reviseSelectedTurn(ctx, floor, kind, source, options={}) {
    const row = ctx.chat[floor];
    const stamp = row ? floorStamp(row) : null;
    const swipe = row?.swipe_id ?? 0;
    const prior = realtimeEventAt(graph,floor);
    const text = row && rowData(row).text;
    const stale = source && (kind !== 'swipe' || options.previousSwipe === swipe) &&
        staleRevision(prior,row,source,text);
    if (stale) rejectInline(floor,row);
    if (kind === 'swipe') {
        const restored = graph.switchSwipeBranch(floor,options.previousSwipe,swipe,
            snap => !stale && acceptsBranchSnapshot(ctx,source,snap),options.previousStamp);
        graph.invalidateChangedSources(floor,stamp,swipe);
        return { restored, changed:true };
    }

    const received = kind === 'received';
    const replaced = prior?.floorStamp && prior.floorStamp !== stamp;
    let changed = false;
    if (!received || replaced || options.replacing || graph.coveredFloors.has(floor) || graph.floorSummaries?.has?.(floor)) {
        const result = graph.invalidateChangedSources(floor,stamp,swipe);
        changed = !!(result.markedEvents || result.releasedCoverage || result.invalidatedSummaries);
    }
    // The normal inline writer merges continuations. Only discard the old turn
    // here if there is no fresh delta, or it belongs to a different selection.
    if (!received || (prior && (stale || (prior.swipe !== undefined && prior.swipe !== swipe) ||
            (replaced && !readTurnDeltas(text).parts.length)))) {
        const sameBranchEdit = kind === 'edit' || (kind === 'reopen' && !!source && prior?.swipe === swipe);
        graph.rollbackFloor(floor,{
            keepManualRelations:sameBranchEdit,
            keepManualFloorSummary:sameBranchEdit,
            keepVerifiedRecalls:received && options.continuing && prior?.swipe === swipe
        });
        changed = true;
    }
    return { restored:false, changed };
}
