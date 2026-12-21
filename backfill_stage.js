// Haro runtime · Merge accepted evidence into a private copy. No host writes or provider calls.
import { buildFloorCoverageIndex } from './floor_coverage.js';
import { applyBackfillCommitments, mergeBackfillItem } from './backfill_merge.js';
import { rowData } from './floor_source.js';
import { turnEvidence } from './turn_source.js';

export function retireBackfillEvents(staged, ids) {
    if (!ids.size) return;
    staged.retractProfileSources(ids);
    const removed = new Set();
    for (const [id, fact] of staged.facts) {
        if (!ids.has(fact.eventId)) continue;
        removed.add(id);
        staged.facts.delete(id);
        for (const entity of fact.entities || []) staged.entities.get(entity)?.delete(id);
        for (const edges of staged.knowledgeEdges.values()) edges.delete(id);
        for (const p of staged.personas?.values() || []) p.knowledge.delete(id);
    }
    for (const id of ids) staged.events.delete(id);
    staged.pruneRecallLog({ factIds: removed });
    staged.removeCommitmentEvidence(v=>removed.has(v.factId));
    staged.invalidateChaptersByFactIds(removed);
}

export async function stageBackfill(staged, decoded, {rows,sources,obsolete,approved,autoCommitments,signal,active}) {
    const vectorIds = new Set();
    const preservedCoreIds = new Set();
    const preservedCoreByContent = new Set();
    const affectedEventIds = new Set([...obsolete, ...decoded.map(item => item.event.id)]);
    for (const [fid, fact] of staged.facts) {
        if (!fact.isCore || !affectedEventIds.has(fact.eventId)) continue;
        preservedCoreIds.add(fid);
        preservedCoreByContent.add(`${fact.eventId}::${String(fact.content || '').trim()}`);
    }
    retireBackfillEvents(staged, obsolete);
    let confirmed = 0, partial = 0, empty = 0, quiet = 0;
    for (const item of decoded) {
        const id = item.event.id;
        const source = sources.get(id);
        if (!source) throw Error('来源已变化，请重新回填');
        if (!source.book) item.event.backfill.swipe = source.swipe;
        if (!item.facts.length) {
            const prior = staged.events.get(id)?.backfill;
            // Store only the receipt. A second empty answer must
            // never replace a real fact or its author edits.
            if (!source.book && (!prior || prior.attemptOnly || prior.sourceDeleted)) {
                if (prior?.sourceDeleted) retireBackfillEvents(staged, new Set([id]));
                const receipt = item.event.backfill;
                if (receipt.noNewFacts) quiet++;
                else { receipt.attemptOnly = true; empty++; }
                staged.events.set(id, { id, messageId: item.event.messageId, backfill: receipt });
            } else empty++;
            continue;
        }
        for (const f of item.facts) {
            if (preservedCoreIds.has(f.id) || preservedCoreByContent.has(`${id}::${String(f.content || '').trim()}`)) {
                f.isCore = true;
            }
        }
        // A retired source with the same storage key must not be
        // resurrected by a new response. Live partials are additive.
        const priorReceipt = staged.events.get(id)?.backfill;
        if (priorReceipt?.sourceDeleted || priorReceipt?.attemptOnly) retireBackfillEvents(staged, new Set([id]));
        const previous = staged.events.has(id) ? staged.serialize({ binaryEmbeddings: true }) : null;
        item.event.backfill.usable = true;
        const merged = mergeBackfillItem(staged, item, rows, source.text);
        const refused = await staged.ingestEvent(merged,{signal,skipEmbedding:true});
        if (!active()) return null;
        for (const fact of merged.facts) vectorIds.add(fact.id);
        for (const grant of merged.epistemicGrants) vectorIds.add(grant.factId);
        if (autoCommitments && merged.commitmentChanges?.length) applyBackfillCommitments(staged,merged);
        const refusedCount = Array.isArray(refused) ? refused.length : 0;
        if (Array.isArray(item.aliasSuggestions) && typeof staged.recordAliasCandidate === 'function') {
            for (const sug of item.aliasSuggestions) {
                staged.recordAliasCandidate(sug.npcId, sug.alias, item.event.messageId);
            }
        }
        const receipt = staged.events.get(id)?.backfill;
        if (!receipt) throw Error('无法核对本批记忆的来源');
        if (approved) receipt.confirmedBody=true;
        receipt.refusedGrantCount = refusedCount;
        // Only a partial first attempt needs the retry index.
        const retrySpans=receipt.retrySpans, retryTextStamp=receipt.retryTextStamp;
        delete receipt.retrySpans;
        delete receipt.retryTextStamp;
        for (const fid of [...(receipt.rejectedFactIds || []), ...(refused || []).map(r => r.factId)]) {
            const rejected = staged.facts.get(fid);
            if (rejected && !staged.hasFactHolderAtFloor(fid)) rejected.evidenceIssue = true;
        }
        let local;
        if (!receipt.book && !previous && !refusedCount && !item.skippedCount) {
            const floor = merged.event.messageId;
            const row = rows[floor];
            if (row && !row.is_user && !row.is_system) local = staged.reconcileAttribution(
                () => approved?.text || turnEvidence(rowData(row).text, floor).prose, { floor, audit: false });
        }
        if (!receipt.book && !refusedCount && !item.skippedCount) {
            const floor=merged.event.messageId, original=rows[floor];
            if (original && !original.is_user && !original.is_system)
                staged.projectProfileChanges(merged.facts,floor,approved?.text || turnEvidence(rowData(original).text,floor).prose,[],id);
            if (staged.personas.size && buildFloorCoverageIndex(staged).profileEvents.has(id)) {
                receipt.profileOnly=true;
                receipt.archiveComplete=false;
                confirmed++;
                continue;
            }
        }
        if (local?.activated && buildFloorCoverageIndex(staged).worldEvents.has(id)) {
            receipt.worldOnly = true;
            receipt.archiveComplete = false;
            confirmed++;
            continue;
        }
        receipt.archiveComplete = item.skippedCount === 0 && refusedCount === 0 && (item.epistemicGrants.length > 0 || local?.repaired > 0) &&
            buildFloorCoverageIndex(staged).usableEvents.has(id);
        // Verified raw facts were projected once above with their
        // event ID. An archive alone never changes a profile.
        if (receipt.archiveComplete) {
            confirmed++;
        } else {
            partial++;
            if (previous) staged.deserialize(previous);
            else if (retrySpans) Object.assign(receipt,{retrySpans,retryTextStamp});
        }
    }
    return {vectorIds,confirmed,partial,empty,quiet};
}
