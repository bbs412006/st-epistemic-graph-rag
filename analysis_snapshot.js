import { GRAPH_OPEN_RE, isTransAmFloorHidden } from './transam_bridge.js';
// 只返回可作为分析素材的文本。桥接调用不触发召回、评分或模型请求。
import { floorStamp, rowData } from './floor_source.js';
import { GHOST_HIDE_META_KEY } from './ghost_hide.js';
import { visibleKnowledge } from './memory_equivalence.js';
import { projectThreads } from './narrative_threads.js';

const sources = new Map([
    ['ACTOR', '亲历'], ['WITNESS', '目击'], ['HEARSAY', '转述'],
    ['INFERRED', '推测'], ['RUMOR_FALSE', '传闻'],
]);
const clean = value => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[{}<>]/g, ' ').trim();

export function analysisSnapshot({ graph, context, activeChat, enabled, busy, access, speaker }, request = {}) {
    if (!request || typeof request !== 'object') return null;
    const { chatId, fromIndex = 0, toIndex, perspective = 'public', npcId } = request;
    const chat = context?.chat;
    if (!enabled || busy || !chatId || chatId !== activeChat || chatId !== context?.chatId ||
        !Array.isArray(chat) || !Number.isInteger(fromIndex) || !Number.isInteger(toIndex) ||
        fromIndex < 0 || fromIndex > toIndex || toIndex >= chat.length) return null;
    if (!['public', 'npc', 'director'].includes(access) ||
        (perspective !== 'public' && perspective !== access)) return null;
    const npc = perspective === 'npc' && speaker ? graph.resolveNpcId(speaker) : '';
    if (perspective === 'npc' && (!npc || !graph.npcs.has(npc) || npcId !== speaker)) return null;
    const limit = Number.isSafeInteger(request.maxChars) ? Math.max(0, Math.min(20000, request.maxChars)) : 8000;
    const stamps = new Map();
    const valid = (i, stamp) => {
        if (!Number.isInteger(i) || i < 0 || i > toIndex || !chat[i] || !stamp || chat[i].extra?.ruby_agent) return false;
        if (chat[i].is_system && !chat[i].extra?.[GHOST_HIDE_META_KEY] && !isTransAmFloorHidden(chat[i])) return false;
        if (!stamps.has(i)) stamps.set(i, floorStamp(chat[i]));
        return stamps.get(i) === stamp;
    };
    const verified = new Set();
    const trustedEvents = new Map();
    const blocked = new Set();
    // Raw chat can mix a shared action and a private thought. A bad source
    // stamp invalidates the whole record, a private fact only itself.
    const unverified = new Set();
    // A promise inside the requested window may inherit terms from an older
    // mixed floor. Keep its restriction locally even when the caller starts later.
    const block = i => { if (i >= 0 && i <= toIndex) blocked.add(i); };
    for (const event of graph.events.values()) {
        const refs = event.backfill?.refs ?? [[event.messageId, event.floorStamp]];
        const ok = !event.npcRepair && !graph.isEventSourceDeleted(event) &&
            Array.isArray(refs) && refs.length && refs.every(pair => Array.isArray(pair) && valid(pair[0], pair[1])) &&
            (event.coveredPairFloors || []).every(i => valid(i, graph.coveredFloors.get(i)));
        if (!ok) {
            block(event.messageId);
            unverified.add(event.messageId);
            continue;
        }
        const floors = new Set(refs.map(pair => pair[0]));
        trustedEvents.set(event.id, floors);
        for (const i of floors) verified.add(i);
    }
    // 新回复可能先于后台建图触发分析。带有未核实建图块的楼层不能当公开原文。
    if (perspective === 'public') {
        for (let i = fromIndex; i <= toIndex; i++) {
            if (!chat[i] || chat[i].is_user || verified.has(i)) continue;
            if (GRAPH_OPEN_RE.test(rowData(chat[i]).text)) {
                block(i);
                if (chat[i - 1]?.is_user) block(i - 1);
            }
        }
    }
    // The writer only receives public, source-verified rows. IDs are local to this
    // snapshot, never graph identifiers. A private event can invalidate a scene
    // without exposing its location, participants or text to the caller.
    const writing = request.writing === true && perspective === 'public';
    const evidence = [];
    const threadRows = new Map();
    const lines = [];
    const add = (i, kind, content) => {
        if (!Number.isInteger(i) || i < fromIndex || i > toIndex) return;
        const text = clean(content);
        if (text) lines.push({ i, line: '［消息' + i + ' · ' + kind + '］' + text });
    };
    const knownByAll = fact => {
        if (fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length || !graph.npcs.size) return false;
        for (const id of graph.npcs.keys()) {
            const e = visibleKnowledge(graph, id, fact.id, toIndex);
            if (!e || !Number.isInteger(e.learnedAtMsg) || e.learnedAtMsg !== fact.messageId ||
                !['ACTOR', 'WITNESS'].includes(e.sourceType) || e.distortedContent || e.conflictRumor) return false;
        }
        return true;
    };
    for (const fact of graph.facts.values()) {
        const i = fact.messageId;
        if (!Number.isInteger(i) || i > toIndex) continue;
        const ev = graph.events.get(fact.eventId);
        const trusted = trustedEvents.get(fact.eventId)?.has(i);
        if (!trusted || (perspective === 'public' && !knownByAll(fact))) {
            if (!trusted) unverified.add(i);
            block(i);
            for (const j of ev?.coveredPairFloors || []) block(j);
            for (const pair of ev?.backfill?.refs || []) block(pair?.[0]);
            continue;
        }
        if (writing && i < fromIndex && fact.narrative) threadRows.set(fact, null);
        if (writing && i >= fromIndex && (!fact.supersededBy || fact.narrative) && clean(fact.content)) {
            const text = clean(fact.content);
            // Only expose literal terms in this already-authorized sentence.
            // A person's name alone cannot support advice about a different prop.
            const terms = [...new Set((fact.entities || []).filter(term =>
                typeof term === 'string' && term.length >= 2 && text.includes(term) &&
                !graph.npcs.has(graph.resolveNpcId(term))))];
            const row = { floor: i, kind: 'fact', text, ...(terms.length ? { terms } : {}) };
            if (fact.narrative) threadRows.set(fact, row);
            else evidence.push(row);
        }
        if (npc) {
            const edge = visibleKnowledge(graph, npc, fact.id, toIndex);
            if (!edge || !sources.has(edge.sourceType) || !Number.isInteger(edge.learnedAtMsg) ||
                edge.learnedAtMsg < i || !verified.has(edge.learnedAtMsg)) continue;
            if (edge.sourceType === 'RUMOR_FALSE' && !edge.distortedContent) continue;
            add(edge.learnedAtMsg, sources.get(edge.sourceType), edge.distortedContent || fact.content);
        } else {
            add(i, perspective === 'director' ? '事件' : '共同记忆', fact.content);
        }
    }
    if (perspective !== 'public') {
        for (const owner of npc ? [npc] : graph.npcs.keys()) {
            for (const [target, r] of Object.entries(graph.getPromptRelationsAtFloor(owner, toIndex))) {
                if (verified.has(r.updatedAtMsg)) add(r.updatedAtMsg, '主观关系',
                    [owner + ' → ' + target, r.stance, r.trust, r.note].filter(Boolean).join(' · '));
            }
        }
        const known = graph.listCommitments({npcId:npc || '', atFloor:toIndex});
        for (const c of known) {
            if (!verified.has(c.createdAtMsg) || (npc && !c.knowers?.includes(npc))) continue;
            if (npc && c.factId) {
                const basis = graph.resolveFactRef(c.factId);
                const edge = basis && visibleKnowledge(graph, npc, basis.id, toIndex);
                if (!edge || edge.distortedContent || !verified.has(edge.learnedAtMsg) ||
                    !trustedEvents.get(basis.eventId)?.has(basis.messageId)) continue;
            }
            if (!['open','progress','partial'].includes(c.status) || !verified.has(c.updatedAtMsg)) continue;
            add(c.updatedAtMsg, '待履行约定', c.content);
        }
    }
    let writer;
    if (writing) {
        // Resolve only from verified common evidence. A future or private answer
        // cannot silently close a public clue or leak its internal thread key.
        const {heads, keys} = projectThreads(graph, [...threadRows.keys()]
            .filter(fact => !unverified.has(fact.messageId)).map(fact => ({fact})));
        for (const [fact, row] of threadRows) {
            if (!row) continue;
            const next = graph.facts.get(fact.supersededBy);
            if (next && next.messageId <= toIndex && !unverified.has(next.messageId) &&
                trustedEvents.get(next.eventId)?.has(next.messageId) && knownByAll(next)) continue;
            const head = heads.get(keys.get(fact.id));
            if (head?.factId === fact.id && head.status !== 'resolved') row.kind = 'thread';
            evidence.push(row);
        }
        const cast = [...graph.npcs.keys()];
        const accounts = new Map();
        function samePromise(c, npcId) {
            if (!accounts.has(npcId)) {
                const own = graph.listCommitments({npcId,atFloor:toIndex});
                accounts.set(npcId,new Map(own.map(v=>[v.id,v])));
            }
            const v = accounts.get(npcId).get(c.id);
            return v && v.status===c.status && v.content===c.content && v.triggerTime===c.triggerTime &&
                v.triggerLocation===c.triggerLocation && v.condition===c.condition && v.updatedAtMsg===c.updatedAtMsg;
        }
        function publicVersion(v) {
            if (!verified.has(v.floor) || blocked.has(v.floor) || !cast.every(id => v.knowers.includes(id))) return false;
            // Manual and legacy reminders can lack a fact, but never inherit
            // permission from a later, unrelated public progress report.
            if (!v.factId) return true;
            const basis = graph.resolveFactRef(v.factId);
            return basis && basis.messageId === v.floor && !basis.supersededBy &&
                trustedEvents.get(basis.eventId)?.has(v.floor) && knownByAll(basis);
        }
        // Progress changes the status, not the source of the terms. A change
        // of time, location or condition can also rewrite the displayed text.
        function publicTerms(history, latest) {
            for (const v of history) {
                if (v.floor > toIndex) break;
                // An intervening status-only report contributes no terms.
                // Legacy snapshots without patch metadata need their own proof.
                if (v !== latest && v.changed?.length === 0) continue;
                if (!publicVersion(v)) return false;
            }
            return true;
        }
        const key = (floor, text) => floor + ':' + text;
        const resolved = new Set(), promises = new Set();
        for (const c of graph.listCommitments({atFloor:toIndex})) {
            const i = c.updatedAtMsg;
            if (i < fromIndex || i > toIndex || !cast.length) continue;
            const history = graph.commitments.get(c.id)?.history;
            const latest = history?.findLast(v => v.floor <= toIndex);
            if (!latest || latest.floor !== i || latest.factId !== c.factId ||
                !publicTerms(history, latest) || !cast.every(id => samePromise(c, id))) continue;
            if (!['open','progress','partial'].includes(c.status)) {
                // Retire the old reminder, not the action proving its outcome
                // or another identical promise made on a different floor.
                for (const v of history) {
                    if (v === latest) break;
                    resolved.add(key(v.floor, clean(v.content)));
                }
            } else {
                const text = clean(c.content);
                if (!text) continue;
                promises.add(key(i, text));
                evidence.push({ floor: i, kind: 'promise', text });
            }
        }
        const publicRows = [];
        let used = 0;
        const seen = new Set();
        // Prefer an observed action over a reminder when both share a floor.
        for (const row of evidence.sort((a, b) => b.floor - a.floor || Number(a.kind === 'promise') - Number(b.kind === 'promise'))) {
            const source = key(row.floor, row.text);
            if (unverified.has(row.floor) || seen.has(row.text) || (resolved.has(source) && !promises.has(source))) continue;
            let kind = row.kind;
            if (kind !== 'promise' && promises.has(source)) {
                // RUBY v2 accepts thread as both an observed action and a
                // follow-up citation. A promise alone cannot be its E1 action.
                kind = !request.followupsOnly && !publicRows.length ? 'thread' : 'promise';
            }
            if (request.followupsOnly && kind !== 'thread' && kind !== 'promise') continue;
            const cost = row.text.length + 32;
            if (used + cost > limit) continue;
            used += cost;
            seen.add(row.text);
            publicRows.push({ ...row, kind, id: 'E' + (publicRows.length + 1) });
        }
        const scene = () => {
            let loc = '', at = -1, cast = [], last = -1;
            for (const event of graph.events.values()) {
                const i = event.messageId;
                if (event.npcRepair || !Number.isInteger(i) || i >= chat.length || graph.isEventSourceDeleted(event)) continue;
                if (event.location?.trim?.() && i >= at) {
                    at = i;
                    loc = event.location.trim();
                }
                const people = graph.messagePresence.get(i);
                if (people?.size && i >= last) {
                    last = i;
                    cast = [...people].sort();
                }
            }
            return JSON.stringify([loc, cast, [...graph.npcs.keys()].sort()]);
        };
        const initial = scene();
        writer = { version: 2, rows: publicRows, isSameScene: () => scene() === initial };
    }
    lines.sort((a, b) => a.i - b.i);
    let size = 0;
    const selected = [];
    for (let j = lines.length - 1; j >= 0; j--) {
        const { line } = lines[j];
        const cost = line.length + (selected.length ? 1 : 0);
        if (size + cost > limit) continue;
        selected.push(line);
        size += cost;
    }
    return {
        ...(writer ? { writer } : {}),
        version: 1, chatId, perspective, fromIndex, toIndex,
        npcId: npc ? speaker : '', revision: graph.graphVersion, text: selected.reverse().join('\n'),
        count: selected.length, truncated: selected.length < lines.length,
        blockedIndices: perspective === 'public' ? [...blocked].filter(i => i >= fromIndex) : [],
    };
}
