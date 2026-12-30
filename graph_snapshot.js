import { refreshSkills } from './ability_history.js';
import {repairStateLinks} from './role_engine.js';
// Serialize and restore compatible graph snapshots.
import { cloneEvidence } from './knowledge_history.js';
import { copyBeliefs } from './perspective_beliefs.js';
import { mergePersonas, serializePersonas } from './persona_identity.js';
import { aliasKey, feedbackSnapshot, readContribution, replayAliases } from './recall_feedback.js';
import { receiptSnapshot, recordVerifiedRecalls } from './recall_counts.js';
import { cloneNpcProfile, createNullDict, sanitizeSelfTitle } from './graph_primitives.js';
import { readRelation } from './relation_history.js';
import { narratorFields } from './narrator_memory.js';
import { normalizeCommitment } from './commitment_history.js';
import { readPersonaEdge } from './persona_knowledge.js';
import { serializeAutoLeakCorrections, deserializeAutoLeakCorrections } from './leak_review.js';
import { serializeCoexistBackdrops, deserializeCoexistBackdrops } from './coexist_backdrop.js';


export function serialize(graph, { binaryEmbeddings = false, includeEmbeddings = true, vectorUpdates } = {}) {
    const exportVec = vec => (!includeEmbeddings || !vec ? null : (binaryEmbeddings ? vec : Array.from(vec)));
    const serializeFact = (v) => {
        if (vectorUpdates?.has(v)) v = {...v,...vectorUpdates.get(v)};
        const { _termsCache, embedding, embeddingSpace, ...rest } = v;
        if (!includeEmbeddings) return rest;
        return {
            ...rest,
            ...(embeddingSpace !== undefined && { embeddingSpace }),
            embedding: exportVec(embedding)
        };
    };
    const serializeEdge = (e) => {
        if (vectorUpdates?.has(e)) e = {...e,...vectorUpdates.get(e)};
        const { _termsCache, distortedEmbedding, distortedEmbeddingSpace, ...rest } = cloneEvidence(e);
        if (!includeEmbeddings) return rest;
        return {
            ...rest,
            ...(distortedEmbeddingSpace !== undefined && { distortedEmbeddingSpace }),
            ...(distortedEmbedding && { distortedEmbedding: exportVec(distortedEmbedding) })
        };
    };
    return {
        ...(graph.beliefObservations.length && { beliefObservations: copyBeliefs(graph.beliefObservations) }),
        stateSchema: 2, roleSchema: 2, factSeq: graph.factSeq,
        ...serializePersonas(graph),
        ...(graph.followupImport && { followupImport:{...graph.followupImport} }),
        ...(graph.excludedNpcs.size ? {excludedNpcs:[...graph.excludedNpcs.values()].map(n=>({...n,aliases:[...n.aliases]}))} : {}),
        ...(graph.archivedNpcs.size ? { archivedNpcs: Array.from(graph.archivedNpcs) } : {}),
        npcs: Array.from(graph.npcs.entries()),
        entities: Array.from(graph.entities.entries()).map(([k, set]) => [k, Array.from(set)]),
        events: Array.from(graph.events.entries()),
        facts: Array.from(graph.facts.entries()).map(([k, v]) => [k, serializeFact(v)]),
        knowledgeEdges: Array.from(graph.knowledgeEdges.entries()).map(([npcId, edgeMap]) => [
            npcId,
            Array.from(edgeMap.entries()).map(([fid, e]) => [fid, serializeEdge(e)])
        ]),
        messagePresence: Array.from(graph.messagePresence.entries()).map(([msgId, set]) => [
            msgId,
            Array.from(set)
        ]),
        coveredFloors: Array.from(graph.coveredFloors.entries()),
        // Persist even an empty set so cleared receipts cannot be reseeded from old logs.
        verifiedRecalls: Array.from(graph.verifiedRecalls.values(), ({id, floor, holders}) => ({
            id, floor, holders: holders.map(([npc, ids]) => [npc, [...ids]])
        })),
        ...(graph.judgeFeedback.size && {judgeFeedback:Array.from(graph.judgeFeedback, ([key, state]) =>
            [key, {marks:{...state.marks}, missedKeys:[...(state.missedKeys||[])], ...readContribution(state)}])}),
        ...(graph.learnedAliases?.size && {learnedAliases:Array.from(graph.learnedAliases.entries()).map(([k, v]) => [k, { ...v }])}),
        ...(graph.autoLeakCorrections?.size && {autoLeakCorrections:serializeAutoLeakCorrections(graph)}),
        ...(graph.coexistBackdrops?.size ? (() => { const rows = serializeCoexistBackdrops(graph); return rows ? { coexistBackdrops: rows } : {}; })() : {}),
        ...(graph.recallLog.size ? {
            recallLog: Array.from(graph.recallLog.entries()).map(([floor, npcMap]) => [
                floor,
                Array.from(npcMap.entries()).map(([nid, set]) => [nid, Array.from(set)])
            ])
        } : {}),
        ...(graph.timeAnchor ? { timeAnchor: { ...graph.timeAnchor } } : {}),
        ...(graph.consolidationCooldownKeys?.size ? { consolidationCooldownKeys: Array.from(graph.consolidationCooldownKeys) } : {}),
        ...(graph.commitments.size ? { commitments: Array.from(graph.commitments.entries()) } : {}),
        swipeBranches: Array.from(graph.swipeBranches.entries()).map(([floor, branchMap]) => [
            floor,
            Array.from(branchMap.entries()).map(([swipeId, snap]) => [
                swipeId,
                {
                    events: snap.events,
                    ...(snap.relationStamp && {relationStamp:snap.relationStamp}),
                    facts: snap.facts.map(([fid, f]) => [fid, serializeFact(f)]),
                    edges: snap.edges.map(([nid, fid, e]) => [nid, fid, serializeEdge(e)]),
                    ...(snap.personaEdges?.length && { personaEdges: snap.personaEdges.map(([id, fid, edge]) =>
                        [id, fid, cloneEvidence(edge)]) }),
                    ...(snap.rumors?.length && { rumors: snap.rumors }),
                    presence: snap.presence ? Array.from(snap.presence) : null,
                    ...(snap.beliefObservations?.length && { beliefObservations: copyBeliefs(snap.beliefObservations) }),
                    covered: snap.covered,
                    ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs } : {}),
                    ...(snap.profileEdits?.length && {profileEdits:snap.profileEdits}),
                    ...receiptSnapshot(snap,floor), ...feedbackSnapshot(snap.contributions,floor),
                    ...(Array.isArray(snap.recallLog) && snap.recallLog.length ? { recallLog: snap.recallLog } : {}),
                    ...(snap.aliasOps?.length && {aliasOps:snap.aliasOps.map(row=>[...row])}),
                    ...(Array.isArray(snap.profileOps) && snap.profileOps.length ? { profileOps: snap.profileOps } : {}),
                    ...(Array.isArray(snap.npcMetaOps) && snap.npcMetaOps.length ? { npcMetaOps: snap.npcMetaOps } : {}),
                    ...(Array.isArray(snap.relationOps) && snap.relationOps.length ? { relationOps: snap.relationOps } : {}),
                    ...(Array.isArray(snap.selfTitleLogOps) && snap.selfTitleLogOps.length ? { selfTitleLogOps: snap.selfTitleLogOps } : {}),
                    ...(Array.isArray(snap.addressLogOps) && snap.addressLogOps.length ? { addressLogOps: snap.addressLogOps } : {}),
                    ...(snap.commitmentReminders?.length && {commitmentReminders:snap.commitmentReminders}),
                    ...(Array.isArray(snap.commitmentsCreated) && snap.commitmentsCreated.length ? { commitmentsCreated: snap.commitmentsCreated } : {}),
                    ...(Array.isArray(snap.commitmentsResolved) && snap.commitmentsResolved.length ? { commitmentsResolved: snap.commitmentsResolved } : {})
                }
            ])
        ])
    };
}

export function deserialize(graph, data) {
    if (!data) return;
    const receipt = data.followupImport;
    graph.followupImport = receipt && /^\d+:[0-9a-f]+$/.test(receipt.scope) &&
        [receipt.total, receipt.applied, receipt.duplicates].every(n => Number.isSafeInteger(n) && n >= 0) &&
        receipt.total >= receipt.applied + receipt.duplicates
        ? {scope:receipt.scope, total:receipt.total, applied:receipt.applied, duplicates:receipt.duplicates} : null;
    graph.excludedNpcs = new Map();
    const cloneRelations = (rels) => {
        if (!rels || typeof rels !== 'object') return undefined;
        const out = createNullDict();
        for (const [target, rel] of Object.entries(rels)) {
            if (!rel || typeof rel !== 'object') continue;
            const normalized = readRelation(rel);
            if (normalized) out[target] = normalized;
        }
        return out;
    };
    graph.npcs = new Map((data.npcs || []).map(([k, v]) => [
        k,
        v && typeof v === 'object'
            ? {
                ...v,
                ...(v.archived ? { archived: true } : {}),
                ...(v.aliasCandidates && {aliasCandidates:Object.assign(Object.create(null),v.aliasCandidates)}),
                ...(v.autoAliases && {autoAliases:Object.assign(Object.create(null),v.autoAliases)}),
                ...(Array.isArray(v.aliases) ? { aliases: [...v.aliases] } : {}),
                ...(Array.isArray(v.abilities) ? { abilities: [...v.abilities] } : {}),
                ...(v.profile ? { profile: cloneNpcProfile(v.profile) } : {}),
                ...(v.relations ? { relations: cloneRelations(v.relations) } : {}),
                ...(Array.isArray(v.chapters) ? {
                    chapters: v.chapters.map(ch => ({
                        ...ch,
                        floorRange: Array.isArray(ch?.floorRange) ? [...ch.floorRange] : [0, 0],
                        storyTimeRange: Array.isArray(ch?.storyTimeRange) ? [...ch.storyTimeRange] : [],
                        factIds: Array.isArray(ch?.factIds) ? [...ch.factIds] : []
                    }))
                } : {})
            }
            : v
    ]));
    graph.archivedNpcs = new Set();
    for (const rawId of Array.isArray(data.archivedNpcs) ? data.archivedNpcs : []) {
        const resolved = graph.resolveNpcId(rawId);
        if (typeof resolved === 'string' && resolved.trim()) graph.archivedNpcs.add(resolved);
    }
    for (const [npcId, npc] of graph.npcs) {
        refreshSkills(npc);
        if (npc?.archived) graph.archivedNpcs.add(npcId);
    }
    for (const npcId of graph.archivedNpcs) {
        const npc = graph.npcs.get(npcId);
        if (npc) npc.archived = true;
    }
    graph.entities = new Map((data.entities || []).map(([k, arr]) => [k, new Set(arr)]));
    graph.events = new Map(data.events || []);
    let maxSeq = Number.isFinite(data.factSeq) ? data.factSeq : 0;
    graph.facts = new Map((data.facts || []).map(([k, v]) => {
        const shortId = v.shortId || (/^f\d+$/.test(v.id) ? v.id : null);
        if (shortId) {
            const m = /^f(\d+)$/.exec(shortId);
            if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
        }
        return [
            k,
            {
                ...v,
                isCore: Boolean(v.isCore || v.core),
                ...narratorFields(v),
                orderIndex: Number.isInteger(v.orderIndex) ? v.orderIndex : 0,
                ...(shortId && { shortId }),
                embedding: v.embedding ? new Float32Array(v.embedding) : null
            }
        ];
    }));
    graph.factSeq = maxSeq;
    graph.factsByFloor = new Map();
    for (const fact of graph.facts.values()) {
        if (!graph.factsByFloor.has(fact.messageId)) graph.factsByFloor.set(fact.messageId, new Set());
        graph.factsByFloor.get(fact.messageId).add(fact.id);
    }
    const restoreEdge = original => {
        const edge = cloneEvidence(original);
        if (edge.distortedEmbedding) edge.distortedEmbedding = new Float32Array(edge.distortedEmbedding);
        return edge;
    };
    graph.knowledgeEdges = new Map((data.knowledgeEdges || []).map(([npcId, arr]) => [
        npcId,
        new Map(arr.map(([fid, e]) => [fid, restoreEdge(e)]))
    ]));
    graph.personas = new Map();
    graph.personaFloors = new Map();
    graph.activePersonaId = null;
    graph._personaCache = null;
    graph._personaMigrationVersion = null;
    graph._checkLegacyRoles=!data.roleSchema;
    graph._checkLegacyEncounters=(data.roleSchema ?? 0)<2 && graph.events.size>0;
    graph.messagePresence = new Map((data.messagePresence || []).map(([msgId, arr]) => [
        Number(msgId),
        new Set(arr)
    ]));
    graph.coveredFloors = new Map(data.coveredFloors || []);
    graph.verifiedRecalls = new Map();
    graph.judgeFeedback = new Map();
    if (Array.isArray(data.judgeFeedback)) {
        for (const row of data.judgeFeedback) {
            if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1]?.marks ||
                !Array.isArray(row[1].missedKeys)) continue;
            const [key, saved] = row;
            const marks = Object.create(null);
            for (const [id, mark] of Object.entries(saved.marks)) {
                if (['noise', 'hit', 'stale', 'leak'].includes(mark)) marks[id] = mark;
            }
            graph.judgeFeedback.set(key, {...readContribution(saved),marks, missedKeys:new Set(saved.missedKeys.filter(k => typeof k === 'string'))});
        }
    }
    graph.learnedAliases = new Map();
    const legacyUnscopedCandidates = [];
    if (Array.isArray(data.learnedAliases)) {
        for (const row of data.learnedAliases.slice(0, 128)) {
            if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
            if (typeof row[1] === 'string') {
                const term = row[0].trim().slice(0, 24);
                const canonical = row[1].trim().slice(0, 32);
                if (term.length >= 2 && canonical.length >= 2) {
                    legacyUnscopedCandidates.push({ term, canonical, count: 1, floor: 0, lastFloor: 0 });
                }
                continue;
            }
            if (!row[1] || typeof row[1] !== 'object') continue;
            const term = typeof row[1].term === 'string' ? row[1].term.trim().slice(0, 24) : '';
            const canonical = typeof row[1].canonical === 'string' ? row[1].canonical.trim().slice(0, 32) : '';
            if (term.length < 2 || canonical.length < 2) continue;
            const rawNpc = typeof row[1].npcId === 'string' ? row[1].npcId.trim().slice(0, 64) : '';
            const resolvedNpc = rawNpc ? (graph.npcs.has(rawNpc) ? rawNpc : graph.resolveNpcId(rawNpc)) : '';
            const validNpc = resolvedNpc && graph.npcs.has(resolvedNpc) ? resolvedNpc : '';
            const floor = Number.isInteger(row[1].floor) ? row[1].floor : 0;
            const lastFloor = Number.isInteger(row[1].lastFloor) ? row[1].lastFloor : floor;
            const count = Math.max(1, Number(row[1].count) || 1);
            if (validNpc && !row[1].legacyUnscoped) {
                graph.learnedAliases.set(aliasKey(validNpc, term), {
                    npcId: validNpc,
                    term,
                    canonical,
                    count,
                    floor,
                    lastFloor,
                    ...(row[1].manual ? { manual: true } : {}),
                    ...(row[1].direct ? { direct: true } : {})
                });
            } else {
                legacyUnscopedCandidates.push({ term, canonical, count, floor, lastFloor, ...(row[1].manual ? { manual: true } : {}) });
            }
        }
    }
    if (graph.judgeFeedback.size > 0) {
        // Recover unambiguous single-speaker legacy aliases from judgeFeedback contributions.
        const manualPreserved = new Map();
        for (const [k, v] of graph.learnedAliases) {
            if (v?.npcId && !v.manual) manualPreserved.set(k, v);
        }
        replayAliases(graph);
        for (const [k, v] of manualPreserved) {
            if (!graph.learnedAliases.has(k)) graph.learnedAliases.set(k, v);
        }
    }
    if (legacyUnscopedCandidates.length) {
        const recoveredTerms = new Set(
            Array.from(graph.learnedAliases.values())
                .filter(v => v?.npcId && !v.legacyUnscoped)
                .map(v => v.term.toLowerCase())
        );
        for (const leg of legacyUnscopedCandidates) {
            const low = leg.term.toLowerCase();
            if (recoveredTerms.has(low)) continue;
            // Cannot safely attribute to one NPC: retain visibly for manual cleanup but never activate in recall.
            graph.learnedAliases.set(low, { ...leg, npcId: '', legacyUnscoped: true });
        }
    }
    graph.autoLeakCorrections = deserializeAutoLeakCorrections(data.autoLeakCorrections);
    graph.coexistBackdrops = deserializeCoexistBackdrops(data.coexistBackdrops);
    graph.recallLog = new Map();
    if (Array.isArray(data.recallLog)) {
        for (const [floorRaw, npcArr] of data.recallLog) {
            const floor = Number(floorRaw);
            if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(npcArr)) continue;
            const floorMap = new Map();
            for (const [nid, ids] of npcArr) {
                if (typeof nid === 'string' && Array.isArray(ids) && ids.length) {
                    floorMap.set(nid, new Set(ids));
                }
            }
            if (floorMap.size > 0) graph.recallLog.set(floor, floorMap);
        }
    }
    graph.timeAnchor = data.timeAnchor && typeof data.timeAnchor === 'object'
        ? { ...data.timeAnchor }
        : null;
    graph.consolidationCooldownKeys = new Set(
        Array.isArray(data.consolidationCooldownKeys)
            ? data.consolidationCooldownKeys.filter(k => typeof k === 'string' && k.trim())
            : []
    );
    graph.consolidationAttempts = new Map();
    graph._lastPromptedConsolidationKey = null;
    graph.commitments = new Map();
    for (const [id,raw] of (Array.isArray(data.commitments) ? data.commitments : [])) {
        const c = normalizeCommitment({...raw,id});
        if (c) graph.commitments.set(id,c);
    }
    graph.swipeBranches = new Map((data.swipeBranches || []).map(([floor, branches]) => [
        Number(floor),
        new Map((branches || []).map(([swipeId, snap]) => [
            String(swipeId),
            {
                events: snap.events || [],
                ...(typeof snap.relationStamp === 'string' && {relationStamp:snap.relationStamp}),
                facts: (snap.facts || []).map(([fid, f]) => [
                    fid,
                    { ...f, isCore: Boolean(f.isCore || f.core), ...narratorFields(f), embedding: f.embedding ? new Float32Array(f.embedding) : null }
                ]),
                edges: (snap.edges || []).map(([nid, fid, e]) => [nid, fid, restoreEdge(e)]),
                ...(Array.isArray(snap.personaEdges) && { personaEdges: snap.personaEdges.filter(Array.isArray)
                    .map(([id, fid, edge]) => [id, fid, readPersonaEdge(fid, edge)])
                    .filter(([, , edge]) => edge) }),
                ...(Array.isArray(snap.rumors) && { rumors: snap.rumors.filter(row =>
                    Array.isArray(row) && row[2]?.learnedAtMsg === Number(floor)) }),
                ...(snap.beliefObservations?.length && { beliefObservations: copyBeliefs(snap.beliefObservations) }),
                presence: snap.presence ? new Set(snap.presence) : null,
                covered: snap.covered,
                ...(Array.isArray(snap.coveredPairs)
                    ? { coveredPairs: snap.coveredPairs.map(([pIdx, pStamp]) => [Number(pIdx), pStamp]) }
                    : {}),
                ...(Array.isArray(snap.profileEdits) && {profileEdits:snap.profileEdits.filter(r=>Array.isArray(r)&&r[1]?.floor===Number(floor))}),
                ...receiptSnapshot(snap,Number(floor)), ...feedbackSnapshot(snap.contributions,Number(floor)),
                ...(Array.isArray(snap.recallLog) && snap.recallLog.length
                    ? { recallLog: snap.recallLog.map(([nid, ids]) => [nid, Array.isArray(ids) ? [...ids] : []]) }
                    : {}),
                ...(Array.isArray(snap.aliasOps) && {aliasOps:snap.aliasOps.filter(r=>Array.isArray(r) &&
                    typeof r[0]==='string' && typeof r[1]==='string' && Number.isSafeInteger(r[2]) && r[2]>0).map(r=>[...r])}),
                ...(Array.isArray(snap.profileOps) && snap.profileOps.length
                    ? {
                        profileOps: snap.profileOps.map(([nid, op]) => {
                            const prev = { ...(op?.prev || {}) };
                            const next = { ...(op?.next || {}) };
                            if (typeof prev.selfTitle === 'string') prev.selfTitle = sanitizeSelfTitle(prev.selfTitle);
                            if (typeof next.selfTitle === 'string') next.selfTitle = sanitizeSelfTitle(next.selfTitle);
                            return [nid, { ...op, prev, next }];
                        })
                    }
                    : {}),
                ...(Array.isArray(snap.npcMetaOps) && snap.npcMetaOps.length
                    ? {
                        npcMetaOps: snap.npcMetaOps.map(([nid, meta]) => [
                            nid,
                            meta && typeof meta === 'object' ? structuredClone(meta) : meta
                        ])
                    }
                    : {}),
                ...(Array.isArray(snap.relationOps) && snap.relationOps.length
                    ? { relationOps: snap.relationOps.map(([nid, target, op]) => [nid, target, { ...op, ...(op?.next && { next: { ...op.next } }) }]) }
                    : {}),
                ...(Array.isArray(snap.selfTitleLogOps) && snap.selfTitleLogOps.length
                    ? { selfTitleLogOps: snap.selfTitleLogOps.map(([nid, entries]) => [nid, Array.isArray(entries) ? entries.map(e => ({ ...e })) : []]) }
                    : {}),
                ...(Array.isArray(snap.addressLogOps) && snap.addressLogOps.length
                    ? { addressLogOps: snap.addressLogOps.map(([owner, target, entries]) => [owner, target, Array.isArray(entries) ? entries.map(e => ({ ...e })) : []]) }
                    : {}),
                ...(snap.commitmentReminders?.length && {commitmentReminders:snap.commitmentReminders.map(r=>({...r}))}),
                ...(Array.isArray(snap.commitmentsCreated) && snap.commitmentsCreated.length
                    ? { commitmentsCreated: snap.commitmentsCreated.map(c => ({ ...c, knowers: [...(c?.knowers || [])], withNpcs: [...(c?.withNpcs || [])], triggerItems: [...(c?.triggerItems || [])] })) }
                    : {}),
                ...(Array.isArray(snap.commitmentsResolved) && snap.commitmentsResolved.length
                    ? { commitmentsResolved: snap.commitmentsResolved.map(r => ({ ...(r || {}) })) }
                    : {})
            }
        ]))
    ]));
    graph.beliefObservations = copyBeliefs(data.beliefObservations);
    mergePersonas(graph, data);
    for (const record of Array.isArray(data.excludedNpcs) ? data.excludedNpcs : []) graph.excludeNpcRecord(record);
    graph.factsByStateKey=new Map();
    for (const f of graph.facts.values()) if (f.state) graph._indexFactState(f);
    if (data.stateSchema!==2) repairStateLinks(graph,{healthOnly:true});
    recordVerifiedRecalls(graph, data.verifiedRecalls);
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    graph._selfTitleCandidates?.clear?.();
    graph._addressCandidates?.clear?.();
    graph.recomputeCurrentStoryTime();
}
