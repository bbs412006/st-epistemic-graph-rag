// Read-only projections. The author can inspect the evidence; only the
// short, closed-vocabulary voice hint is eligible for story generation.
import { visibleCommitmentAt } from './commitment_ledger.js';
import { isGenericTitleAlias } from './graph_primitives.js';
import { verifiedObservation } from './perspective_beliefs.js';
import { knowledgeStatus } from './knowledge_view.js';
import { validRelationRevision } from './role_relations.js';

const profileLabels = {role:'身份与职业', appearance:'外貌', status:'处境', publicTraits:'性格', privateTraits:'内在'};
const promiseLabels = {open:'约定', progress:'约定进展', partial:'部分履约', fulfilled:'已兑现', cancelled:'已取消', breached:'已失约'};
const endings = {goal:'目标结束', motivation:'动机结束', question:'疑问结束', intent:'意图结束', concern:'顾虑结束', concealment:'隐瞒结束', emotion:'情绪结束'};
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
        if (!fact || fact.evidenceIssue || fact.sourceDeleted || fact.messageId>floor) continue;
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

function changesOfKnowledge(graph,id,floor,add) {
    for (const [key,stored] of graph.knowledgeEdges.get(id) || []) {
        const fact = graph.facts.get(key);
        if (!fact || fact.sourceDeleted || fact.evidenceIssue || fact.messageId > floor) continue;
        const notable = fact.isCore || fact.isSecret || fact.state || fact.narrative || fact.supersedesFactId ||
            ['milestone','high'].includes(fact.importance);
        const final = graph._evidenceAt(id,key,floor);
        if (!final || final.forgotten || final.confidence===0) continue;
        // Most raw backfills have no ranking hint or revision history. Include
        // the first valid account, even when nothing dramatic changed.
        if (!stored.history?.length && !stored.conflictRumor) {
            add(learning[final.sourceType] || '获知',knownText(fact,final),final.learnedAtMsg,'',key);
            continue;
        }

        // The source floor may predate the revelation by hundreds of turns.
        // Ask the graph for its valid projection, not every stored claim.
        const dates = new Set([...(stored.history || []).map(row=>row.learnedAtMsg), stored.learnedAtMsg]);
        if (stored.conflictRumor) dates.add(stored.conflictRumor.learnedAtMsg);
        let previous;
        for (const date of [...dates].sort((a,b)=>a-b)) {
            if (date > floor) break;
            const edge = graph._evidenceAt(id,key,date);
            if (!edge || edge.confidence===0) continue;
            if (edge.conflictRumor?.learnedAtMsg === date) {
                add('另有传闻',edge.conflictRumor.distortedContent,date,'',key);
            }
            if (edge.learnedAtMsg !== date) continue;
            const direct = ['ACTOR','WITNESS'].includes(edge.sourceType) && !edge.distortedContent;
            const changed = direct && previous && (previous.distortedContent || !['ACTOR','WITNESS'].includes(previous.sourceType));
            const label = (learning[edge.sourceType] || '获知') + (changed ? '核实' : '');
            // Never substitute the full truth as the quote behind a rumor.
            const value=knownText(fact,edge);
            if (!value) continue;
            if (!previous || notable || !direct || changed || previous.sourceType!==edge.sourceType)
                add(label,value,date,'',key);
            previous = edge;
        }
    }
}

export function characterChronicle(graph, id, floor=Infinity) {
    const npc = graph.npcs.get(id);
    if (!npc || graph.excludedNpcs.has(id)) return [];
    const rows=[], anchors=new Map();
    function add(label,value,at,quote='',factId,setting=false) {
        if (!value || !Number.isSafeInteger(at) || at<0 || at>floor) return;
        const key = JSON.stringify([at, factId || '', setting ? 'setting' : factId ? '' : (quote || value)]);
        const prev = anchors.get(key);
        if (prev) {
            // Don't repeat the same moment just because an update, a promise
            // and an important fact point to it. Keep distinct role fields.
            if (!prev.quote && quote) prev.quote=quote;
            if ((setting || label==='档案变化') && prev.label===label && !prev.value.includes(value)) prev.value+='；'+value;
            return;
        }
        const row={label,value,floor:at,quote,...(factId && {factId}),...(setting && {setting:true})};
        rows.push(row);
        anchors.set(key,row);
    }
    for (const c of graph.commitments.values()) {
        if (!c.knowers.includes(id)) continue;
        const dates = new Set(c.history.filter(v=>v.floor<=floor && v.knowers.includes(id)).map(v=>v.floor));
        for (const date of dates) {
            const v=visibleCommitmentAt(graph,c,id,date);
            if (v?.updatedAtMsg!==date) continue;
            add((v.inform?'得知':'')+promiseLabels[v.status],v.content,date,v.quote,v.factId);
        }
    }
    for (const [target,rel] of Object.entries(npc.relations || {})) {
        if (graph.excludedNpcs.has(target)) continue;
        const name=graph.personas.get(target)?.name || graph.npcs.get(target)?.name || target;
        if (/^@user:/i.test(name)) continue;
        for (const r of rel.revisions || []) {
            if (r.floor>floor || r.remove || (!r.evidence && r.source!=='manual')) continue;
            if (!validRelationRevision(graph,id,r,floor)) continue;
            const fields=[r.next.stance,r.next.trust,r.next.note].filter(Boolean);
            if (fields.length) add('关系变化',name+' · '+fields.join(' · '),r.floor,r.evidence,r.next.evidenceFactId);
        }
    }
    // An impression about someone else's awareness is owned by the
    // observer only. Keep the judgment separate from the fact it refers to.
    for (const belief of graph.beliefObservations) {
        if (belief.npcId!==id || belief.observedAtMsg>floor || belief.stance==='clear' ||
            !graph._evidenceAt(id,belief.factId,floor)) continue;
        if (verifiedObservation(graph,belief)) add('本人判断',belief.evidence,belief.observedAtMsg,belief.source==='inline'?belief.evidence:'');
    }
    for (const state of graph.roleStatesAt(id,floor,true)) {
        for (const row of [...(state.history || []),state]) {
            if (row.kind==='blindspot') continue;
            if (!row.resolved) add(row.label,row.content,row.floor,row.quote || (row.source==='story'?row.content:''));
            if (row.status==='resolved') {
                const fact=graph.facts.get(row.resolutionFactId);
                const cause=fact && graph._evidenceAt(id,fact.id,row.resolvedAt);
                const observed=cause ? (cause.distortedContent || fact.content) : row.content;
                add(endings[row.kind] || '已结束',observed,row.resolvedAt ?? row.floor,'',fact?.id);
            }
        }
    }
    for (const row of graph.getNpcProfileHistory(id).changes) {
        if (!profileLabels[row.key] || row.previous===row.value) continue;
        const setting=row.source==='lorebook' && !row.quote;
        add('档案变化',profileLabels[row.key]+' · '+(row.value || '已清空'),row.floor,row.quote,row.factId,setting);
    }
    changesOfKnowledge(graph,id,floor,add);
    return rows.sort((a,b)=>b.floor-a.floor || Number(!!a.setting)-Number(!!b.setting));
}

// Match only unambiguous, attributed speech. Every token that can reach
// the prompt is drawn from a small vocabulary, never a model/author quote.
const self = /^(在下|本人|本官|老夫|老朽|老身|小女子|小生|小的|鄙人|本座|本王|本姑娘|本小姐|奴家|晚辈|贫道|贫僧|咱家|朕)(?=[，,。！？]|[是只愿能想会有在要定去来不曾已无便还姓名认看觉知听明今就可自请见说习惯跟给代从也并先记再赶懂该虽此没])/u;
const address = /^(小友|阁下|前辈|公子|姑娘|殿下|大人|先生|小姐|兄台|师父|师傅|少侠|客官|陛下|主上|老兄|小哥|公主|老板)[，,！!。]/u;
const idiom = /(罢了|也罢|无妨|便是|便好|便可|如何|可好|对吧|是吧|来着|好不好|是不是|可不是嘛)[。！？!?…]*$/u;
const attributed = /^(?:(?:对|向|朝)([\p{L}·]{2,20}?))?(?:轻声|小声|低声|淡淡地?|笑着|平静地|随口|正色|轻轻|缓缓)?(?:说(?:道)?|问(?:道)?|道|答道|开口(?:说)?|回道|回应|回答(?:道)?|喊(?:道)?|低语|嘀咕)[：:，,]?$/u;
const echoed = /模仿|转述|学着|学舌|复述|引用|复读|扮演|故意学|装作|假扮|念道|念出|照读|背诵|回忆|曾经|梦见|想象|据说|假设|如果|假如/u;
const speech = /“([^“”「」『』"\n]{1,180})”|「([^“”「」『』"\n]{1,180})」|『([^“”「」『』"\n]{1,180})』|"([^“”「」『』"\n]{1,180})"/gu;

function voices(prose,name,persona,record) {
    if (!prose || typeof prose!=='string') return;
    const body=prose.slice(0,6000);
    if (!body.includes(name) || /[<>{}]/u.test(body)) return;
    // A quoted story can itself contain “沈星说…” after a full stop.
    // Only an opening mark at depth zero begins direct dialogue.
    let pos=0,depth=0;
    for (const m of body.matchAll(speech)) {
        for (const [mark] of body.slice(pos,m.index).matchAll(/[“「『‘”」』’"]/gu)) {
            if ('“「『‘'.includes(mark)) depth++;
            else if ('”」』’'.includes(mark)) depth=Math.max(0,depth-1);
            else depth=depth?depth-1:1;
        }
        pos=m.index+m[0].length;
        if (depth) continue;
        const before=body.slice(Math.max(m.index-120,0),m.index);
        const prefix=before.split(/[。！？!?\n”」』]/u).at(-1).trim();
        if (!prefix.startsWith(name) || echoed.test(before.slice(-40))) continue;
        const words=prefix.slice(name.length);
        const cue=words.match(attributed);
        if (!cue && !/^[：:]$/u.test(words)) continue;
        const said=(m[1] || m[2] || m[3] || m[4]).trim();
        if (!said || echoed.test(said)) continue;
        const quote=body.slice(m.index-before.length+before.lastIndexOf(prefix),m.index+m[0].length);
        const addressed=said.match(address);
        if (addressed && persona && cue?.[1]===persona) record('称呼主角',addressed[1],said,quote);
        const own=said.slice(addressed?.[0].length || 0).trimStart().match(self);
        if (own) record('自称',own[1],said,quote);
        const tail=said.match(idiom);
        if (tail) record('常用语',tail[1],said,quote);
    }
}

export function characterVoice(graph,id,floor,read) {
    const npc=graph.npcs.get(id),name=npc?.name || id;
    if (typeof read!=='function' || !npc || graph.archivedNpcs.has(id) || graph.excludedNpcs.has(id) ||
        name.length<2 || isGenericTitleAlias(name) || graph.getAliasOwners(name).length!==1) return [];
    const events=[];
    let latest=0;
    for (const ev of graph.events.values()) {
        const at=ev.messageId;
        if (!Number.isSafeInteger(at) || at<0 || at>floor) continue;
        latest=Math.max(latest,at);
        if ((Number.isFinite(floor) && at<floor-80) || ev.sourceDeleted || ev.npcRepair || ev.partialDelta ||
            ev.segmentOf || ev.segmentIds?.length || !ev.participants?.includes(id)) continue;
        const receipt=ev.backfill;
        if (receipt ? receipt.book || receipt.attemptOnly || receipt.sourceDeleted || receipt.confirmedBody ||
            receipt.refs?.length!==1 || receipt.refs[0]?.[0]!==at || !receipt.refs[0]?.[1] : !ev.floorStamp) continue;
        events.push(ev);
    }
    const collected=new Map(), seen=new Set();
    const active=graph.activePersonaId, persona=graph.personas.get(active)?.name;
    for (const ev of events.sort((a,b)=>b.messageId-a.messageId)) {
        const at=ev.messageId;
        if (seen.size>=12 || at<latest-80) break;
        if (seen.has(at)) continue;
        seen.add(at);
        const target=active && graph.personaIdAtFloor(at)===active &&
            graph.resolvePersonaId(persona,at)===active ? persona : '';
        voices(read(ev),name,target,(label,value,said,quote)=>{
            if (!collected.has(value)) collected.set(value,{label,value,quote,floor:at,dates:new Set(),samples:new Set()});
            const row=collected.get(value), key=said.replace(/[\p{P}\p{Z}\s]/gu,'');
            if (row.samples.has(key) || row.dates.has(at)) return;
            row.samples.add(key);
            row.dates.add(at);
        });
    }
    const result=[];
    for (const label of ['自称','称呼主角','常用语']) {
        const matches=[...collected.values()].filter(r=>r.label===label && r.dates.size>=3)
            .sort((a,b)=>b.dates.size-a.dates.size);
        const top=matches[0];
        if (!top || top.dates.size===matches[1]?.dates.size) continue;
        result.push({label,value:top.value,floor:top.floor,quote:top.quote});
    }
    return result;
}

export function characterVoiceHint(graph,id,floor,read) {
    const rows=characterVoice(graph,id,floor,read);
    if (!rows.length) return '';
    return '【本人用语】'+rows.map(r=>r.label+'「'+r.value+'」').join('，')+'。按场合自然使用。';
}
