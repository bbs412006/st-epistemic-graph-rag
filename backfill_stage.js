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
    let confirmed = 0, partial = 0, empty = 0, quiet = 0, profiles = 0;
    // Prove fields against the selected raw source, never a recap or a
    // neighbouring chunk. A profile-only item is valid without new facts.
    function project(item,source,event,facts) {
        const floor=event.messageId, row=rows[floor];
        if (source.book || source.refs?.length!==1 || !row || row.is_user || row.is_system) return 0;
        const full=approved?.text || turnEvidence(rowData(row).text,floor).prose;
        if (!full) return 0;
        const prefix=(row.name || 'assistant')+'：';
        const part=source.text.startsWith(prefix)?source.text.slice(prefix.length):source.text;
        if (!part || !full.includes(part)) return 0;
        // Keep full sentence boundaries around a matching chunk. A piece
        // starting halfway through a denial must not become an assertion.
        const offset=full.indexOf(part);
        // An adjacent chunk cannot supply a profile or complete a clipped
        // conditional. Keep only sentences whose boundaries are in this part.
        let prose=part;
        if (offset>0 && !/[。！？!\n]/u.test(full[offset-1])) {
            const i=prose.search(/[。！？!\n]/u);
            if (i<0) return 0;
            prose=prose.slice(i+1);
        }
        if (offset+part.length<full.length) prose=prose.replace(/[^。！？!\n]+$/u,'');
        const roster=item.event.participants || [];
        const explicit=staged.applyStoryProfiles({
            floor,prose,roster,patches:item.profilePatches,originEvent:event.id
        });
        const count=facts.length ? staged.projectProfileChanges(facts,floor,prose,explicit,event.id) : 0;
        return explicit.length+count;
    }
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
                if (!item.skippedCount && (receipt.noNewFacts || item.profilePatches?.length)) {
                    for (const name of new Set([...item.event.participants,...(item.event.trackedNpcs||[])])) {
                        if (item.event.trackedNpcs?.length && !item.event.trackedNpcs.includes(name)) continue;
                        if (item.event.trackedNpcs?.includes(name)) staged.ensureNpc(name);
                    }
                    const added=project(item,source,item.event,[]);
                    profiles+=added;
                    if (added && item.profileOnlyReply) receipt.noNewFacts=true;
                }
                if (receipt.noNewFacts) quiet++;
                else { receipt.attemptOnly = true; empty++; }
                staged.events.set(id, { id, messageId: item.event.messageId, backfill: receipt,
                    participants:item.event.participants.filter(name=>staged.npcs.has(name)) });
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
        const changes=project(item,source,merged.event,!refusedCount && !item.skippedCount ? merged.facts : []);
        profiles+=changes;
        if (!receipt.book && !refusedCount && !item.skippedCount) {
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
            if (previous) { staged.deserialize(previous); profiles-=changes; }
            else if (retrySpans) Object.assign(receipt,{retrySpans,retryTextStamp});
        }
    }
    return {vectorIds,confirmed,partial,empty,quiet,profiles};
}
