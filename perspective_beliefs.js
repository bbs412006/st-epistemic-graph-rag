// A belief is an owner's assessment of an audience member, never a grant
// to either character. Keep evidence out of model-facing labels.
import { floorStamp } from './floor_source.js';
import { findQuoteSpan } from './quote_match.js';

const stances = new Set(['knows', 'unaware', 'pretending', 'unsure', 'clear']);
const plain = text => typeof text === 'string' && !!text.trim() && !/[<>\u0000-\u001f]/.test(text);
const viewStamp = (fact, edge) => floorStamp({ mes: edge.distortedContent || fact.content });

function clean(row) {
    if (!row || !stances.has(row.stance) || !plain(row.npcId) || !plain(row.targetNpcId) ||
        !plain(row.factId) || row.npcId === row.targetNpcId ||
        !Number.isSafeInteger(row.observedAtMsg) || row.observedAtMsg < 0) return null;
    const evidence = row.stance === 'clear' ? '' : row.evidence;
    if (row.stance !== 'clear' && (!plain(evidence) || evidence.length > 160)) return null;
    return {
        npcId: row.npcId, targetNpcId: row.targetNpcId, factId: row.factId, stance: row.stance,
        observedAtMsg: row.observedAtMsg, evidence: evidence.trim(),
        source: row.source === 'inline' ? 'inline' : 'manual',
        ...(typeof row.viewStamp === 'string' && { viewStamp: row.viewStamp })
    };
}

export function copyBeliefs(list) {
    return Array.isArray(list) ? list.map(clean).filter(Boolean) : [];
}

function known(graph, id, fact, floor) {
    if (!fact || graph.isFactSourceDeleted(fact) || fact.messageId > floor) return null;
    const edge = graph.knowledgeAt ? graph.knowledgeAt(id, fact.id, floor) : graph.knowledgeEdges.get(id)?.get(fact.id);
    return edge && !edge.forgotten && edge.confidence !== 0 && edge.learnedAtMsg <= floor ? edge : null;
}

// Optional automatic input has a deliberately narrow grammar. Reject mere
// co-presence, anonymous cues, out-of-scene authorship and unrelated quotes.
function grounded(record, scene, visible) {
    const { npcId, targetNpcId, stance } = record;
    const span = findQuoteSpan(scene.text, record.evidence);
    if (!scene.participants.includes(npcId) || !span || stance === 'clear') return false;
    const evidence = span.matched;
    const owner = evidence.indexOf(npcId), target = evidence.indexOf(targetNpcId, owner + npcId.length);
    if (owner < 0 || target < 0) return false;
    const before = evidence.slice(owner + npcId.length, target);
    const after = evidence.slice(target + targetNpcId.length);
    if (!/认为|以为|觉得|猜测?|怀疑|认定|确信|不确定|拿不准|摸不准|看不出|判断|believes?|thinks?|suspects?|unsure/i.test(before)) return false;
    const uncertain = /不确定|拿不准|摸不准|看不出|是否|知不知道|有没有|[?？]|unsure|whether/i;
    const feint = /装作|故作|装傻|佯装|假装|佯称|pretend/i;
    const negative = /(?:不|未|没|毫不|一无|并未)(?:知道|知情|听说|听过|知晓|知|察觉|发现|得知)|unaware|doesn.t know|does not know/i;
    const positive = /知道|知情|听说|听过|知晓|察觉|发现|得知|\bknows?\b/i;
    const implied = uncertain.test(before + after) ? 'unsure' : feint.test(after) ? 'pretending'
        : negative.test(after) ? 'unaware' : positive.test(after) ? 'knows' : null;
    if (stance !== implied || /(?:不|没)认为|并非|未必|并不觉得|并未认定/.test(before)) return false;
    // The subject must be mentioned in the owner's visible version. Do not
    // use hidden entities or the other character's actual knowledge as proof.
    const terms = visible.replaceAll(npcId, ' ').replaceAll(targetNpcId, ' ');
    const quoted = evidence.replaceAll(npcId, ' ').replaceAll(targetNpcId, ' ');
    for (const match of terms.matchAll(/[\p{L}\p{N}]{2,}/gu)) {
        for (let i = 1; i < match[0].length; i++) {
            const token = match[0].slice(i - 1, i + 1);
            if (!/^(知道|知晓|知情|得知|听过|听说|发现|以为|认为|觉得|什么|一个|已经)$/.test(token) &&
                quoted.includes(token)) return true;
        }
    }
    return false;
}

export function recordBelief(graph, raw, scene = null) {
    if (!raw || !plain(raw.npcId) || !plain(raw.targetNpcId)) return false;
    const context = scene ? { contextNpcs: scene.participants } : null;
    const npcId = graph.resolveNpcId(raw.npcId, context);
    const targetNpcId = graph.resolveNpcId(raw.targetNpcId, context);
    if (!graph.npcs.has(npcId) || !graph.npcs.has(targetNpcId)) return false;
    const fact = graph.resolveFactRef(raw.factId);
    const row = clean({ ...raw, factId: fact?.id, npcId, targetNpcId });
    if (!row) return false;
    const edge = known(graph, npcId, fact, row.observedAtMsg);
    if (!edge || (scene && !grounded(row, scene, edge.distortedContent || fact.content))) return false;
    const stamp = viewStamp(fact, edge);
    if (row.viewStamp && row.viewStamp !== stamp) return false;
    row.viewStamp = stamp;
    const prior = graph.beliefObservations.findIndex(v =>
        v.npcId === npcId && v.factId === row.factId && v.targetNpcId === targetNpcId && v.observedAtMsg === row.observedAtMsg);
    if (prior >= 0) {
        if (graph.beliefObservations[prior].source === 'manual' && row.source === 'inline') return false;
        graph.beliefObservations[prior] = row;
    } else graph.beliefObservations.push(row);
    graph.graphVersion++;
    return true;
}

export function beliefsFor(graph, npc, factRef, maxFloor = Infinity) {
    if (!graph.beliefObservations.length) return [];
    const npcId = graph.resolveNpcId(npc);
    const fact = graph.resolveFactRef(factRef);
    const edge = known(graph, npcId, fact, maxFloor);
    if (!edge) return [];
    let stamp;
    const latest = new Map();
    for (const row of graph.beliefObservations) {
        if (row.npcId !== npcId || row.factId !== fact.id || row.observedAtMsg > maxFloor ||
            row.observedAtMsg < edge.learnedAtMsg || !graph.npcs.has(row.targetNpcId)) continue;
        if (row.viewStamp !== (stamp ??= viewStamp(fact, edge))) continue;
        const old = latest.get(row.targetNpcId);
        if (!old || row.observedAtMsg >= old.observedAtMsg) latest.set(row.targetNpcId, row);
    }
    return [...latest.values()].filter(row => row.stance !== 'clear')
        .sort((a, b) => b.observedAtMsg - a.observedAtMsg).map(row => ({ ...row }));
}

// Membership and source maintenance must include inactive swipe snapshots.
export function updateAllBeliefs(graph, transform) {
    const change = container => {
        if (!Array.isArray(container.beliefObservations)) return;
        container.beliefObservations = container.beliefObservations.map(row => transform({ ...row }))
            .filter(row => row && row.npcId !== row.targetNpcId);
    };
    change(graph);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) change(snap);
}
