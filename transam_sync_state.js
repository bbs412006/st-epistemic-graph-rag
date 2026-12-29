// Haro runtime · Reconcile pending TRANS-AM sync banners and cached archive reports after graph changes.
import { assessFloorsRealtimeCoverage, inspectTransamArchive } from './archive_coverage.js';
import { summaryBook } from './floor_source.js';
import { currentChatId, currentStoryFilter, getSettings } from './runtime_config.js';
import { graph } from './runtime_session.js';
import { archiveState, storeState, uiHooks } from './runtime_state.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { getContext } from '../../../extensions.js';

function sameFloorList(a, b) {
    const left = Array.isArray(a) ? a : [];
    const right = Array.isArray(b) ? b : [];
    return left.length === right.length && left.every((v, i) => v === right[i]);
}

// Keep pendingTransamSync and cached transamReport aligned with the live graph whenever
// backfill, silent extraction, manual grant/commitment repair, or outgoing filtering completes.
// Never clear pendingTransamSync while TRANS-AM is busy or when a newer batch arrived mid-load.
export function reconcileTransamSyncState(ctx = getContext(), {
    report = null,
    book = null,
    bookName = '',
    pendingSnapshot = null,
    notify = true
} = {}) {
    const cid = ctx?.chatId;
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId) {
        return { changed: false, cleared: false, report: null };
    }
    const settings = getSettings();
    const storyFilter = currentStoryFilter(settings);
    const presence = detectTransAmPresence(ctx, globalThis);
    let effectiveReport = report;
    let changed = false;
    let cleared = false;

    if (book && bookName && summaryBook(ctx) === bookName) {
        const fresh = inspectTransamArchive(ctx, bookName, book, graph, {
            haroFollowups: Boolean(settings.enabled && presence.patched),
            requireKnowledge: true,
            storyFilter
        });
        if (archiveState.transamReport?.chatId === cid && archiveState.transamReport.graphAudit) {
            fresh.graphAudit = archiveState.transamReport.graphAudit;
        }
        fresh.kernel = presence.kernel;
        archiveState.transamReport = { ...fresh, chatId: cid };
        effectiveReport = fresh;
        changed = true;
    } else if (!report && archiveState.transamReport?.chatId === cid &&
        Array.isArray(archiveState.transamReport.gapFloors) && archiveState.transamReport.gapFloors.length > 0 &&
        Array.isArray(ctx.chat)) {
        const prevRep = archiveState.transamReport;
        const filteredSet = new Set(Array.isArray(prevRep.filteredFloors) ? prevRep.filteredFloors : []);
        const checkFloors = prevRep.gapFloors.filter(fl => !filteredSet.has(fl));
        if (checkFloors.length > 0) {
            const cov = assessFloorsRealtimeCoverage(checkFloors, ctx.chat, graph, {
                requireKnowledge: true,
                storyFilter
            });
            const nextGapFloors = [...new Set([...(cov.gapFloors || []), ...filteredSet])].sort((a, b) => a - b);
            const nextPartial = Array.isArray(cov.partialFloors) ? cov.partialFloors : [];
            const nextUnbuilt = Array.isArray(cov.unbuiltFloors) ? cov.unbuiltFloors : [];
            if (!sameFloorList(prevRep.gapFloors, nextGapFloors) ||
                !sameFloorList(prevRep.partialFloors, nextPartial) ||
                !sameFloorList(prevRep.unbuiltFloors, nextUnbuilt)) {
                const updated = {
                    ...prevRep,
                    gapFloors: nextGapFloors,
                    partialFloors: nextPartial,
                    unbuiltFloors: nextUnbuilt
                };
                if (nextGapFloors.length === 0 && !prevRep.stale) {
                    const units = Number(prevRep.units) || 0;
                    const noFacts = Number(prevRep.noFactsUnits) || 0;
                    const needsRetained = Boolean(cov.reviewed || cov.noFactsFloors?.length || cov.worldOnlyFloors?.length || cov.profileOnlyFloors?.length);
                    updated.pending = 0;
                    updated.partial = 0;
                    if (needsRetained) {
                        updated.noFactsUnits = Math.max(noFacts, Math.max(0, units - (Number(prevRep.converted) || 0)));
                    } else if (units > 0) {
                        updated.converted = Math.max(Number(prevRep.converted) || 0, Math.max(0, units - noFacts));
                    }
                }
                archiveState.transamReport = updated;
                effectiveReport = updated;
                changed = true;
            }
        }
    }

    const pending = archiveState.pendingTransamSync?.chatId === cid ? archiveState.pendingTransamSync : null;
    if (pending && (!pendingSnapshot || pending === pendingSnapshot) && !presence.busy) {
        const isCoexist = settings.transamArchivePolicy === 'coexist';
        const verifiedBatches = Array.isArray(effectiveReport?.verifiedBatches) ? effectiveReport.verifiedBatches : [];
        const batchVerifiedByReport = Boolean(effectiveReport && (!pending.batch || verifiedBatches.includes(pending.batch)));
        const reportFilteredSet = new Set(Array.isArray(effectiveReport?.filteredFloors) ? effectiveReport.filteredFloors : []);
        const reportUnbuiltActionable = (Array.isArray(effectiveReport?.unbuiltFloors) ? effectiveReport.unbuiltFloors : [])
            .filter(fl => !reportFilteredSet.has(fl));
        const reportFullyCovered = Boolean(
            effectiveReport &&
            effectiveReport.units > 0 &&
            (Number(effectiveReport.converted) || 0) + (Number(effectiveReport.noFactsUnits) || 0) === effectiveReport.units &&
            !effectiveReport.gapFloors?.length &&
            effectiveReport.pending === 0 &&
            effectiveReport.stale === 0 &&
            (effectiveReport.partial || 0) === 0 &&
            batchVerifiedByReport
        );
        const reportCoexistReady = Boolean(
            isCoexist &&
            effectiveReport &&
            effectiveReport.stale === 0 &&
            reportUnbuiltActionable.length === 0 &&
            batchVerifiedByReport
        );
        let cov = null;
        let floorsCovered = false;
        let coexistFloorsReady = false;
        let nextPendingCov = null;
        if (!reportFullyCovered && !reportCoexistReady && Array.isArray(pending.floors) && pending.floors.length > 0 && Array.isArray(ctx.chat)) {
            cov = assessFloorsRealtimeCoverage(pending.floors, ctx.chat, graph, {
                requireKnowledge: true,
                storyFilter
            });
            floorsCovered = Boolean(cov.covered || cov.reviewed || cov.inputOnly || cov.filteredOnly);
            if (isCoexist && !floorsCovered) {
                const covFilteredSet = new Set(Array.isArray(cov.filteredFloors) ? cov.filteredFloors : []);
                const covUnbuilt = (Array.isArray(cov.unbuiltFloors) ? cov.unbuiltFloors : [])
                    .filter(fl => !covFilteredSet.has(fl));
                coexistFloorsReady = covUnbuilt.length === 0;
                if (!coexistFloorsReady) {
                    nextPendingCov = {
                        ...cov,
                        gapFloors: covUnbuilt,
                        partialFloors: [],
                        unbuiltFloors: covUnbuilt
                    };
                }
            }
            if (!nextPendingCov) nextPendingCov = cov;
        }
        if (reportFullyCovered || reportCoexistReady || floorsCovered || coexistFloorsReady) {
            archiveState.pendingTransamSync = null;
            changed = true;
            cleared = true;
        } else if (nextPendingCov && (!sameFloorList(pending.gapFloors, nextPendingCov.gapFloors) ||
            !sameFloorList(pending.partialFloors, nextPendingCov.partialFloors) ||
            !sameFloorList(pending.unbuiltFloors, nextPendingCov.unbuiltFloors))) {
            // Mutate remaining gap metadata in place so any in-flight inspectTransam snapshot
            // retains its object identity check while immediately dropping already-covered floors.
            Object.assign(pending, nextPendingCov);
            changed = true;
        }
    }

    if (changed && notify) {
        uiHooks.updateStatus?.();
    }
    return { changed, cleared, report: effectiveReport };
}
