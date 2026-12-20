// One-way relationship projection and rollback for both actor kinds.
import { createNullDict, hasOwn } from './graph_primitives.js';
import { isPersonaReference } from './persona_identity.js';
import { readRelation, rebaseRelation, relationAt, writeRelation } from './relation_history.js';


export function resolveRelationTarget(graph, name, floor = null, { legacy = false } = {}) {
    const raw = typeof name === 'string' ? name.trim() : '';
    if (!raw) return '';
    if (graph.personas.has(raw) || graph.npcs.has(raw)) return raw;
    // A legacy generic label in a multi-persona chat needs independent
    // confirmation. Never guess its owner from the currently selected user.
    const ambiguous = legacy && graph.personas.size > 1 && !Number.isInteger(floor);
    const id = !ambiguous && graph.resolvePersonaId(raw, floor);
    if (id && graph.personas.has(id)) return id;
    if (/^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(raw)) return ambiguous ? raw : '玩家';
    if (/^@user:/i.test(raw)) return '';
    return graph.resolveNpcId(raw) || raw;
}

export function _relationOwner(graph, name, floor = null, create = false) {
    const id = graph.resolveRelationTarget(name, floor);
    if (!id) return null;
    if (graph.personas.has(id) || graph.npcs.has(id)) return id;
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
    const person = graph.personas.get(owner) || graph.npcs.get(owner);
    const rels = person?.relations;
    // Unresolved legacy keys can coexist with an identified Persona.
    // A form editing the former must never change or delete the latter.
    const literal = options.restore || (manual && hasOwn(rels, raw));
    const target = literal ? raw : graph.resolveRelationTarget(raw, floor);
    if (!target || graph.findExcludedNpc(target)) return { changed: false };
    if (!manual && !options.restore && !options.remove && (graph.archivedNpcs.has(owner) || graph.archivedNpcs.has(target))) {
        return { changed: false };
    }
    if (manual && !literal && !graph.personas.has(target) && isPersonaReference(graph, target)) return { changed: false };
    if (!owner || owner === target) return { changed: false };
    const existing = hasOwn(rels, target) ? rels[target] : null;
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

export function getNpcRelationsAtFloor(graph, npcId, maxFloor = Infinity) {
    const id = graph._relationOwner(npcId, Number.isFinite(maxFloor) ? maxFloor : null);
    const person = graph.personas.get(id) || graph.npcs.get(id);
    const out = createNullDict();
    for (const [target, rel] of Object.entries(person?.relations || {})) {
        if (graph.findExcludedNpc(target)) continue;
        const state = relationAt(rel, maxFloor);
        if (state) out[target] = state;
    }
    return out;
}

// The author can inspect all identities. A character must see only
// their own outgoing impressions, without author-only persona labels.
export function getPromptRelationsAtFloor(graph, npcId, maxFloor = Infinity) {
    const out = createNullDict();
    if (!graph.npcs.has(npcId)) return out;
    const relations = graph.getNpcRelationsAtFloor(npcId, maxFloor);
    for (const [target, row] of Object.entries(relations)) {
        const isPersona = graph.personas.has(target);
        if (isPersona && target !== graph.activePersonaId) continue;
        if (!isPersona && (/^@user:/i.test(target) || isPersonaReference(graph, target))) continue;
        const display = isPersona ? '主角' : target;
        out[display] = {
            ...row,
            stance: graph._safeRelationText(row.stance),
            trust: graph._safeRelationText(row.trust),
            note: graph._safeRelationText(row.note)
        };
    }
    return out;
}

export function _safeRelationText(graph, raw) {
    let text = String(raw || '').replace(/@user:[\da-f]+|\{\{\s*user\s*\}\}|\{\s*user\s*\}/gi, '主角');
    for (const p of graph.personas.values()) {
        for (const name of [p.name, ...(p.aliases || [])]) {
            if (!name) continue;
            // Mask legacy labels before matching bare names, even for a homonymous NPC.
            if (/[（(]\s*user\s*[）)]/i.test(text)) {
                const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                text = text.replace(new RegExp(literal + '[（(]\\s*user\\s*[）)]', 'gi'), '主角');
            }
            if (name.length >= 2 && !graph.npcs.has(name)) text = text.replaceAll(name, '主角');
        }
    }
    return text;
}

export function _rebaseRelations(graph, keep, shiftAfter = Infinity) {
    for (const [, owner] of graph._relationOwners()) {
        for (const [target, rel] of Object.entries(owner?.relations || {})) {
            const changed = !rel?.historyVersion || rel.revisions?.some(r => !keep(r) || r.floor > shiftAfter);
            if (!changed) continue;
            const rebased = rebaseRelation(rel, keep, shiftAfter);
            if (rebased) owner.relations[target] = rebased;
            else delete owner.relations[target];
        }
    }
}
