import { knowledgeStatus } from './knowledge_view.js';
import { containsLabel } from './recall_paths.js';

const states = new Set(['open', 'progress', 'partial', 'resolved']);
const freshFloors = 12;
const cooldownFloors = 4;

export function normalizeNarrative(n) {
    if (!states.has(n?.status) || typeof n.key !== 'string' || !n.key.trim()) return null;
    return {
        key: n.key.trim().slice(0, 120),
        status: n.status,
        importance: Math.max(1, Math.min(3, Number(n.importance) || 1))
    };
}

// Author and public projections supply their own filtered facts. For an individual,
// never derive answers, groupings or triggers from the truth behind a partial account.
function completeAccount(edge) {
    return edge && !edge.forgotten && !edge.distortedContent && !edge.conflictRumor && edge.confidence !== 0 &&
        (edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS' ||
            (edge.sourceType === 'HEARSAY' && (edge.confidence ?? 1) >= 0.6));
}

const shortRef = /^f\d+$/;
function evidenceAt(graph, id, fid, floor) {
    return graph.personas?.has(id) ? graph.personaEvidenceAt(id, fid, floor) : graph.knowledgeAt(id, fid, floor);
}

// A generated short reference never grants access. It can continue a thread
// only if a holder of this version already knew the clue before this turn.
function mayFollow(graph, owner, previous, row) {
    if (!previous || previous.floor >= row.floor || previous.status === 'resolved') return false;
    const valid = id => completeAccount(evidenceAt(graph, id, previous.factId, row.floor - 1));
    if (owner) return valid(owner);
    // An author report also needs evidence: an unrelated character cannot
    // settle another's secret just by guessing a short number.
    for (const id of [...graph.npcs.keys(), ...graph.personas.keys()]) {
        if (completeAccount(evidenceAt(graph, id, row.factId, row.floor)) && valid(id)) return true;
    }
    return false;
}

// Resolve short links at read time, in event order, so a deleted or forgotten
// source cannot leave its private key copied onto a later, public observation.
// Each caller supplies only facts visible in its own projection and branch.
export function projectThreads(graph, entries, owner = null) {
    const rows = [];
    for (const {fact, edge} of entries) {
        if (!fact?.narrative || fact.sourceDeleted || graph.events.get(fact.eventId)?.sourceDeleted ||
            graph.isFactSourceDeleted?.(fact) || (owner && !completeAccount(edge))) continue;
        const n = normalizeNarrative(fact.narrative);
        if (n) rows.push({
            ...n, factId: fact.id, floor: fact.messageId, orderIndex: fact.orderIndex ?? 0,
            content: fact.content, learnedAtMsg: edge?.learnedAtMsg ?? fact.messageId
        });
    }
    rows.sort((a,b) => a.floor - b.floor || a.orderIndex - b.orderIndex || a.factId.localeCompare(b.factId));
    const heads = new Map(), keys = new Map(), byShortId = new Map();
    for (const row of rows) {
        const shortId = graph.facts.get(row.factId)?.shortId;
        const ref = row.key;
        if (shortRef.test(ref) && !(row.status === 'open' && ref === shortId)) {
            const prior = byShortId.get(ref);
            if (!mayFollow(graph, owner, prior, row) || heads.get(prior.key)?.status === 'resolved') continue;
            row.key = prior.key;
        }
        if (shortId) byShortId.set(shortId, byShortId.has(shortId) ? null : row);
        keys.set(row.factId, row.key);
        heads.set(row.key, row);
    }
    return {heads, keys};
}

function recentlyUsed(graph, npcId, head, floor) {
    for (let age = 0; age < cooldownFloors && floor - age >= head.learnedAtMsg; age++) {
        if (graph.recallLog?.get(floor - age)?.get(npcId)?.has(head.factId)) return true;
    }
    return false;
}

// The current branch is the only source of truth. No additional persistent ledger
// or invalidation logic on edits, swipes, rewinds and changes to a grant.
export function listNpcThreads(graph, npcId, currentMsgId = Infinity) {
    const persona = graph.personas?.get(npcId);
    const id = persona ? npcId : graph.resolveNpcId(npcId);
    const records = persona?.knowledge ?? graph.knowledgeEdges.get(id);
    if (!records?.size) return [];
    const evidence = fid => evidenceAt(graph, id, fid, currentMsgId);
    const rows = [];
    for (const fid of records.keys()) {
        const fact = graph.facts.get(fid);
        if (!fact?.narrative || fact.messageId > currentMsgId || graph.events.get(fact.eventId)?.sourceDeleted) continue;
        const edge = evidence(fid);
        if (edge) rows.push({fact,edge});
    }
    const { heads } = projectThreads(graph, rows, id);
    const latest = Number.isFinite(currentMsgId) ? currentMsgId : graph.timeAnchor?.currentFloor;
    return [...heads.values()].filter(head => {
        const fact = graph.facts.get(head.factId);
        if (!fact.supersededBy) return true;
        return knowledgeStatus(graph, id, fact, evidence(fact.id), currentMsgId) !== 'historical';
    }).map(head => ({
        ...head, dormant: head.status !== 'resolved' && Number.isFinite(latest) &&
            (latest - head.learnedAtMsg > freshFloors || recentlyUsed(graph, id, head, latest))
    })).sort((a,b) => b.learnedAtMsg - a.learnedAtMsg || b.floor - a.floor || b.orderIndex - a.orderIndex);
}

const generic = new Set(['这里','那里','地方','事情','东西','大家','众人','我们','他们','她们','自己','对方',
    '今天','昨天','明天','现在','之前','线索','问题','情况','发现','看到','知道','约定','主角','玩家']);

// Mark only the current, already authorized evidence. Older facts in a thread can
// supply a literal cue, but are not independently promoted or copied into a prompt.
export function wakeNpcThreads(graph, npcId, visible, { floor, query, anaphora, supersededIds }) {
    const { heads, keys } = projectThreads(graph, visible.values(), npcId);
    if (!heads.size) return;
    if (!Number.isFinite(floor)) {
        floor = 0;
        for (const {fact, edge} of visible.values()) floor = Math.max(floor, edge.learnedAtMsg ?? fact.messageId);
    }
    // A shared entity in fresh evidence can surface an older clue. Index the
    // newest two floors once, not one full posting list per unresolved fact.
    const fresh = new Map();
    for (const [id, { fact, edge, terms, text }] of visible) {
        if (floor - edge.learnedAtMsg > 1 || supersededIds.has(id) || !completeAccount(edge) ||
            fact.sourceDeleted || graph.events.get(fact.eventId)?.sourceDeleted) continue;
        const literal = text.toLowerCase();
        for (const term of terms) {
            if (term.length >= 2 && containsLabel(literal, term)) {
                fresh.set(term, Math.max(fresh.get(term) ?? -1, edge.learnedAtMsg));
            }
        }
    }
    const cast = new Set();
    for (const npc of graph.npcs.values()) {
        for (const name of [npc.id, npc.name, ...(npc.aliases || [])]) {
            if (typeof name === 'string') cast.add(name.toLowerCase());
        }
    }
    const cues = new Set();
    for (const [id, key] of keys) {
        if (supersededIds.has(id)) continue;
        const entry = visible.get(id);
        const { fact } = entry;
        const head = heads.get(key);
        if (!head || head.status === 'resolved' || cues.has(head.key)) continue;
        const labels = [...entry.entities, ...(fact.keywords || [])];
        const literal = entry.text.toLowerCase();
        if (!labels.length) labels.push(...entry.terms);
        for (const label of labels) {
            if (typeof label !== 'string') continue;
            const term = label.trim().toLowerCase();
            if (term.length < 2 || generic.has(term) || cast.has(term) || /^\d+$/.test(term) ||
                !containsLabel(literal, term)) continue;
            if (containsLabel(query, term) || fresh.get(term) > head.learnedAtMsg) {
                cues.add(head.key);
                break;
            }
        }
    }
    for (const head of heads.values()) {
        if (head.status === 'resolved' || supersededIds.has(head.factId)) continue;
        const age = floor - head.learnedAtMsg;
        const cue = cues.has(head.key);
        if (!cue && (age > (anaphora ? 2 * freshFloors : freshFloors) || recentlyUsed(graph, npcId, head, floor))) continue;
        visible.get(head.factId).thread = head;
    }
}

export function threadHint(item) {
    switch (item?.scoreBreakdown?.threadStatus) {
        case 'progress': return ' · 线索有进展';
        case 'partial': return ' · 线索部分查明';
        case 'open': return ' · 线索待查';
        default: return '';
    }
}
