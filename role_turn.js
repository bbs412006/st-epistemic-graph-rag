// Role ownership and quote checks live together. Applying a role change can
// never award knowledge, enable a private viewpoint or modify the host card.
import {explicitUserAttitude} from './persona_link.js';
import {stripPrivatePanels} from './transam_bridge.js';
import { floorStamp, rowData } from './floor_source.js';
import {EXPLICIT_RENAME_CUE_RE, relationLabels, relationSentences, verifyRelationClaimDetailed} from './relation_evidence.js';
import {auditWrite} from './write_audit.js';

const label=value=>typeof value==='string'?value.trim():'';
export const RELATION_REVIEW_VERSION = 'v1';

const REL_STAMP_QUOTED_RE = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)/gu;

export function computeRelationReviewStamp(row, rosterIds = []) {
    if (!row) return '';
    const roster = [...new Set((Array.isArray(rosterIds) ? rosterIds : []).map(label).filter(Boolean))].sort();
    return floorStamp({ mes: JSON.stringify([RELATION_REVIEW_VERSION, floorStamp(row), row.swipe_id ?? 0, roster]) });
}

export function floorRelationStamp(graph, event, row, prose = '') {
    if (!graph || !event || !row) return '';
    const floor = event.messageId;
    const roster = new Set();
    for (const rawId of [...(event.participants || []), ...(event.earlierParticipants || [])]) {
        const resolved = graph.resolvePersonaId?.(rawId, floor) || graph.resolveNpcId?.(rawId, { floor });
        if (resolved && graph.npcs.has(resolved) && !graph.isNpcArchived?.(resolved) && !graph.findExcludedNpc?.(resolved)) {
            roster.add(resolved);
        }
    }
    const protagId = graph.personaIdAtFloor?.(floor);
    const cleanProse = typeof prose === 'string' ? prose : '';
    const narrProse = cleanProse ? cleanProse.replace(REL_STAMP_QUOTED_RE, ' ') : '';
    for (const [id, npc] of graph.npcs) {
        if (roster.has(id) || !npc?.name || npc.name.length < 2) continue;
        if (graph.isNpcArchived?.(id) || graph.findExcludedNpc?.(id)) continue;
        const names = [npc.name, ...(graph.getUniqueAliasesForNpc?.(id) || [])].filter(n => n && n.length >= 2);
        if (cleanProse && names.some(n => cleanProse.includes(n))) roster.add(id);
        else if (id === protagId && narrProse && /你(?!们)|我(?!们)/u.test(narrProse)) roster.add(id);
    }
    return computeRelationReviewStamp(row, [...roster]);
}

// A referenced cause must be visible to this owner, in their own account
// of the event. A known fact about an unrelated person is not sufficient.
function relatedFact(graph,from,targets,fact,floor) {
    if (!fact || fact.authorOriginalContent || fact.evidenceIssue || fact.sourceDeleted) return false;
    const edge=graph._evidenceAt(from,fact.id,floor);
    if (!edge || edge.forgotten || edge.confidence===0) return false;
    const visible=edge.distortedContent || fact.content;
    return targets.some(name=>visible.includes(name));
}

function exactBasis(graph,originEvent,floor,evidence) {
    if (!originEvent) return null;
    let hit;
    for (const id of graph.factsByFloor.get(floor) || []) {
        const f=graph.facts.get(id);
        if (f?.eventId!==originEvent || (f.authorOriginalContent || f.content)!==evidence) continue;
        if (hit) return null;
        hit=f;
    }
    return hit;
}

// A relation is an observation by one named person, not global truth. No
// registration, grant or automatic mirror edge is permitted on this path.
export function applyNpcRelations(graph, {
    relations, floor, prose, contextNpcs=[], originEvent, idMap, localIds, skip=()=>false, audit=null
}) {
    if (!Array.isArray(relations) || !relations.length || !Array.isArray(contextNpcs) || !prose || !Number.isInteger(floor) || floor<0) return 0;
    const scene=originEvent && graph.events.get(originEvent);
    if (originEvent && (!scene || scene.messageId!==floor || scene.backfill?.book || scene.sourceDeleted ||
        graph.isEventSourceDeleted(scene))) return 0;
    const lines=relationSentences(prose);
    const context={contextNpcs};
    const roster=new Set(contextNpcs.filter(label).map(name=>graph.resolvePersonaId(name,floor) || graph.resolveNpcId(name,context)));
    const allNpcNames = [...graph.npcs.values()].map(n => n?.name || n?.id).filter(Boolean);
    let count=0;
    for (const row of relations) {
        const sender=label(row?.from ?? row?.npc ?? row?.npcId), target=label(row?.to ?? row?.target);
        if (!sender || !target || skip(sender) || skip(target)) continue;
        const from=graph.resolvePersonaId(sender,floor) || graph.resolveNpcId(sender,context);
        const to=graph.resolvePersonaId(target,floor) || graph.resolveNpcId(target,context);
        if (from===to || !graph.npcs.has(from) || !roster.has(from) || !graph.npcs.has(to)) {
            if (audit) auditWrite(audit, graph, floor, { npcId: `${sender}→${target}` }, '关系核验', '未写入',
                from===to ? '主体与目标相同' : !roster.has(from) ? '持有态度方本场未在场' : '关系双方尚未入图', true, { local: true });
            continue;
        }
        if (scene?.participants?.length && !scene.participants.includes(from) && !scene.earlierParticipants?.includes(from)) {
            if (audit) auditWrite(audit, graph, floor, { npcId: `${from}→${to}` }, '关系核验', '未写入', '持有态度方不在当前场景', true, { local: true });
            continue;
        }
        const targets=relationLabels(graph,to);
        const owners=relationLabels(graph,from);
        const raw=String(row.factId ?? row.evidenceFactId ?? '').trim();
        let cause;
        if (raw) {
            const id=localIds?.get(raw) ?? raw;
            if (localIds && !localIds.has(raw) && idMap?.has(raw)) continue;
            cause=graph.resolveFactRef(idMap?.get(id) ?? id);
            if (!relatedFact(graph,from,targets,cause,floor)) {
                if (audit) auditWrite(audit, graph, floor, { factId: cause?.id || raw, npcId: `${from}→${to}` },
                    '关系核验', '未写入', '关联事实未被持有方获知或未涉及目标', true, { local: !cause });
                continue;
            }
        }
        const otherNpcNames = allNpcNames.filter(n => !owners.includes(n) && !targets.includes(n));
        const verdict = verifyRelationClaimDetailed(prose, lines, row, owners, targets, { cause, otherNpcNames });
        if (!verdict.ok || !verdict.changes?.length) {
            if (audit) auditWrite(audit, graph, floor, { factId: cause?.id || raw || undefined, npcId: `${from}→${to}` },
                '关系核验', '未写入', verdict.reason || '正文缺少有效关系依据', true, { local: !cause });
            continue;
        }
        let changed=false;
        let wrotePatch=null;
        for (const {patch,evidence} of verdict.changes) {
            const fact=cause || exactBasis(graph,originEvent,floor,evidence);
            if (fact) {
                if (!cause && !relatedFact(graph,from,targets,fact,floor)) continue;
                patch.evidenceFactId=fact.id;
                if (verdict.mode === 'natural' || fact.category === 'relation') {
                    patch.keyFactIds = [fact.id];
                }
            }
            let addrToRecord = '';
            if (patch.addressAs && typeof graph.recordAddressUsage === 'function') {
                addrToRecord = patch.addressAs;
                delete patch.addressAs;
            }
            if (Object.keys(patch).some(k => k !== 'evidenceFactId')) {
                const result=graph._writeRelation(from,to,patch,{source:'story',floor,evidence,originEvent});
                if (result.changed) {
                    changed=true;
                    wrotePatch = patch;
                }
            }
            if (addrToRecord) {
                const isRename = EXPLICIT_RENAME_CUE_RE.test(evidence || '');
                const addrRes = graph.recordAddressUsage(from, to, addrToRecord, {
                    floor,
                    source: 'story',
                    explicit: isRename,
                    rename: isRename,
                    evidence,
                    originEvent,
                    ...(patch.evidenceFactId ? { evidenceFactId: patch.evidenceFactId } : {})
                });
                if (addrRes?.primaryChanged) {
                    changed = true;
                    wrotePatch = wrotePatch || {
                        addressAs: addrRes.usage?.primary || addrToRecord,
                        ...(patch.evidenceFactId ? { evidenceFactId: patch.evidenceFactId } : {})
                    };
                }
            }
        }
        if (changed) {
            count++;
            if (audit && wrotePatch) {
                const tag = [wrotePatch.kind, wrotePatch.stance, wrotePatch.trust, wrotePatch.addressAs ? `称「${wrotePatch.addressAs}」` : ''].filter(Boolean).join('·') || '关系更新';
                auditWrite(audit, graph, floor, { factId: wrotePatch.evidenceFactId || undefined, npcId: `${from}→${to}` },
                    '关系更新', '已写入', `${tag}`, false, { local: !wrotePatch.evidenceFactId });
            }
        }
    }
    return count;
}

// Automatically attach verified category="relation" facts on this floor to
// existing relations between co-present/named parties so recall & chart stay anchored.
export function bindRelationTurnFacts(targetGraph, normalizedFacts, floor, originEvent) {
    if (!Array.isArray(normalizedFacts) || !normalizedFacts.length) return 0;
    let bound = 0;
    for (const f of normalizedFacts) {
        if (!f || f.category !== 'relation' || !f.id) continue;
        const fact = targetGraph.facts.get(f.id);
        if (!fact || fact.sourceDeleted || fact.evidenceIssue) continue;
        const holders = [];
        for (const [npcId] of targetGraph.npcs) {
            const edge = targetGraph._evidenceAt?.(npcId, fact.id, floor);
            if (edge && !edge.forgotten && edge.confidence !== 0 && ['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                holders.push(npcId);
            }
        }
        for (const from of holders) {
            const rels = targetGraph.getNpcRelationsAtFloor?.(from, floor) || {};
            for (const target of Object.keys(rels)) {
                if (target === from || !targetGraph.npcs.has(target)) continue;
                const labels = relationLabels(targetGraph, target);
                if (!labels.some(lbl => lbl && String(fact.content || '').includes(lbl))) continue;
                const res = targetGraph._writeRelation(from, target, { keyFactIds: [fact.id], evidenceFactId: fact.id }, {
                    source: 'story', floor, evidence: fact.content, originEvent
                });
                if (res.changed) bound++;
            }
        }
    }
    return bound;
}

export function applyTurnRoles(targetGraph,messageId,{
    payload,normalizedFacts,sourceText,turnEvidence,player,rawChat,deltaContext,isFilteredCardTitle=()=>false,parts,idMap,eventId,onNewNpc=null,onSeedNpc=null,audit=null
}) {
    const protagonistId=targetGraph.personaIdAtFloor?.(messageId);
    const protagonist=protagonistId ? targetGraph.npcs?.get(protagonistId) : null;
    const asPersona=name=>targetGraph.resolvePersonaId?.(name,messageId);
    const profileProse=sourceText ? turnEvidence(sourceText,messageId).prose : '';
    const acceptedProfiles=targetGraph.applyStoryProfiles({
        floor:messageId,prose:profileProse,roster:deltaContext,patches:payload.profilePatches,skip:isFilteredCardTitle,onNewNpc,onSeedNpc
    });
    let profileUpdatedCount=acceptedProfiles.length;
    if (normalizedFacts.length && targetGraph.projectProfileChanges && sourceText) {
        profileUpdatedCount += targetGraph.projectProfileChanges(normalizedFacts,messageId,
            profileProse,acceptedProfiles);
    }
    let relationUpdatedCount = 0;
    // The final scene owns the main receipt, earlier scenes own child
    // receipts. Several continuation parts may share the same scene.
    const main=targetGraph.events.get(eventId);
    const scenes=new Map();
    if (main?.segmentIds?.length) {
        for (const id of [...main.segmentIds,eventId]) scenes.set(targetGraph.events.get(id)?.segmentIndex,id);
    }
    let originEvent=eventId;
    const passages=parts?.length ? parts : [{payload,evidence:profileProse}];
    for (const [i,part] of passages.entries()) {
        if (scenes.has(i)) originEvent=scenes.get(i);
        const changes=part.payload?.relations;
        if (!Array.isArray(changes) || !changes.length) continue;
        const local=part.payload.present ?? part.payload.participants;
        relationUpdatedCount+=applyNpcRelations(targetGraph,{
            floor:messageId,prose:part.evidence ?? turnEvidence(part.prose || '', messageId).prose,
            relations:changes,contextNpcs:Array.isArray(local)?local:(parts?.length>1?[]:deltaContext),
            localIds:part.ids,idMap,originEvent,skip:isFilteredCardTitle,audit
        });
    }
    // User-message declarations remain an additional source for protagonist attitudes.
    const user=rawChat?.[messageId-1];
    if (protagonist && player?.userStamp && user?.is_user && Array.isArray(payload.relations)) {
        for (const rel of payload.relations) {
            const rawFrom=label(rel?.from ?? rel?.npc ?? rel?.npcId), rawTo=label(rel?.to ?? rel?.target);
            if (!rawFrom || !rawTo || isFilteredCardTitle(rawFrom) || isFilteredCardTitle(rawTo) ||
                asPersona(rawFrom)!==protagonistId || !targetGraph.npcs.has(targetGraph.resolveNpcId(rawTo))) continue;
            const patch=explicitUserAttitude(rel,rawTo,protagonist,stripPrivatePanels(rowData(user).text));
            if (patch && targetGraph.updateNpcRelation(protagonistId,rawTo,patch,{floor:messageId}).changed)
                relationUpdatedCount++;
        }
    }
    relationUpdatedCount += bindRelationTurnFacts(targetGraph, normalizedFacts, messageId, eventId);
    return {profileUpdatedCount,relationUpdatedCount,profileProse};
}
