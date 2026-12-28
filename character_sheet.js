// Author-only projection. The same fact may move an item, establish an
// occupation or show a skill. None of these rows creates a grant or an ability.
import { isDisguise } from './character_identity.js';
import { characterChange, roleClause, sheetSlot, asItemHolder } from './role_engine.js';

const labels = {
    identity:'身份', role:'职业', office:'职务', affiliation:'所属势力',
    appearance:'外貌', outfit:'穿戴', whereabouts:'当前所在地', mood:'当下情绪',
    health:'伤势与健康', status:'当前处境',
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
const families={role:['role','office'],appearance:['appearance','outfit'],status:['status','mood','whereabouts'],items:['holder']};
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

function splitAppearanceParts(rawValue, quote, stateField) {
    const cleanVal = String(rawValue || '').trim();
    if (!cleanVal) return [];
    const clauses = cleanVal.split(/[；;，,]/u).map(s => s.trim()).filter(Boolean);
    if (clauses.length <= 1) {
        return [{ field: sheetSlot('appearance', cleanVal, quote, stateField), value: cleanVal }];
    }
    const look = [];
    const worn = [];
    for (const clause of clauses) {
        const slot = sheetSlot('appearance', clause, quote, stateField);
        if (slot === 'outfit') worn.push(clause);
        else look.push(clause);
    }
    if (look.length && worn.length) {
        return [
            { field: 'appearance', value: look.join('，') },
            { field: 'outfit', value: worn.join('，') }
        ];
    }
    return [{ field: worn.length ? 'outfit' : 'appearance', value: cleanVal }];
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
            for (const entry of splitAppearanceParts(r.value, quote, source?.state?.field)) {
                out.push({ field: entry.field, value: entry.value, detail: '', floor: r.floor, source: r.source, timestamp: source?.timestamp, quote });
            }
            continue;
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
        rows.push({...c,field:(c.field==='role'||c.field==='appearance'||(c.field==='status'&&c.detail))?c.detail:c.field,floor:f.messageId,timestamp:f.timestamp});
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

function latestPresentSceneLocation(graph, id, maxFloor = Infinity) {
    if (!graph?.events?.size || !id) return null;
    let best = null;
    for (const ev of graph.events.values()) {
        if (!ev || graph.isEventSourceDeleted?.(ev)) continue;
        const floor = Number.isInteger(ev.messageId) ? ev.messageId : -1;
        if (floor < 0 || floor > maxFloor) continue;
        const loc = typeof ev.location === 'string' ? ev.location.trim() : '';
        if (!loc || loc.length < 2 || loc.length > 48) continue;
        const present = (Array.isArray(ev.participants) && ev.participants.includes(id)) ||
            Boolean(graph.messagePresence?.get(floor)?.has(id));
        if (!present) continue;
        // Skip secret-only events where the character had no non-secret visibility, avoiding metadata leaks.
        const evFacts = [...(graph.facts?.values() || [])].filter(f => f.eventId === ev.id && !graph.isFactSourceDeleted?.(f));
        if (evFacts.length && evFacts.every(f => f.isSecret)) continue;
        const storyTime = typeof graph.normalizeStoryTime === 'function' ? graph.normalizeStoryTime(ev.timestamp) : (ev.timestamp || '');
        const cand = { value: loc, floor, storyTime, timestamp: ev.timestamp || '', source: 'scene', quote: '' };
        if (!best || (graph._compareStoryTimes?.(cand, best) || 0) > 0 || (cand.floor > best.floor)) {
            best = cand;
        }
    }
    return best;
}

// Unified Role State & Continuity Engine: strictly separates stable traits from
// dynamic state with full provenance (floor, storyTime, quote, source, previousValue).
export function characterContinuityState(graph, id, maxFloor = Infinity) {
    const resolved = graph.npcs?.has(id) ? id : (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(id) : id);
    const targetId = resolved || id;
    const base = Number.isFinite(maxFloor) ? graph.getNpcProfileAtFloor(targetId, maxFloor) : graph.getNpcProfile(targetId);
    const npcObj = targetId ? graph.npcs?.get(targetId) : null;
    const validNpc = Boolean(targetId && npcObj && !graph.findExcludedNpc?.(targetId));
    const locks = new Set(base.protectedFields || []);

    const rawRows = validNpc ? profileRows(graph, targetId, maxFloor) : [];
    if (validNpc) {
        for (const f of graph.facts.values()) {
            if (f.messageId > maxFloor) continue;
            const itemOnPersona = f.roleChange?.field === 'items' && !blocked(graph, f);
            const proof = f.sheetProof || (f.roleChange?.item && f.roleChange.quote);
            if (!itemOnPersona && !proof) continue;
            const c = asItemHolder(itemOnPersona ? f.roleChange : sheetEvidence(graph, f, proof, proof));
            if (!c || (!c.item && c.id !== targetId) || locks.has(fieldFor(c.field))) continue;
            rawRows.push({
                ...c,
                field: (c.field === 'role' || c.field === 'appearance' || (c.field === 'status' && c.detail)) ? c.detail : c.field,
                floor: f.messageId,
                timestamp: f.timestamp,
                source: 'story'
            });
        }
    }
    rawRows.sort((a, b) => (graph._compareStoryTimes?.(a, b) || 0) || ((a.floor ?? -1) - (b.floor ?? -1)));

    const slots = new Map();
    const transitions = [];
    for (const r of rawRows) {
        if (r.reset) {
            for (const [k, prev] of slots) if (fieldFor(prev.field) === r.reset) slots.delete(k);
            continue;
        }
        if (locks.has(fieldFor(r.field)) && r.source !== 'manual') continue;
        const key = r.field + '/' + (r.item || (r.field === 'health' || r.field === 'ability' ? r.detail : ''));
        const prev = slots.get(key);
        if (r.ended) {
            for (const [k, p] of slots) {
                if (['role', 'office'].includes(p.field) && p.value === r.value) {
                    transitions.push({
                        field: p.field,
                        label: labels[p.field] || p.field,
                        previousValue: p.value,
                        value: '已卸任',
                        floor: r.floor ?? null,
                        storyTime: typeof graph.normalizeStoryTime === 'function' ? graph.normalizeStoryTime(r.timestamp) : '',
                        source: r.source || 'story',
                        quote: r.quote || ''
                    });
                    slots.delete(k);
                }
            }
            continue;
        }
        if (r.releasedBy && prev?.value !== r.releasedBy) continue;
        if (r.item && r.field === 'holder' && prev?.value !== r.value) slots.delete('location/' + r.item);
        if (prev?.value === r.value && (prev.quote || !r.quote)) continue;
        const storyTime = typeof graph.normalizeStoryTime === 'function' ? graph.normalizeStoryTime(r.timestamp) : (r.timestamp || '');
        const entry = {
            ...r,
            storyTime,
            previousValue: prev && prev.value && prev.value !== r.value ? prev.value : ''
        };
        slots.set(key, entry);
        if (!r.item && Object.hasOwn(labels, r.field)) {
            transitions.push({
                field: r.field,
                label: labels[r.field],
                previousValue: entry.previousValue,
                value: r.value,
                floor: r.floor ?? null,
                storyTime,
                source: r.source || (r.setting ? 'lorebook' : 'story'),
                quote: r.quote || ''
            });
        }
    }

    const byKind = kind => [...slots.values()].filter(r => r.field === kind);
    const makeSlot = (field, fallbackVal = '', locked = false) => {
        if (locked) {
            return fallbackVal
                ? { value: fallbackVal, floor: base.updatedAtMsg, storyTime: '', source: 'manual', quote: '', previousValue: '', locked: true }
                : null;
        }
        const list = byKind(field);
        if (!list.length) {
            return fallbackVal
                ? { value: fallbackVal, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' }
                : null;
        }
        const latest = list.reduce((a, b) => ((b.floor ?? -1) >= (a.floor ?? -1) ? b : a));
        return {
            value: list.map(r => r.value).join('；'),
            floor: latest.floor ?? null,
            storyTime: latest.storyTime || '',
            source: latest.source || '',
            quote: latest.quote || '',
            previousValue: latest.previousValue || ''
        };
    };

    const identitySlot = makeSlot('identity', base.identity, locks.has('identity'));
    const affiliationSlot = makeSlot('affiliation', base.affiliation, locks.has('affiliation'));
    let roleSlot = locks.has('role') ? makeSlot('role', base.role, true) : makeSlot('role', '');
    let officeSlot = locks.has('role') ? null : makeSlot('office', '');
    if (!locks.has('role') && !roleSlot && !officeSlot && base.role) {
        roleSlot = { value: base.role, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' };
    }
    if (roleSlot && identitySlot && roleSlot.value === identitySlot.value) roleSlot = null;
    if (officeSlot && ((identitySlot && officeSlot.value === identitySlot.value) || (roleSlot && officeSlot.value === roleSlot.value))) {
        officeSlot = null;
    }

    let appearanceSlot = makeSlot('appearance', '');
    const outfitSlot = makeSlot('outfit', '');
    if (!appearanceSlot && !outfitSlot && base.appearance) {
        appearanceSlot = { value: base.appearance, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' };
    }

    const explicitLocSlot = makeSlot('whereabouts', '');
    const sceneLoc = validNpc ? latestPresentSceneLocation(graph, targetId, maxFloor) : null;
    let locationSlot = null;
    if (explicitLocSlot && (!sceneLoc || (explicitLocSlot.floor ?? -1) >= sceneLoc.floor)) {
        locationSlot = { ...explicitLocSlot, locationSource: 'explicit' };
    } else if (sceneLoc) {
        locationSlot = {
            ...sceneLoc,
            previousValue: explicitLocSlot && explicitLocSlot.value !== sceneLoc.value ? explicitLocSlot.value : '',
            locationSource: 'scene'
        };
    }

    const moodSlot = makeSlot('mood', '');
    const healthOverridden = locks.has('health');
    const healthSlot = makeSlot('health', base.health, healthOverridden);
    const injuries = byKind('health').map(r => ({
        part: r.detail || injuryPart(r.value) || '',
        value: r.value,
        floor: r.floor ?? null,
        storyTime: r.storyTime || '',
        quote: r.quote || '',
        previousValue: r.previousValue || ''
    }));
    const healthVal = healthSlot?.value || '';
    const healthParts = new Set(healthVal.split(/[；;]/u).map(injuryPart).filter(Boolean));
    const rawStatusSlot = makeSlot('status', base.status, locks.has('status'));
    const cleanStatusVal = (rawStatusSlot?.value || '').split(/[；;]/u).filter(v => {
        const part = injuryPart(v);
        return v &&
            !(healthVal && healthVal.includes(v)) &&
            !(part && (healthOverridden || healthParts.has(part))) &&
            !(moodSlot?.value && moodSlot.value === v) &&
            !(locationSlot?.value && locationSlot.value === v);
    }).join('；');
    const statusSlot = cleanStatusVal ? { ...rawStatusSlot, value: cleanStatusVal } : null;

    const abilityChanges = byKind('ability').map(r => ({
        value: r.value,
        floor: r.floor ?? null,
        storyTime: r.storyTime || '',
        source: r.source || 'story',
        quote: r.quote || ''
    }));

    const itemMap = new Map();
    for (const r of slots.values()) {
        if (!r.item) continue;
        if (r.field === 'location') {
            if (!['owner', 'holder'].some(k => slots.get(k + '/' + r.item)?.value === targetId)) continue;
        } else if (r.value !== targetId) {
            continue;
        }
        const entry = itemMap.get(r.item) || { name: r.item, held: false, owned: false, location: '', floor: r.floor ?? null, quote: r.quote || '' };
        if (r.field === 'holder') entry.held = true;
        if (r.field === 'owner') entry.owned = true;
        if (r.field === 'location') entry.location = r.value;
        if ((r.floor ?? -1) >= (entry.floor ?? -1)) {
            entry.floor = r.floor ?? entry.floor;
            if (r.quote) entry.quote = r.quote;
        }
        itemMap.set(r.item, entry);
    }

    const relMap = validNpc && typeof graph.getNpcRelationsAtFloor === 'function'
        ? graph.getNpcRelationsAtFloor(targetId, maxFloor, false) || {}
        : {};
    const relations = Object.entries(relMap)
        .filter(([t, r]) => t && !t.startsWith('@user:') && r && (r.kind || r.stance || r.trust || r.note || r.addressAs))
        .map(([target, r]) => ({
            target,
            kind: r.kind || '',
            stance: r.stance || '',
            trust: r.trust || '',
            addressAs: r.addressAs || '',
            polarity: r.polarity || 'neutral',
            note: r.note || '',
            floor: Number.isInteger(r.updatedAtMsg) ? r.updatedAtMsg : null
        }))
        .sort((a, b) => (b.floor ?? -1) - (a.floor ?? -1));

    return {
        npcId: targetId || '',
        asOfFloor: Number.isFinite(maxFloor) ? maxFloor : null,
        stable: {
            identity: identitySlot,
            appearance: appearanceSlot,
            role: roleSlot,
            affiliation: affiliationSlot,
            publicTraits: base.publicTraits ? { value: base.publicTraits, floor: base.updatedAtMsg, source: base.source || '' } : null,
            privateTraits: base.privateTraits ? { value: base.privateTraits, floor: base.updatedAtMsg, source: base.source || '' } : null,
            baseAbilities: Array.isArray(npcObj?.abilities) ? [...npcObj.abilities] : []
        },
        dynamic: {
            location: locationSlot,
            outfit: outfitSlot,
            mood: moodSlot,
            office: officeSlot,
            status: statusSlot,
            health: healthSlot,
            injuries,
            abilityChanges,
            heldItems: [...itemMap.values()],
            relations
        },
        transitions: transitions.slice(-24),
        protectedFields: base.protectedFields || []
    };
}

// Single source of truth shared between UI profile projection and LLM prompt
// injection. Preserves stable traits (appearance, role) alongside current
// dynamic state (outfit, office, mood, location, per-part injuries, status)
// at any floor, while never projecting inventory items into prompt profiles.
export function effectiveProfileProjection(graph, id, maxFloor = Infinity) {
    const state = characterContinuityState(graph, id, maxFloor);
    return {
        identity: state.stable.identity?.value || '',
        affiliation: state.stable.affiliation?.value || '',
        role: state.stable.role?.value || '',
        office: state.dynamic.office?.value || '',
        appearance: state.stable.appearance?.value || '',
        outfit: state.dynamic.outfit?.value || '',
        location: state.dynamic.location?.value || '',
        locationSource: state.dynamic.location?.locationSource || '',
        mood: state.dynamic.mood?.value || '',
        health: state.dynamic.health?.value || '',
        status: state.dynamic.status?.value || '',
        abilityChanges: state.dynamic.abilityChanges.map(a => a.value),
        publicTraits: state.stable.publicTraits?.value || '',
        privateTraits: state.stable.privateTraits?.value || '',
        protectedFields: state.protectedFields,
        continuity: state
    };
}
