import { retractLoreStage } from './role_profiles.js';
// Explicit author corrections, manual evidence and deduplication.
import { EDGE_PRIORITY, addEvidence, historyOf, rebuildKnowledge } from './knowledge_history.js';
import { mapReceipts, updateReceipts } from './recall_counts.js';
import { updateAllBeliefs } from './perspective_beliefs.js';
import { reconcileRejectedPairs } from './floor_evidence.js';


export function _normalizeFactTagList(graph, raw, { resolveNpc = false } = {}) {
    const list = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string' ? raw.split(/[,，、;；\r\n]+/) : []);
    const out = [];
    const seen = new Set();
    for (const item of list) {
        let clean = String(item ?? '').trim().slice(0, 48);
        if (!clean) continue;
        if (resolveNpc) {
            const resolved = graph.resolveNpcId(clean);
            if (resolved && graph.npcs.has(resolved)) clean = resolved;
        }
        if (seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
        if (out.length >= 24) break;
    }
    return out;
}

export function updateFact(graph, factId, patch = {}) {
    const fact = graph.resolveFactRef(factId);
    if (!fact || !patch || typeof patch !== 'object') return false;
    let changed = false;
    let contentChanged = false;
    if (typeof patch.content === 'string') {
        const nextText = patch.content.trim();
        if (nextText && nextText !== fact.content) {
            retractLoreStage(graph, fact);
            fact.content = nextText;
            delete fact._termsCache;
            fact.embedding = null;
            delete fact.embeddingSpace;
            changed = true;
            contentChanged = true;
        }
    }
    if (typeof patch.isSecret === 'boolean' && patch.isSecret !== Boolean(fact.isSecret)) {
        if (patch.isSecret) retractLoreStage(graph, fact);
        fact.isSecret = patch.isSecret;
        changed = true;
    }
    if (typeof patch.isCore === 'boolean' && patch.isCore !== Boolean(fact.isCore)) {
        fact.isCore = patch.isCore;
        changed = true;
    }
    if (typeof patch.timestamp === 'string') {
        const ts = patch.timestamp.trim();
        if (ts !== (fact.timestamp || '')) {
            fact.timestamp = ts;
            changed = true;
        }
    }
    if (patch.entities !== undefined) {
        const nextEntities = graph._normalizeFactTagList(patch.entities, { resolveNpc: true });
        if (JSON.stringify(nextEntities) !== JSON.stringify(fact.entities || [])) {
            fact.entities = nextEntities;
            fact.authorTags = true;
            delete fact._termsCache;
            changed = true;
        }
    }
    if (patch.keywords !== undefined) {
        const nextKeywords = graph._normalizeFactTagList(patch.keywords);
        if (JSON.stringify(nextKeywords) !== JSON.stringify(fact.keywords || [])) {
            fact.keywords = nextKeywords;
            fact.authorTags = true;
            delete fact._termsCache;
            changed = true;
        }
    }
    if (changed) {
        if (contentChanged) graph.invalidateChaptersByFactIds(new Set([fact.id]));
        if (contentChanged || fact.isCore) graph.unconsolidateEpisodesTouching?.({ factIds: [fact.id] });
        graph.rebuildDerivedIndexes();
    }
    return changed;
}

/**
 * 设置/修改事实的核心记忆标记 (fact.isCore)，支持完整 ID 或 shortId
 */
export function setFactCore(graph, factId, isCore) {
    const fact = graph.resolveFactRef(factId);
    if (!fact || fact.isEpisode) return false;
    const next = Boolean(isCore);
    if (Boolean(fact.isCore) !== next) {
        fact.isCore = next;
        if (next) graph.unconsolidateEpisodesTouching?.({ factIds: [fact.id] });
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return true;
}

/**
 * 单次原子编辑事实本体与指定角色的既有认知边（修复 #5、#21）：
 * 绝不替换原认知边的 learnedAtMsg / sourceType / confidence / learnedTriggers，也不会因切角色误授他人。
 */
export function editFactAndNpcEdge(graph, factId, npcId, { content, isSecret, isCore, timestamp, distortedContent, entities, keywords } = {}) {
    const fact = graph.resolveFactRef(factId);
    if (!fact) return { ok: false, changed: false };
    let changed = false;
    let factContentChanged = false;
    if (typeof content === 'string') {
        const nextText = content.trim();
        if (nextText && nextText !== fact.content) {
            fact.content = nextText;
            delete fact._termsCache;
            fact.embedding = null;
            delete fact.embeddingSpace;
            changed = true;
            factContentChanged = true;
        }
    }
    if (typeof isSecret === 'boolean' && isSecret !== Boolean(fact.isSecret)) {
        fact.isSecret = isSecret;
        changed = true;
    }
    if (typeof isCore === 'boolean' && isCore !== Boolean(fact.isCore)) {
        fact.isCore = isCore;
        changed = true;
    }
    if (typeof timestamp === 'string') {
        const ts = timestamp.trim();
        if (ts !== (fact.timestamp || '')) {
            fact.timestamp = ts;
            changed = true;
        }
    }
    if (entities !== undefined) {
        const nextEntities = graph._normalizeFactTagList(entities, { resolveNpc: true });
        if (JSON.stringify(nextEntities) !== JSON.stringify(fact.entities || [])) {
            fact.entities = nextEntities;
            fact.authorTags = true;
            delete fact._termsCache;
            changed = true;
        }
    }
    if (keywords !== undefined) {
        const nextKeywords = graph._normalizeFactTagList(keywords);
        if (JSON.stringify(nextKeywords) !== JSON.stringify(fact.keywords || [])) {
            fact.keywords = nextKeywords;
            fact.authorTags = true;
            delete fact._termsCache;
            changed = true;
        }
    }
    const resolvedNpc = npcId ? graph.resolveNpcId(npcId) : '';
    let edgeDistortedChanged = false;
    if (resolvedNpc && distortedContent !== undefined) {
        const existingEdge = graph.knowledgeEdges.get(resolvedNpc)?.get(fact.id);
        if (existingEdge) {
            const nextDist = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
            const oldDist = existingEdge.distortedContent || null;
            if (nextDist !== oldDist) {
                if (nextDist) existingEdge.distortedContent = nextDist;
                else delete existingEdge.distortedContent;
                delete existingEdge.distortedEmbedding;
                delete existingEdge.distortedEmbeddingSpace;
                existingEdge.factId = fact.id;
                changed = true;
                edgeDistortedChanged = true;
            }
        }
    }
    if (changed) {
        if (factContentChanged) graph.invalidateChaptersByFactIds(new Set([fact.id]));
        else if (edgeDistortedChanged && resolvedNpc) graph.invalidateChaptersByFactIds(new Set([fact.id]), resolvedNpc);
        graph.rebuildDerivedIndexes();
    }
    return { ok: true, changed, factId: fact.id, npcId: resolvedNpc };
}

export function addManualFact(graph, {
    content,
    messageId = 0,
    npcIds = [],
    sourceType = 'ACTOR',
    sourceNpc = null,
    distortedContent = null,
    isSecret = false,
    timestamp = '',
    entities = []
} = {}) {
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    if (!cleanContent) throw new Error('记忆内容不能为空');
    const floor = messageId !== null && messageId !== undefined && messageId !== '' && Number.isInteger(Number(messageId)) && Number(messageId) >= 0
        ? Number(messageId)
        : 0;
    const resolvedNpcs = [...new Set(
        (Array.isArray(npcIds) ? npcIds : [])
            .map(n => graph.ensureNpc(String(n || '').trim()))
            .filter(Boolean)
    )];
    const validSrc = ['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(sourceType) ? sourceType : 'ACTOR';
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const eventId = `evt_manual_${floor}_${suffix}`;
    const factId = `fact_manual_${floor}_${suffix}`;
    const shortId = graph.nextShortId();
    const mergedEntities = [...new Set([
        ...resolvedNpcs,
        ...(Array.isArray(entities) ? entities.map(e => String(e || '').trim()).filter(Boolean) : [])
    ])];
    graph.events.set(eventId, {
        id: eventId,
        messageId: floor,
        timestamp: typeof timestamp === 'string' ? timestamp.trim() : '',
        participants: resolvedNpcs,
        manual: true
    });
    graph.facts.set(factId, {
        id: factId,
        shortId,
        eventId,
        messageId: floor,
        orderIndex: graph.facts.size,
        content: cleanContent,
        entities: mergedEntities,
        keywords: [],
        isSecret: Boolean(isSecret),
        timestamp: typeof timestamp === 'string' ? timestamp.trim() : '',
        manual: true,
        embedding: null
    });
    const cleanDistorted = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
    for (const nid of resolvedNpcs) {
        if (!graph.knowledgeEdges.has(nid)) graph.knowledgeEdges.set(nid, new Map());
        graph.knowledgeEdges.get(nid).set(factId, {
            factId,
            sourceType: validSrc,
            sourceNpc: sourceNpc ? graph.resolveNpcId(sourceNpc) : null,
            confidence: validSrc === 'RUMOR_FALSE' ? 0.55 : (validSrc === 'HEARSAY' ? 0.8 : 1.0),
            learnedAtMsg: floor,
            manual: true,
            ...(cleanDistorted ? { distortedContent: cleanDistorted } : {})
        });
    }
    graph.rebuildDerivedIndexes();
    return { eventId, factId, shortId, npcIds: resolvedNpcs };
}

export function grantManualKnowledge(graph, npcId, factId, options = {}) {
    const fact = graph.resolveFactRef(factId);
    if (!fact || graph.isFactSourceDeleted(fact)) return false;
    const prevEdge = graph.knowledgeEdges.get(graph.resolveNpcId(npcId))?.get(fact.id);
    const dated = !options.replace && options.learnedAtMsg != null && options.learnedAtMsg !== '';
    const prior = dated ? graph.knowledgeAt(npcId, fact.id, Number(options.learnedAtMsg))
        : prevEdge?.forgotten ? null : prevEdge;
    const { sourceType = prior?.sourceType || 'WITNESS', sourceNpc = prior?.sourceNpc || null,
        distortedContent = prior?.distortedContent || null, learnedAtMsg = prevEdge?.learnedAtMsg,
        confidence = prior?.confidence } = options;
    if (sourceNpc && graph.resolveNpcId(sourceNpc) === graph.resolveNpcId(npcId)) return false;
    if (learnedAtMsg != null && learnedAtMsg !== '' &&
        (!Number.isInteger(Number(learnedAtMsg)) || Number(learnedAtMsg) < (fact.messageId ?? 0))) return false;
    const resolvedNpc = graph.ensureNpc(String(npcId || '').trim());
    if (!resolvedNpc) return false;
    const validSrc = ['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(sourceType) ? sourceType : 'WITNESS';
    if (!graph.knowledgeEdges.has(resolvedNpc)) graph.knowledgeEdges.set(resolvedNpc, new Map());
    const hasLearnedArg = learnedAtMsg !== null && learnedAtMsg !== undefined && learnedAtMsg !== '';
    const parsedLearned = hasLearnedArg ? Number(learnedAtMsg) : NaN;
    const factFloor = Number.isInteger(fact.messageId) ? fact.messageId : 0;
    const floor = Number.isInteger(parsedLearned) && parsedLearned >= factFloor
        ? parsedLearned
        : factFloor;
    const hasConfArg = confidence !== null && confidence !== undefined && confidence !== '';
    const parsedConf = hasConfArg ? Number(confidence) : NaN;
    const resolvedConf = Number.isFinite(parsedConf)
        ? Math.min(1, Math.max(0, parsedConf))
        : (validSrc === 'RUMOR_FALSE' ? 0.55 : (validSrc === 'HEARSAY' ? 0.8 : 1.0));
    const cleanDistorted = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
    const edge = {
        factId: fact.id,
        sourceType: validSrc,
        sourceNpc: sourceNpc ? graph.resolveNpcId(sourceNpc) : null,
        confidence: resolvedConf,
        learnedAtMsg: floor,
        manual: true,
        ...(validSrc === 'INFERRED' && prior?.basisFactIds && {basisFactIds: [...prior.basisFactIds]}),
        ...(validSrc === prior?.sourceType && prior.noticedCue && {noticedCue: prior.noticedCue}),
        ...(cleanDistorted ? { distortedContent: cleanDistorted } : {}),
        ...(Array.isArray(prior?.learnedTriggers) ? { learnedTriggers: [...prior.learnedTriggers] } : {}),
        ...(Array.isArray(prior?.negativeTriggers) ? { negativeTriggers: [...prior.negativeTriggers] } : {}),
        ...(Number.isInteger(prior?.noiseCount) && prior.noiseCount > 0 ? { noiseCount: prior.noiseCount } : {}),
        ...(Number.isInteger(prior?.hitCount) && prior.hitCount > 0 ? { hitCount: prior.hitCount } : {}),
        ...(Number.isInteger(prior?.staleCount) && prior.staleCount > 0 ? { staleCount: prior.staleCount } : {}),
        ...(prior?.leakFlag && typeof prior.leakFlag === 'object' ? { leakFlag: { ...prior.leakFlag } } : {})
    };
    let updated;
    if (options.replace && prior) {
        const accounts = historyOf(prior);
        // Several accounts can have the same speaker, text and floor.
        const index = accounts.findLastIndex(r => r.learnedAtMsg === prior.learnedAtMsg &&
            r.sourceType === prior.sourceType && r.sourceNpc === prior.sourceNpc &&
            r.distortedContent === prior.distortedContent && r.manual === prior.manual &&
            r.confidence === prior.confidence);
        if (index < 0) return false;
        accounts[index] = edge;
        updated = rebuildKnowledge(accounts);
    } else updated = addEvidence(prevEdge, edge);
    graph.knowledgeEdges.get(resolvedNpc).set(fact.id, updated);
    if (fact.narratorBackground) { fact.narratorBackground = false; fact.narratorChoice = 'off'; }
    if (fact.authorRevoked) fact.authorRevoked = fact.authorRevoked.filter(id => id !== resolvedNpc);
    reconcileRejectedPairs(graph, graph.events.get(fact.eventId), { pairs: [{ npcId: resolvedNpc, factId: fact.id }], floor: factFloor });
    if (prevEdge) graph.invalidateChaptersByFactIds(new Set([fact.id]), resolvedNpc);
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function resolveAuditDuplicate(graph, keepFactId, dropFactId) {
    const keep = graph.resolveFactRef(keepFactId);
    const drop = graph.resolveFactRef(dropFactId);
    if (!keep || !drop || keep.id === drop.id) return false;

    // 重定向被删副本上的覆盖链（supersededBy / supersedesFactId）与推断依据（basisFactIds），防止旧状态复活
    if (drop.supersededBy && drop.supersededBy !== keep.id && !keep.supersededBy) {
        keep.supersededBy = drop.supersededBy;
    }
    if (drop.supersedesFactId && drop.supersedesFactId !== keep.id && !keep.supersedesFactId) {
        keep.supersedesFactId = drop.supersedesFactId;
    }
    for (const f of graph.facts.values()) {
        if (f.id === drop.id) continue;
        if (f.supersedesFactId === drop.id) {
            if (f.id === keep.id) delete f.supersedesFactId;
            else {
                f.supersedesFactId = keep.id;
                if (!keep.supersededBy) keep.supersededBy = f.id;
            }
        }
        if (f.supersededBy === drop.id) {
            if (f.id === keep.id) delete f.supersededBy;
            else f.supersededBy = keep.id;
        }
    }
    for (const [, edges] of graph.knowledgeEdges) {
        const dEdge = edges.get(drop.id);
        if (dEdge) {
            const kEdge = edges.get(keep.id);
            if (!kEdge || (EDGE_PRIORITY[dEdge.sourceType] || 0) > (EDGE_PRIORITY[kEdge.sourceType] || 0)) {
                edges.set(keep.id, { ...dEdge, factId: keep.id });
            }
            edges.delete(drop.id);
        }
        for (const edge of edges.values()) {
            if (Array.isArray(edge.basisFactIds) && edge.basisFactIds.includes(drop.id)) {
                edge.basisFactIds = [...new Set(edge.basisFactIds.map(bid => (bid === drop.id ? keep.id : bid)).filter(bid => bid !== edge.factId))];
            }
        }
    }
    // The retained duplicate is now the source of every affected version.
    const receiptMerge = {fact: id => id === drop.id ? keep.id : id};
    updateReceipts(graph, receiptMerge);
    const move = v => { if (v?.factId === drop.id) v.factId = keep.id; };
    const redirect = c => {
        move(c);
        for (const version of c.history || []) move(version);
    };
    for (const c of graph.commitments.values()) redirect(c);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        const own = snap.facts?.find(([id])=>id===drop.id)?.[1];
        if (own && (own.messageId!==drop.messageId || own.content!==drop.content)) continue;
        if (snap.verifiedRecalls?.length) snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, receiptMerge);
        for (const c of snap.commitmentsCreated || []) redirect(c);
        for (const row of snap.commitmentsResolved || []) move(row.version);
    }
    updateAllBeliefs(graph, row => row.factId === drop.id ? { ...row, factId: keep.id } : row);
    return graph.removeFact(drop.id);
}
