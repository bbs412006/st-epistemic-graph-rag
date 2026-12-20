// NPC profile projection, lore/author precedence and reversible field history.
import { PROFILE_FIELDS, computeProfileStateFromRevisions, emptyNpcProfile, hasOwn, resolveProfileRevisionNext, sanitizeProfileText } from './graph_primitives.js';
import { projectPersonaChanges, repairStateLinks, uncertainRoleEvidence } from './role_engine.js';


export function getNpcProfile(graph, npcId) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    const p = npc?.profile;
    return {
        npcId: resolved || npcId || '',
        role: sanitizeProfileText(p?.role),
        appearance: sanitizeProfileText(p?.appearance),
        status: sanitizeProfileText(p?.status),
        publicTraits: sanitizeProfileText(p?.publicTraits),
        privateTraits: sanitizeProfileText(p?.privateTraits),
        loreSeeded: Boolean(p?.loreSeeded),
        loreStatus:p?.loreStatus || (p?.loreEntryHash ? 'ready':'waiting'),
        protectedFields:PROFILE_FIELDS.filter(key=> !p?.allowUpdates?.includes(key) &&
            (p?.revisions?.findLast(rev=>hasOwn(rev.next,key)||hasOwn(rev.prev,key))?.source || p?.baselineSources?.[key])==='manual'),
        loreEntryHash: typeof p?.loreEntryHash === 'string' ? p.loreEntryHash : '',
        updatedAtMsg: Number.isInteger(p?.updatedAtMsg) ? p.updatedAtMsg : null,
        source: typeof p?.source === 'string' ? p.source : '',
        revisionCount: Array.isArray(p?.revisions) ? p.revisions.length : 0
    };
}

// Inspector only. Do not include earlier private values in model-facing snapshots.
export function getNpcProfileHistory(graph, npcId) {
    const id = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const profile = graph.npcs.get(id)?.profile;
    const revisions = [...(profile?.revisions || [])].sort((a, b) => a.floor - b.floor);
    const fields = {};
    const changes = [];
    for (const key of PROFILE_FIELDS) {
        const first = revisions.find(r => hasOwn(r.prev, key));
        const value = sanitizeProfileText(first ? first.prev[key] : profile?.[key]);
        const source = profile?.baselineSources?.[key] || '';
        if (value || source) {
            fields[key] = { floor: null, source };
            changes.push({ key, floor: null, source, previous: '', value });
        }
    }
    for (const [i, rev] of revisions.entries()) {
        for (const key of PROFILE_FIELDS) {
            if (!hasOwn(rev.prev, key) && !hasOwn(rev.next, key)) continue;
            const value = resolveProfileRevisionNext(revisions, i, key, profile[key]);
            const previous = sanitizeProfileText(rev.prev?.[key]);
            fields[key] = { floor: rev.floor, source: rev.source || '' };
            changes.push({ key, ...fields[key], previous, value });
        }
    }
    return { fields, changes: changes.reverse() };
}

export function getNpcProfileAtFloor(graph, npcId, maxFloor = Infinity) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    const prof = npc?.profile;
    if (!prof || typeof prof !== 'object' || !Number.isFinite(maxFloor)) {
        return graph.getNpcProfile(resolved || npcId);
    }
    const revs = Array.isArray(prof.revisions) ? prof.revisions : [];
    if (!revs.length || revs.every(r => r.floor <= maxFloor)) {
        return graph.getNpcProfile(resolved);
    }
    const surviving = revs.filter(r => r.floor <= maxFloor);
    const { values } = computeProfileStateFromRevisions(prof, surviving, { rebase: false });
    return {
        ...graph.getNpcProfile(resolved),
        ...values,
        source: surviving.at(-1)?.source || '',
        updatedAtMsg: surviving.at(-1)?.floor ?? null,
        revisionCount: surviving.length
    };
}

export function formatNpcProfileText(graph, npcId, { includePrivate = true, maxFloor = Infinity } = {}) {
    const p = Number.isFinite(maxFloor) ? graph.getNpcProfileAtFloor(npcId, maxFloor) : graph.getNpcProfile(npcId);
    const pub = [];
    if (p.role) pub.push(`身份：${p.role}`);
    if (p.appearance) pub.push(`外显：${p.appearance}`);
    if (p.status) pub.push(`处境：${p.status}`);
    if (p.publicTraits) pub.push(`公开印象：${p.publicTraits}`);
    const publicText = pub.join(' ｜ ');
    const privateText = includePrivate && p.privateTraits ? p.privateTraits : '';
    return { publicText, privateText, hasAny: Boolean(publicText || privateText) };
}

/**
 * 原地更新角色固有属性档案（与事件记忆 facts 严格分离）。
 * - 剧情自动更新（source='story'/'lorebook'）附带 floor 修订记录（同时保存 prev 与 next，区分 null 清空），删楼/Swipe/截断时按修订链重放；
 * - 手动编辑传入楼号时保留修订链，未传楼号或关闭修订时只修正已更改字段的历史基线；
 * - onlyEmpty=true 用于自动世界书初始化，绝不覆写剧情已确立的非空动态字段；
 * - abilities 仅允许在 manual 或显式 allowAbilities=true（如世界书初始化）时写入，防止主模型回复私自给角色加专长。
 */
export function updateNpcProfile(graph, npcId, patch = {}, options = {}) {
    const {
        floor = null,
        source = 'story',
        recordRevision = true,
        originEvent = null,
        onlyEmpty = false,
        addAliases = null,
        addAbilities = null,
        allowAbilities = false,
        loreSeeded = null,
        loreStatus = null,
        loreEntryHash = null
    } = options;
    const resolved = graph.ensureNpc(npcId);
    if (!resolved) return { changed: false, npcId: '', addedAbilities: [] };
    const npc = graph.npcs.get(resolved);
    if (!npc.profile || typeof npc.profile !== 'object') {
        npc.profile = emptyNpcProfile();
    }
    const prof = npc.profile;
    if (!Array.isArray(prof.revisions)) prof.revisions = [];

    const prevChanged = {};
    const nextChanged = {};
    const preservedFields = [];
    // Compare with the value *at the source*, not with the newest value.
    // A late #6 observation must be replayed before a known #8 change.
    const late = recordRevision && Number.isInteger(floor) && prof.revisions.some(r=>r.floor>floor);
    const earlier = late ? computeProfileStateFromRevisions(prof,prof.revisions.filter(r=>r.floor<=floor)).values : null;
    let changed = false;
    if (patch && typeof patch === 'object') {
        for (const key of PROFILE_FIELDS) {
            if (patch[key] === undefined) continue;
            const isExplicitClear = patch[key] === null;
            const nextVal = isExplicitClear ? '' : sanitizeProfileText(patch[key]);
            // 非手动模式不以空串清空已有槽位（除非显式 null 要求清除）
            if (source !== 'manual' && !isExplicitClear && !nextVal) continue;
            const oldVal = sanitizeProfileText(earlier ? earlier[key] : prof[key]);
            const originAtFloor=prof.revisions.findLast(rev=>(!late||rev.floor<=floor) &&
                (hasOwn(rev.prev,key)||hasOwn(rev.next,key)))?.source || prof.baselineSources?.[key];
            if (source==='story' && originAtFloor==='manual' && !prof.allowUpdates?.includes(key)) {
                preservedFields.push(key);
                continue;
            }
            if (source==='manual' && prof.allowUpdates?.includes(key)) {
                prof.allowUpdates=prof.allowUpdates.filter(k=>k!==key);
                changed=true;
            }
            if (onlyEmpty && oldVal) continue;
            // Reaffirming an existing book value in the story supplies
            // independent evidence even if the displayed value is equal.
            if (nextVal !== oldVal || (source==='story' && originAtFloor==='lorebook' && nextVal)) {
                // Read provenance at write time, including edits made while
                // the lorebook was loading. A deliberate clear is an edit.
                if (source === 'lorebook') {
                    const last = prof.revisions.findLast(r => hasOwn(r.prev, key) || hasOwn(r.next, key));
                    const origin = last ? last.source : prof.baselineSources?.[key] || (oldVal && prof.source);
                    if (origin !== 'lorebook' && (origin || oldVal || last) &&
                        !(origin==='manual' && prof.allowUpdates?.includes(key))) {
                        preservedFields.push(key);
                        continue;
                    }
                }
                prevChanged[key] = oldVal;
                nextChanged[key] = isExplicitClear ? null : nextVal;
                prof[key] = nextVal;
                changed = true;
            }
        }
    }

    if (Array.isArray(addAliases) && addAliases.length) {
        const existing = new Set([
            resolved.toLowerCase(),
            String(npc.name || resolved).trim().toLowerCase(),
            ...(npc.aliases || []).map(a => String(a || '').trim().toLowerCase())
        ]);
        if (source === 'lorebook' && Array.isArray(npc.rejectedAliases)) {
            for (const name of npc.rejectedAliases) {
                if (typeof name === 'string') existing.add(name.trim().toLowerCase());
            }
        }
        if (!Array.isArray(npc.aliases)) npc.aliases = [];
        for (const raw of addAliases) {
            const a = typeof raw === 'string' ? raw.trim() : '';
            if (!a || a.length > 32 || existing.has(a.toLowerCase())) continue;
            npc.aliases.push(a);
            existing.add(a.toLowerCase());
            changed = true;
        }
    }

    const addedAbilities = [];
    if ((source === 'manual' || allowAbilities) && Array.isArray(addAbilities) && addAbilities.length) {
        const cur = new Set(Array.isArray(npc.abilities) ? npc.abilities : []);
        for (const raw of addAbilities) {
            const ab = typeof raw === 'string' ? raw.trim() : '';
            if (!ab || cur.has(ab)) continue;
            cur.add(ab);
            addedAbilities.push(ab);
            changed = true;
        }
        npc.abilities = [...cur];
    }

    if (loreStatus && prof.loreStatus!==loreStatus) {
        prof.loreStatus=loreStatus;
        changed=true;
    }
    const loreSeededApplied = typeof loreSeeded === 'boolean' && loreSeeded && !prof.loreSeeded;
    if (typeof loreSeeded === 'boolean' && prof.loreSeeded !== loreSeeded) {
        prof.loreSeeded = loreSeeded;
        changed = true;
    }
    if (typeof loreEntryHash === 'string' && prof.loreEntryHash !== loreEntryHash) {
        prof.loreEntryHash = loreEntryHash;
        changed = true;
    }

    if (changed) {
        const dated = recordRevision && Number.isInteger(floor) && floor >= 0;
        const touched = Object.keys(prevChanged);
        if (!dated && touched.length) {
            for (const key of touched) (prof.baselineSources ??= {})[key] = source;
        }
        if (source === 'manual' && !dated && touched.length) {
            // A global correction must also survive switching to an inactive reply.
            const strip = rev => {
                for (const key of touched) {
                    if (rev.prev) delete rev.prev[key];
                    if (rev.next) delete rev.next[key];
                }
                return Object.keys(rev.prev || {}).length || Object.keys(rev.next || {}).length || rev.loreSeeded;
            };
            prof.revisions = prof.revisions.filter(strip);
            for (const branches of graph.swipeBranches.values()) {
                for (const snap of branches.values()) {
                    if (snap.profileOps) snap.profileOps = snap.profileOps.filter(([id, op]) => id !== resolved || strip(op));
                }
            }
            prof.updatedAtMsg = prof.revisions.at(-1)?.floor ?? null;
        }
        if (source && (source !== 'lorebook' || !prof.source)) prof.source = source;
        if (Number.isInteger(floor) && floor >= 0 && (source !== 'manual' || dated)) {
            prof.updatedAtMsg = Number.isInteger(prof.updatedAtMsg) ? Math.max(prof.updatedAtMsg, floor) : floor;
            if (dated && (touched.length || loreSeededApplied)) {
                // Do not coalesce across a manual edit or another source on the same floor.
                const latest = prof.revisions.findLast(r => r.floor === floor);
                const sameFloor = source !== 'manual' && latest?.source === source && (latest.originEvent??null)===originEvent ? latest : null;
                if (sameFloor) {
                    for (const [k, v] of Object.entries(prevChanged)) {
                        if (!hasOwn(sameFloor.prev, k)) sameFloor.prev[k] = v;
                    }
                    if (!sameFloor.next) sameFloor.next = {};
                    for (const [k, v] of Object.entries(nextChanged)) {
                        sameFloor.next[k] = v;
                    }
                    if (loreSeededApplied) sameFloor.loreSeeded = true;
                } else {
                    prof.revisions.push({
                        floor,
                        prev: prevChanged,
                        next: nextChanged,
                        source,
                        ...(originEvent && {originEvent}),
                        ...(loreSeededApplied ? { loreSeeded: true } : {})
                    });
                    prof.revisions.sort((a, b) => a.floor - b.floor);
                }
            }
        }
        if (late && touched.length) {
            const {values,rebased}=computeProfileStateFromRevisions(prof,prof.revisions,{rebase:true});
            Object.assign(prof,values,{revisions:rebased});
        }
        graph.graphVersion++;
    }
    return { changed, npcId: resolved, addedAbilities, profile: graph.getNpcProfile(resolved),
        ...(preservedFields.length && { preservedFields }) };
}

// No grants are created by this projection. Only literal, current,
// unambiguous observations may supplement the optional profile patch.
export function projectProfileChanges(graph, facts, floor, prose, explicit = [], originEvent = null) {
    if (!Number.isInteger(floor) || floor<0 || !prose || !Array.isArray(facts)) return 0;
    let count=projectPersonaChanges(graph,facts,floor,prose);
    const fields={职业:'role',职务:'role',身份:'role',role:'role',occupation:'role',
        当前处境:'status',伤势:'status',身体状态:'status',健康:'status',status:'status',health:'status',condition:'status',
        外貌:'appearance',外观:'appearance',appearance:'appearance'};
    const seen=new Map();
    for(const fact of facts) {
        if (!fact?.content || fact.isSecret || fact.sourceDeleted || fact.isFalseRumor || fact.inferenceTarget || fact.subtle) continue;
        const literal=String(fact.quote || (prose.includes(fact.content) ? fact.content:fact.anchor||'')).trim();
        const at=prose.indexOf(literal);
        if (at<0 || prose.indexOf(literal,at+1)!==-1 || literal.length>200) continue;
        const start=Math.max(...['。','！','？','\n'].map(s=>prose.lastIndexOf(s,at-1)))+1;
        const line=prose.slice(start,at+literal.length);
        if (uncertainRoleEvidence(line)) continue;
        const state=fact.state;
        const owners=[...graph.npcs.values()].filter(n=>n.name?.length>=2 && literal.includes(n.name));
        if (owners.length!==1) continue;
        const owner=owners[0],id=owner.id;
        // Never reinterpret a same-name Persona as an NPC in the other direction.
        if (graph.personas.size && (graph.isPersonaReference(owner.name) ||
            graph.personas.get(graph.personaIdAtFloor(floor))?.name===owner.name)) continue;
        if (graph.excludedNpcs.has(id)) continue;
        const patch=seen.get(id)||{};
        const attr=state && Object.hasOwn(fields,state.field) ? fields[state.field]:null;
        const val=typeof state?.value==='string' ? state.value.trim() : '';
        if (attr && state.entity===owner.name && val && val.length<=100 && literal.includes(val) &&
            !/[<>]|不是|不再|未能|尚未|不曾|并不|没|未/.test(line)) patch[attr]=val;
        const after=literal.slice(literal.indexOf(owner.name)+owner.name.length);
        const injury=after.match(/^(?:的)?((?:左|右)?(?:手臂|小臂|肩膀|大腿|小腿|手腕|手掌|脚踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|伤口|伤势))(?:的)?(?:骨折|伤口|伤势)?(?:现已|已经|终于|完全|彻底|已|基本|都){0,3}(痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)(?:了)?[。！,， ]?$/u);
        if (injury && !/未|没|不|基本/.test(after)) {
            const [,part,change]=injury;
            const old=patch.status || graph.getNpcProfileAtFloor(id,floor).status;
            const next=part+(/痊愈|康复|愈合/.test(change)?'已':'')+change;
            const items=old.split(/[；;，,]/u).map(v=>v.trim()).filter(Boolean);
            const n=items.findIndex(x=>x.startsWith(part) && /骨折|扭伤|受伤|脱臼|痊愈|康复|愈合/.test(x));
            if (n>=0) items[n]=next;
            else items.push(next);
            if (items.join('；').length<=160) patch.status=items.join('；');
        }
        if (Object.keys(patch).length) seen.set(id,patch);
    }
    for(const [id,patch] of seen) {
        for(const row of explicit) if (row && graph.resolveNpcId(row.npc||row.npcId||row.name||'')===id) {
            for(const k of Object.keys(patch)) if(row[k]!=null && row[k]!=='') delete patch[k];
        }
        if(Object.keys(patch).length && graph.updateNpcProfile(id,patch,{floor,source:'story',originEvent}).changed) count++;
    }
    return count;
}

// A retired raw backfill can share its floor with a manual edit or a
// second source. Remove only its attributed changes and replay later edits.
export function retractProfileSources(graph, eventIds) {
    if (!eventIds?.size) return;
    for (const npc of graph.npcs.values()) {
        const prof=npc.profile;
        if (!prof?.revisions?.some(r=>r.originEvent && eventIds.has(r.originEvent))) continue;
        const keep=prof.revisions.filter(r=>!r.originEvent || !eventIds.has(r.originEvent));
        const {values,rebased}=computeProfileStateFromRevisions(prof,keep,{rebase:true});
        Object.assign(prof,values,{revisions:rebased,updatedAtMsg:rebased.at(-1)?.floor??null,
            source:rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || ''});
        graph.graphVersion++;
    }
}

export function rollbackProfileAtFloor(graph, floorIndex) {
    if (!Number.isInteger(floorIndex)) return;
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof || !Array.isArray(prof.revisions) || !prof.revisions.length) continue;
        const removed = prof.revisions.filter(r => r.floor === floorIndex);
        if (!removed.length) continue;
        const surviving = prof.revisions.filter(r => r.floor !== floorIndex);
        const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
        for (const k of PROFILE_FIELDS) prof[k] = values[k];
        prof.revisions = rebased;
        prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
        prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
        if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
            prof.loreSeeded = false;
            prof.loreEntryHash = '';
            prof.loreStatus='waiting';
        }
    }
}

export function rollbackProfileFromFloor(graph, minFloor) {
    if (!Number.isInteger(minFloor)) return;
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof || !Array.isArray(prof.revisions) || !prof.revisions.length) continue;
        const removed = prof.revisions.filter(r => r.floor >= minFloor);
        if (!removed.length) continue;
        const surviving = prof.revisions.filter(r => r.floor < minFloor);
        const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
        for (const k of PROFILE_FIELDS) prof[k] = values[k];
        prof.revisions = rebased;
        prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
        prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
        if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
            prof.loreSeeded = false;
            prof.loreEntryHash = '';
            prof.loreStatus='waiting';
        }
    }
}

export function shiftProfileRevisionsAfterDelete(graph, deletedIndex) {
    if (!Number.isInteger(deletedIndex)) return;
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof) continue;
        if (Array.isArray(prof.revisions) && prof.revisions.length) {
            prof.revisions = prof.revisions
                .filter(r => r.floor !== deletedIndex)
                .map(r => ({ ...r, floor: r.floor > deletedIndex ? r.floor - 1 : r.floor }));
        }
        if (Number.isInteger(prof.updatedAtMsg)) {
            if (prof.updatedAtMsg === deletedIndex) {
                prof.updatedAtMsg = prof.revisions?.length ? prof.revisions[prof.revisions.length - 1].floor : null;
            } else if (prof.updatedAtMsg > deletedIndex) {
                prof.updatedAtMsg -= 1;
            }
        }
    }
}
export function needsPersonaProse(graph, floor) {
    const actor=graph.personaIdAtFloor(floor);
    if (!actor) return false;
    for (const id of graph.factsByFloor.get(floor) || []) {
        const fact=graph.facts.get(id);
        if (!fact || (fact.roleChange?.id!==actor && fact.personaAction!==actor) || graph._isFactSourceDeleted(fact)) continue;
        let witnessed=false;
        for (const [npc,edges] of graph.knowledgeEdges) {
            const edge=edges.get(id);
            if (!graph.excludedNpcs.has(npc) && edge && !edge.forgotten && edge.confidence!==0) {
                witnessed=true;
                break;
            }
        }
        if (!witnessed) return true;
    }
    return false;
}

export function restoreRoleSources(graph, ctx, extract) {
    if (!graph.personas.size || !Array.isArray(ctx?.chat) || graph._roleSources===graph.facts) return;
    graph._roleSources=graph.facts;
    if (graph._checkLegacyRoles) repairStateLinks(graph);
    graph._checkLegacyRoles=false;
    graph.factsByStateKey=new Map();
    const byFloor=new Map();
    for (const f of graph.facts.values()) {
        if (f.state) graph._indexFactState(f);
        if (f.roleChange || (!f.state && !graph.isPersonaFact(f)) || graph._isFactSourceDeleted(f)) continue;
        const floor=f.messageId, row=ctx.chat[floor], event=graph.events.get(f.eventId);
        if (!row || row.is_user || !event || (event.swipe??0)!==(row.swipe_id??0)) continue;
        if (!byFloor.has(floor)) byFloor.set(floor,[]);
        byFloor.get(floor).push(f);
    }
    for (const [floor,rows] of byFloor) projectPersonaChanges(graph,rows,floor,extract(ctx.chat[floor],floor));
}
