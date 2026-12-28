// Haro runtime · Read-only book loading, floor assessment and the matching preview.
import { confirmedCandidate, backfillUnitStatus, buildFloorCoverageIndex, floorStatusLists, replyStatus, reviewRealtime, settledUnit } from './floor_coverage.js';
import { previewBackfillFloor, formatBackfillSkipSummary, planSources, resolveBackfillUnit } from './backfill_sources.js';
import { assessFloorsRealtimeCoverage, planTransamGapSources } from './archive_coverage.js';
import { floorStamp, missingFoldedOriginal, summaryBook } from './floor_source.js';
import { currentStoryFilter } from './runtime_config.js';
import { archiveState, buildState, floorState, storeState } from './runtime_state.js';
import { silentFailureMatches } from './turn_source.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { unreportedDeletion } from './branch_sync.js';
import { embedder, graph } from './runtime_session.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { boundedTurnWait } from './turn_lifecycle.js';
import { grantReviewSources } from './backfill_grants.js';

export function findRealtimeGapFloorsSync(floors, rawChat, targetGraph, storyFilter = null) {
    return assessFloorsRealtimeCoverage(floors, rawChat, targetGraph, {
        requireKnowledge: true,
        storyFilter: storyFilter ?? currentStoryFilter()
    });
}

export async function readBackfillBook(ctx,name,signal) {
    if (!name) return null;
    try {
        return await boundedTurnWait(ctx.loadWorldInfo(name),30000,signal);
    } catch (err) {
        if (err?.code==='TURN_TIMEOUT') throw Error('读取总结书超时，请检查酒馆连接后重试');
        throw err;
    }
}

export function changedMemorySource(source, chat) {
    return source.refs?.some(([i, stamp]) => chat[i] && stamp && !missingFoldedOriginal(chat[i]) && (
        floorStamp(chat[i]) !== stamp || (!source.book && source.swipe != null && source.swipe !== (chat[i].swipe_id ?? 0))
    ));
}

// Plan against the selected chat, independently of the writer's history window.
// Both preview and extraction call this, including the final check before commit.
export function inspectBackfillSources(ctx, bookName, book, mode, snapshot, attemptedKeys = null) {
    const { chat } = ctx;
    const storyFilter = currentStoryFilter();
    const diagnostics = {};
    const index = buildFloorCoverageIndex(snapshot);
    const onlyBook = mode === 'book';
    const books = bookName ? planSources(ctx, bookName, book, true) : [];
    const units = onlyBook ? books : mode === 'transam_gaps'
        ? planTransamGapSources(ctx, bookName, book, snapshot, { storyFilter, requireKnowledge: true, diagnostics, index, attemptedKeys:attemptedKeys || new Set() })
        : planSources(ctx, bookName, book, false, { rawFirst: true, storyFilter, diagnostics });
    const branch = onlyBook ? null : reviewRealtime(snapshot, chat, index, storyFilter);
    const realtime = branch?.floors || new Set();
    const pieces = new Map();
    const pending = new Set();
    for (const jobs of [buildState.silentExtractJobs, buildState.deferredSilentJobs]) {
        for (const job of jobs.values()) {
            if (!silentFailureMatches(ctx, job, jobs === buildState.silentExtractJobs)) continue;
            pending.add(job.floor);
            if (job.userStamp) pending.add(job.floor - 1);
        }
    }
    const planned = [], covered = new Set(), missing = new Set();
    for (const unit of units) {
        if (!unit.book) unit.swipe = chat[unit.refs[0][0]]?.swipe_id ?? 0;
        const source = resolveBackfillUnit(snapshot, unit, index);
        if (source.refs.some(([floor]) => pending.has(floor))) continue;
        // A summary can cite both sides of a turn. Keep the full refs on
        // the source for validation, but count only extraction targets.
        const targets = onlyBook ? source.refs : source.refs.filter(([floor]) => !chat[floor]?.is_user);
        const status = backfillUnitStatus(snapshot, source, index);
        if (!source.book) {
            const floor = targets[0]?.[0];
            if (!pieces.has(floor)) pieces.set(floor, []);
            pieces.get(floor).push(status);
        }
        if (targets.every(([floor]) => realtime.has(floor) || branch?.noFacts.has(floor) || branch?.worldOnly?.has(floor) || branch?.profileOnly?.has(floor)) || settledUnit(status)) {
            for (const [floor] of targets) covered.add(floor);
            continue;
        }
        planned.push(source);
        for (const [floor] of targets) missing.add(floor);
    }

    // Absence from a plan is never evidence of deletion. A filter, a missing
    // archive or a mode switch must not erase an earlier extraction.
    const bookStamps = new Map(books.map(s => [s.key, s.stamp]));
    const archiveKey = id => id.replace(/:\d+$/, '');
    const liveArchives = new Set(books.map(s => archiveKey(s.key)));
    const syncFloors = mode === 'transam_gaps' ? new Set(books.flatMap(s => s.refs.map(([i]) => i))) : null;
    const obsolete = new Set(), stale = new Set();
    for (const [id, event] of snapshot.events) {
        if (!onlyBook && event.npcRepair && !event.npcRepair.sourceDeleted &&
            (!syncFloors || event.npcRepair.refs?.some(([i]) => syncFloors.has(i))) && changedMemorySource(event.npcRepair, chat)) {
            obsolete.add(id);
            for (const [floor] of event.npcRepair.refs) stale.add(floor);
        }
        const old = event.backfill;
        if (!old || old.sourceDeleted || (onlyBook && (!old.book || old.book !== bookName))) continue;
        if (syncFloors && (old.book ? old.book !== bookName : !old.refs?.some(([i]) => syncFloors.has(i)))) continue;
        // A shorter edit can remove the final parts of an otherwise verified entry.
        const changedBook = old.book && old.book === bookName && liveArchives.has(archiveKey(id)) && bookStamps.get(id) !== old.stamp;
        const changedRow = changedMemorySource(old, chat);
        if (!changedBook && !changedRow) continue;
        obsolete.add(id);
        for (const [floor] of old.refs || []) stale.add(floor);
    }
    const hidden = new Set(diagnostics.hiddenFloors);
    const unclosedPlanFloors=[], confirmedBodyFloors=[];
    if (diagnostics.unclosedPlanCount) {
        diagnostics.skippedFloors=diagnostics.skippedFloors.filter(r=>{
            if (r.status!=='unclosed_plan') return true;
            const i=r.floor, row=chat[i];
            if (index.rawFloors.has(i) && confirmedCandidate(snapshot,row,i,
                previewBackfillFloor(row,storyFilter,i).candidate,index)) {
                confirmedBodyFloors.push(i);
                return false;
            }
            unclosedPlanFloors.push(i);
            return true;
        });
        diagnostics.unclosedPlanCount=unclosedPlanFloors.length;
        diagnostics.summary=formatBackfillSkipSummary(diagnostics);
    }
    const quarantined=new Set([...unclosedPlanFloors,...confirmedBodyFloors]);
    const empty = [], userFloors = [];
    for (let i = 0; i < chat.length; i++) {
        if (quarantined.has(i) || hidden.has(i) || pending.has(i) || missing.has(i) || covered.has(i)) continue;
        if (!chat[i]?.is_user) empty.push(i);
        else if (realtime.has(i)) covered.add(i);
        else userFloors.push(i);
    }
    const sorted = floors => [...floors].sort((a, b) => a - b);
    const states = new Map();
    if (branch) {
        for (const floor of new Set([...covered, ...missing])) {
            if (chat[floor]?.is_user) continue;
            const parts = pieces.get(floor);
            // An archive fallback may be the only available source.
            const state = !parts && !missing.has(floor) ? 'completed' : replyStatus(branch, floor, parts);
            states.set(floor, state);
            // A summary may also cite an already reviewed neighbour. Its
            // stamp still belongs in refs, but it is not another missing row.
            if (settledUnit(state)) {
                missing.delete(floor);
                covered.add(floor);
            }
        }
    }
    // A completed receipt for one owner does not settle a different owner.
    // Do not re-extract a whole verified reply to repair a single pair.
    const grantFloors=new Set();
    if (mode==='gap' || mode==='transam_gaps') {
        const inspect=new Set();
        for (const [floor,parts] of pieces) {
            if (parts.length!==1 || stale.has(floor) || hidden.has(floor) || quarantined.has(floor)) continue;
            if (mode==='transam_gaps' && states.get(floor)!=='partial') continue;
            grantFloors.add(floor);
            if (!attemptedKeys || states.get(floor)==='partial') inspect.add(floor);
        }
        if (mode==='transam_gaps' && syncFloors) {
            for (const floor of syncFloors) {
                if (grantFloors.has(floor) || stale.has(floor) || hidden.has(floor) || quarantined.has(floor)) continue;
                const row=chat[floor];
                if (!row || row.is_user) continue;
                const hasPending=[...snapshot.events.values()].some(ev =>
                    ev?.messageId===floor && !ev.sourceDeleted && !ev.backfill?.sourceDeleted && ev.reviewPending);
                if (hasPending) {
                    grantFloors.add(floor);
                    inspect.add(floor);
                }
            }
        }
        if (inspect.size) {
            const grantOnlyFloors=new Set();
            for (const row of grantReviewSources(snapshot,ctx,inspect)) {
                const {floor,event,only}=row;
                if (mode==='gap' && states.get(floor)==='completed') {
                    missing.add(floor);
                    covered.delete(floor);
                    states.set(floor,'partial');
                } else if (only && (event.reviewPending || (mode==='gap' && event.coverageComplete))) {
                    missing.add(floor);
                    covered.delete(floor);
                    states.set(floor,'partial');
                    const hasPartialRawSibling = !event.backfill && pieces.get(floor)?.includes('partial');
                    if (!hasPartialRawSibling) {
                        grantOnlyFloors.add(floor);
                        const i=planned.findIndex(src=>!src.book && src.refs.length===1 && src.refs[0][0]===floor);
                        if (i>=0) planned.splice(i,1);
                    }
                }
            }
            if (mode==='transam_gaps' && grantOnlyFloors.size) {
                for (let i=planned.length-1; i>=0; i--) {
                    const src=planned[i];
                    if (!src.book) continue;
                    const unresolved=src.refs
                        .map(([fl])=>fl)
                        .filter(fl=>!chat[fl]?.is_user && !settledUnit(states.get(fl)) && !covered.has(fl));
                    if (unresolved.length && unresolved.every(fl=>grantOnlyFloors.has(fl))) {
                        planned.splice(i,1);
                    }
                }
            }
        }
    }
    const obsoleteBooks = [...obsolete].filter(id => snapshot.events.get(id)?.backfill?.book === bookName);
    const regroup = Boolean(bookName && obsoleteBooks.length > 0 && books.some(s => !settledUnit(backfillUnitStatus(snapshot, s, index))));
    const preview = {
        ...floorStatusLists(states),
        totalFloors: chat.length, plannedFloors: sorted(missing), staleFloors: sorted(stale),
        coveredFloors: sorted(covered).filter(i => !missing.has(i)), pendingFloors: sorted(pending),
        ...(unclosedPlanFloors.length && {unclosedPlanFloors}),
        ...(confirmedBodyFloors.length && {confirmedBodyFloors}),
        hiddenFloors: sorted(hidden), userFloors, emptyFloors: empty, archiveUnits: planned.filter(s => s.book).length
    };
    return { planned, index, obsolete, preview, diagnostics, storyFilter, regroup, grantFloors };
}

export async function previewBackfill() {
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!chatId || chatId !== storeState.activeGraphChatId || !Array.isArray(ctx.chat)) throw Error('请等待当前聊天载入');
    if (archiveState.backfillJob || detectTransAmPresence(ctx, globalThis).busy) throw Error('请等当前记忆任务结束再预览');
    const bookName = summaryBook(ctx);
    const book = await readBackfillBook(ctx,bookName);
    if (bookName && !book) throw Error('无法读取当前聊天的总结书');
    const live = getContext();
    if (live?.chatId !== chatId || storeState.activeGraphChatId !== chatId || summaryBook(live) !== bookName ||
        archiveState.backfillJob || detectTransAmPresence(live, globalThis).busy) throw Error('聊天或总结书已切换，请重新预览');
    if (floorState.floorWrite) throw Error('正在核对删楼结果，请稍后重新预览');
    const shift = unreportedDeletion(live.chat);
    let snapshot = graph;
    if (shift) {
        // Simulate a silent deletion on a detached copy; preview cannot write to the graph.
        snapshot = new LongTermEpistemicGraph(embedder);
        snapshot.deserialize(structuredClone(graph.serialize({ binaryEmbeddings: true })));
        for (const floor of [...shift.deleted].reverse()) snapshot.shiftFloorsAfterDelete(floor);
    }
    return inspectBackfillSources(live, bookName, book, 'gap', snapshot).preview;
}
