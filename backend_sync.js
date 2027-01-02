import { verifiedPersonaForRow } from './persona_identity.js';

export const BACKEND_BACKUP_KEY = 'epistemic_graph_backup_v1';
export const BACKEND_BACKUP_SCHEMA = 1;
export const BACKEND_BACKUP_MAX_BYTES = 4 * 1024 * 1024;

// Records an intentional empty snapshot as well as detecting truncated lists.
// The counts live outside the body so a missing graph is never a request to reset.
export function graphSnapshotCounts(data) {
    return ['facts','events','npcs','knowledgeEdges','personas','commitments','swipeBranches','floorSummaries']
        .map(name => data?.[name]?.length ?? 0);
}

function floorSummaryTotalChars(data) {
    if (!Array.isArray(data?.floorSummaries)) return 0;
    let total = 0;
    for (const item of data.floorSummaries) {
        const rec = Array.isArray(item) ? item[1] : item;
        if (!rec || typeof rec !== 'object') continue;
        if (Number.isFinite(Number(rec.totalChars))) {
            total += Math.max(0, Number(rec.totalChars));
        } else if (Array.isArray(rec.segments)) {
            for (const seg of rec.segments) {
                if (typeof seg?.text === 'string') total += seg.text.length;
            }
        }
    }
    return total;
}

export function utf8ByteLength(text) {
    const str = String(text ?? '');
    return typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(str).length
        : str.length;
}

function stripFactEmbeddings(fact) {
    if (!fact || typeof fact !== 'object') return fact;
    const { embedding, embeddingSpace, _termsCache, ...rest } = fact;
    return rest;
}

function stripEdgeEmbeddings(edge) {
    if (!edge || typeof edge !== 'object') return edge;
    const { distortedEmbedding, distortedEmbeddingSpace, _termsCache, ...rest } = edge;
    if (Array.isArray(rest.history)) rest.history = rest.history.map(stripEdgeEmbeddings);
    return rest;
}

function snapshotActor(actor) {
    if (!actor || typeof actor !== 'object') return actor;
    return {
        ...actor,
        ...(Array.isArray(actor.aliases) && { aliases: [...actor.aliases] }),
        ...(actor.relations && { relations: structuredClone(actor.relations) }),
        ...(Array.isArray(actor.knowledge) && {
            knowledge: actor.knowledge.map(([id, edge]) => [id, stripEdgeEmbeddings(edge)])
        })
    };
}

/**
 * 深拷贝序列化图谱并剥离全部向量字段，生成轻量纯 JSON 安全对象。
 * @param {object} serialized
 * @returns {object}
 */
export function stripEmbeddingsFromSerialized(serialized) {
    if (!serialized || typeof serialized !== 'object') return {};
    const out = {
        ...(serialized.stateSchema===2 && {stateSchema:2}),
        ...([1,2].includes(serialized.roleSchema) && {roleSchema:serialized.roleSchema}),
        ...(Array.isArray(serialized._floorStamps) ? { _floorStamps: [...serialized._floorStamps] } : {}),
        ...(Array.isArray(serialized._staleInline) && serialized._staleInline.length
            ? { _staleInline: serialized._staleInline.map(([floor, hashes]) => [floor, [...hashes]]) } : {}),
        factSeq: Number.isFinite(serialized.factSeq) ? serialized.factSeq : 0,
        ...(serialized.followupImport && { followupImport: { ...serialized.followupImport } }),
        ...(Array.isArray(serialized.beliefObservations) && serialized.beliefObservations.length
            ? { beliefObservations: serialized.beliefObservations.map(r => ({ ...r })) } : {}),
        ...(Array.isArray(serialized.excludedNpcs) && serialized.excludedNpcs.length ? {excludedNpcs:serialized.excludedNpcs.map(n=>({...n,aliases:[...(n.aliases||[])]}))} : {}),
        ...(Array.isArray(serialized.archivedNpcs) && serialized.archivedNpcs.length ? { archivedNpcs: [...serialized.archivedNpcs] } : {}),
        ...(Array.isArray(serialized.personas) && serialized.personas.length ? {
            personas: serialized.personas.map(([id, actor]) => [id, snapshotActor(actor)])
        } : {}),
        ...(serialized.activePersonaId ? { activePersonaId: serialized.activePersonaId } : {}),
        ...(Array.isArray(serialized.personaFloors) && serialized.personaFloors.length ? {
            personaFloors: serialized.personaFloors.map(([floor, id]) => [floor, id])
        } : {}),
        npcs: Array.isArray(serialized.npcs) ? serialized.npcs.map(([k, v]) => [k, snapshotActor(v)]) : [],
        entities: Array.isArray(serialized.entities) ? serialized.entities.map(([k, arr]) => [k, Array.isArray(arr) ? [...arr] : []]) : [],
        events: Array.isArray(serialized.events) ? serialized.events.map(([k, v]) => [k, v ? { ...v } : v]) : [],
        facts: Array.isArray(serialized.facts) ? serialized.facts.map(([k, v]) => [k, stripFactEmbeddings(v)]) : [],
        knowledgeEdges: Array.isArray(serialized.knowledgeEdges)
            ? serialized.knowledgeEdges.map(([npcId, edgeList]) => [
                npcId,
                Array.isArray(edgeList) ? edgeList.map(([fid, e]) => [fid, stripEdgeEmbeddings(e)]) : []
            ])
            : [],
        messagePresence: Array.isArray(serialized.messagePresence)
            ? serialized.messagePresence.map(([msgId, arr]) => [msgId, Array.isArray(arr) ? [...arr] : []])
            : [],
        coveredFloors: Array.isArray(serialized.coveredFloors) ? serialized.coveredFloors.map(([k, v]) => [k, v]) : [],
        // A missing field belongs to a pre-counter backup. Keep an explicit
        // empty array so loading a cleared graph won't replay older logs.
        ...(Array.isArray(serialized.verifiedRecalls) && { verifiedRecalls: structuredClone(serialized.verifiedRecalls) }),
        ...(Array.isArray(serialized.judgeFeedback) && { judgeFeedback: structuredClone(serialized.judgeFeedback) }),
        ...(Array.isArray(serialized.learnedAliases) && { learnedAliases: structuredClone(serialized.learnedAliases) }),
        ...(Array.isArray(serialized.autoLeakCorrections) && { autoLeakCorrections: structuredClone(serialized.autoLeakCorrections) }),
        ...(Array.isArray(serialized.floorSummaries) && serialized.floorSummaries.length
            ? { floorSummaries: structuredClone(serialized.floorSummaries) } : {}),
        ...(Array.isArray(serialized.recallLog) && serialized.recallLog.length ? {
            recallLog: serialized.recallLog.map(([floor, npcArr]) => [
                floor,
                Array.isArray(npcArr) ? npcArr.map(([nid, ids]) => [nid, Array.isArray(ids) ? [...ids] : []]) : []
            ])
        } : {}),
        ...(serialized.timeAnchor && typeof serialized.timeAnchor === 'object' ? { timeAnchor: { ...serialized.timeAnchor } } : {}),
        ...(Array.isArray(serialized.commitments) && serialized.commitments.length ? {
            commitments: serialized.commitments.map(([cid, c]) => [
                cid,
                c && typeof c === 'object'
                    ? {
                        ...c,
                        knowers: Array.isArray(c.knowers) ? [...c.knowers] : [],
                        withNpcs: Array.isArray(c.withNpcs) ? [...c.withNpcs] : [],
                        triggerItems: Array.isArray(c.triggerItems) ? [...c.triggerItems] : []
                    }
                    : c
            ])
        } : {}),
        swipeBranches: Array.isArray(serialized.swipeBranches)
            ? serialized.swipeBranches.map(([floor, branches]) => [
                floor,
                Array.isArray(branches)
                    ? branches.map(([swipeId, snap]) => [
                        swipeId,
                        snap && typeof snap === 'object'
                            ? {
                                ...snap,
                                ...(Array.isArray(snap.beliefObservations)
                                    ? { beliefObservations: snap.beliefObservations.map(r => ({ ...r })) } : {}),
                                events: Array.isArray(snap.events) ? snap.events.map(([k, v]) => [k, v ? { ...v } : v]) : [],
                                facts: Array.isArray(snap.facts) ? snap.facts.map(([fid, f]) => [fid, stripFactEmbeddings(f)]) : [],
                                edges: Array.isArray(snap.edges) ? snap.edges.map(([nid, fid, e]) => [nid, fid, stripEdgeEmbeddings(e)]) : [],
                                ...(Array.isArray(snap.personaEdges) ? {
                                    personaEdges: snap.personaEdges.map(([id, fid, e]) => [id, fid, stripEdgeEmbeddings(e)])
                                } : {}),
                                ...(Array.isArray(snap.relationOps) ? {
                                    relationOps: structuredClone(snap.relationOps)
                                } : {}),
                                presence: Array.isArray(snap.presence) ? [...snap.presence] : (snap.presence ?? null),
                                ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs.map(pair => [...pair]) } : {}),
                                ...(snap.floorSummary && typeof snap.floorSummary === 'object'
                                    ? { floorSummary: structuredClone(snap.floorSummary) } : {}),
                                ...(Array.isArray(snap.verifiedRecalls) && { verifiedRecalls: structuredClone(snap.verifiedRecalls) }),
                                ...(Array.isArray(snap.recallLog) && snap.recallLog.length
                                    ? { recallLog: snap.recallLog.map(([nid, ids]) => [nid, Array.isArray(ids) ? [...ids] : []]) }
                                    : {})
                            }
                            : snap
                    ])
                    : []
            ])
            : []
    };
    return out;
}

const _oversizedBackupCache = new Map();
const MAX_OVERSIZED_CACHE = 16;

export function resetOversizedBackupCache(scopeKey = '') {
    if (!scopeKey) {
        _oversizedBackupCache.clear();
        return;
    }
    _oversizedBackupCache.delete(String(scopeKey));
}

/**
 * 打包用于写入酒馆 chatMetadata 的轻量备份信封，并校验体积上限。
 */
export function buildBackendBackupEnvelope(
    serialized,
    { uid = '', ownerChatId = '', revision = 1, updatedAt = Date.now(), maxBytes = BACKEND_BACKUP_MAX_BYTES, _returnStripped = false } = {}
) {
    if (!validGraph(serialized,{})) return {ok:false,reason:'invalid_graph'};
    const stripped = stripEmbeddingsFromSerialized(serialized);
    const counts = graphSnapshotCounts(serialized);
    const envelope = {
        schema: BACKEND_BACKUP_SCHEMA,
        uid: String(uid || ''),
        ...(ownerChatId ? { ownerChatId: String(ownerChatId) } : {}),
        revision: Number.isFinite(Number(revision)) ? Number(revision) : 1,
        updatedAt: Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : Date.now(),
        counts,
        graph: stripped
    };
    const bytes = utf8ByteLength(JSON.stringify(envelope));
    if (bytes > maxBytes) {
        return { ok: false, reason: 'too_large', bytes, maxBytes, ...(_returnStripped ? { _stripped: stripped, _counts: counts } : {}) };
    }
    return { ok: true, envelope, bytes };
}

function cloneVector(vec) {
    if (!vec) return null;
    if (vec instanceof Float32Array) return new Float32Array(vec);
    if (Array.isArray(vec) && vec.length) return new Float32Array(vec);
    return null;
}

/**
 * 从本地 IndexedDB 序列化数据中无损回挂向量到目标图谱副本（严格校验 id + 内容一致）。
 */
export function reattachLocalEmbeddings(targetSerialized, localSerialized) {
    if (!targetSerialized || typeof targetSerialized !== 'object') return targetSerialized;
    const base = {
        ...targetSerialized,
        facts: Array.isArray(targetSerialized.facts) ? targetSerialized.facts.map(([k, v]) => [k, v ? { ...v } : v]) : [],
        knowledgeEdges: Array.isArray(targetSerialized.knowledgeEdges)
            ? targetSerialized.knowledgeEdges.map(([npcId, list]) => [
                npcId,
                Array.isArray(list) ? list.map(([fid, e]) => [fid, e ? { ...e } : e]) : []
            ])
            : []
    };
    if (!localSerialized || typeof localSerialized !== 'object') return base;

    const localFacts = new Map();
    if (Array.isArray(localSerialized.facts)) {
        for (const [fid, fact] of localSerialized.facts) {
            if (!fact || typeof fact !== 'object') continue;
            const vec = cloneVector(fact.embedding);
            if (vec) {
                localFacts.set(fid, {
                    content: fact.content,
                    embedding: vec,
                    embeddingSpace: fact.embeddingSpace ?? null
                });
            }
        }
    }

    const localEdges = new Map();
    if (Array.isArray(localSerialized.knowledgeEdges)) {
        for (const [npcId, edgeList] of localSerialized.knowledgeEdges) {
            if (!Array.isArray(edgeList)) continue;
            for (const [fid, edge] of edgeList) {
                if (!edge || typeof edge !== 'object') continue;
                const vec = cloneVector(edge.distortedEmbedding);
                if (vec && edge.distortedContent) {
                    localEdges.set(`${npcId}\u0000${fid}`, {
                        distortedContent: edge.distortedContent,
                        distortedEmbedding: vec,
                        distortedEmbeddingSpace: edge.distortedEmbeddingSpace ?? null
                    });
                }
            }
        }
    }

    for (const [, fact] of base.facts) {
        if (!fact || fact.embedding) continue;
        const cached = localFacts.get(fact.id);
        if (cached && cached.content === fact.content) {
            fact.embedding = new Float32Array(cached.embedding);
            if (cached.embeddingSpace !== undefined) fact.embeddingSpace = cached.embeddingSpace;
        }
    }

    for (const [npcId, edgeList] of base.knowledgeEdges) {
        if (!Array.isArray(edgeList)) continue;
        for (const [fid, edge] of edgeList) {
            if (!edge || edge.distortedEmbedding || !edge.distortedContent) continue;
            const cached = localEdges.get(`${npcId}\u0000${fid}`);
            if (cached && cached.distortedContent === edge.distortedContent) {
                edge.distortedEmbedding = new Float32Array(cached.distortedEmbedding);
                if (cached.distortedEmbeddingSpace !== undefined) {
                    edge.distortedEmbeddingSpace = cached.distortedEmbeddingSpace;
                }
            }
        }
    }

    return base;
}

/**
 * 从本地 IndexedDB 记录（或 loadGraphByMeta 结果）提取 _syncMeta 与图谱本体。
 */
export function extractLocalSyncMeta(localRecord) {
    if (!localRecord || typeof localRecord !== 'object') {
        return { data: null, uid: '', revision: 0, updatedAt: 0 };
    }
    const data = 'graph' in localRecord ? localRecord.graph : localRecord;
    const meta = data?._syncMeta ?? localRecord._syncMeta;
    if ((meta != null && !Number.isSafeInteger(meta.revision)) ||
        !validGraph(data,meta ?? {},meta == null)) {
        return { data: null, uid: '', revision: 0, updatedAt: 0 };
    }
    const uid = String(meta?.uid || localRecord.uid || '');
    const revision = meta?.revision ?? 0;
    const updatedAt = meta?.updatedAt ?? (Number.isFinite(localRecord.updatedAt) ? localRecord.updatedAt : 0);
    return { data, uid, revision, updatedAt };
}

const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
const pairs = (rows, valid) => Array.isArray(rows) && rows.every(pair =>
    Array.isArray(pair) && pair.length === 2 && pair[0] != null && valid(pair[1], pair[0]));

function validGraph(g, meta, legacy = false) {
    if (!record(g) || !record(meta)) return false;
    for (const key of ['revision','updatedAt']) {
        if (key in meta && (!Number.isSafeInteger(meta[key]) || meta[key] < 0)) return false;
    }
    for (const key of ['uid','ownerChatId']) {
        if (key in meta && typeof meta[key] !== 'string') return false;
    }
    const counts = graphSnapshotCounts(g);
    if ('counts' in meta && (!Array.isArray(meta.counts) ||
        (meta.counts.length !== counts.length && meta.counts.length !== 7) ||
        meta.counts.some((n,i)=>n!==counts[i]))) return false;
    // Pre-sync local records could be sparse. Never promote an empty fragment.
    const sparse = legacy && counts.slice(0,3).some(n=>n>0);
    const factIds = new Set();
    for (const key of ['facts','events','npcs']) {
        if (sparse && !(key in g)) continue;
        const seen = key === 'facts' ? factIds : new Set();
        if (!pairs(g[key],(row,id)=>{
            if (!record(row) || seen.has(id) || (row.id != null && row.id !== id)) return false;
            seen.add(id);
            return key !== 'facts' || typeof row.content === 'string';
        })) return false;
    }
    // Older snapshots have no counts. A structurally valid but truncated facts
    // array would leave live evidence attached to missing facts. Check each
    // direct reference, including private versions, before comparing revisions.
    // Alternate replies have a separate fact namespace, not the active one.
    const known = id => factIds.has(id);
    const list = ids => Array.isArray(ids) && ids.every(known);
    const evidence = edges => pairs(edges,(edge,id) =>
        record(edge) && known(id) && (edge.factId == null || edge.factId === id));
    const validVersion = v => record(v) && (v.factId == null || known(v.factId));
    if ('knowledgeEdges' in g && !pairs(g.knowledgeEdges,evidence)) return false;
    if ('personas' in g && !pairs(g.personas,p=>record(p) && (!('knowledge' in p) || evidence(p.knowledge)))) return false;
    if ('entities' in g && !pairs(g.entities,list)) return false;
    if ('commitments' in g && !pairs(g.commitments,c=>validVersion(c) &&
        (c.history == null || (Array.isArray(c.history) && c.history.every(validVersion))))) return false;
    if ('beliefObservations' in g && (!Array.isArray(g.beliefObservations) || !g.beliefObservations.every(validVersion))) return false;
    if ('recallLog' in g && !pairs(g.recallLog,rows=>pairs(rows,list))) return false;
    if ('verifiedRecalls' in g && (!Array.isArray(g.verifiedRecalls) ||
        !g.verifiedRecalls.every(r=>pairs(r?.holders,list)))) return false;
    if (g.npcs?.some(([,npc]) => Array.isArray(npc.chapters) &&
        npc.chapters.some(ch => ch?.factIds != null && !list(ch.factIds)))) return false;
    if ('swipeBranches' in g && !pairs(g.swipeBranches, branches=>pairs(branches, record))) return false;
    if ('floorSummaries' in g && !pairs(g.floorSummaries, row => record(row) && (!('segments' in row) || Array.isArray(row.segments)))) return false;
    return true;
}

function sharedDifferences(left,right) {
    // Object key order, local-only vectors and retry queues are not conflicts.
    const a=stripEmbeddingsFromSerialized(left), b=stripEmbeddingsFromSerialized(right);
    if (JSON.stringify(a)===JSON.stringify(b)) return [];
    const canonical=value=>JSON.stringify(value,(_,v)=>
        record(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
    return [...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>
        JSON.stringify(a[k])!==JSON.stringify(b[k]) && canonical(a[k])!==canonical(b[k]));
}

// Older local vector saves could include a user turn appended after the
// last shared save. The existing source prefix must still be exact. Never
// infer an edit, deletion, changed speaker, assistant reply or swipe here.
export function verifiedIndexDrift(local,remote,fields,rows,stamp) {
    if (!fields?.length || fields.some(k=>!['personaFloors','_floorStamps'].includes(k)) ||
        !rows?.length || !local._syncMeta?.updatedAt || local._syncMeta.updatedAt!==remote.updatedAt) return false;
    const stored=remote.graph, a=local._floorStamps, b=stored._floorStamps;
    if (!Array.isArray(a) || !Array.isArray(b) || !b.length || b.length>a.length || a.length>rows.length) return false;
    for (let i=0;i<rows.length;i++) {
        if (i<a.length && a[i]!==stamp(rows[i])) return false;
        if (i<b.length && b[i]!==a[i]) return false;
        if (i>=b.length && (!rows[i]?.is_user || rows[i].is_system)) return false;
    }
    const current=local.personaFloors || [], previous=stored.personaFloors || [];
    if (!Array.isArray(current) || !Array.isArray(previous) || previous.length>current.length) return false;
    let user=0;
    for (let i=0;i<rows.length;i++) {
        if (!rows[i]?.is_user || rows[i].is_system) continue;
        const pair=current[user];
        if (!Array.isArray(pair) || pair.length!==2 || pair[0]!==i || !pair[1]) return false;
        if (user<previous.length) {
            if (JSON.stringify(previous[user])!==JSON.stringify(pair)) return false;
        } else if (i<b.length) return false;
        if (pair[1]!==verifiedPersonaForRow(local.personas?.length ? local.personas : local.npcs,rows[i])) return false;
        user++;
    }
    return user===current.length && (current.length>previous.length || a.length>b.length);
}

/**
 * 仲裁本地 IndexedDB 与酒馆后端 chatMetadata 快照，返回最优图谱与双向同步方向。
 */
export function resolveBestGraphSnapshot(localRecord, backendEnvelope, {chatId, uid, mainChatId} = {}) {
    const local = extractLocalSyncMeta(localRecord);
    const hasLocal = Boolean(local.data);
    const hasBackend = backendEnvelope != null;
    const block = reason => ({source:'blocked', reason, data:null, needLocalSave:false, needBackendSave:false});
    if (localRecord != null && !hasLocal) return block('本地图谱结构或修订信息损坏');
    if (hasBackend && (backendEnvelope.schema !== BACKEND_BACKUP_SCHEMA || !Number.isSafeInteger(backendEnvelope.revision) ||
        !validGraph(backendEnvelope.graph,backendEnvelope))) return block('后端快照版本、结构或修订信息异常');
    const ids = [uid,localRecord?.uid,localRecord?.branchedFromUid,local.uid,backendEnvelope?.uid].filter(Boolean);
    if (ids.some(id=>typeof id !== 'string') || new Set(ids).size > 1) return block('本地、聊天与后端的图谱 UID 不一致');
    const owner = backendEnvelope?.ownerChatId;
    // A renamed independent branch has three names: parent, old owner, and
    // destination. Require the original alias and the exact same revision on
    // both sides. The equal-revision comparison below also checks the contents.
    const branchRename = chatId && mainChatId && owner && owner !== mainChatId && owner !== chatId &&
        uid && localRecord?.needsBranchClone && localRecord.renamedFrom === owner &&
        localRecord.branchedFromChatId === owner && localRecord.branchedFromUid === uid &&
        local.uid === uid && backendEnvelope.uid === uid && local.revision > 0 &&
        local.revision === backendEnvelope.revision;
    if (mainChatId && localRecord?.renamedFrom && !branchRename)
        return block('分支改名证据与原图谱不一致');
    if (chatId && owner && owner !== chatId) {
        // Only an identified parent or a confirmed rename may supply another
        // chat's snapshot. An alias alone cannot prove a change of ownership.
        const rename = !mainChatId && uid && uid === backendEnvelope.uid &&
            (!hasLocal || localRecord.renamedFrom === owner);
        const branch = owner === mainChatId && (!hasLocal || localRecord.needsBranchClone);
        if (!branch && !rename && !branchRename) return block('后端快照属于其他聊天');
    }
    if (mainChatId && localRecord?.branchedFromChatId && localRecord.branchedFromChatId !== mainChatId && !branchRename)
        return block('本地图谱与分支来源不一致');

    if (!hasLocal && !hasBackend) {
        return {
            source: 'none',
            data: null,
            revision: 0,
            updatedAt: 0,
            needLocalSave: false,
            needBackendSave: false
        };
    }

    if (!hasLocal && hasBackend) {
        return {
            source: 'backend',
            data: backendEnvelope.graph,
            revision: Number(backendEnvelope.revision) || 1,
            updatedAt: Number(backendEnvelope.updatedAt) || 0,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (hasLocal && !hasBackend) {
        return {
            source: 'local',
            data: local.data,
            revision: local.revision || 0,
            updatedAt: local.updatedAt || 0,
            needLocalSave: false,
            needBackendSave: true
        };
    }

    const backendRev = Number(backendEnvelope.revision) || 0;
    const backendUpdated = Number(backendEnvelope.updatedAt) || 0;
    const localRev = local.revision || 0;
    const localUpdated = local.updatedAt || 0;

    // Equal revisions must agree, regardless of device clock skew. Neither
    // divergent copy is safe to overwrite or to use for a later implicit save.
    if (backendRev===localRev) {
        const differences=sharedDifferences(local.data,backendEnvelope.graph);
        if (differences.length) {
            const recoverable=Boolean(chatId && uid && owner===chatId && backendEnvelope.uid===uid &&
                local.uid===uid && localRecord?.uid===uid && !localRecord.needsBranchClone && !localRecord.renamedFrom &&
                !localRecord.legacyKey && localRev>0 && Number.isSafeInteger(localRev+1));
            return {...block('本地与后端修订号相同但内容不同'),differences,recoverable};
        }
    }
    if (chatId && backendRev !== localRev) {
        const remoteWins = backendRev > localRev;
        const newer = remoteWins ? backendEnvelope.graph : local.data;
        const older = remoteWins ? local.data : backendEnvelope.graph;
        const counts = remoteWins ? backendEnvelope.counts : newer._syncMeta?.counts;
        if (!counts && !graphSnapshotCounts(newer).some(Boolean) && graphSnapshotCounts(older).some(Boolean))
            return block('新版为空，缺少可核验的清空记录');
    }

    if (backendRev > localRev) {
        return {
            source: 'backend',
            data: reattachLocalEmbeddings(backendEnvelope.graph, local.data),
            revision: backendRev,
            updatedAt: backendUpdated,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (localRev > backendRev) {
        return {
            source: 'local',
            data: local.data,
            revision: localRev,
            updatedAt: localUpdated,
            needLocalSave: false,
            needBackendSave: true
        };
    }

    return {
        source: 'local',
        data: local.data,
        revision: localRev,
        updatedAt: localUpdated,
        needLocalSave: false,
        needBackendSave: false
    };
}


// Schema 2 is used only when the legacy uncompressed envelope would exceed
// the metadata limit. Bounded streaming decompression protects against bombs.
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
function toBase64(bytes) {
    let binary = '';
    for (let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(binary);
}
async function readBounded(stream, limit) {
    const reader=stream.getReader(), chunks=[];
    let total=0;
    try {
        for(;;){
            const {done,value}=await reader.read();
            if(done) break;
            total+=value.byteLength;
            if(total>limit) { await reader.cancel(); throw Error('图谱快照超出解压安全上限'); }
            chunks.push(value);
        }
    } finally { reader.releaseLock(); }
    const bytes=new Uint8Array(total);
    let offset=0;
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    return bytes;
}
export async function buildBackendBackupEnvelopeAsync(serialized, opts={}) {
    const maxBytes = opts.maxBytes ?? BACKEND_BACKUP_MAX_BYTES;
    const scopeKey = String(opts.uid || opts.ownerChatId || '').trim();
    if (scopeKey && _oversizedBackupCache.has(scopeKey)) {
        const prev = _oversizedBackupCache.get(scopeKey);
        const curCounts = graphSnapshotCounts(serialized);
        const curFacts = curCounts[0] || 0;
        const curEdges = curCounts[3] || 0;
        const curSummaries = curCounts[7] || 0;
        const curSummaryChars = floorSummaryTotalChars(serialized);
        if (curFacts >= prev.facts && curEdges >= prev.edges &&
            curSummaries >= (prev.summaries || 0) && curSummaryChars >= (prev.summaryChars || 0) &&
            maxBytes <= prev.maxBytes) {
            return { ok: false, reason: 'too_large', bytes: prev.bytes, maxBytes, cached: true };
        }
        _oversizedBackupCache.delete(scopeKey);
    }
    const plain = buildBackendBackupEnvelope(serialized, { ...opts, _returnStripped: true });
    const stripped = plain._stripped;
    const counts = plain._counts;
    delete plain._stripped;
    delete plain._counts;
    const rememberOversized = (bytes) => {
        if (!scopeKey) return;
        const c = counts || graphSnapshotCounts(serialized);
        _oversizedBackupCache.set(scopeKey, {
            facts: c[0] || 0,
            edges: c[3] || 0,
            summaries: c[7] || 0,
            summaryChars: floorSummaryTotalChars(serialized),
            bytes,
            maxBytes
        });
        if (_oversizedBackupCache.size > MAX_OVERSIZED_CACHE) {
            const oldest = _oversizedBackupCache.keys().next().value;
            if (oldest !== undefined) _oversizedBackupCache.delete(oldest);
        }
    };
    if (plain.reason !== 'too_large' || typeof CompressionStream !== 'function' || typeof btoa !== 'function') {
        if (plain.reason === 'too_large') rememberOversized(plain.bytes || 0);
        return plain;
    }
    if (plain.bytes > MAX_UNCOMPRESSED_BYTES) {
        rememberOversized(plain.bytes);
        return plain;
    }
    const graph = stripped || stripEmbeddingsFromSerialized(serialized);
    const raw = new TextEncoder().encode(JSON.stringify(graph));
    if (raw.length > MAX_UNCOMPRESSED_BYTES) {
        rememberOversized(raw.length);
        return plain;
    }
    try {
        const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
        const compressed = await readBounded(stream, maxBytes);
        const envelope = {
            schema: 2, encoding: 'gzip-base64', uid: String(opts.uid || ''),
            ...(opts.ownerChatId ? { ownerChatId: String(opts.ownerChatId) } : {}),
            revision: Number(opts.revision ?? 1), updatedAt: Number(opts.updatedAt ?? Date.now()),
            counts: counts || graphSnapshotCounts(serialized), uncompressedBytes: raw.length, graphGzip: toBase64(compressed)
        };
        const bytes = utf8ByteLength(JSON.stringify(envelope));
        if (bytes <= maxBytes) return { ok: true, envelope, bytes, compressed: true };
        rememberOversized(bytes);
        return plain;
    } catch {
        rememberOversized(plain.bytes || raw.length);
        return plain;
    }
}
export async function decodeBackendBackupEnvelope(envelope) {
    if(envelope == null || envelope.schema === BACKEND_BACKUP_SCHEMA) return envelope;
    if(envelope.schema!==2) throw Error('无法识别后端图谱快照版本');
    if(envelope.encoding!=='gzip-base64' || typeof envelope.graphGzip!=='string' ||
        envelope.graphGzip.length>BACKEND_BACKUP_MAX_BYTES ||
        !Number.isSafeInteger(envelope.uncompressedBytes)||envelope.uncompressedBytes<0||
        envelope.uncompressedBytes>MAX_UNCOMPRESSED_BYTES) throw Error('压缩图谱快照格式无效');
    if(typeof DecompressionStream!=='function') throw Error('浏览器不支持图谱解压，请使用较新浏览器');
    const input=Uint8Array.from(atob(envelope.graphGzip),c=>c.charCodeAt(0));
    const raw=await readBounded(new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip')),envelope.uncompressedBytes);
    if(raw.length!==envelope.uncompressedBytes) throw Error('图谱快照长度不匹配');
    const graph=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    if(!graph||!Array.isArray(graph.facts)||!Array.isArray(graph.events)||!Array.isArray(graph.knowledgeEdges)) throw Error('压缩图谱缺少必要字段');
    const {graphGzip,encoding,uncompressedBytes,...meta}=envelope;
    return {...meta,schema:1,graph};
}
