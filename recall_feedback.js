// Reversible, version-scoped feedback. No raw prompt, chat or model output is persisted.
import { buildSelfNameSet } from './recall_signals.js';
import { extractFeedbackTriggerTerms } from './epistemic_feedback.js';

const pair = ({npc,id}) => JSON.stringify([npc,id]);
const strings = a => Array.isArray(a) ? a.filter(x=>typeof x==='string' && x.length<=120).slice(-8) : [];
const clamp = n => Math.max(0,Math.min(5,Number(n)||0));
const base = edge => ({noise:clamp(edge.noiseCount),terms:strings(edge.learnedTriggers)});

function version(graph,npc,id) {
    const e=graph.knowledgeEdges.get(npc)?.get(id), f=graph.facts.get(id);
    if (!e || !f || e.forgotten || f.authorRevoked?.includes(npc) || graph.isFactSourceDeleted(f)) return '';
    const text=JSON.stringify([e.distortedContent || f.content,e.sourceType,e.sourceNpc,f.isSecret]);
    let h=2166136261;
    for (let i=0;i<text.length;i++) h=Math.imul(h^text.charCodeAt(i),16777619);
    return text.length+':'+(h>>>0);
}

export function readContribution(row) {
    if (!Number.isSafeInteger(row?.floor) || row.floor<0 || !Array.isArray(row.changes)) return {};
    const changes=[];
    for (const c of row.changes.slice(0,26)) {
        if (!c || ![c.npc,c.id,c.version].every(v=>typeof v==='string' && v) ||
            !['noise','hit','miss'].includes(c.mark) || !c.base) continue;
        changes.push({npc:c.npc,id:c.id,version:c.version,mark:c.mark,terms:strings(c.terms),
            base:{noise:clamp(c.base.noise),terms:strings(c.base.terms)}});
    }
    // User-cleared targets stay excluded from this particular grade even
    // if another target from the same reply is subsequently re-evaluated.
    const cleared=Array.isArray(row.cleared) ? row.cleared.filter(x=>typeof x==='string').slice(0,26) : [];
    return {floor:row.floor,ts:Number(row.ts)||0,changes,...(cleared.length && {cleared})};
}

export function feedbackSnapshot(rows, floor) {
    if (!Array.isArray(rows)) return {};
    const contributions=[];
    for (const row of rows) {
        if (!Array.isArray(row) || typeof row[0]!=='string' || row[1]?.floor!==floor) continue;
        const data=readContribution(row[1]);
        if (data.changes?.length || data.cleared?.length) contributions.push([row[0],data]);
    }
    return contributions.length ? {contributions} : {};
}

function ordered(graph) {
    return [...graph.judgeFeedback.values()].filter(r=>r.changes?.length)
        .sort((a,b)=>a.floor-b.floor || a.ts-b.ts).flatMap(r=>r.changes);
}

// Hits reset the counter and repeated words collapse. Subtracting one when
// deleting a grade would not reconstruct the result preceding a reset.
function replay(graph, touched) {
    const active=new Map(), stats={noiseUpdated:0,hitsReset:0,triggersAdded:0,changed:false};
    for (const c of touched) {
        if (version(graph,c.npc,c.id)!==c.version) continue;
        active.set(pair(c),{...c,noise:c.base.noise,terms:[...c.base.terms]});
    }
    for (const c of ordered(graph)) {
        const state=active.get(pair(c));
        if (!state || state.version!==c.version) continue;
        if (c.mark==='noise') state.noise=Math.min(5,state.noise+1);
        else if (c.mark==='hit' || c.terms.length) state.noise=0;
        for (const t of c.terms) if (!state.terms.some(x=>x.toLowerCase()===t.toLowerCase())) state.terms.push(t);
        state.terms=state.terms.slice(-8);
    }
    for (const s of active.values()) {
        const edges=graph.knowledgeEdges.get(s.npc), edge=edges.get(s.id), old=base(edge);
        if (s.noise===old.noise && JSON.stringify(s.terms)===JSON.stringify(old.terms)) continue;
        stats.changed=true;
        if (s.noise>old.noise) stats.noiseUpdated++;
        if (s.noise<old.noise) stats.hitsReset++;
        stats.triggersAdded+=s.terms.filter(t=>!old.terms.includes(t)).length;
        const copy={...edge};
        if (s.noise) copy.noiseCount=s.noise; else delete copy.noiseCount;
        if (s.terms.length) copy.learnedTriggers=s.terms; else delete copy.learnedTriggers;
        edges.set(s.id,copy);
    }
    return stats;
}

export function stageFeedback(graph,key,entry,{targets,runners},legacy) {
    const prev=graph.judgeFeedback.get(key);
    if (prev && !prev.changes) return null; // pre-migration contributions already in baseline
    const baseline=new Map();
    for (const c of ordered(graph)) baseline.set(pair(c)+c.version,c.base);
    const changes=[], used=new Set(prev?.cleared);
    function add(p,mark) {
        if (!p || used.has(pair(p))) return;
        const v=version(graph,p.npc,p.id);
        if (!v) return;
        const e=graph.knowledgeEdges.get(p.npc).get(p.id);
        const terms=mark==='miss' ? extractFeedbackTriggerTerms(entry.queryText,
            e.distortedContent||graph.facts.get(p.id).content,buildSelfNameSet(graph,p.npc),4):[];
        changes.push({...p,mark,version:v,terms,base:baseline.get(pair(p)+v)||base(e)});
        used.add(pair(p));
    }
    if (!legacy) {
        for (const [k,p] of targets) {
            const mark=entry.aiEval.itemMarks[k];
            if (mark==='noise' || mark==='hit') add(p,mark);
        }
        for (const c of entry.aiEval.missedCandidates) add(runners.get((c.npcId||entry.speaker)+'::'+c.factId),'miss');
    }
    if (!legacy && !changes.length && !prev) return null;
    if (prev && JSON.stringify(prev.changes)===JSON.stringify(changes)) return null;
    const staged=Object.create(graph);
    staged.knowledgeEdges=new Map(graph.knowledgeEdges);
    const touched=[...(prev?.changes||[]),...changes];
    for (const {npc} of touched) if (staged.knowledgeEdges.get(npc)===graph.knowledgeEdges.get(npc))
        staged.knowledgeEdges.set(npc,new Map(graph.knowledgeEdges.get(npc)));
    staged.judgeFeedback=new Map(graph.judgeFeedback);
    staged.judgeFeedback.set(key,legacy ? {} : {floor:entry.floor,ts:entry.ts,changes,...(prev?.cleared && {cleared:prev.cleared})});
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
        graph.graphVersion++;
        graph._episodeCache?.clear();
    }
    return removed;
}

export function restoreFeedback(graph,snap,floor) {
    const rows=feedbackSnapshot(snap?.contributions,floor).contributions || [];
    for (const [key,row] of rows) graph.judgeFeedback.set(key,row);
    if (rows.length) replay(graph,rows.flatMap(([,row])=>row.changes));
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
