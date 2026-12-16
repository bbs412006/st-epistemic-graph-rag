// One receipt per verified generation. Only IDs are kept: never copy the request,
// the reply or the character's private wording into long-term statistics.
function readReceipt(row, { owner, fact, keep } = {}) {
    if (typeof row?.id !== 'string' || !row.id.trim() || !Number.isSafeInteger(row.floor) ||
        row.floor < 0 || !Array.isArray(row.holders)) return null;
    const byNpc = new Map();
    for (const item of row.holders) {
        if (!Array.isArray(item) || !Array.isArray(item[1])) continue;
        const npc = owner ? owner(item[0]) : item[0];
        if (typeof npc !== 'string' || !npc) continue;
        for (const raw of item[1]) {
            const id = fact ? fact(raw) : raw;
            if (typeof id !== 'string' || !id || (keep && !keep(npc, id, row.floor))) continue;
            if (!byNpc.has(npc)) byNpc.set(npc, new Set());
            byNpc.get(npc).add(id);
        }
    }
    if (!byNpc.size) return null;
    return { id: row.id, floor: row.floor, holders: Array.from(byNpc, ([npc, ids]) => [npc, [...ids]]) };
}

function valid(graph, npc, id, floor) {
    // IDs must be canonical. An old nickname, short ID or identical Persona name
    // must not be rebound to a different character or fact during import.
    return graph.npcs.has(npc) && graph._evidenceAt(npc, id, floor);
}

export function recordVerifiedRecalls(graph, rows) {
    if (!Array.isArray(rows)) return 0;
    const keep = (npc, id, floor) => valid(graph, npc, id, floor);
    let added = 0;
    for (const raw of rows) {
        if (graph.verifiedRecalls.has(raw?.id)) continue;
        const receipt = readReceipt(raw, { keep });
        if (!receipt) continue;
        graph.verifiedRecalls.set(receipt.id, receipt);
        for (const [, ids] of receipt.holders) added += ids.length;
    }
    return added;
}

export function recallCounts(graph, npcId) {
    const counts = new Map();
    if (!graph.npcs.has(npcId)) return counts;
    for (const { floor, holders } of graph.verifiedRecalls.values()) {
        for (const [owner, ids] of holders) {
            if (owner !== npcId) continue;
            for (const id of ids) {
                if (valid(graph, owner, id, floor)) counts.set(id, (counts.get(id) || 0) + 1);
            }
        }
    }
    return counts;
}

// Use the same normalizer on rename and merge so a formerly shared item still
// contributes just once to a single person's total after the two IDs coincide.
export function mapReceipts(rows, options) {
    const out = [];
    for (const row of rows) {
        const next = readReceipt(row, options);
        if (next) out.push(next);
    }
    return out;
}

export function updateReceipts(graph, options) {
    for (const [id, row] of graph.verifiedRecalls) {
        const next = readReceipt(row, options);
        if (next) graph.verifiedRecalls.set(id, next);
        else graph.verifiedRecalls.delete(id);
    }
}

export function receiptSnapshot(snap, floor) {
    if (!Array.isArray(snap?.verifiedRecalls)) return {};
    const rows = mapReceipts(snap.verifiedRecalls.filter(r => r?.floor === floor));
    return rows.length ? {
        verifiedRecalls: rows,
        ...(typeof snap.recallStamp === 'string' && { recallStamp:snap.recallStamp })
    } : {};
}
