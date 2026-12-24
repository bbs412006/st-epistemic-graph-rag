// Lazy, version-validated read-side secondary indexes for LongTermEpistemicGraph.
// Pure leaf module with zero runtime imports. Every cache validates against
// (graphVersion, events.size, facts.size, npcs.size, archivedNpcs.size) so even
// legacy direct map mutations cannot observe stale index data.

const _indexCache = new WeakMap();

function stampFor(graph) {
    return `${graph.graphVersion || 0}|${graph.events?.size || 0}|${graph.facts?.size || 0}|${graph.npcs?.size || 0}|${graph.archivedNpcs?.size || 0}`;
}

export function invalidateReadIndex(graph) {
    if (graph && typeof graph === 'object') _indexCache.delete(graph);
}

export function getReadIndex(graph) {
    if (!graph || typeof graph !== 'object') return null;
    const stamp = stampFor(graph);
    const cached = _indexCache.get(graph);
    if (cached && cached.stamp === stamp) return cached;

    let eventsByFloor = null;
    let locationEvents = null;
    let enabledNarration = null;
    let npcLookup = null;

    const index = {
        stamp,
        getEventsAtFloor(floor) {
            if (!eventsByFloor) {
                eventsByFloor = new Map();
                for (const ev of graph.events?.values?.() || []) {
                    const fl = Number(ev?.messageId);
                    if (!Number.isFinite(fl)) continue;
                    let list = eventsByFloor.get(fl);
                    if (!list) {
                        list = [];
                        eventsByFloor.set(fl, list);
                    }
                    list.push(ev);
                }
            }
            return eventsByFloor.get(floor) || [];
        },
        getLatestLocation(maxFloor = Infinity) {
            if (!locationEvents) {
                locationEvents = [];
                for (const ev of graph.events?.values?.() || []) {
                    if (!ev || ev.npcRepair || graph.isEventSourceDeleted?.(ev)) continue;
                    const fl = Number(ev.messageId);
                    const loc = typeof ev.location === 'string' ? ev.location.trim() : '';
                    if (!Number.isFinite(fl) || !loc) continue;
                    locationEvents.push({ floor: fl, location: loc });
                }
            }
            let bestFloor = -1;
            let bestLoc = '';
            for (const row of locationEvents) {
                if (row.floor <= maxFloor && row.floor >= bestFloor) {
                    bestFloor = row.floor;
                    bestLoc = row.location;
                }
            }
            return bestLoc;
        },
        hasEnabledNarration() {
            if (enabledNarration === null) {
                enabledNarration = false;
                for (const fact of graph.facts?.values?.() || []) {
                    if (fact?.narratorBackground === true) {
                        enabledNarration = true;
                        break;
                    }
                }
            }
            return enabledNarration;
        },
        getNpcLookup() {
            if (!npcLookup) {
                const idLower = new Map();
                const exactName = new Map();
                const ciName = new Map();
                const aliasLower = new Map();
                const archivedLower = new Map();
                const push = (map, key, id) => {
                    let arr = map.get(key);
                    if (!arr) { arr = []; map.set(key, arr); }
                    arr.push(id);
                };
                for (const npc of graph.npcs?.values?.() || []) {
                    if (!npc?.id) continue;
                    const idL = npc.id.toLowerCase();
                    if (!idLower.has(idL)) idLower.set(idL, npc.id);
                    if (typeof npc.name === 'string') {
                        push(exactName, npc.name, npc.id);
                        const nameL = npc.name.trim().toLowerCase();
                        if (nameL) push(ciName, nameL, npc.id);
                    }
                    if (Array.isArray(npc.aliases)) {
                        const seenAliases = new Set();
                        for (const a of npc.aliases) {
                            if (typeof a !== 'string') continue;
                            const aL = a.trim().toLowerCase();
                            if (aL && !seenAliases.has(aL)) {
                                seenAliases.add(aL);
                                push(aliasLower, aL, npc.id);
                            }
                        }
                    }
                }
                for (const archivedId of graph.archivedNpcs || []) {
                    if (typeof archivedId === 'string') {
                        const aL = archivedId.toLowerCase();
                        if (!archivedLower.has(aL)) archivedLower.set(aL, archivedId);
                    }
                }
                npcLookup = { idLower, exactName, ciName, aliasLower, archivedLower };
            }
            return npcLookup;
        },
    };
    _indexCache.set(graph, index);
    return index;
}
