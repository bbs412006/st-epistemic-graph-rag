// A matching source stamp proves identity, never that a memory is usable.
// Read live evidence so withdrawal, forgetting, edits and swipe changes are immediate.
import { sceneOnly } from './fact_policy.js';
import { unclaimedAction } from './grant_review.js';
import { deniedWitnessInSource, surfaceWitnessInSource } from './npc_evidence.js';

export function validHolder(graph, id, owner, edge) {
    if (!owner || !edge || edge.forgotten || edge.confidence === 0 ||
        graph.excludedNpcs?.has(owner) || graph.archivedNpcs?.has(owner) ||
        (edge.factId && edge.factId !== id)) return false;
    return !graph._evidenceAt || !!graph._evidenceAt(owner,id);
}

function deniedInProse(graph, npcId, fact, prose) {
    if (!prose || !fact?.content) return false;
    const npc = graph.npcs?.get(npcId);
    const isProtag = Boolean(npc?.isProtagonist || graph.isProtagonistId?.(npcId));
    const allNames = [npcId, npc?.name, ...(npc?.aliases || [])].filter(Boolean);
    if (!allNames.length) return false;
    const norm = prose.normalize('NFKC').toLowerCase();
    const hasName = allNames.some(n => norm.includes(String(n).normalize('NFKC').toLowerCase()));
    const masked = isProtag ? prose.replace(/“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』/g, m => ' '.repeat(m.length)) : '';
    const hasSecondPerson = isProtag && /(?:你(?!们)|\byou\b)/iu.test(masked);
    if (!hasName && !hasSecondPerson) return true;
    const names = allNames.filter(n => !graph.resolveNpcId || graph.resolveNpcId(n) === npcId);
    if (!names.length && !hasSecondPerson) return false;
    const roster = [...(graph.npcs?.values() || [])].flatMap(n => [n.name, ...(n.aliases || [])]);
    const checkNames = hasSecondPerson ? [...names, '你'] : names;
    const checkProse = hasSecondPerson && !hasName ? masked.replace(/你们/g, '  ') : prose;
    return deniedWitnessInSource(checkProse, checkNames, fact.content, roster) ||
        (fact.isSecret && surfaceWitnessInSource(checkProse, checkNames, fact.content));
}

// Clear rejected pairs that have since been granted, author-revoked, removed,
// or proven to be false-positive over-grants during a clean full-prose pass.
export function reconcileRejectedPairs(graph, event, { pairs = null, factId = '', prose = '', floor = event?.messageId, pruneDenied = false, pruneUnconfirmed = false, clearIncomplete = false } = {}) {
    if (!event?.rejectedPairs?.length) return 0;
    const explicit = Array.isArray(pairs) ? pairs : null;
    const resolvedFactIds = new Set();
    const unresolved = event.rejectedPairs.filter(pair => {
        if (!pair) return false;
        const matched = (factId && pair.factId === factId) ||
            (explicit && explicit.some(g => g?.factId === pair.factId && g?.npcId === pair.npcId));
        const fact = graph.facts?.get(pair.factId);
        const gone = Boolean(fact && graph.isFactSourceDeleted?.(fact));
        const held = Boolean(fact && !gone && validHolder(graph, pair.factId, pair.npcId, graph.knowledgeEdges?.get(pair.npcId)?.get(pair.factId)));
        const revoked = Boolean(fact && !gone && fact.authorRevoked?.includes(pair.npcId));
        const falseGrant = Boolean(!gone && (
            (pruneUnconfirmed && (!fact || graph.hasFactHolderAtFloor?.(pair.factId))) ||
            (pruneDenied && fact && graph.hasFactHolderAtFloor?.(pair.factId) && (
                graph.findExcludedNpc?.(pair.npcId) ||
                deniedInProse(graph, pair.npcId, fact, prose)
            ))
        ));
        if (matched || gone || held || revoked || falseGrant) {
            if (pair.factId) resolvedFactIds.add(pair.factId);
            return false;
        }
        return true;
    });
    const resolvedCount = event.rejectedPairs.length - unresolved.length;
    if (!resolvedCount) return 0;
    if (!unresolved.length) {
        delete event.rejectedPairs;
        delete event.refusedGrantCount;
        if (clearIncomplete) delete event.incompleteExtraction;
    } else {
        event.rejectedPairs = unresolved;
        if (event.refusedGrantCount > 0) {
            event.refusedGrantCount = Math.max(0, event.refusedGrantCount - resolvedCount);
            if (!event.refusedGrantCount) delete event.refusedGrantCount;
        }
    }
    for (const fid of resolvedFactIds) {
        const fact = graph.facts?.get(fid);
        if (fact?.evidenceIssue && !unresolved.some(p => p.factId === fid) && graph.hasFactHolderAtFloor?.(fid)) {
            delete fact.evidenceIssue;
        }
    }
    return resolvedCount;
}

function knownFact(graph, id, holders) {
    for (const [owner,edges] of graph.knowledgeEdges || []) {
        if (validHolder(graph,id,owner,edges.get(id))) {
            if (!holders) return true;
            holders.add(owner);
        }
    }
    return !!holders?.size;
}

export function evidenceAtFloor(graph, floor, known = null, details = false) {
    let facts=0, held=0, profiles=0, world=0, unresolved=0, secret=0, refused=0, missingActor=false;
    const seen=new Set(), owners=new Set();
    for (const id of graph.factsByFloor?.get(floor) || []) {
        const f=graph.facts.get(id), e=graph.events.get(f?.eventId);
        if (!f || !e || f.sourceDeleted || e.sourceDeleted || e.backfill?.sourceDeleted ||
            e.backfill?.book || e.npcRepair || f.manual || !f.content?.trim()) continue;
        facts++;
        const holders=details ? new Set() : null;
        const has=known ? known.has(id) : knownFact(graph,id,holders);
        if (holders) for (const owner of holders) owners.add(owner);
        if (!seen.has(e.id)) {
            seen.add(e.id);
            for (const p of e.rejectedPairs || []) {
                if (!validHolder(graph,p.factId,p.npcId,graph.knowledgeEdges.get(p.npcId)?.get(p.factId))) refused++;
            }
        }
        if (has) { held++; continue; }
        // Old saves retain their fact IDs and history. A lone absence is
        // not missing evidence, and never authorizes hiding the source.
        if (sceneOnly(f) && !graph.hasFactHolderAtFloor?.(id)) continue;
        if (!f.isSecret && f.sheetProof && !f.evidenceIssue && !f.authorRevoked?.length) profiles++;
        else if (!f.isSecret && f.worldVerified && !f.evidenceIssue && !f.authorRevoked?.length) world++;
        else {
            unresolved++;
            const settledPolicyOnlyIssue = Boolean(
                !f.isSecret && !f.narrative && f.evidenceIssue && (
                    (e.backfill && !e.backfill.book && e.backfill.archiveComplete === true &&
                        !e.backfill.rejectedFactIds?.length && !e.backfill.refusedGrantCount) ||
                    (!e.backfill && e.coverageComplete === true && !e.incompleteExtraction &&
                        !e.reviewPending && !e.refusedGrantCount && !e.rejectedPairs?.length)
                )
            );
            if (f.isSecret || f.narrative || (f.evidenceIssue && !settledPolicyOnlyIssue)) secret++;
            else if (!settledPolicyOnlyIssue && !missingActor && unclaimedAction(graph,e,f)) missingActor=true;
        }
    }
    // Negative evidence ("X wasn't there") and atmospheric details in a
    // mixed scene need no invented holder. A missing secret cannot be masked
    // by a separate public fact with a valid grant.
    const gap = !!(refused || secret || missingActor || (unresolved && !held));
    return {facts,held,profiles,world,unresolved,refused,gap,...(details && {owners:[...owners]}),
        preserve:gap || !!(facts && !held), reason:refused?'grantRejected':secret?'missingEvidence':gap?'noHolder':''};
}
