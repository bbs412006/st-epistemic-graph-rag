// Pure read-only projection of all persisted Haro data for the Data Explorer UI.
// Zero SillyTavern runtime imports and strictly masks all credentials / API keys.
import { PROFILE_FIELDS, sanitizeSelfTitle } from './graph_primitives.js';
import { formatChronicleCodeIndex, chroniclePlainText } from './floor_chronicles.js';

const SOURCE_TYPE_LABELS = {
    ACTOR: '亲身经历',
    WITNESS: '亲眼目击',
    TOLD: '当面告知',
    HEARSAY: '间接转述',
    INFERRED: '线索推测',
    INFERENCE: '线索推测',
    RUMOR_FALSE: '传闻谣言',
    RUMOR: '传闻谣言',
    WORLD: '世界常识',
    MANUAL: '手动授予',
    SUMMARY: '归档概括'
};

const IMPORTANCE_LABELS = {
    core: '核心记忆',
    long: '长期记忆',
    long_term: '长期记忆',
    stage: '阶段记忆',
    episodic: '阶段记忆',
    temp: '临时细节',
    transient: '临时细节'
};

const MEMORY_TIER_TO_BUCKET = {
    core: 'core',
    long_term: 'long',
    long: 'long',
    episodic: 'stage',
    stage: 'stage',
    transient: 'temp',
    temp: 'temp'
};

const BELIEF_STANCE_LABELS = {
    aware: '知晓',
    unaware: '不知情',
    pretending: '装作不知',
    unsure: '不确定',
    suspected_knowing: '疑似知情'
};

const LEAK_KIND_STATUS_LABELS = {
    leak: '已自动隔离',
    stale_link: '过时已关联',
    noise_merge: '冗余已合并'
};

const BUILD_MODE_LABELS = {
    hybrid: '混合模式（副接口优先，回退内联）',
    background: '纯后台副接口静默建图',
    inline: '仅主模型内联建图'
};

const API_MODE_LABELS = {
    inherit: '复用主接口连接',
    tavern: '酒馆主模型',
    profile: '酒馆连接档',
    'openai-compatible': '自定义端点',
    'rerank-api': '专业精排接口',
    disabled: '已关闭'
};

function clip(val, max = 360) {
    const str = String(val ?? '').trim();
    return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

function approxBytes(obj) {
    try {
        const str = JSON.stringify(obj);
        return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str).length : str.length;
    } catch {
        return 0;
    }
}

function summarizeApi(kind, cfg = {}, keyState = '') {
    const mode = cfg?.mode || (kind === 'vector' ? 'disabled' : kind === 'analysis' ? 'inherit' : kind === 'rerank' ? 'rerank-api' : 'tavern');
    let endpoint = '';
    if (mode === 'openai-compatible' || mode === 'rerank-api') {
        try {
            const u = new URL(String(cfg.baseUrl || '').trim());
            endpoint = u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '');
        } catch {
            endpoint = clip(cfg.baseUrl || '', 60);
        }
    } else if (mode === 'profile') {
        endpoint = cfg.profileId ? `连接档 ${clip(cfg.profileId, 32)}` : '未选连接档';
    }
    const configured = mode === 'disabled' ? false
        : mode === 'tavern' || mode === 'inherit' ? true
        : mode === 'profile' ? Boolean(String(cfg.profileId || '').trim())
        : Boolean(String(cfg.baseUrl || '').trim() && String(cfg.model || '').trim());
    const hasSavedKey = Boolean(
        (typeof cfg?.savedApiKey === 'string' && cfg.savedApiKey.trim()) ||
        cfg?.vault ||
        (typeof keyState === 'string' && /已保存|本次会话|已解锁/.test(keyState))
    );
    return {
        kind,
        mode,
        modeLabel: API_MODE_LABELS[mode] || mode,
        model: clip(cfg?.model || '', 80),
        endpoint,
        apiFormat: cfg?.apiFormat || 'auto',
        stream: cfg?.stream === true,
        disableThinking: cfg?.disableThinking === true,
        thinkingLevel: cfg?.thinkingLevel || '',
        maxOutputTokens: Number.isFinite(Number(cfg?.maxOutputTokens)) && Number(cfg.maxOutputTokens) > 0 ? Number(cfg.maxOutputTokens) : null,
        configured,
        keyMasked: (mode === 'openai-compatible' || mode === 'rerank-api')
            ? (hasSavedKey ? '已保存（脱敏）' : '未保存/免密')
            : '无需独立密钥'
    };
}

const PROFILE_FIELD_LABELS = {
    identity: '身份',
    selfTitle: '自我称谓',
    role: '职业与职务',
    affiliation: '所属势力',
    appearance: '外貌与穿戴',
    status: '当前处境',
    health: '伤势与健康',
    items: '持有物品',
    publicTraits: '公开印象',
    privateTraits: '内在底细'
};
const DYNAMIC_PROFILE_KEYS = new Set(['status', 'health', 'items']);

function buildActorsSection(graph) {
    const activePersonaId = graph?.activePersonaId || null;
    const archivedSet = graph?.archivedNpcs instanceof Set ? graph.archivedNpcs : new Set();
    const npcs = [];
    for (const [id, npc] of graph?.npcs?.entries() || []) {
        if (!npc || typeof npc !== 'object') continue;
        const edgeMap = graph.knowledgeEdges?.get(id);
        let heldCount = 0;
        let forgottenCount = 0;
        let rumorCount = 0;
        if (edgeMap) {
            for (const [fid, edge] of edgeMap) {
                const fact = graph.facts?.get(fid);
                if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
                if (edge?.forgotten || fact.authorRevoked?.includes(id)) {
                    forgottenCount++;
                } else {
                    heldCount++;
                    if (edge?.sourceType === 'RUMOR' || edge?.sourceType === 'RUMOR_FALSE' || edge?.distortedContent) rumorCount++;
                }
            }
        }
        const profile = npc.profile || {};
        const projectedProfile = typeof graph.getNpcProfile === 'function' ? graph.getNpcProfile(id) : profile;
        const selfTitle = sanitizeSelfTitle(projectedProfile?.selfTitle ?? profile.selfTitle);
        const selfTitleVariants = Array.isArray(projectedProfile?.selfTitleVariants)
            ? projectedProfile.selfTitleVariants.filter(v => v && v !== selfTitle)
            : [];
        const profilePairs = [];
        for (const key of (Array.isArray(PROFILE_FIELDS) ? PROFILE_FIELDS : [])) {
            const v = key === 'selfTitle' ? selfTitle : profile[key];
            if (typeof v === 'string' && v.trim()) {
                profilePairs.push({
                    key,
                    label: PROFILE_FIELD_LABELS[key] || key,
                    value: clip(v, 140),
                    isDynamic: DYNAMIC_PROFILE_KEYS.has(key)
                });
            }
        }
        const projectedRels = typeof graph.getNpcRelationsAtFloor === 'function'
            ? (graph.getNpcRelationsAtFloor(id, Infinity) || {})
            : (npc.relations || {});
        const relations = [];
        for (const [target, rel] of Object.entries(projectedRels)) {
            if (!rel || typeof rel !== 'object') continue;
            const addrVariants = Array.isArray(rel.addressVariants)
                ? rel.addressVariants.filter(v => v && v !== rel.addressAs)
                : [];
            relations.push({
                target,
                targetName: graph.npcs?.get(target)?.name || target,
                kind: rel.kind || '',
                stance: rel.stance || '',
                trust: rel.trust || '',
                addressAs: rel.addressAs || '',
                ...(addrVariants.length ? { addressVariants: addrVariants } : {}),
                note: clip(rel.note || '', 120)
            });
        }
        const chapters = Array.isArray(npc.chapters) ? npc.chapters.map(ch => ({
            id: ch.id || '',
            title: clip(ch.title || ch.summary || '阶段结晶', 80),
            summary: clip(ch.summary || '', 260),
            floorRange: Array.isArray(ch.floorRange) ? [...ch.floorRange] : [],
            factCount: Array.isArray(ch.factIds) ? ch.factIds.length : 0
        })) : [];
        npcs.push({
            id,
            name: npc.name || id,
            isProtagonist: Boolean(npc.isProtagonist || (activePersonaId && id === activePersonaId)),
            archived: Boolean(npc.archived || archivedSet.has(id)),
            aliases: Array.isArray(npc.aliases) ? [...npc.aliases] : [],
            selfTitle,
            ...(selfTitleVariants.length ? { selfTitleVariants } : {}),
            abilities: Array.isArray(npc.abilities) ? [...npc.abilities] : [],
            heldCount,
            forgottenCount,
            rumorCount,
            profilePairs,
            relations,
            chapters
        });
    }
    npcs.sort((a, b) => Number(b.isProtagonist) - Number(a.isProtagonist) || Number(a.archived) - Number(b.archived) || b.heldCount - a.heldCount || a.name.localeCompare(b.name, 'zh'));

    const personaSeen = new Set();
    const personas = [];
    const pushPersona = (pid, actor, heldOverride = null) => {
        if (!pid || !actor || typeof actor !== 'object' || personaSeen.has(pid)) return;
        personaSeen.add(pid);
        const edgeMap = graph.knowledgeEdges?.get(pid);
        const knowledgeCount = heldOverride != null
            ? heldOverride
            : (edgeMap instanceof Map ? edgeMap.size
                : (actor.knowledge instanceof Map ? actor.knowledge.size
                    : (Array.isArray(actor.knowledge) ? actor.knowledge.length : 0)));
        const pProf = typeof graph.getNpcProfile === 'function' ? graph.getNpcProfile(pid) : actor.profile;
        const pSelfTitle = sanitizeSelfTitle(pProf?.selfTitle ?? actor.profile?.selfTitle);
        const pSelfVariants = Array.isArray(pProf?.selfTitleVariants)
            ? pProf.selfTitleVariants.filter(v => v && v !== pSelfTitle)
            : [];
        personas.push({
            id: pid,
            name: actor.name || pid,
            active: pid === activePersonaId,
            aliases: Array.isArray(actor.aliases) ? [...actor.aliases] : [],
            selfTitle: pSelfTitle,
            ...(pSelfVariants.length ? { selfTitleVariants: pSelfVariants } : {}),
            knowledgeCount,
            relationCount: actor.relations ? Object.keys(actor.relations).length : 0
        });
    };
    for (const row of npcs) {
        if (row.isProtagonist || graph?.isProtagonistId?.(row.id)) {
            row.isProtagonist = true;
            pushPersona(row.id, graph.npcs?.get(row.id) || row, row.heldCount);
        }
    }
    for (const [pid, actor] of graph?.personas?.entries() || []) {
        pushPersona(pid, actor);
    }
    const personaFloors = [...(graph?.personaFloors?.entries() || [])]
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([floor, pid]) => ({ floor: Number(floor), personaId: pid, name: graph.personas?.get(pid)?.name || graph.npcs?.get(pid)?.name || pid }));

    const excluded = [...(graph?.excludedNpcs?.values() || [])].map(n => ({
        id: n.id || '',
        name: n.name || n.id || '',
        aliases: Array.isArray(n.aliases) ? [...n.aliases] : [],
        reason: n.reason || ''
    }));

    return {
        activeNpcCount: npcs.filter(n => !n.archived).length,
        archivedNpcCount: npcs.filter(n => n.archived).length,
        totalNpcCount: npcs.length,
        personaCount: personas.length,
        excludedCount: excluded.length,
        npcs,
        personas,
        personaFloors,
        excluded
    };
}

function buildFactsAndEventsSection(graph) {
    const holdersByFact = new Map();
    for (const [npcId, edgeMap] of graph?.knowledgeEdges?.entries() || []) {
        const npcName = graph.npcs?.get(npcId)?.name || npcId;
        for (const [fid, edge] of edgeMap || []) {
            if (!edge || edge.forgotten) continue;
            let list = holdersByFact.get(fid);
            if (!list) { list = []; holdersByFact.set(fid, list); }
            list.push({
                npcId,
                name: npcName,
                sourceType: edge.sourceType || 'ACTOR',
                sourceLabel: SOURCE_TYPE_LABELS[edge.sourceType] || edge.sourceType || '已知',
                learnedAtMsg: Number.isInteger(edge.learnedAtMsg) ? edge.learnedAtMsg : null
            });
        }
    }

    let secretCount = 0;
    let vectorizedCount = 0;
    let supersededCount = 0;
    let deletedCount = 0;
    let compactedCount = 0;
    const tierCounts = { core: 0, long: 0, stage: 0, temp: 0 };
    const facts = [];
    for (const [id, fact] of graph?.facts?.entries() || []) {
        if (!fact || typeof fact !== 'object') continue;
        const deleted = Boolean(fact.sourceDeleted || graph.isFactSourceDeleted?.(fact));
        const rawTier = (typeof fact.memoryTier === 'string' && MEMORY_TIER_TO_BUCKET[fact.memoryTier])
            ? MEMORY_TIER_TO_BUCKET[fact.memoryTier]
            : (typeof graph?.classifyMemoryTier === 'function'
                ? (MEMORY_TIER_TO_BUCKET[graph.classifyMemoryTier(fact)] || 'stage')
                : (MEMORY_TIER_TO_BUCKET[fact.importance] || (fact.isCore ? 'core' : 'stage')));
        const tier = ['core', 'long', 'stage', 'temp'].includes(rawTier) ? rawTier : 'stage';
        if (!deleted) tierCounts[tier] = (tierCounts[tier] || 0) + 1;
        if (fact.isSecret && !deleted) secretCount++;
        const hasEmbedding = Boolean(fact.embedding && fact.embedding.length);
        if (hasEmbedding && !deleted) vectorizedCount++;
        if (fact.supersededBy && !deleted) supersededCount++;
        if (deleted) deletedCount++;
        if (fact.compacted && !deleted) compactedCount++;
        const ev = fact.eventId ? graph.events?.get(fact.eventId) : null;
        facts.push({
            id,
            shortId: fact.shortId || id,
            floor: Number.isInteger(fact.messageId) ? fact.messageId : (Number.isInteger(ev?.messageId) ? ev.messageId : -1),
            timestamp: fact.timestamp || ev?.timestamp || '',
            location: ev?.location || '',
            content: clip(fact.content || '', 360),
            tier,
            tierLabel: IMPORTANCE_LABELS[tier] || tier,
            isSecret: Boolean(fact.isSecret),
            subtle: Boolean(fact.subtle),
            worldVerified: Boolean(fact.worldVerified || fact.narratorBackground),
            supersededBy: fact.supersededBy || '',
            supersedesFactId: fact.supersedesFactId || '',
            sourceDeleted: deleted,
            compacted: Boolean(fact.compacted),
            hasEmbedding,
            entities: Array.isArray(fact.entities) ? [...fact.entities] : [],
            keywords: Array.isArray(fact.keywords) ? [...fact.keywords] : [],
            holders: (holdersByFact.get(id) || []).slice(0, 12)
        });
    }
    facts.sort((a, b) => b.floor - a.floor || b.id.localeCompare(a.id, 'en'));

    const events = [];
    for (const [id, ev] of graph?.events?.entries() || []) {
        if (!ev || typeof ev !== 'object') continue;
        const factIds = [...(graph.factsByFloor?.get(ev.messageId) || [])].filter(fid => graph.facts?.get(fid)?.eventId === id);
        events.push({
            id,
            floor: Number.isInteger(ev.messageId) ? ev.messageId : -1,
            timestamp: ev.timestamp || '',
            location: ev.location || '',
            participants: Array.isArray(ev.participants) ? [...ev.participants] : [],
            summary: clip(ev.summary || '', 240),
            sourceKind: ev.backfill?.book ? '三红归档回填' : ev.backfill ? '原文回填' : ev.npcRepair ? '人物补缺' : '实时建图',
            sourceDeleted: Boolean(ev.sourceDeleted || ev.backfill?.sourceDeleted || ev.npcRepair?.sourceDeleted),
            coverageComplete: ev.coverageComplete !== false && !ev.reviewPending,
            factCount: factIds.length
        });
    }
    events.sort((a, b) => b.floor - a.floor || a.id.localeCompare(b.id, 'en'));

    const entities = [...(graph?.entities?.entries() || [])]
        .map(([name, set]) => ({ name, count: set instanceof Set ? set.size : (Array.isArray(set) ? set.length : 0) }))
        .filter(e => e.count > 0)
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));

    return {
        totalFacts: facts.length,
        activeFacts: facts.length - deletedCount,
        secretCount,
        vectorizedCount,
        supersededCount,
        deletedCount,
        compactedCount,
        tierCounts,
        totalEvents: events.length,
        totalEntities: entities.length,
        facts,
        events,
        entities
    };
}

function buildEpistemicSection(graph) {
    const sourceCounts = {};
    const edges = [];
    let activeEdgeCount = 0;
    let forgottenEdgeCount = 0;
    let distortedEdgeCount = 0;
    for (const [npcId, edgeMap] of graph?.knowledgeEdges?.entries() || []) {
        const npcName = graph.npcs?.get(npcId)?.name || npcId;
        for (const [fid, edge] of edgeMap || []) {
            if (!edge || typeof edge !== 'object') continue;
            const fact = graph.facts?.get(fid);
            if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
            const revoked = Boolean(edge.forgotten || fact.authorRevoked?.includes(npcId));
            if (revoked) forgottenEdgeCount++;
            else {
                activeEdgeCount++;
                const st = edge.sourceType || 'ACTOR';
                sourceCounts[st] = (sourceCounts[st] || 0) + 1;
            }
            const distorted = Boolean(edge.distortedContent || edge.sourceType === 'RUMOR_FALSE');
            if (distorted && !revoked) distortedEdgeCount++;
            edges.push({
                npcId,
                npcName,
                factId: fid,
                shortId: fact.shortId || fid,
                factContent: clip(fact.content || '', 200),
                sourceType: edge.sourceType || 'ACTOR',
                sourceLabel: SOURCE_TYPE_LABELS[edge.sourceType] || edge.sourceType || '已知',
                sourceNpc: edge.sourceNpc ? (graph.npcs?.get(edge.sourceNpc)?.name || edge.sourceNpc) : '',
                learnedAtMsg: Number.isInteger(edge.learnedAtMsg) ? edge.learnedAtMsg : (Number.isInteger(fact.messageId) ? fact.messageId : -1),
                confidence: Number.isFinite(Number(edge.confidence)) ? Number(edge.confidence) : 1,
                distortedContent: clip(edge.distortedContent || '', 200),
                forgotten: revoked,
                historyCount: Array.isArray(edge.history) ? edge.history.length : 0
            });
        }
    }
    edges.sort((a, b) => b.learnedAtMsg - a.learnedAtMsg || a.npcName.localeCompare(b.npcName, 'zh'));

    const beliefs = (Array.isArray(graph?.beliefObservations) ? graph.beliefObservations : []).map(b => {
        const fact = b?.factId ? graph.facts?.get(b.factId) : null;
        const ownerId = b?.npcId || b?.owner || '';
        const targetId = b?.targetNpcId || b?.target || '';
        const rawState = b?.stance || b?.state || b?.believes || '';
        const floor = Number.isInteger(b?.observedAtMsg)
            ? b.observedAtMsg
            : (Number.isInteger(b?.floor) ? b.floor : (Number.isInteger(b?.messageId) ? b.messageId : -1));
        return {
            owner: graph.npcs?.get(ownerId)?.name || ownerId,
            target: graph.npcs?.get(targetId)?.name || targetId,
            factId: b?.factId || '',
            factContent: clip(fact?.content || b?.factId || '', 180),
            state: BELIEF_STANCE_LABELS[rawState] || rawState,
            floor,
            basis: clip(b?.evidence || b?.quote || b?.basis || '', 160)
        };
    }).sort((a, b) => b.floor - a.floor);

    const leakCorrections = [...(graph?.autoLeakCorrections?.entries() || [])].map(([key, rec]) => {
        const fact = rec?.factId ? graph.facts?.get(rec.factId) : null;
        const floor = Number.isInteger(rec?.factFloor)
            ? rec.factFloor
            : (Number.isInteger(rec?.flagFloor) ? rec.flagFloor : (Number.isInteger(rec?.floor) ? rec.floor : -1));
        const status = rec?.status || LEAK_KIND_STATUS_LABELS[rec?.kind] || (rec?.reverted ? 'reverted' : 'revoked');
        return {
            key,
            npcId: rec?.npcId || '',
            npcName: graph.npcs?.get(rec?.npcId)?.name || rec?.npcId || '',
            factId: rec?.factId || '',
            factContent: clip(fact?.content || rec?.content || '', 180),
            status,
            floor,
            reason: clip(rec?.reviewReason || rec?.reason || '', 180),
            at: Number(rec?.ts || rec?.updatedAt || rec?.createdAt) || 0
        };
    }).sort((a, b) => b.at - a.at);

    return {
        totalEdges: edges.length,
        activeEdgeCount,
        forgottenEdgeCount,
        distortedEdgeCount,
        sourceCounts: Object.entries(sourceCounts).map(([code, count]) => ({
            code,
            label: SOURCE_TYPE_LABELS[code] || code,
            count
        })).sort((a, b) => b.count - a.count),
        edges,
        beliefCount: beliefs.length,
        beliefs,
        leakCorrectionCount: leakCorrections.length,
        leakCorrections
    };
}

function buildCommitmentsSection(graph) {
    const activeStatuses = new Set(['open', 'progress', 'partial', 'active', 'pending']);
    const resolvedStatuses = new Set(['fulfilled', 'resolved']);
    const items = [...(graph?.commitments?.values() || [])].map(c => ({
        id: c.id || '',
        content: clip(c.content || '', 300),
        status: c.status || 'open',
        knowers: (Array.isArray(c.knowers) ? c.knowers : []).map(id => graph.npcs?.get(id)?.name || id),
        withNpcs: (Array.isArray(c.withNpcs) ? c.withNpcs : []).map(id => graph.npcs?.get(id)?.name || id),
        triggerLocation: c.triggerLocation || '',
        triggerTime: c.triggerTime || '',
        triggerItems: Array.isArray(c.triggerItems) ? [...c.triggerItems] : [],
        prerequisiteFacts: Array.isArray(c.prerequisites) && c.prerequisites.length
            ? [...c.prerequisites]
            : (Array.isArray(c.prerequisiteFactIds) ? [...c.prerequisiteFactIds] : []),
        createdAtMsg: Number.isInteger(c.createdAtMsg) ? c.createdAtMsg : -1,
        resolvedAtMsg: Number.isInteger(c.resolvedAtMsg) ? c.resolvedAtMsg : null,
        factId: c.factId || ''
    })).sort((a, b) => {
        const order = { open: 0, progress: 0, partial: 0, active: 0, pending: 0, fulfilled: 1, resolved: 1, breached: 2, cancelled: 2, broken: 2, abandoned: 2 };
        return (order[a.status] ?? 3) - (order[b.status] ?? 3) || b.createdAtMsg - a.createdAtMsg;
    });
    return {
        total: items.length,
        activeCount: items.filter(i => activeStatuses.has(i.status)).length,
        resolvedCount: items.filter(i => resolvedStatuses.has(i.status)).length,
        items
    };
}

function buildLearningSection(graph) {
    const aliases = [];
    for (const [key, val] of graph?.learnedAliases?.entries() || []) {
        if (!val || typeof val !== 'object') continue;
        aliases.push({
            key,
            npcId: val.npcId || '',
            npcName: val.npcId ? (graph.npcs?.get(val.npcId)?.name || val.npcId) : '全局兼容',
            term: val.term || '',
            canonical: val.canonical || '',
            count: Number(val.count) || 1,
            floor: Number.isInteger(val.floor) ? val.floor : null,
            lastFloor: Number.isInteger(val.lastFloor) ? val.lastFloor : null
        });
    }
    aliases.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term, 'zh'));

    const feedback = [];
    for (const [key, st] of graph?.judgeFeedback?.entries() || []) {
        if (!st || typeof st !== 'object') continue;
        const marks = st.marks && typeof st.marks === 'object' ? Object.entries(st.marks) : [];
        feedback.push({
            key,
            floor: Number.isInteger(st.floor) ? st.floor : null,
            markCount: marks.length,
            hitCount: marks.filter(([, m]) => m === 'hit').length,
            noiseCount: marks.filter(([, m]) => m === 'noise').length,
            leakCount: marks.filter(([, m]) => m === 'leak').length,
            staleCount: marks.filter(([, m]) => m === 'stale').length,
            missedCount: Array.isArray(st.missedKeys) ? st.missedKeys.length : 0
        });
    }
    feedback.sort((a, b) => (b.floor ?? -1) - (a.floor ?? -1));

    const verifiedRecalls = [...(graph?.verifiedRecalls?.values() || [])].map(r => ({
        id: r.id || '',
        floor: Number.isInteger(r.floor) ? r.floor : -1,
        holderCount: Array.isArray(r.holders) ? r.holders.length : 0,
        factCount: Array.isArray(r.holders) ? r.holders.reduce((sum, [, ids]) => sum + (Array.isArray(ids) ? ids.length : 0), 0) : 0
    })).sort((a, b) => b.floor - a.floor);

    let recallLogMentions = 0;
    const recallLogFloors = [];
    for (const [floor, npcMap] of graph?.recallLog?.entries() || []) {
        let count = 0;
        const npcs = [];
        for (const [nid, set] of npcMap?.entries() || []) {
            const c = set instanceof Set ? set.size : (Array.isArray(set) ? set.length : 0);
            if (c > 0) {
                count += c;
                npcs.push(`${graph.npcs?.get(nid)?.name || nid}(${c})`);
            }
        }
        recallLogMentions += count;
        if (count > 0) recallLogFloors.push({ floor: Number(floor), count, npcs });
    }
    recallLogFloors.sort((a, b) => b.floor - a.floor);

    return {
        aliasCount: aliases.length,
        aliases,
        feedbackCount: feedback.length,
        feedback,
        verifiedRecallCount: verifiedRecalls.length,
        verifiedRecalls,
        recallLogFloorCount: recallLogFloors.length,
        recallLogMentions,
        recallLogFloors
    };
}

function buildFloorsAndBranchesSection(graph) {
    const floorSet = new Set();
    for (const fl of graph?.coveredFloors?.keys() || []) floorSet.add(Number(fl));
    for (const fl of graph?.messagePresence?.keys() || []) floorSet.add(Number(fl));
    for (const fl of graph?.factsByFloor?.keys() || []) floorSet.add(Number(fl));
    const floors = [...floorSet]
        .filter(fl => Number.isInteger(fl) && fl >= 0)
        .sort((a, b) => b - a)
        .map(floor => {
            const presentIds = [...(graph.messagePresence?.get(floor) || [])];
            const factIds = [...(graph.factsByFloor?.get(floor) || [])].filter(fid => {
                const f = graph.facts?.get(fid);
                return f && !f.sourceDeleted && !graph.isFactSourceDeleted?.(f);
            });
            return {
                floor,
                covered: graph.coveredFloors?.has(floor) || false,
                present: presentIds.map(id => graph.npcs?.get(id)?.name || id),
                factCount: factIds.length
            };
        });

    const swipeBranches = [];
    for (const [floor, branchMap] of graph?.swipeBranches?.entries() || []) {
        for (const [swipeId, snap] of branchMap?.entries() || []) {
            swipeBranches.push({
                floor: Number(floor),
                swipeId: Number(swipeId),
                eventCount: Array.isArray(snap?.events) ? snap.events.length : 0,
                factCount: Array.isArray(snap?.facts) ? snap.facts.length : 0,
                edgeCount: Array.isArray(snap?.edges) ? snap.edges.length : 0,
                covered: Boolean(snap?.covered)
            });
        }
    }
    swipeBranches.sort((a, b) => b.floor - a.floor || a.swipeId - b.swipeId);

    return {
        timeAnchor: graph?.timeAnchor ? { ...graph.timeAnchor } : null,
        coveredCount: graph?.coveredFloors?.size || 0,
        presenceFloorCount: graph?.messagePresence?.size || 0,
        floors,
        swipeBranchCount: swipeBranches.length,
        swipeBranches,
        followupImport: graph?.followupImport ? { ...graph.followupImport } : null,
        consolidationCooldownCount: graph?.consolidationCooldownKeys?.size || 0,
        consolidationCooldownKeys: [...(graph?.consolidationCooldownKeys || [])].slice(0, 30)
    };
}

function isAssistantChronicleFloor(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.is_user || msg.extra?.type === 'narrator') return false;
    const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
    const flags = [msg, msg.extra, swipe, swipe?.extra].filter(Boolean);
    if (flags.some(f => f.manual_hidden || f.hidden_by_user || f.manually_hidden)) return false;
    if (msg.is_system || msg.is_hidden) {
        const autoArchived = flags.some(f => f.epistemic_graph_hidden === true || f.transam_summary_hidden === true);
        if (!autoArchived) return false;
    }
    return Boolean(String(msg.mes || '').trim());
}

function buildChroniclesSection(graph, chat = null) {
    const rawEntries = graph?.floorSummaries instanceof Map
        ? [...graph.floorSummaries.entries()]
        : (typeof graph?.listFloorSummaries === 'function'
            ? graph.listFloorSummaries().map(r => [r?.floor, r])
            : []);

    const items = [];
    for (const [rawFloor, rec] of rawEntries) {
        if (!rec || typeof rec !== 'object') continue;
        const floorNum = Number.isInteger(rec.floor) ? rec.floor : Number(rawFloor);
        if (!Number.isInteger(floorNum) || floorNum < 0) continue;
        const rawSegments = Array.isArray(rec.segments) ? rec.segments : [];
        const segments = [];
        let publicCount = 0;
        let privateCount = 0;
        let segChars = 0;
        for (let i = 0; i < rawSegments.length; i++) {
            const seg = rawSegments[i];
            if (!seg || typeof seg !== 'object') continue;
            const text = String(seg.text ?? '').replace(/\r\n/g, '\n').trim();
            if (!text) continue;
            const visibility = seg.visibility === 'private' ? 'private' : 'public';
            if (visibility === 'private') privateCount++;
            else publicCount++;
            segChars += text.length;
            segments.push({
                id: typeof seg.id === 'string' && seg.id.trim() ? seg.id.trim() : `seg_${i + 1}`,
                visibility,
                participants: Array.isArray(seg.participants)
                    ? seg.participants.map(p => String(p ?? '').trim()).filter(Boolean)
                    : [],
                factIds: Array.isArray(seg.factIds)
                    ? seg.factIds.map(f => String(f ?? '').trim()).filter(Boolean)
                    : [],
                text
            });
        }
        const totalChars = Number.isFinite(Number(rec.totalChars)) && Number(rec.totalChars) > 0
            ? Math.trunc(Number(rec.totalChars))
            : segChars;
        const codeIndex = typeof rec.codeIndex === 'string' && rec.codeIndex.trim()
            ? rec.codeIndex.trim()
            : formatChronicleCodeIndex(floorNum);
        items.push({
            floor: floorNum,
            codeIndex,
            storyTime: clip(rec.storyTime || '', 120),
            location: clip(rec.location || '', 120),
            overview: clip(rec.overview || '', 120),
            segments,
            plainText: chroniclePlainText(rec, { includePrivate: true }),
            totalChars,
            publicCount,
            privateCount,
            manualEdited: Boolean(rec.manualEdited),
            source: String(rec.source || 'combined'),
            updatedAt: Number(rec.updatedAt) || 0
        });
    }
    items.sort((a, b) => a.floor - b.floor);

    const missingFloors = [];
    if (Array.isArray(chat)) {
        for (let fl = 0; fl < chat.length; fl++) {
            const msg = chat[fl];
            if (!isAssistantChronicleFloor(msg)) continue;
            const hasValid = typeof graph?.hasValidFloorSummary === 'function'
                ? graph.hasValidFloorSummary(fl, msg)
                : Boolean(graph?.floorSummaries?.has(fl));
            if (!hasValid) {
                const rawText = String(msg.mes || '')
                    .replace(/<(?:ta_plan|ta_inner|ta_npc_inner|ta_graph_delta|graph_op|haro_chronicle|thinking|think|thought|cot)\b[^>]*>[\s\S]*?<\/(?:ta_plan|ta_inner|ta_npc_inner|ta_graph_delta|graph_op|haro_chronicle|thinking|think|thought|cot)\s*>/gi, ' ')
                    .replace(/<\/?[a-z_][^>]*>/gi, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                missingFloors.push({
                    floor: fl,
                    codeIndex: formatChronicleCodeIndex(fl),
                    preview: clip(rawText || '（本楼正文等待提取）', 140),
                    charCount: rawText.length
                });
            }
        }
    }

    return {
        totalChronicles: items.length,
        totalChars: items.reduce((sum, item) => sum + item.totalChars, 0),
        publicSegmentCount: items.reduce((sum, item) => sum + item.publicCount, 0),
        privateSegmentCount: items.reduce((sum, item) => sum + item.privateCount, 0),
        manualEditedCount: items.filter(item => item.manualEdited).length,
        missingAssistantFloors: missingFloors.length,
        missingFloors,
        items
    };
}

export function buildPersistedDataSnapshot({
    graph,
    chat = null,
    chatId = '',
    uid = '',
    revision = 0,
    updatedAt = 0,
    storageMode = 'indexeddb',
    backendSyncStatus = 'idle',
    backendSyncBytes = 0,
    backendSyncError = '',
    backendMaxBytes = 4 * 1024 * 1024,
    hasUpgradeCopy = false,
    hasConflict = false,
    logsSummary = null,
    logsBytes = 0,
    logsSessionOnly = false,
    openingReceiptCount = 0,
    hasFabPos = false,
    settings = {},
    keyStatus = {},
    dbInventory = null
} = {}) {
    const actors = buildActorsSection(graph);
    const factsAndEvents = buildFactsAndEventsSection(graph);
    const epistemic = buildEpistemicSection(graph);
    const commitments = buildCommitmentsSection(graph);
    const chronicles = buildChroniclesSection(graph, chat);
    const learning = buildLearningSection(graph);
    const floors = buildFloorsAndBranchesSection(graph);

    const estimatedGraphBytes = approxBytes({
        npcs: actors.totalNpcCount,
        facts: factsAndEvents.facts,
        events: factsAndEvents.events,
        edges: epistemic.edges,
        commitments: commitments.items,
        chronicles: chronicles.items
    });

    const customPromptsCount = settings?.customPrompts && typeof settings.customPrompts === 'object'
        ? Object.values(settings.customPrompts).filter(v => typeof v === 'string' && v.trim()).length
        : 0;

    const nc = settings?.nativeChronicle && typeof settings.nativeChronicle === 'object'
        ? settings.nativeChronicle
        : {};
    const ncNum = (v, fallback) => (v !== '' && v != null && typeof v !== 'boolean' && Number.isFinite(Number(v)))
        ? Number(v)
        : fallback;
    const ncEnabled = nc.enabled !== false;
    const ncKeep = ncNum(nc.keepRecentRawFloors, 5);
    const ncMax = ncNum(nc.recallMaxCount, 10);
    const ncBridge = Math.min(5, Math.max(0, Math.round(ncNum(nc.recentBridgeCount, 1))));
    const ncLlmRerank = nc.llmRerank === true;
    const settingsSnapshot = {
        enabled: settings?.enabled !== false,
        realtimeBuildMode: settings?.realtimeBuildMode || 'hybrid',
        realtimeBuildLabel: BUILD_MODE_LABELS[settings?.realtimeBuildMode || 'hybrid'] || (settings?.realtimeBuildMode || 'hybrid'),
        speakerMode: settings?.speakerMode || 'follow',
        isolationMode: settings?.isolationMode || 'strict',
        topK: Number(settings?.topK) || 8,
        maxPromptChars: Number(settings?.maxPromptChars) || 3200,
        autoCommitments: settings?.autoCommitments !== false,
        consistencyGuard: settings?.consistencyGuard !== false,
        autoJudgeRecall: Boolean(settings?.autoJudgeRecall),
        llmRerank: Boolean(settings?.llmRerank),
        nativeChronicle: {
            enabled: ncEnabled,
            writeMode: nc.writeMode === 'relay' ? 'relay' : 'combined',
            keepRecentRawFloors: ncKeep,
            recallMaxCount: ncMax,
            recallMaxChars: ncNum(nc.recallMaxChars, 16000),
            targetMinChars: ncNum(nc.targetMinChars, 350),
            recentBridgeCount: ncBridge,
            llmRerank: ncLlmRerank,
            autoRetryMissing: nc.autoRetryMissing !== false
        },
        providerProfilesCount: Array.isArray(settings?.providerProfiles) ? settings.providerProfiles.length : 0,
        customPromptsCount,
        apis: [
            summarizeApi('summary', settings?.summaryApi, keyStatus?.summary),
            summarizeApi('analysis', settings?.analysisApi, keyStatus?.analysis),
            summarizeApi('vector', settings?.vectorApi, keyStatus?.vector),
            summarizeApi('rerank', settings?.rerankApi, keyStatus?.rerank)
        ]
    };

    const carriers = {
        indexedDb: {
            dbName: 'ST_EpistemicGraphRAG_DB',
            storeName: 'chat_graphs',
            mode: storageMode,
            revision: Number(revision) || 0,
            updatedAt: Number(updatedAt) || 0,
            uid: String(uid || ''),
            estimatedBytes: estimatedGraphBytes,
            vectorizedFacts: factsAndEvents.vectorizedCount,
            hasUpgradeCopy: Boolean(hasUpgradeCopy),
            hasConflict: Boolean(hasConflict),
            savedChatsCount: dbInventory?.chatCount ?? null,
            deltaFrameCount: dbInventory?.deltaCount ?? null,
            pairCount: dbInventory?.pairCount ?? null
        },
        backendBackup: {
            key: 'chatMetadata.epistemic_graph_backup_v1',
            status: backendSyncStatus || 'idle',
            bytes: Number(backendSyncBytes) || 0,
            maxBytes: Number(backendMaxBytes) || 4 * 1024 * 1024,
            ratio: Math.min(100, Math.round(((Number(backendSyncBytes) || 0) / Math.max(1, Number(backendMaxBytes) || 4 * 1024 * 1024)) * 100)),
            error: String(backendSyncError || '')
        },
        localStorage: {
            logKeyPrefix: 'eg_memory_logs_v1:',
            totalLogs: Number(logsSummary?.total) || 0,
            recallLogs: Number(logsSummary?.recallCount) || 0,
            opLogs: Number(logsSummary?.opCount) || 0,
            ratedLogs: Number(logsSummary?.ratedCount) || 0,
            bytes: Number(logsBytes) || 0,
            sessionOnly: Boolean(logsSessionOnly),
            openingReceiptCount: Number(openingReceiptCount) || 0,
            hasFabPos: Boolean(hasFabPos)
        },
        extensionSettings: {
            key: 'extension_settings.st-epistemic-graph-rag',
            configuredApis: settingsSnapshot.apis.filter(a => a.configured).length,
            totalApis: settingsSnapshot.apis.length,
            providerProfilesCount: settingsSnapshot.providerProfilesCount,
            customPromptsCount: settingsSnapshot.customPromptsCount,
            chronicleLabel: ncEnabled ? `原生纪要 · 近${ncKeep}楼` : '原生纪要已停用',
            buildLabel: settingsSnapshot.realtimeBuildLabel
        }
    };

    return {
        generatedAt: Date.now(),
        chatId: String(chatId || ''),
        hasChat: Boolean(chatId),
        factSeq: Number(graph?.factSeq) || 0,
        graphVersion: Number(graph?.graphVersion) || 0,
        carriers,
        settingsSnapshot,
        dbInventory: dbInventory || null,
        actors,
        factsAndEvents,
        epistemic,
        commitments,
        chronicles,
        learning,
        floors
    };
}
