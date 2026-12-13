// 只返回可作为分析素材的文本。桥接调用不触发召回、评分或模型请求。
import { floorStamp, isTransAmFloorHidden, rowData } from './backfill.js';
import { GHOST_HIDE_META_KEY } from './ghost_hide.js';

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
    const block = i => { if (i >= fromIndex && i <= toIndex) blocked.add(i); };
    for (const event of graph.events.values()) {
        const refs = event.backfill?.refs ?? [[event.messageId, event.floorStamp]];
        const ok = !event.npcRepair && !graph.isEventSourceDeleted(event) &&
            Array.isArray(refs) && refs.length && refs.every(pair => Array.isArray(pair) && valid(pair[0], pair[1])) &&
            (event.coveredPairFloors || []).every(i => valid(i, graph.coveredFloors.get(i)));
        if (!ok) {
            block(event.messageId);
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
            if (/<(?:ta_graph_delta|graph_op)\b/i.test(rowData(chat[i]).text)) {
                block(i);
                if (chat[i - 1]?.is_user) block(i - 1);
            }
        }
    }
    const lines = [];
    const add = (i, kind, content) => {
        if (!Number.isInteger(i) || i < fromIndex || i > toIndex) return;
        const text = clean(content);
        if (text) lines.push({ i, line: '［消息' + i + ' · ' + kind + '］' + text });
    };
    const knownByAll = fact => {
        if (fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length || !graph.npcs.size) return false;
        for (const id of graph.npcs.keys()) {
            const e = graph.knowledgeEdges.get(id)?.get(fact.id);
            if (!e || !Number.isInteger(e.learnedAtMsg) || e.learnedAtMsg !== fact.messageId ||
                !['ACTOR', 'WITNESS'].includes(e.sourceType) || e.distortedContent) return false;
        }
        return true;
    };
    for (const fact of graph.facts.values()) {
        const i = fact.messageId;
        if (!Number.isInteger(i) || i > toIndex) continue;
        const ev = graph.events.get(fact.eventId);
        if (!trustedEvents.get(fact.eventId)?.has(i) || (perspective === 'public' && !knownByAll(fact))) {
            block(i);
            for (const j of ev?.coveredPairFloors || []) block(j);
            for (const pair of ev?.backfill?.refs || []) block(pair?.[0]);
            continue;
        }
        if (npc) {
            const edge = graph.knowledgeEdges.get(npc)?.get(fact.id);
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
            for (const [target, r] of Object.entries(graph.getNpcRelationsAtFloor(owner, toIndex))) {
                if (verified.has(r.updatedAtMsg)) add(r.updatedAtMsg, '主观关系',
                    [owner + ' → ' + target, r.stance, r.trust, r.note].filter(Boolean).join(' · '));
            }
        }
        for (const c of graph.commitments.values()) {
            if (!verified.has(c.createdAtMsg) || (npc && !c.knowers?.includes(npc))) continue;
            if (c.status !== 'open' && (!Number.isInteger(c.resolvedAtMsg) || c.resolvedAtMsg <= toIndex)) continue;
            add(c.createdAtMsg, '待履行约定', c.content);
        }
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
        version: 1, chatId, perspective, fromIndex, toIndex,
        npcId: npc ? speaker : '', revision: graph.graphVersion, text: selected.reverse().join('\n'),
        count: selected.length, truncated: selected.length < lines.length,
        blockedIndices: perspective === 'public' ? [...blocked] : [],
    };
}
