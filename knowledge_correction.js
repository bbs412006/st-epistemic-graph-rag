import { retractLoreStage } from './role_profiles.js';
// Invalidate evidence and any dependent testimony and inferences.
import { updateAllBeliefs } from './perspective_beliefs.js';
import { forgetFeedback } from './recall_feedback.js';
import { historyOf, knowledgeAsOf, rebuildKnowledge } from './knowledge_history.js';
import { mapReceipts } from './recall_counts.js';
import { reconcileRejectedPairs } from './floor_evidence.js';


export function removeFact(graph, factId) {
    const fact = graph.resolveFactRef(factId);
    if (!fact) return false;
    if (fact.isEpisode) {
        graph.unconsolidateEpisode?.(fact.id);
        return true;
    }
    graph.unconsolidateEpisodesTouching?.({ factIds: [fact.id] });
    updateAllBeliefs(graph, row => row.factId === fact.id ? null : row);
    forgetFeedback(graph,null,fact.id);
    retractLoreStage(graph, fact);
    graph.facts.delete(fact.id);
    reconcileRejectedPairs(graph, graph.events.get(fact.eventId), { factId: fact.id, floor: fact.messageId });
    for (const person of graph.personas.values()) person.knowledge.delete(fact.id);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        if (snap.personaEdges) snap.personaEdges = snap.personaEdges.filter(([, fid]) => fid !== fact.id);
    }
    for (const npcEdges of graph.knowledgeEdges.values()) {
        npcEdges.delete(fact.id);
    }
    if (graph.autoLeakCorrections instanceof Map) {
        for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
            if (rec?.factId === fact.id || rec?.targetFactId === fact.id) {
                graph.autoLeakCorrections.delete(k);
            }
        }
    }
    graph.pruneRecallLog({ factIds: new Set([fact.id]) });
    graph.removeCommitmentEvidence(v=>v.factId===fact.id);
    graph.pruneRelationFactIds?.(new Set([fact.id]));
    graph.invalidateChaptersByFactIds(new Set([fact.id]));
    graph.rebuildDerivedIndexes();
    return true;
}

// Plan removals per evidence record, not per fact. A later independent
// observation remains valid but cannot justify an earlier disclosure.
export function _correctionPlan(graph, npcId, factId, entries, seeds = [], rootEdge = null) {
    const key = (npc, id) => JSON.stringify([npc, id]);
    const dependents = new Map();
    const link = (parent, child) => {
        if (!dependents.has(parent)) dependents.set(parent, new Set());
        dependents.get(parent).add(child);
    };
    for (const [npc, id, edge] of entries) {
        const child = { npcId: npc, factId: id, edge };
        for (const record of historyOf(edge)) {
            if (record.manual || record.forgotten) continue;
            if (record.sourceType === 'INFERRED') {
                for (const basis of record.basisFactIds || []) link(key(npc, basis), child);
            } else if (record.sourceNpc && ['HEARSAY', 'RUMOR_FALSE'].includes(record.sourceType)) {
                link(key(record.sourceNpc, id), child);
            }
        }
    }
    const changes = new Map(seeds.map(change => [key(change.npcId, change.factId), change]));
    const root = key(npcId, factId);
    changes.set(root, { npcId, factId, edge: rootEdge, kind: 'correction' });
    const queue = [...changes.keys()];
    for (let i = 0; i < queue.length; i++) {
        const parent = changes.get(queue[i]);
        for (const child of dependents.get(queue[i]) || []) {
            const id = key(child.npcId, child.factId);
            if (id === root || !child.edge) continue;
            const before = historyOf(child.edge);
            let kind;
            const remaining = before.filter(record => {
                if (record.manual || record.forgotten) return true;
                if (parent.edge && knowledgeAsOf(parent.edge, record.learnedAtMsg)) return true;
                if (record.sourceType === 'INFERRED' && child.npcId === parent.npcId &&
                    record.basisFactIds?.includes(parent.factId)) {
                    kind = 'inference';
                    return false;
                }
                if (['HEARSAY', 'RUMOR_FALSE'].includes(record.sourceType) &&
                    record.sourceNpc === parent.npcId && child.factId === parent.factId) {
                    kind = 'disclosure';
                    return false;
                }
                return true;
            });
            if (remaining.length === before.length) continue;
            child.edge = remaining.length ? rebuildKnowledge(remaining) : null;
            changes.set(id, { ...child, kind });
            queue.push(id);
        }
    }
    return changes;
}

export function knowledgeImpact(graph, npcId, factId) {
    const npc = graph.resolveNpcId(npcId);
    const id = graph.resolveFactRef(factId)?.id;
    const dependents = [];
    if (!id || !graph.knowledgeEdges.get(npc)?.has(id)) return { dependents };
    const changes = graph._correctionPlan(npc, id, graph._knowledgeEntries());
    for (const change of changes.values()) {
        if (change.kind === 'correction') continue;
        const fact = graph.facts.get(change.factId);
        if (!fact || graph.isFactSourceDeleted(fact)) continue;
        dependents.push({
            npcId: change.npcId, factId: fact.id, shortId: fact.shortId || fact.id,
            content: graph.knowledgeEdges.get(change.npcId)?.get(fact.id)?.distortedContent || fact.content,
            kind: change.kind, retained: Boolean(change.edge && !change.edge.forgotten)
        });
    }
    return { dependents };
}

export function _correctSnapshot(graph, snap, npc, id, seeds = []) {
    const plan = graph._correctionPlan(npc, id, snap.edges, seeds);
    snap.edges = snap.edges.flatMap(([n, f, edge]) => {
        const change = plan.get(JSON.stringify([n, f]));
        if (!change) return [[n, f, edge]];
        return change.edge ? [[n, f, change.edge]] : [];
    });
    if (snap.rumors) snap.rumors = snap.rumors.filter(([n, f, rumor]) =>
        !(f === id && (n === npc || rumor.sourceNpc === npc)));
    if (snap.verifiedRecalls?.length) snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, {
        keep: (n, f) => !plan.has(JSON.stringify([n, f]))
    });
    if (snap.recallLog) snap.recallLog = snap.recallLog.map(([n, ids]) =>
        [n, ids.filter(f => !plan.has(JSON.stringify([n, f])))])
        .filter(([, ids]) => ids.length);
}

export function _applyKnowledgeCorrection(graph, changes) {
    const removedPairs = new Map();
    for (const change of changes.values()) {
        const { npcId: owner, factId: fid, edge } = change;
        if (edge) graph.knowledgeEdges.get(owner).set(fid, edge);
        else graph.knowledgeEdges.get(owner).delete(fid);
        if (!removedPairs.has(owner)) removedPairs.set(owner, new Set());
        removedPairs.get(owner).add(fid);
        graph.invalidateChaptersByFactIds(new Set([fid]), owner);
        if (!edge || edge.forgotten) graph.invalidateBeliefsForCorrection?.(owner, fid);
    }
    graph.pruneRecallLog({ removedPairs });
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
}

export function revokeKnowledge(graph, npcId, factId) {
    const npc = graph.resolveNpcId(npcId);
    const fact = graph.resolveFactRef(factId);
    const id = fact?.id ?? factId;
    if (!graph.knowledgeEdges.get(npc)?.has(id)) return false;
    graph.unconsolidateEpisodesTouching?.({ factIds: [id] });
    retractLoreStage(graph, fact, npc);
    forgetFeedback(graph,npc,id);
    const changes = graph._correctionPlan(npc, id, graph._knowledgeEntries());
    graph._applyKnowledgeCorrection(changes);
    if (fact) {
        fact.authorRevoked = [...new Set([...(fact.authorRevoked || []), npc])];
        reconcileRejectedPairs(graph, graph.events.get(fact.eventId), { pairs: [{ npcId: npc, factId: id }], floor: fact.messageId });
    }
    // A cached alternative can include its own later testimony, or even a
    // different event reusing the same turn-local ID. Respect that boundary.
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        const ownFacts = new Map(snap.facts || []);
        const local = ownFacts.get(id);
        if (local && (!fact || local.content !== fact.content || local.messageId !== fact.messageId)) continue;
        if (local) local.authorRevoked = [...new Set([...(local.authorRevoked || []), npc])];
        const cached = new Set(snap.edges.map(([n, f]) => JSON.stringify([n, f])));
        const seeds = [...changes.values()].filter(c => !ownFacts.has(c.factId) &&
            !cached.has(JSON.stringify([c.npcId, c.factId])));
        graph._correctSnapshot(snap, npc, id, seeds);
    }
    return true;
}
