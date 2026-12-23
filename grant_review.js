// Evidence for missing knowledge, shared by real-time and smart backfill.
// Finding a candidate never grants knowledge. Only a literal personal action
// can take the local shortcut, and it still goes through the grant verifier.
import { roleNarration } from './role_pov.js';
import { completeRoleActions } from './role_events.js';
import { sceneOnly } from './fact_policy.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { handoverRefused } from './encounter_action.js';

const array = a => Array.isArray(a) ? a : [];
const text = s => typeof s === 'string' ? s.trim() : '';
const key = s => text(s).normalize('NFKC').replace(/[\s，,。.!！、：“”"「」『』]/gu,'');
const doubtful = /如果|假如|假设|要是|设想|梦见|梦到|计划|准备|打算|假装|佯装|似乎|据说|听说|听闻|传言|怀疑|可能|以为|显然|回忆|曾经|心里|心想|差点|险些|没有|不曾|没能|未能|不知|并未|并非|无法|拒绝|否认|想象|[？?]/u;
const acting = /^(?:已(?:经)?|亲手|亲自|刚刚|独自|主动|直接|随后|随即|终于|当场|正式|顺手|缓缓|轻轻|悄悄|偷偷)*(?:把|将(?!会|要)|打开|拉开|推开|关上|藏起|取出|拿出|收起|拿起|交给|递给|交还|收到|拿到|接过|收下|递出|签收|签署|签下|提交|完成|取走|捡起|握住|拉住|抱住|挂断|接听|拨通|发出|送出|找到|找回|来到|走到|到达|抵达|返回|走进|离开|加入|参加|辞去|辞职|买下|答应|同意|拒收|救下|写下|说出|取回|获得|赢得|翻开|放下|递交|保管|决定|付清|承诺|付了|受伤|扭伤|受邀|解开|敲响|点亮|换上|穿上|脱下|告诉|通知|宣布|出示|展示)/u;
const sight = /^(?:亲眼|亲耳|清楚地?|恰好|刚好|终于|意外|当场)*(?:看见|看到|看清|目睹|听到|听见|听清|认出|读到|发现了?)/u;
const say = /^[^“「『"\n]{1,44}[“「『"]/u;
const hidden = /故意骗|隐瞒|背着|秘密|暗中|私下|隐藏|不为人知|其实|心声|动机|真正原因/u;
const quoted = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)/gu;
const unavailable = f => !f?.content || f.manual || f.authorOriginalContent || f.sourceDeleted ||
    f.narratorChoice || f.narratorBackground || f.worldVerified || f.sheetProof || f.supersededBy ||
    f.isEpisode || f.isFalseRumor || f.inferenceTarget || f.subtle || f.requiresAbilities?.length || sceneOnly(f);

export const secondPersonId = s => /^(?:你|您|you|<user>)$/iu.test(text(s));

// Only the assistant's narration can identify the current floor's protagonist.
// Never add the pronoun as a permanent alias or rewrite stored prose.
function subjects(graph,id,floor) {
    const npc=graph.npcs.get(id);
    if (!npc || graph.isNpcArchived?.(id) || graph.findExcludedNpc?.(id) || secondPersonId(id)) return [];
    const isPlayer = graph.isProtagonistId?.(id);
    if (isPlayer && graph.personaIdAtFloor(floor)!==id) return [];
    const names=[npc.name,...(graph.getUniqueAliasesForNpc?.(id)||[])].filter(n=>
        n?.length>=2 && !graph.isContextualAlias?.(n) && graph.resolveNpcId(n,{floor})===id);
    if (isPlayer) names.push('你');
    return [...new Set(names)].sort((a,b)=>b.length-a.length);
}

function lines(prose,mode,graph,player) {
    const who=graph?.npcs?.get(player);
    const view=mode && who ? roleNarration(prose,mode,[who.name,...(who.aliases||[])],[...graph.npcs.keys()]) : '';
    const narration=prose.replace(quoted,m=>'~'.repeat(m.length));
    const out=[];
    for (const m of narration.matchAll(/[^。！？!?\n；;]+[。！？!?；;]?/gu)) {
        const line=m[0].trim();
        if (!line || line.length>600 || /[<>]/u.test(line)) continue;
        const start=m.index+m[0].indexOf(line);
        const raw=prose.slice(start,start+line.length);
        // A closed quote often ends one sentence without another full stop.
        let offset=0;
        for (const part of line.split(/(?<=~)(?=[^~])/u)) {
            const value=raw.slice(offset,offset+part.length);
            if (!doubtful.test(part) && !part.startsWith('~')) {
                const head=view?.[start+offset]==='你' ? '你' : part[0];
                out.push({text:value,start:start+offset,plain:head+part.slice(1)});
            }
            offset+=part.length;
        }
    }
    return out;
}

function matchSubject(line,names) {
    return names.find(n=>line.plain.startsWith(n) && !/^[们的]/u.test(line.plain.slice(n.length)));
}
function exactVersion(fact,who,names) {
    const content=text(fact.content);
    const name=[...names,'{{user}}','user','主角','玩家'].find(n=>content.startsWith(n));
    return name ? who+content.slice(name.length) : '';
}
function blocked(graph,id,f) {
    return f.authorRevoked?.includes(id) || graph.knowledgeEdges.get(id)?.has(f.id);
}
// Atmospheric facts and unobserved background need no owner. An explicit
// actor's independent event, however, can't be covered by someone else's.
export function unclaimedAction(graph,event,fact) {
    if (unavailable(fact) || fact.authorRevoked?.length || doubtful.test(fact.content) ||
        hidden.test(fact.content) || graph.hasFactHolderAtFloor?.(fact.id)) return false;
    const player=graph.personaIdAtFloor?.(fact.messageId);
    for (const id of new Set([...array(event.participants),...array(event.earlierParticipants),...array(event.trackedNpcs),player])) {
        const person=graph.npcs.get(id);
        if (!person || graph.archivedNpcs?.has(id) || graph.excludedNpcs?.has(id)) continue;
        const head=fact.content.startsWith(person.name) ? person.name : id===player && /^你(?!们)/u.test(fact.content) ? '你' : '';
        if (!head) continue;
        const tail=fact.content.slice(head.length);
        if (acting.test(tail) || sight.test(tail) || /^(?:低声|轻声|小声|笑着|当面)?(?:说|表示|提议|邀请|回应|询问|回答|承认|解释)/u.test(tail)) return true;
    }
    return false;
}
function literalClaim(fact,line,names) {
    const name=matchSubject(line,names);
    if (!name || /[~，,：:]/u.test(line.plain) || line.text.length<5 || line.text.length>180) return;
    const rest=line.text.slice(name.length);
    const own=exactVersion(fact,name,names);
    if (own && key(own)===key(line.plain) && acting.test(rest)) return 'ACTOR';
    const observed=sight.exec(rest);
    if (observed && (!fact.isSecret || !hidden.test(rest)) &&
        (key(rest.slice(observed[0].length))===key(fact.content) || (own && key(own)===key(line.plain)))) return 'WITNESS';
}

// Accept a name substituted for the leading 你 only when the entire rest of
// the supplied sentence is literal, unique, and outside all dialogue.
export function completePlayerEvidence(graph, payload, prose, floor, {backfill=false,mode=''}={}) {
    const id=graph?.personaIdAtFloor?.(floor);
    if (!id || !Number.isInteger(floor) || !prose || !payload?.facts?.length || payload.partialDelta ||
        payload.incompleteExtraction || payload._rejectedFactCount || payload.unboundThreads ||
        (payload.grants!=null && !Array.isArray(payload.grants))) return payload;
    const names=subjects(graph,id,floor);
    if (!mode && !names.some(n=>prose.includes(n))) return payload;
    const evidence=lines(prose,mode,graph,id).filter(s=>matchSubject(s,names));
    if (!evidence.length) return payload;
    const asPlayer=n=>secondPersonId(n) || mode==='first' && n==='我' || graph.resolvePersonaId?.(n,floor)===id;
    const restore=q=>{
        if (typeof q!=='string' || prose.includes(q)) return q;
        const head=names.find(n=>n!=='你' && q.startsWith(n));
        if (!head) return q;
        const found=evidence.filter(s=>s.plain.startsWith('你') && key(s.plain)===key('你'+q.slice(head.length)));
        return found.length===1 ? found[0].text : q;
    };
    const grants=array(payload.grants).map(g=>g && asPlayer(g.npcId) && g.quote ?
        {...g,quote:restore(g.quote)} : g);
    const facts=payload.facts.map(f=>f?.quote ? {...f,quote:restore(f.quote)} : f);
    const owners=new Set([...grants.filter(g=>asPlayer(g?.npcId)),...array(payload.personaGrants)].map(g=>String(g?.factId)));
    let proved=false;
    for (const f of facts) {
        if (unavailable(f) || f.authorRevoked?.length || f.evidenceIssue || f.id==null ||
            facts.filter(x=>String(x?.id)===String(f.id)).length!==1) continue;
        const matches=evidence.filter(s=>literalClaim(f,s,names) && (!f.quote || (typeof f.quote==='string' && (s.text.includes(f.quote) || f.quote.includes(s.text)))));
        if (matches.length!==1) continue;
        const line=matches[0];
        const sourceType=literalClaim(f,line,names);
        if (prose.indexOf(line.text)!==prose.lastIndexOf(line.text)) continue;
        const transfer=line.text.match(/(?:交给|递给|送给)了?([\p{L}·]{2,20})[。！!]?$/u);
        if (transfer && handoverRefused(prose,line.text,transfer[1])) continue;
        proved=true;
        if (!owners.has(String(f.id))) grants.push({npcId:id,factId:f.id,sourceType,quote:line.text});
    }
    const field=backfill && Array.isArray(payload.participants) ? 'participants' :
        Array.isArray(payload.present) ? 'present' : 'participants';
    const add=proved && ![...array(payload[field]),...array(payload.earlierPresent),...array(payload.earlierParticipants)].some(asPlayer);
    if (!add && grants.length===array(payload.grants).length && grants.every((g,i)=>g?.quote===payload.grants[i]?.quote) &&
        facts.every((f,i)=>f?.quote===payload.facts[i]?.quote)) return payload;
    return {...payload,facts,grants,...(add && {[field]:[...array(payload[field]),id]})};
}

// Match shared subject matter only to *request* an evidence review. Generic
// verbs, names, presence and entity labels alone never qualify as proof.
function topicOverlap(source,content,labels) {
    let a=key(source),b=key(content);
    for (const n of labels) { a=a.replaceAll(n,' '); b=b.replaceAll(n,' '); }
    const common=/表示|说道|告诉|回答|听到|听见|说过|已经|自己|想要|亲眼|亲耳|今天|刚才|明天|现在|然后|一起/gu;
    a=a.replace(common,' '); b=b.replace(common,' ');
    if (a.length<2 || b.length<2) return false;
    let total=0;
    for(let i=1;i<a.length;i++){
        const pair=a.slice(i-1,i+1);
        if (!pair.includes(' ') && b.includes(pair)) {
            if (++total>=2 || Math.min(a.trim().length,b.trim().length)<=6) return true;
        }
    }
    return false;
}

export function missingKnowledge(graph,event,prose,facts) {
    if (!event || event.segmentOf || event.segmentIds?.length || event.partialDelta || event.sourceDeleted ||
        event.manual || event.npcRepair || event.backfill?.book || !prose || !facts?.length) return [];
    const floor=event.messageId, player=graph.personaIdAtFloor?.(floor);
    const ids=new Set([...array(event.participants),...array(event.earlierParticipants),...array(event.trackedNpcs),
        ...array(event.rejectedPairs).map(p=>p.npcId),player].filter(Boolean));
    for (const fact of facts) for (const name of array(fact?.entities)) {
        if (typeof name==='string' && graph.npcs.has(name) && prose.includes(name)) ids.add(name);
    }
    const people=new Map([...ids].map(id=>[id,subjects(graph,id,floor)]).filter(([,names])=>names.length));
    if (!people.size) return [];
    const labels=[...people.values()].flat();
    const candidates=facts.filter(f=>!unavailable(f) && !graph.compactedMemory?.(f) && f.eventId===event.id && f.messageId===floor);
    if (!candidates.length) return [];
    const result=[], seen=new Set();
    const target=(fact,id,line,sourceType)=>{
        const k=JSON.stringify([fact.id,id]);
        if (seen.has(k) || blocked(graph,id,fact)) return;
        seen.add(k);
        result.push({kind:'grant',factId:fact.id,npcId:id,sceneId:event.id,text:line.text,start:line.start,sourceType});
    };
    for (const line of lines(prose,event.backfill?.narrationPov || event.narrationPov,graph,player)) {
        const speakers=[...people].filter(([,names])=>matchSubject(line,names));
        if (speakers.length!==1) continue;
        const [id,names]=speakers[0];
        const name=matchSubject(line,names);
        const tail=line.text.slice(name.length);
        const speaking=say.test(tail) && /说|问|回答|宣布|提醒|通知|道|告诉|喊|回应|解释|答应|表示|承诺/u.test(tail.split(/[“「『"]/u)[0]);
        const observing=!speaking && sight.test(tail);
        const refused=event.rejectedPairs?.some(p=>p.npcId===id);
        if (!speaking && !acting.test(tail) && !observing && !refused) continue;
        const relevant=candidates.filter(f=>{
            if (f.isSecret || hidden.test(f.content)) return false;
            if (key(f.content)===key(line.text)) return true;
            if (!observing && !names.some(n=>f.content.includes(n)) &&
                !array(f.entities).some(n=>graph.resolveNpcId(n,{floor})===id) &&
                !event.rejectedPairs?.some(p=>p.factId===f.id && p.npcId===id)) return false;
            return topicOverlap(line.text,f.content,labels);
        });
        const exact=relevant.filter(f=>key(f.content)===key(line.text));
        if (exact.length!==1 && relevant.length!==1) continue;
        const fact=exact[0] || relevant[0];
        const rejected=event.rejectedPairs?.some(p=>p.factId===fact.id && p.npcId===id);
        if (rejected || speaking || observing || (acting.test(tail) &&
            (!graph.hasFactHolderAtFloor(fact.id) || names.some(n=>fact.content.startsWith(n))))) {
            target(fact,id,line,observing?'WITNESS':'ACTOR');
        }
        if (speaking) {
            const lead=tail.split(/[“「『"]/u)[0];
            for(const [listener,forms] of people) if(listener!==id && forms.some(n=>
                ['对','向','跟','告诉','通知','提醒'].some(pre=>lead.includes(pre+n)) &&
                /(?:说|讲|道|告诉|通知|提醒)/u.test(lead))) target(fact,listener,line,'HEARSAY');
        }
    }
    return result;
}

// An old receipt can be "complete" even though its protagonist was omitted.
// Re-read the selected raw evidence only. Never create a fact or change an
// existing edge, including an explicit zero-confidence or forgotten one.
export function restorePlayerKnowledge(graph,event,prose,facts,onRepair,inferred) {
    const floor=event.messageId,id=graph.personaIdAtFloor?.(floor);
    if (!id || !prose || !facts.length || event.backfill?.book || event.segmentIds?.length ||
        event.segmentOf || event.manual || event.partialDelta || event.sourceDeleted) return 0;
    const eligible=facts.filter(f=>f && !blocked(graph,id,f) && !unavailable(f) && !graph.compactedMemory?.(f) &&
        f.eventId===event.id && f.messageId===floor && !f.evidenceIssue &&
        !event.backfill?.rejectedFactIds?.includes(f.id) && !event.rejectedPairs?.some(p=>p.factId===f.id && p.npcId===id));
    if (!eligible.length) return 0;
    const mode=event.backfill?.narrationPov || event.narrationPov || inferred;
    const original={facts:eligible,grants:[],present:event.participants,earlierPresent:event.earlierParticipants};
    const actions=mode ? completeRoleActions(original,prose,{graph,mode,persona:graph.npcs.get(id)}) : original;
    const claims=completePlayerEvidence(graph,actions,prose,floor,{mode}).grants.filter(g=>g.npcId===id);
    if (!claims.length) return 0;
    const verify=npcGrantVerifier(prose,graph,event.participants,{personaId:id,narrationPov:mode});
    let count=0;
    for (const claim of claims) {
        const f=graph.facts.get(claim.factId);
        if (!f || verify(claim,f)) continue;
        const previous=event.earlierParticipants;
        const restorePresence=!event.participants?.includes(id) && !previous?.includes(id);
        if (restorePresence) event.earlierParticipants=[...array(previous),id];
        if (graph.grantKnowledge({...claim,learnedAtMsg:floor,sceneId:event.id})) {
            count++;
            onRepair?.({...claim,learnedAtMsg:floor});
        }
        else if (restorePresence) {
            if (previous) event.earlierParticipants=previous;
            else delete event.earlierParticipants;
        }
    }
    return count;
}
