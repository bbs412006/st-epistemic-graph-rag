import { floorStamp, rowData, hasManualHideMark, missingFoldedOriginal } from './floor_source.js';
import { applyFollowupEvidence } from './followup_evidence.js';
import { fingerprint } from './transam_patch_utils.js';

// A receipt identifies the originating chat and book without retaining the
// ledger, its text, or any character's private version of it.
export const followupScope = (chatId, book) => fingerprint(JSON.stringify([chatId, book]));

// Bind every proposal to the selected reply and the evidence behind its
// graph entry. A folded summary, a name in the ledger, and co-presence alone
// are never evidence of an agreement or of having learned a secret.
export function followupSources(graph, chat, readProse) {
    const stamps = new Map(), bodies = new Map();
    const matches = (i, stamp) => {
        const row = chat[i];
        if (!row || !stamp || row.extra?.ruby_agent || hasManualHideMark(row) || missingFoldedOriginal(row)) return false;
        if (!stamps.has(i)) stamps.set(i, floorStamp(row));
        return stamps.get(i) === stamp;
    };
    function validFact(fact) {
        const event = graph.events.get(fact?.eventId);
        if (!event || event.npcRepair || event.sourceDeleted || graph.isEventSourceDeleted(event)) return false;
        const floor = fact.messageId;
        if (event.backfill) {
            const refs = event.backfill.refs;
            return Array.isArray(refs) && refs.some(pair => pair?.[0] === floor) &&
                refs.every(pair => Array.isArray(pair) && matches(pair[0], pair[1]));
        }
        if (event.messageId !== floor || !matches(floor, event.floorStamp) ||
            (event.swipe != null && event.swipe !== (chat[floor].swipe_id ?? 0))) return false;
        if (event.userStamp && (!chat[floor - 1]?.is_user || !matches(floor - 1, event.userStamp) ||
            (event.userSwipe != null && event.userSwipe !== (chat[floor - 1].swipe_id ?? 0)))) return false;
        return !event.coveredPairFloors?.some(i => !matches(i, graph.coveredFloors.get(i)));
    }
    function proseAt(floor) {
        const row = chat[floor];
        if (!row || row.is_user || row.extra?.ruby_agent || hasManualHideMark(row) || missingFoldedOriginal(row)) return '';
        if (!bodies.has(floor)) {
            const raw = rowData(row);
            bodies.set(floor, raw.role === 'assistant' ? readProse(raw.text, floor) : '');
        }
        return bodies.get(floor);
    }
    return { validFact, proseAt };
}

// Only the two maps below change, by replacing entries. Keep the original
// graph intact through verification and storage, including on a failed save.
export function stageFollowups(graph, items, sources, autoCommitments) {
    const staged = Object.create(graph);
    staged.facts = new Map(graph.facts);
    staged.commitments = new Map(graph.commitments);
    const report = applyFollowupEvidence({graph:staged, items, ...sources, autoCommitments});
    return {staged, report};
}
