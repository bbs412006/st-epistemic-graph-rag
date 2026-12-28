import { profileEdits } from './role_engine.js';
// Protagonists live directly in graph.npcs like every other character.
// The host's avatar key survives a rename; never store raw avatar URLs or base64.
import { addEvidence } from './knowledge_history.js';
import { readRelation } from './relation_history.js';
import { readPersonaEdge } from './persona_knowledge.js';
import { createNullDict, hasOwn } from './graph_primitives.js';
import { isReadableChatRow } from './floor_source.js';

const idPattern = /^@user:[0-9a-f]{8}$/;
const token = /^(?:玩家|主角|user|\{\s*user\s*\}|\{\{\s*user\s*\}\})$/i;
const suffix = /\s*[（(]\s*user\s*[）)]$/i;
const text = value => typeof value === 'string' ? value.trim() : '';
// Only strip the legacy role marker from name fields; never rewrite stored prose.
export const plainPersonaName = value => text(value).replace(suffix, '').trim();
const nameOf = value => plainPersonaName(value).slice(0, 120);
const lower = value => text(value).toLowerCase();
const named = (p, key) => Boolean(p && key && [p.id, p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])].some(name => lower(name) === key));
const validFloor = n => Number.isSafeInteger(n) && n >= 0;

export function protagonistNpcs(graph) {
    if (!graph?.npcs?.size) return [];
    const out = [];
    for (const npc of graph.npcs.values()) {
        if (npc && (npc.isProtagonist || npc.id === graph.activePersonaId)) out.push(npc);
    }
    return out;
}

export function isProtagonistId(graph, id) {
    if (!id || !graph) return false;
    return id === graph.activePersonaId || Boolean(graph.npcs?.get(id)?.isProtagonist);
}

export function reservedPersonaId(graph, raw) {
    const value = text(raw);
    if (!value) return false;
    if (idPattern.test(value)) return true;
    const protags = protagonistNpcs(graph);
    if (protags.length > 0 && !graph.npcs.has(value) && token.test(value)) {
        return !personaIdAtFloor(graph, null);
    }
    return false;
}

function hash(key) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16).padStart(8, '0');
}

function avatarKey(raw) {
    let key = text(raw);
    if (!key || key === 'false' || key.startsWith('data:')) return '';
    // SillyTavern saves /thumbnail?type=persona&file=... on the user message.
    const file = key.includes('?') && new URLSearchParams(key.slice(key.indexOf('?') + 1)).get('file');
    if (file) key = file;
    else if (key.includes('/')) {
        key = key.split(/[?#]/)[0].split('/').at(-1);
        try { key = decodeURIComponent(key); } catch { return ''; }
    }
    return key ? hash('avatar:' + key) : '';
}

// Conflict repair must not create, rename or guess a Persona. Only accept a
// user row whose saved avatar or unique name identifies one existing entry.
export function verifiedPersonaForRow(people, row) {
    if (!row?.is_user || row.is_system || !Array.isArray(people)) return null;
    const key = avatarKey(row.force_avatar || row.personaId);
    const name = lower(nameOf(row.name));
    const matches = people.filter(([id, p]) => p?.id === id && (key ? p.avatarKey === key :
        name && [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])].some(n => lower(n) === name)));
    return matches.length === 1 ? matches[0][0] : null;
}

function only(items) {
    return items.length === 1 ? items[0] : null;
}

function allocateProtagonistId(graph, name, key) {
    const keyLower = lower(name);
    const conflict = graph.npcs.has(name) || protagonistNpcs(graph).some(p => named(p, keyLower));
    if (!conflict) return name;
    const tag = (key || hash('name:' + keyLower)).slice(0, 4);
    let id = `${name}#${tag}`, n = 1;
    while (graph.npcs.has(id)) id = `${name}#${tag}${++n}`;
    return id;
}

function identify(graph, name, key, current) {
    const protags = protagonistNpcs(graph);
    const keyLower = lower(name);
    const existing = protags.filter(p => named(p, keyLower));
    let person = key ? protags.find(p => p.avatarKey === key) : only(existing);
    if (!person && key) person = only(existing.filter(p => !p.avatarKey));
    if (!key && !person && existing.length) return null; // ambiguous without a host key
    if (!name && !person) return null;
    if (!person) {
        // Respect explicit author deletion of this protagonist name.
        if (graph.findExcludedNpc?.(name)) return null;
        const id = allocateProtagonistId(graph, name, key);
        person = { id, name, aliases: [], isProtagonist: true, ...(key ? { avatarKey: key } : {}) };
        graph.npcs.set(id, person);
        if (!graph.knowledgeEdges.has(id)) graph.knowledgeEdges.set(id, new Map());
        graph.graphVersion++;
    } else if (!person.isProtagonist) {
        person.isProtagonist = true;
        graph.graphVersion++;
    }
    if (key && !person.avatarKey) {
        person.avatarKey = key;
        graph.graphVersion++;
    }
    if (name && name !== person.name && (current || !(person.aliases || []).includes(name))) {
        const all = new Set([...(person.aliases || []), person.name, name]);
        if (current) person.name = name;
        all.delete(person.name);
        all.delete(person.id);
        person.aliases = [...all];
        graph.graphVersion++;
    }
    return person;
}

// Persona floor maps are replaced on rebinding/reindexing. On truncation
// their size changes. Keep only sorted offsets, never duplicate the identities.
const personaOffsets = new WeakMap();
export function personaIdAtFloor(graph, floor) {
    if (!validFloor(floor)) return graph.activePersonaId;
    // The sender of the last user message, not necessarily the selected
    // Persona now. A null entry deliberately stops a lookup at ambiguity.
    const markers = graph.personaFloors;
    if (markers.has(floor)) return markers.get(floor);
    let offsets = personaOffsets.get(markers);
    if (offsets?.length !== markers.size) {
        offsets = [...markers.keys()].sort((a, b) => a - b);
        personaOffsets.set(markers, offsets);
    }
    let lo = 0, hi = offsets.length;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsets[mid] <= floor) lo = mid + 1;
        else hi = mid;
    }
    if (lo) return markers.get(offsets[lo - 1]);
    return protagonistNpcs(graph).length <= 1 ? graph.activePersonaId : null;
}

export function resolvePersonaId(graph, raw, floor = null) {
    const value = text(raw);
    if (!value) return null;
    const protags = protagonistNpcs(graph);
    if (!protags.length) return null;
    if (token.test(value)) return personaIdAtFloor(graph, floor);
    const key = lower(nameOf(value));
    const candidates = protags.filter(p => named(p, key));
    if (isProtagonistId(graph, value) && graph.npcs.has(value) && (candidates.length <= 1 || value.includes('#'))) return value;
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0].id;
    const scoped = personaIdAtFloor(graph, floor);
    if ((validFloor(floor) || suffix.test(value)) && candidates.some(p => p.id === scoped)) return scoped;
    return null;
}

export function isPersonaReference(graph, raw) {
    const value = text(raw);
    if (idPattern.test(value)) return true;
    return Boolean(resolvePersonaId(graph, value));
}

function legacyTarget(graph, target, relation) {
    if (isProtagonistId(graph, target) && graph.npcs.has(target)) return target;
    const protags = protagonistNpcs(graph);
    if (!protags.length) return null;
    if (protags.length === 1) return resolvePersonaId(graph, target);
    // Never guess that a generic legacy target belongs to today's Persona.
    const revisions = Array.isArray(relation?.revisions) ? relation.revisions : [];
    const floors = revisions.length ? revisions.map(r => r?.floor) : [relation?.updatedAtMsg];
    if (floors.some(at => !validFloor(at))) {
        return token.test(target) || suffix.test(target) ? null : resolvePersonaId(graph, target);
    }
    const ids = new Set(floors.map(at => resolvePersonaId(graph, target, at)));
    return ids.size === 1 ? [...ids][0] : null;
}

function compatible(a, b) {
    if (!a || !b) return true;
    const fields = ['stance', 'trust', 'note'];
    const rows = rel => rel.revisions?.length ? rel.revisions : [{ floor: rel.updatedAtMsg, next: rel }];
    const newer = new Map(rows(a).map(r => [r.floor, r.next || a]));
    return rows(b).every(r => {
        const prior = newer.get(r.floor);
        const next = r.next || b;
        return !prior || fields.every(k => !prior[k] || !next[k] || prior[k] === next[k]);
    });
}

export function migrateTargets(graph) {
    let changed = false;
    for (const owner of graph.npcs.values()) {
        const rels = owner.relations;
        if (!rels) continue;
        for (const [target, rel] of Object.entries(rels)) {
            if ((graph.npcs.has(target) && !suffix.test(target) && !token.test(target)) || !rel) continue;
            const id = legacyTarget(graph, target, rel);
            if (!id || id === target || id === owner.id || !compatible(rels[id], rel)) continue;
            const merged = rels[id] ? graph.mergeRelationHistory(rels[id], rel) : rel;
            if (!merged) continue;
            rels[id] = merged;
            delete rels[target];
            changed = true;
        }
    }
    const migrateList = (row, key, ids) => {
        const next = [...new Set(ids)];
        if (next.length === row[key]?.length && next.every((id, i) => id === row[key][i])) return;
        row[key] = next;
        changed = true;
    };
    const migrateVersion = (row, floor = row?.floor ?? row?.createdAtMsg) => {
        for (const key of ['withNpcs', 'knowers']) {
            if (!Array.isArray(row?.[key])) continue;
            const names = row[key].map(raw => {
                if (graph.npcs.has(raw) && !token.test(raw) && !suffix.test(raw)) return raw;
                return legacyTarget(graph, raw, { updatedAtMsg: floor }) || raw;
            });
            migrateList(row, key, names);
        }
    };
    const migrateReminder = reminder => {
        if (!reminder?.npcId || (graph.npcs.has(reminder.npcId) && !token.test(reminder.npcId) && !suffix.test(reminder.npcId))) return;
        const id = legacyTarget(graph, reminder.npcId, { updatedAtMsg: reminder.floor });
        if (id && id !== reminder.npcId) {
            reminder.npcId = id;
            changed = true;
        }
    };
    const migrateCommitment = c => {
        if (c.history?.length) {
            for (const row of c.history) migrateVersion(row, row.source === 'legacy' ? c.createdAtMsg : row.floor);
            migrateList(c, 'knowers', c.history.flatMap(row => row.knowers || []));
            migrateList(c, 'withNpcs', c.history.at(-1).withNpcs || []);
        } else migrateVersion(c);
        for (const reminder of c.reminders || []) migrateReminder(reminder);
    };
    for (const c of graph.commitments.values()) migrateCommitment(c);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        for (const row of snap.relationOps || []) {
            const owner = graph.npcs.get(row[0]);
            if (owner?.relations && hasOwn(owner.relations, row[1])) continue;
            if (graph.npcs.has(row[1]) && !token.test(row[1]) && !suffix.test(row[1])) continue;
            const id = legacyTarget(graph, row[1], { updatedAtMsg: row[2]?.floor });
            if (id && id !== row[1] && row[0] !== id) {
                row[1] = id;
                changed = true;
            }
        }
        for (const c of snap.commitmentsCreated || []) migrateCommitment(c);
        for (const { id, version } of snap.commitmentsResolved || []) {
            migrateVersion(version, version?.source === 'legacy' ? graph.commitments.get(id)?.createdAtMsg : version?.floor);
        }
        for (const reminder of snap.commitmentReminders || []) migrateReminder(reminder);
    }
    if (changed) graph.graphVersion++;
}

export function bindPersona(graph, ctx, { refresh = false } = {}) {
    const name = nameOf(ctx?.name1);
    if (!name) return null;
    const lock = ctx.chatMetadata?.persona;
    const selected = ctx.user_avatar || ctx.userAvatar || ctx.personaId;
    const key = avatarKey(selected || (ctx.powerUserSettings?.personas?.[lock] === name ? lock : ''));
    if (!key && token.test(name) && !graph.npcs.has(name)) return null;
    const current = identify(graph, name, key, true);
    const nextActive = current?.id || null;
    if (graph.activePersonaId !== nextActive) {
        graph.activePersonaId = nextActive;
        graph.graphVersion++;
    }
    const cache = graph._personaCache;
    let last = (ctx.chat?.length || 0) - 1;
    while (last >= 0 && !ctx.chat[last]?.is_user) last--;
    const msg = ctx.chat?.[last];
    const signature = JSON.stringify([ctx.chatId, current?.id, name, ctx.chat?.length, last, msg?.name, msg?.force_avatar, msg?.personaId]);
    if (Array.isArray(ctx.chat) && (refresh || cache?.chat !== ctx.chat || cache.signature !== signature)) {
        const next = new Map();
        for (let i = 0; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (!msg?.is_user || !isReadableChatRow(msg, { allowArchived: true, allowUser: true })) continue;
            const senderName = nameOf(msg.name);
            const senderKey = avatarKey(msg.force_avatar || msg.personaId);
            const previous = graph.npcs.get(graph.personaFloors.get(i));
            // Historical messages can carry an old display name. They may
            // add an alias but can never rename the currently selected user.
            const sender = !senderKey && previous && named(previous, lower(senderName))
                ? previous : identify(graph, senderName, senderKey, false);
            next.set(i, sender?.id || null);
        }
        if (next.size !== graph.personaFloors.size || [...next].some(([i, id]) => graph.personaFloors.get(i) !== id)) {
            graph.personaFloors = next;
            graph.graphVersion++;
        }
        graph._personaCache = { chat: ctx.chat, signature };
    }
    if (graph._personaMigrationVersion !== graph.graphVersion) {
        migrateTargets(graph);
        graph._personaMigrationVersion = graph.graphVersion;
    }
    return current;
}

export function serializePersonas(graph) {
    const out = {};
    if (graph.activePersonaId && graph.npcs.has(graph.activePersonaId)) out.activePersonaId = graph.activePersonaId;
    if (graph.personaFloors.size) out.personaFloors = [...graph.personaFloors];
    return out;
}

export function readPersonas(rows) {
    const map = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!Array.isArray(row)) continue;
        const [id, raw] = row;
        const name = nameOf(raw?.name);
        if (typeof id !== 'string' || !idPattern.test(id) || !name || map.has(id)) continue;
        const aliases = Array.isArray(raw.aliases) ? [...new Set(raw.aliases.map(nameOf).filter(n => n && n !== name))] : [];
        const knowledge = new Map();
        for (const entry of Array.isArray(raw.knowledge) ? raw.knowledge : []) {
            if (!Array.isArray(entry)) continue;
            const [fid, data] = entry;
            const edge = readPersonaEdge(fid, data);
            if (edge) knowledge.set(fid, edge);
        }
        const relations = createNullDict();
        for (const [target, value] of Object.entries(raw.relations || {})) {
            const rel = readRelation(value);
            if (target && target !== id && rel) relations[target] = rel;
        }
        map.set(id, { id, name, aliases, avatarKey: text(raw.avatarKey), relations, knowledge, ...(raw.edits && { edits: profileEdits(raw.edits) }) });
    }
    return map;
}

function remapLegacyRefs(graph, idMap) {
    if (!idMap.size) return;
    const mapId = id => idMap.get(id) ?? id;
    const remapArr = arr => Array.isArray(arr) ? [...new Set(arr.map(mapId))] : arr;

    for (const npc of graph.npcs.values()) {
        if (!npc?.relations) continue;
        for (const [oldId, newId] of idMap) {
            if (!hasOwn(npc.relations, oldId)) continue;
            if (npc.id !== newId) {
                const merged = graph.mergeRelationHistory(npc.relations[newId], npc.relations[oldId]);
                if (merged) npc.relations[newId] = merged;
            }
            delete npc.relations[oldId];
        }
    }
    for (const fact of graph.facts.values()) {
        if (Array.isArray(fact.authorRevoked)) fact.authorRevoked = remapArr(fact.authorRevoked);
        if (Array.isArray(fact.entities)) fact.entities = remapArr(fact.entities);
        if (Array.isArray(fact.focalEntities)) fact.focalEntities = remapArr(fact.focalEntities);
        if (Array.isArray(fact.secondaryEntities)) fact.secondaryEntities = remapArr(fact.secondaryEntities);
        if (fact.state?.entity && idMap.has(fact.state.entity)) fact.state = { ...fact.state, entity: mapId(fact.state.entity) };
        if (fact.roleChange) {
            if (fact.roleChange.id && idMap.has(fact.roleChange.id)) fact.roleChange.id = mapId(fact.roleChange.id);
            if (fact.roleChange.value && idMap.has(fact.roleChange.value)) fact.roleChange.value = mapId(fact.roleChange.value);
            if (fact.roleChange.releasedBy && idMap.has(fact.roleChange.releasedBy)) fact.roleChange.releasedBy = mapId(fact.roleChange.releasedBy);
        }
        if (fact.personaAction && idMap.has(fact.personaAction)) fact.personaAction = mapId(fact.personaAction);
    }
    for (const edges of graph.knowledgeEdges.values()) {
        for (const edge of edges.values()) {
            for (const row of [edge, ...(edge.history || []), edge.conflictRumor]) {
                if (row?.sourceNpc && idMap.has(row.sourceNpc)) row.sourceNpc = mapId(row.sourceNpc);
            }
        }
    }
    const remapCommitment = c => {
        if (!c) return;
        for (const row of [c, ...(c.history || [])]) {
            if (row?.actorId && idMap.has(row.actorId)) row.actorId = mapId(row.actorId);
            if (Array.isArray(row?.knowers)) row.knowers = remapArr(row.knowers);
            if (Array.isArray(row?.withNpcs)) row.withNpcs = remapArr(row.withNpcs);
        }
        for (const r of c.reminders || []) if (r?.npcId && idMap.has(r.npcId)) r.npcId = mapId(r.npcId);
    };
    for (const c of graph.commitments.values()) remapCommitment(c);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        if (Array.isArray(snap.personaEdges) && snap.personaEdges.length) {
            snap.edges ??= [];
            for (const [pid, fid, edge] of snap.personaEdges) {
                const target = mapId(pid);
                if (graph.npcs.has(target) && edge) snap.edges.push([target, fid, edge]);
            }
            delete snap.personaEdges;
        }
        if (Array.isArray(snap.relationOps)) {
            snap.relationOps = snap.relationOps
                .map(([a, b, op]) => [mapId(a), mapId(b), op])
                .filter(([a, b]) => a !== b);
        }
        for (const c of snap.commitmentsCreated || []) remapCommitment(c);
        for (const { version } of snap.commitmentsResolved || []) {
            if (version?.actorId && idMap.has(version.actorId)) version.actorId = mapId(version.actorId);
            if (Array.isArray(version?.knowers)) version.knowers = remapArr(version.knowers);
            if (Array.isArray(version?.withNpcs)) version.withNpcs = remapArr(version.withNpcs);
        }
        for (const r of snap.commitmentReminders || []) if (r?.npcId && idMap.has(r.npcId)) r.npcId = mapId(r.npcId);
    }
}

export function mergePersonas(graph, data) {
    const idMap = new Map();
    const incoming = readPersonas(data?.personas);

    // 1. Migrate legacy @user:<hash> persona entries directly into graph.npcs & graph.knowledgeEdges.
    for (const [oldId, p] of incoming) {
        let target = p.avatarKey ? protagonistNpcs(graph).find(n => n.avatarKey === p.avatarKey) : null;
        if (!target) {
            const sameNameProtag = protagonistNpcs(graph).filter(n => named(n, lower(p.name)) && (!p.avatarKey || !n.avatarKey));
            if (sameNameProtag.length === 1) target = sameNameProtag[0];
        }
        if (!target) {
            const targetId = allocateProtagonistId(graph, p.name, p.avatarKey || oldId.slice(6));
            target = {
                id: targetId,
                name: p.name,
                aliases: [...p.aliases],
                isProtagonist: true,
                ...(p.avatarKey ? { avatarKey: p.avatarKey } : {})
            };
            graph.npcs.set(targetId, target);
            if (!graph.knowledgeEdges.has(targetId)) graph.knowledgeEdges.set(targetId, new Map());
        } else {
            if (target.avatarKey && p.avatarKey && target.avatarKey !== p.avatarKey) continue;
            target.avatarKey ||= p.avatarKey;
            target.isProtagonist = true;
            target.aliases = [...new Set([...(target.aliases || []), p.name, ...p.aliases].filter(v => v && v !== target.name && v !== target.id))];
        }
        idMap.set(oldId, target.id);
        if (!graph.knowledgeEdges.has(target.id)) graph.knowledgeEdges.set(target.id, new Map());
        const targetEdges = graph.knowledgeEdges.get(target.id);
        for (const [fid, edge] of p.knowledge) {
            const fact = graph.facts.get(fid);
            if (!fact) continue;
            targetEdges.set(fid, addEvidence(targetEdges.get(fid), edge));
            if (['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                if (graph.messagePresence?.has(edge.learnedAtMsg)) graph.messagePresence.get(edge.learnedAtMsg).add(target.id);
                const ev = graph.events?.get(fact.eventId);
                if (ev && edge.learnedAtMsg === fact.messageId && Array.isArray(ev.participants) && !ev.participants.includes(target.id)) {
                    ev.participants.push(target.id);
                }
            }
        }
        if (Object.keys(p.relations || {}).length) {
            target.relations ??= createNullDict();
            for (const [relTarget, rel] of Object.entries(p.relations)) {
                const merged = graph.mergeRelationHistory(target.relations[relTarget], rel);
                if (merged) target.relations[relTarget] = merged;
            }
        }
        // Migrate legacy role_engine locked edits into unified npc.profile.
        if (Array.isArray(p.edits) && p.edits.length && typeof graph.updateNpcProfile === 'function') {
            const latestByKey = new Map();
            for (const edit of p.edits) latestByKey.set(edit.key, edit);
            const patch = {};
            const abilities = [];
            for (const [key, edit] of latestByKey) {
                if (edit.value === null) continue;
                if (key === 'ability') {
                    if (edit.value) abilities.push(...edit.value.split(/[；;、,，]/u).map(s => s.trim()).filter(Boolean));
                } else if (['identity', 'role', 'affiliation', 'appearance', 'health', 'status', 'items'].includes(key)) {
                    patch[key] = edit.value;
                }
            }
            if (Object.keys(patch).length || abilities.length) {
                const maxFloor = Math.max(...[...latestByKey.values()].map(e => e.floor ?? 0));
                graph.updateNpcProfile(target.id, patch, {
                    floor: maxFloor,
                    source: 'manual',
                    recordRevision: true,
                    ...(abilities.length ? { addAbilities: abilities } : {})
                });
            }
        }
    }

    if (idMap.size) remapLegacyRefs(graph, idMap);

    // 2. Restore personaFloors (both unified npcIds and remapped legacy @user:* IDs).
    for (const entry of Array.isArray(data?.personaFloors) ? data.personaFloors : []) {
        if (!Array.isArray(entry)) continue;
        const [at, rawId] = entry;
        const mapped = rawId === null ? null : (idMap.get(rawId) ?? rawId);
        if (validFloor(at) && !graph.personaFloors.has(at) && (mapped === null || graph.npcs.has(mapped))) {
            graph.personaFloors.set(at, mapped);
            if (mapped && graph.npcs.has(mapped)) graph.npcs.get(mapped).isProtagonist = true;
        }
    }

    // 3. Restore activePersonaId.
    const activeTarget = data?.activePersonaId ? (idMap.get(data.activePersonaId) ?? data.activePersonaId) : null;
    if (!graph.activePersonaId && activeTarget && graph.npcs.has(activeTarget)) {
        graph.activePersonaId = activeTarget;
        graph.npcs.get(activeTarget).isProtagonist = true;
    }

    // 4. Project any legacy fact.roleChange values for migrated protagonists into unified npc.profile.
    if (idMap.size && typeof graph.updateNpcProfile === 'function') {
        const mappedTargets = new Set(idMap.values());
        const roleFacts = [...graph.facts.values()]
            .filter(f => f?.roleChange && mappedTargets.has(f.roleChange.id) && !f.sourceDeleted && !graph._isFactSourceDeleted?.(f))
            .sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex || 0) - (b.orderIndex || 0)));
        for (const f of roleFacts) {
            const c = f.roleChange;
            const field = c.field;
            if (!['identity', 'role', 'affiliation', 'appearance', 'health', 'status', 'items'].includes(field)) continue;
            const prof = graph.getNpcProfile(c.id);
            if ((prof.manualFloors?.[field] ?? -Infinity) >= f.messageId) continue;
            if (c.ended) continue;
            graph.updateNpcProfile(c.id, { [field]: c.value }, {
                floor: f.messageId,
                source: 'story',
                recordRevision: true,
                proofs: c.quote ? { [field]: { quote: c.quote, factId: f.id } } : undefined
            });
        }
    }

    if (idMap.size || data?.activePersonaId || data?.personaFloors?.length) graph.graphVersion++;
    return idMap;
}

