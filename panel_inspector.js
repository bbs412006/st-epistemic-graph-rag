// Haro runtime · Read models for the panel and author edits.
import { recentNarrativeStart } from './history_window.js';
import { graph, storage } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { taskRegistry, archiveState, buildState, jobState, panelState, promptState, storeState, uiHooks } from './runtime_state.js';
import { bindCurrentPersona, canReadRealtimeReply, relationStamp, silentFailureMatches } from './turn_source.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { recordMemoryOp } from './diagnostics.js';
import { browsingOpening } from './opening_turn.js';
import { currentChatId, currentStoryFilter, getSettings } from './runtime_config.js';
import { assessFloorsRealtimeCoverage } from './archive_coverage.js';
import { followupScope } from './followup_review.js';
import { ownedLegacyBook } from './followup_legacy.js';
import { summaryBook } from './floor_source.js';
import { countGhostHiddenFloors, findHaroHiddenBlockingTransAm } from './ghost_hide.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { resolveActiveNpc } from './writing_context.js';
import { isSilentFailureResolvedByCoverage } from './task_recovery.js';

/* ---------------------------- 面板 -------------------------------- */
// A connected preset can own trimming without having an active recent window.
// Read live settings even with no chat, but never promise protection from a
// version string, saved chat mark or configured size alone.
export function historyInspector(presence, chat, settings) {
    const live = Boolean(presence.live);
    const haroOwns = settings.enabled !== false && settings.transamWindowOwner === 'haro';
    const scriptReady = typeof presence.recentWindowStart === 'function';
    const direct = typeof presence.bridge?.openHistorySettings === 'function';
    return {
        detected: presence.detected, live, patched: presence.patched,
        kernelDetected: presence.kernelDetected, kernel: presence.kernel,
        presetVersion: presence.presetVersion, activeTier: presence.activeTier,
        tierColor: presence.tierColor, mvuMode: presence.mvuMode || '',
        historyFloors: presence.historyFloors, historyFold: presence.historyFold,
        historyStepped: presence.historyStepped, historyUi: presence.historyUi,
        historyShowRecord: presence.historyShowRecord, scriptReady,
        canOpenHistory: direct || (live && typeof globalThis.__TA_REQUEST_VARIATION_V1__?.openPanel === 'function'),
        hasRows: Boolean(chat?.length),
        recentNarrative: settings.enabled !== false &&
            recentNarrativeStart(presence, chat, 'normal', settings) !== null,
        modules: presence.modules, busy: presence.busy,
        coordinated: live && !haroOwns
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
            if (!graph.compactedMemory(graph.facts.get(factId)) && graph._evidenceAt(npcId, factId)) count++;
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
            summary:patch == null ? '已删除单向关系' : [patch.stance,patch.trust,patch.note].filter(Boolean).join(' / ') || '已更新单向关系'});
        uiHooks.updateStatus();
        return true;
    });
}
export function currentPersonaProfile(persona) {
    if (panelState.profileCache?.persona !== persona || panelState.profileCache?.version !== graph.graphVersion) {
        panelState.profileCache = {persona, version:graph.graphVersion, data:graph.personaProfile(persona.id)};
    }
    return panelState.profileCache.data;
}

// This is a read-only check requested by the open profile. Use the same
// branch, per-part and body checks as gap preview, never a maximum floor ID.
export function profileProgress(ctx,stamp,pending) {
    const chat=ctx.chat;
    if (!chat?.length || browsingOpening(chat)) return {};
    const storyFilter=currentStoryFilter();
    const key=JSON.stringify([stamp,storyFilter,pending]);
    if (panelState.profileCache.progressKey===key) return panelState.profileCache.progress;
    const floors=[];
    for (let i=0;i<chat.length;i++) if (canReadRealtimeReply(chat[i],true)) floors.push(i);
    const report=assessFloorsRealtimeCoverage(floors,chat,graph,{storyFilter});
    const checked=new Set([...(report.completedFloors||[]),...(report.noFactsFloors||[]),
        ...(report.worldOnlyFloors||[]),...(report.profileOnlyFloors||[])]);
    let through=null, gap=null;
    for (const floor of floors) {
        if (!checked.has(floor) || pending.includes(floor)) { gap=floor; break; }
        through=floor;
    }
    panelState.profileCache.progressKey=key;
    return panelState.profileCache.progress={through,gap};
}

export function buildInspectorState(legacyVectorCount) {
    const ctx = getContext() || {};
    const rawChat = ctx.chat;
    const { pluginHidden, totalHidden } = countGhostHiddenFloors(rawChat);
    const taPresence = detectTransAmPresence(ctx, globalThis);
    const blockingHiddenFloors = taPresence.detected ? findHaroHiddenBlockingTransAm(rawChat) : [];
    const blockingHiddenNeedsAction = Boolean(taPresence.detected && !taPresence.patched && blockingHiddenFloors.length > 0);
    const cid = currentChatId();
    const curPendingSync = archiveState.pendingTransamSync?.chatId === cid ? archiveState.pendingTransamSync : null;
    const curInvalidated = archiveState.invalidatedTransamBatches.filter(b => b.chatId === cid);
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
            paused:getSettings().pauseBackground===true, pending:buildState.silentExtractJobs.size+buildState.deferredSilentJobs.size,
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
        autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors),
        transam: {
            ...historyInspector(taPresence, rawChat, getSettings()),
            followupImport: graph.followupImport && graph.followupImport.scope === followupScope(cid, ownedLegacyBook(ctx))
                ? {...graph.followupImport} : null,
            book: summaryBook(ctx),
            blockingHiddenFloors,
            blockingHiddenNeedsAction,
            pendingSync: curPendingSync,
            invalidatedBatches: curInvalidated,
            report: archiveState.transamReport?.chatId === cid ? archiveState.transamReport : null
        },
        tokenBreakdown: curTokenBreakdown,
        backendSyncStatus: storeState.backendSyncStatus,
        backendSyncBytes: storeState.backendSyncBytes,
        backendSyncError: storeState.backendSyncError,
        probeStatus: panelState.lastProbeStatus,
        timeAnchor: graph.timeAnchor ? { ...graph.timeAnchor } : null
    };
}
