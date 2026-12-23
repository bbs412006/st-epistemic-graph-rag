// One read-only, author-facing view of the most recent valid knowledge.
import { knowledgeStatus } from './knowledge_view.js';

const learning = {ACTOR:'亲历', WITNESS:'目击', INFERRED:'本人推测', RUMOR_FALSE:'传闻', HEARSAY:'听说'};

// The author can see recent activity even before a static profile exists.
// This read-only view is never stored in status or fed back into a prompt.
function knownText(fact,edge) {
    if (!edge || edge.forgotten || edge.confidence===0) return '';
    if (edge.distortedContent) return edge.distortedContent;
    if (['INFERRED','RUMOR_FALSE'].includes(edge.sourceType)) return '';
    return fact.content;
}

export function characterActivity(graph,id,floor) {
    if (!graph.npcs.has(id) || graph.excludedNpcs.has(id)) return [];
    const latest=new Map();
    for (const [fid] of graph.knowledgeEdges.get(id) || []) {
        const fact=graph.facts.get(fid);
        if (!fact || graph.compactedMemory?.(fact) || fact.evidenceIssue || fact.sourceDeleted || fact.messageId>floor) continue;
        const edge=graph._evidenceAt(id,fid,floor);
        const value=knownText(fact,edge);
        if (!value || edge.conflictRumor || knowledgeStatus(graph,id,fact,edge,floor)==='historical') continue;
        const date=edge.learnedAtMsg;
        if (!Number.isSafeInteger(date) || date<0 || date>floor) continue;
        const kind=edge.sourceType;
        if (!Object.hasOwn(learning,kind)) continue;
        const prev=latest.get(kind);
        const order=fact.orderIndex || 0;
        if (prev && (prev.floor>date || (prev.floor===date && prev.order>order))) continue;
        latest.set(kind,{label:'最近'+learning[kind],floor:date,value,factId:fid,order});
    }
    return [...latest.values()].sort((a,b)=>b.floor-a.floor || b.order-a.order).slice(0,2);
}
