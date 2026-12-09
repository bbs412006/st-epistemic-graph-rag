// Author-only diagnostics; never inject this global view into character context.
export function auditMemory(graph) {
    const issues = [], duplicates = [], conflicts = [];
    const signatures = new Map(), states = new Map(), threads = new Map();
    const facts = [...graph.facts.values()].sort((a,b) => (a.messageId-b.messageId)||(a.orderIndex-b.orderIndex)||String(a.id).localeCompare(String(b.id)));
    const add = (kind, factId, detail) => issues.push({kind,factId,detail});
    let sourceDeletedFacts = 0;
    for (const f of facts) {
        const ev = graph.events.get(f.eventId);
        if (ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted) {
            sourceDeletedFacts++;
            continue;
        }
        if (!ev) add('missing_event', f.id, f.eventId);
        if (f.supersedesFactId && !graph.facts.has(f.supersedesFactId)) add('missing_predecessor',f.id,f.supersedesFactId);
        const seen = new Set([f.id]);
        let prev = f;
        while (prev?.supersedesFactId) {
            if (seen.has(prev.supersedesFactId)) { add('supersession_cycle',f.id,prev.supersedesFactId); break; }
            seen.add(prev.supersedesFactId);
            prev = graph.facts.get(prev.supersedesFactId);
        }
        const sig = JSON.stringify([f.messageId, String(f.content).trim().replace(/\s+/g,' '), Boolean(f.isSecret)]);
        if(signatures.has(sig)) duplicates.push([signatures.get(sig),f.id]); else signatures.set(sig,f.id);
        if (f.narrative) threads.set(f.narrative.key,{...f.narrative,factId:f.id,floor:f.messageId,content:f.content});
        if (f.state && !f.supersededBy) {
            const key = JSON.stringify([f.state.entity,f.state.field]);
            const old = states.get(key);
            if (old && old.value !== f.state.value) conflicts.push({key,facts:[old.factId,f.id],values:[old.value,f.state.value]});
            states.set(key,{...f.state,factId:f.id,floor:f.messageId});
        }
    }
    for (const [npc, edges] of graph.knowledgeEdges) for (const [fid,edge] of edges) {
        if(!graph.facts.has(fid)) add('dangling_knowledge',fid,npc);
        if(edge.confidence != null && (!Number.isFinite(edge.confidence)||edge.confidence<0||edge.confidence>1)) add('invalid_confidence',fid,npc);
    }
    const open = [...threads.values()].filter(t=>t.status==='open');
    return { totals:{facts:facts.length,sourceDeletedFacts,issues:issues.length,duplicates:duplicates.length,conflicts:conflicts.length,openThreads:open.length,states:states.size},
        issues:issues.slice(0,100),duplicates:duplicates.slice(0,100),conflicts:conflicts.slice(0,100),
        openThreads:open.sort((a,b)=>b.importance-a.importance||a.floor-b.floor).slice(0,100),currentStates:[...states.values()].slice(-100),
        note:'疑似问题仅供作者核查，未自动删除或改写原始记忆。'};
}
