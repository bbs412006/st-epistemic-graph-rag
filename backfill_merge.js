// Merge verified sources without replacing user edits or reviving revoked knowledge.
import { factSource, sameBackfillOrigin } from './backfill_sources.js';
import { floorStamp } from './floor_source.js';
import { forgottenPassages } from './memory_equivalence.js';
import { applyCommitmentChanges } from './commitment_extraction.js';

export function shareBackfillFact(event, factId) {
    const source = event.backfill || event.npcRepair;
    if (!source) return event;
    const sharedFactIds = [...new Set([...(source.sharedFactIds || []), factId])];
    return { ...event, [event.backfill ? 'backfill' : 'npcRepair']: { ...source, sharedFactIds } };
}

// Retry IDs reflect response order, not fact identity. Reuse only an exact
// fact on the same source/branch, and never replace previous facts or edges
// simply because the extractor omitted them on a later pass.
export function mergeBackfillItem(graph, item, chat = null) {
    let { event } = item;
    const receipt = event.backfill;
    const prior = graph.events.get(event.id);
    if (prior) {
        event.participants = [...new Set([...(prior.participants || []), ...event.participants])];
        if (prior.backfill?.sharedFactIds) receipt.sharedFactIds = prior.backfill.sharedFactIds;
    }
    const text = s => String(s || '').trim().replace(/\s+/g, ' ');
    const byFloor = new Map();
    function candidatesFor(floor) {
        if (byFloor.has(floor)) return byFloor.get(floor);
        const candidates = [];
        for (const id of graph.factsByFloor.get(floor) || []) {
            const fact = graph.facts.get(id);
            const owner = graph.events.get(fact?.eventId);
            const source = factSource(owner);
            if (fact?.messageId !== floor || !source || source.sourceDeleted || owner.sourceDeleted || fact.sourceDeleted) continue;
            if (!sameBackfillOrigin(source, receipt, floor)) continue;
            if (chat && source.swipe != null && source.swipe !== (chat[floor]?.swipe_id ?? 0)) continue;
            if (chat && owner.userStamp != null) {
                const user = chat[floor - 1];
                if (!user?.is_user || floorStamp(user) !== owner.userStamp ||
                    (owner.userSwipe != null && owner.userSwipe !== (user.swipe_id ?? 0))) continue;
            }
            candidates.push(fact);
        }
        byFloor.set(floor, candidates);
        return candidates;
    }
    const remap = new Map(), facts = [], reserved = new Set(), blocked = new Set();
    for (const incoming of item.facts) {
        const content = text(incoming.content);
        const candidates = candidatesFor(incoming.messageId ?? event.messageId);
        const sameStatement = fact => text(fact.content) === content || text(fact.authorOriginalContent) === content;
        let matches = candidates.filter(sameStatement);
        // An extractor may summarize the same action using identical wording
        // in two passes even when neither repeats the underlying prose. Only
        // trust an unambiguous existing fact inside the verified archive.
        if (receipt.book && receipt.refs.length > 1 && incoming.messageId == null) {
            const overlap = receipt.refs.flatMap(([floor]) => candidatesFor(floor).filter(f => graph.facts.has(f.id) && sameStatement(f)));
            if (overlap.length) matches = overlap;
        }
        const segmented = matches.some(f => Number.isInteger(graph.events.get(f.eventId)?.segmentIndex));
        if (matches.length > 1 && (segmented || matches.some(f => f.messageId !== matches[0].messageId))) {
            // Separate rows or Continue scenes can repeat a sentence at distinct
            // times or locations. The summary cannot choose a witness for us.
            for (const f of matches) if (f.eventId !== event.id) event = shareBackfillFact(event, f.id);
            blocked.add(incoming.id);
            continue;
        }
        const compatible = matches.find(fact => {
            if (!graph.facts.has(fact.id) && (fact.timestamp !== incoming.timestamp ||
                JSON.stringify(fact.state) !== JSON.stringify(incoming.state))) return false;
            if (!fact.authorOriginalContent && Boolean(fact.isSecret) !== Boolean(incoming.isSecret)) return false;
            return Boolean(fact.subtle) === Boolean(incoming.subtle) &&
                JSON.stringify(fact.requiresAbilities || []) === JSON.stringify(incoming.requiresAbilities || []);
        });
        // A mismatched extraction flag cannot downgrade the original scene,
        // lift an author's veto or reactivate a superseded state.
        const match = compatible || matches.find(f => graph.events.get(f.eventId)?.floorStamp ||
            f.authorRevoked?.length || f.supersededBy ||
            [...graph.knowledgeEdges.values()].some(edges => edges.get(f.id)?.forgotten));
        if (!match) {
            let id = incoming.id;
            for (let i = 1; graph.facts.has(id) || reserved.has(id); i++) id = incoming.id + '~' + i;
            remap.set(incoming.id, id);
            reserved.add(id);
            facts.push({ ...incoming, id });
            candidates.push({ ...incoming, id, eventId: event.id });
            continue;
        }
        if (!compatible) blocked.add(incoming.id);
        remap.set(incoming.id, match.id);
        if (compatible && !receipt.book && incoming.narrative && !match.narrative &&
            !match.authorOriginalContent && graph.facts.has(match.id)) {
            match.narrative = incoming.narrative;
        }
        if (match.eventId === event.id) continue;
        const owner = graph.events.get(match.eventId);
        // Prefer direct raw evidence. Later invalidating a summary must not
        // deactivate a fact independently extracted from the original row.
        const promote = owner.npcRepair ? !receipt.book || owner.npcRepair.sourceKind === 'summary'
            : owner.backfill?.book && !receipt.book;
        if (promote) {
            graph.events.set(owner.id, shareBackfillFact(owner, match.id));
            match.eventId = event.id;
        } else {
            event = shareBackfillFact(event, match.id);
        }
    }
    const epistemicGrants = [];
    const forgottenByNpc = new Map();
    const incomingById = new Map(item.facts.map(f => [f.id, f]));
    for (const grant of item.epistemicGrants) {
        if (blocked.has(grant.factId) || grant.basisFactIds?.some(id => blocked.has(id))) continue;
        const factId = remap.get(grant.factId);
        const existingFact = graph.facts.get(factId);
        const owner = graph.events.get(existingFact?.eventId);
        const directScene = Number.isInteger(owner?.segmentIndex) && ['ACTOR', 'WITNESS'].includes(grant.sourceType);
        const npcId = graph.resolveNpcId(grant.npcId, { contextNpcs: directScene ? owner.participants : [
            ...(owner?.participants || event.participants),
            ...(graph.messagePresence?.get(grant.learnedAtMsg ?? event.messageId) || []),
        ] });
        const existing = graph.knowledgeEdges.get(npcId)?.get(factId);
        if (existingFact?.authorRevoked?.includes(npcId) || (existing && (existing.forgotten || existing.manual || existing.confidence !== 0))) continue;
        if (!forgottenByNpc.has(npcId)) forgottenByNpc.set(npcId, forgottenPassages(graph, npcId));
        const forgotten = forgottenByNpc.get(npcId);
        const incoming = incomingById.get(grant.factId);
        if (forgotten(receipt, incoming.content, incoming.messageId) ||
            forgotten(receipt, grant.distortedContent, grant.learnedAtMsg)) continue;
        epistemicGrants.push({ ...grant, factId,
            ...(directScene && { sceneId: owner.id, segmentIndex: existingFact.segmentIndex ?? owner.segmentIndex }),
            basisFactIds: (grant.basisFactIds || []).map(id => remap.get(id) || id) });
    }
    const commitmentChanges = [];
    for (const row of item.commitmentChanges || []) {
        const local = row.change.factId;
        if (!remap.has(local) || blocked.has(local)) continue;
        const factId = remap.get(local);
        const existing = graph.facts.get(factId);
        if (existing && (existing.messageId !== row.floor ||
            text(existing.content) !== text(incomingById.get(local)?.content))) continue;
        commitmentChanges.push({ ...row, change: { ...row.change, factId } });
    }
    if (receipt.rejectedFactIds) receipt.rejectedFactIds = receipt.rejectedFactIds.map(id => remap.get(id)).filter(Boolean);
    return { event, facts, epistemicGrants,
        ...(commitmentChanges.length && { commitmentChanges }) };
}

// Commit after ingest, when the event, its NPC testimony and the final fact
// IDs are present. Private evidence never contributes to archive coverage.
// Compatibility entry point for pre-2.1 clients. Imported history is read-only.
export function applyBackfillPersonaGrants() { return 0; }

// The extraction's knowers are claims. Check the actually accepted grant
// after ingest, including previous author edits, revocations and Persona binding.
export function applyBackfillCommitments(graph, merged) {
    let applied = 0;
    const contextNpcs = merged.event.participants || [];
    for (const { change, floor, prose, storyTime } of merged.commitmentChanges || []) {
        const fact = graph.facts.get(change.factId);
        if (!fact || fact.messageId !== floor || graph.isFactSourceDeleted(fact)) continue;
        const resolvePerson = name => {
            if (typeof name !== 'string' || !name.trim()) return '';
            const person = graph.resolvePersonaId(name, floor);
            if (person) return graph.personaIdAtFloor(floor) === person ? person : '';
            const npc = graph.resolveNpcId(name, { contextNpcs });
            return graph.npcs.has(npc) && !graph.findExcludedNpc(npc) ? npc : '';
        };
        const knowers = change.knowers.filter(name => {
            const id = resolvePerson(name);
            if (!id) return false;
            if (graph.personas.has(id)) return false;
            const edge = graph.knowledgeAt(id, fact.id, floor);
            if (change.action === 'inform' && edge?.sourceType === 'HEARSAY') {
                return edge.distortedContent && change.quote.includes(edge.distortedContent);
            }
            return edge && !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
        });
        applied += applyCommitmentChanges(graph, [{...change, knowers}], {
            floor, storyTime, prose, contextNpcs, resolvePerson, source:'backfill',
            factIds: new Map([[fact.id, fact.id]])
        });
    }
    return applied;
}
