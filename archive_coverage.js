// Determine which archive floors still require work, and which can hand off to Haro.
import { TRANSAM_BIG_SUMMARY_KEY as META } from './transam_bridge.js';
import { splitSource, buildRawFloorSource, invalidStoryFilterError, backfillAttemptId, resolveBackfillUnit,
    formatBackfillSkipSummary } from './backfill_sources.js';
import { buildFloorCoverageIndex, reviewRealtime, completeBackfillUnit, completeRawFloor, rawPartStatuses,
    replyStatus, settledUnit, floorStatusLists, backfillUnitStatus } from './floor_coverage.js';
import { floorStamp, hasManualHideMark, summaryBook } from './floor_source.js';
import { bookSources } from './archive_sources.js';
import { compileBackfillStoryFilter } from './story_filter.js';
import { projectThreads } from './narrative_threads.js';
import { coexistNeedsApiSplit, getValidCoexistBackdrop } from './coexist_backdrop.js';

function exhaustedRawBackfill(graph, rawSource, swipe, idx) {
    const rawParts = splitSource(rawSource, '');
    if (!rawParts.length) return false;
    return rawParts.every(part => {
        const unit = resolveBackfillUnit(graph, { ...part, swipe }, idx);
        if (settledUnit(backfillUnitStatus(graph, unit, idx))) return true;
        const r = graph?.events?.get(unit.key)?.backfill;
        return Boolean(r && !r.book && !r.sourceDeleted && r.stamp === unit.stamp &&
            (r.swipe == null || r.swipe === swipe) && Number(r.attemptCount) >= 2);
    });
}

export function assessTransamSourceCoverage(source, bookName, graph, chat = [], { requireKnowledge = true, index = null, storyFilter = null } = {}) {
    const units = splitSource(source, bookName);
    const idx = index || buildFloorCoverageIndex(graph, { requireKnowledge });
    const branch = reviewRealtime(graph, chat, idx, storyFilter);
    const { compiled, floors, empty } = branch;
    const backfillConvertedUnits = units.filter(unit => completeBackfillUnit(graph, unit, idx)).length;
    const backfillPartialUnits = units.filter(s => {
        const r = graph?.events?.get(s.key)?.backfill;
        return r?.stamp === s.stamp && r.usable && !r.sourceDeleted && r.archiveComplete === false;
    }).length;
    const archiveComplete = units.length > 0 && backfillConvertedUnits === units.length;
    const refs = source?.refs || [];
    const missingRefs = [];
    const emptyRealtimeFloors = [], filteredFloors = [], summaryBackedFloors = [];
    const states = new Map();
    let needsOriginal = false;
    // Inputs bind an archive to its original turn, but are not independent
    // extraction targets. Never turn an input-only source into evidence by
    // vacuous coverage of an empty set of replies.
    let unverifiedInput = false;
    for (const [floor, stamp] of refs) {
        const msg = chat?.[floor];
        if (!msg || stamp !== floorStamp(msg)) {
            missingRefs.push([floor, stamp]);
            continue;
        }
        if (msg.is_user) {
            if (!floors.has(floor) && !completeRawFloor(floor, msg, stamp, graph, idx, compiled)) unverifiedInput = true;
            continue;
        }
        const parts = floors.has(floor) ? [] : rawPartStatuses(floor, msg, stamp, graph, idx, compiled);
        const state = replyStatus(branch, floor, parts);
        states.set(floor, state);
        if (settledUnit(state)) {
            // Even one quiet part means we lack evidence to discard the summary.
            if (state !== 'completed' || parts.some(part => part !== 'completed')) needsOriginal = true;
            continue;
        }
        // The summary itself can be retired after it was converted, but its
        // one fact cannot be used as proof of every available original floor —
        // unless that floor's immutable raw prose has already been exhausted (>=2 retries).
        if (archiveComplete || compiled.configured || hasManualHideMark(msg)) {
            const raw = buildRawFloorSource(floor, msg, stamp, compiled);
            if (archiveComplete && (!raw.ok || exhaustedRawBackfill(graph, raw.source, msg.swipe_id ?? 0, idx))) {
                if (raw.ok) summaryBackedFloors.push(floor);
                states.delete(floor);
                continue;
            }
            // Keep misses inspectable during manual diagnosis without
            // advertising excluded text as an actionable gap in a new batch.
            if (hasManualHideMark(msg) || raw.reason === 'invalid_filter' ||
                (compiled.configured && raw.reason === 'filtered_empty')) {
                states.delete(floor);
                filteredFloors.push(floor);
            }
        }
        if (empty.has(floor)) emptyRealtimeFloors.push(floor);
        missingRefs.push([floor, stamp]);
    }
    const inputOnly = unverifiedInput && !archiveComplete && !missingRefs.length &&
        refs.every(([floor]) => chat[floor]?.is_user);
    const allFloors = !inputOnly && refs.length > 0 && missingRefs.length === 0;
    const realtime = allFloors && !archiveComplete && !needsOriginal;
    const reviewed = allFloors && !archiveComplete && needsOriginal;
    return {
        status: inputOnly ? 'input_only' : archiveComplete ? 'backfill_converted' : realtime ? 'realtime_covered' :
            reviewed ? 'no_new_facts' : backfillPartialUnits > 0 ? 'partial' : 'pending',
        complete: archiveComplete || realtime,
        unitsCount: units.length,
        backfillConvertedUnits: realtime ? 0 : backfillConvertedUnits,
        backfillPartialUnits: realtime ? 0 : backfillPartialUnits,
        realtimeCoveredUnits: realtime ? units.length : 0,
        missingRefs,
        filteredFloors,
        ...(summaryBackedFloors.length ? { summaryBackedFloors } : {}),
        ...floorStatusLists(states),
        emptyRealtimeFloors
    };
}

export function assessFloorsRealtimeCoverage(floors, chat, graph, { requireKnowledge = true, storyFilter = null } = {}) {
    if (!Array.isArray(floors) || !floors.length || !Array.isArray(chat) || !graph) {
        return { covered: false, gapFloors: Array.isArray(floors) ? [...floors] : [], emptyRealtimeFloors: [] };
    }
    const invalidFloors = [];
    const refs = [];
    for (const fl of floors) {
        if (!Number.isInteger(fl) || fl < 0 || fl >= chat.length || !chat[fl]) {
            invalidFloors.push(fl);
        } else {
            refs.push([fl, floorStamp(chat[fl])]);
        }
    }
    if (!refs.length) {
        return { covered: false, gapFloors: invalidFloors, emptyRealtimeFloors: [] };
    }
    const cov = assessTransamSourceCoverage(
        { key: '__realtime_batch__', refs, text: '' },
        '',
        graph,
        chat,
        { requireKnowledge, storyFilter }
    );
    const gapSet = new Set(invalidFloors);
    const filtered = new Set(cov.filteredFloors);
    for (const [fl] of cov.missingRefs) if (!filtered.has(fl)) gapSet.add(fl);
    return {
        inputOnly: !invalidFloors.length && cov.status === 'input_only',
        filteredOnly: !gapSet.size && filtered.size > 0,
        reviewed: !invalidFloors.length && cov.status === 'no_new_facts',
        completedFloors: cov.completedFloors,
        noFactsFloors: cov.noFactsFloors,
        ...(cov.profileOnlyFloors && {profileOnlyFloors:cov.profileOnlyFloors}),
        ...(cov.worldOnlyFloors && { worldOnlyFloors: cov.worldOnlyFloors }),
        partialFloors: cov.partialFloors,
        unbuiltFloors: cov.unbuiltFloors,
        covered: invalidFloors.length === 0 && cov.complete,
        gapFloors: [...gapSet].sort((a, b) => a - b),
        emptyRealtimeFloors: cov.emptyRealtimeFloors || []
    };
}

/**
 * 每楼优先补原文。一个来源为空或已尝试，不应挤掉同批其他可读原文。
 * 本轮已尝试的分片不再请求，下次同步可重试未完成或已失效的回执。
 */
export function planTransamGapSources(ctx, bookName, book, graph, {
    storyFilter = null, requireKnowledge = true, diagnostics = null, attemptedKeys = new Set(), index = null
} = {}) {
    if (!bookName || bookName !== summaryBook(ctx) || !book) return [];
    const valid = bookSources(bookName, book, ctx.chat);
    if (!valid.length) return [];

    const idx = index || buildFloorCoverageIndex(graph, { requireKnowledge });
    const compiledFilter = compileBackfillStoryFilter(storyFilter);
    if (!compiledFilter.valid) throw invalidStoryFilterError(compiledFilter);

    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const planned = new Map();
    // Different entries in the same batch can cite the same floor.
    const rawByFloor = new Map();
    const eligible = unit => !attemptedKeys.has(unit.key) && !attemptedKeys.has(backfillAttemptId(unit)) &&
        !settledUnit(backfillUnitStatus(graph, unit, idx));
    for (const source of valid) {
        const cov = assessTransamSourceCoverage(source, bookName, graph, chat, { requireKnowledge, index: idx, storyFilter });
        if (!cov.missingRefs.length) continue;
        let hasRaw = false;
        let fallback = false;
        let excluded = false;
        for (const [floor, stamp] of cov.missingRefs) {
            if (!rawByFloor.has(floor)) {
                rawByFloor.set(floor, buildRawFloorSource(floor, chat[floor], stamp, compiledFilter, diagnostics));
            }
            const raw = rawByFloor.get(floor);
            if (!raw.ok) {
                // A summary cannot be split into verified per-floor fragments.
                // A single intentional exclusion disallows that whole fallback.
                if (raw.reason === 'filtered_empty' && compiledFilter.configured) excluded = true;
                else fallback = true;
                continue;
            }
            let scheduled = false;
            for (const part of splitSource(raw.source, '')) {
                const unit = resolveBackfillUnit(graph, { ...part, swipe: chat[floor].swipe_id ?? 0 }, idx);
                if (!eligible(unit)) continue;
                planned.set(unit.key, unit);
                scheduled = true;
            }
            if (scheduled) hasRaw = true;
            else fallback = true;
        }
        if (!hasRaw && fallback && !excluded && !cov.complete) {
            for (const unit of splitSource(source, bookName)) {
                if (eligible(unit)) planned.set(unit.key, unit);
            }
        }
    }
    if (diagnostics) diagnostics.summary = formatBackfillSkipSummary(diagnostics);
    return [...planned.values()].filter(s => s.text.trim()).sort((a, b) => a.refs[0][0] - b.refs[0][0]);
}

export function openGraphThreads(graph, atFloor = Infinity) {
    const isSourceDeletedFact = f => { const ev = graph.events?.get(f?.eventId); return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted); };
    const threadFacts = [];
    for (const fact of graph.facts?.values() || []) {
        if (fact.narrative && fact.messageId <= atFloor && !isSourceDeletedFact(fact)) threadFacts.push({fact});
    }
    const {heads} = projectThreads(graph, threadFacts);
    return [...heads.values()].filter(t => t.status !== 'resolved' &&
        !graph.facts.get(t.factId)?.supersededBy);
}

export function inspectTransamArchive(ctx, name, book, graph, { haroFollowups = false, requireKnowledge = true, storyFilter = null } = {}) {
    const valid = bookSources(name, book, ctx.chat);
    const units = valid.flatMap(s => splitSource(s, name));
    const keys = new Map(units.map(s => [s.key, s.stamp]));
    const idx = buildFloorCoverageIndex(graph, { requireKnowledge });
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];

    let backfillConverted = 0;
    let realtimeCovered = 0;
    let inputOnlyUnits = 0;
    let noFactsUnits = 0;
    const states = new Map();
    let partial = 0;
    const gapFloorSet = new Set();
    const filteredFloorSet = new Set();
    const summaryBackedFloorSet = new Set();
    const emptyRealtimeSet = new Set();

    for (const source of valid) {
        const cov = assessTransamSourceCoverage(source, name, graph, chat, { requireKnowledge, index: idx, storyFilter });
        for (const status of ['completed', 'noFacts', 'worldOnly', 'profileOnly', 'partial', 'unbuilt']) {
            for (const floor of cov[status + 'Floors'] || []) states.set(floor, status);
        }
        if (cov.status === 'input_only') {
            inputOnlyUnits += cov.unitsCount;
        } else if (cov.status === 'no_new_facts') {
            noFactsUnits += cov.unitsCount;
        } else if (cov.status === 'backfill_converted') {
            backfillConverted += cov.unitsCount;
        } else if (cov.status === 'realtime_covered') {
            realtimeCovered += cov.unitsCount;
        } else {
            backfillConverted += cov.backfillConvertedUnits;
            partial += cov.backfillPartialUnits;
        }
        for (const [fl] of cov.missingRefs) gapFloorSet.add(fl);
        for (const fl of cov.filteredFloors || []) filteredFloorSet.add(fl);
        for (const fl of cov.summaryBackedFloors || []) summaryBackedFloorSet.add(fl);
        for (const fl of cov.emptyRealtimeFloors) emptyRealtimeSet.add(fl);
    }

    const converted = backfillConverted + realtimeCovered;
    const pending = Math.max(0, units.length - inputOnlyUnits - noFactsUnits - converted - partial);
    const gapFloors = [...gapFloorSet].sort((a, b) => a - b);
    const filteredFloors = [...filteredFloorSet].sort((a, b) => a - b);
    const summaryBackedFloors = [...summaryBackedFloorSet].sort((a, b) => a - b);
    const emptyRealtimeFloors = [...emptyRealtimeSet].sort((a, b) => a - b);

    // Retired records remain inspectable for audit, but are not work for the
    // present book. Otherwise an old invalidation blocks all future batches.
    const stale = [...graph.events.values()].filter(e => e.backfill?.book === name && !e.backfill.sourceDeleted && keys.get(e.id) !== e.backfill.stamp);
    const staleRepair = [...graph.events.values()].filter(e => e.npcRepair?.sourceKind === 'summary' && !e.npcRepair.sourceDeleted && keys.get(e.npcRepair.sourceKey) !== e.npcRepair.stamp);
    const entries = Object.values(book?.entries || {});
    const ledger = haroFollowups ? [] : entries.filter(e => e.extra?.[META]?.isPending && typeof e.content === 'string').map(e => e.content.slice(0, 2000)).slice(0, 20);
    const pendingThreads = openGraphThreads(graph).slice(0, 50);
    const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
    const overlaps = pendingThreads.filter(t => ledger.some(line => norm(line).includes(norm(t.key)) || norm(line).includes(norm(t.content)))).map(t => t.key);
    const verifiedBatches = [...new Set(valid.flatMap(s => Array.isArray(s.contributingBatches) ? s.contributingBatches : []).filter(Boolean))];
    let backdropTotal = 0, backdropReady = 0, backdropPending = 0;
    const coexistBackdropItems = [];
    for (const source of valid) {
        const cached = getValidCoexistBackdrop(graph, source);
        const needs = coexistNeedsApiSplit(source, graph);
        if (!needs && !cached?.digestMatches) continue;
        const floors = [...new Set((source.refs || []).map(([fl]) => fl).filter(fl => Number.isInteger(fl) && fl >= 0))].sort((a, b) => a - b);
        const label = floors.length > 1 ? `#${floors[0]}–#${floors[floors.length - 1]}` : (floors.length === 1 ? `#${floors[0]}` : '归档单元');
        backdropTotal++;
        if (cached?.digestMatches) backdropReady++;
        else backdropPending++;
        if (coexistBackdropItems.length < 60) {
            const rec = cached?.record || null;
            const status = cached?.digestMatches ? (rec?.clean ? 'clean' : 'ready') : (cached ? 'stale' : 'pending');
            coexistBackdropItems.push({
                key: source.key,
                label,
                batches: Array.isArray(source.contributingBatches) ? [...source.contributingBatches] : [],
                floors,
                status,
                originalText: String(source.text || '').trim().slice(0, 4000),
                publicBackdrop: rec ? String(rec.publicBackdrop || '').slice(0, 4000) : '',
                gatedDetails: rec && Array.isArray(rec.gatedDetails)
                    ? rec.gatedDetails.slice(0, 20).map(d => ({
                        text: String(d?.text || '').slice(0, 1000),
                        factIds: Array.isArray(d?.factIds) ? [...d.factIds] : [],
                        secret: d?.secret !== false
                    }))
                    : [],
                model: rec?.model || '',
                updatedAt: Number(rec?.updatedAt) || 0
            });
        }
    }
    return {
        book: name,
        validSources: valid.length,
        verifiedBatches,
        coexistBackdrops: { total: backdropTotal, ready: backdropReady, pending: backdropPending },
        ...(coexistBackdropItems.length ? { coexistBackdropItems } : {}),
        units: units.length - inputOnlyUnits,
        inputOnlyUnits,
        noFactsUnits,
        ...floorStatusLists(states),
        converted,
        backfillConverted,
        realtimeCovered,
        pending,
        gapFloors,
        ...(filteredFloors.length ? { filteredFloors } : {}),
        ...(summaryBackedFloors.length ? { summaryBackedFloors } : {}),
        emptyRealtimeFloors,
        stale: stale.length,
        stalePersonalRepair: staleRepair.length,
        partial,
        ledger,
        openThreads: pendingThreads,
        possibleOverlap: overlaps,
        note: haroFollowups ? '约定与伏笔由哈啰管理，旧未决清单保留在原书。' : '作者视角诊断，未注入角色提示；伏笔匹配仅为字面线索，不自动改写三红数据。'
    };
}

export function acceptTransamArchiveGaps(ctx, bookName, book, graph, { storyFilter = null } = {}) {
    if (!ctx || !bookName || !book || !graph) return { acceptedFloors: [], acceptedUnits: 0 };
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const valid = bookSources(bookName, book, chat);
    if (!valid.length) return { acceptedFloors: [], acceptedUnits: 0 };
    const compiled = compileBackfillStoryFilter(storyFilter);
    if (!compiled.valid) throw invalidStoryFilterError(compiled);

    const before = inspectTransamArchive(ctx, bookName, book, graph, { requireKnowledge: true, storyFilter });
    const filteredSet = new Set(before.filteredFloors || []);
    const targetFloors = (before.gapFloors || []).filter(fl => !filteredSet.has(fl));
    const idx = buildFloorCoverageIndex(graph, { requireKnowledge: true });
    const acceptedFloors = [];
    let acceptedUnits = 0;

    for (const floor of targetFloors) {
        const row = chat[floor];
        if (!row || row.is_user) continue;
        const stamp = floorStamp(row);
        const swipe = row.swipe_id ?? 0;
        let floorChanged = false;
        for (const ev of graph.events?.values() || []) {
            if (!ev || ev.backfill || ev.npcRepair || ev.sourceDeleted || ev.messageId !== floor) continue;
            if (ev.floorStamp && ev.floorStamp !== stamp) continue;
            if (ev.swipe != null && ev.swipe !== swipe) continue;
            if (ev.reviewPending || ev.incompleteExtraction || ev.rejectedPairs?.length || ev.refusedGrantCount) {
                delete ev.reviewPending;
                delete ev.incompleteExtraction;
                delete ev.rejectedPairs;
                delete ev.refusedGrantCount;
                ev.manualAccepted = true;
                floorChanged = true;
            }
        }
        const raw = buildRawFloorSource(floor, row, stamp, compiled);
        if (raw.ok) {
            for (const part of splitSource(raw.source, '')) {
                const unit = resolveBackfillUnit(graph, { ...part, swipe }, idx);
                const st = backfillUnitStatus(graph, unit, idx);
                if (settledUnit(st)) continue;
                const existing = graph.events.get(unit.key);
                const matchesExisting = Boolean(
                    existing && !existing.sourceDeleted && existing.backfill &&
                    !existing.backfill.book && !existing.backfill.sourceDeleted &&
                    existing.backfill.stamp === unit.stamp &&
                    (existing.backfill.swipe == null || existing.backfill.swipe === swipe)
                );
                if (matchesExisting) {
                    delete existing.reviewPending;
                    delete existing.backfill.rejectedFactIds;
                    delete existing.backfill.refusedGrantCount;
                    existing.backfill.manualAccepted = true;
                    if (idx.usableEvents.has(unit.key)) {
                        existing.backfill.usable = true;
                        existing.backfill.archiveComplete = true;
                    } else {
                        delete existing.backfill.archiveComplete;
                        delete existing.backfill.attemptOnly;
                        existing.backfill.usable = false;
                        existing.backfill.noNewFacts = true;
                    }
                } else {
                    graph.events.set(unit.key, {
                        id: unit.key,
                        messageId: floor,
                        participants: [],
                        backfill: {
                            stamp: unit.stamp,
                            swipe,
                            refs: unit.refs,
                            book: '',
                            noNewFacts: true,
                            manualAccepted: true
                        }
                    });
                }
                floorChanged = true;
            }
        }
        if (floorChanged) acceptedFloors.push(floor);
    }

    const nextIdx = buildFloorCoverageIndex(graph, { requireKnowledge: true });
    for (const source of valid) {
        const cov = assessTransamSourceCoverage(source, bookName, graph, chat, { requireKnowledge: true, index: nextIdx, storyFilter });
        if (cov.complete || cov.status === 'no_new_facts' || cov.status === 'input_only') continue;
        for (const unit of splitSource(source, bookName)) {
            const ev = graph.events.get(unit.key);
            const r = ev?.backfill;
            if (!r || r.sourceDeleted || ev.sourceDeleted || r.book !== bookName || r.stamp !== unit.stamp) continue;
            if (r.archiveComplete === false && nextIdx.usableEvents.has(unit.key)) {
                delete ev.reviewPending;
                delete r.rejectedFactIds;
                delete r.refusedGrantCount;
                r.usable = true;
                r.archiveComplete = true;
                r.manualAccepted = true;
                acceptedUnits++;
            }
        }
    }

    if (acceptedFloors.length || acceptedUnits) {
        graph.graphVersion = (Number(graph.graphVersion) || 0) + 1;
        graph.rebuildDerivedIndexes?.();
    }
    return { acceptedFloors, acceptedUnits };
}
