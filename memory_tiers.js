// Four-tier memory classification (core / long_term / episodic / transient)
// and reversible low-value memory compaction.
// Original facts and epistemic edges are NEVER deleted; compacted memories
// simply exit routine recall and can be restored individually or in bulk.

export const MEMORY_TIERS = Object.freeze(['core', 'long_term', 'episodic', 'transient']);
export const MEMORY_TIER_LABELS = Object.freeze({
    core: '核心记忆',
    long_term: '长期记忆',
    episodic: '阶段记忆',
    transient: '临时记忆'
});

const TRANSIENT_AMBIENT_RE = /(?:天气|阳光|微风|月光|灯火|茶水|喝了口茶|端起茶杯|倒了杯水|点点头|摇摇头|叹了口气|沉默片刻|看了看窗外|走过走廊|坐了下来|站起身|吃晚饭|吃早饭|闲聊了几句|寒暄)/u;
const HIGH_VALUE_EVENT_RE = /(?:身份|真实身份|秘密|真相|背叛|约定|承诺|立誓|发誓|揭穿|暴露|死亡|遇害|暗杀|中毒|受伤|痊愈|逃亡|被捕|结盟|决裂|密道|钥匙|密码|遗书|令牌|皇室|王室|继承)/u;

export function collectProtectedAnchorFactIds(graph) {
    const anchors = new Set();
    if (!graph) return anchors;
    // Active commitments anchor their source facts
    for (const c of graph.commitments?.values() || []) {
        if (!c || ['fulfilled', 'cancelled', 'breached'].includes(c.status)) continue;
        if (c.factId) anchors.add(c.factId);
        for (const h of c.history || []) {
            if (h?.factId) anchors.add(h.factId);
        }
        for (const fid of c.linkedFactIds || []) {
            if (fid) anchors.add(fid);
        }
    }
    // Active subjective relations anchor their keyFactIds / evidenceFactId
    for (const npc of graph.npcs?.values() || []) {
        if (!npc?.relations) continue;
        for (const rel of Object.values(npc.relations)) {
            if (!rel || typeof rel !== 'object') continue;
            for (const fid of rel.keyFactIds || []) if (fid) anchors.add(fid);
            for (const rev of rel.revisions || []) {
                if (!rev || rev.revoked) continue;
                if (rev.evidenceFactId) anchors.add(rev.evidenceFactId);
                for (const fid of rev.keyFactIds || []) if (fid) anchors.add(fid);
            }
        }
    }
    return anchors;
}

function summarizeFactEdges(graph, factId) {
    let knowers = 0;
    let hasManualEdge = false;
    let hasHitOrTrigger = false;
    let hasEpistemicNuance = false;
    let maxNoise = 0;
    let maxStale = 0;
    let touchesProtagonist = false;
    for (const [npcId, edges] of graph?.knowledgeEdges || []) {
        const e = edges?.get(factId);
        if (!e || e.forgotten) continue;
        knowers++;
        if (graph.isProtagonistId?.(npcId)) touchesProtagonist = true;
        if (e.manual) hasManualEdge = true;
        if ((e.hitCount || 0) > 0 || (Array.isArray(e.learnedTriggers) && e.learnedTriggers.length > 0)) {
            hasHitOrTrigger = true;
        }
        if (e.distortedContent || e.conflictRumor || e.sourceType === 'INFERRED' || e.sourceType === 'RUMOR_FALSE' || e.noticedCue) {
            hasEpistemicNuance = true;
        }
        if ((e.noiseCount || 0) > maxNoise) maxNoise = e.noiseCount;
        if ((e.staleCount || 0) > maxStale) maxStale = e.staleCount;
    }
    return { knowers, hasManualEdge, hasHitOrTrigger, hasEpistemicNuance, maxNoise, maxStale, touchesProtagonist };
}

/**
 * 确定性四层记忆分类：
 * - core：核心记忆（显式 isCore、人工记录、重大转折、身份揭晓、关键承诺锚点）
 * - long_term：长期记忆（关系锚点、状态/能力/伤势/档案变更、秘密/悬疑、认知失真/传言/推断、高命中或重要经历）
 * - episodic：阶段记忆（折叠大事件、具有明确人物/实体交互的连续情节）
 * - transient：临时记忆（低价值日常动作、短期环境描写、无状态/关系/秘密/承诺关联且高噪声或低实体细节）
 */
export function classifyMemoryTier(graph, fact, edge = null, { anchors = null } = {}) {
    if (!fact) return 'transient';
    if (MEMORY_TIERS.includes(fact.memoryTier)) return fact.memoryTier;

    const anchorSet = anchors || collectProtectedAnchorFactIds(graph);
    const content = String(edge?.distortedContent || fact.content || '').trim();
    const imp = Number(fact.importance) || 0;

    // 1. 核心记忆 (core)
    if (fact.isCore || fact.manual || edge?.manual) return 'core';
    if (fact.identityQuote || imp >= 5) return 'core';

    // 2. 长期记忆 (long_term)
    if (anchorSet.has(fact.id)) return 'long_term';
    if (fact.isSecret || fact.subtle || fact.narrative?.status === 'open') return 'long_term';
    if (fact.state || fact.roleChange || fact.sheetProof || fact.category === 'relation') return 'long_term';
    if (imp >= 4 || HIGH_VALUE_EVENT_RE.test(content)) return 'long_term';
    if (edge) {
        if ((edge.hitCount || 0) >= 1 || (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length > 0)) {
            return 'long_term';
        }
        if (edge.distortedContent || edge.conflictRumor || edge.sourceType === 'INFERRED' || edge.sourceType === 'RUMOR_FALSE') {
            return 'long_term';
        }
    } else if (graph) {
        const edgeStats = summarizeFactEdges(graph, fact.id);
        if (edgeStats.hasManualEdge) return 'core';
        if (edgeStats.hasHitOrTrigger || edgeStats.hasEpistemicNuance) return 'long_term';
    }

    // 3. 阶段记忆 (episodic) vs 临时记忆 (transient)
    if (fact.isEpisode) return 'episodic';

    const noise = edge ? (edge.noiseCount || 0) : (graph ? summarizeFactEdges(graph, fact.id).maxNoise : 0);
    const stale = edge ? (edge.staleCount || 0) : (graph ? summarizeFactEdges(graph, fact.id).maxStale : 0);
    if (noise >= 2 || stale >= 2) return 'transient';

    const namedEntities = (Array.isArray(fact.entities) ? fact.entities : [])
        .map(e => String(e || '').trim())
        .filter(e => e.length >= 2);
    const ev = graph?.events?.get(fact.eventId);
    const participantCount = Array.isArray(ev?.participants) ? ev.participants.length : 0;

    // 明确环境/琐碎动作且重要度不高 -> transient
    if (TRANSIENT_AMBIENT_RE.test(content) && imp <= 2) return 'transient';
    // 极短/无实体且低重要度的纯过场句 -> transient（但主角参与且有多人物或实体互动时保守归为 episodic，绝不误杀主角重要经历）
    if (imp <= 1 && namedEntities.length <= 1 && participantCount <= 1 && content.length <= 36) {
        return 'transient';
    }
    if (imp <= 2 && namedEntities.length === 0 && content.length <= 42) {
        return 'transient';
    }

    return 'episodic';
}

/**
 * 判断一条事实是否可安全进入「可逆自动精简（休眠退出常规召回）」：
 * 严守主角防误杀闸门，绝不精简核心/长期/阶段/近期/人工/高价值/带反馈命中的事实。
 */
export function isFactEligibleForCompaction(graph, fact, { currentFloor = Infinity, minAgeFloors = 18, anchors = null } = {}) {
    if (!fact || fact.compacted || fact.isEpisode || fact.consolidatedInto) return false;
    if (fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) return false;
    if (fact.isCore || fact.manual || fact.authorOriginalContent) return false;
    if (fact.isSecret || fact.subtle || fact.state || fact.roleChange || fact.sheetProof) return false;
    if (fact.narrative?.status === 'open' || fact.supersededBy) return false;

    const floor = Number.isInteger(fact.messageId) ? fact.messageId : 0;
    if (Number.isFinite(currentFloor) && (currentFloor - floor) < minAgeFloors) return false;

    const anchorSet = anchors || collectProtectedAnchorFactIds(graph);
    if (anchorSet.has(fact.id)) return false;

    const edgeStats = summarizeFactEdges(graph, fact.id);
    if (edgeStats.hasManualEdge || edgeStats.hasHitOrTrigger || edgeStats.hasEpistemicNuance) return false;

    const tier = classifyMemoryTier(graph, fact, null, { anchors: anchorSet });
    if (tier !== 'transient') return false;

    // 主角记忆采用更保守的老化窗口，防止主角关键过渡细节被过早精简
    if (edgeStats.touchesProtagonist && Number.isFinite(currentFloor) && (currentFloor - floor) < Math.max(minAgeFloors, 24) && edgeStats.maxNoise < 2) {
        return false;
    }

    return true;
}

/**
 * 执行长期记忆可逆自动精简：
 * 将老化且确认为 transient 的低价值记录标记为 compacted（退出常规召回），
 * 完整保留原始事实与所有角色知情边，随时支持单条或全部一键恢复。
 */
export function compactTransientMemories(graph, {
    currentFloor = null,
    minAgeFloors = 18,
    minFactsThreshold = 40,
    maxCompactPerRun = 60,
    force = false,
    dryRun = false
} = {}) {
    const result = { checked: 0, compacted: 0, candidates: [], skippedBelowThreshold: false, changed: false };
    if (!graph?.facts?.size) return result;

    let maxFloor = Number.isInteger(currentFloor) ? currentFloor : 0;
    let activeFactCount = 0;
    for (const f of graph.facts.values()) {
        if (!f || f.sourceDeleted || graph.isFactSourceDeleted?.(f)) continue;
        if (Number.isInteger(f.messageId) && f.messageId > maxFloor) maxFloor = f.messageId;
        if (!f.compacted && !f.consolidatedInto && !f.supersededBy) activeFactCount++;
    }
    if (!force && activeFactCount < minFactsThreshold) {
        result.skippedBelowThreshold = true;
        return result;
    }

    const anchors = collectProtectedAnchorFactIds(graph);
    const eligible = [];
    for (const f of graph.facts.values()) {
        if (!f || f.compacted || f.sourceDeleted || graph.isFactSourceDeleted?.(f)) continue;
        result.checked++;
        if (isFactEligibleForCompaction(graph, f, { currentFloor: maxFloor, minAgeFloors, anchors })) {
            const stats = summarizeFactEdges(graph, f.id);
            eligible.push({
                fact: f,
                reason: stats.maxNoise >= 2
                    ? '多次判定为低相关噪音，已可逆精简退出常规召回'
                    : stats.maxStale >= 2
                        ? '已过时且低价值，已可逆精简退出常规召回'
                        : '老化临时细节，已可逆精简退出常规召回'
            });
        }
    }

    // 优先精简最旧的临时细节
    eligible.sort((a, b) => (a.fact.messageId - b.fact.messageId) || ((a.fact.orderIndex ?? 0) - (b.fact.orderIndex ?? 0)));
    const picked = eligible.slice(0, Math.max(1, maxCompactPerRun));
    const now = Date.now();
    for (const { fact, reason } of picked) {
        result.candidates.push({ factId: fact.id, shortId: fact.shortId || fact.id, floor: fact.messageId, reason });
        if (!dryRun) {
            fact.compacted = {
                atFloor: maxFloor,
                tier: 'transient',
                reason,
                ts: now
            };
            result.compacted++;
            result.changed = true;
        }
    }
    if (result.changed) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return result;
}

export function restoreCompactedMemory(graph, factId) {
    const fact = graph?.resolveFactRef ? graph.resolveFactRef(factId) : graph?.facts?.get(factId);
    if (!fact || !fact.compacted) return false;
    delete fact.compacted;
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function restoreAllCompactedMemories(graph) {
    if (!graph?.facts?.size) return 0;
    let restored = 0;
    for (const fact of graph.facts.values()) {
        if (fact?.compacted) {
            delete fact.compacted;
            restored++;
        }
    }
    if (restored > 0) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return restored;
}

export function setFactMemoryTier(graph, factId, tier) {
    const fact = graph?.resolveFactRef ? graph.resolveFactRef(factId) : graph?.facts?.get(factId);
    if (!fact) return false;
    if (!tier || tier === 'auto') {
        let changed = false;
        if (fact.memoryTier) {
            if (fact.memoryTier === 'core' && fact._tierSetCore) {
                fact.isCore = false;
            }
            delete fact.memoryTier;
            delete fact._tierSetCore;
            changed = true;
        }
        if (changed) {
            graph.graphVersion++;
            graph._episodeCache?.clear?.();
            return true;
        }
        return false;
    }
    if (!MEMORY_TIERS.includes(tier)) return false;
    fact.memoryTier = tier;
    if (tier !== 'transient' && fact.compacted) delete fact.compacted;
    if (tier === 'core' && !fact.isCore) {
        fact.isCore = true;
        fact._tierSetCore = true;
    } else if (tier !== 'core') {
        if (fact.isCore) fact.isCore = false;
        delete fact._tierSetCore;
    }
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function listCompactedMemories(graph, npcId = '') {
    if (!graph?.facts?.size) return [];
    const resolved = npcId ? (graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId)) : '';
    const npcEdges = resolved ? graph.knowledgeEdges?.get(resolved) : null;
    const out = [];
    for (const fact of graph.facts.values()) {
        if (!fact?.compacted || graph.isFactSourceDeleted?.(fact)) continue;
        if (resolved && !npcEdges?.has(fact.id)) continue;
        out.push({
            factId: fact.id,
            shortId: fact.shortId || fact.id,
            messageId: fact.messageId,
            content: String(fact.content || '').slice(0, 140),
            compacted: { ...fact.compacted }
        });
    }
    return out.sort((a, b) => (b.messageId - a.messageId));
}

export function rollbackCompactedAtFloor(graph, floorIndex) {
    if (!graph?.facts?.size) return 0;
    let restored = 0;
    for (const fact of graph.facts.values()) {
        if (fact?.compacted && fact.compacted.atFloor === floorIndex) {
            delete fact.compacted;
            restored++;
        }
    }
    return restored;
}

export function shiftCompactedAfterDelete(graph, deletedIndex) {
    if (!graph?.facts?.size) return;
    for (const fact of graph.facts.values()) {
        if (!fact?.compacted) continue;
        if (fact.compacted.atFloor === deletedIndex) delete fact.compacted;
        else if (fact.compacted.atFloor > deletedIndex) fact.compacted.atFloor--;
    }
}

export function truncateCompactedFromFloor(graph, minFloor) {
    if (!graph?.facts?.size) return;
    for (const fact of graph.facts.values()) {
        if (fact?.compacted && fact.compacted.atFloor >= minFloor) {
            delete fact.compacted;
        }
    }
}
