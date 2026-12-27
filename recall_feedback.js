// Reversible, version-scoped feedback. No raw prompt, chat or model output is persisted.
import { buildSelfNameSet } from './recall_signals.js';
import { extractFeedbackTriggerTerms, sanitizeFeedbackTerms } from './epistemic_feedback.js';

const pair = ({npc,id}) => JSON.stringify([npc,id]);
export const aliasKey = (npcId, term) => {
    const cleanTerm = String(term || '').trim().toLowerCase();
    const cleanNpc = String(npcId || '').trim();
    return cleanNpc ? JSON.stringify([cleanNpc, cleanTerm]) : cleanTerm;
};
const strings = (a, max = 10) => Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim() && x.length <= 120).slice(-max) : [];
const clampNoise = n => Math.max(0, Math.min(5, Number(n) || 0));
const clampHit = n => Math.max(0, Math.min(6, Number(n) || 0));
const clampStale = n => Math.max(0, Math.min(3, Number(n) || 0));
const VALID_LEAK_STATUSES = new Set(['quarantined', 'verified', 'manual_protected', 'revoked']);
const readLeak = v => {
    if (!v || typeof v !== 'object' || !Number.isInteger(v.floor)) return null;
    const status = VALID_LEAK_STATUSES.has(v.status) ? v.status : 'quarantined';
    const reviewStatus = typeof v.reviewStatus === 'string' && v.reviewStatus.trim() ? v.reviewStatus.trim().slice(0, 32) : '';
    const reviewReason = typeof v.reviewReason === 'string' && v.reviewReason.trim() ? v.reviewReason.trim().slice(0, 140) : '';
    return {
        floor: v.floor,
        status,
        reason: String(v.reason || '').slice(0, 120),
        ...(v.logId ? { logId: String(v.logId).slice(0, 64) } : {}),
        ...(reviewStatus ? { reviewStatus } : {}),
        ...(reviewReason ? { reviewReason } : {}),
        ...(Number.isFinite(Number(v.reviewedAt)) && Number(v.reviewedAt) > 0 ? { reviewedAt: Number(v.reviewedAt) } : {})
    };
};
export function isEdgeLeakQuarantined(edge) {
    if (!edge?.leakFlag || typeof edge.leakFlag !== 'object') return false;
    const st = edge.leakFlag.status;
    return !st || st === 'quarantined';
}
const sameLeak = (a, b) => (!a && !b) || (
    Boolean(a && b) &&
    a.floor === b.floor &&
    (a.status || 'quarantined') === (b.status || 'quarantined') &&
    a.reason === b.reason &&
    (a.logId || '') === (b.logId || '') &&
    (a.reviewStatus || '') === (b.reviewStatus || '') &&
    (a.reviewReason || '') === (b.reviewReason || '')
);
const readAliasList = (raw, fallbackNpc = '') => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const a of raw.slice(0, 8)) {
        const term = typeof a?.term === 'string' ? a.term.trim().slice(0, 24) : '';
        const canonical = typeof a?.canonical === 'string' ? a.canonical.trim().slice(0, 32) : '';
        const npcId = typeof a?.npcId === 'string' && a.npcId.trim()
            ? a.npcId.trim().slice(0, 64)
            : String(fallbackNpc || '').trim().slice(0, 64);
        if (term.length < 2 || canonical.length < 2 || term.toLowerCase() === canonical.toLowerCase()) continue;
        const k = aliasKey(npcId, term);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ term, canonical, ...(npcId ? { npcId } : {}) });
    }
    return out;
};
const base = edge => ({
    noise: clampNoise(edge.noiseCount),
    hit: clampHit(edge.hitCount),
    hitScope: edge.hitScope === 'scene' ? 'scene' : (edge.hitScope === 'global' ? 'global' : ''),
    stale: clampStale(edge.staleCount),
    terms: strings(edge.learnedTriggers, 10),
    avoid: strings(edge.negativeTriggers, 6),
    leak: readLeak(edge.leakFlag)
});

function inferHitScope(graph, entry, fact, priorHits = 0) {
    if (!fact) return 'scene';
    if (fact.isCore || fact.isSecret || fact.narrative?.status === 'open' || fact.state || fact.roleChange || (fact.importance || 0) >= 4) {
        return 'global';
    }
    const curLoc = String(entry?.currentLocation || '').trim();
    const factLoc = String(graph?.events?.get(fact.eventId)?.location || '').trim();
    if (priorHits >= 1 && (!curLoc || !factLoc || curLoc !== factLoc)) return 'global';
    if (priorHits >= 2) return 'global';
    return 'scene';
}

function version(graph,npc,id) {
    const e=graph.knowledgeEdges.get(npc)?.get(id), f=graph.facts.get(id);
    if (!e || !f || e.forgotten || f.authorRevoked?.includes(npc) || graph.isFactSourceDeleted(f)) return '';
    const text=JSON.stringify([e.distortedContent || f.content,e.sourceType,e.sourceNpc,f.isSecret]);
    let h=2166136261;
    for (let i=0;i<text.length;i++) h=Math.imul(h^text.charCodeAt(i),16777619);
    return text.length+':'+(h>>>0);
}

export function isValidAliasCanonical(graph, canonical) {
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

export function npcHasVisibleCanonical(graph, npcId, canonical, atFloor = Infinity) {
    const resolved = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(npcId) : npcId;
    if (!resolved || !graph.npcs?.has(resolved)) return false;
    const clean = String(canonical || '').trim();
    if (clean.length < 2) return false;
    const low = clean.toLowerCase();
    const targetNpc = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(clean) : '';
    const targetIsNpc = Boolean(targetNpc && graph.npcs?.has(targetNpc));
    if (targetIsNpc && resolved === targetNpc) return true;
    const edges = graph.knowledgeEdges?.get(resolved);
    if (edges && edges.size > 0) {
        for (const [factId] of edges) {
            const fact = graph.facts?.get(factId);
            if (!fact || graph.isFactSourceDeleted?.(fact)) continue;
            const edge = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(resolved, factId, atFloor)
                : edges.get(factId);
            if (!edge || edge.forgotten || isEdgeLeakQuarantined(edge)) continue;
            const text = String(edge.distortedContent || fact.content || '').toLowerCase();
            if (text.includes(low)) return true;
            if (!edge.distortedContent) {
                if (Array.isArray(fact.entities) && fact.entities.some(e => String(e || '').trim().toLowerCase() === low)) return true;
                if (Array.isArray(fact.keywords) && fact.keywords.some(k => String(k || '').trim().toLowerCase() === low)) return true;
            }
            if (targetIsNpc && text.includes(targetNpc.toLowerCase())) return true;
        }
    }
    if (targetIsNpc && graph.npcs.get(resolved)?.relations?.[targetNpc]) return true;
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
        const hitScope = c.hitScope === 'scene' || c.hitScope === 'global' ? c.hitScope : '';
        const baseHitScope = c.base.hitScope === 'scene' || c.base.hitScope === 'global' ? c.base.hitScope : '';
        changes.push({
            npc:c.npc,id:c.id,version:c.version,mark:c.mark,
            terms:strings(c.terms, 10),
            ...(hitScope ? { hitScope } : {}),
            ...(avoid.length ? { avoid } : {}),
            ...(leak ? { leak } : {}),
            base:{
                noise:clampNoise(c.base.noise),
                ...(baseHit ? { hit: baseHit } : {}),
                ...(baseHitScope ? { hitScope: baseHitScope } : {}),
                ...(baseStale ? { stale: baseStale } : {}),
                terms:strings(c.base.terms, 10),
                ...(baseAvoid.length ? { avoid: baseAvoid } : {}),
                ...(baseLeak ? { leak: baseLeak } : {})
            }
        });
    }
    const speaker = typeof row.speaker === 'string' && row.speaker.trim() ? row.speaker.trim().slice(0, 64) : '';
    const uniqueNpcs = [...new Set(changes.map(c => c.npc).filter(Boolean))];
    const inferredNpc = speaker || (uniqueNpcs.length === 1 ? uniqueNpcs[0] : '');
    // User-cleared targets stay excluded from this particular grade even
    // if another target from the same reply is subsequently re-evaluated.
    const cleared=Array.isArray(row.cleared) ? row.cleared.filter(x=>typeof x==='string').slice(0,26) : [];
    const clearedLeaks=Array.isArray(row.clearedLeaks) ? row.clearedLeaks.filter(x=>typeof x==='string').slice(0,26) : [];
    const aliases=readAliasList(row.aliases, inferredNpc);
    const clearedAliases=Array.isArray(row.clearedAliases) ? row.clearedAliases.filter(x=>typeof x==='string').slice(0,24) : [];
    return {
        floor:row.floor,ts:Number(row.ts)||0,changes,
        ...(speaker ? { speaker } : {}),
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
        if (v?.manual || v?.legacyUnscoped || v?.direct) next.set(k, { ...v });
    }
    for (const row of orderedRows(graph)) {
        if (!Array.isArray(row.aliases) || !row.aliases.length) continue;
        const cleared = new Set(Array.isArray(row.clearedAliases) ? row.clearedAliases : []);
        const rowFloor = Number.isInteger(row.floor) ? row.floor : 0;
        const uniqueNpcs = [...new Set((row.changes || []).map(c => c.npc).filter(Boolean))];
        const fallbackNpc = row.speaker || (uniqueNpcs.length === 1 ? uniqueNpcs[0] : '');
        for (const a of row.aliases) {
            const rawNpc = a.npcId || fallbackNpc;
            const resolvedNpc = rawNpc && typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(rawNpc) : rawNpc;
            const ownerNpc = resolvedNpc && graph.npcs?.has(resolvedNpc) ? resolvedNpc : '';
            if (!ownerNpc) continue;
            const termLow = a.term.toLowerCase();
            const k = aliasKey(ownerNpc, a.term);
            if (cleared.has(k) || cleared.has(termLow)) continue;
            const cur = next.get(k);
            if (cur) {
                const firstFloor = Number.isInteger(cur.floor) ? Math.min(cur.floor, rowFloor) : rowFloor;
                const lastFloor = Math.max(Number.isInteger(cur.lastFloor) ? cur.lastFloor : firstFloor, rowFloor);
                next.set(k, {
                    ...cur,
                    npcId: ownerNpc,
                    canonical: a.canonical,
                    count: (cur.count || 0) + 1,
                    floor: firstFloor,
                    lastFloor
                });
            } else {
                next.set(k, {
                    npcId: ownerNpc,
                    term: a.term,
                    canonical: a.canonical,
                    count: 1,
                    floor: rowFloor,
                    lastFloor: rowFloor
                });
            }
        }
    }
    while (next.size > 128) {
        const oldestKey = next.keys().next().value;
        if (!oldestKey) break;
        next.delete(oldestKey);
    }
    let added = 0;
    let changed = prev.size !== next.size;
    for (const [k, v] of next) {
        const old = prev.get(k);
        if (!old) { added++; changed = true; }
        else if (old.npcId !== v.npcId || old.canonical !== v.canonical || old.count !== v.count ||
            old.floor !== v.floor || old.lastFloor !== v.lastFloor) changed = true;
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
            hitScope: c.base.hitScope || '',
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
            if (c.hitScope === 'global' || state.hit >= 2) state.hitScope = 'global';
            else if (c.hitScope === 'scene' && state.hitScope !== 'global') state.hitScope = 'scene';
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
            (s.hitScope || '') === (old.hitScope || '') &&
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
        if (s.hit) {
            copy.hitCount = s.hit;
            if (s.hitScope === 'scene' || s.hitScope === 'global') copy.hitScope = s.hitScope;
        } else {
            delete copy.hitCount;
            delete copy.hitScope;
        }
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

    const priorHitCounts = new Map();
    for (const [rowKey, row] of graph.judgeFeedback) {
        if (rowKey === key || !Array.isArray(row?.changes)) continue;
        for (const c of row.changes) {
            if (c?.mark === 'hit') {
                const pk = pair(c);
                priorHitCounts.set(pk, (priorHitCounts.get(pk) || 0) + 1);
            }
        }
    }

    function add(p, mark, extra = {}) {
        if (!p || used.has(pair(p))) return;
        if (mark === 'leak' && clearedLeaks.has(pair(p))) return;
        const v=version(graph,p.npc,p.id);
        if (!v) return;
        const e=graph.knowledgeEdges.get(p.npc).get(p.id);
        const factObj = graph.facts.get(p.id);
        const visibleText = e.distortedContent || factObj.content || '';
        const selfNames = buildSelfNameSet(graph, p.npc);
        const edgeBase = baseline.get(pair(p)+v) || base(e);
        let terms = [];
        let avoid = [];
        let leak = null;
        let hitScope = '';
        if (mark === 'miss') {
            const judgeTerms = sanitizeFeedbackTerms(extra.triggers, visibleText, selfNames, 4);
            terms = judgeTerms.length
                ? judgeTerms
                : extractFeedbackTriggerTerms(entry.queryText, visibleText, selfNames, 4, entry.queryStart);
        } else if (mark === 'hit') {
            terms = sanitizeFeedbackTerms(extra.triggers, visibleText, selfNames, 3);
            const priorHits = (edgeBase.hit || 0) + (priorHitCounts.get(pair(p)) || 0);
            hitScope = inferHitScope(graph, entry, factObj, priorHits);
        } else if (mark === 'noise') {
            avoid = sanitizeFeedbackTerms(extra.avoidTerms, '', selfNames, 3, { skipExisting: false });
        } else if (mark === 'leak') {
            leak = {
                floor: Number.isInteger(entry.floor) ? entry.floor : 0,
                status: 'quarantined',
                reason: String(extra.reason || '裁判标记越界知识').slice(0, 120),
                ...(entry.id ? { logId: String(entry.id).slice(0, 64) } : {})
            };
        }
        changes.push({
            ...p, mark, version: v, terms,
            ...(hitScope ? { hitScope } : {}),
            ...(avoid.length ? { avoid } : {}),
            ...(leak ? { leak } : {}),
            ...(extra.reason && (mark === 'stale' || mark === 'noise') ? { reason: String(extra.reason).slice(0, 120) } : {}),
            base: edgeBase
        });
        used.add(pair(p));
    }

    const aliases = [];
    const entryFloor = Number.isInteger(entry.floor) ? entry.floor : 0;
    const resolvedSpeaker = !entry.isSceneMode && entry.speaker
        ? (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(entry.speaker) : entry.speaker)
        : '';
    const validSpeaker = resolvedSpeaker && graph.npcs?.has(resolvedSpeaker) ? resolvedSpeaker : '';
    const resolveAliasOwner = (hint, canonical) => {
        const rawHintNpc = typeof hint?.npcId === 'string' ? hint.npcId.trim() : '';
        const hintNpc = rawHintNpc
            ? (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(rawHintNpc) : rawHintNpc)
            : '';
        if (!entry.isSceneMode) {
            const owner = (hintNpc && graph.npcs?.has(hintNpc)) ? hintNpc : validSpeaker;
            return owner && npcHasVisibleCanonical(graph, owner, canonical, entryFloor) ? owner : '';
        }
        const scenePool = [...new Set(
            [...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []), ...[...targets.values()].map(t => t?.npc)]
                .map(n => (n && typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(n) : n))
                .filter(n => n && graph.npcs?.has(n))
        )];
        if (hintNpc && graph.npcs?.has(hintNpc) && (!scenePool.length || scenePool.includes(hintNpc))) {
            return npcHasVisibleCanonical(graph, hintNpc, canonical, entryFloor) ? hintNpc : '';
        }
        const knowerList = scenePool.filter(n => npcHasVisibleCanonical(graph, n, canonical, entryFloor));
        if (knowerList.length === 1) return knowerList[0];
        if (entry.speaker) {
            const sp = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(entry.speaker) : entry.speaker;
            if (sp && graph.npcs?.has(sp) && npcHasVisibleCanonical(graph, sp, canonical, entryFloor)) return sp;
        }
        return '';
    };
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
            const termLow = term.toLowerCase();
            if (!term || !canonical || termLow === canonical.toLowerCase()) continue;
            if (!isValidAliasCanonical(graph, canonical)) continue;
            const ownerNpc = resolveAliasOwner(hint, canonical);
            if (!ownerNpc) continue;
            const scopedKey = aliasKey(ownerNpc, term);
            if (clearedAliases.has(scopedKey) || clearedAliases.has(termLow) || seenAlias.has(scopedKey)) continue;
            seenAlias.add(scopedKey);
            aliases.push({ npcId: ownerNpc, term, canonical });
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
        ...(validSpeaker ? { speaker: validSpeaker } : {}),
        ...(aliases.length && {aliases}),
        ...(prev?.cleared && {cleared:prev.cleared}),
        ...(prev?.clearedLeaks && {clearedLeaks:prev.clearedLeaks}),
        ...(prev?.clearedAliases && {clearedAliases:prev.clearedAliases})
    });
    const result=replay(staged,touched);
    result.flaggedLeaks = changes
        .filter(c => c.mark === 'leak')
        .map(c => ({ npcId: c.npc, factId: c.id, leak: c.leak ? { ...c.leak } : null }));
    result.flaggedStale = changes
        .filter(c => c.mark === 'stale')
        .map(c => ({ npcId: c.npc, factId: c.id, reason: c.reason || '' }));
    result.flaggedNoise = changes
        .filter(c => c.mark === 'noise')
        .map(c => ({ npcId: c.npc, factId: c.id, reason: c.reason || '' }));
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

export function forgetLearnedAlias(graph, rawTerm, rawNpcId = '') {
    const termLow = String(rawTerm || '').trim().toLowerCase();
    if (!termLow) return false;
    const rawNpc = String(rawNpcId || '').trim();
    const targetNpc = rawNpc
        ? (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(rawNpc) : rawNpc)
        : '';
    const scopedKey = targetNpc ? aliasKey(targetNpc, termLow) : '';
    let removed = false;
    if (graph.learnedAliases instanceof Map) {
        for (const [k, v] of [...graph.learnedAliases.entries()]) {
            const entryTerm = String(v?.term || '').trim().toLowerCase();
            if (entryTerm !== termLow && k !== termLow && k !== scopedKey) continue;
            if (targetNpc) {
                if ((v?.npcId || '') !== targetNpc) continue;
            }
            graph.learnedAliases.delete(k);
            removed = true;
        }
    }
    function clear(row) {
        if (!Array.isArray(row?.aliases) || !row.aliases.length) return;
        const clearedAliases = new Set(row.clearedAliases);
        const before = row.aliases.length;
        row.aliases = row.aliases.filter(a => {
            if (String(a?.term || '').trim().toLowerCase() !== termLow) return true;
            const entryNpc = String(a?.npcId || row.speaker || '').trim();
            if (targetNpc && entryNpc && entryNpc !== targetNpc) return true;
            clearedAliases.add(targetNpc ? aliasKey(targetNpc, termLow) : termLow);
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
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return removed;
}

export function shiftAliasesAfterFloorDeletion(graph, deletedIndex) {
    if (graph.learnedAliases instanceof Map) {
        for (const [k, v] of [...graph.learnedAliases.entries()]) {
            if (!v || (!v.manual && !v.legacyUnscoped && !v.direct)) continue;
            if (Number.isInteger(v.floor) && v.floor === deletedIndex) {
                graph.learnedAliases.delete(k);
            } else {
                if (Number.isInteger(v.floor) && v.floor > deletedIndex) v.floor--;
                if (Number.isInteger(v.lastFloor) && v.lastFloor > deletedIndex) v.lastFloor--;
            }
        }
    }
    replayAliases(graph);
}
