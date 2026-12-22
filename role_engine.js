// A profile describes the story at a point in time. It never grants knowledge.
// Generated changes live on their source fact, so edits, deletion and branch
// restoration have the same lifetime as the evidence that established them.
const fields = new Map(Object.entries({
    职业:'role',职务:'role',职位:'role',office:'role',occupation:'role',role:'role',身份:'identity',identity:'identity',
    势力:'affiliation',所属势力:'affiliation',阵营:'affiliation',affiliation:'affiliation',
    外貌:'appearance',外观:'appearance',穿戴:'appearance',服饰:'appearance',衣着:'appearance',outfit:'appearance',appearance:'appearance',能力:'ability',能力变化:'ability',ability:'ability',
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
    const key=part?'health:'+part:sheetSlot(slot(s)||field,clean(s.value),'',field);
    // A single "inventory" field must never retire unrelated possessions.
    if (key==='items'||key==='ability') return JSON.stringify([who,key,clean(s.value)]);
    return who.toLowerCase()+'::'+key;
}

export function personaFact(g,f) {
    if (!g.personas.size || !f) return false;
    const at=f.messageId;
    return Boolean(f.roleChange || f.personaAction || [f.state?.entity,...(f.entities||[])].some(n=>n &&
        (generic.test(n)||subject(g,n,at))));
}

// Only trim an explicit time lead-in. Do not discard a prior speaker, a
// condition, an order or a second subject to make an otherwise invalid quote fit.
const timeLead=/^(?:(?:当日|当天|当晚|翌日|次日|隔天|清晨|午后|下午|傍晚|晚上|夜里|深夜|凌晨|此时|这时|过了一会儿?|稍后|随后|不久后|片刻后|第?[一二三四五六七八九十百两\d]+[天日周年月](?:后)?)(?:清晨|上午|早上|一早|中午|下午|傍晚|晚上)?[，,]\s*)/u;
export const roleClause = quote => clean(quote).replace(timeLead,'');
const office=/接任|卸任|辞去|辞任|就任|出任|担任|现任|升任|被任命为|被提拔为/u;
const outfit=/穿着|身穿|戴着|披着|换上|外套|西装|长袍|衬衫|制服|衣裙|手套|帽子|礼服|靴子|大褂|眼镜|毛衣|短裙|长裙|长裤/u;
export function sheetSlot(field,value,quote='',key='') {
    if (field==='role') return /^(职务|职位|office)$/iu.test(key) || office.test(quote) || /(?:主任|馆长|主管|局长|所长|会长|船长|站长|队长|店长|校长|院长|总裁|负责人)$/u.test(value) ? 'office':'role';
    if (field==='appearance') return /^(穿戴|服饰|衣着|outfit)$/iu.test(key) || outfit.test(value) ||
        ['穿着','身穿','戴着','披着','换上'].some(v=>quote.includes(v+value)) ? 'outfit':'appearance';
    return field;
}
function namedRoleEnd(tail) {
    return tail.match(/^(?:正式|已经|已)?(?:辞去|卸任|辞任|不再担任)(?:了)?([\p{L}\p{N}·]{2,26}?)(?:一职|的职务|职务)?[。！.]?$/u)?.[1];
}

// This predicate is deliberately stricter than identification for display.
// Never allow a claimed model field or an unverified summary to update a card.
export function characterChange(g,f,floor,prose,raw,npcId='') {
    const id=npcId||g.personaIdAtFloor(floor);
    if (!f || f.sourceDeleted || f.isFalseRumor || f.inferenceTarget || f.subtle ||
        f.authorOriginalContent || g._isUnnumberedFlashback(f) || g.isFactSourceDeleted(f)) return;
    const quote=clean(raw?.quote) || (prose.includes(f.content)?f.content:clean(f.anchor));
    if (!quote || quote.length>240 || /[。！？\n].+/u.test(quote)) return;
    const at=prose.indexOf(quote);
    if (at<0 || prose.indexOf(quote,at+1)>=0) return;
    const q=roleClause(quote);
    const before=prose.slice(0,at).split(/[。！？\n]/u).at(-1);
    const rest=/[。！？\n]$/u.test(quote)?'':prose.slice(at+quote.length).split(/[。！\n]/u)[0];
    const sentence=before+quote+rest;
    if (uncertainRoleEvidence(sentence) ||
        /猜测|传闻|建议|请求|命令|下令|假扮|委托|据传|险些|差点|拒绝|未曾|不肯|禁止|当初|昔日|多年前|[「『"<>]/u.test(sentence) ||
        /(?:不|未|没)(?:曾|再|有|会|能)?(?:痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)/u.test(q)) return;
    const s=f.state, injuryLine=q.match(physical);
    const self=npcId ? [g.npcs.get(npcId)?.name] : [...names(g,id),'你'];
    const owners=self.filter(n=>n && q.startsWith(n) && !q.startsWith(n+'们'));
    let field=slot(s), value=clean(s?.value), detail='';
    if (objectFields.has(field) || field==='items') {
        if (/告诉|以为|听到|提及|要求|询问|怀疑|猜想|(?:两|二|三|多|几|另一|第二)(?:把|个|枚|本|件|张|串|只|份)|(?:未|不|没)(?:把|将|交|递|还|归|属于|持有|拥有|转让|放|存|赠)/u.test(sentence)) return;
    }
    if (objectFields.has(field)) {
        const item=clean(s.entity);
        if (!item || subject(g,item,floor) || g.npcs.has(item) || !q.includes(item) || !value) return;
        const person=subject(g,value,floor);
        if (person ? ![...names(g,id),'你'].some(n=>q.includes(n)) : !q.includes(value)) return;
        // Seeing both parties' names in a transfer does not identify the
        // recipient. An ambiguous item or a contradictory target cannot
        // change the inventory, even if the model supplied a state value.
        if (prose.split(/[。！？\n]/u).some(line=>line.includes(item) && /同名|一模一样|两把|另一把|第二把/u.test(line))) return;
        if (field==='holder') {
            const recipients=person ? [...names(g,id),'你'] : [value];
            const transfer=/(?:交还给?|交给|递给|还给|归还给?|借给|转交给?|递到|交到)([^，。！\n]+)/u.exec(q);
            if (transfer && !transfer[1].startsWith(item)) {
                if (!recipients.some(n=>transfer[1].startsWith(n) && /^(?:的?(?:手里|手中|掌心))?$/u.test(transfer[1].slice(n.length)))) return;
            } else if (!recipients.some(n=>q.startsWith(n) && /持有|接过|拿到|保管|带走|取走|收下|收到|领回/u.test(q.slice(n.length)))) return;
        }
        if (field==='owner') {
            const holders=person ? [...names(g,id),'你'] : [value];
            if (!holders.some(n=>['属于','赠予','转让给','归属','物主是','所有者是'].some(v=>q.includes(v+n)) ||
                q.includes(n+'所有') || q.includes(n+'是'+item+'的物主') || q.includes(n+'拥有'+item))) return;
        }
        if (field==='location' && !/(放|存|藏|置|收进|交还|归还)/u.test(q)) return;
        return {item,field,value:person||value,quote,at};
    }
    if (!id || !owners.length) return;
    if (s && (npcId ? s.entity!==owners[0] : subject(g,s.entity,floor)!==id)) return;
    const tail=q.slice(owners[0].length).trim();
    const ended=namedRoleEnd(tail);
    if (ended && (!field || field==='role')) return {id,field:'role',detail:'office',value:ended,ended:true,quote,at};
    if (/^的(?:上司|同事|朋友|同伴|家人|兄弟|姐妹|父亲|母亲)/u.test(tail)) return;
    if (injuryLine && owners.some(n=>[n,n+'的'].includes(q.slice(0,injuryLine.index)))) {
        field='health';
        detail=injuryLine[1];
        value=detail+(/痊愈|康复|愈合/.test(injuryLine[2])?'已':'')+injuryLine[2];
    } else {
        if (!s) {
            // Conservative fallback for pre-2.1 facts with no structured state.
            const office=tail.match(/^(?:已经|已)?(?:正式)?(?:接任|担任|就任|被任命为|升任)(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            const joined=tail.match(/^(?:已经|已)?正式加入(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            if (office || joined) { field=office?'role':'affiliation'; value=(office||joined)[1]; }
        }
        if (injuryLine || !field || !value || value.length>120 || !q.includes(value)) return;
        if (!owners.some(n=>q.indexOf(value)>=n.length) || /(?:说|问|告诉|认为|以为|喊|称为|提到|听到|看见|看到|发现|不再|并不|帮|要求|让|请|为.+治疗)/u.test(q)) return;
        if ((field==='role'||field==='identity') &&
            /(?:不是|不担任|未当选|未接任|拒绝|辞去|卸任|不再|无意|无缘|竞选|误当|提名|候选|考虑|申请|争取|参加|拜访|接见|遇到|遇见|找到|负责任命)/u.test(q)) return;
        if (field==='role' && !/^(?:(?:已经|正式|现已|目前|现任|已|现|刚刚|终于)){0,3}(?:的职业是|的职务是|职位是|就任|出任|担任|接任|成为|升任|是|任职|任教|负责|被聘为|受聘为|被提拔为|被任命为|当选)/u.test(tail)) return;
        if (field==='identity' && !/^(?:已|已经|现|目前|正式){0,2}(?:的身份是|身份为|是|成为|身为)/u.test(tail)) return;
        if (field==='affiliation' && !/^(?:已|已经|正式|现|目前){0,2}(?:加入|归属|隶属于?|属于|效力于|投靠|加盟)/u.test(tail)) return;
        if (field==='appearance' && !/^(?:已|已经|现|目前|正|现在){0,2}(?:的外貌是|的穿着是|的发色是|身穿|留着|留有|长着|有着|拥有|穿着|穿上|戴着|戴上|披着|换上|换了|身着|满头)/u.test(tail)) return;
        if (field==='ability' && !/^(?:(?:正式|已经|已|终于|成功|熟练)){0,3}(?:学会|掌握|获得|习得|觉醒|取得|展示|展现|使用|施展)/u.test(tail)) return;
        if (field==='items') {
            if (/^(?:已|已经|亲手)?(?:归还|交回|交还|丢失|失去|遗失|交出)(?:了)?/u.test(tail)) return {item:value,field:'holder',value:'',releasedBy:id,quote,at};
            if (!/^(?:已|已经|亲手|正式)?(?:取得|获得|拿到|收到|接过|持有|保管|领取|收下|拾起|取走|领回)/u.test(tail)) return;
        }
        if (field==='items'||field==='ability') detail=value;
        if (field==='role'||field==='appearance') detail=sheetSlot(field,value,quote,s?.field);
    }
    if (!Object.hasOwn(labels,field)) return;
    return {id,field,detail,value,quote,at};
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
        const c=id && characterChange(g,f,floor,prose,row);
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

export function asItemHolder(change) {
    return change?.field==='items'
        ? {...change,field:'holder',item:change.value,value:change.id,detail:''}
        : change;
}

export function readProfile(g,id,asOf=Infinity) {
    const current=new Map(), history=[], pending=new Set(), previousBySlot=new Map();
    const candidates=[];
    for (const f of g.facts.values()) {
        let c=f.roleChange;
        if (!c && f.sheetProof && kind(f.state)==='items' && g.npcs.has(f.state.entity) &&
            !f.isSecret && !f.manual && !f.authorRevoked?.length) {
            // An NPC taking this item can also end the user's possession.
            // Do not mark the underlying event as a Persona fact.
            c=asItemHolder(characterChange(g,f,f.messageId,f.sheetProof,{quote:f.sheetProof},f.state.entity));
            if (c) c={...c,id:undefined};
        }
        if (!c || (c.id!==id && !c.item) || f.messageId>asOf || g.isFactSourceDeleted(f) || f.authorOriginalContent ||
            typeof c.value!=='string' || typeof c.quote!=='string' || (c.id && c.id!==g.personaIdAtFloor(f.messageId))) continue;
        candidates.push(c===f.roleChange ? f : {...f,roleChange:c});
    }
    candidates.sort((a,b)=>g._compareStoryTimes(a,b)||a.messageId-b.messageId||
        a.roleChange.at-b.roleChange.at||a.orderIndex-b.orderIndex);
    for (const f of candidates) {
        // Older producers describe inventory on the person, newer ones on
        // the object. Compare both under the same holder slot, never owner.
        const c=asItemHolder(f.roleChange);
        const slot = ['role','appearance'].includes(c.field) ? c.detail||sheetSlot(c.field,c.value,c.quote) : c.detail||c.item||'';
        const key=JSON.stringify([c.field,slot]);
        const r={...c,floor:f.messageId,ref:f.shortId||f.id};
        const previous=current.get(key);
        if (c.ended) {
            // Only end the named appointment. A departure from a different
            // post must not clear the current occupation.
            const ended=[...current].find(([k,row])=>row.field===c.field && row.value===c.value);
            if (ended) { current.delete(ended[0]); pending.delete(ended[0]); history.push(r); }
            continue;
        }
        if (c.releasedBy && previous?.value!==c.releasedBy) continue;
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
