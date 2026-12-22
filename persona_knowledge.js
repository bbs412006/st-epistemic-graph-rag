// Private, author-only projections on existing facts. These maps must never
// join NPC recall, the RUBY public intersection or the backfill coverage set.
import {
    EDGE_PRIORITY, addEvidence, cloneEvidence, historyOf, rebuildKnowledge, removeEvidence, sameAccount, shiftEvidence
} from './knowledge_history.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const relayed = type => type === 'HEARSAY' || type === 'RUMOR_FALSE';

function record(factId, item) {
    const type = item?.sourceType;
    const floor = item?.learnedAtMsg;
    if (!Number.isSafeInteger(floor) || floor < 0 || !Object.hasOwn(EDGE_PRIORITY, type)) return null;
    const sourceNpc = text(item.sourceNpc);
    const distortedContent = text(item.distortedContent);
    const noticedCue = text(item.noticedCue);
    const basisFactIds = Array.isArray(item.basisFactIds) ? [...new Set(item.basisFactIds.map(text).filter(Boolean))] : [];
    if (relayed(type) && (!distortedContent || !sourceNpc)) return null;
    if (type === 'INFERRED' && (!distortedContent || !basisFactIds.length || basisFactIds.includes(factId))) return null;
    return {
        factId, learnedAtMsg: floor, sourceType: type,
        confidence: Number.isFinite(item.confidence) ? Math.min(1, Math.max(0, item.confidence)) : 1,
        ...(relayed(type) && { sourceNpc }),
        ...(relayed(type) && text(item.verifiedSource) && { verifiedSource: text(item.verifiedSource) }),
        ...(distortedContent && { distortedContent }),
        ...(noticedCue && { noticedCue }),
        ...(type === 'INFERRED' && { basisFactIds })
    };
}

export function readPersonaEdge(fid, raw) {
    if (!text(fid) || !raw || typeof raw !== 'object') return null;
    const rows = Array.isArray(raw.history) ? raw.history.filter(Boolean).map(r => record(fid, r)).filter(Boolean) : [];
    const primary = record(fid, raw);
    if (primary) rows.splice(Number.isInteger(raw.historyIndex) ? raw.historyIndex : rows.length, 0, primary);
    return rebuildKnowledge(rows);
}

export function grantPersonaKnowledge(graph, id, ref, data, sourceStamp) {
    const resolved = graph.npcs.has(id) ? id : graph.resolveNpcId(id);
    const owner = graph.npcs.get(resolved);
    const fact = graph.resolveFactRef(ref);
    if (!owner || !fact || graph.isFactSourceDeleted(fact) || fact.authorRevoked?.includes(resolved)) return false;
    const item = record(fact.id, { ...data, learnedAtMsg: data?.learnedAtMsg ?? fact.messageId, verifiedSource: null });
    if (!item || item.learnedAtMsg < fact.messageId || item.confidence <= 0) return false;
    const { sourceType, learnedAtMsg } = item;
    if (owner.isProtagonist && graph.personaFloors?.size && graph.personaIdAtFloor(learnedAtMsg) !== resolved) return false;
    if (sourceType === 'ACTOR' && learnedAtMsg !== fact.messageId) return false;
    if (sourceType === 'WITNESS' && (fact.subtle || fact.requiresAbilities?.length) && !item.noticedCue) return false;
    if (relayed(sourceType)) {
        const from = graph.resolveNpcId(item.sourceNpc);
        if (!from || from === resolved || !graph.npcs.has(from)) return false;
        const source = graph._evidenceAt(from, fact.id, learnedAtMsg);
        if (!source && (fact.isSecret || fact.subtle || fact.requiresAbilities?.length ||
            graph.knowledgeEdges.get(from)?.has(fact.id))) return false;
        item.sourceNpc = from;
        if (source) {
            item.verifiedSource = sourceStamp ? sourceStamp(source) : '';
            if (source.distortedContent && item.distortedContent === text(fact.content)) {
                item.distortedContent = source.distortedContent;
            }
        }
    }
    if (sourceType === 'INFERRED') {
        item.basisFactIds = item.basisFactIds.map(f => graph.resolveFactRef(f)?.id);
        if (item.basisFactIds.some(fid => !fid || fid === fact.id || !graph.personaEvidenceAt(resolved, fid, learnedAtMsg))) return false;
    }
    if (!graph.knowledgeEdges.has(resolved)) graph.knowledgeEdges.set(resolved, new Map());
    const edges = graph.knowledgeEdges.get(resolved);
    const previous = edges.get(fact.id);
    if (previous && historyOf(previous).some(row => row.learnedAtMsg === learnedAtMsg && sameAccount(row, item))) return true;
    const edge = addEvidence(previous, item);
    if (previous && JSON.stringify(previous) === JSON.stringify(edge)) return true;
    edges.set(fact.id, edge);
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function removePersonaEvidence(graph, removed, predicate) {
    for (const {knowledge} of graph.personas.values()) {
        for (const [fid, edge] of knowledge) {
            const kept = removed.has(fid) ? null : removeEvidence(edge, predicate);
            if (!kept) knowledge.delete(fid);
            else if (kept !== edge) knowledge.set(fid, kept);
        }
    }
}

export function snapshotPersonaEvidence(graph, floor, owned) {
    const entries = [];
    for (const [id, {knowledge}] of graph.personas) {
        for (const [fid, edge] of knowledge) {
            if (graph.events.get(graph.facts.get(fid)?.eventId)?.npcRepair) continue;
            const row = owned.has(fid) ? edge : removeEvidence(edge, at => at !== floor);
            if (row) entries.push([id, fid, cloneEvidence(row)]);
        }
    }
    return entries;
}

export function restorePersonaEvidence(graph, rows) {
    for (const [id, fid, edge] of rows || []) {
        const owner = graph.personas.get(id);
        const fact = graph.facts.get(fid);
        if (!owner || !fact || fact.authorRevoked?.includes(id)) continue;
        owner.knowledge.set(fid, addEvidence(owner.knowledge.get(fid), edge));
    }
}

export function shiftPersonaEvidence(graph, deletedIndex, removed) {
    for (const {knowledge} of graph.personas.values()) {
        for (const [fid, edge] of knowledge) {
            const shifted = removed.has(fid) ? null : shiftEvidence(edge, deletedIndex);
            if (shifted) knowledge.set(fid, shifted);
            else knowledge.delete(fid);
        }
    }
    for (const branches of graph.swipeBranches.values()) {
        for (const snap of branches.values()) {
            if (snap.personaEdges) snap.personaEdges = snap.personaEdges.map(([id, fid, edge]) =>
                [id, fid, shiftEvidence(edge, deletedIndex)]).filter(([, , edge]) => edge);
        }
    }
}

export function redirectPersonaEvidence(graph, from, to) {
    for (const {knowledge} of graph.personas.values()) {
        for (const [fid, edge] of knowledge) {
            const records = historyOf(edge);
            if (fid !== from && !records.some(r => r.basisFactIds?.includes(from))) continue;
            const next = fid === from ? to : fid;
            for (const row of records) {
                row.factId = next;
                if (row.basisFactIds) row.basisFactIds = row.basisFactIds.map(id => id === from ? to : id);
            }
            knowledge.delete(fid);
            knowledge.set(next, addEvidence(knowledge.get(next), rebuildKnowledge(records)));
        }
    }
}
