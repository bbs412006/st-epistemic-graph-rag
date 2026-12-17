export const BACKEND_BACKUP_KEY = 'epistemic_graph_backup_v1';
export const BACKEND_BACKUP_SCHEMA = 1;
export const BACKEND_BACKUP_MAX_BYTES = 4 * 1024 * 1024;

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
        ...(Array.isArray(serialized._floorStamps) ? { _floorStamps: [...serialized._floorStamps] } : {}),
        ...(Array.isArray(serialized._staleInline) && serialized._staleInline.length
            ? { _staleInline: serialized._staleInline.map(([floor, hashes]) => [floor, [...hashes]]) } : {}),
        factSeq: Number.isFinite(serialized.factSeq) ? serialized.factSeq : 0,
        ...(serialized.followupImport && { followupImport: { ...serialized.followupImport } }),
        ...(Array.isArray(serialized.beliefObservations) && serialized.beliefObservations.length
            ? { beliefObservations: serialized.beliefObservations.map(r => ({ ...r })) } : {}),
        ...(Array.isArray(serialized.roleStates) && serialized.roleStates.length
            ? { roleStates: serialized.roleStates.map(r => ({ ...r })) } : {}),
        ...(Array.isArray(serialized.excludedNpcs) && serialized.excludedNpcs.length ? {excludedNpcs:serialized.excludedNpcs.map(n=>({...n,aliases:[...(n.aliases||[])]}))} : {}),
        ...(Array.isArray(serialized.personas) && serialized.personas.length ? {
            personas: serialized.personas.map(([id, actor]) => [id, snapshotActor(actor)]),
            activePersonaId: serialized.activePersonaId || null,
            personaFloors: (serialized.personaFloors || []).map(([floor, id]) => [floor, id])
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
                                ...(Array.isArray(snap.roleStates) ? { roleStates: snap.roleStates.map(r => ({ ...r })) } : {}),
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

/**
 * 打包用于写入酒馆 chatMetadata 的轻量备份信封，并校验体积上限。
 */
export function buildBackendBackupEnvelope(
    serialized,
    { uid = '', ownerChatId = '', revision = 1, updatedAt = Date.now(), maxBytes = BACKEND_BACKUP_MAX_BYTES } = {}
) {
    const envelope = {
        schema: BACKEND_BACKUP_SCHEMA,
        uid: String(uid || ''),
        ...(ownerChatId ? { ownerChatId: String(ownerChatId) } : {}),
        revision: Number.isFinite(Number(revision)) ? Number(revision) : 1,
        updatedAt: Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : Date.now(),
        graph: stripEmbeddingsFromSerialized(serialized)
    };
    const bytes = utf8ByteLength(JSON.stringify(envelope));
    if (bytes > maxBytes) {
        return { ok: false, reason: 'too_large', bytes, maxBytes };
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
    const data = localRecord.graph && typeof localRecord.graph === 'object' ? localRecord.graph : localRecord;
    const hasGraphBody = Boolean(
        data && typeof data === 'object' && (
            Array.isArray(data.facts) ||
            Array.isArray(data.events) ||
            Array.isArray(data.npcs) ||
            data._syncMeta
        )
    );
    if (!hasGraphBody) {
        return { data: null, uid: '', revision: 0, updatedAt: 0 };
    }
    const meta = data._syncMeta || localRecord._syncMeta || {};
    const uid = String(meta.uid || localRecord.uid || '');
    const revision = Number.isFinite(Number(meta.revision)) ? Number(meta.revision) : 0;
    const updatedAt = Number.isFinite(Number(meta.updatedAt))
        ? Number(meta.updatedAt)
        : (Number.isFinite(Number(localRecord.updatedAt)) ? Number(localRecord.updatedAt) : 0);
    return { data, uid, revision, updatedAt };
}

function isValidBackendEnvelope(envelope) {
    return Boolean(
        envelope &&
        typeof envelope === 'object' &&
        envelope.schema === BACKEND_BACKUP_SCHEMA &&
        envelope.graph &&
        typeof envelope.graph === 'object'
    );
}

/**
 * 仲裁本地 IndexedDB 与酒馆后端 chatMetadata 快照，返回最优图谱与双向同步方向。
 */
export function resolveBestGraphSnapshot(localRecord, backendEnvelope) {
    const local = extractLocalSyncMeta(localRecord);
    const hasLocal = Boolean(local.data);
    const hasBackend = isValidBackendEnvelope(backendEnvelope);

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

    if (backendRev > localRev || (backendRev === localRev && backendUpdated > localUpdated)) {
        return {
            source: 'backend',
            data: reattachLocalEmbeddings(backendEnvelope.graph, local.data),
            revision: backendRev,
            updatedAt: backendUpdated,
            needLocalSave: true,
            needBackendSave: false
        };
    }

    if (localRev > backendRev || (localRev === backendRev && localUpdated > backendUpdated)) {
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
    const plain=buildBackendBackupEnvelope(serialized,opts);
    if(plain.ok || typeof CompressionStream!=='function' || typeof btoa!=='function') return plain;
    if(plain.bytes>MAX_UNCOMPRESSED_BYTES) return plain;
    const graph=stripEmbeddingsFromSerialized(serialized);
    const raw=new TextEncoder().encode(JSON.stringify(graph));
    const maxBytes=opts.maxBytes??BACKEND_BACKUP_MAX_BYTES;
    if(raw.length>MAX_UNCOMPRESSED_BYTES) return plain;
    try{
        const stream=new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
        const compressed=await readBounded(stream,maxBytes);
        const envelope={schema:2,encoding:'gzip-base64',uid:String(opts.uid||''),
            ...(opts.ownerChatId?{ownerChatId:String(opts.ownerChatId)}:{}),
            revision:Number(opts.revision??1),updatedAt:Number(opts.updatedAt??Date.now()),
            uncompressedBytes:raw.length,graphGzip:toBase64(compressed)};
        const bytes=utf8ByteLength(JSON.stringify(envelope));
        return bytes<=maxBytes?{ok:true,envelope,bytes,compressed:true}:plain;
    }catch{return plain;}
}
export async function decodeBackendBackupEnvelope(envelope) {
    if(!envelope || envelope.schema!==2) return envelope;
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
