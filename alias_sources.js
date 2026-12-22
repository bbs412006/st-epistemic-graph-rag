// Track the supporting observations even after promotion. Each floor only
// counts once, irrespective of retries, continuation segments and backfills.
import { createNullDict, MAX_REJECTED_ALIASES } from './graph_primitives.js';

const valid = n => Number.isSafeInteger(n) && n >= 0;
function observations(info) {
    if (Array.isArray(info?.observations)) return info.observations.filter(row =>
        Array.isArray(row) && valid(row[0]) && typeof row[1] === 'string');
    return (Array.isArray(info?.floors) ? info.floors : []).filter(valid).map(at=>[at,'']);
}

function details(rows, min) {
    const floors = [...new Set(rows.map(row=>row[0]))].sort((a,b)=>a-b);
    return {floors,count:floors.length,lastSeenMsg:floors.at(-1),min,observations:rows};
}

export function noteAlias(info, floor, origin, min, verified) {
    const rows = observations(info);
    const i = rows.findIndex(([at,src]) => at === floor && src === origin);
    if (valid(floor) && i < 0) rows.push([floor,origin,...(!verified?[false]:[])]);
    else if (i >= 0 && verified && rows[i][2] === false) rows[i] = [floor,origin];
    return details(rows,min);
}

export function provenCount(info) {
    return new Set(observations(info).filter(row=>row[2]!==false).map(row=>row[0])).size;
}

export function aliasSnapshot(graph, floor) {
    const ops=[];
    for(const [id,npc] of graph.npcs) {
        for (const source of [npc.aliasCandidates,npc.autoAliases]) {
            for (const [alias,info] of Object.entries(source || {})) {
                const match=observations(info).find(([at,origin])=>at===floor && !origin);
                if (match) ops.push([id,alias,info.min || 2,match[2]!==false]);
            }
        }
    }
    return ops;
}

// Existing aliases without evidence are either manual or from an old save;
// never remove them just because a scene has been deleted.
export function updateAliasSources(graph, transform) {
    for (const npc of graph.npcs.values()) {
        for (const key of ['aliasCandidates','autoAliases']) {
            const source=npc[key];
            if (!source) continue;
            for (const [alias,prior] of Object.entries(source)) {
                const rows=observations(prior);
                const kept=rows.map(([at,origin,...rest])=>[transform(at,origin),origin,...rest]).filter(row=>valid(row[0]));
                if (kept.length===rows.length && rows.every(([at],i)=>at===kept[i][0])) continue;
                const info=details(kept, prior.min || 2);
                if (key==='autoAliases' && provenCount(info)<info.min) {
                    npc.aliases=(npc.aliases || []).filter(a=>a!==alias);
                    delete source[alias];
                    if (kept.length) (npc.aliasCandidates ??= createNullDict())[alias]=info;
                } else if (!kept.length) delete source[alias];
                else source[alias]=info;
            }
            if (!Object.keys(source).length) delete npc[key];
        }
    }
}

export function protectAlias(npc, label) {
    if (!npc?.autoAliases) return;
    for (const alias of Object.keys(npc.autoAliases)) {
        if (alias.toLowerCase()===label.toLowerCase()) delete npc.autoAliases[alias];
    }
    if (!Object.keys(npc.autoAliases).length) delete npc.autoAliases;
}

export function mergeObservations(first, second) {
    const unique = new Map();
    for (const [floor,origin,verified] of [...observations(first),...observations(second)]) {
        const key = floor + ':' + origin;
        if (!unique.has(key) || verified !== false) unique.set(key,[floor,origin,...(verified===false ? [false] : [])]);
    }
    const min = first?.min || second?.min;
    return details([...unique.values()], valid(min) && min ? min : 2);
}

// A portable import may run on top of a graph with hand-edited names.
// Preserve any explicit aliases already owned by this local character.
export function restoreAliasSources(npc, saved, previous) {
    if (!saved || typeof saved !== 'object') return;
    if (Array.isArray(saved.rejectedAliases)) {
        const rejected = saved.rejectedAliases.filter(s=>typeof s==='string' && s && !npc.aliases.includes(s));
        npc.rejectedAliases = [...new Set([...rejected,...(npc.rejectedAliases || [])])].slice(-MAX_REJECTED_ALIASES);
    }
    for (const key of ['aliasCandidates','autoAliases']) {
        for (const [alias,info] of Object.entries(saved[key] || {})) {
            if (!alias.trim() || alias.length > 40 || npc.rejectedAliases?.includes(alias)) continue;
            if (key === 'autoAliases') {
                if (!npc.aliases.includes(alias) || (previous?.includes(alias) && !npc.autoAliases?.[alias])) continue;
            } else if (npc.aliases.includes(alias)) continue;
            const merged = mergeObservations(npc[key]?.[alias],info);
            if (merged.count && (key !== 'autoAliases' || provenCount(merged) >= merged.min)) {
                (npc[key] ??= createNullDict())[alias] = merged;
            }
        }
    }
}

export function mergeAliasProofs(target, source, aliases) {
    for (const alias of aliases) {
        const find=n=>Object.keys(n.autoAliases || {}).find(a=>a.toLowerCase()===alias.toLowerCase());
        const src=find(source), dst=find(target);
        if (!src && !dst) continue;
        if ((source.aliases || []).some(a=>a.toLowerCase()===alias.toLowerCase()) && !src) {
            protectAlias(target,alias);
            continue;
        }
        if ((target.aliases || []).some(a=>a.toLowerCase()===alias.toLowerCase()) && !dst) continue;
        const from = src && source.autoAliases[src], to = dst && target.autoAliases[dst];
        (target.autoAliases ??= createNullDict())[alias]=mergeObservations(to,from);
    }
}
