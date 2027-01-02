import { isProfileHeading } from './profile_fields.js';
import { isDisguise } from './character_identity.js';
import { refreshSkills, skillChanges } from './ability_history.js';
// NPC profile projection, lore/author precedence and reversible field history.
import {updateAliasSources, protectAlias} from './alias_sources.js';
import { PROFILE_FIELDS, profileProofs, computeProfileStateFromRevisions, emptyNpcProfile, hasOwn, normalizeLoreStages, resolveProfileRevisionNext, sanitizeProfileField, sanitizeProfileText, sanitizeSelfTitle } from './graph_primitives.js';
import {
    appendUsageEntry,
    computeAddressUsage,
    formatAddressWithVariants,
    normalizeUsageLog,
    rebaseUsageLog,
    removeTermFromUsageLog
} from './address_usage.js';
import { sheetEvidence, injuryPart, effectiveProfileProjection } from './character_sheet.js';
import { repairStateLinks, uncertainRoleEvidence, sheetSlot } from './role_engine.js';
import { rebaseRelation } from './relation_history.js';

function seedLegacySelfTitleLog(prof) {
    const existing = normalizeUsageLog(prof?.selfTitleLog, sanitizeSelfTitle);
    const cur = sanitizeSelfTitle(prof?.selfTitle);
    if (existing.length || !cur) return existing;
    const lastRev = [...(prof?.revisions || [])].reverse().find(r => r && (hasOwn(r.next, 'selfTitle') || hasOwn(r.prev, 'selfTitle')));
    const seedFloor = Number.isInteger(lastRev?.floor) ? lastRev.floor : (Number.isInteger(prof?.updatedAtMsg) ? prof.updatedAtMsg : -1);
    const seedSource = lastRev?.source || prof?.baselineSources?.selfTitle || prof?.source || 'lorebook';
    return appendUsageEntry([], {
        term: cur,
        floor: seedFloor,
        source: seedSource
    }, sanitizeSelfTitle).log;
}

function projectSelfTitleUsage(graph, prof, activeSelfTitle, maxFloor = Infinity) {
    const cleanMain = sanitizeSelfTitle(activeSelfTitle);
    if (!cleanMain) return { selfTitleVariants: [], selfTitleUsage: null };
    const filterEntry = (entry) => {
        if (!entry) return false;
        if (entry.source === 'manual' || entry.source === 'lorebook') return true;
        if (entry.originEvent && graph?.events) {
            const ev = graph.events.get(entry.originEvent);
            if (!ev || ev.sourceDeleted || graph.isEventSourceDeleted?.(ev)) return false;
        }
        return true;
    };
    const computed = computeAddressUsage(prof?.selfTitleLog, {
        asOfFloor: maxFloor,
        fallbackTerm: cleanMain,
        fallbackFloor: Number.isInteger(prof?.updatedAtMsg) ? prof.updatedAtMsg : null,
        fallbackSource: prof?.source || '',
        filterEntry,
        sanitizeTerm: sanitizeSelfTitle
    });
    const variants = (computed.variants || []).filter(v => v && v !== cleanMain);
    const usage = Array.isArray(prof?.selfTitleLog) && prof.selfTitleLog.length
        ? {
            primary: cleanMain,
            variants,
            variantStats: (computed.variantStats || []).filter(s => s.term !== cleanMain),
            totalUses: computed.totalUses,
            primaryCount: computed.stats?.find(s => s.term === cleanMain)?.count || 1
        }
        : null;
    return { selfTitleVariants: variants, selfTitleUsage: usage };
}

function projectLoreStagesAtFloor(prof, maxFloor = Infinity) {
    const raw = Array.isArray(prof?.loreStages) ? prof.loreStages : [];
    if (!raw.length) return { loreStages: [], activeLoreStageId: '' };
    const projected = raw.map(st => {
        const lockedByFloor = st.unlocked && Number.isFinite(maxFloor) &&
            Number.isInteger(st.unlockedFloor) && st.unlockedFloor > maxFloor;
        if (lockedByFloor) {
            return {
                id: st.id,
                order: st.order,
                label: st.label,
                ...(st.isInitial ? { isInitial: true } : {}),
                ...(st.trigger ? { trigger: st.trigger } : {}),
                ...(st.summaryHash ? { summaryHash: st.summaryHash } : {}),
                unlocked: false
            };
        }
        return {
            ...st,
            ...(st.fields ? { fields: { ...st.fields } } : {})
        };
    });
    const activeHit = (!Number.isFinite(maxFloor) && prof.activeLoreStageId
        ? projected.find(s => s.id === prof.activeLoreStageId && s.unlocked)
        : null) || projected.findLast(s => s.unlocked) || null;
    return { loreStages: projected, activeLoreStageId: activeHit?.id || '' };
}

function latestManualFloor(prof, key, maxFloor = Infinity) {
    if (!prof || prof.allowUpdates?.includes(key)) return null;
    let best = prof.baselineSources?.[key] === 'manual' ? -1 : null;
    for (const rev of prof.revisions || []) {
        if (rev.floor > maxFloor) continue;
        if (rev.source === 'manual' && (hasOwn(rev.prev, key) || hasOwn(rev.next, key))) {
            best = best === null ? rev.floor : Math.max(best, rev.floor);
        }
    }
    if (key === 'selfTitle' && Array.isArray(prof.selfTitleLog)) {
        for (const e of prof.selfTitleLog) {
            if (e.source === 'manual' && e.floor <= maxFloor && e.floor >= 0) {
                best = best === null ? e.floor : Math.max(best, e.floor);
            }
        }
    }
    return best;
}

function manualBaselineFields(prof, revs) {
    if (!prof) return [];
    const list = Array.isArray(revs) ? revs : (prof.revisions || []);
    return PROFILE_FIELDS.filter(key => !prof.allowUpdates?.includes(key) &&
        (list.findLast(rev => hasOwn(rev.next, key) || hasOwn(rev.prev, key))?.source || prof.baselineSources?.[key]) === 'manual');
}

function manualFloorMap(prof, maxFloor = Infinity) {
    const out = {};
    for (const key of PROFILE_FIELDS) {
        const fl = latestManualFloor(prof, key, maxFloor);
        if (fl !== null) out[key] = fl;
    }
    return out;
}

export function getNpcProfile(graph, npcId) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    const p = npc?.profile;
    const { loreStages, activeLoreStageId } = projectLoreStagesAtFloor(p, Infinity);
    const fieldValues = Object.fromEntries(PROFILE_FIELDS.map(key=>[key,sanitizeProfileField(key,p?.[key])]));
    const { selfTitleVariants, selfTitleUsage } = projectSelfTitleUsage(graph, p, fieldValues.selfTitle, Infinity);
    return {
        npcId: resolved || npcId || '',
        ...fieldValues,
        selfTitleVariants,
        ...(selfTitleUsage ? { selfTitleUsage } : {}),
        loreSeeded: Boolean(p?.loreSeeded),
        loreStatus:p?.loreStatus || (p?.loreEntryHash ? 'ready':'waiting'),
        protectedFields: [],
        manualFields: manualBaselineFields(p, p?.revisions),
        manualFloors: manualFloorMap(p, Infinity),
        loreEntryHash: typeof p?.loreEntryHash === 'string' ? p.loreEntryHash : '',
        loreStages,
        activeLoreStageId,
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
        const value = sanitizeProfileField(key, first ? first.prev[key] : profile?.[key]);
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
            const previous = sanitizeProfileField(key, rev.prev?.[key]);
            fields[key] = {
                floor: rev.floor,
                source: rev.source || '',
                ...(rev.stageId ? { stageId: rev.stageId } : {}),
                ...(rev.stageLabel ? { stageLabel: rev.stageLabel } : {}),
                ...(Number.isInteger(rev.stageOrder) ? { stageOrder: rev.stageOrder } : {})
            };
            changes.push({ key, ...fields[key], previous, value, ...rev.proofs?.[key] });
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
    const { loreStages, activeLoreStageId } = projectLoreStagesAtFloor(prof, maxFloor);
    if (!revs.length || revs.every(r => r.floor <= maxFloor)) {
        const base = graph.getNpcProfile(resolved);
        const { selfTitleVariants, selfTitleUsage } = projectSelfTitleUsage(graph, prof, base.selfTitle, maxFloor);
        return {
            ...base,
            selfTitleVariants,
            ...(selfTitleUsage ? { selfTitleUsage } : { selfTitleUsage: undefined }),
            loreStages,
            activeLoreStageId
        };
    }
    const surviving = revs.filter(r => r.floor <= maxFloor);
    const { values } = computeProfileStateFromRevisions(prof, surviving, { rebase: false });
    const { selfTitleVariants, selfTitleUsage } = projectSelfTitleUsage(graph, prof, values.selfTitle, maxFloor);
    return {
        ...graph.getNpcProfile(resolved),
        ...values,
        selfTitleVariants,
        ...(selfTitleUsage ? { selfTitleUsage } : { selfTitleUsage: undefined }),
        loreStages,
        activeLoreStageId,
        protectedFields: [],
        manualFields: manualBaselineFields(prof, surviving),
        manualFloors: manualFloorMap(prof, maxFloor),
        source: surviving.at(-1)?.source || '',
        updatedAtMsg: surviving.at(-1)?.floor ?? null,
        revisionCount: surviving.length
    };
}

export function formatNpcProfileText(graph, npcId, { includePrivate = true, maxFloor = Infinity } = {}) {
    const p = effectiveProfileProjection(graph, npcId, maxFloor);
    const pub = [];
    if (p.selfTitle) pub.push(`自称${formatAddressWithVariants(p.selfTitle, p.selfTitleVariants)}`);
    if (p.identity && p.identity !== p.role) pub.push('身份：' + p.identity);
    if (p.affiliation && ![p.identity, p.role, p.office].includes(p.affiliation)) pub.push('势力：' + p.affiliation);
    if (p.role && p.office && p.role !== p.office) {
        pub.push(`职业：${p.role}`);
        pub.push(`职务：${p.office}`);
    } else if (p.identity && (p.role || p.office) && (p.role || p.office) !== p.identity) {
        pub.push(`${p.office && !p.role ? '职务' : '职业'}：${p.role || p.office}`);
    } else if (p.role || p.office) {
        pub.push(`身份：${p.role || p.office}`);
    }
    if (p.appearance && p.outfit && p.appearance !== p.outfit) {
        pub.push(`固有外貌：${p.appearance}`);
        pub.push(`当前穿戴：${p.outfit}`);
    } else if (p.appearance) {
        pub.push(`外貌：${p.appearance}`);
    } else if (p.outfit) {
        pub.push(`当前穿戴：${p.outfit}`);
    }
    if (p.location && (p.locationSource === 'explicit' || pub.length > 0)) {
        pub.push(`当前所在：${p.location}`);
    }
    if (p.mood) pub.push(`当下情绪：${p.mood}`);
    if (p.status) pub.push('处境：' + p.status);
    if (p.health) pub.push('伤势：' + p.health);
    if (Array.isArray(p.abilityChanges) && p.abilityChanges.length) {
        pub.push(`能力变化：${p.abilityChanges.join('；')}`);
    }
    // Inventory belongs to the evidence ledger. Its transfers and hidden
    // locations must never become free knowledge through the profile.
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
        underlay = false,
        fromUsageSync = false,
        promote = false,
        stageId = '',
        stageLabel = '',
        stageOrder = null,
        loreStages = null,
        activeLoreStageId = null,
        loreStageEvalFloor = null,
        addAliases = null,
        loreSeeded = null,
        loreStatus = null,
        loreEntryHash = null,
        loreLlmTriedHash = null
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
    const underlayFields = {};
    const preservedFields = [];
    const cleanStageId = typeof stageId === 'string' ? stageId.trim().slice(0, 64) : '';
    const cleanStageLabel = typeof stageLabel === 'string' ? stageLabel.replace(/\s+/g, ' ').trim().slice(0, 64) : '';
    const cleanStageOrder = Number.isInteger(stageOrder) && stageOrder >= 1 ? stageOrder : null;
    const isStageLore = source === 'lorebook' && Boolean(cleanStageId);
    // Compare with the value *at the source*, not with the newest value.
    // A late #6 observation must be replayed before a known #8 change.
    const late = recordRevision && Number.isInteger(floor) && prof.revisions.some(r=>r.floor>floor);
    const earlier = late ? computeProfileStateFromRevisions(prof,prof.revisions.filter(r=>r.floor<=floor)).values : null;
    let changed = false;
    let directSelfTitleSync = null;
    if (patch && typeof patch === 'object') {
        for (const key of PROFILE_FIELDS) {
            if (patch[key] === undefined) continue;
            const isExplicitClear = patch[key] === null;
            const nextVal = isExplicitClear ? '' : sanitizeProfileField(key, patch[key]);
            // 非手动模式不以空串清空已有槽位（除非显式 null 要求清除）
            if (source !== 'manual' && !isExplicitClear && (!nextVal || isProfileHeading(nextVal))) continue;
            const oldVal = sanitizeProfileField(key, earlier ? earlier[key] : prof[key]);
            const originAtFloor=prof.revisions.findLast(rev=>(!late||rev.floor<=floor) &&
                (hasOwn(rev.prev,key)||hasOwn(rev.next,key)))?.source || prof.baselineSources?.[key];
            const manualFloor = latestManualFloor(prof, key);
            if (source==='story' && manualFloor !== null &&
                (!Number.isInteger(floor) || floor <= manualFloor)) {
                preservedFields.push(key);
                continue;
            }
            if (source==='manual' && prof.allowUpdates?.includes(key)) {
                prof.allowUpdates=prof.allowUpdates.filter(k=>k!==key);
                changed=true;
            }
            if (onlyEmpty && oldVal) continue;
            if (key === 'selfTitle' && !fromUsageSync) {
                directSelfTitleSync = { clear: isExplicitClear || (source === 'manual' && !nextVal), term: nextVal };
            }
            // Reaffirming an existing book value in the story supplies
            // independent evidence even if the displayed value is equal.
            if (nextVal !== oldVal || (source==='manual' && options.projected?.includes(key)) || (source==='story' && originAtFloor==='lorebook' && nextVal) || isStageLore) {
                // Read provenance at write time, including edits made while
                // the lorebook was loading. A deliberate clear is an edit.
                if (source === 'lorebook') {
                    const last = prof.revisions.findLast(r => hasOwn(r.prev, key) || hasOwn(r.next, key));
                    const origin = last ? last.source : prof.baselineSources?.[key] || (oldVal && prof.source);
                    if (isStageLore) {
                        if (origin === 'manual' && !prof.allowUpdates?.includes(key) &&
                            (!Number.isInteger(floor) || (manualFloor ?? -Infinity) >= floor)) {
                            preservedFields.push(key);
                            if (key === 'selfTitle') directSelfTitleSync = null;
                            continue;
                        }
                    } else if (origin !== 'lorebook' && (origin || oldVal || last) &&
                        !(origin==='manual' && prof.allowUpdates?.includes(key))) {
                        const canUnderlay = underlay && !originEvent && origin === 'story' && nextVal &&
                            !prof.revisions.some(r => r.source === 'lorebook' && !r.stageId && !r.originEvent && hasOwn(r.next, key));
                        if (canUnderlay) {
                            underlayFields[key] = nextVal;
                        } else {
                            preservedFields.push(key);
                            if (key === 'selfTitle') directSelfTitleSync = null;
                        }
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
    if (directSelfTitleSync && !fromUsageSync) {
        const effFloor = Number.isInteger(floor) && floor >= 0 ? floor : -1;
        const baseLog = seedLegacySelfTitleLog(prof);
        const prevSig = JSON.stringify(normalizeUsageLog(prof.selfTitleLog, sanitizeSelfTitle));
        const entry = directSelfTitleSync.clear
            ? { term: '', floor: effFloor, source, clear: true }
            : {
                term: directSelfTitleSync.term,
                floor: effFloor,
                source,
                ...(source === 'lorebook'
                    ? (isStageLore ? { rename: true } : {})
                    : (source === 'manual' ? (promote ? { promote: true } : {}) : { rename: true })),
                ...(originEvent ? { originEvent } : {}),
                ...(options.proofs?.selfTitle?.quote ? { evidence: options.proofs.selfTitle.quote } : {})
            };
        const appended = appendUsageEntry(baseLog, entry, sanitizeSelfTitle);
        if (JSON.stringify(appended.log) !== prevSig) {
            if (appended.log.length) prof.selfTitleLog = appended.log;
            else delete prof.selfTitleLog;
            changed = true;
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
            if (source==='lorebook' && isDisguise(a)) continue;
            if (a && (source==='manual' || source==='lorebook')) protectAlias(npc,a);
            if (!a || a.length > 32 || existing.has(a.toLowerCase())) continue;
            npc.aliases.push(a);
            existing.add(a.toLowerCase());
            changed = true;
        }
    }

    const oldSkills=npc.abilities || [];
    const abilityOps=skillChanges(npc,source,options);
    if (abilityOps.length || (npc.abilities?.length||0)!==oldSkills.length) changed=true;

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
        if (!loreEntryHash && prof.loreLlmTriedHash) delete prof.loreLlmTriedHash;
        changed = true;
    }
    if (typeof loreLlmTriedHash === 'string') {
        if (loreLlmTriedHash && prof.loreLlmTriedHash !== loreLlmTriedHash) {
            prof.loreLlmTriedHash = loreLlmTriedHash;
            changed = true;
        } else if (!loreLlmTriedHash && prof.loreLlmTriedHash) {
            delete prof.loreLlmTriedHash;
            changed = true;
        }
    }
    if (Array.isArray(loreStages)) {
        const nextStages = normalizeLoreStages(loreStages);
        const prevSig = JSON.stringify(prof.loreStages || []);
        const nextSig = JSON.stringify(nextStages);
        if (prevSig !== nextSig) {
            if (nextStages.length) prof.loreStages = nextStages;
            else delete prof.loreStages;
            changed = true;
        }
        const activeHit = (typeof activeLoreStageId === 'string' && activeLoreStageId
            ? nextStages.find(s => s.id === activeLoreStageId && s.unlocked)
            : null) || nextStages.findLast(s => s.unlocked) || null;
        const nextActiveId = activeHit?.id || '';
        if ((prof.activeLoreStageId || '') !== nextActiveId) {
            if (nextActiveId) prof.activeLoreStageId = nextActiveId;
            else delete prof.activeLoreStageId;
            changed = true;
        }
    } else if (typeof activeLoreStageId === 'string' && activeLoreStageId !== (prof.activeLoreStageId || '')) {
        if (activeLoreStageId) prof.activeLoreStageId = activeLoreStageId;
        else delete prof.activeLoreStageId;
        changed = true;
    }
    if (Number.isInteger(loreStageEvalFloor) && loreStageEvalFloor >= 0 && prof.loreStageEvalFloor !== loreStageEvalFloor) {
        prof.loreStageEvalFloor = loreStageEvalFloor;
        changed = true;
    }

    const unlocked = Array.isArray(options.unlockFields)
        ? [...new Set(options.unlockFields.filter(k => PROFILE_FIELDS.includes(k)))]
        : [];
    if (unlocked.length) {
        let strippedManual = false;
        for (const key of unlocked) {
            if (!prof.allowUpdates?.includes(key)) {
                (prof.allowUpdates ??= []).push(key);
                changed = true;
            }
            if (prof.baselineSources?.[key] === 'manual') {
                delete prof.baselineSources[key];
                changed = true;
            }
        }
        const stripKey = rev => {
            if (rev.source !== 'manual') return true;
            let hit = false;
            for (const key of unlocked) {
                if (hasOwn(rev.prev, key)) { delete rev.prev[key]; hit = true; }
                if (hasOwn(rev.next, key)) { delete rev.next[key]; hit = true; }
                if (rev.proofs && hasOwn(rev.proofs, key)) { delete rev.proofs[key]; hit = true; }
            }
            if (hit) strippedManual = true;
            return Object.keys(rev.prev || {}).length || Object.keys(rev.next || {}).length || rev.loreSeeded || rev.abilityOps?.length;
        };
        prof.revisions = prof.revisions.filter(stripKey);
        if (strippedManual) {
            const { values, rebased } = computeProfileStateFromRevisions(prof, prof.revisions, { rebase: true });
            for (const key of unlocked) prof[key] = values[key] ?? '';
            prof.revisions = rebased;
            prof.updatedAtMsg = rebased.at(-1)?.floor ?? null;
            changed = true;
        }
        if (changed) {
            const structured = graph.getStructuredNpcProfile?.(resolved);
            if (structured?.fields) {
                for (const key of unlocked) {
                    if (Object.hasOwn(structured.fields, key)) prof[key] = structured.fields[key];
                }
            }
        }
    }

    const underlayKeys = Object.keys(underlayFields);
    if (underlayKeys.length) changed = true;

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
                    if (rev.proofs) delete rev.proofs[key];
                }
                return Object.keys(rev.prev || {}).length || Object.keys(rev.next || {}).length || rev.loreSeeded || rev.abilityOps?.length;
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
        let loreSeededStamped = false;
        if (underlayKeys.length) {
            // Insert L0 static lore baseline underneath existing story revisions so
            // innate worldbook attributes coexist cleanly with later dynamic changes.
            let insertIdx = prof.revisions.findIndex(r =>
                r.source === 'story' && underlayKeys.some(k => hasOwn(r.prev, k) || hasOwn(r.next, k))
            );
            const underlayFloor = insertIdx >= 0
                ? prof.revisions[insertIdx].floor
                : (Number.isInteger(floor) && floor >= 0 ? floor : 0);
            if (insertIdx < 0) {
                insertIdx = prof.revisions.findIndex(r => r.floor >= underlayFloor);
                if (insertIdx < 0) insertIdx = prof.revisions.length;
            }
            const existingBase = insertIdx > 0 ? prof.revisions[insertIdx - 1] : null;
            if (existingBase && existingBase.source === 'lorebook' && !existingBase.stageId && !existingBase.originEvent && existingBase.floor === underlayFloor) {
                for (const k of underlayKeys) {
                    if (!hasOwn(existingBase.prev, k)) existingBase.prev[k] = '';
                    (existingBase.next ??= {})[k] = underlayFields[k];
                }
                if (loreSeededApplied) { existingBase.loreSeeded = true; loreSeededStamped = true; }
            } else {
                prof.revisions.splice(insertIdx, 0, {
                    floor: underlayFloor,
                    prev: Object.fromEntries(underlayKeys.map(k => [k, ''])),
                    next: { ...underlayFields },
                    source: 'lorebook',
                    ...(loreSeededApplied ? { loreSeeded: true } : {})
                });
                if (loreSeededApplied) loreSeededStamped = true;
            }
            const { values, rebased } = computeProfileStateFromRevisions(prof, prof.revisions, { rebase: true });
            Object.assign(prof, values, { revisions: rebased });
        }
        if (Number.isInteger(floor) && floor >= 0 && (source !== 'manual' || dated)) {
            prof.updatedAtMsg = Number.isInteger(prof.updatedAtMsg) ? Math.max(prof.updatedAtMsg, floor) : floor;
            const needSeedFlag = loreSeededApplied && !loreSeededStamped;
            if (dated && (touched.length || needSeedFlag || abilityOps.length)) {
                // Do not coalesce across a manual edit, a different source, or a different stage on the same floor.
                const latest = prof.revisions.findLast(r => r.floor === floor);
                const evidence = source === 'story' || (source==='lorebook' && (originEvent || cleanStageId)) ? profileProofs(options.proofs,nextChanged) : {};
                // A same-floor promotion after a job introduction is a separate
                // dated change. Other fields may still share the same revision.
                const separate = touched.some(key=>latest?.proofs?.[key] ||
                    (evidence.proofs?.[key] && hasOwn(latest?.next,key)));
                const sameFloor = !separate && source !== 'manual' && latest?.source === source &&
                    (latest.originEvent??null)===originEvent &&
                    (latest.stageId || '') === cleanStageId ? latest : null;
                if (sameFloor) {
                    for (const [k, v] of Object.entries(prevChanged)) {
                        if (!hasOwn(sameFloor.prev, k)) sameFloor.prev[k] = v;
                    }
                    if (!sameFloor.next) sameFloor.next = {};
                    for (const [k, v] of Object.entries(nextChanged)) {
                        sameFloor.next[k] = v;
                    }
                    if (evidence.proofs) Object.assign(sameFloor.proofs ??= {},evidence.proofs);
                    if (abilityOps.length) (sameFloor.abilityOps ??= []).push(...abilityOps);
                    if (needSeedFlag) sameFloor.loreSeeded = true;
                } else {
                    prof.revisions.push({
                        floor,
                        prev: prevChanged,
                        next: nextChanged,
                        ...evidence,
                        source,
                        ...(originEvent && {originEvent}),
                        ...(cleanStageId && {stageId: cleanStageId}),
                        ...(cleanStageLabel && {stageLabel: cleanStageLabel}),
                        ...(cleanStageOrder !== null && {stageOrder: cleanStageOrder}),
                        ...(abilityOps.length && {abilityOps}),
                        ...(needSeedFlag ? { loreSeeded: true } : {})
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
    if (abilityOps.length) refreshSkills(npc);
    const addedAbilities=(npc.abilities || []).filter(n=>!oldSkills.includes(n));
    return { changed, npcId: resolved, addedAbilities, profile: graph.getNpcProfile(resolved),
        ...(preservedFields.length && { preservedFields }) };
}

// No grants are created by this projection. Only literal, current,
// unambiguous observations may supplement the optional profile patch.
export function projectProfileChanges(graph, facts, floor, prose, explicit = [], originEvent = null) {
    if (!Number.isInteger(floor) || floor<0 || !prose || !Array.isArray(facts)) return 0;
    let count = 0;
    let addedEvidence=false;
    const projected={role:'role',identity:'identity',affiliation:'affiliation',appearance:'appearance',health:'health',status:'status'};
    const seen=new Map();
    for(const fact of facts) {
        if (!fact?.content || fact.isSecret || fact.sourceDeleted || fact.isFalseRumor || fact.inferenceTarget || fact.subtle) continue;
        const literal=String(fact.quote || (prose.includes(fact.content) ? fact.content:fact.anchor||'')).trim();
        const at=prose.indexOf(literal);
        if (at<0 || prose.indexOf(literal,at+1)!==-1 || literal.length>200) continue;
        const start=Math.max(...['。','！','？','\n'].map(s=>prose.lastIndexOf(s,at-1)))+1;
        const line=prose.slice(start,at+literal.length).replace(/^[”’」』"'）)]+\s*/u,'');
        if (uncertainRoleEvidence(line)) continue;
        const stored=graph.facts.get(fact.id);
        const claim=sheetEvidence(graph,stored||{...fact,messageId:floor},literal,prose);
        if (stored && claim && stored.messageId===floor && stored.sheetProof!==literal) {
            stored.sheetProof=literal;
            addedEvidence=true;
        }
        const owners=[...graph.npcs.values()].filter(n=>n.name?.length>=2 && literal.includes(n.name));
        let owner=owners.length===1 ? owners[0] : null;
        let subjectLabel=owner?.name || '';
        if (!owner && !owners.length && /你(?!们)/u.test(literal)) {
            const pid=graph.personaIdAtFloor?.(floor) || graph.activePersonaId;
            const pNpc=pid ? graph.npcs.get(pid) : null;
            if (pNpc) { owner=pNpc; subjectLabel='你'; }
        }
        if (!owner) continue;
        const id=owner.id;
        if (graph.excludedNpcs.has(id)) continue;
        const {patch,proofs}=seen.get(id)||{patch:{},proofs:{}};
        const set=(k,v)=>{
            patch[k]=v;
            proofs[k]={quote:literal,...(stored && {factId:stored.id})};
        };
        const attr=claim?.id===id && projected[claim.field];
        if (claim?.ended && attr==='role') {
            const current=patch.role??graph.getNpcProfileAtFloor(id,floor).role;
            if (current!==claim.value) continue;
            // Leaving an appointment does not erase an established occupation.
            const prior=graph.getNpcProfileHistory(id).changes.find(r=>r.key==='role' && r.floor<=floor &&
                r.value!==current && sheetSlot('role',r.value,r.quote)==='role');
            set('role',prior?.value||null);
        } else if (attr && !claim?.ended && !claim?.removed && claim.value.length<=100 && (claim.field!=='health' || !claim.detail)) {
            set(attr,claim.value);
        }
        const labelAt=subjectLabel==='你' ? literal.search(/你(?!们)/u) : literal.indexOf(subjectLabel);
        const after=labelAt>=0 ? literal.slice(labelAt+subjectLabel.length) : '';
        const injury=after.match(/^(?:的)?((?:左|右)?(?:手臂|大臂|小臂|肩膀|大腿|小腿|手腕|手掌|脚踝|肋骨|锁骨|后背|腹部|腰部|胸口|额头|头部|颈部|脖颈|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|胸|背|腹|腰|头|颈|伤口|伤势))(?:的)?(?:骨折|伤口|伤势|毒伤|外伤|内伤)?(?:现已|已经|终于|完全|彻底|已|正在|仍在|都){0,3}(痊愈|康复|愈合|消肿|结痂|退烧|解毒|骨折|扭伤|受伤|脱臼|中刀|中枪|中箭|划伤|割伤|刺伤|擦伤|挫伤|拉伤|烧伤|烫伤|重伤|轻伤|负伤|出血|流血|中毒|发烧|高烧|缠着绷带|包扎|缝合|好转|恢复中)(?:了)?[。！,， ]?$/u);
        const holisticHealth=!injury && after.match(/^(?:现已|已经|终于|完全|彻底|已|正在|突然)?(中毒|解毒|发烧|高烧|退烧|重伤|轻伤|负伤|内伤|痊愈|康复)(?:了)?[。！,， ]?$/u);
        if ((injury || holisticHealth) && (!fact.state || claim?.id===id) && !/未|没|不|基本|险些|差点|似乎|可能/.test(after)) {
            const part=injury ? injury[1] : '';
            const change=injury ? injury[2] : holisticHealth[1];
            const profile=graph.getNpcProfileAtFloor(id,floor);
            // Migrate only recognized, automatic injury phrases when an
            // old save first gets a new injury. Preserve the raw old revision.
            const previous=(profile.manualFloors?.status ?? -Infinity) >= floor ? '' :
                profile.status.split(/[；;]/u).filter(injuryPart).join('；');
            const old=patch.health || profile.health || previous;
            const healed=/痊愈|康复|愈合|退烧|解毒|消肿/.test(change);
            const next=part + (healed && !change.startsWith('已') ? '已' : '') + change;
            const items=old.split(/[；;，,]/u).map(v=>v.trim()).filter(Boolean);
            const healthStateRe=/骨折|扭伤|受伤|脱臼|中刀|中枪|中箭|划伤|割伤|刺伤|擦伤|挫伤|拉伤|烧伤|烫伤|重伤|轻伤|负伤|内伤|出血|流血|中毒|解毒|发烧|高烧|退烧|缠着绷带|包扎|缝合|好转|恢复中|痊愈|康复|愈合|消肿|结痂/;
            const n=part
                ? items.findIndex(x=>x.startsWith(part) && healthStateRe.test(x))
                : items.findIndex(x=>/(中毒|解毒)/.test(change) ? /中毒|解毒/.test(x) : /(发烧|高烧|退烧)/.test(change) ? /发烧|高烧|退烧/.test(x) : x===next);
            if (n>=0) items[n]=next;
            else items.push(next);
            if (items.join('；').length<=160) set('health',items.join('；'));
        }
        if (Object.keys(patch).length) seen.set(id,{patch,proofs});
    }
    if (addedEvidence) graph.graphVersion++;
    for(const [id,{patch,proofs}] of seen) {
        for(const row of explicit) if (row && graph.resolveNpcId(row.npc||row.npcId||row.name||'')===id) {
            for(const k of Object.keys(patch)) if(row[k]!=null && row[k]!=='') delete patch[k];
        }
        if(Object.keys(patch).length && graph.updateNpcProfile(id,patch,{floor,source:'story',originEvent,proofs}).changed) count++;
    }
    return count;
}

function recomputeActiveLoreStageId(prof) {
    if (!prof || !Array.isArray(prof.loreStages) || !prof.loreStages.length) {
        if (prof) delete prof.activeLoreStageId;
        return '';
    }
    const active = prof.loreStages.findLast(s => s && s.unlocked) || null;
    if (active) prof.activeLoreStageId = active.id;
    else delete prof.activeLoreStageId;
    return active?.id || '';
}

function lockStageEntry(st) {
    return {
        id: st.id,
        order: st.order,
        label: st.label,
        ...(st.isInitial ? { isInitial: true } : {}),
        ...(st.trigger ? { trigger: st.trigger } : {}),
        ...(st.summaryHash ? { summaryHash: st.summaryHash } : {}),
        unlocked: false
    };
}

export function syncNpcLoreStages(graph, npcId, catalog = []) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    if (!npc) return { changed: false, loreStages: [] };
    if (!npc.profile || typeof npc.profile !== 'object') npc.profile = emptyNpcProfile();
    const prof = npc.profile;
    const prevStages = Array.isArray(prof.loreStages) ? prof.loreStages : [];
    const incoming = Array.isArray(catalog) ? catalog : [];
    if (!incoming.length) {
        if (!prevStages.length) return { changed: false, loreStages: [] };
        delete prof.loreStages;
        delete prof.activeLoreStageId;
        graph.graphVersion++;
        return { changed: true, loreStages: [] };
    }
    const nextStages = incoming.map(item => {
        const prev = prevStages.find(p => p.id === item.id)
            || prevStages.find(p => p.order === item.order && p.label === item.label)
            || (item.order === 1 ? prevStages.find(p => p.order === 1) : null);
        const isInit = Boolean(item.isInitial || item.order === 1);
        const unlocked = prev ? Boolean(prev.unlocked) : isInit;
        return {
            id: item.id,
            order: item.order,
            label: item.label,
            ...(isInit ? { isInitial: true } : {}),
            ...(item.trigger ? { trigger: item.trigger } : {}),
            ...(item.summaryHash ? { summaryHash: item.summaryHash } : {}),
            unlocked,
            ...(unlocked && Number.isInteger(prev?.unlockedFloor) ? { unlockedFloor: prev.unlockedFloor } : {}),
            ...(unlocked ? { unlockedBy: prev?.unlockedBy || (isInit ? 'initial' : 'worldbook') } : {}),
            ...(unlocked && prev?.reason ? { reason: prev.reason } : {}),
            ...(unlocked && prev?.originEvent ? { originEvent: prev.originEvent } : {}),
            ...(unlocked && prev?.fields ? { fields: { ...prev.fields } } : {})
        };
    });
    const normalized = normalizeLoreStages(nextStages);
    const prevSig = JSON.stringify(prevStages);
    const nextSig = JSON.stringify(normalized);
    if (prevSig === nextSig) return { changed: false, loreStages: normalized };
    if (normalized.length) prof.loreStages = normalized;
    else delete prof.loreStages;
    recomputeActiveLoreStageId(prof);
    graph.graphVersion++;
    return { changed: true, loreStages: normalized };
}

export function retractLoreStagesAbove(graph, npcId, maxOrder = 1) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    if (!npc) return { changed: false, retractedCount: 0 };
    const prof = npc.profile || null;
    const targetOrder = Number.isInteger(maxOrder) && maxOrder >= 1 ? maxOrder : 1;
    let changed = false;
    let retractedCount = 0;
    const stagesToLock = new Set();
    if (prof && Array.isArray(prof.loreStages) && prof.loreStages.length) {
        prof.loreStages = prof.loreStages.map(st => {
            if (st.order > targetOrder) {
                stagesToLock.add(st.id);
                if (st.unlocked) {
                    changed = true;
                    retractedCount++;
                }
                return lockStageEntry(st);
            }
            return st;
        });
    }
    const matchesRev = r => r?.source === 'lorebook' && (
        (Number.isInteger(r.stageOrder) && r.stageOrder > targetOrder) ||
        (r.stageId && stagesToLock.has(r.stageId))
    );
    if (prof && Array.isArray(prof.revisions) && prof.revisions.some(matchesRev)) {
        const keep = prof.revisions.filter(r => !matchesRev(r));
        const { values, rebased } = computeProfileStateFromRevisions(prof, keep, { rebase: true });
        Object.assign(prof, values, {
            revisions: rebased,
            updatedAtMsg: rebased.at(-1)?.floor ?? null,
            source: rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || ''
        });
        refreshSkills(npc);
        changed = true;
    }
    const retractRelMap = (ownerNpc, targetFilter = null) => {
        if (!ownerNpc?.relations || typeof ownerNpc.relations !== 'object') return;
        for (const [target, rel] of Object.entries(ownerNpc.relations)) {
            if (targetFilter && target !== targetFilter) continue;
            if (!Array.isArray(rel?.revisions) || !rel.revisions.some(matchesRev)) continue;
            const nextRel = rebaseRelation(rel, r => !matchesRev(r));
            if (nextRel) ownerNpc.relations[target] = nextRel;
            else delete ownerNpc.relations[target];
            changed = true;
        }
    };
    retractRelMap(npc);
    for (const [otherId, otherNpc] of graph.npcs || []) {
        if (otherId === resolved) continue;
        retractRelMap(otherNpc, resolved);
    }
    if (changed) {
        if (prof) recomputeActiveLoreStageId(prof);
        graph.graphVersion++;
    }
    return { changed, retractedCount };
}

function rollbackStagesByCondition(prof, removedRevs, survivingRevs, matchesFloor) {
    if (!prof || !Array.isArray(prof.loreStages) || !prof.loreStages.length) return;
    const removedStageIds = new Set(removedRevs.map(r => r?.stageId).filter(Boolean));
    const removedEvents = new Set(removedRevs.map(r => r?.originEvent).filter(Boolean));
    const survivingStageIds = new Set(survivingRevs.map(r => r?.stageId).filter(Boolean));
    let dirty = false;
    prof.loreStages = prof.loreStages.map(st => {
        if (!st?.unlocked || st.isInitial || st.order <= 1) return st;
        const hitFloor = Number.isInteger(st.unlockedFloor) && matchesFloor(st.unlockedFloor);
        const hitStage = removedStageIds.has(st.id) && !survivingStageIds.has(st.id);
        const hitEvent = st.originEvent && removedEvents.has(st.originEvent);
        if (hitFloor || hitStage || hitEvent) {
            dirty = true;
            return lockStageEntry(st);
        }
        return st;
    });
    if (dirty) recomputeActiveLoreStageId(prof);
}

export function recordSelfTitleUsage(graph, npcId, rawTerm, {
    floor = null,
    source = 'story',
    explicit = false,
    rename = false,
    promote = false,
    originEvent = null,
    evidence = ''
} = {}) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    if (!resolved || !npc) return { changed: false, primaryChanged: false, primary: '', variants: [], usage: null };
    if (source !== 'manual' && (graph.isNpcArchived?.(resolved) || graph.findExcludedNpc?.(resolved))) {
        return { changed: false, primaryChanged: false, primary: '', variants: [], usage: null };
    }
    const cleanTerm = sanitizeSelfTitle(rawTerm);
    const effFloor = Number.isInteger(floor) && floor >= 0 ? floor : (source === 'manual' ? -1 : null);
    if (!cleanTerm || effFloor === null) {
        return { changed: false, primaryChanged: false, primary: sanitizeSelfTitle(npc.profile?.selfTitle), variants: [], usage: null };
    }
    if (!npc.profile || typeof npc.profile !== 'object') npc.profile = emptyNpcProfile();
    const prof = npc.profile;
    if (source !== 'manual') {
        const manFloor = latestManualFloor(prof, 'selfTitle');
        if (manFloor !== null && effFloor <= manFloor) {
            return { changed: false, primaryChanged: false, primary: sanitizeSelfTitle(prof.selfTitle), variants: [], usage: null };
        }
    }
    const liveOrigin = originEvent && graph.events?.has?.(originEvent) ? originEvent : null;
    const baseLog = seedLegacySelfTitleLog(prof);
    const prevSig = JSON.stringify(normalizeUsageLog(prof.selfTitleLog, sanitizeSelfTitle));
    const appended = appendUsageEntry(baseLog, {
        term: cleanTerm,
        floor: effFloor,
        source,
        ...(explicit && { explicit: true }),
        ...(rename && { rename: true }),
        ...(source === 'manual' && promote && { promote: true }),
        ...(liveOrigin ? { originEvent: liveOrigin } : {}),
        ...(evidence ? { evidence } : {})
    }, sanitizeSelfTitle);
    const nextLog = appended.log;
    const logChanged = JSON.stringify(nextLog) !== prevSig;
    const usage = computeAddressUsage(nextLog, {
        asOfFloor: effFloor >= 0 ? effFloor : Infinity,
        sanitizeTerm: sanitizeSelfTitle
    });
    const currentAtFloor = sanitizeSelfTitle(
        effFloor >= 0 ? graph.getNpcProfileAtFloor?.(resolved, effFloor)?.selfTitle : prof.selfTitle
    );

    if (nextLog.length) prof.selfTitleLog = nextLog;
    else delete prof.selfTitleLog;

    if (usage.primary && usage.primary !== currentAtFloor) {
        const res = updateNpcProfile(graph, resolved, { selfTitle: usage.primary }, {
            floor: effFloor >= 0 ? effFloor : null,
            source,
            recordRevision: effFloor >= 0,
            allowAbilities: false,
            fromUsageSync: true,
            promote,
            originEvent: liveOrigin,
            ...(evidence ? { proofs: { selfTitle: { quote: evidence } } } : {})
        });
        return {
            changed: Boolean(res?.changed || logChanged),
            primaryChanged: Boolean(res?.changed),
            primary: usage.primary,
            variants: usage.variants,
            usage
        };
    }
    if (logChanged) {
        graph.graphVersion++;
        return { changed: true, primaryChanged: false, primary: usage.primary || currentAtFloor, variants: usage.variants, usage };
    }
    return { changed: false, primaryChanged: false, primary: usage.primary || currentAtFloor, variants: usage.variants, usage };
}

export function removeSelfTitleVariant(graph, npcId, rawTerm) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = resolved ? graph.npcs.get(resolved) : null;
    const prof = npc?.profile;
    if (!resolved || !prof || !Array.isArray(prof.selfTitleLog) || !prof.selfTitleLog.length) {
        return { changed: false };
    }
    const cleanTerm = sanitizeSelfTitle(rawTerm) || String(rawTerm || '').trim();
    if (!cleanTerm || cleanTerm.toLowerCase() === sanitizeSelfTitle(prof.selfTitle).toLowerCase()) {
        return { changed: false };
    }
    const { changed, log } = removeTermFromUsageLog(prof.selfTitleLog, cleanTerm, sanitizeSelfTitle);
    if (!changed) return { changed: false };
    if (log.length) prof.selfTitleLog = log;
    else delete prof.selfTitleLog;
    graph.graphVersion++;
    return { changed: true, npcId: resolved };
}

function rebaseSelfTitleLog(prof, keepFn, shiftAfter = Infinity) {
    if (!prof || !Array.isArray(prof.selfTitleLog) || !prof.selfTitleLog.length) return false;
    const prevSig = JSON.stringify(prof.selfTitleLog);
    const next = rebaseUsageLog(prof.selfTitleLog, keepFn, shiftAfter, sanitizeSelfTitle);
    if (JSON.stringify(next) === prevSig) return false;
    if (next.length) prof.selfTitleLog = next;
    else delete prof.selfTitleLog;
    return true;
}

// A retired raw backfill can share its floor with a manual edit or a
// second source. Remove only its attributed changes and replay later edits.
export function retractProfileSources(graph, eventIds) {
    if (eventIds?.size) updateAliasSources(graph,(at,source)=>source && eventIds.has(source)?null:at);
    if (!eventIds?.size) return;
    graph._rebaseRelations(r=>!r.originEvent || !eventIds.has(r.originEvent));
    for (const npc of graph.npcs.values()) {
        if (rebaseSelfTitleLog(npc?.profile, e => !e.originEvent || !eventIds.has(e.originEvent))) {
            graph.graphVersion++;
        }
    }
    retractRevisions(graph,(_id,rev)=>rev.originEvent && eventIds.has(rev.originEvent));
}

// Revoke only the phase that used this action, not unrelated changes to
// this character, other actors or the independent static book baseline.
export function retractLoreStage(graph, fact, owner=null) {
    if (!fact?.eventId) return;
    const affected=(id,r)=>(!owner || id===owner) && r?.source==='lorebook' &&
        r.originEvent===fact.eventId && Object.values(r.proofs||{}).some(v=>v?.factId===fact.id);
    retractRevisions(graph,affected);
    for(const snap of graph.swipeBranches.get(fact.messageId)?.values() || []) {
        if(!snap.profileOps?.length || !snap.facts?.some(([fid,v])=>fid===fact.id && v.content===fact.content)) continue;
        snap.profileOps=snap.profileOps.filter(([id,r])=>!affected(id,r));
    }
}

function retractRevisions(graph, matches) {
    for (const [id,npc] of graph.npcs) {
        const prof=npc.profile;
        if (!prof?.revisions?.some(r=>matches(id,r))) continue;
        const removed = prof.revisions.filter(r => matches(id, r));
        const keep=prof.revisions.filter(r=>!matches(id,r));
        const {values,rebased}=computeProfileStateFromRevisions(prof,keep,{rebase:true});
        Object.assign(prof,values,{revisions:rebased,updatedAtMsg:rebased.at(-1)?.floor??null,
            source:rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || ''});
        rollbackStagesByCondition(prof, removed, rebased, () => false);
        refreshSkills(npc);
        graph.graphVersion++;
    }
}

function pruneSelfTitleCandidates(graph, mapFloor) {
    if (!(graph?._selfTitleCandidates instanceof Map) || !graph._selfTitleCandidates.size) return;
    for (const [key, floors] of [...graph._selfTitleCandidates.entries()]) {
        const next = new Set();
        for (const f of floors || []) {
            const mapped = mapFloor(f);
            if (Number.isInteger(mapped) && mapped >= 0) next.add(mapped);
        }
        if (next.size) graph._selfTitleCandidates.set(key, next);
        else graph._selfTitleCandidates.delete(key);
    }
}

export function rollbackProfileAtFloor(graph, floorIndex) {
    if (!Number.isInteger(floorIndex)) return;
    pruneSelfTitleCandidates(graph, at => at === floorIndex ? null : at);
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof) continue;
        if (prof.loreStageEvalFloor === floorIndex) delete prof.loreStageEvalFloor;
        rebaseSelfTitleLog(prof, e => e.floor !== floorIndex || e.source === 'lorebook');
        if (!Array.isArray(prof.revisions) || !prof.revisions.length) {
            rollbackStagesByCondition(prof, [], [], f => f === floorIndex);
            continue;
        }
        const removed = prof.revisions.filter(r => r.floor === floorIndex);
        if (!removed.length) {
            rollbackStagesByCondition(prof, [], prof.revisions, f => f === floorIndex);
            continue;
        }
        const surviving = prof.revisions.filter(r => r.floor !== floorIndex);
        const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
        for (const k of PROFILE_FIELDS) prof[k] = values[k];
        prof.revisions = rebased;
        refreshSkills(npc);
        if (removed.some(r=>r.abilityOps)) {
            prof.loreEntryHash='';
            delete prof.loreLlmTriedHash;
        }
        prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
        prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
        rollbackStagesByCondition(prof, removed, rebased, f => f === floorIndex);
        if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
            prof.loreSeeded = false;
            prof.loreEntryHash = '';
            delete prof.loreLlmTriedHash;
            prof.loreStatus='waiting';
        }
    }
}

export function rollbackProfileFromFloor(graph, minFloor) {
    if (!Number.isInteger(minFloor)) return;
    pruneSelfTitleCandidates(graph, at => at >= minFloor ? null : at);
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof) continue;
        if (Number.isInteger(prof.loreStageEvalFloor) && prof.loreStageEvalFloor >= minFloor) {
            delete prof.loreStageEvalFloor;
        }
        rebaseSelfTitleLog(prof, e => e.floor < minFloor || (minFloor > 0 && e.source === 'lorebook'));
        if (!Array.isArray(prof.revisions) || !prof.revisions.length) {
            rollbackStagesByCondition(prof, [], [], f => f >= minFloor);
            continue;
        }
        const removed = prof.revisions.filter(r => r.floor >= minFloor);
        if (!removed.length) {
            rollbackStagesByCondition(prof, [], prof.revisions, f => f >= minFloor);
            continue;
        }
        const surviving = prof.revisions.filter(r => r.floor < minFloor);
        const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
        for (const k of PROFILE_FIELDS) prof[k] = values[k];
        prof.revisions = rebased;
        refreshSkills(npc);
        if (removed.some(r=>r.abilityOps)) {
            prof.loreEntryHash='';
            delete prof.loreLlmTriedHash;
        }
        prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
        prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
        rollbackStagesByCondition(prof, removed, rebased, f => f >= minFloor);
        if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
            prof.loreSeeded = false;
            prof.loreEntryHash = '';
            delete prof.loreLlmTriedHash;
            prof.loreStatus='waiting';
        }
    }
}

export function shiftProfileRevisionsAfterDelete(graph, deletedIndex) {
    if (!Number.isInteger(deletedIndex)) return;
    pruneSelfTitleCandidates(graph, at => at === deletedIndex ? null : (at > deletedIndex ? at - 1 : at));
    for (const npc of graph.npcs.values()) {
        const prof = npc?.profile;
        if (!prof) continue;
        rebaseSelfTitleLog(prof, e => e.floor !== deletedIndex || e.source === 'lorebook', deletedIndex);
        if (Array.isArray(prof.revisions) && prof.revisions.length) {
            prof.revisions = prof.revisions
                .filter(r => r.floor !== deletedIndex)
                .map(r => ({ ...r, floor: r.floor > deletedIndex ? r.floor - 1 : r.floor }));
            refreshSkills(npc);
        }
        if (Array.isArray(prof.loreStages) && prof.loreStages.length) {
            let dirty = false;
            prof.loreStages = prof.loreStages.map(st => {
                if (!st?.unlocked || !Number.isInteger(st.unlockedFloor)) return st;
                if (st.unlockedFloor === deletedIndex) {
                    dirty = true;
                    return lockStageEntry(st);
                }
                if (st.unlockedFloor > deletedIndex) {
                    return { ...st, unlockedFloor: st.unlockedFloor - 1 };
                }
                return st;
            });
            if (dirty) recomputeActiveLoreStageId(prof);
        }
        if (Number.isInteger(prof.loreStageEvalFloor)) {
            if (prof.loreStageEvalFloor === deletedIndex) delete prof.loreStageEvalFloor;
            else if (prof.loreStageEvalFloor > deletedIndex) prof.loreStageEvalFloor -= 1;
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
export function needsPersonaProse() {
    return false;
}

export function restoreRoleSources(graph, ctx) {
    if (!Array.isArray(ctx?.chat) || graph._roleSources===graph.facts) return;
    graph._roleSources=graph.facts;
    if (graph._checkLegacyRoles) repairStateLinks(graph);
    graph._checkLegacyRoles=false;
    graph.factsByStateKey=new Map();
    for (const f of graph.facts.values()) {
        if (f.state) graph._indexFactState(f);
    }
}
