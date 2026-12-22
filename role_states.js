// Subjective, private intentions. A change is a new dated record; it is never
// a fact, a grant, or a source for another person's inference.
import { outcomeKey, questionKey, settleTopics } from './role_state_outcomes.js';

const kinds = Object.freeze({
    goal: ['当前目标', 30, /^(?:决定|想要|想去|打算|要|的目标是)/u],
    motivation: ['长期动机', 120, /^(?:一直想|始终想|立志|决心|为的是|的动机是)/u],
    concern: ['顾虑', 16, /^(?:担心|顾虑|忧虑|害怕|怕|仍担心)/u],
    question: ['未解疑点', 48, /^(?:怀疑|疑惑|纳闷|想知道|不确定|仍在怀疑|仍怀疑|猜测|猜想|以为|相信|认为|认定|猜)/u],
    intent: ['行动意图', 6, /^(?:准备|计划|打算|想去|正要|决定|拟)/u],
    concealment: ['隐瞒事项', 24, /^(?:隐瞒了?|瞒着|不愿透露|不想透露|决定隐瞒|打算隐瞒|决定保密)/u],
    emotion: ['情绪余波', 6, /^(?:感到|觉得|依然|仍然|仍对|还在|心中|有些|心里|很(?=生气|紧张|高兴|难过|愤怒|开心|害怕|不安))/u],
    principle: ['原则与底线', 0, null],
    // The author can track a gap, but even naming it could leak the answer.
    blindspot: ['认知盲区', 0, null]
});
const validNumber = n => Number.isSafeInteger(n) && n >= 0;
const validText = value => typeof value === 'string' && value.trim() &&
    value.length <= 120 && !/[<>{}\r\n\u0000-\u001f\u2028\u2029]/u.test(value);
const lasting = new Set(['goal','motivation','question','concealment','principle']);
const predicates = new Map(Object.entries(kinds).filter(([,v])=>v[2]).map(([k,v])=>[k,new RegExp(v[2].source.slice(1),'u')]));

function subject(row) {
    const clause=row.content.split(/[，,]/u).at(-1).replace(/[。！!.]$/u,'').trim();
    const predicate=predicates.get(row.kind);
    const match=predicate && clause.match(predicate);
    return match ? clause.slice(match.index+match[0].length).trim() : row.content;
}

// Keep legacy author-edited slots and transient reactions revision-based.
// The automatic topic comes from literal evidence, never from a model key.
function slotKey(row) {
    if (row.separate || (row.source==='story' && (lasting.has(row.kind) || row.kind==='concern'))) {
        const title = row.kind==='question' ? questionKey(subject(row)) : subject(row);
        return row.kind + '/' + (title || row.content);
    }
    return row.kind;
}
const compare = (a,b) => a.floor - b.floor || Number(a.source === 'manual') - Number(b.source === 'manual') ||
    a.segment - b.segment;

// Whitelist fields so neither imported records nor model delta fields can
// specify a different owner's permissions, arbitrary tags, or state methods.
function parse(row) {
    if (!row || typeof row.kind !== 'string' || !Object.hasOwn(kinds, row.kind) ||
        !validNumber(row.floor) || !validNumber(row.segment) || !validNumber(row.ttl) || row.ttl > 9999 ||
        typeof row.npcId !== 'string' || !row.npcId || !['story', 'manual'].includes(row.source) ||
        !validText(row.content)) return null;
    const {npcId,kind,floor,segment,ttl,source,content} = row;
    if (source === 'story' && (kind === 'blindspot' || !row.eventId || typeof row.eventId !== 'string' ||
        row.resolved || ttl !== kinds[kind][1])) return null;
    return {npcId,kind,content: content.trim(),floor,segment,ttl,source,
        ...(source === 'story' && {eventId:row.eventId}),
        ...(source === 'manual' && row.separate === true && {separate:true}),
        ...(row.resolved === true && {resolved:true})};
}

export function readRoleStates(rows) {
    return Array.isArray(rows) ? rows.map(parse).filter(Boolean).sort(compare) : [];
}

export function importRoleStates(graph, rows) {
    const added = readRoleStates(rows).filter(r => graph.npcs.has(r.npcId));
    if (!added.length) return 0;
    const key = r => JSON.stringify([r.npcId,slotKey(r),r.floor,r.segment,r.source,
        r.source==='story' ? r.content : null]);
    // Never overwrite a local edit when a user merges another backup.
    const occupied = new Set(graph.roleStates.map(key));
    const next = added.filter(r => {
        const id=key(r);
        if (occupied.has(id)) return false;
        occupied.add(id);
        return true;
    });
    if (next.length) {
        graph.roleStates = graph.roleStates.concat(next).sort(compare);
        graph.graphVersion++;
    }
    return next.length;
}

function validSource(graph, row) {
    if (row.source === 'manual') return true;
    const event = graph.events.get(row.eventId);
    return event?.messageId === row.floor && !event.sourceDeleted && !event.backfill?.book && !graph.isEventSourceDeleted(event) &&
        event.participants?.includes(row.npcId);
}

export function roleStatesAt(graph, npcId, floor, withHistory = false) {
    if (!graph.roleStates.length || !graph.npcs.has(npcId)) return [];
    if (!Number.isFinite(floor)) {
        floor = Math.max(graph.timeAnchor?.currentFloor ?? 0, graph.roleStates.at(-1).floor);
        for (const ev of graph.events.values()) {
            if (validNumber(ev.messageId) && ev.messageId > floor) floor = ev.messageId;
        }
    }
    const slots = new Map();
    for (const row of graph.roleStates) {
        if (row.floor > floor || row.npcId !== npcId || !validSource(graph, row)) continue;
        const key=slotKey(row);
        let prev=slots.get(key);
        // A pre-v3 author correction addressed a whole kind. Preserve that
        // scope even when several automatic topics are restored from disk.
        if (row.source==='manual' && !row.separate && !(row.resolved && prev?.content===row.content)) {
            for (const [other,prior] of slots) {
                if (prior.kind!==row.kind || key===other) continue;
                if (!prev || compare(prior,prev)>0) prev=prior;
                slots.delete(other);
            }
        }
        const end=row.ttl ? row.floor+row.ttl : null;
        // For persistent story topics the old TTL is the end of recency,
        // not evidence that a character has achieved a goal or got an answer.
        const persistent=row.source==='story' && lasting.has(row.kind);
        const status=row.resolved ? 'resolved' : (!persistent && end!=null && floor>=end) ? 'expired' : 'active';
        // Keep the displayed revision in the command, so a stale button
        // cannot close the next occurrence of a previously resolved topic.
        const topicKey=JSON.stringify([row.kind,row.content,row.floor,row.segment,row.source,row.eventId]);
        const current={ ...row, status, label:kinds[row.kind][0], expiresAt:end, persistent, topicKey };
        if (withHistory) {
            current.history=prev?.history || [];
            if (prev) {
                const {history,...old}=prev;
                current.history.push(old);
            }
        }
        slots.set(key,current);
    }
    const pending=[];
    for (const row of slots.values()) {
        let until=Infinity;
        const versions=row.history ? [row,...row.history.slice().reverse()] : [row];
        for (const state of versions) {
            if (state.persistent) pending.push({key:outcomeKey(state.kind,subject(state)),state,until});
            until=state.floor;
        }
    }
    settleTopics(graph,npcId,floor,pending);
    return [...slots.values()].sort((a,b) => b.floor - a.floor || b.segment - a.segment);
}

function commit(graph, row) {
    if (!row || !graph.npcs.has(row.npcId)) return false;
    if (row.source==='story') {
        const key=slotKey(row);
        const prior=roleStatesAt(graph,row.npcId,row.floor);
        if (prior.some(x=>x.kind===row.kind && x.source==='manual' &&
            (!x.separate || slotKey(x)===key) && (x.status==='active'||x.floor===row.floor))) return false;
        // Repetition is not a refresh. A new, independently evidenced goal
        // after a verified end can start another revision of that topic.
        if (prior.some(x=>x.content===row.content && x.kind===row.kind && x.status==='active')) return false;
    }
    graph.roleStates.push(row);
    if (graph.roleStates.length > 1 && compare(graph.roleStates.at(-2), row) > 0) graph.roleStates.sort(compare);
    graph.graphVersion++;
    return true;
}

export function setRoleState(graph, npcId, patch, floor) {
    if (typeof patch?.kind !== 'string' || !Object.hasOwn(kinds,patch.kind) || !validNumber(floor)) return false;
    const kind = patch.kind;
    const resolved = patch.action === 'resolve';
    const slots = roleStatesAt(graph,npcId,floor).filter(s=>s.kind===kind);
    const matches=resolved ? slots.filter(x=>x.status==='active' && (!patch.topicKey||x.topicKey===patch.topicKey)) : [];
    if (resolved && matches.length!==1) return false;
    const current=matches[0];
    const content = resolved ? current.content : patch.content;
    const ttl = resolved ? 0 : patch.ttl ?? kinds[kind][1];
    const separate = resolved ? slotKey(current)!==kind : patch.separate===true;
    // Preserve order when saving and closing several topics on the same floor.
    const segment=slots.reduce((seq,x)=>x.floor===floor && x.source==='manual' ? Math.max(seq,x.segment+1) : seq,0);
    return commit(graph, parse({npcId,kind,content,floor,segment,ttl,source:'manual',resolved,separate}));
}

const unsafe = /不知道|毫不知|不知情|并不知|不晓得|浑然不觉|殊不知|没意识到|其实|实际上|真相是|却没|丝毫没|暗地里|误以为|误认为|并非|如果|假如|假装|假设|倘若|仿佛|本以为|原以为|据说|听说|回忆|记得|梦见|几年前|曾经|要是|[？?；;：:“”「」『』‘’"（）()<>]/u;
const gesture = /^(?:轻轻|默默|悄悄|暗自|缓缓|终于)?(?:咬了咬牙|咬紧牙关|攥紧拳头|握紧拳头|握了握拳|握紧双拳|皱了皱眉|皱起眉头|抿了抿唇|闭上眼睛|点了点头|摇了摇头|停住脚步|沉默片刻|叹了口气|深吸一口气|深吸了一口气|转过身|转身|低下头|抬起头|想了想|犹豫片刻|犹豫了一下|沉思片刻|顿了顿|笑了笑)(?:后|之后)?$/u;
const timeIntro = /^(?:这时|此时|此刻|随后|临走前|片刻后|当晚|翌日|第二天|当天|回到[\p{L}]{2,10}后)$/u;
function acceptsState(graph,npcId,name,kind,sentence,previous) {
    if (!validText(sentence)) return false;
    if (kind==='principle') return principleClaim(sentence,name);
    if (unsafe.test(sentence)) return false;
    const clauses=sentence.split(/[，,]/u);
    if (clauses.length>2) return false;
    let main=clauses.at(-1).trim();
    if (clauses.length===2 && !timeIntro.test(clauses[0].trim())) {
        if (!clauses[0].startsWith(name) || !gesture.test(clauses[0].slice(name.length).trim())) return false;
    } else if (main.startsWith(name)) {
        main=main.slice(name.length).trimStart();
    } else if (/^[他她]/u.test(main)) {
        // A unique named subject in the immediately preceding sentence
        // only. Don't scan across a paragraph, speaker or an intervening name.
        if (!previous?.startsWith(name) || previous.length>140 || unsafe.test(previous) ||
            previous.slice(name.length).trim().startsWith('的') ||
            /[他她它我你，,、]|有人|旁人|同伴|路人|对方|陌生人|另一|身旁|身边|男孩|女孩|男子|女子|与|和|跟|告诉|遇见|看见|喊|说|问|叫|向.+走/u.test(previous.slice(name.length))) return false;
        for (const persona of graph.personas.values()) {
            if ([persona.name,...(persona.aliases||[])].some(n=>n&&previous.includes(n))) return false;
        }
        for (const [id,npc] of graph.npcs) {
            if (id!==npcId && [id,npc.name,...(npc.aliases||[])].some(n=>n&&previous.includes(n))) return false;
        }
        main=main.slice(1).trimStart();
    } else return false;
    const predicate=kinds[kind][2];
    const claim=main.match(predicate);
    return !!claim && main.slice(claim[0].length).replace(/[。？！!.]$/u,'').trim().length>=2;
}

// Only use one literal sentence of the selected scene, with an optional
// preceding sentence solely for resolving its subject. No model-controlled
// expiry, reference to a fact or transition to a resolved state is accepted.
export function addStoryStates(graph, changes, eventId, segment, sentences) {
    const event=graph.events.get(eventId);
    if (!event || event.backfill?.book || !Array.isArray(changes) || !Array.isArray(event.participants)) return 0;
    const lines=Array.from(sentences);
    const context=i=>lines[i-1]==='' ? lines[i-2] : lines[i-1];
    const used=new Set();
    let count=0;
    for (const patch of changes.slice(0,16)) {
        if (typeof patch?.npcId!=='string' || typeof patch.kind!=='string' ||
            !Object.hasOwn(kinds,patch.kind) || patch.kind==='blindspot' || !validText(patch.content) ||
            (patch.action && patch.action!=='set')) continue;
        const name=patch.npcId.trim();
        const npcId=graph.resolveNpcId(name,{contextNpcs:event.participants});
        if (!name || !event.participants.includes(npcId)) continue;
        const raw=patch.content.trim();
        const matches=[];
        for (let i=0;i<lines.length;i++) {
            if (raw===lines[i] || (/^[他她]/u.test(lines[i]) && context(i) && raw===context(i)+lines[i])) matches.push(i);
        }
        if (matches.length!==1) continue;
        const i=matches[0], content=lines[i];
        if (used.has(i) || !acceptsState(graph,npcId,name,patch.kind,content,context(i))) continue;
        if (commit(graph,parse({npcId,kind:patch.kind,content,ttl:kinds[patch.kind][1],
            floor:event.messageId,segment,source:'story',eventId}))) {
            used.add(i);
            count++;
        }
    }
    return count;
}

export function selectRoleStates(graph, npcId, context, tokenize) {
    const cut = context?.currentMsgId;
    const candidates = roleStatesAt(graph, npcId, cut);
    if (!candidates.length) return [];
    const text = [context?.queryText,context?.currentLocation,...(context?.presentNpcs || [])].filter(Boolean).join(' ').toLowerCase();
    const owner = graph.npcs.get(npcId);
    const ignore = new Set([npcId, owner?.name,...(owner?.aliases || [])].filter(s => typeof s === 'string').map(s => s.toLowerCase()));
    const matches = [];
    for (const item of candidates) {
        if (item.status !== 'active' || item.kind === 'blindspot' || item.kind === 'principle') continue;
        const age = Number.isFinite(cut) ? cut - item.floor : Infinity;
        const muted=item.persistent && cut>=item.expiresAt;
        const focus=muted ? String(context?.queryText || '').toLowerCase() : text;
        const terms=item.source==='story' ? subject(item) : item.content;
        const hits=[...tokenize(terms)].filter(t=>t.length>1 && !ignore.has(t) && focus.includes(t)).length;
        const immediate = age <= 2 && ['emotion','intent'].includes(item.kind);
        if (!hits && !immediate) continue;
        matches.push({...item, weight:hits + (immediate ? 1 : 0) - (muted ? 0.25 : 0)});
    }
    return matches.sort((a,b)=>b.weight-a.weight || b.floor-a.floor).slice(0,2).map(row =>
        '【本人心境 · ' + row.label + ' · 第' + row.floor + '楼】' + row.content);
}

// Only an explicit maxim or a clearly attributed declaration can be shown
// as a principle. An observation of behaviour is not a character trait.
function principleClaim(sentence,name) {
    if (!sentence.startsWith(name)) return false;
    const tail=sentence.slice(name.length).trim();
    const said=tail.match(/^(?:说|说道|强调|表示|声明|发誓)[：:]?(?:“(我[^。！？!“”「」『』\n]+)[。！!]?”|「(我[^。！？!“”「」『』\n]+)[。！!]?」|‘(我[^。！？!“”「」『』\n]+)[。！!]?’)[。！!]?$/u);
    const claim=said ? (said[1]||said[2]||said[3]).slice(1) : tail.replace(/[。！!]$/u,'');
    if (unsafe.test(claim) || /[，,。！!]|谎称|佯称|撒谎|被迫|违心|听闻|玩笑|发誓说|明天|今天|这次|这回|大概|也许|或许|似乎|竟然|可能|尚未/u.test(claim)) return false;
    if (/^的(?:底线|信条|原则)(?:是|就是|在于).{2,60}$/u.test(claim)) return true;
    const pledge=claim.match(/^(?:一向|始终|一直)?(?:绝不|绝对不|决不|永远不|永不|坚决不|宁死不)(?:会|肯|再)?(.{2,50})$/u);
    return !!pledge && !/^(?:会|能|是|知道|相信|认为|想到|料到|发现|想过|承认自己|忘记|觉得|明白|怀疑|以为|可能|认识|听见|看到|理解|注意|在|有|让他知道)/u.test(pledge[1]);
}

// Author-only, based on literal feelings in at least two recent scenes.
// Never infer a personality, add a fact or put the aggregate in the prompt.
const tones=[
    /紧张|不安|焦虑|焦急|焦躁|担忧|害怕|恐惧|慌张|恐慌/u,
    /高兴|欣喜|开心|喜悦|兴奋|愉快|愉悦/u,
    /难过|悲伤|伤心|悲痛|低落|沮丧|失落|忧伤/u,
    /愤怒|生气|恼火|气愤|恼怒/u,
    /安心|平静|安定|放松|轻松/u
];
function recentTone(state,floor) {
    const recent=new Map();
    for (const row of [state,...(state.history||[]).slice().reverse()]) {
        if (row.source!=='story' || row.status!=='active' || floor-row.floor>=6) break;
        if (recent.has(row.floor)) continue;
        const feeling=subject(row).replace(/^(?:很|非常|十分|极为|有些|有点|有一点|一阵|些许|一丝|一股|深深的|异常|格外|更加|依旧|感到){0,3}/u,'');
        const index=tones.findIndex(re=>re.test(feeling));
        if (index===-1 || feeling.match(tones[index])[0]!==feeling || (recent.size && index!==recent.get(state.floor).index)) break;
        recent.set(row.floor,{index,feeling});
    }
    if (recent.size<2) return null;
    const text=[...new Set([...recent.values()].map(r=>r.feeling))].join('、');
    return {label:'情绪基调',value:text+' · 近 6 楼有 '+recent.size+' 楼提及',floor:state.floor,quote:state.content};
}

export function characterDisposition(graph,npcId,floor=Infinity) {
    if (!graph.npcs.has(npcId) || graph.excludedNpcs.has(npcId)) return [];
    const entries=[];
    for (const row of roleStatesAt(graph,npcId,floor,true)) {
        if (row.status!=='active') continue;
        if (row.kind==='emotion' && row.source==='story') {
            const tone=recentTone(row,Number.isFinite(floor)?floor:row.floor);
            if (tone) entries.push(tone);
        } else if (row.kind==='principle') {
            const quote=row.source==='story'?row.content:'';
            const self=quote && /[“「‘]/u.test(quote);
            entries.push({label:'原则',value:(self?'自述 · ':'')+row.content,floor:row.floor,quote});
        }
    }
    return entries;
}
