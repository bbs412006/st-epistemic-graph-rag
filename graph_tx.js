// Single invariant & transactional write funnel for LongTermEpistemicGraph.
// Centralizes graphVersion bumping, secondary index invalidation, episode cache
// clearing, structured change-sets, and rollback on mid-transaction throws.

import { invalidateReadIndex } from './graph_read_index.js';

export function emptyChangeSet() {
    return {
        facts: new Set(),
        edges: new Set(),
        npcs: new Set(),
        events: new Set(),
        commitments: new Set(),
        full: false,
    };
}

export function hasChanges(changes) {
    if (!changes || typeof changes !== 'object') return false;
    return Boolean(
        changes.full ||
        changes.facts?.size ||
        changes.edges?.size ||
        changes.npcs?.size ||
        changes.events?.size ||
        changes.commitments?.size
    );
}

export function createDirtyDeltaTracker() {
    let state = emptyChangeSet();
    let seq = 0;
    const record = (changes) => {
        seq++;
        if (!changes || typeof changes !== 'object' || changes.full) {
            state.full = true;
            return seq;
        }
        for (const kind of ['facts', 'edges', 'npcs', 'events', 'commitments']) {
            const src = changes[kind];
            if (!src) continue;
            if (typeof src[Symbol.iterator] === 'function') {
                for (const id of src) state[kind].add(String(id));
            }
        }
        return seq;
    };
    const snapshot = () => ({
        seq,
        full: state.full,
        facts: [...state.facts],
        edges: [...state.edges],
        npcs: [...state.npcs],
        events: [...state.events],
        commitments: [...state.commitments],
    });
    const clear = () => {
        state = emptyChangeSet();
    };
    const drain = () => {
        const snap = snapshot();
        clear();
        return snap;
    };
    const count = () => (
        state.facts.size + state.edges.size + state.npcs.size + state.events.size + state.commitments.size
    );
    return {
        record,
        snapshot,
        peek: snapshot,
        drain,
        clear,
        count,
        isFull: () => state.full,
        hasDirty: () => hasChanges(state),
        get seq() { return seq; },
    };
}

export function touchGraph(graph, changes = null) {
    if (!graph || typeof graph !== 'object') return { version: 0, changes: emptyChangeSet() };
    graph.graphVersion = (Number(graph.graphVersion) || 0) + 1;
    graph._episodeCache?.clear?.();
    invalidateReadIndex(graph);
    const normalized = changes && typeof changes === 'object' ? changes : { ...emptyChangeSet(), full: true };
    if (graph._dirtyDelta && typeof graph._dirtyDelta.record === 'function') {
        graph._dirtyDelta.record(normalized);
    }
    return { version: graph.graphVersion, changes: normalized };
}

export function runGraphTransaction(graph, fn, { lease = null, onCommit = null } = {}) {
    if (!graph || typeof fn !== 'function') throw new TypeError('runGraphTransaction requires graph and fn');
    lease?.assert?.('Transaction rejected: lease already expired');
    const changes = emptyChangeSet();
    const undoStack = [];
    let touched = false;

    const tx = {
        graph,
        changes,
        mark(kind, id = null) {
            touched = true;
            if (kind === 'full') {
                changes.full = true;
                return;
            }
            const bucket = changes[kind];
            if (bucket instanceof Set) {
                if (id != null) bucket.add(String(id));
                else changes.full = true;
            } else {
                changes.full = true;
            }
        },
        onRollback(undoFn) {
            if (typeof undoFn === 'function') undoStack.push(undoFn);
        },
    };

    const rollback = () => {
        for (let i = undoStack.length - 1; i >= 0; i--) {
            try { undoStack[i](); } catch { /* best-effort rollback */ }
        }
    };

    try {
        const result = fn(tx);
        lease?.assert?.('Transaction aborted before commit: lease expired');
        let commitMeta = null;
        if (touched || hasChanges(changes)) {
            commitMeta = touchGraph(graph, changes);
            if (typeof onCommit === 'function') onCommit(commitMeta);
        }
        return { result, committed: Boolean(commitMeta), version: graph.graphVersion, changes };
    } catch (err) {
        rollback();
        throw err;
    }
}
