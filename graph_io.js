/**
 * 图谱导入 / 导出（与 SillyTavern 无关的纯逻辑，便于离线测试）
 */

import { addEvidence, historyOf, sameAccount, EDGE_PRIORITY } from './knowledge_history.js';

// 0 是首个分支，null 表示本楼没有配对的用户消息，旧备份缺少字段则保持缺省。
function revisionFields(ev) {
    const result = {};
    for (const key of ['swipe', 'userSwipe', 'segmentIndex']) {
        if (Number.isInteger(ev[key]) && ev[key] >= 0) result[key] = ev[key];
    }
    for (const key of ['userStamp', 'deltaStamp', 'inlineStamp', 'proseStamp', 'segmentOf']) {
        if (typeof ev[key] === 'string') result[key] = ev[key];
    }
    for (const key of ['coverageComplete', 'silent', 'partialDelta', 'metadataOnly', 'presetCalendar', 'manual']) {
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
        ...(grant.verifiedSource && { verifiedSource: grant.verifiedSource }),
        distortedContent: grant.distortedContent || null
    };
}

function exportEvidence(e) {
    return {
        ...(e.forgotten === true && { forgotten: true }),
        sourceType: e.sourceType,
        sourceNpc: e.sourceNpc,
        learnedAtMsg: e.learnedAtMsg,
        confidence: e.confidence,
        distortedContent: e.distortedContent,
        ...(e.manual === true && { manual: true }),
        ...(typeof e.verifiedSource === 'string' && e.verifiedSource && { verifiedSource: e.verifiedSource }),
        ...(e.noticedCue && { noticedCue: e.noticedCue }),
        ...(e.basisFactIds && { basisFactIds: e.basisFactIds }),
        ...(e.conflictRumor && { conflictRumor: e.conflictRumor }),
        ...(Array.isArray(e.learnedTriggers) && e.learnedTriggers.length ? { learnedTriggers: e.learnedTriggers } : {}),
        ...(Number.isInteger(e.noiseCount) && e.noiseCount > 0 ? { noiseCount: e.noiseCount } : {})
    };
}

function exportAccount(npcId, edge, fact, excluded) {
    const record = item => ({
        ...exportEvidence(item),
        ...(isReport(item) && !item.manual && excluded.has(item.sourceNpc) && {
            testimony: testimonyReceipt(npcId, item, fact)
        })
    });
    return {
        npcId, factId: fact.id, ...record(edge),
        ...(edge.history?.length && { history: edge.history.map(record) }),
        ...(Number.isInteger(edge.historyIndex) && { historyIndex: edge.historyIndex })
    };
}

function restoreFeedback(edge, raw) {
    if (Array.isArray(raw.learnedTriggers) && raw.learnedTriggers.length) {
        edge.learnedTriggers = [...new Set(raw.learnedTriggers.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))].slice(-8);
    }
    if (Number.isInteger(raw.noiseCount) && raw.noiseCount > 0) edge.noiseCount = Math.min(5, raw.noiseCount);
}

// A version belongs to the enclosing listener and fact. Neither can be
// redirected by nested fields. Never pass history arrays from live deltas.
function accounts(grant) {
    const items = Array.isArray(grant.history) ? grant.history.slice() : [];
    const index = Number.isInteger(grant.historyIndex) ? grant.historyIndex : items.length;
    items.splice(index, 0, grant);
    return items.map(item => {
        if (!item || typeof item !== 'object' || (item !== grant && (item.history ||
            (item.npcId && item.npcId !== grant.npcId) || (item.factId && item.factId !== grant.factId)))) return null;
        const row = {
            npcId: grant.npcId, factId: grant.factId, ...exportEvidence(item),
            ...(item.testimony && { testimony: item.testimony })
        };
        // For pre-history exports the optional conflicting rumor is the only
        // copy. New exports already contain its original chronological row.
        if (items.length > 1) delete row.conflictRumor;
        return row;
    });
}

function applyAccount(graph, row, existing) {
    const fact = graph.facts.get(row.factId);
    if (!fact || !Number.isInteger(row.learnedAtMsg) || row.learnedAtMsg < fact.messageId ||
        (row.confidence != null && (!Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1)) ||
        (row.distortedContent != null && typeof row.distortedContent !== 'string') ||
        (row.basisFactIds && !Array.isArray(row.basisFactIds)) ||
        (!row.forgotten && !Object.hasOwn(EDGE_PRIORITY, row.sourceType))) return false;

    const edges = graph.knowledgeEdges.get(row.npcId);
    const prior = edges?.get(row.factId);
    if (!edges || fact.authorRevoked?.includes(row.npcId)) return false;
    // Match only pre-import records, once per occurrence. Within one backup
    // the same floor can contain learn → forget → relearn.
    const match = existing.findIndex(r => r.learnedAtMsg === row.learnedAtMsg && sameAccount(r, row));
    if (match >= 0) {
        existing.splice(match, 1);
        return true;
    }

    if (row.forgotten) {
        if (!row.manual || !prior || row.confidence !== 0 || row.sourceType) return false;
        edges.set(row.factId, addEvidence(prior, {
            factId: row.factId, forgotten: true, learnedAtMsg: row.learnedAtMsg, confidence: 0, manual: true
        }));
    } else if (row.testimony) {
        const archived = archivedTestimony(graph, row);
        if (!archived) return false;
        edges.set(row.factId, addEvidence(prior, archived));
    } else if (row.manual) {
        // Explicit author evidence is already dated. Calling the single-edit
        // UI path here could overwrite an earlier manual grant.
        edges.set(row.factId, addEvidence(prior, { factId: row.factId, ...exportEvidence(row) }));
    } else if (!graph.grantKnowledge(row, row.verifiedSource)) {
        return false;
    }
    const edge = edges.get(row.factId);
    if (edge && edge.learnedAtMsg === row.learnedAtMsg && edge.sourceType === row.sourceType) {
        restoreFeedback(edge, row);
    }
    return true;
}

// Replay oldest evidence first. Retry same-floor disclosures and inferences
// whose source appeared later in the JSON. A later floor can never supply
// evidence for a missing earlier grant.
function restoreAccounts(graph, grants, warnings) {
    const floors = new Map();
    const accepted = new Set();
    for (const grant of grants) {
        const existing = historyOf(graph.knowledgeEdges.get(grant.npcId)?.get(grant.factId));
        for (const row of accounts(grant)) {
            if (!row || !Number.isInteger(row.learnedAtMsg)) {
                warnings.push(`${grant.npcId} → ${grant.factId}：知情版本格式错误，已跳过`);
                continue;
            }
            if (!floors.has(row.learnedAtMsg)) floors.set(row.learnedAtMsg, []);
            floors.get(row.learnedAtMsg).push({ grant, row, existing });
        }
    }
    for (const floor of [...floors.keys()].sort((a, b) => a - b)) {
        let pending = floors.get(floor);
        while (pending.length) {
            const waiting = new Set();
            const retry = pending.filter(({ grant, row, existing }) => {
                if (!waiting.has(grant) && applyAccount(graph, row, existing)) {
                    accepted.add(grant);
                    return false;
                }
                waiting.add(grant);
                return true;
            });
            if (retry.length === pending.length) {
                for (const { row } of retry) warnings.push(`${row.npcId} → ${row.factId}：第${floor}楼获知依据或能力条件不足，已跳过`);
                break;
            }
            pending = retry;
        }
    }
    return accepted.size;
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
            if (f.authorRevoked || f.authorOriginalContent || sameFact || segmented || f.manual) {
                edits.set(f.id, {
                    ...authorFields(f, sameFact ? previous : null),
                    ...(f.manual === true && {manual: true}),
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
            if (edit.manual) fact.manual = true;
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
    let edges;
    if (payload.haroFormat === PORTABLE_FORMAT) {
        edges = restoreAccounts(targetGraph, grantsToApply, warnings);
    } else {
        // Legacy/custom imports always validate ordinary grants. They do not
        // carry historical receipts or author-selected forgotten snapshots.
        const refused = new Set();
        for (const g of targetGraph.applyGrants(grantsToApply)) {
            if (g.manual && targetGraph.grantManualKnowledge?.(g.npcId, g.factId, g)) continue;
            warnings.push(`${g.npcId} → ${g.factId}：获知依据或能力条件不足，已跳过`);
            refused.add(g);
        }
        for (const g of grantsToApply) {
            if (refused.has(g)) continue;
            const npc = targetGraph.resolveNpcId?.(g.npcId) ?? g.npcId;
            const fact = targetGraph.resolveFactRef?.(g.factId);
            const edge = targetGraph.knowledgeEdges?.get(npc)?.get(fact?.id);
            if (!edge) continue;
            restoreFeedback(edge, g);
            if (g.manual) edge.manual = true;
        }
        edges = grantsToApply.length - refused.size;
    }

    if (Array.isArray(payload.roleStates)) targetGraph.importRoleStates?.(payload.roleStates);
    if (Array.isArray(payload.beliefObservations)) {
        for (const obs of payload.beliefObservations) targetGraph.recordBelief?.(obs);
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
                resolvedAtMsg: c.resolvedAtMsg != null && Number.isInteger(Number(c.resolvedAtMsg)) ? Number(c.resolvedAtMsg) : null,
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
        edges,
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
            grantsByEvent.get(fact.eventId).push(exportAccount(npcId, edge, fact, excluded));
        }
    }
    return JSON.stringify({
        haroFormat: PORTABLE_FORMAT,
        ...(data.roleStates?.length && { roleStates: data.roleStates }),
        ...(data.beliefObservations?.length && { beliefObservations: data.beliefObservations }),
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
                ...(f.manual && { manual: true }),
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
