import {profileEdits} from './role_engine.js';
// Persona IDs are scoped to a chat graph. The host's avatar key survives a
// rename. Never put a host avatar URL, description or macro in an NPC record.
import { addEvidence, cloneEvidence } from './knowledge_history.js';
import { readRelation } from './relation_history.js';
import { readPersonaEdge } from './persona_knowledge.js';

const idPattern = /^@user:[0-9a-f]{8}$/;
const token = /^(?:玩家|主角|user|\{\s*user\s*\}|\{\{\s*user\s*\}\})$/i;
const suffix = /\s*[（(]\s*user\s*[）)]$/i;
const text = value => typeof value === 'string' ? value.trim() : '';
// Only strip the legacy role marker from name fields; never rewrite stored prose.
export const plainPersonaName = value => text(value).replace(suffix, '').trim();
const nameOf = value => plainPersonaName(value).slice(0, 120);
const lower = value => text(value).toLowerCase();
const named = (p, key) => [p.name, ...p.aliases].some(name => lower(name) === key);
const validFloor = n => Number.isSafeInteger(n) && n >= 0;

export function reservedPersonaId(graph, raw) {
    const value = text(raw);
    return idPattern.test(value) || (graph.personas.size > 0 && !graph.npcs.has(value) &&
        (token.test(value) || (suffix.test(value) && isPersonaReference(graph, value))));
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
export function verifiedPersonaForRow(people,row) {
    if (!row?.is_user || row.is_system || !Array.isArray(people)) return null;
    const key=avatarKey(row.force_avatar || row.personaId);
    const name=lower(nameOf(row.name));
    const matches=people.filter(([id,p])=>p?.id===id && (key ? p.avatarKey===key :
        name && [p.name,...(Array.isArray(p.aliases)?p.aliases:[])].some(n=>lower(n)===name)));
    return matches.length===1 ? matches[0][0] : null;
}

function only(items) {
    return items.length === 1 ? items[0] : null;
}

function identify(graph, name, key, current) {
    const people = [...graph.personas.values()];
    const existing = people.filter(p => named(p, lower(name)));
    let person = key ? people.find(p => p.avatarKey === key) : only(existing);
    if (!person && key) person = only(existing.filter(p => !p.avatarKey));
    if (!key && !person && existing.length) return null; // ambiguous without a host key
    if (!name && !person) return null;
    if (!person) {
        const seed = key ? 'key:' + key : 'name:' + lower(name);
        let id = '@user:' + hash(seed), n = 0;
        while (graph.personas.has(id) || graph.npcs.has(id)) id = '@user:' + hash(seed + ++n);
        person = { id, name, aliases: [], avatarKey: key, relations: Object.create(null), knowledge: new Map() };
        graph.personas.set(id, person);
        graph.graphVersion++;
    }
    if (key && !person.avatarKey) {
        person.avatarKey = key;
        graph.graphVersion++;
    }
    if (name && name !== person.name && (current || !person.aliases.includes(name))) {
        const all = new Set([...person.aliases, person.name, name]);
        if (current) person.name = name;
        all.delete(person.name);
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
    return graph.personas.size === 1 ? graph.activePersonaId : null;
}

function npcOverlap(graph, name) {
    const id = graph.resolveNpcId(name);
    return graph.npcs.has(id) || graph.findExcludedNpc(name) ||
        [...graph.npcs.values()].some(n => [n.name, ...(n.aliases || [])].some(v => lower(v) === lower(name)));
}

export function resolvePersonaId(graph, raw, floor = null) {
    const value = text(raw);
    if (!value || !graph.personas.size) return null;
    if (graph.personas.has(value)) return value;
    if (token.test(value)) return npcOverlap(graph, value) ? null : personaIdAtFloor(graph, floor);
    const key = lower(nameOf(value));
    const candidates = [...graph.personas.values()].filter(p => named(p, key));
    if (!candidates.length || (!suffix.test(value) && npcOverlap(graph, value))) return null;
    if (candidates.length === 1) return candidates[0].id;
    const scoped = personaIdAtFloor(graph, floor);
    if ((validFloor(floor) || suffix.test(value)) && candidates.some(p => p.id === scoped)) return scoped;
    return null;
}

export function isPersonaReference(graph, raw) {
    const value = text(raw);
    if (idPattern.test(value)) return true;
    if (!graph.personas.size || !value) return false;
    if (!token.test(value) && ![...graph.personas.values()].some(p => named(p, lower(nameOf(value))))) return false;
    // Explicitly registered same-name NPCs stay addressable by their own ID.
    return suffix.test(value) || !npcOverlap(graph, value);
}

function legacyTarget(graph, target, relation) {
    if (graph.personas.has(target)) return target;
    if (graph.personas.size === 1) return resolvePersonaId(graph, target);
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
    for (const owner of [...graph.npcs.values(), ...graph.personas.values()]) {
        const rels = owner.relations;
        if (!rels) continue;
        for (const [target, rel] of Object.entries(rels)) {
            if (graph.personas.has(target) || !rel) continue;
            const id = legacyTarget(graph, target, rel);
            if (!id || id === owner.id || !compatible(rels[id], rel)) continue;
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
            const names = row[key].map(raw => legacyTarget(graph, raw, { updatedAtMsg: floor }) || raw);
            migrateList(row, key, names);
        }
    };
    const migrateReminder = reminder => {
        if (!reminder?.npcId) return;
        const id = legacyTarget(graph, reminder.npcId, { updatedAtMsg: reminder.floor });
        if (id && id !== reminder.npcId) {
            reminder.npcId = id;
            changed = true;
        }
    };
    const migrateCommitment = c => {
        // Each disclosure has its own sender. Resolving all labels at the
        // creation floor would assign later knowledge to the original Persona.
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
            const owner = graph.personas.get(row[0]) || graph.npcs.get(row[0]);
            // A live unresolved label must keep the same key on inactive branches.
            if (owner?.relations && Object.hasOwn(owner.relations, row[1])) continue;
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

export function bindPersona(graph, ctx, {refresh = false} = {}) {
    const name = nameOf(ctx?.name1);
    if (!name) return null;
    const lock = ctx.chatMetadata?.persona;
    const selected = ctx.user_avatar || ctx.userAvatar || ctx.personaId;
    const key = avatarKey(selected || (ctx.powerUserSettings?.personas?.[lock] === name ? lock : ''));
    const current = identify(graph, name, key, true);
    if (graph.activePersonaId !== (current?.id || null)) {
        graph.activePersonaId = current?.id || null;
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
            if (!msg?.is_user || msg.is_system) continue;
            const senderName = nameOf(msg.name);
            const senderKey = avatarKey(msg.force_avatar || msg.personaId);
            const previous = graph.personas.get(graph.personaFloors.get(i));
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
    if (!graph.personas.size) return {};
    return {
        activePersonaId: graph.activePersonaId,
        personaFloors: [...graph.personaFloors],
        personas: [...graph.personas].map(([id, p]) => [id, {
            ...p, aliases: [...p.aliases], relations: structuredClone(p.relations),
            knowledge: [...p.knowledge].map(([fid, e]) => [fid, cloneEvidence(e)])
        }])
    };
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
        const relations = Object.create(null);
        for (const [target, value] of Object.entries(raw.relations || {})) {
            const rel = readRelation(value);
            if (target && target !== id && rel) relations[target] = rel;
        }
        map.set(id, {id, name, aliases, avatarKey: text(raw.avatarKey), relations, knowledge, ...(raw.edits && {edits:profileEdits(raw.edits)})});
    }
    return map;
}

export function mergePersonas(graph, data) {
    const incoming = readPersonas(data?.personas);
    if (!incoming.size) return;
    for (const [id, p] of incoming) {
        if (graph.npcs.has(id)) continue;
        const old = graph.personas.get(id);
        for (const [fid] of p.knowledge) if (!graph.facts.has(fid)) p.knowledge.delete(fid);
        if (!old) {
            graph.personas.set(id, p);
            continue;
        }
        if (old.avatarKey && p.avatarKey && p.avatarKey !== old.avatarKey) continue;
        old.avatarKey ||= p.avatarKey;
        if (!old.edits?.length && p.edits?.length) old.edits=p.edits;
        old.aliases = [...new Set([...old.aliases, p.name, ...p.aliases].filter(v => v !== old.name))];
        for (const [fid, edge] of p.knowledge) old.knowledge.set(fid, addEvidence(old.knowledge.get(fid), edge));
        for (const [target, rel] of Object.entries(p.relations)) {
            const merged = graph.mergeRelationHistory(old.relations[target], rel);
            if (merged) old.relations[target] = merged;
        }
    }
    for (const entry of Array.isArray(data.personaFloors) ? data.personaFloors : []) {
        if (!Array.isArray(entry)) continue;
        const [at, id] = entry;
        if (validFloor(at) && !graph.personaFloors.has(at) && (id === null || graph.personas.has(id))) graph.personaFloors.set(at, id);
    }
    if (!graph.activePersonaId && graph.personas.has(data.activePersonaId)) graph.activePersonaId = data.activePersonaId;
    graph.graphVersion++;
}
