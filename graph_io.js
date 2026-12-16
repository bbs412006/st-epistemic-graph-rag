/**
 * 图谱导入 / 导出（与 SillyTavern 无关的纯逻辑，便于离线测试）
 */

// 0 是首个分支，null 表示本楼没有配对的用户消息，旧备份缺少字段则保持缺省。
function revisionFields(ev) {
    const result = {};
    for (const key of ['swipe', 'userSwipe', 'segmentIndex']) {
        if (Number.isInteger(ev[key]) && ev[key] >= 0) result[key] = ev[key];
    }
    for (const key of ['userStamp', 'deltaStamp', 'inlineStamp', 'proseStamp', 'segmentOf']) {
        if (typeof ev[key] === 'string') result[key] = ev[key];
    }
    for (const key of ['coverageComplete', 'silent', 'partialDelta', 'metadataOnly', 'presetCalendar']) {
        if (typeof ev[key] === 'boolean') result[key] = ev[key];
    }
    if (ev.userStamp === null) result.userStamp = null;
    if (ev.userSwipe === null) result.userSwipe = null;
    if (Array.isArray(ev.coveredPairFloors)) result.coveredPairFloors = ev.coveredPairFloors.filter(i => Number.isInteger(i) && i >= 0);
    if (Array.isArray(ev.segmentIds)) result.segmentIds = ev.segmentIds.filter(id => typeof id === 'string' && id);
    return result;
}

function authorFields(fact, previous) {
    const revoked = [previous, fact].flatMap(f => Array.isArray(f?.authorRevoked) ? f.authorRevoked : [])
        .filter(id => typeof id === 'string' && id.trim()).map(id => id.trim());
    const original = [fact.authorOriginalContent, previous?.authorOriginalContent]
        .find(value => typeof value === 'string' && value.trim());
    return {
        ...(revoked.length && { authorRevoked: [...new Set(revoked)] }),
        ...(original && { authorOriginalContent: original })
    };
}

// Deleted speakers no longer have an outgoing edge to replay. Keep an explicit
// copy of what the listener heard, not an authorization for the missing sender.
// Only the portable import path understands this receipt. A normal model grant
// continues to require the source character's knowledge.
const PORTABLE_FORMAT = 'haro.graph/2';
const isReport = edge => ['HEARSAY', 'RUMOR_FALSE'].includes(edge.sourceType);
function testimonyReceipt(npcId, edge, fact) {
    return {
        eventId: fact.eventId, factId: fact.id, speaker: edge.sourceNpc, listener: npcId,
        floor: edge.learnedAtMsg, type: edge.sourceType, text: edge.distortedContent || fact.content
    };
}

function archivedTestimony(graph, grant) {
    const receipt = grant.testimony;
    const fact = graph.facts.get(grant.factId);
    if (!receipt || !fact || grant.manual || !isReport(grant) ||
        !graph.npcs.has(grant.npcId) || !graph.excludedNpcs?.has(grant.sourceNpc) ||
        !Number.isInteger(grant.learnedAtMsg) || grant.learnedAtMsg < fact.messageId ||
        !Number.isFinite(grant.confidence) || grant.confidence < 0 || grant.confidence > 1) return null;
    const expected = testimonyReceipt(grant.npcId, grant, fact);
    if (!Object.entries(expected).every(([key, value]) => receipt[key] === value)) return null;
    return {
        factId: fact.id, sourceType: grant.sourceType, sourceNpc: grant.sourceNpc,
        learnedAtMsg: grant.learnedAtMsg, confidence: grant.confidence,
        distortedContent: grant.distortedContent || null
    };
}

function exportEvidence(e) {
    return {
        sourceType: e.sourceType,
        sourceNpc: e.sourceNpc,
        learnedAtMsg: e.learnedAtMsg,
        confidence: e.confidence,
        distortedContent: e.distortedContent,
        ...(e.manual && { manual: true }),
        ...(e.noticedCue && { noticedCue: e.noticedCue }),
        ...(e.basisFactIds && { basisFactIds: e.basisFactIds }),
        ...(e.conflictRumor && { conflictRumor: e.conflictRumor }),
        ...(Array.isArray(e.learnedTriggers) && e.learnedTriggers.length ? { learnedTriggers: e.learnedTriggers } : {}),
        ...(Number.isInteger(e.noiseCount) && e.noiseCount > 0 ? { noiseCount: e.noiseCount } : {})
    };
}

export async function importGraphJson(text, targetGraph) {
    let payload;
    try {
        payload = typeof text === 'string' ? JSON.parse(text) : text;
    } catch (err) {
        throw new Error('JSON 解析失败：' + err.message);
    }
    if (!payload || typeof payload !== 'object') throw new Error('导入内容必须是 JSON 对象');

    const npcs = Array.isArray(payload.npcs) ? payload.npcs : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const commitments = Array.isArray(payload.commitments) ? payload.commitments : [];
    if (!npcs.length && !events.length && !payload.excludedNpcs?.length && !commitments.length) throw new Error('JSON 里没有 npcs 或 events');
    for (const record of Array.isArray(payload.excludedNpcs) ? payload.excludedNpcs : []) targetGraph.excludeNpcRecord?.(record);

    for (const n of npcs) {
        const name = typeof n === 'string' ? n : (n?.name || n?.id);
        if (name) {
            const aliases = Array.isArray(n?.aliases) ? n.aliases : [];
            const resolved = typeof targetGraph.registerNpc === 'function'
                ? targetGraph.registerNpc(name, name, aliases)
                : targetGraph.ensureNpc(name, name, aliases);
            if (n?.abilities !== undefined) targetGraph.setAbilities(name, n.abilities);
            if (resolved && targetGraph.npcs?.has(resolved)) {
                const npcObj = targetGraph.npcs.get(resolved);
                if (n?.profile && typeof n.profile === 'object') {
                    npcObj.profile = JSON.parse(JSON.stringify(n.profile));
                }
                if (n?.relations && typeof n.relations === 'object' && !Array.isArray(n.relations)) {
                    const relMap = Object.create(null);
                    for (const [targetKey, relVal] of Object.entries(n.relations)) {
                        if (!relVal || typeof relVal !== 'object') continue;
                        relMap[targetKey] = JSON.parse(JSON.stringify(relVal));
                    }
                    npcObj.relations = relMap;
                }
                if (Array.isArray(n?.chapters) && n.chapters.length) {
                    npcObj.chapters = n.chapters.map(ch => JSON.parse(JSON.stringify(ch)));
                }
            }
        }
    }

    if (typeof payload.factSeq === 'number' && Number.isFinite(payload.factSeq)) {
        targetGraph.factSeq = Math.max(targetGraph.factSeq || 0, payload.factSeq);
    }

    let factCount = 0;
    const pendingGrants = [];
    const warnings = [];

    for (const ev of events) {
        const participants = Array.isArray(ev.participants) ? ev.participants : [];
        for (const p of Array.isArray(ev.trackedNpcs) ? ev.trackedNpcs : participants) {
            const resolved = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(p) : p;
            targetGraph.ensureNpc(resolved, resolved);
        }

        const rawFacts = Array.isArray(ev.facts) ? ev.facts : [];
        const cleanFacts = [];
        const edits = new Map();
        for (const f of rawFacts) {
            if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.content !== 'string' || !f.content.trim()) {
                warnings.push(`事件 ${ev.id || '?'} 中有一条事实缺少 id 或 content，已跳过`);
                continue;
            }
            // 合并旧备份时，同一楼、同一事件的本地撤销仍然有效。
            const previous = targetGraph.facts?.get(f.id);
            const sameFact = previous && previous.eventId === ev.id &&
                previous.messageId === (f.messageId ?? Number(ev.messageId ?? 0));
            const segmented = Number.isInteger(ev.segmentIndex) && Number.isInteger(f.segmentIndex) && f.segmentIndex >= 0;
            if (f.authorRevoked || f.authorOriginalContent || sameFact || segmented) {
                edits.set(f.id, {
                    ...authorFields(f, sameFact ? previous : null),
                    ...(segmented && { segmentIndex: f.segmentIndex })
                });
            }
            cleanFacts.push({
                ...f,
                ...(typeof f.anchor === 'string' && f.anchor.trim() ? { anchor: f.anchor.trim() } : {}),
                ...(typeof f.supersedesFactId === 'string' && f.supersedesFactId.trim() ? { supersedesFactId: f.supersedesFactId.trim() } : {})
            });
        }

        const grants = Array.isArray(ev.grants) ? ev.grants : [];
        const validFacts = new Set(cleanFacts.map(f => f.id));
        const validGrants = grants.filter(g => {
            if (!g || !g.npcId || !g.factId) {
                warnings.push(`事件 ${ev.id || '?'} 中有一条 grants 缺少 npcId/factId，已跳过`);
                return false;
            }
            if (validFacts.size && !validFacts.has(g.factId)) {
                warnings.push(`grants 指向了本事件内不存在的 factId=${g.factId}，已跳过`);
                return false;
            }
            return true;
        });

        await targetGraph.ingestEvent({
            event: {
                id: ev.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                messageId: Number(ev.messageId ?? 0),
                timestamp: ev.timestamp || '',
                location: ev.location || '',
                participants,
                ...(Array.isArray(ev.trackedNpcs) && {trackedNpcs:ev.trackedNpcs}),
                summary: ev.summary || '',
                ...(ev.floorStamp !== undefined && { floorStamp: ev.floorStamp }),
                ...revisionFields(ev),
                ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: [...ev.userMsgPresent] }),
                ...(ev.backfill && { backfill: ev.backfill }),
                ...(ev.npcRepair && {npcRepair:ev.npcRepair})
            },
            facts: cleanFacts
        });

        // 作者操作只由备份导入恢复，不能放开模型共用的 ingestEvent 写入这些字段。
        for (const [id, edit] of edits) {
            const fact = targetGraph.facts?.get(id);
            if (!fact) continue;
            if (edit.segmentIndex != null) fact.segmentIndex = edit.segmentIndex;
            if (edit.authorOriginalContent) fact.authorOriginalContent = edit.authorOriginalContent;
            if (edit.authorRevoked) {
                const contextNpcs = targetGraph.events?.get(fact.eventId)?.participants;
                fact.authorRevoked = [...new Set(edit.authorRevoked.map(name =>
                    targetGraph.resolveNpcId?.(name, { contextNpcs }) ?? name))];
                for (const npcId of fact.authorRevoked) targetGraph.revokeKnowledge?.(npcId, id);
            }
        }
        factCount += cleanFacts.length;
        pendingGrants.push(...validGrants.map(g => ({ learnedAtMsg: Number(ev.messageId ?? 0), ...g })));
    }

    // 续写的各段在 JSON 中可能乱序。批量授权前用末段的规范名恢复该楼在场人。
    for (const ev of events) {
        if (ev.segmentOf || !Number.isInteger(ev.segmentIndex)) continue;
        const last = targetGraph.events?.get(ev.id);
        if (!last || last.backfill || last.npcRepair || !Array.isArray(last.participants)) continue;
        targetGraph.messagePresence?.set(last.messageId, new Set(last.participants));
    }

    // 在批量授权及手动授权兜底之前排除冲突，避免被撤销的边暂时成为传话依据。
    const grantsToApply = pendingGrants.filter(g => {
        const fact = targetGraph.resolveFactRef?.(g.factId);
        if (!fact?.authorRevoked?.length) return true;
        const contextNpcs = targetGraph.events?.get(g.sceneId)?.participants || [
            ...(targetGraph.events?.get(fact.eventId)?.participants || []),
            ...(targetGraph.messagePresence?.get(g.learnedAtMsg) || [])
        ];
        const npcId = targetGraph.resolveNpcId?.(g.npcId, { contextNpcs }) ?? g.npcId;
        if (!fact.authorRevoked.includes(npcId)) return true;
        warnings.push(`${npcId} → ${fact.id}：作者已撤销知情，已跳过`);
        return false;
    });
    // Restore valid prior testimony before checking the listener's downstream
    // disclosures. A partially edited receipt must not grant a different story.
    const refused = [];
    const pending = grantsToApply.filter(g => {
        if (payload.haroFormat !== PORTABLE_FORMAT || !g.testimony) return true;
        const archived = archivedTestimony(targetGraph, g);
        const edges = targetGraph.knowledgeEdges.get(g.npcId);
        if (!archived || !edges) {
            refused.push(g);
            return false;
        }
        if (!edges.has(archived.factId)) edges.set(archived.factId, archived);
        return false;
    });
    const refusedRaw = targetGraph.applyGrants(pending);
    for (const g of refusedRaw) {
        if (g.manual && typeof targetGraph.grantManualKnowledge === 'function') {
            const ok = targetGraph.grantManualKnowledge(g.npcId, g.factId, {
                sourceType: g.sourceType || 'WITNESS',
                sourceNpc: g.sourceNpc || null,
                learnedAtMsg: g.learnedAtMsg,
                confidence: g.confidence,
                distortedContent: g.distortedContent ?? null
            });
            if (ok) continue;
        }
        refused.push(g);
    }
    for (const g of refused) warnings.push(`${g.npcId} → ${g.factId}：获知依据或能力条件不足，已跳过`);

    // 恢复认知边上的闭环反馈权重（learnedTriggers / noiseCount / manual）
    const skipped = new Set(refused);
    for (const g of grantsToApply) {
        if (skipped.has(g)) continue;
        const resolvedNpc = typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(g.npcId) : g.npcId;
        const fact = typeof targetGraph.resolveFactRef === 'function' ? targetGraph.resolveFactRef(g.factId) : null;
        const edge = resolvedNpc && fact ? targetGraph.knowledgeEdges?.get(resolvedNpc)?.get(fact.id) : null;
        if (!edge) continue;
        if (Array.isArray(g.learnedTriggers) && g.learnedTriggers.length) {
            edge.learnedTriggers = [...new Set(g.learnedTriggers.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))].slice(-8);
        }
        if (Number.isInteger(g.noiseCount) && g.noiseCount > 0) {
            edge.noiseCount = Math.min(5, g.noiseCount);
        }
        if (g.manual) edge.manual = true;
    }

    if (commitments.length && targetGraph.commitments) {
        for (const c of commitments) {
            if (!c || typeof c !== 'object' || !c.content) continue;
            const knowers = (Array.isArray(c.knowers) ? c.knowers : [])
                .map(k => (typeof targetGraph.resolveNpcId === 'function' ? targetGraph.resolveNpcId(k) : k))
                .filter(k => k && !targetGraph.findExcludedNpc?.(k));
            if (!knowers.length) continue;
            for (const k of knowers) targetGraph.ensureNpc?.(k, k);
            const cid = (typeof c.id === 'string' && c.id.trim()) ? c.id.trim() : `cmt_imp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
            targetGraph.commitments.set(cid, {
                id: cid,
                content: String(c.content),
                knowers: [...new Set(knowers)],
                withNpcs: Array.isArray(c.withNpcs) ? [...c.withNpcs] : [],
                triggerLocation: typeof c.triggerLocation === 'string' ? c.triggerLocation : '',
                triggerTime: typeof c.triggerTime === 'string' ? c.triggerTime : '',
                triggerItems: Array.isArray(c.triggerItems) ? [...c.triggerItems] : [],
                status: ['open', 'fulfilled', 'cancelled'].includes(c.status) ? c.status : 'open',
                createdAtMsg: Number.isInteger(Number(c.createdAtMsg)) ? Number(c.createdAtMsg) : 0,
                resolvedAtMsg: Number.isInteger(Number(c.resolvedAtMsg)) ? Number(c.resolvedAtMsg) : null,
                factId: c.factId ? String(c.factId) : null
            });
        }
    }
    if (payload.timeAnchor && typeof payload.timeAnchor === 'object' && !targetGraph.timeAnchor?.baseLabel) {
        targetGraph.timeAnchor = { ...payload.timeAnchor };
    }

    if (Array.isArray(payload.coveredFloors) && targetGraph.coveredFloors) {
        for (const [floor, stamp] of payload.coveredFloors) {
            if (Number.isInteger(Number(floor))) {
                targetGraph.coveredFloors.set(Number(floor), stamp);
            }
        }
    }
    if (Array.isArray(payload.recallLog) && typeof targetGraph.recordRecallUsage === 'function') {
        for (const [floorRaw, npcArr] of payload.recallLog) {
            const floor = Number(floorRaw);
            if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(npcArr)) continue;
            for (const [nid, ids] of npcArr) {
                if (typeof nid === 'string' && Array.isArray(ids) && ids.length) {
                    targetGraph.recordRecallUsage(floor, nid, ids);
                }
            }
        }
    }

    return {
        npcs: npcs.length,
        events: events.length,
        facts: factCount,
        edges: grantsToApply.length - refused.length,
        warnings
    };
}

export function exportGraphJson(targetGraph, { includeEmbeddings = false } = {}) {
    const data = targetGraph.serialize({ binaryEmbeddings: false, includeEmbeddings });
    const factsByEvent = new Map();
    for (const [fid, f] of data.facts) {
        if (!factsByEvent.has(f.eventId)) factsByEvent.set(f.eventId, []);
        factsByEvent.get(f.eventId).push([fid, f]);
    }

    // Group once so long archives don't repeatedly scan every NPC's edges
    // for every event. Keep external fact IDs intact.
    const byId = new Map(data.facts);
    const grantsByEvent = new Map();
    const excluded = new Set((data.excludedNpcs || []).map(n => n.id));
    for (const [npcId, edges] of data.knowledgeEdges) {
        for (const [id, edge] of edges) {
            const fact = byId.get(edge.factId || id);
            if (!fact) continue;
            if (!grantsByEvent.has(fact.eventId)) grantsByEvent.set(fact.eventId, []);
            grantsByEvent.get(fact.eventId).push({
                npcId, factId: fact.id, ...exportEvidence(edge),
                ...(isReport(edge) && !edge.manual && excluded.has(edge.sourceNpc) && {
                    testimony: testimonyReceipt(npcId, edge, fact)
                })
            });
        }
    }
    return JSON.stringify({
        haroFormat: PORTABLE_FORMAT,
        factSeq: data.factSeq ?? 0,
        ...(data.excludedNpcs?.length && {excludedNpcs:data.excludedNpcs}),
        npcs: data.npcs.map(([id, v]) => {
            const hasAbilities = Boolean(v?.abilities?.length);
            const hasAliases = Boolean(v?.aliases?.length);
            const hasProfile = Boolean(v?.profile && typeof v.profile === 'object' && (
                v.profile.role || v.profile.appearance || v.profile.status || v.profile.publicTraits || v.profile.privateTraits || v.profile.loreSeeded || (Array.isArray(v.profile.revisions) && v.profile.revisions.length)
            ));
            const hasRelations = Boolean(v?.relations && typeof v.relations === 'object' && Object.keys(v.relations).length > 0);
            const hasChapters = Boolean(Array.isArray(v?.chapters) && v.chapters.length > 0);
            if (!hasAbilities && !hasAliases && !hasProfile && !hasRelations && !hasChapters) return id;
            return {
                name: id,
                ...(hasAliases && { aliases: v.aliases }),
                ...(hasAbilities && { abilities: v.abilities }),
                ...(hasProfile && { profile: v.profile }),
                ...(hasRelations && { relations: v.relations }),
                ...(hasChapters && { chapters: v.chapters })
            };
        }),
        events: data.events.map(([, ev]) => ({
            id: ev.id,
            messageId: ev.messageId,
            timestamp: ev.timestamp,
            location: ev.location,
            participants: ev.participants,
            ...(Array.isArray(ev.trackedNpcs) && {trackedNpcs:ev.trackedNpcs}),
            summary: ev.summary,
            ...(ev.floorStamp != null && { floorStamp: ev.floorStamp }),
            ...revisionFields(ev),
            ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: ev.userMsgPresent }),
            ...(ev.backfill && { backfill: ev.backfill }),
            ...(ev.npcRepair && {npcRepair:ev.npcRepair}),
            facts: (factsByEvent.get(ev.id) || []).map(([, f]) => ({
                id: f.id,
                ...(f.shortId && { shortId: f.shortId }),
                content: f.content,
                ...authorFields(f),
                messageId: f.messageId,
                ...(Number.isInteger(f.segmentIndex) && { segmentIndex: f.segmentIndex }),
                orderIndex: f.orderIndex,
                timestamp: f.timestamp,
                ...(f.narrative && { narrative: f.narrative }),
                ...(f.state && { state: f.state }),
                entities: f.entities,
                keywords: f.keywords,
                isSecret: f.isSecret,
                ...(f.anchor && { anchor: f.anchor }),
                ...(f.supersedesFactId && { supersedesFactId: f.supersedesFactId }),
                ...(f.subtle && { subtle: true }),
                ...(f.inferenceTarget && { inferenceTarget: true }),
                ...(f.requiresAbilities?.length && { requiresAbilities: f.requiresAbilities }),
                ...(includeEmbeddings && f.embedding && {
                    embedding: f.embedding,
                    embeddingSpace: f.embeddingSpace || null
                })
            })),
            grants: grantsByEvent.get(ev.id) || []
        })),
        ...(Array.isArray(data.commitments) && data.commitments.length ? { commitments: data.commitments.map(([, c]) => c) } : {}),
        ...(data.timeAnchor ? { timeAnchor: data.timeAnchor } : {}),
        ...(data.coveredFloors?.length && { coveredFloors: data.coveredFloors }),
        ...(data.recallLog?.length && { recallLog: data.recallLog })
    }, null, 2);
}
