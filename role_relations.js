// One-way relationship projection and rollback for both actor kinds.
import { createNullDict, hasOwn } from './graph_primitives.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';
import { relationLabels, relationSentences, verifiedAttitude } from './relation_evidence.js';
import { isPersonaReference } from './persona_identity.js';
import {
    readRelation,
    rebaseRelation,
    relationAt,
    writeRelation,
    pruneRelationFactIds,
    recordRelationAddressUsage,
    removeRelationAddressVariant
} from './relation_history.js';


export function resolveRelationTarget(graph, name, floor = null, { legacy = false } = {}) {
    const raw = typeof name === 'string' ? name.trim() : '';
    if (!raw) return '';
    if (graph.npcs.has(raw)) return raw;
    // A legacy generic label in a multi-persona chat needs independent
    // confirmation. Never guess its owner from the currently selected user.
    const protagCount = [...graph.npcs.values()].filter(n => n?.isProtagonist).length;
    const ambiguous = legacy && protagCount > 1 && !Number.isInteger(floor);
    const id = !ambiguous && graph.resolvePersonaId(raw, floor);
    if (id && graph.npcs.has(id)) return id;
    if (/^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(raw)) return ambiguous ? raw : '玩家';
    if (/^@user:/i.test(raw)) return '';
    return graph.resolveNpcId(raw) || raw;
}

export function _relationOwner(graph, name, floor = null, create = false) {
    const id = graph.resolveRelationTarget(name, floor);
    if (!id) return null;
    if (graph.npcs.has(id)) return id;
    if (!create || id === '玩家') return null;
    return graph.ensureNpc(id);
}

export function _writeRelation(graph, fromNpcId, targetName, patch, options) {
    const raw = typeof targetName === 'string' ? targetName.trim() : '';
    if (!raw) return { changed: false };
    const manual = options.source === 'manual' && !options.restore;
    // A new manual entry refers to the selected Persona even if its
    // effective floor was written by a different user before switching.
    const floor = manual ? null : options.floor;
    const owner = graph._relationOwner(fromNpcId, floor, !options.remove && !options.restore);
    const person = graph.npcs.get(owner);
    const rels = person?.relations;
    // Unresolved legacy keys can coexist with an identified Persona.
    // A form editing the former must never change or delete the latter.
    const literal = options.restore || (manual && hasOwn(rels, raw));
    const target = literal ? raw : graph.resolveRelationTarget(raw, floor);
    if (!target || graph.findExcludedNpc(target)) return { changed: false };
    if (!manual && !options.restore && !options.remove && (graph.archivedNpcs.has(owner) || graph.archivedNpcs.has(target))) {
        return { changed: false };
    }
    if (manual && !literal && !graph.npcs.has(target) && isPersonaReference(graph, target)) return { changed: false };
    if (!owner || owner === target) return { changed: false };
    const existing = hasOwn(rels, target) ? rels[target] : null;
    // A revoked or unsubstantiated claim cannot deduplicate the first
    // independent confirmation of the same attitude on a later floor.
    if (existing && options.evidence && !options.restore) {
        options = {...options, projectBefore: rev =>
            (rev.source==='manual' || rev.evidence) && validRelationRevision(graph,owner,rev,floor) ? rev.next : null};
    }
    const { changed, relation } = writeRelation(existing, patch, options);
    if (changed) {
        if (!rels || Object.getPrototypeOf(rels) !== null) {
            person.relations = Object.assign(createNullDict(), rels);
        }
        if (relation) person.relations[target] = relation;
        else delete person.relations[target];
        graph.graphVersion++;
    }
    return { changed, npcId: owner, owner, target, relation: readRelation(changed ? relation : existing) };
}

export function recordAddressUsage(graph, fromNpcId, targetName, term, options = {}) {
    const raw = typeof targetName === 'string' ? targetName.trim() : '';
    if (!raw || typeof term !== 'string' || !term.trim()) {
        return { changed: false, primaryChanged: false, usage: null };
    }
    const manual = options.source === 'manual';
    const floor = Number.isInteger(options.floor) ? options.floor : null;
    const owner = graph._relationOwner(fromNpcId, manual ? null : floor, false);
    const person = owner ? graph.npcs.get(owner) : null;
    if (!owner || !person) return { changed: false, primaryChanged: false, usage: null };
    const rels = person.relations;
    const literal = manual && hasOwn(rels, raw);
    const target = literal ? raw : graph.resolveRelationTarget(raw, manual ? null : floor);
    if (!target || owner === target || graph.findExcludedNpc(target)) {
        return { changed: false, primaryChanged: false, usage: null };
    }
    if (!manual && (graph.archivedNpcs.has(owner) || graph.archivedNpcs.has(target))) {
        return { changed: false, primaryChanged: false, usage: null };
    }
    const existing = hasOwn(rels, target) ? rels[target] : null;
    const liveOrigin = options.originEvent && graph.events?.has?.(options.originEvent) ? options.originEvent : '';
    const projectBefore = existing
        ? (rev => validRelationRevision(graph, owner, rev, floor) ? rev.next : null)
        : null;
    const res = recordRelationAddressUsage(existing, term, {
        ...options,
        originEvent: liveOrigin,
        ...(projectBefore ? { projectBefore } : {})
    });
    if (res.changed) {
        if (!rels || Object.getPrototypeOf(rels) !== null) {
            person.relations = Object.assign(createNullDict(), rels);
        }
        if (res.relation) person.relations[target] = res.relation;
        graph.graphVersion++;
    }
    return {
        changed: res.changed,
        primaryChanged: res.primaryChanged,
        npcId: owner,
        owner,
        target,
        usage: res.usage,
        relation: res.relation
    };
}

export function removeAddressVariant(graph, fromNpcId, targetName, term) {
    const raw = typeof targetName === 'string' ? targetName.trim() : '';
    if (!raw || typeof term !== 'string' || !term.trim()) return { changed: false };
    const owner = graph._relationOwner(fromNpcId, null, false);
    const person = owner ? graph.npcs.get(owner) : null;
    if (!owner || !person?.relations) return { changed: false };
    const target = hasOwn(person.relations, raw) ? raw : graph.resolveRelationTarget(raw, null);
    if (!target || !hasOwn(person.relations, target)) return { changed: false };
    const res = removeRelationAddressVariant(person.relations[target], term);
    if (res.changed && res.relation) {
        person.relations[target] = res.relation;
        graph.graphVersion++;
    }
    return { changed: res.changed, owner, target, relation: res.relation };
}

// Read against the owner at the original floor. Later disclosures cannot
// justify a change in the past. Revocation and invalidated sources also apply
// to old relationships restored from a swipe snapshot or merged backup.
export function validRelationRevision(graph,ownerId,rev,maxFloor=Infinity) {
    if (!rev || rev.floor>maxFloor) return false;
    if (rev.source==='manual' || rev.source==='lorebook') return true;
    const id=rev.next?.evidenceFactId;
    const f=id ? graph.facts.get(id) : null;
    if (rev.originEvent) {
        const ev=graph.events.get(rev.originEvent);
        if (!ev || ev.sourceDeleted || graph.isEventSourceDeleted(ev)) return false;
        const factBacked = Boolean(id && f && f.eventId === rev.originEvent && Number.isInteger(f.messageId) && rev.floor >= f.messageId);
        if (!factBacked && ev.messageId !== rev.floor) return false;
    }
    if (!rev.evidence || !id) return true;
    if (!f || f.authorOriginalContent || f.evidenceIssue || f.sourceDeleted) return false;
    const edge=graph._evidenceAt(ownerId,id,rev.floor);
    if (!edge || edge.forgotten || edge.confidence===0) return false;
    if (rev.floor===maxFloor) return true;
    const live=graph._evidenceAt(ownerId,id,maxFloor);
    return !!live && !live.forgotten && live.confidence!==0;
}

function validUsageEntry(graph, ownerId, entry, maxFloor = Infinity) {
    if (!entry || entry.floor > maxFloor) return false;
    if (entry.source === 'manual' || entry.source === 'lorebook') return true;
    if (entry.originEvent) {
        const ev = graph.events.get(entry.originEvent);
        if (!ev || ev.sourceDeleted || graph.isEventSourceDeleted(ev)) return false;
    }
    const id = entry.evidenceFactId;
    if (id) {
        const f = graph.facts.get(id);
        if (!f || f.authorOriginalContent || f.evidenceIssue || f.sourceDeleted) return false;
        const edge = graph._evidenceAt(ownerId, id, maxFloor);
        if (!edge || edge.forgotten || edge.confidence === 0) return false;
    }
    return true;
}

// Pre-v3 generated suggestions had no per-field proof. Verify them only
// in the selected single scene, without modifying the author's old save.
function legacyProjection(graph,owner,readSource) {
    const turns=new Map(), checked=new Map();
    for (const e of graph.events.values()) {
        if (!e.deltaStamp || e.segmentOf) continue;
        turns.set(e.messageId, turns.has(e.messageId) ? null : e);
    }
    return (rev,target) => {
        if (!turns.has(rev.floor)) return rev.next; // Standalone author/API records.
        const ev=turns.get(rev.floor);
        if (!readSource || !ev || ev.segmentIds?.length || Number.isInteger(ev.segmentIndex) ||
            ev.partialDelta || ev.incompleteExtraction || ev.reviewPending || ev.sourceDeleted ||
            !ev.participants?.includes(owner) || graph.isEventSourceDeleted(ev)) return null;
        if (!checked.has(ev)) checked.set(ev,relationSentences(readSource(ev) || ''));
        const hit=verifiedAttitude(checked.get(ev),rev.next,relationLabels(graph,owner),relationLabels(graph,target));
        return hit && Object.assign({},...hit.map(change=>change.patch));
    };
}

export function getNpcRelationsAtFloor(graph, npcId, maxFloor = Infinity, forPrompt = false, readSource) {
    const id = graph._relationOwner(npcId, Number.isFinite(maxFloor) ? maxFloor : null);
    const person = graph.npcs.get(id);
    const out = createNullDict();
    let legacy;
    for (const [target, rel] of Object.entries(person?.relations || {})) {
        if (graph.findExcludedNpc(target)) continue;
        const state = relationAt(rel, maxFloor, rev => {
            if (!validRelationRevision(graph,id,rev,maxFloor)) return null;
            if (!forPrompt || rev.evidence || rev.source==='manual' || rev.source==='lorebook') return rev.next;
            legacy ??= legacyProjection(graph,id,readSource);
            return legacy(rev,target);
        }, entry => validUsageEntry(graph, id, entry, maxFloor));
        if (state) out[target] = state;
    }
    return out;
}

// A character sees only their own outgoing impressions.
export function getPromptRelationsAtFloor(graph, npcId, maxFloor = Infinity, readSource) {
    const out = createNullDict();
    if (!graph.npcs.has(npcId)) return out;
    const relations = getNpcRelationsAtFloor(graph,npcId,maxFloor,true,readSource);
    for (const [target, row] of Object.entries(relations)) {
        if (/^@user:/i.test(target)) continue;
        const display = graph.npcs.get(target)?.name || target;
        const keys = new Set(Array.isArray(row.keyFactIds) ? row.keyFactIds : []);
        if (row.evidenceFactId) keys.add(row.evidenceFactId);
        const verifiedKeyIds = [...keys].filter(fid => {
            const f = graph.facts?.get(fid);
            if (!f || f.sourceDeleted || graph.isFactSourceDeleted?.(f)) return false;
            const edge = graph._evidenceAt?.(npcId, fid, maxFloor);
            return Boolean(edge && !edge.forgotten && edge.confidence !== 0 && !isEdgeLeakQuarantined(edge));
        });
        const safeVariants = Array.isArray(row.addressVariants)
            ? row.addressVariants.map(v => graph._safeRelationText(v)).filter(Boolean)
            : [];
        const entry = {
            stance: graph._safeRelationText(row.stance),
            trust: graph._safeRelationText(row.trust),
            note: graph._safeRelationText(row.note),
            updatedAtMsg: row.updatedAtMsg,
            ...(row.kind && { kind: graph._safeRelationText(row.kind) }),
            ...(row.polarity && { polarity: row.polarity }),
            ...(row.addressAs && { addressAs: graph._safeRelationText(row.addressAs) }),
            ...(safeVariants.length && { addressVariants: safeVariants }),
            ...(verifiedKeyIds.length && { keyFactIds: verifiedKeyIds })
        };
        out[display] = entry;
    }
    return out;
}

export function _safeRelationText(graph, raw) {
    const label = graph.npcs.get(graph.activePersonaId)?.name || '主角';
    let text = String(raw || '').replace(/@user:[\da-f]+|\{\{\s*user\s*\}\}|\{\s*user\s*\}/gi, label);
    text = text.replace(/[（(]\s*user\s*[）)]/gi, '');
    return text.trim();
}

export function _rebaseRelations(graph, keep, shiftAfter = Infinity) {
    for (const [, owner] of graph._relationOwners()) {
        for (const [target, rel] of Object.entries(owner?.relations || {})) {
            const changed = !rel?.historyVersion ||
                rel.revisions?.some(r => !keep(r) || r.floor > shiftAfter) ||
                rel.addressLog?.some(e => !keep(e) || e.floor > shiftAfter);
            if (!changed) continue;
            const rebased = rebaseRelation(rel, keep, shiftAfter);
            if (rebased) owner.relations[target] = rebased;
            else delete owner.relations[target];
        }
    }
}

export function _pruneRelationFactIds(graph, factIds) {
    if (!factIds?.size) return;
    for (const [, owner] of graph._relationOwners()) {
        for (const [target, rel] of Object.entries(owner?.relations || {})) {
            const pruned = pruneRelationFactIds(rel, factIds);
            if (pruned === rel) continue;
            if (pruned) owner.relations[target] = pruned;
            else delete owner.relations[target];
        }
    }
}

