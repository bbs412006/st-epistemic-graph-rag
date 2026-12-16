// Subjective, private intentions. A change is a new dated record; it is never
// a fact, a grant, or a source for another person's inference.
const kinds = Object.freeze({
    goal: ['当前目标', 30, /^(?:决定|想要|想去|打算|要|的目标是)/u],
    motivation: ['长期动机', 120, /^(?:一直想|始终想|立志|决心|为的是|的动机是)/u],
    concern: ['顾虑', 16, /^(?:担心|顾虑|忧虑|害怕|怕|仍担心)/u],
    question: ['未解疑点', 48, /^(?:怀疑|疑惑|纳闷|想知道|不确定|仍在怀疑)/u],
    intent: ['行动意图', 6, /^(?:准备|计划|打算|想去|正要|决定|拟)/u],
    concealment: ['隐瞒事项', 24, /^(?:隐瞒|瞒着|不愿透露|不想透露|决定隐瞒|打算隐瞒|决定保密)/u],
    emotion: ['情绪余波', 6, /^(?:感到|觉得|依然|仍然|仍对|还在|心中|有些|心里|很生气)/u],
    // The author can track a gap, but even naming it could leak the answer.
    blindspot: ['认知盲区', 0, null]
});
const validNumber = n => Number.isSafeInteger(n) && n >= 0;
const validText = value => typeof value === 'string' && value.trim() &&
    value.length <= 120 && !/[<>{}\r\n\u0000-\u001f\u2028\u2029]/u.test(value);
const sameSlot = (a, b) => a.npcId === b.npcId && a.kind === b.kind;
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
        ...(source === 'story' && {eventId:row.eventId}), ...(row.resolved === true && {resolved:true})};
}

export function readRoleStates(rows) {
    return Array.isArray(rows) ? rows.map(parse).filter(Boolean).sort(compare) : [];
}

export function importRoleStates(graph, rows) {
    const added = readRoleStates(rows).filter(r => graph.npcs.has(r.npcId));
    if (!added.length) return 0;
    const key = r => JSON.stringify([r.npcId,r.kind,r.floor,r.segment,r.source]);
    // Never overwrite a local edit when a user merges another backup.
    const occupied = new Set(graph.roleStates.map(key));
    const next = added.filter(r => !occupied.has(key(r)));
    if (next.length) {
        graph.roleStates = graph.roleStates.concat(next).sort(compare);
        graph.graphVersion++;
    }
    return next.length;
}

function validSource(graph, row) {
    if (row.source === 'manual') return true;
    const event = graph.events.get(row.eventId);
    return event?.messageId === row.floor && !graph.isEventSourceDeleted(event) &&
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
        const prev = slots.get(row.kind);
        const end = row.ttl ? row.floor + row.ttl : null;
        const status = row.resolved ? 'resolved' : (end != null && floor >= end) ? 'expired' : 'active';
        const current = { ...row, status, label:kinds[row.kind][0], expiresAt:end };
        if (withHistory) {
            current.history = prev?.history || [];
            if (prev) {
                const {history, ...old} = prev;
                current.history.push(old);
            }
        }
        slots.set(row.kind, current);
    }
    return [...slots.values()].sort((a,b) => b.floor - a.floor);
}

function commit(graph, row) {
    if (!row || !graph.npcs.has(row.npcId)) return false;
    const previous = graph.roleStates.findLast(x => x.floor <= row.floor && sameSlot(x,row));
    if (previous && row.source === 'story') {
        // Repetition is not a refresh. Author-set states cannot be silently
        // replaced by the model until they end or the author releases them.
        const active = !previous.resolved && (!previous.ttl || row.floor < previous.floor + previous.ttl);
        if (previous.source === 'manual' && (active || previous.floor === row.floor)) return false;
        if (active && previous.content === row.content) return false;
    }
    graph.roleStates.push(row);
    if (graph.roleStates.length > 1 && compare(graph.roleStates.at(-2), row) > 0) graph.roleStates.sort(compare);
    graph.graphVersion++;
    return true;
}

export function setRoleState(graph, npcId, patch, floor) {
    if (typeof patch?.kind !== 'string' || !Object.hasOwn(kinds,patch.kind) || !validNumber(floor)) return false;
    const kind = patch.kind;
    const current = roleStatesAt(graph,npcId,floor).find(s => s.kind === kind);
    const resolved = patch.action === 'resolve';
    if (resolved && current?.status !== 'active') return false;
    const content = resolved ? current.content : patch.content;
    const ttl = resolved ? 0 : patch.ttl ?? kinds[kind][1];
    // Preserve order when saving and closing a state on the same floor.
    const seq = current?.floor === floor && current.source === 'manual' ? current.segment + 1 : 0;
    return commit(graph, parse({npcId,kind,content,floor,segment:seq,ttl,source:'manual',resolved}));
}

// Consume only a full, literal sentence in the originating segment, starting
// with a named present speaker and an explicit predicate. Never import a
// hidden panel, user text, model-supplied floor, closing action or expiry.
export function addStoryStates(graph, changes, eventId, segment, sentences) {
    const event = graph.events.get(eventId);
    if (!event || !Array.isArray(changes) || !Array.isArray(event.participants)) return 0;
    const used = new Set();
    let count = 0;
    for (const patch of changes.slice(0,16)) {
        if (typeof patch?.npcId !== 'string' || typeof patch.kind !== 'string' ||
            !Object.hasOwn(kinds,patch.kind) || !validText(patch.content) ||
            (patch.action && patch.action !== 'set')) continue;
        const [,ttl,predicate] = kinds[patch.kind];
        const name = patch.npcId.trim();
        const npcId = graph.resolveNpcId(name, {contextNpcs:event.participants});
        const content = patch.content.trim();
        if (!name || !predicate || !event.participants.includes(npcId) ||
            !content.startsWith(name) || !predicate.test(content.slice(name.length).trimStart()) ||
            !sentences.has(content) || used.has(content)) continue;
        // A second clause or quoted speech may belong to someone else.
        // Require a single short independent statement, or let the author
        // record the nuance manually rather than clipping a negation.
        if (/[，,；;：:“”「」『』"（）()]/u.test(content)) continue;
        // A narrator's comment on what the character *does not know* can
        // include the actual answer. Such a sentence is never safe to copy.
        if (/不知道|毫不知|不知情|并不知|不晓得|浑然不觉|殊不知|没意识到|其实|但实际上|真相是|却没|丝毫没|暗地里/u.test(content)) continue;
        if (commit(graph,parse({npcId,kind:patch.kind,content,ttl,floor:event.messageId,segment,source:'story',eventId}))) {
            used.add(content);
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
        if (item.status !== 'active' || item.kind === 'blindspot') continue;
        const age = Number.isFinite(cut) ? cut - item.floor : Infinity;
        const hits = [...tokenize(item.content)].filter(t => t.length > 1 && !ignore.has(t) && text.includes(t)).length;
        const immediate = age <= 2 && ['emotion','intent'].includes(item.kind);
        if (!hits && !immediate) continue;
        matches.push({...item, weight:hits + (immediate ? 1 : 0)});
    }
    return matches.sort((a,b)=>b.weight-a.weight || b.floor-a.floor).slice(0,2).map(row =>
        '【本人心境 · ' + row.label + ' · 第' + row.floor + '楼】' + row.content);
}
