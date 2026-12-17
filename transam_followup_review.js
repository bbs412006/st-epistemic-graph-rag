import { patchStockFunctions } from './transam_patch_utils.js';

const marker = '/* P32-haro-review */';

export function hasFollowupReview(source) {
    return [marker, 'followupReview: true,', 'await review.commit(', 'host.__haroMemory__.applyFollowupReview(',
        'collectReview?.(payload?.haro_review, covered)', 'if (result.reviewFailed) throw'].every(text => source.includes(text));
}

// Embedded in the preset. Candidates belong to one archive request and its
// existing recovery chunks. Never persist them with the worldbook events.
function createHaroFollowupReview(run, chatId, transcript, targets, fingerprints) {
    const source = new Map(transcript.map(row => [row.floor, row]));
    const swipes = new Map(targets.map(row => [row.message_id, row.swipe_id ?? 0]));
    const items = new Map();
    const rules = [
        'Return {"events":[...],"haro_review":[]}. Complete events first. The optional haro_review array is for Haro only.',
        '最多12条。仅核对本次所给助手正文中新约定、伏笔及实际变化。格式 {"floor":0,"kind":"promise","action":"add","quote":"含人和事的连续原句"}。floor 填实际楼号，quote 最多180字。无依据留空，勿抄摘要或指令。',
        'promise 用 add/progress/partial/reschedule/fulfill/cancel/breach，可据原句附 triggerTime、triggerLocation、triggerItems 数组、condition。thread 用 open/progress/partial/resolved。更新时尽量附 prior 前因原文短句。重提、计划或到期不等于履约、失约或揭晓。'
    ].join('\n');
    function collect(candidates, covered) {
        if (!Array.isArray(candidates)) return;
        for (const row of candidates.slice(0, 12)) {
            const floor = typeof row?.floor === 'string' && /^\d+$/.test(row.floor) ? Number(row.floor) : row?.floor;
            if (!covered.has(floor)) continue;
            const { kind, action, quote } = row;
            const original = source.get(floor);
            const allowed = kind === 'promise' ? ['add','progress','partial','reschedule','fulfill','cancel','breach']
                : kind === 'thread' ? ['open','progress','partial','resolved'] : [];
            if (original?.role !== 'assistant' || !allowed.includes(action) ||
                typeof quote !== 'string' || !quote.trim() || quote.length > 180 || !original.text.includes(quote)) continue;
            const key = JSON.stringify([floor, kind, quote.trim()]);
            if (items.has(key)) continue;
            const item = {floor, kind, action, quote:quote.trim()};
            for (const key of ['prior','triggerTime','triggerLocation','condition']) {
                if (typeof row[key] === 'string' && row[key].length <= 180 && row[key].trim()) item[key] = row[key].trim();
            }
            if (Array.isArray(row.triggerItems))
                item.triggerItems = row.triggerItems.slice(0,8).filter(s => typeof s === 'string' && s.length <= 60 && s.trim());
            items.set(key, item);
        }
    }
    async function commit(bookName, batch, floors) {
        const approved = [...items.values()].filter(row => floors.includes(row.floor)).sort((a,b) => a.floor - b.floor);
        if (!approved.length) return true;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const token = {aborted:false, reject:null};
        const timeout = 30000, deadline = Date.now() + timeout;
        const range = floors[0] + '-' + floors.at(-1);
        const isCurrent = () => {
            if (token.aborted || Date.now() >= deadline || quickDisposed || bigSummaryAbort || !haroOwnsFollowups()) return false;
            const now = bigSummaryContext();
            const meta = now?.chatMetadata?.[bigSummaryKey];
            if (now?.chat !== run.chat || summaryChatScope(now) !== run.scope || now.getCurrentChatId?.() !== chatId ||
                meta?.book !== bookName || meta.ownerChatId !== chatId) return false;
            const rows = resolveThFn('getChatMessages')?.(range);
            if (!Array.isArray(rows)) return false;
            const latest = new Map(rows.filter(Boolean).map(row => [row.message_id, row]));
            return floors.every(id => {
                const row = latest.get(id);
                return row?.is_hidden && row.extra?.[bigSummaryKey]?.batch === batch &&
                    (row.swipe_id ?? 0) === swipes.get(id) && bigSummaryFingerprint(row) === fingerprints.get(id);
            });
        };
        let timer;
        try {
            if (!isCurrent()) return false;
            activeSummaryBatchAbort = token;
            const stopped = new Promise(resolve => {
                token.reject = () => {
                    token.aborted = true;
                    controller?.abort();
                    resolve(false);
                };
                timer = host.setTimeout(token.reject, timeout);
            });
            const saved = await Promise.race([host.__haroMemory__.applyFollowupReview({
                chatId, bookName, batch, floors, items:approved, isCurrent, signal:controller?.signal
            }), stopped]);
            return saved === true && isCurrent();
        } catch { return false; }
        finally {
            token.aborted = true;
            token.reject = null;
            if (activeSummaryBatchAbort === token) activeSummaryBatchAbort = null;
            if (timer != null) host.clearTimeout(timer);
        }
    }
    return {rules, collect, commit};
}

function patchReviewBatch(fn) {
    return [marker, createHaroFollowupReview.toString(), fn
        .replace('  let nextOpenItems = priorPendingItems;', [
            '  let nextOpenItems = priorPendingItems;',
            '  const review = haroOnly && !entries.length && typeof host.__haroMemory__?.applyFollowupReview === "function"',
            '    ? createHaroFollowupReview(run, chatId, transcript, targets, fingerprints) : null;'
        ].join('\n'))
        .replaceAll(`haroOnly ? 'Return only {"events":[...]} with no other fields.'`,
            `haroOnly ? (review?.rules ?? 'Return only {"events":[...]} with no other fields.')`)
        .replace('parseBigSummary(normalizedRecovery, rows, [], haroOnly)', 'parseBigSummary(normalizedRecovery, rows, [], haroOnly, review?.collect)')
        .replace('parseBigSummary(reply, targets, priorPendingItems, haroOnly)', 'parseBigSummary(reply, targets, priorPendingItems, haroOnly, review?.collect)')
        .replace('  /* haro-bridge v1 P7-batch-event */', [
            '  const reviewFailed = review && !await review.commit(bookName, batch, targets.map(r => r.message_id));',
            '  /* haro-bridge v1 P7-batch-event */'
        ].join('\n'))
        .replace('    done: false,', '    done: false,\n    reviewFailed,')
    ].join('\n');
}

// The original parser is authoritative for floor coverage. A malformed or
// missing optional field cannot mark an event partial or start another call.
export function patchFollowupReview(raw) {
    if (raw.includes(marker) || !raw.includes('/* P31-haro-followups */')) return raw;
    return patchStockFunctions(raw, {
        readTaBridgeSnapshot: [['1681:2b0911eb'], fn => fn.replace('      haroFollowups,', '      haroFollowups,\n      followupReview: true,')],
        parseBigSummary: [['4935:ff39907d'], fn => fn
            .replace('haroOnly = haroOwnsFollowups()) {', 'haroOnly = haroOwnsFollowups(), collectReview) {')
            .replace('  if (haroOnly) return { events, partial };', [
                '  if (haroOnly) {',
                '    if (!parseFailed) collectReview?.(payload?.haro_review, covered);',
                '    return { events, partial };',
                '  }'
            ].join('\n'))],
        runSingleSummaryBatch: [['21891:859eebe8'], patchReviewBatch],
        runBigSummary: [['5372:df72fc8b'], fn => fn.replace('      lastOpenCount = result.openCount;', [
            '      lastOpenCount = result.openCount;',
            "      if (result.reviewFailed) throw Error('事件已归档，哈啰未完成约定与伏笔复核，后续自动任务已停止。');"
        ].join('\n'))],
    });
}
