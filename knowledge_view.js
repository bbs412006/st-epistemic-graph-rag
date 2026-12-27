// This view is for the author only. Avoid consulting current off-branch or
// later testimony while inspecting how a character reached a conclusion.
import { historyOf } from './knowledge_history.js';

function edgeFields(edge) {
    const {sourceType, sourceNpc, learnedAtMsg, confidence, manual, distortedContent,
        noticedCue, basisFactIds, forgotten, conflictRumor} = edge;
    return {sourceType,sourceNpc:sourceNpc || null,learnedAtMsg,confidence,
        manual:!!manual,distorted:!!distortedContent,distortedContent:distortedContent || null,
        noticedCue,basisFactIds:basisFactIds?.slice(),forgotten:!!forgotten,
        conflictRumor:conflictRumor && {...conflictRumor}};
}

function evidence(graph, id, factId, floor, source) {
    return graph._evidenceAt(id, factId, floor, source);
}
function stored(graph, id, factId) {
    return graph.knowledgeEdges.get(id)?.get(factId);
}

export function knowledgeStatus(graph, npcId, fact, edge, floor = Infinity) {
    if (graph.isFactSourceDeleted(fact)) return 'invalid';
    if (fact.authorRevoked?.includes(npcId)) return 'revoked';
    if (!edge) return 'unknown';
    if (edge.forgotten) return 'forgotten';
    const seen = new Set([fact.id]);
    let next = fact.supersededBy;
    while (next && !seen.has(next)) {
        seen.add(next);
        const later = graph.facts.get(next);
        if (!later) break;
        const known = evidence(graph,npcId,next,floor);
        if (later.messageId <= floor && known && !graph.isFactSourceDeleted(later) &&
            graph._doesVisibleEdgeConveyStateSupersession(fact,{fact:later,edge:known})) return 'historical';
        next = later.supersededBy;
    }
    if (edge.conflictRumor) return 'disputed';
    if (edge.sourceType === 'RUMOR_FALSE') return 'rumor';
    if (edge.sourceType === 'INFERRED') return 'inferred';
    if (edge.distortedContent) return 'partial';
    return 'active';
}

export function knowledgeView(graph, {chatId='',maxFloor=0,asOf=null,log=null} = {}) {
    const latest = asOf == null || asOf === '';
    const floor = latest ? Infinity : Math.max(0, Math.min(maxFloor, Math.floor(Number(asOf) || 0)));
    const protagonist = latest ? graph.activePersonaId : graph.personaIdAtFloor?.(floor);
    function describe(f) {
        const ev=graph.events.get(f.eventId);
        return {
            factId:f.id,shortId:f.shortId || f.id,messageId:f.messageId,storyTime:graph.normalizeStoryTime(f.timestamp),
            content:f.content,anchor:f.anchor || '',isSecret:!!f.isSecret,location:ev?.location || '',
            sourceDeleted:graph.isFactSourceDeleted(f),swipe:ev?.swipe ?? ev?.backfill?.swipe,
            sourceStamp:ev?.floorStamp || ev?.backfill?.stamp || ev?.npcRepair?.stamp,
            sourceKind:ev?.npcRepair?'人物补缺':ev?.backfill?.book?'归档提取':ev?.backfill?'原文回填':
                ev?.manual || f.manual?'手动记录':ev?.silent?'后台建图':'实时建图'
        };
    }
    function cell(id,f) {
        const raw = stored(graph,id,f.id);
        const revoked = f.authorRevoked?.includes(id);
        if (!raw && !revoked) return null;
        let edge = evidence(graph,id,f.id,floor);
        if (!edge && raw) {
            const last = raw.learnedAtMsg <= floor ? raw :
                historyOf(raw).filter(r=>r.learnedAtMsg<=floor).at(-1);
            if (last?.forgotten) edge=last;
            else if (last && !revoked) return {status:'invalid'};
        }
        if (!edge && !revoked) return null;
        const status = knowledgeStatus(graph,id,f,edge,floor);
        const item = { ...(edge && edgeFields(edge)),status };
        if (latest && log?.byNpc?.has(id) && !['forgotten','revoked','invalid'].includes(status) &&
            !(edge?.learnedAtMsg > (log.retrievalMsgId ?? log.floor))) {
            const report=log.byNpc.get(id).get(f.id);
            item.logStatus=report?.status || 'not_recalled';
            item.logId=report?.logId || log.id;
            item.lastUsedFloor=report?.lastUsedFloor;
        }
        return item;
    }
    function orderedActiveNpcs() {
        const active = Array.from(graph.npcs.values()).filter(n => !graph.isNpcArchived?.(n.id));
        const list = [];
        if (protagonist) {
            const p = active.find(n => n.id === protagonist);
            if (p) list.push({ id: p.id, name: p.name || p.id, isProtagonist: true });
        }
        for (const n of active) {
            if (n.id === protagonist || n.isProtagonist) continue;
            list.push({ id: n.id, name: n.name || n.id });
        }
        return list;
    }
    function inspect(npcId,factId) {
        const f=graph.facts.get(factId);
        if (!f || f.messageId > floor) return null;
        const fact=describe(f);
        if (!npcId) {
            const owners=[];
            for (const n of orderedActiveNpcs()) {
                const c=cell(n.id,f);
                if (c && !['revoked','forgotten','invalid','unknown'].includes(c.status)) owners.push({id:n.id,name:n.name});
            }
            return {chatId,maxFloor,asOf:latest?null:floor,fact,owners};
        }
        const c=cell(npcId,f);
        const history=historyOf(stored(graph,npcId,f.id)).filter(r=>r.learnedAtMsg<=floor).map(edgeFields);
        // Follow the sender's version at disclosure, never their later version.
        const seen=new Set();
        const chain=[];
        let id=npcId, edge=evidence(graph,npcId,f.id,floor);
        while (id && edge && edge.sourceType && !edge.forgotten && !fact.sourceDeleted && !seen.has(id)) {
            seen.add(id);
            const display = graph.npcs.get(id)?.name;
            chain.unshift({npcId:id,...(display && display !== id && {name:display}),...edgeFields(edge)});
            id=edge.sourceNpc;
            if (!id) break;
            edge=evidence(graph,id,f.id,edge.learnedAtMsg,edge.verifiedSource);
            if (!edge || seen.has(id)) chain.unshift({npcId:id,unknown:true});
        }
        const evolution = typeof graph.getEpistemicEvolution === 'function'
            ? graph.getEpistemicEvolution(npcId, factId, floor)
            : null;
        return {chatId,maxFloor,asOf:latest?null:floor,fact,cell:c,history,chain,...(evolution?.hasEvolution ? { evolution } : {})};
    }
    function page(limit, {onlySecret=false, offset=0, npcIds=[], query='', status='', sort='event'}={}) {
        const allNpcs=orderedActiveNpcs();
        const ids=new Set(npcIds);
        const npcs=ids.size?allNpcs.filter(n=>ids.has(n.id)):allNpcs;
        const q=String(query).trim().toLowerCase();
        const found=[];
        let totalFacts=0;
        for (const fact of graph.facts.values()) {
            if (fact.messageId > floor || (onlySecret && !fact.isSecret)) continue;
            totalFacts++;
            const event=graph.events.get(fact.eventId);
            let textOk=!q || [fact.content,fact.shortId,fact.id,fact.anchor,event?.location,fact.timestamp,'#'+fact.messageId]
                .some(v=>v && String(v).toLowerCase().includes(q));
            let hit=!status || (status==='invalid' && graph.isFactSourceDeleted(fact));
            let learned=-1;
            if (!textOk || !hit || sort==='learned') {
                for (const n of npcs) {
                    const c=cell(n.id,fact);
                    if (status===(c?.status||'unknown') || status===c?.logStatus) hit=true;
                    if (c) {
                        learned=Math.max(learned,c.learnedAtMsg ?? -1);
                        if (!textOk) textOk=[c.distortedContent,c.sourceNpc,c.conflictRumor?.distortedContent,n.name]
                            .some(v=>v && v.toLowerCase().includes(q));
                    }
                    if (hit && textOk && sort!=='learned') break;
                }
            }
            if (hit && textOk) {
                // Direct links from cards/logs must beat substring hits on other
                // pages, e.g. f1 should not be buried beneath f100 ... f199.
                const exact = q && [fact.id, fact.shortId].some(v=>v && v.toLowerCase()===q);
                found.push({fact,learned,exact:exact ? 1 : 0});
            }
        }
        found.sort((a,b)=>(b.exact-a.exact) || (b.learned-a.learned) || (b.fact.messageId-a.fact.messageId) ||
            ((b.fact.orderIndex ?? 0)-(a.fact.orderIndex ?? 0)));
        const size=Math.max(1,Math.min(200,Number(limit)||40));
        const start=Math.min(Math.max(0,Math.floor(Number(offset)||0)),Math.max(0,Math.floor((found.length-1)/size)*size));
        const facts=found.slice(start,start+size).map(({fact})=>{
            const cells=Object.create(null);
            for(const {id} of npcs) {
                const value=cell(id,fact);
                if(value) cells[id]=value;
            }
            return {...describe(fact),cells};
        });
        return {chatId,maxFloor,asOf:latest?null:floor,allNpcs,npcs,facts,totalFacts,filteredFacts:found.length,offset:start};
    }
    return {page,inspect};
}
