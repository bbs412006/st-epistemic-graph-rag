// Role ownership and quote checks live together. Applying a role change can
// never award knowledge, enable a private viewpoint or modify the host card.
import {explicitUserAttitude} from './persona_link.js';
import {stripPrivatePanels} from './transam_bridge.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';
import { rowData } from './floor_source.js';
import {uncertainRoleEvidence} from './role_engine.js';

export function applyTurnRoles(targetGraph,messageId,{
    payload,normalizedFacts,sourceText,turnEvidence,player,rawChat,deltaContext,isFilteredCardTitle,
}) {
    const protagonistId=targetGraph.personaIdAtFloor?.(messageId);
    const protagonist=targetGraph.personas?.get(protagonistId);
    const asPersona=name=>targetGraph.resolvePersonaId?.(name,messageId);
    let profileUpdatedCount = 0;
    const rawProfilePatches = Array.isArray(payload.profilePatches)
        ? payload.profilePatches
        : (payload.profilePatches && typeof payload.profilePatches === 'object'
            ? Object.entries(payload.profilePatches).map(([npc, patch]) => ({ npc, ...(patch || {}) }))
            : []);
    const acceptedProfiles=[];
    const profileProse=sourceText && (normalizedFacts.length || rawProfilePatches.length)
        ? turnEvidence(sourceText,messageId).prose : '';
    if (rawProfilePatches.length && typeof targetGraph.updateNpcProfile === 'function') {
        for (const item of rawProfilePatches) {
            if (!item || typeof item !== 'object') continue;
            const rawOwner = String(item.npc || item.npcId || item.name || '').trim();
            if (!rawOwner || asPersona(rawOwner) || isFilteredCardTitle(rawOwner)) continue;
            const resolvedOwner = targetGraph.resolveNpcId(rawOwner, { contextNpcs: deltaContext });
            if (!targetGraph.npcs.has(resolvedOwner)) continue;
            if (item.quote!=null) {
                const quote=typeof item.quote==='string'?item.quote.trim():'';
                const owner=targetGraph.npcs.get(resolvedOwner);
                const span=quote?findQuoteSpan(profileProse,quote):null;
                const matched=span?.matched||'';
                if (!span || ![owner.name,rawOwner].some(name=>name&&includesQuote(matched,name)) ||
                    uncertainRoleEvidence(matched)) continue;
            }
            acceptedProfiles.push(item);
            const res = targetGraph.updateNpcProfile(resolvedOwner, item, {
                floor: messageId,
                source: 'story',
                recordRevision: true,
                allowAbilities: false
            });
            if (res?.changed) profileUpdatedCount++;
        }
    }
    if (normalizedFacts.length && targetGraph.projectProfileChanges && sourceText) {
        profileUpdatedCount += targetGraph.projectProfileChanges(normalizedFacts,messageId,
            profileProse,acceptedProfiles);
    }
    let relationUpdatedCount = 0;
    const rawRelations = Array.isArray(payload.relations) ? payload.relations : [];
    if (rawRelations.length && typeof targetGraph.updateNpcRelation === 'function') {
        for (const rel of rawRelations) {
            if (!rel || typeof rel !== 'object') continue;
            const rawFrom = String(rel.from || rel.npc || rel.npcId || '').trim();
            const rawTo = String(rel.to || rel.target || '').trim();
            if (!rawFrom || !rawTo || isFilteredCardTitle(rawFrom) || isFilteredCardTitle(rawTo)) continue;
            const fromPersona = asPersona(rawFrom);
            const resolvedFrom = fromPersona || targetGraph.resolveNpcId(rawFrom, { contextNpcs: deltaContext });
            const resolvedTo = asPersona(rawTo) || rawTo;
            if (!fromPersona && !targetGraph.npcs.has(resolvedFrom)) continue;
            if (resolvedTo !== protagonistId && targetGraph.personas?.has(resolvedTo)) continue;
            let patch = {stance:rel.stance,trust:rel.trust,note:rel.note};
            if (fromPersona) {
                const user = rawChat?.[messageId - 1];
                if (fromPersona !== protagonistId || !player.userStamp || !user?.is_user ||
                    !targetGraph.npcs.has(targetGraph.resolveNpcId(rawTo))) continue;
                patch = explicitUserAttitude(rel,rawTo,protagonist,stripPrivatePanels(rowData(user).text));
                if (!patch) continue;
            }
            const res = targetGraph.updateNpcRelation(resolvedFrom, resolvedTo, patch, {floor:messageId,recordRevision:true});
            if (res?.changed) relationUpdatedCount++;
        }
    }
    return {profileUpdatedCount,relationUpdatedCount,profileProse};
}
