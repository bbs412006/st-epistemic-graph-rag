// A matching source stamp proves identity, never that a memory is usable.
// Read live evidence so withdrawal, forgetting, edits and swipe changes are immediate.
import { sceneOnly } from './fact_policy.js';

export function validHolder(graph, id, owner, edge) {
    if (!owner || !edge || edge.forgotten || edge.confidence === 0 ||
        graph.excludedNpcs?.has(owner) || graph.archivedNpcs?.has(owner) ||
        (edge.factId && edge.factId !== id)) return false;
    return !graph._evidenceAt || !!graph._evidenceAt(owner,id);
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
    let facts=0, held=0, profiles=0, world=0, unresolved=0, secret=0, refused=0;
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
        const actor=graph.personaIdAtFloor?.(floor);
        if (actor && (f.personaAction===actor || f.roleChange?.id===actor) &&
            !f.evidenceIssue && !f.authorRevoked?.length && !f.authorOriginalContent) profiles++;
        else if (!f.isSecret && f.worldVerified && !f.evidenceIssue && !f.authorRevoked?.length) world++;
        else {
            unresolved++;
            if (f.isSecret || f.narrative || f.evidenceIssue) secret++;
        }
    }
    // Negative evidence ("X wasn't there") and atmospheric details in a
    // mixed scene need no invented holder. A missing secret cannot be masked
    // by a separate public fact with a valid grant.
    const gap = !!(refused || secret || (unresolved && !held));
    return {facts,held,profiles,world,unresolved,refused,gap,...(details && {owners:[...owners]}),
        preserve:gap || !!(facts && !held), reason:refused?'grantRejected':secret?'missingEvidence':gap?'noHolder':''};
}
