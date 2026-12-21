// Plan raw and archive sources, split long text and preserve identities across deletions.
import { summaryBook, hasManualHideMark, missingFoldedOriginal, rowData, floorStamp, sourceHash } from './floor_source.js';
import { bookSources } from './archive_sources.js';
import { compileBackfillStoryFilter, extractAssistantStoryText, candidateBody } from './story_filter.js';
import { GHOST_HIDE_META_KEY } from './ghost_hide.js';

export function formatBackfillSkipSummary(diagnostics) {
    if (!diagnostics || !Array.isArray(diagnostics.skippedFloors) || !diagnostics.skippedFloors.length) return '';
    // Counts are not floor numbers. Use the same zero-based # notation as
    // the preview and keep progress messages bounded for long archives.
    const groups = [
        ['unclosedPlanCount', '计划标签未闭合，原文已保留', ['unclosed_plan']],
        ['includeMissCount', '未命中正文包含规则', ['include_miss']],
        ['includeEmptyCount', '命中包含规则但正文为空', ['include_empty']],
        ['excludedEmptyCount', '排除后为空', ['exclude_empty', 'excluded_empty']],
        ['defaultEmptyCount', '清理后为空', ['empty_after_default_strip']]
    ];
    const parts = [];
    for (const [key, reason, statuses] of groups) {
        const count = diagnostics[key];
        if (!(count > 0)) continue;
        const ids = diagnostics.skippedFloors.filter(row => statuses.includes(row.status))
            .map(row => row.floor ?? row.index).filter(Number.isInteger).sort((a,b) => a-b);
        const where = ids.length ? `（#${ids.slice(0,6).join('、#')}${ids.length > 6 ? '…' : ''}）` : '';
        parts.push(`${count} 条助手消息${reason}${where}`);
    }
    return parts.join('，') || `${diagnostics.skippedFloors.length} 条消息内容为空`;
}

export function formatEmptySmartBackfillMessage({ tailReserve = 0, diagnostics = null } = {}) {
    const reserve = Number.isFinite(Number(tailReserve)) && Number(tailReserve) > 0
        ? Math.floor(Number(tailReserve))
        : 0;
    const skipSummary = formatBackfillSkipSummary(diagnostics);
    const details = [];
    if (reserve > 0) details.push(`设置为保留最近 ${reserve} 楼原文`);
    details.push('当前没有可提取的旧楼或可核对总结条目');
    if (skipSummary) details.push(`跳过：${skipSummary}`);
    return `暂无可提取的旧记忆来源（${details.join('；')}）`;
}

function recordBackfillSkip(diagnostics, index, result, message, role) {
    if (!diagnostics || typeof diagnostics !== 'object') return;
    if (!Array.isArray(diagnostics.skippedFloors)) diagnostics.skippedFloors = [];
    const status = result?.status || 'unknown';
    diagnostics.skippedFloors.push({
        index,
        floor: index,
        name: message?.name || '',
        role,
        status,
        reason: result?.reason || '',
    });
    if (status === 'unclosed_plan') {
        diagnostics.unclosedPlanCount = (Number(diagnostics.unclosedPlanCount)||0)+1;
    } else if (status === 'include_miss') {
        diagnostics.includeMissCount = (Number(diagnostics.includeMissCount) || 0) + 1;
    } else if (status === 'include_empty') {
        diagnostics.includeEmptyCount = (Number(diagnostics.includeEmptyCount) || 0) + 1;
    } else if (status === 'exclude_empty' || status === 'excluded_empty') {
        diagnostics.excludedEmptyCount = (Number(diagnostics.excludedEmptyCount) || 0) + 1;
    } else if (status === 'empty_after_default_strip') {
        diagnostics.defaultEmptyCount = (Number(diagnostics.defaultEmptyCount) || 0) + 1;
    }
}

export function invalidStoryFilterError(result) {
    const reason = result?.reason || result?.error || '正文提取规则无效';
    return Object.assign(new Error(`正文提取规则无效：${reason}`), {
        code: 'INVALID_STORY_FILTER',
        errors: Array.isArray(result?.errors) ? result.errors : [reason],
        filterSignature: result?.filterSignature || 'invalid',
    });
}

export function planSources(ctx, bookName, book, onlyBook = false, { tailReserve = 0, storyFilter = null, diagnostics = null, rawFirst = false, approved = null } = {}) {
    const isOnlyBook = onlyBook === true || onlyBook === 'book';
    const sources = bookName && bookName === summaryBook(ctx) ? bookSources(bookName, book, ctx.chat) : [];
    const archived = new Set(sources.flatMap(s => s.refs.map(([i]) => i)));
    const archiveSources = new Set(sources);
    const rawFloors = new Set();
    const excludedFloors = new Set();
    const compiledFilter = compileBackfillStoryFilter(storyFilter);
    const diag = diagnostics && typeof diagnostics === 'object' ? diagnostics : null;
    if (diag) {
        diag.storyFilterSignature = compiledFilter.signature;
        diag.storyFilterConfigured = compiledFilter.configured;
        diag.storyFilterErrors = [...compiledFilter.errors];
        if (!Array.isArray(diag.skippedFloors)) diag.skippedFloors = [];
        for (const key of ['includeMissCount', 'includeEmptyCount', 'excludedEmptyCount', 'defaultEmptyCount']) {
            if (!Number.isFinite(diag[key])) diag[key] = 0;
        }
    }
    if (!isOnlyBook) {
        if (!compiledFilter.valid) throw invalidStoryFilterError(compiledFilter);
        const chatLen = Array.isArray(ctx.chat) ? ctx.chat.length : 0;
        const maxGapIndex = tailReserve > 0 ? Math.max(0, chatLen - tailReserve) : chatLen;
        ctx.chat.forEach((m, i) => {
            if (approved && i!==approved.floor) return;
            if (!m || m.is_user || i >= maxGapIndex || (!rawFirst && archived.has(i))) return;
            if (hasManualHideMark(m) || ((m.is_system || m.is_hidden) && m.extra?.[GHOST_HIDE_META_KEY] !== true && !archived.has(i))) {
                if (diag) (diag.hiddenFloors ??= []).push(i);
                return;
            }
            // Verified archive references allow reading hidden original story without unhiding it.
            // A compacted row without original text must not pretend to be exact evidence.
            if ((rawFirst || i === 0) && missingFoldedOriginal(m)) return;
            const { role, text } = rowData(m);
            if (role !== 'assistant') {
                if (text.trim()) { sources.push({ key: JSON.stringify(['chat', i]), refs: [[i, floorStamp(m)]], text: (m.name || role) + '：' + text }); rawFloors.add(i); }
                return;
            }
            const extracted = extractAssistantStoryText(text, compiledFilter, i);
            if (approved && extracted.status==='unclosed_plan' && approved.text &&
                candidateBody(text,compiledFilter,i)===approved.text && floorStamp(m)===approved.stamp &&
                (m.swipe_id??0)===approved.swipe) extracted.text=approved.text;
            if (!extracted.ok) throw invalidStoryFilterError(extracted);
            if (!extracted.text.trim()) {
                if (rawFirst && compiledFilter.configured) excludedFloors.add(i);
                recordBackfillSkip(diag, i, extracted, m, role);
                return;
            }
            sources.push({ key: JSON.stringify(['chat', i]), refs: [[i, floorStamp(m)]], text: (m.name || role) + '：' + extracted.text }); rawFloors.add(i);
        });
    }
    if (diag) diag.summary = formatBackfillSkipSummary(diag);
    // Keep all refs for fingerprint checks, but an input must never trigger
    // a fallback to the entire summary. Explicit book mode reads summaries.
    const selected = isOnlyBook ? sources : sources.filter(s => !archiveSources.has(s) ||
        (s.refs.some(([i]) => !ctx.chat[i]?.is_user && !rawFloors.has(i)) &&
            !s.refs.some(([i]) => excludedFloors.has(i))));
    return selected.filter(s => s.text.trim()).sort((a,b) => a.refs[0][0]-b.refs[0][0])
        .flatMap(s => splitSource(s, archiveSources.has(s) ? bookName : ''));
}

export function previewBackfillFloor(message, storyFilter = null, floorIndex = null) {
    if (!message || typeof message !== 'object') {
        return {
            raw: '',
            text: '',
            reason: '楼层不存在或为空，无内容可预览',
            ok: false,
            status: 'missing_message',
            role: null,
            errors: [],
            filterSignature: 'default',
        };
    }
    const { role, text } = rowData(message);
    const compiled = compileBackfillStoryFilter(storyFilter);
    if (role === 'assistant') {
        if (floorIndex === 0 && compiled.valid && missingFoldedOriginal(message)) {
            return {
                raw: text, text: '', role, ok: true, errors: [],
                status: 'compact_only', reason: '开局楼仅剩折叠摘要，无法提取原文',
                segmentCount: 0, matchedInclude: false, filterSignature: compiled.signature,
            };
        }
        const result = extractAssistantStoryText(text, compiled, floorIndex);
        const candidate=result.status==='unclosed_plan' && !hasManualHideMark(message) && !message.is_system &&
            !message.is_hidden && !missingFoldedOriginal(message) ? candidateBody(text,compiled,floorIndex) : '';
        return {
            ...(candidate && {candidate}),
            raw: text,
            text: result.text,
            reason: result.reason,
            ok: result.ok,
            status: result.status,
            role,
            errors: Array.isArray(result.errors) ? result.errors : [],
            segmentCount: result.segmentCount,
            matchedInclude: result.matchedInclude,
            filterSignature: result.filterSignature,
        };
    }
    return {
        raw: text,
        text,
        reason: role === 'user'
            ? '用户输入保留用于对话和检索，不应用正文提取规则，不单独回填'
            : '系统/旁白楼层保持原样，不应用正文提取规则',
        ok: true,
        status: role === 'user' ? 'user_preserved' : 'preserved',
        role,
        errors: Array.isArray(compiled.errors) ? compiled.errors : [],
        segmentCount: text.trim() ? 1 : 0,
        matchedInclude: false,
        filterSignature: compiled.signature,
    };
}

export function splitSource(s, book) {
    const units = [];
    for (let start = 0; start < s.text.length; start += 6000) {
        const partIndex = units.length;
        const text = s.text.slice(start, start + 6000);
        units.push({
            key: 'eg-backfill:' + s.key + ':' + partIndex,
            partIndex,
            text,
            refs: s.refs,
            ...(Array.isArray(s.contributingBatches) && s.contributingBatches.length ? { contributingBatches: s.contributingBatches } : {}),
            stamp: sourceHash(JSON.stringify([text, s.stableRefs || s.refs])).toString(16),
            book,
        });
    }
    return units;
}

export function backfillAttemptId(unit) {
    return unit.book ? unit.key : JSON.stringify([unit.refs, unit.partIndex, unit.swipe, sourceHash(unit.text)]);
}

// A deletion moves refs, but event IDs (also used by facts and grants) remain stable.
// Match on the live floor AND its fingerprint, then reproduce the original part's
// digest with its creation-time index. Never overwrite a different surviving row.
export function resolveBackfillUnit(graph, source, index = {}) {
    if (source.book || !source.key.startsWith('eg-backfill:["chat",') || source.refs?.length !== 1) return source;
    if (!index.rawUnits) {
        index.rawUnits = new Map();
        for (const [key, ev] of graph.events) {
            const receipt = ev.backfill;
            if (!receipt || receipt.book || receipt.sourceDeleted || receipt.refs?.length !== 1) continue;
            const match = /^eg-backfill:\["chat",(\d+)\]:(\d+)(?:@.*)?$/.exec(key);
            if (!match) continue;
            const [[floor, stamp]] = receipt.refs;
            const slot = JSON.stringify([floor, stamp, +match[2]]);
            if (!index.rawUnits.has(slot)) index.rawUnits.set(slot, []);
            index.rawUnits.get(slot).push({ key, origin: +match[1], receipt });
        }
    }
    const [[floor, stamp]] = source.refs;
    const slot = JSON.stringify([floor, stamp, source.partIndex]);
    for (const old of index.rawUnits.get(slot) || []) {
        if (source.swipe != null && old.receipt.swipe != null && source.swipe !== old.receipt.swipe) continue;
        const digest = sourceHash(JSON.stringify([source.text, [[old.origin, stamp]]])).toString(16);
        if (old.receipt.stamp === digest) return { ...source, key: old.key, stamp: digest };
    }
    const occupied = graph.events.get(source.key)?.backfill;
    if (!occupied || occupied.sourceDeleted) return source;
    // A verified edit/re-roll of this exact row retires the old receipt
    // atomically. Re-use the key even if the new response is empty.
    const ref = occupied.refs?.[0];
    if (ref?.[0] === floor && (ref[1] !== stamp ||
        (source.swipe != null && occupied.swipe != null && source.swipe !== occupied.swipe))) return source;
    // A different extraction filter can legitimately select a different passage.
    // Preserve the previous passage even if the new extraction yields nothing.
    const base = source.key.split('@')[0] + '@' + source.stamp;
    let key = base;
    for (let n = 1; graph.events.has(key); n++) key = base + '-' + n;
    return { ...source, key };
}

export function buildRawFloorSource(floor, msg, stamp, compiledFilter = null, diagnostics = null) {
    if (!msg) return { ok: false, reason: 'missing_msg' };
    if (missingFoldedOriginal(msg)) {
        return { ok: false, reason: 'compact_only' };
    }
    const raw = rowData(msg);
    if (!raw.text || !raw.text.trim()) return { ok: false, reason: 'empty_raw' };
    if (raw.role === 'assistant') {
        const extracted = extractAssistantStoryText(raw.text, compiledFilter, floor);
        if (!extracted.ok) {
            if (diagnostics !== undefined && compiledFilter && !compiledFilter.valid) {
                throw invalidStoryFilterError(extracted);
            }
            return { ok: false, reason: 'invalid_filter', extracted };
        }
        if (!extracted.text.trim()) {
            if (diagnostics) recordBackfillSkip(diagnostics, floor, extracted, msg, raw.role);
            return { ok: false, reason: 'filtered_empty', extracted };
        }
        return {
            ok: true,
            source: {
                key: JSON.stringify(['chat', floor]),
                refs: [[floor, stamp || floorStamp(msg)]],
                text: (msg.name || raw.role) + '：' + extracted.text
            }
        };
    }
    return {
        ok: true,
        source: {
            key: JSON.stringify(['chat', floor]),
            refs: [[floor, stamp || floorStamp(msg)]],
            text: (msg.name || raw.role) + '：' + raw.text
        }
    };
}

export function factSource(event) {
    if (event?.backfill || event?.npcRepair) return event.backfill || event.npcRepair;
    if (event?.floorStamp && Number.isInteger(event.messageId)) {
        return { refs: [[event.messageId, event.floorStamp]], swipe: event.swipe };
    }
    return null;
}

export function sameBackfillOrigin(a, b, floor) {
    if (!a.refs?.length || !b.refs?.length) return false;
    if (a.swipe != null && b.swipe != null && a.swipe !== b.swipe) return false;
    if (a.refs.length === b.refs.length && JSON.stringify(a.refs) === JSON.stringify(b.refs)) {
        return a.refs.some(([i, stamp]) => i === floor && stamp);
    }
    // A summary spans many rows, but a direct extraction can corroborate
    // only the exact stamped row where this fact was recorded.
    const summary = s => Boolean(s.book || s.sourceKind === 'summary');
    if (summary(a) === summary(b)) return false;
    const [raw, archive] = summary(a) ? [b, a] : [a, b];
    return raw.refs.length === 1 && raw.refs[0][0] === floor && raw.refs[0][1] &&
        archive.refs.some(([i, stamp]) => i === floor && stamp === raw.refs[0][1]);
}
