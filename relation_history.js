// A relationship has one owner and one target. Each revision records only
// fields supplied by that change, never the inherited state of other floors.
const fields = ['stance', 'trust', 'note', 'evidenceFactId'];
const validFloor = n => Number.isInteger(n) && n >= 0;
const manual = rev => rev.source === 'manual';
const order = (a, b) => a.floor - b.floor || Number(manual(a)) - Number(manual(b));
const blank = () => ({ stance: '', trust: '', note: '', evidenceFactId: null });
const meaningful = v => Boolean(v?.stance || v?.trust || v?.note);
const filled = obj => Object.keys(obj).length > 0;
const stored = raw => raw && typeof raw === 'object' && !Array.isArray(raw);

function clean(raw, acceptBlank = true) {
    const out = {};
    for (const k of fields) {
        const v = raw?.[k];
        if (v === null) out[k] = k === 'evidenceFactId' ? null : '';
        if (typeof v !== 'string') continue;
        const text = v.replace(/\s+/g, ' ').trim().slice(0, k === 'note' ? 140 : k === 'evidenceFactId' ? 256 : 48);
        if (text || acceptBlank) out[k] = text || (k === 'evidenceFactId' ? null : '');
    }
    return out;
}

function changes(prev, next) {
    const patch = {};
    const base = prev || blank();
    for (const k of fields) if (next[k] !== undefined && next[k] !== base[k]) patch[k] = next[k];
    return patch;
}

function replay(baseline, revisions, floor = Infinity) {
    let state = { ...blank(), ...baseline }, updatedAtMsg = null;
    for (const rev of revisions) {
        if (rev.floor > floor) break;
        if (rev.remove) state = blank();
        Object.assign(state, rev.next);
        updatedAtMsg = rev.floor;
    }
    return { ...state, updatedAtMsg };
}

function materialize(baseline, revisions, incomplete = false) {
    if (!meaningful(baseline) && !revisions.length) return null;
    const current = replay(baseline, revisions);
    return {
        historyVersion: 2,
        ...(meaningful(baseline) && { baseline }),
        ...(incomplete && { incompleteHistory: true }),
        ...current,
        ...(!meaningful(current) && { deleted: true }),
        revisions
    };
}

// Coalesce edits within the same floor/source while retaining the original
// ordering of story then manual changes. Imported duplicates are idempotent.
function compact(rows) {
    const revisions = [];
    for (const rev of rows.sort(order)) {
        const last = revisions.at(-1);
        if (!last || order(rev, last)) revisions.push(rev);
        else if (rev.remove) revisions[revisions.length - 1] = rev;
        else Object.assign(last.next, rev.next);
    }
    return revisions;
}

export function readRelation(raw) {
    if (!stored(raw)) return null;
    const rows = (Array.isArray(raw.revisions) ? raw.revisions : [])
        .filter(r => validFloor(r?.floor)).sort(order);
    if (raw.historyVersion === 2) {
        const revisions = rows.map(r => ({
            floor: r.floor, source: manual(r) ? 'manual' : 'story',
            ...(r.remove === true && { remove: true }), next: clean(r.next)
        })).filter(r => r.remove || filled(r.next));
        return materialize(clean(raw.baseline), compact(revisions), !!raw.incompleteHistory);
    }

    // Pre-1.7 saves contain full snapshots, sometimes just the previous
    // snapshot. An old, truncated chain cannot establish a state before its
    // first dated entry. Assign no knowledge of that state to earlier floors.
    const current = clean(raw);
    if (!rows.length) {
        if (!meaningful(current)) return null;
        return validFloor(raw.updatedAtMsg)
            ? materialize(null, [{ floor: raw.updatedAtMsg, source: 'story', next: current }])
            : materialize(current, []);
    }
    const revisions = [];
    let previous = blank(), incomplete = !!rows[0].prev;
    for (const [i, row] of rows.entries()) {
        const next = clean(row.next || rows[i + 1]?.prev || current);
        const delta = changes(previous, next);
        if (filled(delta)) revisions.push({ floor: row.floor, source: manual(row) ? 'manual' : 'story', next: delta });
        previous = { ...previous, ...next };
    }
    // Old manual edits modified only the materialized value. Keep the edit
    // at the latest known boundary instead of overwriting the entire history.
    const lastEdit = changes(previous, current);
    if (filled(lastEdit)) {
        incomplete = true;
        revisions.push({
            floor: Math.max(rows.at(-1).floor, validFloor(raw.updatedAtMsg) ? raw.updatedAtMsg : 0),
            source: 'manual', next: lastEdit
        });
    }
    return materialize(null, compact(revisions), incomplete);
}

export function relationAt(raw, floor = Infinity) {
    const rel = raw?.historyVersion === 2 ? raw : readRelation(raw);
    if (!rel) return null;
    const state = !Number.isFinite(floor) || floor >= rel.updatedAtMsg
        ? rel : replay(rel.baseline, rel.revisions, floor);
    if (!meaningful(state)) return null;
    return { stance: state.stance, trust: state.trust, note: state.note, updatedAtMsg: state.updatedAtMsg };
}

// Existing values win only on a conflict at the very same floor and source.
// A deletion carries no fields that a duplicate import could accidentally revive.
export function mergeRelationHistory(existing, incoming) {
    const a = readRelation(existing), b = readRelation(incoming);
    if (!a || !b) return a || b;
    const own = new Map(a.revisions.map(r => [r.floor + r.source, r]));
    const other = b.revisions.filter(r => {
        const match = own.get(r.floor + r.source);
        return !match || (!r.remove && !match.remove);
    });
    const baseline = { ...b.baseline, ...a.baseline };
    return materialize(baseline, compact([...other, ...a.revisions]), a.incompleteHistory || b.incompleteHistory);
}

export function writeRelation(raw, patch, { floor, source, remove = false, restore = false } = {}) {
    const previous = readRelation(raw), rows = previous?.revisions || [];
    const isManual = source === 'manual';
    const value = clean(patch, isManual || restore);
    // Legacy callers without a floor modify an undated baseline, or the last
    // known floor when a dated chain already exists.
    if (!validFloor(floor)) {
        if (!rows.length) {
            if (remove) return previous ? { changed: true, relation: null } : { changed: false };
            const next = changes(previous, value);
            if (!filled(next)) return { changed: false };
            return { changed: true, relation: materialize({ ...previous?.baseline, ...next }, []) };
        }
        floor = rows.at(-1).floor;
    }
    const sameFloor = rows.find(r => r.floor === floor && manual(r) === isManual);
    const before = replay(previous?.baseline, rows, floor);
    const delta = restore ? value : changes(before, value);
    if (remove && !restore && !meaningful(before)) return { changed: false };
    if (!remove && !filled(delta)) return { changed: false };
    if (!remove && !isManual) {
        const override = rows.find(r => r.floor === floor && manual(r));
        if (override) {
            if (override.remove) return { changed: false };
            for (const field of Object.keys(override.next)) delete delta[field];
            if (!filled(delta)) return { changed: false };
        }
    }
    const revision = {
        floor, source: isManual ? 'manual' : 'story',
        ...((remove || sameFloor?.remove) && { remove: true }),
        next: remove ? delta : { ...sameFloor?.next, ...delta }
    };
    const revisions = rows.filter(r => r !== sameFloor);
    revisions.push(revision);
    revisions.sort(order);
    return { changed: true, relation: materialize(previous?.baseline, revisions, previous?.incompleteHistory) };
}

export function rebaseRelation(raw, keep, shiftAfter = Infinity) {
    const rel = readRelation(raw);
    if (!rel) return null;
    const rows = rel.revisions.filter(keep);
    for (const row of rows) if (row.floor > shiftAfter) row.floor--;
    return materialize(rel.baseline, rows, rel.incompleteHistory);
}
