// Haro runtime · Merge accepted evidence into a private copy. No host writes or provider calls.
import { reviewTurn } from './turn_review.js';
import { matchesTurn, pairedPlayer, realtimeEventAt } from './turn_identity.js';
import { buildFloorCoverageIndex } from './floor_coverage.js';
import { reconcileRejectedPairs } from './floor_evidence.js';
import { applyBackfillCommitments, mergeBackfillItem } from './backfill_merge.js';
import { isReadableChatRow, rowData } from './floor_source.js';
import { turnEvidence } from './turn_source.js';
import { currentStoryFilter, getSettings } from './runtime_config.js';
import { extractAssistantStoryText } from './story_filter.js';
import { rawPartProse } from './backfill_evidence.js';
import { applyStoryBeliefs } from './perspective_beliefs.js';
import { applyNpcRelations, bindRelationTurnFacts, floorRelationStamp } from './role_turn.js';
import { appendWriteAudit, auditFactOwners, auditReviewGaps, auditWrite, createWriteAudit, grantDecisionLogger, writeSourceLabel } from './write_audit.js';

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
    }
    staged.beliefObservations = staged.beliefObservations.filter(r=>!ids.has(r.sceneId) && !removed.has(r.factId));
    for (const id of ids) staged.events.delete(id);
    staged.pruneRecallLog({ factIds: removed });
    staged.removeCommitmentEvidence(v=>removed.has(v.factId));
    staged.pruneRelationFactIds?.(removed);
    staged.invalidateChaptersByFactIds(removed);
}

export async function stageBackfill(staged, decoded, {rows,sources,obsolete,approved,autoCommitments,signal,active,onNewNpcs=null,candidateNames,writeAudit}) {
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
    let confirmed = 0, partial = 0, empty = 0, quiet = 0, profiles = 0, writtenGrants = 0;
    // Prove fields against the selected raw source, never a recap or a
    // neighbouring chunk. A profile-only item is valid without new facts.
    const passages = new Map(), wholeSources = new Set();
    function sourceProse(source,event) {
        if (passages.has(source)) return passages.get(source);
        const floor=event.messageId, row=rows[floor];
        if (source.book || source.refs?.length!==1 || !isReadableChatRow(row)) return '';
        const full=approved?.text || extractAssistantStoryText(rowData(row).text,currentStoryFilter(),floor).text;
        if (!approved && !source.partIndex && (source.text===full ||
            source.text===(row.name || 'assistant')+'：'+full)) wholeSources.add(source);
        const prose=rawPartProse(source,row,full);
        passages.set(source,prose);
        return prose;
    }
    // Use the same per-action audit after merging raw evidence. An
    // incomplete source can keep its confirmed facts without certifying
    // the original for hiding. A recap can never prove what a person saw.
    function pendingEvidence(source,id,audit) {
        const event=staged.events.get(id);
        if (!event || source.book) return false;
        const prose=sourceProse(source,event);
        if (!prose) return false;
        const {gaps}=reviewTurn({graph:staged,event,prose,floor:event.messageId,
            autoCommitments,rawBackfill:true});
        if (!gaps.length) return false;
        auditReviewGaps(audit,staged,event.messageId,gaps);
        event.reviewPending=true;
        event.backfill.archiveComplete=false;
        return true;
    }
    function projectRoles(roles,source,event,{idMap=null,audit=null,normalizedFacts=null}={}) {
        if (!event || source.book) return;
        const floor=event.messageId, prose=sourceProse(source,event);
        if (!prose) return;
        const participants=[...new Set([...(event.participants || []), ...(event.earlierParticipants || [])])];
        if (roles.beliefs && getSettings().recallV2?.theoryOfMind!==false) {
            applyStoryBeliefs(staged,roles.beliefs,{floor,prose,participants,sceneId:event.id});
        }
        if (roles.relations) applyNpcRelations(staged,{
            floor,prose,contextNpcs:participants,relations:roles.relations,originEvent:event.id,idMap,audit
        });
        if (Array.isArray(normalizedFacts) && normalizedFacts.length) {
            bindRelationTurnFacts(staged,normalizedFacts,floor,event.id);
        }
        const row=rows[floor];
        if (isReadableChatRow(row)) {
            event.relationReviewStamp=floorRelationStamp(staged,event,row,prose);
        }
    }
    function project(item,source,event,facts) {
        const floor=event.messageId;
        const prose=sourceProse(source,event);
        if (!prose) return 0;
        const roster=item.event.participants || [];
        let seeded=0;
        const explicit=staged.applyStoryProfiles({
            floor,prose,roster,patches:item.profilePatches,originEvent:event.id,
            onNewNpc: onNewNpcs ? (npcId => { seeded += Number(onNewNpcs([npcId], floor, event.id)) || 0; }) : null
        });
        const count=facts.length ? staged.projectProfileChanges(facts,floor,prose,explicit,event.id) : 0;
        return seeded+explicit.length+count;
    }
    const examined=new Set();
    for (const item of decoded) {
        const id = item.event.id;
        const source = sources.get(id);
        if (!source) throw Error('来源已变化，请重新回填');
        const audit=createWriteAudit(writeSourceLabel(source));
        appendWriteAudit(audit,item.writeAudit);
        if (!source.book) item.event.backfill.swipe = source.swipe;
        // A protagonist and roles created by an earlier roster already exist
        // by their first real encounter. The creation hook alone misses them.
        if (onNewNpcs && candidateNames) {
            const ids=candidateNames([item]).map(n=>staged.resolveNpcId(n,{floor:item.event.messageId}))
                .filter(n=>staged.npcs.has(n) && !examined.has(n));
            for (const n of ids) examined.add(n);
            if (ids.length) profiles+=onNewNpcs([...new Set(ids)],item.event.messageId,id);
        }
        const blockingSkipped = Number.isInteger(item.blockingSkippedCount) ? item.blockingSkippedCount : item.skippedCount;
        if (!item.facts.length) {
            const prior = staged.events.get(id)?.backfill;
            // Store only the receipt. A second empty answer must
            // never replace a real fact or its author edits.
            if (!source.book && (!prior || prior.attemptOnly || prior.sourceDeleted)) {
                if (prior?.sourceDeleted) retireBackfillEvents(staged, new Set([id]));
                const receipt = item.event.backfill;
                if (!blockingSkipped && (receipt.noNewFacts || item.profilePatches?.length)) {
                    const beforeZero = onNewNpcs ? new Set(staged.npcs.keys()) : null;
                    for (const name of new Set([...item.event.participants,...(item.event.trackedNpcs||[])])) {
                        if (item.event.trackedNpcs?.length && !item.event.trackedNpcs.includes(name)) continue;
                        if (item.event.trackedNpcs?.includes(name) && !staged.isContextualAlias(name)) staged.ensureNpc(name, name, [], { origin: 'auto' });
                    }
                    if (onNewNpcs && beforeZero) {
                        const created = [...staged.npcs.keys()].filter(nid => !beforeZero.has(nid));
                        if (created.length) profiles += Number(onNewNpcs(created, item.event.messageId, id)) || 0;
                    }
                    staged.recordIntroductions(item.event,sourceProse(source,item.event),item);
                    const added=project(item,source,item.event,[]);
                    profiles+=added;
                    if (added && item.profileOnlyReply) receipt.noNewFacts=true;
                }
                staged.events.set(id, { id, messageId: item.event.messageId, backfill: receipt,
                    ...(item.event.identityNotes?.length && {identityNotes:item.event.identityNotes}),
                    participants:item.event.participants.filter(name=>staged.npcs.has(name)) });
                if (receipt.noNewFacts && !blockingSkipped) projectRoles(item,source,staged.events.get(id),{audit});
                if (receipt.noNewFacts && pendingEvidence(source,id,audit)) {
                    delete receipt.noNewFacts;
                    receipt.attemptOnly=true;
                    receipt.attemptCount = (prior && !prior.sourceDeleted && prior.stamp === receipt.stamp &&
                        (prior.swipe == null || prior.swipe === receipt.swipe)) ? (Number(prior.attemptCount) || 1) + 1 : 1;
                    partial++;
                } else if (receipt.noNewFacts) quiet++;
                else {
                    receipt.attemptOnly = true;
                    receipt.attemptCount = (prior && !prior.sourceDeleted && prior.stamp === receipt.stamp &&
                        (prior.swipe == null || prior.swipe === receipt.swipe)) ? (Number(prior.attemptCount) || 1) + 1 : 1;
                    empty++;
                }
            } else empty++;
            if (!audit.rows.length) {
                const quiet=item.event.backfill.noNewFacts;
                auditWrite(audit,staged,item.event.messageId,null,'事实提取',quiet?'无新增':'未入图',
                    quiet ? '模型确认无新增事实' : '本来源没有返回可用事实，保留原有记录',!quiet);
            }
            appendWriteAudit(writeAudit,audit);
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
        const countEventKnowledgeEdges = () => {
            const eventFactIds = new Set();
            for (const [fid, f] of staged.facts) {
                if (f?.eventId === id && !f.sourceDeleted) eventFactIds.add(fid);
            }
            if (!eventFactIds.size) return 0;
            let n = 0;
            for (const edges of staged.knowledgeEdges.values()) {
                for (const fid of eventFactIds) {
                    const edge = edges?.get?.(fid);
                    if (edge && !edge.forgotten) n++;
                }
            }
            return n;
        };
        const previous = staged.events.has(id) ? staged.serialize({ binaryEmbeddings: true }) : null;
        const prevEdgeCount = previous ? countEventKnowledgeEdges() : 0;
        item.event.backfill.usable = true;
        const remap=new Map(), skipped=[];
        const merged = mergeBackfillItem(staged, item, rows, source.text,{
            remap,onSkip:(pair,reason,kept)=>skipped.push({pair,reason,kept,stage:'回填合并'})
        });
        const decisions=createWriteAudit(audit.origin);
        let seededInIngest = 0;
        const refused = await staged.ingestEvent(merged,{
            signal,skipEmbedding:true,identityProse:sourceProse(source,item.event),
            onGrantDecision:grantDecisionLogger(decisions,staged,item.event.messageId),
            onNewNpcs: onNewNpcs ? ((ids, ev) => { seededInIngest += Number(onNewNpcs(ids, ev.messageId, ev.id)) || 0; }) : null
        });
        if (!active()) return null;
        profiles += seededInIngest;
        for (const fact of merged.facts) vectorIds.add(fact.id);
        for (const grant of merged.epistemicGrants) vectorIds.add(grant.factId);
        if (autoCommitments && merged.commitmentChanges?.length) applyBackfillCommitments(staged,merged);
        const refusedCount = Array.isArray(refused) ? refused.length : 0;
        if (Array.isArray(item.aliasSuggestions) && typeof staged.recordAliasCandidate === 'function') {
            for (const sug of item.aliasSuggestions) {
                if (!source.book) staged.recordAliasCandidate(sug.npcId, sug.alias, item.event.messageId, { prose:sourceProse(source,item.event), originEvent:id });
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
        const refusedIds = new Set((refused || []).map(r => r.factId));
        for (const fid of [...(receipt.rejectedFactIds || []), ...refusedIds]) {
            const rejected = staged.facts.get(fid);
            if (rejected && !staged.hasFactHolderAtFloor(fid)) rejected.evidenceIssue = true;
        }
        const blockingSet = Array.isArray(item.blockingRejectedFactIds)
            ? new Set(item.blockingRejectedFactIds.map(fid => remap.get(fid)).filter(Boolean))
            : null;
        if (blockingSet) {
            const keptRejected = (receipt.rejectedFactIds || []).filter(fid => blockingSet.has(fid));
            if (keptRejected.length) receipt.rejectedFactIds = keptRejected;
            else delete receipt.rejectedFactIds;
        }
        for (const fid of remap.values()) {
            const stored = staged.facts.get(fid);
            if (stored?.evidenceIssue && staged.hasFactHolderAtFloor(fid) &&
                (!blockingSet || !blockingSet.has(fid)) && !refusedIds.has(fid)) {
                delete stored.evidenceIssue;
            }
        }
        let local;
        if (!receipt.book && !previous && !refusedCount && !blockingSkipped) {
            const floor = merged.event.messageId;
            const row = rows[floor];
            if (isReadableChatRow(row)) local = staged.reconcileAttribution(
                () => approved?.text || turnEvidence(rowData(row).text, floor).prose,
                { floor, audit: false, onRepair:grantDecisionLogger(decisions,staged,floor,'本地补认',true) });
        }
        const changes=project(item,source,merged.event,!refusedCount && !blockingSkipped ? merged.facts : []);
        profiles+=changes;
        projectRoles(merged,source,staged.events.get(id),{idMap:remap,audit,normalizedFacts:merged.facts});
        // Resolve incoming references only after the merge has decided which
        // earlier fact (if any) owns this occurrence.
        for (const row of [...(item.rejected || []),...skipped]) {
            const factId=remap.get(row.pair.factId);
            const floor=row.pair.learnedAtMsg ?? staged.facts.get(factId)?.messageId ?? item.event.messageId;
            auditWrite(audit,staged,floor,{...row.pair,factId:factId || row.pair.factId},
                row.stage || '引文核验',
                row.kept?'已保留':'未写入',row.reason,!row.kept,{local:!factId});
        }
        appendWriteAudit(audit,decisions);
        auditFactOwners(audit,staged,remap.values(),item.event.messageId);
        const pending=!refusedCount && !blockingSkipped && pendingEvidence(source,id,audit);
        if (!pending && !receipt.book && !refusedCount && !blockingSkipped) {
            if (buildFloorCoverageIndex(staged).profileEvents.has(id)) {
                receipt.profileOnly=true;
                receipt.archiveComplete=false;
                confirmed++;
                appendWriteAudit(writeAudit,audit);
                continue;
            }
        }
        if (!pending && local?.activated && buildFloorCoverageIndex(staged).worldEvents.has(id)) {
            receipt.worldOnly = true;
            receipt.archiveComplete = false;
            confirmed++;
            appendWriteAudit(writeAudit,audit);
            continue;
        }
        receipt.archiveComplete = !pending && blockingSkipped === 0 && refusedCount === 0 && (item.epistemicGrants.length > 0 || local?.repaired > 0) &&
            buildFloorCoverageIndex(staged).usableEvents.has(id);
        // Verified raw facts were projected once above with their
        // event ID. An archive alone never changes a profile.
        if (receipt.archiveComplete) {
            delete receipt.attemptCount;
            // A successful raw retry can settle a live omission. Never
            // certify the original receipt itself; the raw facts are still
            // required, and invalidating their branch removes coverage.
            const floor=merged.event.messageId;
            const live=wholeSources.has(source) && realtimeEventAt(staged,floor);
            if (live && !live.sourceDeleted && !live.partialDelta &&
                !live.segmentIds?.length &&
                matchesTurn(live,{stamp:source.refs[0][1],swipe:rows[floor].swipe_id??0,...pairedPlayer(rows[floor-1],{allowArchived:true})})) {
                const liveProse=sourceProse(source,live);
                reconcileRejectedPairs(staged,live,{prose:liveProse,floor,pruneDenied:true,clearIncomplete:true});
                const liveGaps=reviewTurn({graph:staged,event:live,floor,prose:liveProse,autoCommitments,
                    supplement:staged.events.get(id)}).gaps;
                if (!liveGaps.length && live.rejectedPairs?.length) {
                    reconcileRejectedPairs(staged,live,{prose:liveProse,floor,pruneUnconfirmed:true,clearIncomplete:true});
                }
                if (!liveGaps.length && !live.refusedGrantCount && !live.rejectedPairs?.length) {
                    if (live.incompleteExtraction) {
                        delete live.incompleteExtraction;
                        live.coverageComplete=false;
                        live.coveredPairFloors=[];
                    }
                    if (live.reviewPending) delete live.reviewPending;
                }
            }
            confirmed++;
            writtenGrants += Math.max(0, countEventKnowledgeEdges() - prevEdgeCount);
            appendWriteAudit(writeAudit,audit);
        } else {
            partial++;
            const nextAttemptCount = (!receipt.book && priorReceipt && !priorReceipt.sourceDeleted &&
                priorReceipt.stamp === receipt.stamp && (priorReceipt.swipe == null || priorReceipt.swipe === receipt.swipe))
                ? (Number(priorReceipt.attemptCount) || 1) + 1 : 1;
            const nextEdgeCount = countEventKnowledgeEdges();
            if (previous && nextEdgeCount <= prevEdgeCount) {
                staged.deserialize(previous);
                const restoredBf = staged.events.get(id)?.backfill;
                if (restoredBf && !restoredBf.book) restoredBf.attemptCount = nextAttemptCount;
                profiles-=(changes+seededInIngest);
                const reason='复提不完整且未增加知情记录，已恢复原存档';
                auditWrite(audit,staged,item.event.messageId,null,'回填合并','已回退',reason);
                appendWriteAudit(writeAudit,audit,reason);
            }
            else {
                if (!receipt.book) receipt.attemptCount = nextAttemptCount;
                appendWriteAudit(writeAudit,audit);
                writtenGrants += Math.max(0, nextEdgeCount - prevEdgeCount);
                if (retrySpans) Object.assign(receipt,{retrySpans,retryTextStamp});
            }
        }
    }
    return {vectorIds,confirmed,partial,empty,quiet,profiles,writtenGrants};
}
