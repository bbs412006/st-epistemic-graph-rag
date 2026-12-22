// Author-only projection. The same fact may move an item, establish an
// occupation or show a skill. None of these rows creates a grant or an ability.
import { isDisguise } from './character_identity.js';
import { characterChange, roleClause, sheetSlot, asItemHolder } from './role_engine.js';

const labels = {
    identity:'身份', role:'职业', office:'职务', affiliation:'所属势力',
    appearance:'外貌', outfit:'穿戴', health:'伤势与健康', status:'当前处境',
    owner:'所有物品', holder:'持有物品', location:'存放位置', ability:'能力表现',
    publicTraits:'公开性格', privateTraits:'内在底细',
};
const hidden = /暗中|秘密|隐瞒|瞒着|伪装|真实身份|私下|偷偷|未公开|不知情|心想|不为人知|私密|隐藏/u;
const blocked = (graph, f) => !f || f.manual || f.authorRevoked?.length || f.authorOriginalContent ||
    f.sourceDeleted || f.isSecret || f.subtle || f.inferenceTarget || f.evidenceIssue || f.isFalseRumor ||
    f.requiresAbilities?.length || graph.isFactSourceDeleted(f) || graph.events.get(f.eventId)?.backfill?.book;

// An older fact may lack a state tag. Only reconstruct a literal named
// handoff; never count a request or a reference to someone else's item.
function itemState(graph,line) {
    const recipient=who=>graph.npcs.get(who)?.name===who && !graph.findExcludedNpc(who) && !isDisguise(who);
    const held=/^([\p{L}·]{2,16}?)(?:亲手|已经|已)?(?:拿到|接过|取得|领回|持有|保管|取走|归还|交还|交出|丢失|遗失)(?:了)?([\p{L}\d·]{2,24})[。！.]?$/u.exec(line);
    const transfer=/^([\p{L}·]{2,16}?)(?:把|将)([\p{L}\d·]{2,24}?)(?:交给|还给|借给|递给|交还给|转交给)([\p{L}·]{2,16})[。！.]?$/u.exec(line);
    if (!held && !transfer) return;
    const [,actor,item,to]=held||transfer;
    if (!recipient(actor) || (to && !recipient(to)) || graph.npcs.has(item) ||
        !/(?:钥匙|信封|信件|文书|文件|印章|账簿|证件|令牌|戒指|项链|手表|手机|书本|笔记本|日记本|船票|车票|卡片|药瓶|背包|行李|护照|铜牌|匕首|长剑|玉佩)$/u.test(item)) return;
    return to ? {entity:item,field:'持有人',value:to} : {entity:actor,field:'重要物品',value:item};
}

// Revalidate imported quotes too. Store only a short, single-source passage;
// never persist unverified model metadata or an entire neighbouring exchange.
export function sheetEvidence(graph, f, quote, prose) {
    if (blocked(graph,f) || f.identityQuote || typeof quote!=='string' || !quote || quote.length>180 ||
        hidden.test(quote) || /[<>“”「」『』"\n；;]/u.test(quote)) return;
    const endOnly=!f.state && /辞去|卸任|辞任|不再担任/u.test(quote);
    const plainRole=!f.state && /(?:接任|担任|就任|被任命为|升任|正式加入)/u.test(quote);
    const line=roleClause(quote);
    if (!f.state && !endOnly && !plainRole) {
        const state=itemState(graph,line);
        if (!state) return;
        f={...f,state};
    }
    const name=(endOnly || plainRole)
        ? ([...graph.npcs.values()].find(n=>line.startsWith(n.name))?.name ||
            (/^你(?!们)/u.test(line) ? (graph.npcs.get(graph.personaIdAtFloor?.(f.messageId) || graph.activePersonaId)?.name || '') : ''))
        : f.state.entity;
    if (!name) return;
    const npcId=graph.resolvePersonaId?.(name,f.messageId) || (graph.npcs.has(name)?name:graph.resolveNpcId(name));
    const npc=graph.npcs.get(npcId);
    const isProtagAlias=npc && graph.isProtagonistId?.(npcId) && graph.resolvePersonaId?.(name,f.messageId)===npcId;
    if (npc && ((npc.name!==name && !isProtagAlias) || graph.findExcludedNpc(npcId))) return;
    const isProtagSecondPerson=npc && graph.isProtagonistId?.(npcId) && /^你(?!们)/u.test(line);
    if (npc && !isProtagSecondPerson && (!line.startsWith(npc.name) || /[，,：:]/u.test(line))) return;
    if (npc && isProtagSecondPerson && /[，,：:]/u.test(line)) return;
    const change=characterChange(graph,f,f.messageId,prose,{quote},npc?npcId:'');
    if (endOnly && !change?.ended) return;
    if (isDisguise(name) && ['identity','role','affiliation'].includes(change?.field)) return;
    return change;
}

export const injuryPart = value => value.match(/^((?:左|右)?(?:手腕|手臂|小臂|肩膀|大腿|小腿|手掌|脚踝|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|伤口)).*(?:受伤|扭伤|骨折|脱臼|痊愈|愈合|康复|缠着绷带|包扎|拉伤|挫伤|烧伤|擦伤)/u)?.[1];
const families={role:['role','office'],appearance:['appearance','outfit'],items:['holder']};
const fieldFor=kind=>Object.keys(families).find(k=>families[k].includes(kind))||kind;

// The old editor has one appearance field. If a single named introduction
// contains both kinds of detail, retain the other literal clause as well.
function otherLook(r,name) {
    const quote=roleClause(r.quote);
    if (!name || !quote.startsWith(name) || r.source!=='story' || !r.value || hidden.test(quote) ||
        /[。！？].+|[他她你我“”]|似乎|原来|曾经|打算|没有|假如|如果/u.test(quote)) return;
    const current=sheetSlot('appearance',r.value,quote);
    const clauses=quote.slice(name.length).replace(/[。！]$/u,'').split(/[，,]/u);
    for (const clause of clauses) {
        const m=clause.match(/^(?:留着|有着|长着|穿着|戴着|身穿|披着)([\p{L}\d]{1,20}(?:发|辫子|眼睛|眼眸|疤痕|纹身|外套|制服|长袍|西装|长裙|眼镜|大褂|衬衫))$/u);
        if (!m) continue;
        const field=sheetSlot('appearance',m[1],clause);
        if (field!==current) return {field,value:m[1],floor:r.floor,quote:r.quote};
    }
}

// A profile revision may contain several body parts in one legacy field.
// Replay source changes rather than treating the latest combined value as
// fresh evidence for an older injury or for the person's stable appearance.
function profileRows(graph,id,limit) {
    const history=graph.getNpcProfileHistory(id).changes;
    const out=[];
    for (const r of history.reverse()) {
        if (r.floor>limit || r.key==='privateTraits') continue;
        const quote=r.quote||'';
        const source=r.factId&&graph.facts.get(r.factId);
        if (r.factId && blocked(graph,source)) continue;
        if (source?.sheetProof && (r.key==='role' || r.key==='status')) {
            // The compact editor folds identity into role and health into
            // status. Their dedicated rows below already carry that evidence.
            const claim=sheetEvidence(graph,source,quote,quote);
            if (claim?.ended || claim?.field==='identity' || (claim?.field==='health' && !claim.detail)) continue;
        }
        if (r.source==='manual'||!r.value) out.push({reset:r.key,floor:r.floor});
        if (!r.value) continue;
        if (r.key==='appearance') {
            const detail=otherLook(r,graph.npcs.get(id).name);
            if (detail) out.push(detail);
        }
        const parts=r.key==='items' ? r.value.split(/[；;、]/u) :
            ['status','health'].includes(r.key) ? r.value.split(/[；;]/u) : [r.value];
        for (const piece of parts) {
            const value=piece.trim();
            if (!value) continue;
            if (r.key==='items') {
                out.push({field:'holder',item:value,value:id,floor:r.floor,source:r.source,quote});
                continue;
            }
            const part=(r.key==='health' || (r.key==='status' && r.source!=='manual')) && injuryPart(value);
            const field=part?'health':sheetSlot(r.key,value,quote,source?.state?.field);
            out.push({field,value,detail:part||'',floor:r.floor,source:r.source,timestamp:source?.timestamp,quote:part && !quote.includes(part)?'':quote});
        }
    }
    return out;
}

export function characterSheet(graph,id,floor=Infinity) {
    if (!graph.npcs.has(id) || graph.findExcludedNpc(id)) return [];
    const rows=profileRows(graph,id,floor);
    const locks=new Set(graph.getNpcProfileAtFloor(id,floor).protectedFields);
    for (const f of graph.facts.values()) {
        if (f.messageId>floor) continue;
        const itemOnPersona=f.roleChange?.field==='items' && !blocked(graph,f);
        // Older saves retain a verified transfer on the Persona projection.
        // Check the quote again before showing it on the recipient's sheet.
        const proof=f.sheetProof || (f.roleChange?.item && f.roleChange.quote);
        if (!itemOnPersona && !proof) continue;
        const c=asItemHolder(itemOnPersona?f.roleChange:sheetEvidence(graph,f,proof,proof));
        if (!c || (!c.item && c.id!==id) || locks.has(fieldFor(c.field))) continue;
        rows.push({...c,field:c.field==='role'||c.field==='appearance'?c.detail:c.field,floor:f.messageId,timestamp:f.timestamp});
    }
    // Profile changes are already chronological. Same-floor fact order is
    // stable across restores and independent of the order of backfill jobs.
    rows.sort((a,b)=>graph._compareStoryTimes(a,b)||(a.floor??-1)-(b.floor??-1));
    const slots=new Map();
    for (const r of rows) {
        if (r.reset) {
            for (const [key,prev] of slots) if (fieldFor(prev.field)===r.reset) slots.delete(key);
            continue;
        }
        if (locks.has(fieldFor(r.field)) && r.source!=='manual') continue;
        const key=r.field+'/'+(r.item || (r.field==='health'||r.field==='ability'?r.detail:''));
        const prev=slots.get(key);
        if (r.ended) {
            for (const [k,p] of slots) if (['role','office'].includes(p.field) && p.value===r.value) slots.delete(k);
            continue;
        }
        if (r.releasedBy && prev?.value!==r.releasedBy) continue;
        if (r.item && r.field==='holder' && prev?.value!==r.value) slots.delete('location/'+r.item);
        if (prev?.value===r.value && (prev.quote||!r.quote)) continue;
        slots.set(key,r);
    }
    const out=[];
    for (const row of slots.values()) {
        const {field,item,floor,quote}=row;
        if (!Object.hasOwn(labels,field)) continue;
        let value=row.value;
        if (item) {
            if (field==='location') {
                if (!['owner','holder'].some(k=>slots.get(k+'/'+item)?.value===id)) continue;
                value=item+' · '+value;
            } else {
                if (value!==id) continue;
                value=item;
            }
        }
        out.push({field,label:labels[field],value,floor,quote,
            ...(item && {item,...(field==='location' && {location:row.value})}),
            ...(field==='health' && {part:row.detail || ''}),
            ...(row.source==='lorebook' && !quote && {setting:true})});
    }
    return out;
}

// A typed, reversible view of one character, computed only for the editor.
// Keep transfers in the fact ledger. A second inventory snapshot would go
// stale on a handoff or a swipe. Legacy composite fields remain readable.
export function characterProfile(graph,id,floor=Infinity) {
    const base=graph.getNpcProfileAtFloor(id,floor);
    const rows=characterSheet(graph,id,floor);
    const byKind=kind=>rows.filter(r=>r.field===kind);
    const items=new Map();
    for (const r of rows) {
        if (!r.item) continue;
        const item=items.get(r.item) || {name:r.item,held:false,owned:false,location:''};
        if (r.field==='holder') item.held=true;
        if (r.field==='owner') item.owned=true;
        if (r.field==='location') item.location=r.location;
        items.set(item.name,item);
    }
    const injuries=byKind('health').map(({part,value,floor,quote})=>({part,value,floor,quote}));
    const fields=Object.fromEntries(['identity','role','affiliation','appearance','status','health','items',
        'publicTraits','privateTraits'].map(key=>[key,base[key]]));
    const origins={};
    for (const key of ['identity','affiliation','health','items']) {
        const sources=byKind(key==='items'?'holder':key);
        fields[key]=sources.map(r=>r.value).join('；');
        const latest=sources.sort((a,b)=>b.floor-a.floor)[0];
        if (latest) origins[key]={floor:latest.floor,source:latest.setting?'lorebook':'story'};
    }
    // Classify only proven legacy values, never split free-form author edits.
    if (!base.protectedFields.includes('status') && base.status) {
        fields.status=base.status.split(/[；;]/u).filter(v=>!injuryPart(v) &&
            !injuries.some(r=>r.value===v)).join('；');
    }
    if (!base.protectedFields.includes('role') && base.role) {
        const roleRows=[...byKind('role'),...byKind('office')];
        if (!roleRows.some(r=>r.value===base.role)) {
            fields.role=roleRows.map(r=>r.value).join('；');
        }
    }
    if (!base.protectedFields.includes('role') && fields.role && fields.role===fields.identity) fields.role='';
    const shown=new Set([fields.role??base.role,base.appearance,base.publicTraits,fields.status??base.status,
        fields.identity,fields.affiliation, ...byKind('status').map(r=>r.value)]);
    const details=rows.filter(r=>!['identity','affiliation','health','holder','status'].includes(r.field) &&
        (r.item || !shown.has(r.value)));
    return {fields,origins,injuries,inventory:[...items.values()],details};
}
