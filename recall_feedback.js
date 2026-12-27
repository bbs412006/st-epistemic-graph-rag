// Reversible, version-scoped feedback. No raw prompt, chat or model output is persisted.
import { buildSelfNameSet } from './recall_signals.js';
import { extractFeedbackTriggerTerms, sanitizeFeedbackTerms } from './epistemic_feedback.js';

const pair = ({npc,id}) => JSON.stringify([npc,id]);
const strings = (a, max = 10) => Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim() && x.length <= 120).slice(-max) : [];
const clampNoise = n => Math.max(0, Math.min(5, Number(n) || 0));
const clampHit = n => Math.max(0, Math.min(6, Number(n) || 0));
const clampStale = n => Math.max(0, Math.min(3, Number(n) || 0));
const readLeak = v => (v && typeof v === 'object' && Number.isInteger(v.floor))
    ? { floor: v.floor, reason: String(v.reason || '').slice(0, 120), ...(v.logId ? { logId: String(v.logId).slice(0, 64) } : {}) }
    : null;
const sameLeak = (a, b) => (!a && !b) || (Boolean(a && b) && a.floor === b.floor && a.reason === b.reason && (a.logId || '') === (b.logId || ''));
const readAliasList = raw => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const a of raw.slice(0, 6)) {
        const term = typeof a?.term === 'string' ? a.term.trim().slice(0, 24) : '';
        const canonical = typeof a?.canonical === 'string' ? a.canonical.trim().slice(0, 32) : '';
        if (term.length < 2 || canonical.length < 2 || term.toLowerCase() === canonical.toLowerCase()) continue;
        const k = term.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ term, canonical });
    }
    return out;
};
const base = edge => ({
    noise: clampNoise(edge.noiseCount),
    hit: clampHit(edge.hitCount),
    stale: clampStale(edge.staleCount),
    terms: strings(edge.learnedTriggers, 10),
    avoid: strings(edge.negativeTriggers, 6),
    leak: readLeak(edge.leakFlag)
});

function version(graph,npc,id) {
    const e=graph.knowledgeEdges.get(npc)?.get(id), f=graph.facts.get(id);
    if (!e || !f || e.forgotten || f.authorRevoked?.includes(npc) || graph.isFactSourceDeleted(f)) return '';
    const text=JSON.stringify([e.distortedContent || f.content,e.sourceType,e.sourceNpc,f.isSecret]);
    let h=2166136261;
    for (let i=0;i<text.length;i++) h=Math.imul(h^text.charCodeAt(i),16777619);
    return text.length+':'+(h>>>0);
}

function isValidAliasCanonical(graph, canonical) {
    const clean = String(canonical || '').trim();
    if (clean.length < 2) return false;
    const resolvedNpc = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(clean) : '';
    if (resolvedNpc && graph.npcs?.has(resolvedNpc)) return true;
    const low = clean.toLowerCase();
    if (graph.entities) {
        for (const ent of graph.entities.keys()) {
            if (String(ent || '').trim().toLowerCase() === low) return true;
        }
    }
    if (graph.facts) {
        for (const fact of graph.facts.values()) {
            if (!fact || graph.isFactSourceDeleted?.(fact)) continue;
            if (Array.isArray(fact.entities) && fact.entities.some(e => String(e || '').trim().toLowerCase() === low)) return true;
            if (Array.isArray(fact.keywords) && fact.keywords.some(k => String(k || '').trim().toLowerCase() === low)) return true;
            if (typeof fact.content === 'string' && fact.content.toLowerCase().includes(low)) return true;
        }
    }
    return false;
}

export function readContribution(row) {
    if (!Number.isSafeInteger(row?.floor) || row.floor<0 || !Array.isArray(row.changes)) return {};
    const changes=[];
    for (const c of row.changes.slice(0,26)) {
        if (!c || ![c.npc,c.id,c.version].every(v=>typeof v==='string' && v) ||
            !['noise','hit','miss','stale','leak'].includes(c.mark) || !c.base) continue;
        const avoid = strings(c.avoid, 6);
        const leak = readLeak(c.leak);
        const baseHit = clampHit(c.base.hit);
        const baseStale = clampStale(c.base.stale);
        const baseAvoid = strings(c.base.avoid, 6);
        const baseLeak = readLeak(c.base.leak);
        changes.push({
            npc:c.npc,id:c.id,version:c.version,mark:c.mark,
            terms:strings(c.terms, 10),
            ...(avoid.length ? { avoid } : {}),
            ...(leak ? { leak } : {}),
            base:{
                noise:clampNoise(c.base.noise),
                ...(baseHit ? { hit: baseHit } : {}),
                ...(baseStale ? { stale: baseStale } : {}),
                terms:strings(c.base.terms, 10),
                ...(baseAvoid.length ? { avoid: baseAvoid } : {}),
                ...(baseLeak ? { leak: baseLeak } : {})
            }
        });
    }
    // User-cleared targets stay excluded from this particular grade even
    // if another target from the same reply is subsequently re-evaluated.
    const cleared=Array.isArray(row.cleared) ? row.cleared.filter(x=>typeof x==='string').slice(0,26) : [];
    const clearedLeaks=Array.isArray(row.clearedLeaks) ? row.clearedLeaks.filter(x=>typeof x==='string').slice(0,26) : [];
    const aliases=readAliasList(row.aliases);
    const clearedAliases=Array.isArray(row.clearedAliases) ? row.clearedAliases.filter(x=>typeof x==='string').slice(0,16) : [];
    return {
        floor:row.floor,ts:Number(row.ts)||0,changes,
        ...(aliases.length && {aliases}),
        ...(cleared.length && {cleared}),
        ...(clearedLeaks.length && {clearedLeaks}),
        ...(clearedAliases.length && {clearedAliases})
    };
}

export function feedbackSnapshot(rows, floor) {
    if (!Array.isArray(rows)) return {};
    const contributions=[];
    for (const row of rows) {
        if (!Array.isArray(row) || typeof row[0]!=='string' || row[1]?.floor!==floor) continue;
        const data=readContribution(row[1]);
        if (data.changes?.length || data.cleared?.length || data.aliases?.length || data.clearedAliases?.length || data.clearedLeaks?.length) {
            contributions.push([row[0],data]);
        }
    }
    return contributions.length ? {contributions} : {};
}

function orderedRows(graph) {
    return [...graph.judgeFeedback.values()]
        .filter(r => Array.isArray(r?.changes) || Array.isArray(r?.aliases))
        .sort((a,b) => (a.floor - b.floor) || (a.ts - b.ts));
}

function ordered(graph) {
    return orderedRows(graph).filter(r => r.changes?.length).flatMap(r => r.changes);
}

export function replayAliases(graph) {
    const prev = graph.learnedAliases instanceof Map ? graph.learnedAliases : new Map();
    const next = new Map();
    for (const [k, v] of prev) {
        if (v?.manual) next.set(k, { ...v });
    }
    for (const row of orderedRows(graph)) {
        if (!Array.isArray(row.aliases) || !row.aliases.length) continue;
        const cleared = new Set(Array.isArray(row.clearedAliases) ? row.clearedAliases : []);
        for (const a of row.aliases) {
            const k = a.term.toLowerCase();
            if (cleared.has(k)) continue;
            const cur = next.get(k);
            if (cur) {
                next.set(k, {
                    ...cur,
                    canonical: a.canonical,
                    count: (cur.count || 0) + 1,
                    floor: Math.max(Number(cur.floor) || 0, Number(row.floor) || 0)
                });
            } else {
                next.set(k, { term: a.term, canonical: a.canonical, count: 1, floor: Number(row.floor) || 0 });
            }
        }
    }
    while (next.size > 64) {
        const oldestKey = next.keys().next().value;
        if (!oldestKey) break;
        next.delete(oldestKey);
    }
    let added = 0;
    let changed = prev.size !== next.size;
    for (const [k, v] of next) {
        const old = prev.get(k);
        if (!old) { added++; changed = true; }
        else if (old.canonical !== v.canonical || old.count !== v.count || old.floor !== v.floor) changed = true;
    }
    graph.learnedAliases = next;
    return { added, changed };
}

// Hits reset noise/stale counters and repeated words collapse. Subtracting one
// when deleting a grade would not reconstruct the result preceding a reset.
function replay(graph, touched) {
    const active=new Map();
    const stats={
        noiseUpdated:0, hitsReset:0, hitsBoosted:0,
        triggersAdded:0, avoidAdded:0, staleUpdated:0, leaksFlagged:0, aliasesAdded:0,
        changed:false
    };
    for (const c of touched) {
        if (version(graph,c.npc,c.id)!==c.version) continue;
        active.set(pair(c),{
            ...c,
            noise: clampNoise(c.base.noise),
            hit: clampHit(c.base.hit),
            stale: clampStale(c.base.stale),
            terms: [...(c.base.terms || [])],
            avoid: [...(c.base.avoid || [])],
            leak: readLeak(c.base.leak)
        });
    }
    for (const c of ordered(graph)) {
        const state=active.get(pair(c));
        if (!state || state.version!==c.version) continue;
        if (c.mark==='noise') {
            state.noise = Math.min(5, state.noise + 1);
            for (const a of (c.avoid || [])) {
                if (!state.avoid.some(x => x.toLowerCase() === a.toLowerCase())) state.avoid.push(a);
            }
            state.avoid = state.avoid.slice(-6);
        } else if (c.mark==='hit') {
            state.noise = 0;
            state.stale = 0;
            state.hit = Math.min(6, state.hit + 1);
            for (const t of (c.terms || [])) {
                if (!state.terms.some(x => x.toLowerCase() === t.toLowerCase())) state.terms.push(t);
            }
            state.terms = state.terms.slice(-10);
        } else if (c.mark==='miss') {
            if (c.terms?.length) state.noise = 0;
            for (const t of (c.terms || [])) {
                if (!state.terms.some(x => x.toLowerCase() === t.toLowerCase())) state.terms.push(t);
            }
            state.terms = state.terms.slice(-10);
        } else if (c.mark==='stale') {
            state.stale = Math.min(3, state.stale + 1);
        } else if (c.mark==='leak') {
            state.leak = readLeak(c.leak) || { floor: 0, reason: '越界知识告警' };
        }
    }
    for (const s of active.values()) {
        const edges=graph.knowledgeEdges.get(s.npc), edge=edges.get(s.id), old=base(edge);
        const unchanged = s.noise === old.noise &&
            s.hit === old.hit &&
            s.stale === old.stale &&
            JSON.stringify(s.terms) === JSON.stringify(old.terms) &&
            JSON.stringify(s.avoid) === JSON.stringify(old.avoid) &&
            sameLeak(s.leak, old.leak);
        if (unchanged) continue;
        stats.changed=true;
        if (s.noise > old.noise) stats.noiseUpdated++;
        if (s.noise < old.noise) stats.hitsReset++;
        if (s.hit > old.hit) stats.hitsBoosted++;
        if (s.stale > old.stale) stats.staleUpdated++;
        if (s.leak && !old.leak) stats.leaksFlagged++;
        stats.triggersAdded += s.terms.filter(t => !old.terms.some(o => o.toLowerCase() === t.toLowerCase())).length;
        stats.avoidAdded += s.avoid.filter(t => !old.avoid.some(o => o.toLowerCase() === t.toLowerCase())).length;
        const copy={...edge};
        if (s.noise) copy.noiseCount = s.noise; else delete copy.noiseCount;
        if (s.hit) copy.hitCount = s.hit; else delete copy.hitCount;
        if (s.stale) copy.staleCount = s.stale; else delete copy.staleCount;
        if (s.terms.length) copy.learnedTriggers = s.terms; else delete copy.learnedTriggers;
        if (s.avoid.length) copy.negativeTriggers = s.avoid; else delete copy.negativeTriggers;
        if (s.leak) copy.leakFlag = { ...s.leak }; else delete copy.leakFlag;
        edges.set(s.id,copy);
    }
    const aliasRes = replayAliases(graph);
    stats.aliasesAdded = aliasRes.added;
    if (aliasRes.changed) stats.changed = true;
    return stats;
}

export function stageFeedback(graph,key,entry,{targets,runners},legacy) {
    const prev=graph.judgeFeedback.get(key);
    if (prev && !prev.changes) return null; // pre-migration contributions already in baseline
    const baseline=new Map();
    for (const c of ordered(graph)) baseline.set(pair(c)+c.version,c.base);
    const changes=[];
    const used=new Set(prev?.cleared);
    const clearedLeaks = new Set(prev?.clearedLeaks);
    const clearedAliases = new Set(prev?.clearedAliases);

    function add(p, mark, extra = {}) {
        if (!p || used.has(pair(p))) return;
        if (mark === 'leak' && clearedLeaks.has(pair(p))) return;
        const v=version(graph,p.npc,p.id);
        if (!v) return;
        const e=graph.knowledgeEdges.get(p.npc).get(p.id);
        const visibleText = e.distortedContent || graph.facts.get(p.id).content || '';
        const selfNames = buildSelfNameSet(graph, p.npc);
        let terms = [];
        let avoid = [];
        let leak = null;
        if (mark === 'miss') {
            const judgeTerms = sanitizeFeedbackTerms(extra.triggers, visibleText, selfNames, 4);
            terms = judgeTerms.length
                ? judgeTerms
                : extractFeedbackTriggerTerms(entry.queryText, visibleText, selfNames, 4, entry.queryStart);
        } else if (mark === 'hit') {
            terms = sanitizeFeedbackTerms(extra.triggers, visibleText, selfNames, 3);
        } else if (mark === 'noise') {
            avoid = sanitizeFeedbackTerms(extra.avoidTerms, '', selfNames, 3, { skipExisting: false });
        } else if (mark === 'leak') {
            leak = {
                floor: Number.isInteger(entry.floor) ? entry.floor : 0,
                reason: String(extra.reason || '裁判标记越界知识').slice(0, 120),
                ...(entry.id ? { logId: String(entry.id).slice(0, 64) } : {})
            };
        }
        changes.push({
            ...p, mark, version: v, terms,
            ...(avoid.length ? { avoid } : {}),
            ...(leak ? { leak } : {}),
            base: baseline.get(pair(p)+v) || base(e)
        });
        used.add(pair(p));
    }

    const aliases = [];
    if (!legacy) {
        for (const [k,p] of targets) {
            const mark=entry.aiEval.itemMarks[k];
            const verdict = entry.aiEval.itemVerdicts?.[k];
            if (mark==='noise' || mark==='hit' || mark==='stale' || mark==='leak') {
                add(p, mark, {
                    triggers: verdict?.triggers,
                    avoidTerms: verdict?.avoidTerms,
                    reason: verdict?.reason
                });
            }
        }
        for (const c of (entry.aiEval.missedCandidates || [])) {
            add(runners.get((c.npcId||entry.speaker)+'::'+c.factId), 'miss', { triggers: c.triggers });
        }
        const seenAlias = new Set();
        for (const hint of (Array.isArray(entry.aiEval.aliasHints) ? entry.aiEval.aliasHints : [])) {
            const term = typeof hint?.term === 'string' ? hint.term.trim() : '';
            const canonical = typeof hint?.canonical === 'string' ? hint.canonical.trim() : '';
            const k = term.toLowerCase();
            if (!term || !canonical || k === canonical.toLowerCase() || clearedAliases.has(k) || seenAlias.has(k)) continue;
            if (!isValidAliasCanonical(graph, canonical)) continue;
            seenAlias.add(k);
            aliases.push({ term, canonical });
        }
    }
    if (!legacy && !changes.length && !aliases.length && !prev) return null;
    if (prev &&
        JSON.stringify(prev.changes) === JSON.stringify(changes) &&
        JSON.stringify(prev.aliases || []) === JSON.stringify(aliases)) return null;
    const staged=Object.create(graph);
    staged.knowledgeEdges=new Map(graph.knowledgeEdges);
    staged.learnedAliases=new Map(graph.learnedAliases instanceof Map ? graph.learnedAliases : []);
    const touched=[...(prev?.changes||[]),...changes];
    for (const {npc} of touched) if (staged.knowledgeEdges.get(npc)===graph.knowledgeEdges.get(npc))
        staged.knowledgeEdges.set(npc,new Map(graph.knowledgeEdges.get(npc)));
    staged.judgeFeedback=new Map(graph.judgeFeedback);
    staged.judgeFeedback.set(key, legacy ? {} : {
        floor:entry.floor, ts:entry.ts, changes,
        ...(aliases.length && {aliases}),
        ...(prev?.cleared && {cleared:prev.cleared}),
        ...(prev?.clearedLeaks && {clearedLeaks:prev.clearedLeaks}),
        ...(prev?.clearedAliases && {clearedAliases:prev.clearedAliases})
    });
    const result=replay(staged,touched);
    staged.graphVersion=graph.graphVersion+1;
    return {staged,result};
}

export function removeFeedback(graph, predicate) {
    const touched=[];
    let removed=false;
    for (const [key,row] of graph.judgeFeedback) {
        if (!row.changes || !predicate(row,key)) continue;
        touched.push(...row.changes);
        graph.judgeFeedback.delete(key);
        removed=true;
    }
    if (removed) {
        if (touched.length) replay(graph,touched);
        else replayAliases(graph);
        graph.graphVersion++;
        graph._episodeCache?.clear();
    }
    return removed;
}

export function restoreFeedback(graph,snap,floor) {
    const rows=feedbackSnapshot(snap?.contributions,floor).contributions || [];
    for (const [key,row] of rows) graph.judgeFeedback.set(key,row);
    if (rows.length) {
        const touched = rows.flatMap(([,row])=>row.changes || []);
        if (touched.length) replay(graph, touched);
        else replayAliases(graph);
    }
}

export function forgetFeedback(graph,npc,id) {
    function clear(row) {
        if (!row.changes?.length) return;
        const cleared=new Set(row.cleared);
        row.changes=row.changes.filter(c=>{
            if (c.id!==id || (npc && c.npc!==npc)) return true;
            cleared.add(pair(c));
            return false;
        });
        if (cleared.size) row.cleared=[...cleared];
    }
    for (const row of graph.judgeFeedback.values()) clear(row);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        for (const [,row] of snap.contributions||[]) clear(row);
    }
}

export function forgetLeakFlag(graph, npc, id) {
    function clear(row) {
        if (!row.changes?.length) return;
        const clearedLeaks = new Set(row.clearedLeaks);
        row.changes = row.changes.filter(c => {
            if (c.mark !== 'leak' || c.id !== id || (npc && c.npc !== npc)) return true;
            clearedLeaks.add(pair(c));
            return false;
        });
        if (clearedLeaks.size) row.clearedLeaks = [...clearedLeaks];
    }
    for (const row of graph.judgeFeedback.values()) clear(row);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        for (const [, row] of snap.contributions || []) clear(row);
    }
}

export function forgetLearnedAlias(graph, rawTerm) {
    const key = String(rawTerm || '').trim().toLowerCase();
    if (!key) return false;
    let removed = false;
    if (graph.learnedAliases instanceof Map && graph.learnedAliases.delete(key)) removed = true;
    function clear(row) {
        if (!Array.isArray(row?.aliases) || !row.aliases.length) return;
        const clearedAliases = new Set(row.clearedAliases);
        const before = row.aliases.length;
        row.aliases = row.aliases.filter(a => {
            if (String(a?.term || '').trim().toLowerCase() !== key) return true;
            clearedAliases.add(key);
            return false;
        });
        if (row.aliases.length !== before) removed = true;
        if (clearedAliases.size) row.clearedAliases = [...clearedAliases];
    }
    for (const row of graph.judgeFeedback.values()) clear(row);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        for (const [, row] of snap.contributions || []) clear(row);
    }
    if (removed) {
        replayAliases(graph);
        graph.graphVersion++;
    }
    return removed;
}
