// Haro runtime · Read models for the panel and author edits.
import { graph, storage } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { taskRegistry, archiveState, buildState, chronicleState, jobState, panelState, promptState, storeState, uiHooks } from './runtime_state.js';
import { bindCurrentPersona, relationStamp, silentFailureMatches } from './turn_source.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { buildLiveActivities, recordMemoryOp } from './diagnostics.js';
import { currentChatId, getSettings } from './runtime_config.js';
import { countGhostHiddenFloors } from './ghost_hide.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { resolveActiveNpc } from './writing_context.js';
import { isSilentFailureResolvedByCoverage } from './task_recovery.js';
import { listAddressFormsForNpc } from './persona_link.js';
import { isReadableChatRow } from './floor_source.js';

/* ---------------------------- 面板 -------------------------------- */
export function historyInspector(presence) {
    const live = Boolean(presence?.live);
    return {
        detected: Boolean(presence?.detected), live, patched: Boolean(presence?.patched),
        kernelDetected: Boolean(presence?.kernelDetected), kernel: presence?.kernel,
        presetVersion: presence?.presetVersion || '', activeTier: presence?.activeTier || '',
        tierColor: presence?.tierColor || '', mvuMode: presence?.mvuMode || '',
        modules: presence?.modules || {}, busy: Boolean(presence?.busy)
    };
}

function summarizeChroniclesInspector(rawChat, settings) {
    const nc = settings?.nativeChronicle && typeof settings.nativeChronicle === 'object'
        ? settings.nativeChronicle
        : {};
    const summaries = graph?.floorSummaries instanceof Map ? graph.floorSummaries : new Map();
    let totalChars = 0;
    let manualEditedCount = 0;
    let privateFloorCount = 0;
    for (const rec of summaries.values()) {
        if (!rec || typeof rec !== 'object') continue;
        totalChars += Number(rec.totalChars) || 0;
        if (rec.manualEdited) manualEditedCount++;
        if (Array.isArray(rec.segments) && rec.segments.some(seg => seg?.visibility === 'private' && String(seg?.text || '').trim())) {
            privateFloorCount++;
        }
    }
    const missingFloors = [];
    if (Array.isArray(rawChat)) {
        for (let fl = 0; fl < rawChat.length; fl++) {
            const msg = rawChat[fl];
            if (!isReadableChatRow(msg, { allowArchived: true, allowUser: false })) continue;
            if (typeof msg.mes !== 'string' || !msg.mes.trim()) continue;
            const valid = typeof graph?.hasValidFloorSummary === 'function'
                ? graph.hasValidFloorSummary(fl, msg)
                : summaries.has(fl);
            if (!valid) missingFloors.push(fl);
        }
    }
    return {
        enabled: nc.enabled !== false,
        writeMode: nc.writeMode === 'relay' ? 'relay' : 'combined',
        keepRecentRawFloors: Number.isFinite(Number(nc.keepRecentRawFloors)) ? Number(nc.keepRecentRawFloors) : 5,
        recallMaxCount: Number.isFinite(Number(nc.recallMaxCount)) ? Number(nc.recallMaxCount) : 6,
        recallMaxChars: Number.isFinite(Number(nc.recallMaxChars)) ? Number(nc.recallMaxChars) : 16000,
        targetMinChars: Number.isFinite(Number(nc.targetMinChars)) ? Number(nc.targetMinChars) : 500,
        total: summaries.size,
        totalChars,
        manualEditedCount,
        privateFloorCount,
        missingCount: missingFloors.length,
        missingFloors,
        running: Boolean(chronicleState?.running || chronicleState?.backfillJob),
        lastError: String(chronicleState?.lastError || '')
    };
}

// A roster refresh needs a count per actor, never all their sorted memories.
// The graph revision advances on mutations, branch restores and archive changes.
let rosterCounts;
function roleMemoryCounts(chatId) {
    const version = graph.graphVersion;
    if (rosterCounts?.chatId === chatId && rosterCounts.version === version &&
        rosterCounts.factCount === graph.facts.size && rosterCounts.npcCount === graph.npcs.size) {
        return rosterCounts.counts;
    }
    const counts = new Map();
    for (const [npcId, edges] of graph.knowledgeEdges) {
        let count = 0;
        for (const [factId, edge] of edges) {
            if (!edge || edge.forgotten) continue;
            if (graph._evidenceAt(npcId, factId)) count++;
        }
        counts.set(npcId, count);
    }
    rosterCounts = { chatId, version, factCount: graph.facts.size, npcCount: graph.npcs.size, counts };
    return counts;
}

export async function writeRelation(from, to, patch, stamp) {
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!from || !to || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return false;
    bindCurrentPersona(ctx);
    const expected = stamp ?? relationStamp(ctx);
    return enqueueGraphWrite(chatId, async () => {
        const live = getContext();
        bindCurrentPersona(live);
        if (archiveState.backfillJob || expected !== relationStamp(live) || !graph.npcs.has(from)) return false;
        const resolved = graph.resolveRelationTarget(to);
        if (!resolved) return false;
        const floor = Math.max(0, (live.chat?.length || 0) - 1);
        const opts = {floor,source:'manual',recordRevision:true};
        const result = patch == null ? {changed:graph.removeNpcRelation(from,to,opts)}
            : graph.updateNpcRelation(from,to,patch,opts);
        if (!result.changed) return Boolean(result.npcId);
        await persistCurrentGraph(chatId);
        const label = id => graph.npcs.get(id)?.name || id;
        recordMemoryOp(chatId, {opType:'relation',title:'主观关系 · '+label(from)+' → '+label(result.target || to),
            summary:patch == null ? '已删除单向关系' : [patch.addressAs ? `称「${patch.addressAs}」` : '', patch.kind, patch.stance, patch.trust, patch.note].filter(Boolean).join(' / ') || '已更新单向关系'});
        uiHooks.updateStatus();
        return true;
    });
}

export function inspectNpcAddressForms(npcId, floor = null) {
    if (!npcId || !graph?.npcs?.has(npcId)) {
        return { selfTitle: '', selfTitleVariants: [], selfTitleUsage: null, outgoing: [], incoming: [] };
    }
    if (typeof listAddressFormsForNpc === 'function') {
        const res = listAddressFormsForNpc(graph, npcId, floor);
        return {
            selfTitle: String(res?.selfTitle || ''),
            selfTitleVariants: Array.isArray(res?.selfTitleVariants) ? res.selfTitleVariants : [],
            selfTitleUsage: res?.selfTitleUsage || null,
            outgoing: Array.isArray(res?.outgoing) ? res.outgoing : [],
            incoming: Array.isArray(res?.incoming) ? res.incoming : []
        };
    }
    const cutoff = floor == null || floor === '' ? null : Math.max(0, Math.floor(Number(floor) || 0));
    const prof = cutoff == null
        ? (typeof graph.getNpcProfile === 'function' ? graph.getNpcProfile(npcId) : graph.npcs.get(npcId)?.profile)
        : (typeof graph.getNpcProfileAtFloor === 'function' ? graph.getNpcProfileAtFloor(npcId, cutoff) : graph.getNpcProfile?.(npcId));
    const selfTitle = String(prof?.selfTitle || '').trim();
    const selfTitleVariants = Array.isArray(prof?.selfTitleVariants) ? prof.selfTitleVariants.filter(v => v && v !== selfTitle) : [];
    const selfTitleUsage = prof?.selfTitleUsage || null;
    const activePersonaId = cutoff == null
        ? graph.activePersonaId
        : (typeof graph.personaIdAtFloor === 'function' ? graph.personaIdAtFloor(cutoff) : graph.activePersonaId);
    const isHidden = id => !id || id.startsWith('@user:') || graph.excludedNpcs?.has(id) || Boolean(graph.isNpcArchived?.(id))
        || (Boolean(graph.npcs.get(id)?.isProtagonist) && Boolean(activePersonaId) && id !== activePersonaId);
    const labelOf = id => graph.npcs.get(id)?.name || id;
    const edgesOf = id => cutoff == null
        ? (typeof graph.getNpcRelationsAtFloor === 'function' ? graph.getNpcRelationsAtFloor(id, Infinity) : (graph.npcs.get(id)?.relations || {}))
        : (typeof graph.getNpcRelationsAtFloor === 'function' ? graph.getNpcRelationsAtFloor(id, cutoff) : (graph.npcs.get(id)?.relations || {}));

    const outgoing = [];
    for (const [target, rel] of Object.entries(edgesOf(npcId) || {})) {
        const addressAs = String(rel?.addressAs || '').trim();
        if (!addressAs || target === npcId || isHidden(target)) continue;
        outgoing.push({
            target,
            targetLabel: labelOf(target),
            addressAs,
            addressVariants: Array.isArray(rel?.addressVariants) ? rel.addressVariants.filter(v => v && v !== addressAs) : [],
            ...(rel?.addressUsage ? { addressUsage: rel.addressUsage } : {}),
            kind: rel.kind || '',
            stance: rel.stance || '',
            updatedAtMsg: Number.isInteger(rel.updatedAtMsg) ? rel.updatedAtMsg : null
        });
    }
    const incoming = [];
    for (const [fromId] of graph.npcs) {
        if (fromId === npcId || isHidden(fromId)) continue;
        const rel = (edgesOf(fromId) || {})[npcId];
        const addressAs = String(rel?.addressAs || '').trim();
        if (!addressAs) continue;
        incoming.push({
            from: fromId,
            fromLabel: labelOf(fromId),
            addressAs,
            addressVariants: Array.isArray(rel?.addressVariants) ? rel.addressVariants.filter(v => v && v !== addressAs) : [],
            ...(rel?.addressUsage ? { addressUsage: rel.addressUsage } : {}),
            kind: rel.kind || '',
            stance: rel.stance || '',
            updatedAtMsg: Number.isInteger(rel.updatedAtMsg) ? rel.updatedAtMsg : null
        });
    }
    return { selfTitle, selfTitleVariants, selfTitleUsage, outgoing, incoming };
}

export function buildInspectorState(legacyVectorCount) {
    const ctx = getContext() || {};
    const rawChat = ctx.chat;
    const settings = getSettings();
    const { pluginHidden, totalHidden } = countGhostHiddenFloors(rawChat);
    const taPresence = detectTransAmPresence(ctx, globalThis);
    const cid = currentChatId();
    const curTokenBreakdown = promptState.lastTokenBreakdown?.chatId === cid ? promptState.lastTokenBreakdown : null;
    const protagonist = bindCurrentPersona(ctx);
    const activeProtag = protagonist && graph.npcs.has(protagonist.id) && !graph.isNpcArchived?.(protagonist.id) ? protagonist : null;
    const counts = roleMemoryCounts(cid);
    const activeList = Array.from(graph.npcs.values()).filter(n => !graph.isNpcArchived?.(n.id));
    const orderedNpcs = [];
    if (activeProtag) orderedNpcs.push(activeProtag);
    for (const n of activeList) {
        if ((activeProtag && n.id === activeProtag.id) || n.isProtagonist) continue;
        orderedNpcs.push(n);
    }

    return {
        chatId: cid,
        graphVersion: graph.graphVersion,
        upgradeCopy:Boolean(cid && cid===storeState.upgradeCopyChat),
        persona: activeProtag ? {id:activeProtag.id,name:activeProtag.name || activeProtag.id,memoryCount:counts.get(activeProtag.id) || 0} : null,
        roleFloor: (rawChat?.length || 0) - 1,
        activeSpeaker: resolveActiveNpc(),
        workflow: {
            tasks:taskRegistry.snapshot(cid),
            liveActivities: buildLiveActivities(cid),
            paused:settings.pauseBackground===true, pending:buildState.silentExtractJobs.size+buildState.deferredSilentJobs.size,
            phase:jobState.turnActivity?.chatId===cid?jobState.turnActivity.phase:'',
            revision:storeState.activeGraphRevision, saved:storeState.unsavedGraph===cid ? 'failed':storage.memoryOnly ? 'session':storeState.backendSyncStatus
        },
        silentFailures: [...buildState.failedSilentJobs.values()]
            .filter(job => silentFailureMatches(ctx, job) && !isSilentFailureResolvedByCoverage(job, graph, ctx))
            .map(({ floor, reason, due, attempt }) => ({ floor, reason, due, attempt })),
        excludedNpcs: [...graph.excludedNpcs.values()].map(n=>({id:n.id,name:n.name})),
        archivedNpcs: Array.from(graph.npcs.values())
            .filter(n => graph.isNpcArchived?.(n.id))
            .map(n => ({
                id: n.id,
                name: n.name || n.id,
                memoryCount: counts.get(n.id) || 0,
                aliases: n.aliases || []
            })),
        archivedNpcCount: graph.archivedNpcs?.size || 0,
        npcs: Array.from(orderedNpcs, n => ({
            id: n.id,
            name: n.name || n.id,
            ...(n.isProtagonist || (activeProtag && n.id === activeProtag.id) ? { isProtagonist: true } : {}),
            memoryCount: counts.get(n.id) || 0,
            hasAliasCandidates: Object.values(n.aliasCandidates || {}).some(c => c?.count || c?.floors?.length),
            // Candidate-only edits need not bump the retrieval graph revision.
            candidateRevision: n.aliasCandidates ? JSON.stringify(n.aliasCandidates) : '',
            aliases: n.aliases || [],
            abilities: n.abilities || []
        })),
        factCount: graph.facts.size,
        eventCount: graph.events.size,
        legacyVectorCount,
        coveredFloorCount: graph.coveredFloors.size,
        pluginHiddenCount: pluginHidden,
        totalHiddenCount: totalHidden,
        autoHideCoveredFloors: Boolean(settings.autoHideCoveredFloors),
        chronicles: summarizeChroniclesInspector(rawChat, settings),
        transam: historyInspector(taPresence),
        tokenBreakdown: curTokenBreakdown,
        backendSyncStatus: storeState.backendSyncStatus,
        backendSyncBytes: storeState.backendSyncBytes,
        backendSyncError: storeState.backendSyncError,
        probeStatus: panelState.lastProbeStatus,
        timeAnchor: graph.timeAnchor ? { ...graph.timeAnchor } : null
    };
}
