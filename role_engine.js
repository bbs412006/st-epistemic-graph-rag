// A profile describes the story at a point in time. It never grants knowledge.
// Generated changes live on their source fact, so edits, deletion and branch
// restoration have the same lifetime as the evidence that established them.
const fields = new Map(Object.entries({
    职业:'role',职务:'role',occupation:'role',role:'role',身份:'identity',identity:'identity',
    势力:'affiliation',所属势力:'affiliation',阵营:'affiliation',affiliation:'affiliation',
    外貌:'appearance',外观:'appearance',appearance:'appearance',能力:'ability',能力变化:'ability',ability:'ability',
    身体状态:'health',伤势:'health',健康:'health',health:'health',处境:'status',当前处境:'status',状态:'status',
    condition:'status',status:'status',关键物品:'items',重要物品:'items',items:'items',
    保管人:'holder',当前持有人:'holder',持有人:'holder',持有者:'holder',holder:'holder',所有权:'owner',所有者:'owner',物主:'owner',owner:'owner',
    位置:'location',所在位置:'location',所在地:'location',存放位置:'location',存放地点:'location',location:'location'
}));
const labels = {identity:'身份',role:'职业与职务',affiliation:'所属势力',appearance:'外貌',
    health:'伤势与健康',status:'当前处境',ability:'明确能力',items:'重要物品'};
const physical=/((?:左|右)?(?:手腕|手臂|小臂|肩膀|大腿|小腿|手掌|脚踝|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|伤口))(?:的)?(?:骨折|伤口|伤势)?(?:现已|已经|终于|完全|彻底|已|都)*(痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)/u;
const uncertain=/如果|要是|假如|也许|可能|仿佛|似乎|据说|听说|打算|计划|明天|希望|记得|回忆|当年|曾经|梦见|假装|冒充|假冒|误称|误叫|错认|误认|误以为|谎称|自称|声称|尝试|试图|试着|想要|准备|即将|将要|还没|并未|否认|没有|并非|未能|尚未|不曾|没能|[？?“”「」<>]/u;
// Use the same uncertainty guard for the two projections and explicit patches.
export function uncertainRoleEvidence(value) {
    return typeof value!=='string' || !value.trim() || uncertain.test(value);
}
const objectFields=new Set(['holder','owner','location']);
const generic=/^(?:玩家|主角|user|\{\s*user\s*\}|\{\{\s*user\s*\}\})$/i;
const clean=v=>typeof v==='string'?v.trim():'';
const kind=s=>fields.get(clean(s?.field).toLowerCase());
function injury(s) {
    const value=clean(s?.value), field=clean(s?.field);
    const direct=value.match(physical);
    if (direct) return direct;
    if (!/^(?:已|已经|现已|完全|彻底)?(?:痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)$/u.test(value)) return null;
    // Match the body part only when the complete field is a health label.
    const match=(field+value).match(physical);
    return match?.[0]===field+value ? match : null;
}
const slot=s=>injury(s)?'health':kind(s);
const names=(g,id)=>[g.personas.get(id)?.name,...(g.personas.get(id)?.aliases||[])].filter(n=>n&&!g.npcs.has(n));
function subject(g,value,floor) {
    const id=g.resolvePersonaId(value,floor);
    if (id && id===g.personaIdAtFloor(floor)) return id;
    return null;
}
export function stateKey(g,s,floor) {
    const entity=clean(s?.entity), field=clean(s?.field).toLowerCase();
    if (!entity || !field) return '';
    const id=subject(g,entity,floor);
    if (!id && (generic.test(entity) || g.personas.has(entity) || g.resolvePersonaId(entity,floor))) return '';
    const who=id || g.resolveNpcId(entity) || entity;
    const part=injury(s)?.[1]?.replace('脚踝','踝');
    if ((part || slot(s)==='health' || /伤势|骨折|痊愈|扭伤|康复/.test(field+s.value)) && /未|没有|并非|尚未|可能|疑似|似乎|假装|并不|据说|听说|猜测/.test(s.value)) return '';
    const key=part?'health:'+part:slot(s)||field;
    // A single "inventory" field must never retire unrelated possessions.
    if (id && (key==='items'||key==='ability')) return JSON.stringify([who,key,clean(s.value)]);
    return who.toLowerCase()+'::'+key;
}

export function personaFact(g,f) {
    if (!g.personas.size || !f) return false;
    const at=f.messageId;
    return Boolean(f.roleChange || f.personaAction || [f.state?.entity,...(f.entities||[])].some(n=>n &&
        (generic.test(n)||subject(g,n,at))));
}

// This predicate is deliberately stricter than identification for display.
// Never allow a claimed model field or an unverified summary to update a card.
function change(g,f,floor,prose,raw) {
    const id=g.personaIdAtFloor(floor);
    if (!id || !g.personas.has(id) || !f || f.sourceDeleted || f.isFalseRumor || f.inferenceTarget ||
        f.subtle || f.authorOriginalContent || g._isUnnumberedFlashback(f)) return;
    const q=clean(raw?.quote) || (prose.includes(f.content)?f.content:clean(f.anchor));
    if (!q || q.length>240) return;
    const at=prose.indexOf(q);
    if (at<0 || prose.indexOf(q,at+1)>=0) return;
    const before=prose.slice(0,at).split(/[。！？\n]/u).at(-1);
    const rest=/[。！？\n]$/u.test(q)?'':prose.slice(at+q.length).split(/[。！\n]/u)[0];
    if (uncertainRoleEvidence(before+q+rest) || /(?:不|未|没)(?:曾|再|有|会|能)?(?:痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)/u.test(q)) return;
    const s=f.state, injuryLine=q.match(physical);
    const owners=[...names(g,id),'你'].filter(n=>q.startsWith(n) && !q.startsWith(n+'们'));
    let field=slot(s), value=clean(s?.value), detail='';
    if (objectFields.has(field)) {
        const item=clean(s.entity);
        if (!item || subject(g,item,floor) || g.npcs.has(item) || !q.includes(item) || !value) return;
        const person=subject(g,value,floor);
        if (person ? ![...names(g,id),'你'].some(n=>q.includes(n)) : !q.includes(value)) return;
        // Seeing both parties' names in a transfer does not identify the
        // recipient. An ambiguous item or a contradictory target cannot
        // change the inventory, even if the model supplied a state value.
        if (/(?:两|二|三|多|几|另一|第二)(?:把|个|枚|本|件|张|串|只|份)/u.test(q) ||
            prose.split(/[。！？\n]/u).some(line=>line.includes(item) && /同名|一模一样|两把|另一把|第二把/u.test(line))) return;
        if (field==='holder') {
            const recipients=person ? [...names(g,id),'你'] : [value];
            const transfer=/(?:交还给?|交给|递给|还给|归还给?|借给|转交给?)([^，。！\n]+)/u.exec(q);
            if (transfer && !transfer[1].startsWith(item)) {
                if (!recipients.some(n=>transfer[1].startsWith(n))) return;
            } else if (!recipients.some(n=>q.startsWith(n) && /持有|接过|拿到|保管|带走|取走|收下|收到|领回/u.test(q.slice(n.length)))) return;
        }
        if (field==='owner' && !/(所有|物主|归属|属于|赠予|转让)/u.test(q)) return;
        if (field==='location' && !/(放|存|藏|置|收进|交还|归还)/u.test(q)) return;
        return {item,field,value:person||value,quote:q,at};
    }
    if (s && subject(g,s.entity,floor)!==id) return;
    if (!owners.length) return;
    if (injuryLine && owners.some(n=>[n,n+'的'].includes(q.slice(0,injuryLine.index)))) {
        field='health';
        detail=injuryLine[1];
        value=detail+(/痊愈|康复|愈合/.test(injuryLine[2])?'已':'')+injuryLine[2];
    } else {
        if (!s) {
            // Conservative fallback for pre-2.1 facts with no structured state.
            const tail=q.slice(owners[0].length).trim();
            const office=tail.match(/^(?:已经|已)?(?:正式)?(?:接任|担任|就任|被任命为|升任)(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            const joined=tail.match(/^(?:已经|已)?正式加入(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            if (office || joined) { field=office?'role':'affiliation'; value=(office||joined)[1]; }
        }
        if (injuryLine || !field || !value || value.length>120 || !q.includes(value)) return;
        if (!owners.some(n=>q.indexOf(value)>=n.length) || /(?:说|问|告诉|认为|以为|喊|称为|提到|听到|看见|看到|发现|不再|并不|帮|要求|让|请|为.+治疗)/u.test(q)) return;
        if ((field==='role'||field==='identity') &&
            /(?:不是|不担任|未当选|未接任|拒绝|辞去|卸任|不再|无意|无缘|竞选|误当|提名|候选|考虑|申请|争取|参加|拜访|接见|遇到|遇见|找到|负责任命)/u.test(q)) return;
        if (field==='ability' && !/(学会|掌握|获得|习得|觉醒|取得)/u.test(q)) return;
        if (field==='items' && !/(取得|获得|拿到|收到|接过|持有|保管)/u.test(q)) return;
        if (field==='items'||field==='ability') detail=value;
    }
    if (!Object.hasOwn(labels,field)) return;
    return {id,field,detail,value,quote:q,at};
}

export function projectPersonaChanges(g,rawFacts,floor,prose) {
    if (!g.personas.size || !prose) return 0;
    let count=0;
    for (const row of rawFacts) {
        const f=g.facts.get(row.id);
        if (!f || f.messageId!==floor) continue;
        const q=clean(row.quote)||clean(f.content);
        const id=g.personaIdAtFloor(floor);
        if (id && !f.personaAction && q && prose.includes(q) && !uncertain.test(q) &&
            [...names(g,id),'你'].some(n=>q.startsWith(n)&&!q.startsWith(n+'们')) &&
            (personaFact(g,f) || f.isSecret || q.includes(f.content))) f.personaAction=id;
        const c=change(g,f,floor,prose,row);
        if (!c || JSON.stringify(c)===JSON.stringify(f.roleChange)) continue;
        f.roleChange=c;
        count++;
    }
    if (count) g.graphVersion++;
    return count;
}

export function profileEdits(raw) {
    return (Array.isArray(raw)?raw:[]).filter(x=>Object.hasOwn(labels,x?.key) && Number.isSafeInteger(x.floor) &&
        x.floor>=0 && (x.value===null || typeof x.value==='string')).map(({floor,key,value})=>
        ({floor,key,value:value===null?null:value.trim().slice(0,500)}));
}
export function editProfile(g,id,key,value,floor) {
    const actor=g.personas.get(id);
    const edit=profileEdits([{floor,key,value}])[0];
    if (!actor || !edit || id!==g.activePersonaId) return false;
    actor.edits=[...(actor.edits||[]).filter(r=>r.key!==key || r.floor!==floor),edit].sort((a,b)=>a.floor-b.floor);
    g.graphVersion++;
    return true;
}

export function readProfile(g,id,asOf=Infinity) {
    const current=new Map(), history=[], pending=new Set(), previousBySlot=new Map();
    const candidates=[];
    for (const f of g.facts.values()) {
        const c=f.roleChange;
        if (!c || (c.id!==id && !c.item) || f.messageId>asOf || g.isFactSourceDeleted(f) || f.authorOriginalContent ||
            typeof c.value!=='string' || typeof c.quote!=='string' || (c.id && c.id!==g.personaIdAtFloor(f.messageId))) continue;
        candidates.push(f);
    }
    candidates.sort((a,b)=>g._compareStoryTimes(a,b)||a.messageId-b.messageId||
        a.roleChange.at-b.roleChange.at||a.orderIndex-b.orderIndex);
    for (const f of candidates) {
        const c=f.roleChange;
        const key=JSON.stringify([c.field,c.detail||c.item||'']);
        const r={...c,floor:f.messageId,ref:f.shortId||f.id};
        const previous=current.get(key);
        if (previous?.floor===r.floor && previous.at===r.at && previous.value!==r.value) {
            pending.add(key);
            const stable=previousBySlot.get(key);
            if (stable) current.set(key,stable);
            else current.set(key,{...r,value:'',floor:null});
            continue;
        }
        if (previous?.value===r.value) continue;
        pending.delete(key);
        previousBySlot.set(key,previous);
        current.set(key,r);
        if (c.id===id || (c.item && (c.value===id||previous?.value===id))) history.push(r);
    }
    const entries=Object.entries(labels).map(([key,label])=>{
        const values=[];
        let waiting=false;
        for (const [slot,r] of current) {
            if (r.item) {
                if (key!=='items'||r.value!==id||!['holder','owner'].includes(r.field)) continue;
                values.push({...r,value:r.item+(r.field==='holder'?'（持有）':'（所有）')});
            } else if (r.field===key) values.push(r);
            else continue;
            waiting ||= pending.has(slot);
        }
        const edit=g.personas.get(id)?.edits?.findLast(x=>x.floor<=asOf && x.key===key);
        const locked=typeof edit?.value==='string';
        return {key,label,value:locked?edit.value:values.map(r=>r.value).join('；'),locked,waiting,
            floor:locked?edit.floor:values.length?Math.max(...values.map(v=>v.floor)):null};
    });
    return {entries,history:history.reverse()};
}

// Rebuild only links supported by a stable subject and an unambiguous chronology.
// Old state records keep their original content and identifiers.
export function repairStateLinks(g,{healthOnly=false}={}) {
    const groups=new Map();
    for (const f of g.facts.values()) {
        if (healthOnly && (!injury(f.state) || !g.npcs.has(f.state?.entity) ||
            !f.content?.includes(injury(f.state)[1]))) continue;
        if (!f.state || !(subject(g,f.state.entity,f.messageId) || injury(f.state)) || f.manual || f.authorOriginalContent ||
            g._isFactSourceDeleted(f) || g._isUnnumberedFlashback(f)) continue;
        const key=stateKey(g,f.state,f.messageId);
        if (!key) continue;
        const prev=g.facts.get(f.supersedesFactId);
        if (prev?.state && !prev.manual && !prev.authorOriginalContent && subject(g,prev.state.entity,prev.messageId) &&
            key!==stateKey(g,prev.state,prev.messageId)) {
            if (prev.supersededBy===f.id) prev.supersededBy=null;
            f.supersedesFactId=null;
        }
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(f);
    }
    for (const list of groups.values()) {
        if (list.length<2 || new Set(list.map(f=>f.messageId)).size!==list.length) continue;
        list.sort((a,b)=>g._compareStateChronology(a,b));
        for (let i=1;i<list.length;i++) {
            const before=list[i-1],after=list[i];
            if (!after.supersedesFactId && !before.supersededBy && g._compareStateChronology(after,before)>0 &&
                !after.inferenceTarget && !before.inferenceTarget && !after.isFalseRumor && !before.isFalseRumor) {
                before.supersededBy=after.id;
                after.supersedesFactId=before.id;
            }
        }
    }
}
