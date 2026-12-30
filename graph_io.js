/**
 * 图谱导入 / 导出（与 SillyTavern 无关的纯逻辑，便于离线测试）
 */

import { PROFILE_FIELDS, cloneNpcProfile } from './graph_primitives.js';
import { identityProof, identityNotes } from './character_identity.js';
import { restoreAliasSources } from './alias_sources.js';
import { sheetEvidence } from './character_sheet.js';
import { narratorFields } from './narrator_memory.js';
import { addEvidence, historyOf, sameAccount, rebuildKnowledge, EDGE_PRIORITY } from './knowledge_history.js';
import { mergePersonas, migrateTargets, plainPersonaName } from './persona_identity.js';
import { readPersonaEdge } from './persona_knowledge.js';
import { normalizeCommitment } from './commitment_history.js';
import { mapReceipts } from './recall_counts.js';
import { deserializeFloorSummaries } from './graph_snapshot.js';

// 0 是首个分支，null 表示本楼没有配对的用户消息，旧备份缺少字段则保持缺省。
function revisionFields(ev) {
    const result = {};
    for (const key of ['swipe', 'userSwipe', 'segmentIndex', 'refusedGrantCount']) {
        if (Number.isInteger(ev[key]) && ev[key] >= 0) result[key] = ev[key];
    }
    for (const key of ['userStamp', 'deltaStamp', 'inlineStamp', 'proseStamp', 'segmentOf', 'reviewFilter', 'relationReviewStamp']) {
        if (typeof ev[key] === 'string') result[key] = ev[key];
    }
    for (const key of ['coverageComplete', 'silent', 'partialDelta', 'metadataOnly', 'presetCalendar', 'manual', 'manualAccepted', 'noNewFacts', 'incompleteExtraction', 'reviewPending', 'reviewAttempted']) {
        if (typeof ev[key] === 'boolean') result[key] = ev[key];
    }
    if (Array.isArray(ev.identityNotes) && Array.isArray(ev.participants)) {
        // Re-derive claims from the quoted introduction, not a saved display value.
        const notes = ev.identityNotes.flatMap(note => typeof note?.quote === 'string' && note.quote.length <= 160
            ? identityNotes(note.quote, ev.participants) : []);
        if (notes.length) result.identityNotes = notes;
    }
    if (Array.isArray(ev.rejectedPairs)) result.rejectedPairs = ev.rejectedPairs
        .filter(pair => typeof pair?.npcId === 'string' && typeof pair.factId === 'string')
        .map(({npcId,factId}) => ({npcId,factId}));
    if (Array.isArray(ev.reviewedNoGrantPairs)) {
        const reviewed = ev.reviewedNoGrantPairs
            .filter(pair => typeof pair?.npcId === 'string' && typeof pair.factId === 'string' && pair.npcId && pair.factId)
            .map(({npcId,factId}) => ({npcId,factId}));
        if (reviewed.length) result.reviewedNoGrantPairs = reviewed;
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
        ...((fact.identityQuote === false || previous?.identityQuote === false) && {identityQuote:false}),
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
        ...(Array.isArray(e.negativeTriggers) && e.negativeTriggers.length ? { negativeTriggers: e.negativeTriggers } : {}),
        ...(Number.isInteger(e.noiseCount) && e.noiseCount > 0 ? { noiseCount: e.noiseCount } : {}),
        ...(Number.isInteger(e.hitCount) && e.hitCount > 0 ? { hitCount: e.hitCount } : {}),
        ...(e.hitScope === 'scene' || e.hitScope === 'global' ? { hitScope: e.hitScope } : {}),
        ...(Number.isInteger(e.staleCount) && e.staleCount > 0 ? { staleCount: e.staleCount } : {}),
        ...(typeof e.mergedInto === 'string' && e.mergedInto ? { mergedInto: e.mergedInto } : {}),
        ...(e.leakFlag && typeof e.leakFlag === 'object' ? { leakFlag: { ...e.leakFlag } } : {})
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
        edge.learnedTriggers = [...new Set(raw.learnedTriggers.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))].slice(-10);
    }
    if (Array.isArray(raw.negativeTriggers) && raw.negativeTriggers.length) {
        edge.negativeTriggers = [...new Set(raw.negativeTriggers.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))].slice(-6);
    }
    if (Number.isInteger(raw.noiseCount) && raw.noiseCount > 0) edge.noiseCount = Math.min(5, raw.noiseCount);
    if (Number.isInteger(raw.hitCount) && raw.hitCount > 0) edge.hitCount = Math.min(6, raw.hitCount);
    if (raw.hitScope === 'scene' || raw.hitScope === 'global') edge.hitScope = raw.hitScope;
    if (Number.isInteger(raw.staleCount) && raw.staleCount > 0) edge.staleCount = Math.min(3, raw.staleCount);
    if (typeof raw.mergedInto === 'string' && raw.mergedInto.trim()) edge.mergedInto = raw.mergedInto.trim();
    if (raw.leakFlag && typeof raw.leakFlag === 'object' && Number.isInteger(raw.leakFlag.floor)) {
        const status = ['quarantined', 'verified', 'manual_protected', 'revoked'].includes(raw.leakFlag.status)
            ? raw.leakFlag.status
            : 'quarantined';
        edge.leakFlag = {
            floor: raw.leakFlag.floor,
            status,
            reason: String(raw.leakFlag.reason || '').slice(0, 120),
            ...(raw.leakFlag.logId ? { logId: String(raw.leakFlag.logId).slice(0, 64) } : {}),
            ...(typeof raw.leakFlag.reviewStatus === 'string' && raw.leakFlag.reviewStatus ? { reviewStatus: raw.leakFlag.reviewStatus.slice(0, 32) } : {}),
            ...(typeof raw.leakFlag.reviewReason === 'string' && raw.leakFlag.reviewReason ? { reviewReason: raw.leakFlag.reviewReason.slice(0, 140) } : {}),
            ...(Number.isFinite(Number(raw.leakFlag.reviewedAt)) && Number(raw.leakFlag.reviewedAt) > 0 ? { reviewedAt: Number(raw.leakFlag.reviewedAt) } : {})
        };
    }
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
function restoreAccounts(graph, grants, warnings, onAccepted) {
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
                    onAccepted?.(row);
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

function availableImportId(id, reserved, occupied) {
    if (!occupied(id)) return id;
    for (let n = 1; ; n++) {
        const next = id + '~import' + n;
        if (!reserved.has(next) && !occupied(next)) return next;
    }
}

// A portable file can be merged into an existing graph. Resolve IDs before
// writing anything, including evidence that points to a later JSON entry.
// Reusing the same source ID at the same event/floor is still an editable
// import. A different source must not replace facts already known locally.
function prepareImport(payload, graph, incomingShortIds) {
    const list = value => Array.isArray(value) ? value : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const personaIds = new Map();
    // A graph first opened without avatar support may have used a name
    // to seed the ID. Match only a unique, non-empty host key, never a name.
    for (const p of list(payload.personas)) {
        if (!p?.avatarKey || !/^@user:[0-9a-f]{8}$/.test(p.id)) continue;
        const matches = [...graph.npcs.values()].filter(local => local?.avatarKey === p.avatarKey);
        if (matches.length === 1) personaIds.set(p.id, matches[0].id);
    }
    for (const n of list(payload.npcs)) {
        const nid = n && typeof n === 'object' ? (n.id || n.name) : '';
        if (!n?.isProtagonist || !nid) continue;
        const matches = n.avatarKey
            ? [...graph.npcs.values()].filter(local => local?.isProtagonist && local?.avatarKey === n.avatarKey)
            : [];
        if (matches.length === 1) {
            if (matches[0].id !== nid) personaIds.set(nid, matches[0].id);
        } else if (graph.npcs.has(nid) && !graph.npcs.get(nid)?.isProtagonist) {
            const tag = String(n.avatarKey || 'user').slice(0, 4);
            let next = `${nid}#${tag}`, k = 1;
            while (graph.npcs.has(next)) next = `${nid}#${tag}${++k}`;
            personaIds.set(nid, next);
        }
    }
    if (!events.length && !personaIds.size) return payload;
    const eventIds = new Map(), factIds = new Map(), shortIds = new Map();
    const reservedEvents = new Set(events.map(e => e?.id));
    const reservedFacts = new Set();
    for (const ev of events) {
        for (const f of Array.isArray(ev?.facts) ? ev.facts : []) {
            if (f?.id && reservedFacts.has(f.id)) throw Error(`备份中的事实 ID 重复，无法确定知情引用归属：${f.id}`);
            if (f?.id) reservedFacts.add(f.id);
        }
    }
    for (const [id, fact] of graph.facts) if (fact.shortId) shortIds.set(fact.shortId, id);
    const reassignedShortIds = new Set();
    for (const ev of events) {
        const floor = Number(ev.messageId ?? 0);
        const eventId = availableImportId(ev.id, reservedEvents, key => {
            const old = graph.events.get(key);
            return old && old.messageId !== floor;
        });
        if (eventId !== ev.id) eventIds.set(ev.id, eventId);
        const old = graph.events.get(eventId);
        if (['swipe', 'userSwipe'].some(k => Number.isInteger(ev[k]) && Number.isInteger(old?.[k]) && old[k] !== ev[k])) {
            throw Error(`第${floor}楼的候选回复与当前图谱不同，请先切换到对应的候选回复再合并。`);
        }
        for (const f of Array.isArray(ev.facts) ? ev.facts : []) {
            if (typeof f?.id !== 'string' || !f.id) continue;
            const id = availableImportId(f.id, reservedFacts, key => {
                const prior = graph.facts.get(key);
                return prior ? prior.eventId !== eventId || prior.messageId !== (f.messageId ?? floor) : shortIds.has(key);
            });
            if (id !== f.id) factIds.set(f.id, id);
            const original = f.shortId || f.id;
            if (/^f\d+$/.test(original)) {
                incomingShortIds.set(original, incomingShortIds.has(original) ? null : id);
            }
            if (f.shortId && shortIds.has(f.shortId) && shortIds.get(f.shortId) !== id) reassignedShortIds.add(id);
        }
    }
    if (!eventIds.size && !factIds.size && !reassignedShortIds.size && !personaIds.size) return payload;
    const copy = structuredClone(payload);
    const eventId = id => eventIds.get(id) || id;
    const factId = id => factIds.get(id) || id;
    const personaId = id => personaIds.get(id) || id;
    if (personaIds.size) {
        copy.activePersonaId = personaId(copy.activePersonaId);
        for (const row of list(copy.personaFloors)) if (Array.isArray(row)) row[1] = personaId(row[1]);
        for (const p of list(copy.personas)) if (p?.id) p.id = personaId(p.id);
        for (const actor of list(copy.npcs)) {
            const aid = actor && typeof actor === 'object' ? (actor.id || actor.name) : '';
            if (actor?.isProtagonist && aid && personaIds.has(aid)) {
                actor.id = personaId(aid);
                actor.name ||= aid;
            }
        }
    }
    function remapEvidence(row) {
        if (!row) return;
        if (row.factId) row.factId = factId(row.factId);
        if (row.evidenceFactId) row.evidenceFactId = factId(row.evidenceFactId);
        if (typeof row.mergedInto === 'string' && row.mergedInto) row.mergedInto = factId(row.mergedInto);
        if (Array.isArray(row.keyFactIds)) row.keyFactIds = row.keyFactIds.map(factId);
        if (Array.isArray(row.basisFactIds)) row.basisFactIds = row.basisFactIds.map(factId);
        if (Array.isArray(row.linkedFactIds)) row.linkedFactIds = row.linkedFactIds.map(factId);
        if (row.sceneId) row.sceneId = eventId(row.sceneId);
        if (row.npcId) row.npcId = personaId(row.npcId);
        if (row.sourceNpc) row.sourceNpc = personaId(row.sourceNpc);
        if (row.testimony) {
            row.testimony.eventId = eventId(row.testimony.eventId);
            row.testimony.factId = factId(row.testimony.factId);
        }
    }
    for (const ev of list(copy.events)) {
        ev.id = eventId(ev.id);
        if (ev.segmentOf) ev.segmentOf = eventId(ev.segmentOf);
        if (ev.segmentIds) ev.segmentIds = list(ev.segmentIds).map(eventId);
        if (personaIds.size) {
            if (Array.isArray(ev.participants)) ev.participants = [...new Set(ev.participants.map(personaId))];
            if (Array.isArray(ev.trackedNpcs)) ev.trackedNpcs = [...new Set(ev.trackedNpcs.map(personaId))];
            if (Array.isArray(ev.userMsgPresent)) ev.userMsgPresent = [...new Set(ev.userMsgPresent.map(personaId))];
        }
        if (ev.backfill?.sharedFactIds) ev.backfill.sharedFactIds = list(ev.backfill.sharedFactIds).map(factId);
        for (const f of list(ev.facts)) {
            if (!f?.id) continue;
            f.id = factId(f.id);
            if (Array.isArray(f.authorRevoked)) f.authorRevoked = f.authorRevoked.map(personaId);
            if (personaIds.size) {
                if (Array.isArray(f.entities)) f.entities = f.entities.map(personaId);
                if (Array.isArray(f.focalEntities)) f.focalEntities = f.focalEntities.map(personaId);
                if (Array.isArray(f.secondaryEntities)) f.secondaryEntities = f.secondaryEntities.map(personaId);
                if (f.state?.entity) f.state.entity = personaId(f.state.entity);
                if (f.personaAction) f.personaAction = personaId(f.personaAction);
                if (f.roleChange) {
                    if (f.roleChange.id) f.roleChange.id = personaId(f.roleChange.id);
                    if (f.roleChange.value) f.roleChange.value = personaId(f.roleChange.value);
                    if (f.roleChange.releasedBy) f.roleChange.releasedBy = personaId(f.roleChange.releasedBy);
                }
            }
            if (f.supersedesFactId) f.supersedesFactId = factId(f.supersedesFactId);
            if (f.supersededBy) f.supersededBy = factId(f.supersededBy);
            if (reassignedShortIds.has(f.id)) f.shortId = graph.facts.get(f.id)?.shortId;
        }
        for (const grant of list(ev.grants)) {
            remapEvidence(grant);
            list(grant?.history).forEach(remapEvidence);
        }
    }
    for (const actor of [...list(copy.npcs), ...list(copy.personas)]) {
        for (const dict of [actor?.autoAliases,actor?.aliasCandidates]) {
            for (const info of Object.values(dict || {})) {
                for (const row of list(info?.observations)) if (Array.isArray(row) && row[1]) row[1] = eventId(row[1]);
            }
        }
        for (const [from, to] of personaIds) {
            if (actor?.relations?.[from]) {
                actor.relations[to] = graph.mergeRelationHistory(actor.relations[to], actor.relations[from]);
                delete actor.relations[from];
            }
        }
        for (const entry of list(actor?.profile?.selfTitleLog)) {
            if (entry?.originEvent) entry.originEvent = eventId(entry.originEvent);
        }
        for (const rel of Object.values(actor?.relations || {})) {
            remapEvidence(rel);
            remapEvidence(rel?.baseline);
            for (const change of list(rel?.revisions)) {
                if (change?.originEvent) change.originEvent = eventId(change.originEvent);
                remapEvidence(change?.prev);
                remapEvidence(change?.next);
            }
            for (const entry of list(rel?.addressLog)) {
                if (entry?.originEvent) entry.originEvent = eventId(entry.originEvent);
                if (entry?.evidenceFactId) entry.evidenceFactId = factId(entry.evidenceFactId);
            }
        }
        for (const ch of list(actor?.chapters)) if (ch?.factIds) ch.factIds = list(ch.factIds).map(factId);
        for (const edge of list(actor?.knowledge)) {
            remapEvidence(edge);
            list(edge?.history).forEach(remapEvidence);
        }
    }
    for (const c of list(copy.commitments)) {
        for (const row of [c, ...list(c?.history)]) {
            remapEvidence(row);
            if (row?.actorId) row.actorId=personaId(row.actorId);
            if (row?.knowers) row.knowers = list(row.knowers).map(personaId);
            if (row?.withNpcs) row.withNpcs = list(row.withNpcs).map(personaId);
        }
        for (const r of list(c?.reminders)) if (r?.npcId) r.npcId = personaId(r.npcId);
    }
    for (const obs of list(copy.beliefObservations)) {
        remapEvidence(obs);
        if (personaIds.size) {
            if (obs?.holder) obs.holder = personaId(obs.holder);
            if (obs?.subject) obs.subject = personaId(obs.subject);
        }
    }
    for (const entry of list(copy.recallLog)) {
        if (personaIds.size && Array.isArray(entry) && entry[0]) entry[0] = personaId(entry[0]);
        for (const row of list(entry?.[1])) row[1] = list(row[1]).map(factId);
    }
    for (const entry of list(copy.floorSummaries)) {
        const rec = Array.isArray(entry) ? entry[1] : entry;
        if (!rec || typeof rec !== 'object') continue;
        for (const seg of list(rec.segments)) {
            if (!seg || typeof seg !== 'object') continue;
            if (Array.isArray(seg.factIds)) seg.factIds = [...new Set(seg.factIds.map(factId))];
            if (personaIds.size && Array.isArray(seg.participants)) {
                seg.participants = [...new Set(seg.participants.map(personaId))];
            }
        }
    }
    if (Array.isArray(copy.verifiedRecalls)) {
        // A dangling ID can coincide with a freshly allocated replacement.
        copy.verifiedRecalls = mapReceipts(copy.verifiedRecalls, {
            owner: personaId,
            fact: id => reservedFacts.has(id) ? factId(id) : null
        });
    }
    return copy;
}

function restoreRelations(graph, owner, incoming, idMap = null) {
    if (!owner || !incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return;
    const merged = Object.assign(Object.create(null), owner.relations);
    for (const [rawKey, raw] of Object.entries(incoming)) {
        const key = idMap?.get(rawKey) ?? rawKey;
        const target = graph.resolveRelationTarget(key, null, { legacy: true });
        if (!target || target === owner.id) continue;
        const record = graph.mergeRelationHistory(merged[target], raw);
        if (record) merged[target] = record;
    }
    owner.relations = merged;
    graph.graphVersion++;
}

function restorePersonaKnowledge(graph, personas, warnings, idMap = null) {
    for (const p of personas) {
        const targetId = idMap?.get(p?.id) ?? p?.id;
        const person = graph.npcs.get(targetId);
        if (!person) continue;
        if (!graph.knowledgeEdges.has(targetId)) graph.knowledgeEdges.set(targetId, new Map());
        const edges = graph.knowledgeEdges.get(targetId);
        for (const raw of Array.isArray(p.knowledge) ? p.knowledge : []) {
            const fid = raw?.factId;
            const fact = graph.facts.get(fid);
            const history = Array.isArray(raw?.history) ? raw.history.filter(item => item && !item.history &&
                (!item.factId || item.factId === fid) && (!item.personaId || item.personaId === p.id)) : [];
            const edge = fact && !fact.authorRevoked?.includes(targetId) && !fact.authorRevoked?.includes(p.id) &&
                (!raw.personaId || raw.personaId === p.id) && readPersonaEdge(fid, { ...raw, history });
            const rows = historyOf(edge).filter(r => r.learnedAtMsg >= fact.messageId && r.confidence > 0 &&
                (r.sourceType !== 'ACTOR' || r.learnedAtMsg === fact.messageId) &&
                (r.sourceType !== 'WITNESS' || !(fact.subtle || fact.requiresAbilities?.length) || r.noticedCue));
            if (!rows.length) {
                warnings.push(`${person.name || targetId} → ${fid || '?'}：事实或获知依据无效，已跳过`);
                continue;
            }
            const prior = edges.get(fid);
            const existing = historyOf(prior);
            const fresh = rows.filter(row => {
                const match = existing.findIndex(r => r.learnedAtMsg === row.learnedAtMsg && sameAccount(r, row));
                if (match === -1) return true;
                existing.splice(match, 1);
                return false;
            });
            if (fresh.length) edges.set(fid, rebuildKnowledge([...historyOf(prior), ...fresh]));
        }
    }
}

// Current portable files contain complete versions. Never inherit the top-level
// list of all knowers when importing a disclosure that names fewer people.
function readCommitment(graph, raw, id, idMap = null) {
    const at = Number.isSafeInteger(Number(raw.createdAtMsg)) ? Number(raw.createdAtMsg) : 0;
    const identify = (name, floor) => {
        const mapped = idMap?.get(name) ?? name;
        const owner = graph.resolveRelationTarget(mapped, floor, { legacy: true });
        return owner && !graph.findExcludedNpc(owner) ? owner : '';
    };
    const actors = (list, floor) => [...new Set(list.map(name => identify(name, floor)).filter(Boolean))];
    const versioned = raw.history != null;
    if (versioned && (!Array.isArray(raw.history) || !raw.history.length || raw.history.some((v, i) =>
        !Number.isSafeInteger(v?.floor) || v.floor < (i ? raw.history[i - 1].floor : at) ||
        !Array.isArray(v.knowers) || v.history || (v.id && v.id !== raw.id)))) return null;
    const c = normalizeCommitment({
        ...raw, id, createdAtMsg: at, reminders: [],
        externalRef: typeof raw.externalRef === 'string' ? raw.externalRef.trim() : '',
        resolvedAtMsg: raw.resolvedAtMsg != null ? Number(raw.resolvedAtMsg) : null
    });
    if (!c || (versioned && c.history.length !== raw.history.length)) return null;
    for (const row of c.history) {
        const fact = row.factId && graph.facts.get(row.factId);
        const floor = row.source === 'legacy' ? at : row.floor;
        if (row.actorId) {
            const mappedActor = idMap?.get(row.actorId) ?? row.actorId;
            if (graph.personaIdAtFloor(floor) !== mappedActor || fact?.messageId !== floor) return null;
            row.actorId = mappedActor;
        }
        row.knowers = actors(row.knowers, floor)
            .filter(name => !fact?.authorRevoked?.includes(name))
            .map(name => graph.npcs.has(name) || name === '玩家'
                ? name : graph.ensureNpc(name)).filter(Boolean);
        row.withNpcs = actors(row.withNpcs, floor);
    }
    c.reminders = (Array.isArray(raw.reminders) ? raw.reminders : [])
        .map(r => ({ ...r, npcId: identify(r?.npcId, r?.floor) }))
        .filter(r => r.npcId && c.history.some(v => v.floor <= r.floor && v.knowers.includes(r.npcId)));
    return normalizeCommitment(c);
}

// Different imports may reuse both an ID and a generic description. Compare
// the actual timeline, including who was told, before extending an existing one.
function sharesCommitmentHistory(a, b) {
    const key = row => JSON.stringify([
        row.floor, row.content, row.status, row.actorId, row.factId, row.condition, row.createdStoryTime, row.changed, row.inform, row.keepStatus,
        row.triggerLocation, row.triggerTime, [...row.triggerItems].sort(),
        [...(row.prerequisites || [])].sort(), [...(row.dependsOnIds || [])].sort(), [...(row.linkedFactIds || [])].sort(),
        [...row.knowers].sort(), [...row.withNpcs].sort()
    ]);
    for (let i = 0; i < Math.min(a.history.length, b.history.length); i++) {
        if (key(a.history[i]) !== key(b.history[i])) return false;
    }
    return true;
}

function restoreCommitments(graph, records, warnings, idMap = null) {
    const reserved = new Set(records.map(c => typeof c?.id === 'string' && c.id.trim()));
    const commitmentIdMap = new Map();
    const importedIds = [];
    for (const raw of records) {
        if (!raw || typeof raw !== 'object') continue;
        // Stable fallback makes repeated imports of an ID-less file idempotent.
        const rawId = (typeof raw.id === 'string' && raw.id.trim()) ||
            `cmt_imp_${Number(raw.createdAtMsg) || 0}`;
        const incoming = readCommitment(graph, raw, rawId, idMap);
        if (!incoming) {
            warnings.push(`约定 ${rawId} 的历史或知情人无效，已跳过`);
            continue;
        }
        const id = availableImportId(rawId, reserved, key => {
            const local = normalizeCommitment(graph.commitments.get(key));
            return local && !sharesCommitmentHistory(local, incoming);
        });
        if (rawId !== id) commitmentIdMap.set(rawId, id);
        const previous = normalizeCommitment(graph.commitments.get(id));
        const merged = previous?.history.length >= incoming.history.length ? previous : incoming;
        if (previous) {
            const all = [...previous.reminders, ...incoming.reminders];
            merged.reminders = [...new Map(all.map(r => [JSON.stringify(r), r])).values()].sort((a, b) => a.floor - b.floor);
        }
        merged.id = id;
        if (rawId !== id && raw.id) merged.externalRef ||= rawId;
        graph.commitments.set(id, merged);
        importedIds.push(id);
        graph.graphVersion++;
    }
    if (commitmentIdMap.size) {
        const remapDep = dep => commitmentIdMap.get(dep) || dep;
        for (const cid of importedIds) {
            const c = graph.commitments.get(cid);
            if (!c) continue;
            let dirty = false;
            if (Array.isArray(c.dependsOnIds) && c.dependsOnIds.some(d => commitmentIdMap.has(d))) {
                c.dependsOnIds = [...new Set(c.dependsOnIds.map(remapDep))];
                dirty = true;
            }
            for (const row of c.history || []) {
                if (Array.isArray(row?.dependsOnIds) && row.dependsOnIds.some(d => commitmentIdMap.has(d))) {
                    row.dependsOnIds = [...new Set(row.dependsOnIds.map(remapDep))];
                    dirty = true;
                }
            }
            if (dirty) graph.commitments.set(cid, normalizeCommitment(c));
        }
    }
}

export async function importGraphJson(text, targetGraph) {
    let payload;
    try {
        payload = typeof text === 'string' ? JSON.parse(text) : text;
    } catch (err) {
        throw new Error('JSON 解析失败：' + err.message);
    }
    if (!payload || typeof payload !== 'object') throw new Error('导入内容必须是 JSON 对象');

    const incomingShortIds = new Map(), threadIds = new Set();
    payload = prepareImport(payload, targetGraph, incomingShortIds);
    const npcs = Array.isArray(payload.npcs) ? payload.npcs : [];
    const personas = Array.isArray(payload.personas) ? payload.personas.filter(p => p?.id && p?.name) : [];
    const events = Array.isArray(payload.events) ? payload.events : [];
    const commitments = Array.isArray(payload.commitments) ? payload.commitments : [];
    const floorSummaries = Array.isArray(payload.floorSummaries) ? payload.floorSummaries : [];
    if (!npcs.length && !events.length && !payload.excludedNpcs?.length && !payload.archivedNpcs?.length && !commitments.length && !personas.length && !floorSummaries.length) throw new Error('JSON 里没有 npcs 或 events');

    let personaIdMap = new Map();
    if (personas.length) {
        const seen = new Set();
        for (const p of personas) {
            const old = targetGraph.npcs.get(p.id) || [...targetGraph.npcs.values()].find(n => n?.isProtagonist && n.id === p.name);
            if (seen.has(p.id) || (old?.avatarKey && p.avatarKey && old.avatarKey !== p.avatarKey)) {
                throw Error(`${plainPersonaName(p.name)} 的身份标识冲突，请核对备份来源后再合并。`);
            }
            seen.add(p.id);
        }
        personaIdMap = mergePersonas(targetGraph, {
            activePersonaId: payload.activePersonaId, personaFloors: payload.personaFloors,
            personas: personas.map(p => [p.id, { ...p, knowledge: [], relations: {} }])
        }) || new Map();
    }
    const seenProtags = new Set();
    for (const n of npcs) {
        if (!n || typeof n !== 'object' || !n.isProtagonist) continue;
        const pid = n.id || n.name;
        const old = targetGraph.npcs?.get(pid);
        if (seenProtags.has(pid) || (old?.isProtagonist && old.avatarKey && n.avatarKey && old.avatarKey !== n.avatarKey)) {
            throw Error(`${plainPersonaName(n.name || pid)} 的身份标识冲突，请核对备份来源后再合并。`);
        }
        seenProtags.add(pid);
    }
    for (const record of Array.isArray(payload.excludedNpcs) ? payload.excludedNpcs : []) targetGraph.excludeNpcRecord?.(record);

    const pendingRelations = [];
    const pendingArchived = new Set(Array.isArray(payload.archivedNpcs) ? payload.archivedNpcs.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()) : []);
    for (const n of npcs) {
        const rawId = typeof n === 'string' ? n : (n?.id || n?.name);
        const displayName = typeof n === 'string' ? n : (n?.name || n?.id);
        if (rawId) {
            if (n && typeof n === 'object' && n.isProtagonist) {
                let npcObj = targetGraph.npcs?.get(rawId);
                const priorAliases = npcObj?.aliases;
                const aliases = Array.isArray(n?.aliases) ? n.aliases.filter(a => !npcObj?.rejectedAliases?.includes(a)) : [];
                if (!npcObj) {
                    npcObj = {
                        id: rawId,
                        name: displayName,
                        aliases: [...new Set(aliases.filter(a => a && a !== displayName && a !== rawId))],
                        isProtagonist: true
                    };
                    targetGraph.npcs.set(rawId, npcObj);
                    if (!targetGraph.knowledgeEdges.has(rawId)) targetGraph.knowledgeEdges.set(rawId, new Map());
                    targetGraph.graphVersion++;
                } else {
                    npcObj.isProtagonist = true;
                    if (aliases.length) {
                        npcObj.aliases = [...new Set([...(npcObj.aliases || []), ...aliases].filter(a => a && a !== npcObj.name && a !== npcObj.id))];
                    }
                }
                if (n?.abilities !== undefined) targetGraph.setAbilities(rawId, n.abilities);
                if (n?.archived === true) pendingArchived.add(rawId);
                if (typeof n?.avatarKey === 'string' && n.avatarKey.trim() && !npcObj.avatarKey) npcObj.avatarKey = n.avatarKey.trim();
                if (displayName && displayName !== npcObj.name) npcObj.name = displayName;
                restoreAliasSources(npcObj, n, priorAliases);
                if (n?.profile && typeof n.profile === 'object') {
                    npcObj.profile = cloneNpcProfile(n.profile);
                }
                if (n?.relations) pendingRelations.push([npcObj, n.relations]);
                if (Array.isArray(n?.chapters) && n.chapters.length) {
                    npcObj.chapters = n.chapters.map(ch => JSON.parse(JSON.stringify(ch)));
                }
                continue;
            }
            const previous = targetGraph.npcs?.get(targetGraph.resolveNpcId?.(rawId) ?? rawId);
            if (previous?.avatarKey && n?.avatarKey && previous.avatarKey !== n.avatarKey) {
                throw Error(`${plainPersonaName(displayName)} 的身份标识冲突，请核对备份来源后再合并。`);
            }
            const priorAliases = previous?.aliases;
            const aliases = Array.isArray(n?.aliases) ? n.aliases.filter(a => !previous?.rejectedAliases?.includes(a)) : [];
            const originOpt = n?.origin === 'auto' || n?.origin === 'manual' ? { origin: n.origin } : null;
            const resolved = typeof targetGraph.registerNpc === 'function'
                ? targetGraph.registerNpc(rawId, displayName, aliases, originOpt)
                : targetGraph.ensureNpc(rawId, displayName, aliases, originOpt);
            if (n?.abilities !== undefined) targetGraph.setAbilities(resolved || rawId, n.abilities);
            if (n?.archived === true && resolved) pendingArchived.add(resolved);
            if (resolved && targetGraph.npcs?.has(resolved)) {
                const npcObj = targetGraph.npcs.get(resolved);
                if (typeof n?.avatarKey === 'string' && n.avatarKey.trim() && !npcObj.avatarKey) npcObj.avatarKey = n.avatarKey.trim();
                if (displayName && displayName !== npcObj.name) npcObj.name = displayName;
                restoreAliasSources(npcObj, n, priorAliases);
                if (n?.profile && typeof n.profile === 'object') {
                    npcObj.profile = cloneNpcProfile(n.profile);
                }
                if (n?.relations) pendingRelations.push([npcObj, n.relations]);
                if (Array.isArray(n?.chapters) && n.chapters.length) {
                    npcObj.chapters = n.chapters.map(ch => JSON.parse(JSON.stringify(ch)));
                }
            }
        }
    }
    if (!personas.length && (payload.activePersonaId || payload.personaFloors?.length)) {
        mergePersonas(targetGraph, { activePersonaId: payload.activePersonaId, personaFloors: payload.personaFloors });
    }

    if (typeof payload.factSeq === 'number' && Number.isFinite(payload.factSeq)) {
        targetGraph.factSeq = Math.max(targetGraph.factSeq || 0, payload.factSeq);
    }
    // Legacy exports may omit factSeq. Reserve incoming numbers before the
    // first collision allocates a replacement used by a later imported fact.
    for (const ref of incomingShortIds.keys()) {
        const n = Number(ref.slice(1));
        if (Number.isSafeInteger(n)) targetGraph.factSeq = Math.max(targetGraph.factSeq || 0, n);
    }

    let factCount = 0;
    const pendingGrants = [];
    const receipts = Array.isArray(payload.verifiedRecalls) ? payload.verifiedRecalls : [];
    const receiptFacts = new Set();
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
            const hasTierMeta = ['core', 'long_term', 'episodic', 'transient'].includes(f.memoryTier) || (f.compacted && typeof f.compacted === 'object');
            if (f.identityQuote === false || f.authorRevoked || f.authorOriginalContent || sameFact || segmented || f.manual || f.narratorBackground === true || f.narratorChoice || f.evidenceIssue === true || hasTierMeta) {
                edits.set(f.id, {
                    ...authorFields(f, sameFact ? previous : null),
                    ...narratorFields(sameFact && f.narratorBackground == null && !f.narratorChoice ? previous : f),
                    ...(f.manual === true && {manual: true}),
                    ...(segmented && { segmentIndex: f.segmentIndex }),
                    ...(['core', 'long_term', 'episodic', 'transient'].includes(f.memoryTier) ? { memoryTier: f.memoryTier } : {}),
                    ...(f.compacted && typeof f.compacted === 'object' ? { compacted: {
                        atFloor: Number.isInteger(f.compacted.atFloor) ? f.compacted.atFloor : (Number(ev.messageId) || 0),
                        tier: 'transient',
                        reason: String(f.compacted.reason || '').slice(0, 120),
                        ts: Number(f.compacted.ts) || 0
                    } } : {})
                });
            }
            cleanFacts.push({
                ...f,
                ...(sameFact && previous.shortId && { shortId: previous.shortId }),
                ...((f.isCore || f.core || (sameFact && previous.isCore && f.isCore !== false)) ? { isCore: true } : {}),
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
        if (receipts.length) for (const id of validFacts) receiptFacts.add(id);

        await targetGraph.ingestEvent({
            event: {
                id: ev.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                messageId: Number(ev.messageId ?? 0),
                timestamp: ev.timestamp || '',
                location: ev.location || '',
                participants,
                ...(Array.isArray(ev.earlierParticipants) && ev.earlierParticipants.length && { earlierParticipants: [...ev.earlierParticipants] }),
                ...(Array.isArray(ev.trackedNpcs) && {trackedNpcs:ev.trackedNpcs}),
                summary: ev.summary || '',
                ...(ev.floorStamp !== undefined && { floorStamp: ev.floorStamp }),
                ...revisionFields(ev),
                ...(Array.isArray(ev.userMsgPresent) && { userMsgPresent: [...ev.userMsgPresent] }),
                ...(ev.backfill && { backfill: ev.backfill }),
                ...(ev.npcRepair && {npcRepair:ev.npcRepair})
            },
            facts: cleanFacts
        }, { allowConsolidationFields: payload.haroFormat === PORTABLE_FORMAT });

        // 作者操作只由备份导入恢复，不能放开模型共用的 ingestEvent 写入这些字段。
        for (const [id, edit] of edits) {
            const fact = targetGraph.facts?.get(id);
            if (!fact) continue;
            if (edit.segmentIndex != null) fact.segmentIndex = edit.segmentIndex;
            if (edit.memoryTier) fact.memoryTier = edit.memoryTier;
            if (edit.compacted) fact.compacted = { ...edit.compacted };
            Object.assign(fact, narratorFields({ ...edit, isSecret: fact.isSecret }));
            if (edit.identityQuote === false) {
                fact.identityQuote = false;
                fact.evidenceIssue = true;
            }
            if (edit.manual) fact.manual = true;
            if (edit.authorOriginalContent) fact.authorOriginalContent = edit.authorOriginalContent;
            if (edit.authorRevoked) {
                const contextNpcs = targetGraph.events?.get(fact.eventId)?.participants;
                fact.authorRevoked = [...new Set(edit.authorRevoked.map(name => {
                    const mapped = personaIdMap.get(name) ?? name;
                    return targetGraph.resolveNpcId?.(mapped, { contextNpcs }) ?? mapped;
                }))];
                for (const npcId of fact.authorRevoked) targetGraph.revokeKnowledge?.(npcId, id);
            }
        }
        // A portable file can contain stale or fabricated derived values.
        // Recreate each profile fact from the recorded quote, never copy actor IDs.
        for (const f of cleanFacts) {
            const stored=targetGraph.facts.get(f.id);
            if (!stored || stored.content!==f.content || stored.authorOriginalContent) continue;
            if (stored.identityQuote !== false && typeof f.identityQuote === 'string' && f.identityQuote.length <= 220) {
                const proof = identityProof(targetGraph,stored,f.identityQuote);
                if (proof !== null) stored.identityQuote = proof;
                if (proof === false) stored.evidenceIssue = true;
            }
            if (f.sheetProof && sheetEvidence(targetGraph,stored,f.sheetProof,f.sheetProof)) stored.sheetProof=f.sheetProof;
            if (typeof f.profileQuote!=='string' || !f.profileQuote.trim() || f.profileQuote.length>240) continue;
            targetGraph.projectProfileChanges?.([{...stored, quote:f.profileQuote}],stored.messageId,f.profileQuote);
        }
        for (const fact of cleanFacts) if (fact.narrative) threadIds.add(fact.id);
        factCount += cleanFacts.length;
        pendingGrants.push(...validGrants.map(g => ({ learnedAtMsg: Number(ev.messageId ?? 0), ...g })));
    }

    // The same f-number may already belong to a different local story. Wait
    // until every event has its final short IDs, including out-of-order imports.
    // Never fall back to a similarly numbered local clue for an orphaned link.
    for (const id of threadIds) {
        const fact = targetGraph.facts.get(id);
        const ref = fact?.narrative?.key;
        if (!/^f\d+$/.test(ref)) continue;
        const sourceId = incomingShortIds.get(ref);
        const previous = threadIds.has(sourceId) && targetGraph.facts.get(sourceId);
        if (!previous?.narrative || !previous.shortId) {
            delete fact.narrative;
            warnings.push(`事实 ${id} 的伏笔引用 ${ref} 缺失或重号，已保留事实并跳过关联`);
        } else {
            fact.narrative.key = previous.shortId;
        }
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
    // Only count evidence actually imported. Local accounts may be older
    // than the incoming ones, or even have the same ID as a rejected grant.
    const receiptPairs = new Map();
    const accept = receiptFacts.size ? ({npcId, factId, learnedAtMsg, forgotten}) => {
        if (forgotten || !receiptFacts.has(factId) || !Number.isInteger(learnedAtMsg)) return;
        if (!receiptPairs.has(npcId)) receiptPairs.set(npcId, new Map());
        const times = receiptPairs.get(npcId);
        times.set(factId, Math.min(times.get(factId) ?? Infinity, learnedAtMsg));
    } : null;
    let edges;
    if (payload.haroFormat === PORTABLE_FORMAT) {
        edges = restoreAccounts(targetGraph, grantsToApply, warnings, accept);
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
            accept?.(g);
            restoreFeedback(edge, g);
            if (g.manual) edge.manual = true;
        }
        edges = grantsToApply.length - refused.size;
    }

    if (Array.isArray(payload.beliefObservations)) {
        for (const obs of payload.beliefObservations) targetGraph.recordBelief?.(obs);
    }

    restorePersonaKnowledge(targetGraph, personas, warnings, personaIdMap);
    for (const [owner, relations] of pendingRelations) restoreRelations(targetGraph, owner, relations, personaIdMap);
    for (const p of personas) restoreRelations(targetGraph, targetGraph.npcs.get(personaIdMap.get(p.id) ?? p.id), p.relations, personaIdMap);
    if (commitments.length && targetGraph.commitments) restoreCommitments(targetGraph, commitments, warnings, personaIdMap);
    if (targetGraph.activePersonaId || personaIdMap.size) migrateTargets(targetGraph);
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
    let importedSummaries = 0;
    if (floorSummaries.length) {
        const parsedSummaries = deserializeFloorSummaries(floorSummaries);
        for (const [floor, rec] of parsedSummaries) {
            if (typeof targetGraph.setFloorSummary === 'function') {
                const saved = targetGraph.setFloorSummary(floor, rec);
                if (saved) importedSummaries++;
            } else if (targetGraph.floorSummaries instanceof Map) {
                targetGraph.floorSummaries.set(floor, rec);
                if (typeof targetGraph.graphVersion === 'number') targetGraph.graphVersion++;
                importedSummaries++;
            }
        }
    }
    if (receiptPairs.size) {
        // Recheck the actual historical grant after all testimony and author
        // revocations have been restored. No transcript or prompt is imported.
        targetGraph.recordVerifiedRecalls(mapReceipts(receipts, {
            keep: (npc, id, floor) => receiptPairs.get(npc)?.get(id) <= floor
        }));
    }

    if (pendingArchived.size && typeof targetGraph.archiveNpc === 'function') {
        for (const id of pendingArchived) targetGraph.archiveNpc(id);
    }
    if ([...(targetGraph.facts?.values() || [])].some(f => f?.isEpisode || f?.consolidatedInto)) {
        targetGraph.rebuildDerivedIndexes?.();
    }

    return {
        npcs: npcs.length,
        events: events.length,
        facts: factCount,
        edges,
        ...(importedSummaries ? { floorSummaries: importedSummaries } : {}),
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
        ...(data.activePersonaId && { activePersonaId: data.activePersonaId }),
        ...(data.personaFloors?.length && { personaFloors: data.personaFloors }),
        ...(data.beliefObservations?.length && { beliefObservations: data.beliefObservations }),
        factSeq: data.factSeq ?? 0,
        ...(data.excludedNpcs?.length && {excludedNpcs:data.excludedNpcs}),
        ...(data.archivedNpcs?.length && { archivedNpcs: [...data.archivedNpcs] }),
        npcs: data.npcs.map(([id, v]) => {
            const hasAbilities = Boolean(v?.abilities?.length);
            const hasAliases = Boolean(v?.aliases?.length);
            const hasArchived = Boolean(v?.archived);
            const hasProtagonist = Boolean(v?.isProtagonist || v?.avatarKey || (v?.name && v.name !== id));
            const hasProfile = Boolean(v?.profile && typeof v.profile === 'object' && (
                PROFILE_FIELDS.some(field=>v.profile[field]) || v.profile.loreSeeded ||
                (Array.isArray(v.profile.revisions) && v.profile.revisions.length) ||
                (Array.isArray(v.profile.selfTitleLog) && v.profile.selfTitleLog.length) ||
                (Array.isArray(v.profile.loreStages) && v.profile.loreStages.length)
            ));
            const hasRelations = Boolean(v?.relations && typeof v.relations === 'object' && Object.keys(v.relations).length > 0);
            const hasChapters = Boolean(Array.isArray(v?.chapters) && v.chapters.length > 0);
            if (!hasAbilities && !hasAliases && !v?.aliasCandidates && !v?.rejectedAliases?.length && !hasArchived && !hasProtagonist && !hasProfile && !hasRelations && !hasChapters && !v?.origin) return id;
            return {
                ...(v?.name && v.name !== id ? { id, name: v.name } : { name: id }),
                ...(v?.origin === 'auto' || v?.origin === 'manual' ? { origin: v.origin } : {}),
                ...(v?.isProtagonist && { isProtagonist: true }),
                ...(v?.avatarKey && { avatarKey: v.avatarKey }),
                ...(hasAliases && { aliases: v.aliases }),
                ...(v?.autoAliases && {autoAliases:v.autoAliases}),
                ...(v?.aliasCandidates && {aliasCandidates:v.aliasCandidates}),
                ...(v?.rejectedAliases?.length && {rejectedAliases:v.rejectedAliases}),
                ...(hasAbilities && { abilities: v.abilities }),
                ...(hasArchived && { archived: true }),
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
            ...(Array.isArray(ev.earlierParticipants) && ev.earlierParticipants.length && { earlierParticipants: ev.earlierParticipants }),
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
                ...(f.roleChange?.quote && {profileQuote:f.roleChange.quote}),
                ...(typeof f.identityQuote === 'string' && !f.authorOriginalContent && {identityQuote:f.identityQuote}),
                ...(f.sheetProof && !f.isSecret && !f.authorOriginalContent && {sheetProof:f.sheetProof}),
                ...(f.state && { state: f.state }),
                entities: f.entities,
                ...(Array.isArray(f.focalEntities) && f.focalEntities.length ? { focalEntities: f.focalEntities } : {}),
                ...(Array.isArray(f.secondaryEntities) && f.secondaryEntities.length ? { secondaryEntities: f.secondaryEntities } : {}),
                ...(f.importance ? { importance: f.importance } : {}),
                ...(f.memoryTier ? { memoryTier: f.memoryTier } : {}),
                ...(f.compacted && typeof f.compacted === 'object' ? { compacted: { ...f.compacted } } : {}),
                keywords: f.keywords,
                isSecret: f.isSecret,
                ...(f.isCore && { isCore: true }),
                ...((f.narratorBackground || f.narratorChoice || f.evidenceIssue) && narratorFields(f)),
                ...(f.authorTags && { authorTags: true }),
                ...(f.anchor && { anchor: f.anchor }),
                ...(f.supersedesFactId && { supersedesFactId: f.supersedesFactId }),
                ...(f.subtle && { subtle: true }),
                ...(f.inferenceTarget && { inferenceTarget: true }),
                ...(f.requiresAbilities?.length && { requiresAbilities: f.requiresAbilities }),
                ...(f.isEpisode && { isEpisode: true }),
                ...(Array.isArray(f.childFactIds) && f.childFactIds.length && { childFactIds: f.childFactIds }),
                ...(Array.isArray(f.floorRange) && f.floorRange.length >= 2 && { floorRange: f.floorRange }),
                ...(typeof f.timeRangeLabel === 'string' && f.timeRangeLabel && { timeRangeLabel: f.timeRangeLabel }),
                ...(typeof f.consolidatedInto === 'string' && f.consolidatedInto && { consolidatedInto: f.consolidatedInto }),
                ...(Number.isInteger(f.createdAtMsgId) && { createdAtMsgId: f.createdAtMsgId }),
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
        ...(data.floorSummaries?.length ? { floorSummaries: data.floorSummaries.map(([, rec]) => rec) } : {}),
        verifiedRecalls: data.verifiedRecalls || [],
        ...(data.recallLog?.length && { recallLog: data.recallLog })
    }, null, 2);
}

const WINDOWS_RESERVED_FILENAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function sanitizeFilenameSegment(str, maxLen = 40) {
    let s = String(str ?? '').trim();
    if (!s) return '';
    s = s.replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '_');
    s = s.replace(/_+/g, '_').replace(/^[._]+|[._]+$/g, '');
    if (!s) return '';
    if (WINDOWS_RESERVED_FILENAME_RE.test(s)) {
        s = `_${s}`;
    }
    if (Number.isInteger(maxLen) && maxLen > 0 && s.length > maxLen) {
        s = s.slice(0, maxLen).replace(/[._]+$/g, '');
        if (WINDOWS_RESERVED_FILENAME_RE.test(s)) {
            s = `_${s}`.slice(0, maxLen);
        }
    }
    return s;
}

function formatLocalExportTimestamp(now = new Date()) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function buildExportFilename({ chatId = '', characterName = '', groupName = '', isGroup = false, now = new Date() } = {}) {
    const rawEntity = isGroup ? (String(groupName ?? '').trim() || '群聊') : String(characterName ?? '').trim();
    const entitySeg = sanitizeFilenameSegment(rawEntity, 28);

    let rawChat = String(chatId ?? '').trim();
    if (entitySeg && rawChat) {
        for (const prefix of [rawEntity, entitySeg]) {
            if (prefix && rawChat.startsWith(prefix)) {
                const rest = rawChat.slice(prefix.length);
                if (!rest || /^[-_\s]/.test(rest)) {
                    rawChat = rest.replace(/^[-_\s]+/, '');
                    break;
                }
            }
        }
    }
    const rawChatSeg = sanitizeFilenameSegment(rawChat.replace(/@+/g, '_'), 40);
    const ts = formatLocalExportTimestamp(now);

    if (!entitySeg && !rawChatSeg) {
        return `哈罗记忆库_备份_${ts}.json`;
    }
    const chatSeg = rawChatSeg || ts;
    if (entitySeg) {
        return `哈罗记忆库_${entitySeg}_${chatSeg}.json`;
    }
    return `哈罗记忆库_${chatSeg}.json`;
}
