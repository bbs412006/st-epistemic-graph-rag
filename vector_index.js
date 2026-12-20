// Embedding work scoped to live facts and distorted accounts.
import { validEmbedding } from './graph_primitives.js';


export function pendingEmbeddingTargets(graph, space, dimension, distortedOnly = false) {
    const targets = [];
    if (!distortedOnly) for (const [id, fact] of graph.facts) {
        if (!graph.isFactSourceDeleted(fact) && fact.content?.trim() &&
            (fact.embeddingSpace !== space || !validEmbedding(fact.embedding,dimension))) {
            targets.push({id, target:fact, text:fact.content});
        }
    }
    for (const [npc, edges] of graph.knowledgeEdges) {
        for (const [id, edge] of edges) {
            if (edge.distortedContent?.trim() && !edge.forgotten && graph.facts.has(id) &&
                !graph.isFactSourceDeleted(graph.facts.get(id)) && (edge.distortedEmbeddingSpace !== space ||
                !validEmbedding(edge.distortedEmbedding,dimension))) {
                targets.push({npc, id, target:edge, text:edge.distortedContent});
            }
        }
    }
    return targets;
}

export function embeddingUpdates(graph, targets, vectors, space, dimension) {
    const updates = new Map();
    for (const [i,{npc,id,target,text}] of targets.entries()) {
        const live = npc ? graph.knowledgeEdges.get(npc)?.get(id) : graph.facts.get(id);
        if (live !== target || live.forgotten || !graph.facts.has(id) || graph.isFactSourceDeleted(graph.facts.get(id)) ||
            text !== (npc ? live.distortedContent : live.content) ||
            !validEmbedding(vectors[i],dimension)) continue;
        const vector = new Float32Array(vectors[i]);
        updates.set(target, npc ? {distortedEmbedding:vector,distortedEmbeddingSpace:space}
            : {embedding:vector,embeddingSpace:space});
    }
    return updates;
}

export function commitEmbeddingUpdates(graph, updates) {
    if (!updates.size) return 0;
    for (const [target, patch] of updates) Object.assign(target,patch);
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return updates.size;
}

export async function ensureDistortedEmbeddings(graph, {signal, active} = {}) {
    const provider = graph.embedder;
    const space = provider?.spaceId, revision = provider?.revision;
    const current = () => !signal?.aborted && (!active || active()) && provider === graph.embedder &&
        provider.spaceId === space && provider.revision === revision;
    if (!space || provider.enabled === false || !current()) return 0;
    const targets = graph.pendingEmbeddingTargets(space,provider.dimension,true);
    if (!targets.length) return 0;
    const texts = targets.map(e => e.text);
    let vectors = [];
    if (typeof provider.embedTexts === 'function') {
        vectors = (await provider.embedTexts(texts,{signal})) || [];
    } else if (typeof provider.embedText === 'function') {
        for (const t of texts) {
            if (!current()) return 0;
            vectors.push(await provider.embedText(t,{signal}));
        }
    }
    if (!current()) return 0;
    return graph.commitEmbeddingUpdates(graph.embeddingUpdates(targets,vectors,space,provider.dimension));
}

export function getLegacyUnboundVectors(graph, expectedDim) {
    const list = [];
    for (const fact of graph.facts.values()) {
        if (fact.embedding && !fact.embeddingSpace && fact.content?.trim().length >= 8) {
            if (!expectedDim || fact.embedding.length === expectedDim) {
                list.push({
                    id: fact.id,
                    content: fact.content,
                    embedding: fact.embedding,
                    embeddingSpace: fact.embeddingSpace
                });
            }
        }
    }
    return list;
}

export function bindLegacyEmbeddingSpace(graph, spaceId, expectedDim, staged = null) {
    if (!spaceId || !Number.isInteger(expectedDim) || expectedDim < 1) return 0;
    const updates = staged || new Map();
    for (const fact of graph.facts.values()) {
        if (!fact.embeddingSpace && validEmbedding(fact.embedding,expectedDim)) {
            updates.set(fact,{embeddingSpace:spaceId});
        }
    }
    return staged ? updates.size : graph.commitEmbeddingUpdates(updates);
}
