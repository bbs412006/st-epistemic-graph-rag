// An edge keeps its current projection for old readers. Its history consists of
// the other pieces of testimony, not recursive copies of entire graph edges.
export const EDGE_PRIORITY = { ACTOR: 5, WITNESS: 4, INFERRED: 3, HEARSAY: 2, RUMOR_FALSE: 1 };

function evidenceRecord(edge) {
    const { history, historyIndex, conflictRumor, distortedEmbedding, distortedEmbeddingSpace, _termsCache, ...item } = edge;
    if (item.basisFactIds) item.basisFactIds = [...item.basisFactIds];
    if (item.learnedTriggers) item.learnedTriggers = [...item.learnedTriggers];
    if (item.negativeTriggers) item.negativeTriggers = [...item.negativeTriggers];
    if (item.leakFlag && typeof item.leakFlag === 'object') item.leakFlag = { ...item.leakFlag };
    return item;
}

export function sameAccount(a, b) {
    return a && a.sourceType === b.sourceType && (a.sourceNpc || '') === (b.sourceNpc || '') &&
        Boolean(a.forgotten) === Boolean(b.forgotten) && Boolean(a.manual) === Boolean(b.manual) &&
        (a.distortedContent || '') === (b.distortedContent || '') && (a.confidence ?? 1) === (b.confidence ?? 1) &&
        (a.verifiedSource || '') === (b.verifiedSource || '') &&
        (a.noticedCue || '') === (b.noticedCue || '') &&
        JSON.stringify(a.basisFactIds || []) === JSON.stringify(b.basisFactIds || []);
}

function byFloor(a, b) {
    return a.learnedAtMsg - b.learnedAtMsg;
}

export function historyOf(edge) {
    if (!edge) return [];
    const records = Array.isArray(edge.history) ? edge.history.filter(Boolean).map(evidenceRecord) : [];
    // Preserve same-floor order even if the strongest evidence was not last.
    const index = Number.isInteger(edge.historyIndex) ? edge.historyIndex : records.length;
    records.splice(index, 0, evidenceRecord(edge));
    const rumor = edge.conflictRumor;
    if (rumor && !records.some(r => r.sourceType === rumor.sourceType &&
        r.learnedAtMsg === rumor.learnedAtMsg && r.sourceNpc === rumor.sourceNpc &&
        (r.distortedContent || '') === (rumor.distortedContent || ''))) {
        // Older saves only kept the latest conflicting account in this field.
        records.push({ ...evidenceRecord(rumor), factId: edge.factId });
    }
    return records.sort(byFloor);
}

// Preserve vector data on the live version only. Older versions use lexical
// recall if the current vector describes a different or more detailed account.
function withCurrentVector(projected, previous) {
    if (previous?.distortedEmbedding && projected?.distortedContent &&
        projected.distortedContent === previous.distortedContent) {
        projected.distortedEmbedding = previous.distortedEmbedding;
        projected.distortedEmbeddingSpace = previous.distortedEmbeddingSpace;
    }
    return projected;
}

export function rebuildKnowledge(records) {
    if (!records?.length) return null;
    const ordered = records.filter(Boolean).map(evidenceRecord).sort(byFloor);
    const accepted = [];
    let winner = -1, conflict;
    for (const record of ordered) {
        // Re-emitting the same disclosure must never move its first-known
        // date. Dated lapses are independent, though. Backdating a lapse and
        // later deleting its floor must not erase another, later lapse.
        const previous = accepted.at(-1);
        if (sameAccount(previous, record) &&
            (!record.forgotten || previous.learnedAtMsg === record.learnedAtMsg)) continue;
        accepted.push(record);
        const current = accepted[winner];
        if (!current || current.forgotten || record.forgotten || record.manual ||
            (EDGE_PRIORITY[record.sourceType] || 0) >= (EDGE_PRIORITY[current.sourceType] || 0)) {
            winner = accepted.length - 1;
            conflict = null;
        } else if (EDGE_PRIORITY[current.sourceType] >= 4 && (record.sourceType === 'RUMOR_FALSE' ||
            (record.sourceType === 'HEARSAY' && record.distortedContent))) {
            const {sourceType, sourceNpc, learnedAtMsg, distortedContent} = record;
            conflict = {sourceType, sourceNpc, learnedAtMsg, distortedContent: distortedContent || ''};
        }
    }
    if (winner < 0) return null;
    const [edge] = accepted.splice(winner, 1);
    if (accepted.length) {
        edge.history = accepted;
        if (winner < accepted.length) edge.historyIndex = winner;
    }
    if (conflict) edge.conflictRumor = conflict;
    return edge;
}

export function addEvidence(previous, record) {
    const projected = rebuildKnowledge([...historyOf(previous), ...historyOf(record)]);
    return withCurrentVector(projected, previous);
}

export function knowledgeAsOf(edge, floor = Infinity) {
    if (!edge) return null;
    if (!edge.history?.length) {
        if (edge.forgotten || edge.learnedAtMsg > floor) return null;
        if (edge.conflictRumor?.learnedAtMsg > floor) return { ...edge, conflictRumor: null };
        return edge;
    }
    const selected = floor === Infinity ? edge : rebuildKnowledge(historyOf(edge).filter(r => r.learnedAtMsg <= floor));
    if (!selected || selected.forgotten) return null;
    const {history, historyIndex, ...live} = selected;
    return withCurrentVector(live, edge);
}

// Removing a floor must repair the selected version and any remembered
// conflicting testimony, even if it was not the current primary source.
export function removeEvidence(edge, shouldRemove) {
    if (!edge || (!shouldRemove(edge.learnedAtMsg) && !edge.history?.some(r => shouldRemove(r.learnedAtMsg)) &&
        !(edge.conflictRumor && shouldRemove(edge.conflictRumor.learnedAtMsg)))) return edge;
    return withCurrentVector(rebuildKnowledge(historyOf(edge).filter(r => !shouldRemove(r.learnedAtMsg))), edge);
}

export function cloneEvidence(edge) {
    if (!edge) return edge;
    const result = { ...edge };
    if (edge.history) result.history = edge.history.filter(Boolean).map(evidenceRecord);
    if (edge.conflictRumor) result.conflictRumor = { ...edge.conflictRumor };
    if (edge.basisFactIds) result.basisFactIds = [...edge.basisFactIds];
    if (edge.learnedTriggers) result.learnedTriggers = [...edge.learnedTriggers];
    if (edge.negativeTriggers) result.negativeTriggers = [...edge.negativeTriggers];
    if (edge.leakFlag && typeof edge.leakFlag === 'object') result.leakFlag = { ...edge.leakFlag };
    return result;
}

export function shiftEvidence(edge, deletedIndex) {
    const result = cloneEvidence(removeEvidence(edge, floor => floor === deletedIndex));
    if (!result) return null;
    for (const record of [result, ...(result.history || []), result.conflictRumor]) {
        if (record?.learnedAtMsg > deletedIndex) record.learnedAtMsg--;
    }
    return result;
}
