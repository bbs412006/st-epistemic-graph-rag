// Role ownership and quote checks live together. Applying a role change can
// never award knowledge, enable a private viewpoint or modify the host card.
import {explicitUserAttitude} from './persona_link.js';
import {stripPrivatePanels} from './transam_bridge.js';
import { rowData } from './floor_source.js';
import {relationLabels, relationSentences, verifiedAttitude} from './relation_evidence.js';

const label=value=>typeof value==='string'?value.trim():'';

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
    relations, floor, prose, contextNpcs=[], originEvent, idMap, localIds, skip=()=>false
}) {
    if (!Array.isArray(relations) || !relations.length || !Array.isArray(contextNpcs) || !prose || !Number.isInteger(floor) || floor<0) return 0;
    const scene=originEvent && graph.events.get(originEvent);
    if (originEvent && (!scene || scene.messageId!==floor || scene.backfill?.book || scene.sourceDeleted ||
        graph.isEventSourceDeleted(scene))) return 0;
    const lines=relationSentences(prose);
    if (!lines.length) return 0;
    const context={contextNpcs};
    const roster=new Set(contextNpcs.filter(label).map(name=>graph.resolveNpcId(name,context)));
    const player=graph.personaIdAtFloor(floor);
    let count=0;
    for (const row of relations) {
        const sender=label(row?.from ?? row?.npc ?? row?.npcId), target=label(row?.to ?? row?.target);
        if (!sender || !target || skip(sender) || skip(target) || graph.resolvePersonaId(sender,floor)) continue;
        const from=graph.resolveNpcId(sender,context);
        const persona=graph.resolvePersonaId(target,floor);
        const to=persona || graph.resolveNpcId(target,context);
        if (from===to || !graph.npcs.has(from) || !roster.has(from) ||
            (persona ? persona!==player : !graph.npcs.has(to))) continue;
        if (scene?.participants?.length && !scene.participants.includes(from)) continue;
        const targets=relationLabels(graph,to);
        const changes=verifiedAttitude(lines,row,relationLabels(graph,from),targets);
        if (!changes) continue;
        const raw=String(row.factId ?? row.evidenceFactId ?? '').trim();
        let cause;
        if (raw) {
            const id=localIds?.get(raw) ?? raw;
            if (localIds && !localIds.has(raw) && idMap?.has(raw)) continue;
            cause=graph.resolveFactRef(idMap?.get(id) ?? id);
            if (!relatedFact(graph,from,targets,cause,floor)) continue;
        }
        let changed=false;
        for (const {patch,evidence} of changes) {
            const fact=cause || exactBasis(graph,originEvent,floor,evidence);
            if (fact) {
                if (!cause && !relatedFact(graph,from,targets,fact,floor)) continue;
                patch.evidenceFactId=fact.id;
            }
            const result=graph._writeRelation(from,to,patch,{source:'story',floor,evidence,originEvent});
            if (result.changed) changed=true;
        }
        if (changed) count++;
    }
    return count;
}


export function applyTurnRoles(targetGraph,messageId,{
    payload,normalizedFacts,sourceText,turnEvidence,player,rawChat,deltaContext,isFilteredCardTitle=()=>false,parts,idMap,eventId,onNewNpc=null
}) {
    const protagonistId=targetGraph.personaIdAtFloor?.(messageId);
    const protagonist=targetGraph.personas?.get(protagonistId);
    const asPersona=name=>targetGraph.resolvePersonaId?.(name,messageId);
    const profileProse=sourceText ? turnEvidence(sourceText,messageId).prose : '';
    const acceptedProfiles=targetGraph.applyStoryProfiles({
        floor:messageId,prose:profileProse,roster:deltaContext,patches:payload.profilePatches,skip:isFilteredCardTitle,onNewNpc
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
            localIds:part.ids,idMap,originEvent,skip:isFilteredCardTitle
        });
    }
    // Persona statements are checked only against the paired player's message.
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
    return {profileUpdatedCount,relationUpdatedCount,profileProse};
}
