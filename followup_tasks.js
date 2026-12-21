// Haro runtime · Commitment and narrative handoff checks.
import { getContext } from '../../../extensions.js';
import { archiveState, floorState, jobState, storeState, syncHooks } from './runtime_state.js';
import { currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { boundedTurnWait, rubyBusy, turnBusy } from './turn_lifecycle.js';
import { followupScope, followupSources, stageFollowups } from './followup_review.js';
import { legacyFollowups, ownedLegacyBook } from './followup_legacy.js';
import { openGraphThreads } from './archive_coverage.js';
import { rowData } from './floor_source.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { enqueueGraphWrite, commitStagedGraph } from './graph_commit.js';
import { graph } from './runtime_session.js';
import { canReadRealtimeReply, turnEvidence } from './turn_source.js';
import { recordMemoryOp, traceFlow } from './diagnostics.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { failedTail } from './task_readiness.js';
import { analysisSnapshot } from './analysis_snapshot.js';

// TRANS-AM holds the summary lock until this write completes. Never wait
// for prepareAnalysis() or for the batch event inside this callback.
function followupSession(chatId, chat, bookName, legacy) {
    const ctx = getContext();
    if (!chatId || storeState.activeGraphChatId !== chatId || ctx?.chatId !== chatId || ctx.chat !== chat ||
        !getSettings().enabled || archiveState.backfillJob || rubyBusy(chatId) || floorState.floorWrite || ownedLegacyBook(ctx) !== bookName) return false;
    const ta = detectTransAmPresence(ctx, globalThis);
    return ta.modules.haroFollowups === true && (legacy
        ? !ta.busy && getSettings().autoCommitments !== false
        : ta.busy && ta.modules.followupReview === true);
}

function storeFollowups(chatId, chat, active, collect) {
    return enqueueGraphWrite(chatId, async () => {
        if (!active()) return false;
        const settings = getSettings(), version = graph.graphVersion;
        const filter = currentStoryFilter(settings);
        const sources = followupSources(graph, chat, (raw, floor) =>
            canReadRealtimeReply(chat[floor], true) ? turnEvidence(raw, floor, filter).prose : '');
        const {items, legacy, batch} = collect(sources, filter);
        if (!legacy && !items.length) return true;
        const {staged, report} = stageFollowups(graph, items, sources, settings.autoCommitments !== false);
        const {applied, promises, threads} = report;
        if (legacy) {
            staged.followupImport = {...legacy, applied};
            staged.graphVersion++;
        }
        if (!legacy) traceFlow('review',chat.length-1,{facts:applied});
        if (applied || legacy) {
            if (!active() || graph.graphVersion !== version) return false;
            const data = staged.serialize({binaryEmbeddings:true});
            if (floorState.lastChatFloorStamps.length) data._floorStamps = floorState.lastChatFloorStamps.map(s => s.split('#',1)[0]);
            if (!await commitStagedGraph(chatId,data,{version,valid:active,targetGraph:staged})) return false;
            graph.facts = staged.facts;
            graph.commitments = staged.commitments;
            graph.commitmentSeq = staged.commitmentSeq;
            graph.followupImport = staged.followupImport;
            graph.graphVersion = staged.graphVersion;
        }
        const total = legacy?.total ?? items.length;
        const duplicates = legacy?.duplicates ?? 0;
        const skipped = total - applied - duplicates;
        recordMemoryOp(chatId, {
            opType:'followup_review',
            title:legacy ? '三红旧未决事项核对' : '三红大总结 · 约定与伏笔查漏',
            summary:`核对 ${total} 条 · 约定更新 ${promises} 条 · 伏笔更新 ${threads} 条` +
                (duplicates ? ` · 已有或已结清 ${duplicates} 条` : '') +
                (skipped ? ` · 未采纳 ${skipped} 条` : '') + (legacy ? '。原书保留。' : ''),
            stats:{batch, total, promises, threads, duplicates, skipped}
        });
        return true;
    });
}

export async function applyFollowupReview(request = {}) {
    const {chatId, bookName, batch, floors, items, isCurrent, signal} = request;
    const chat = getContext()?.chat;
    if (!chatId || !bookName || !batch || !Array.isArray(chat) || !Array.isArray(floors) ||
        !floors.length || !Array.isArray(items) || typeof isCurrent !== 'function') return false;
    const accepted = new Set(floors);
    const epoch = jobState.turnQueueEpoch;
    const live = () => {
        try {
            return !signal?.aborted && epoch === jobState.turnQueueEpoch && followupSession(chatId, chat, bookName, false) &&
                isCurrent() === true && floors.every(i => Number.isSafeInteger(i) && i >= 0 && chat[i] &&
                    rowData(chat[i]).mark?.batch === batch);
        } catch { return false; } // The preset may have been unloaded during storage.
    };
    try {
        if (!live()) return false;
        const ok = await storeFollowups(chatId, chat, live, () => ({
            batch, items:items.filter(item => accepted.has(item?.floor))
        }));
        if (ok && live()) {
            syncHooks.syncHaroBridgeState();
            refreshMemoryPanel();
            return true;
        }
    } catch (error) { log('大总结约定与伏笔核对失败', error?.message); }
    return false;
}

// Empty reads are cached only for the current session. Persist a receipt
// for a nonempty ledger so that replay cannot undo a manual correction.
const legacyChecks = new WeakMap();
export async function checkLegacyFollowups() {
    const ctx = getContext(), chatId = ctx?.chatId, chat = ctx?.chat;
    if (!chatId || !chat?.length || !graph.facts.size || typeof ctx.loadWorldInfo !== 'function' ||
        getSettings().autoCommitments === false || !ctx.chatMetadata?.ta_big_summary_v1?.ownerChatId) return;
    const bookName = ownedLegacyBook(ctx);
    if (!bookName) return;
    const scope = followupScope(chatId, bookName);
    if (graph.followupImport?.scope === scope) return;
    const prior = legacyChecks.get(chat);
    if (prior?.scope === scope) return prior.job;
    const epoch = jobState.turnQueueEpoch;
    const active = () => epoch === jobState.turnQueueEpoch && followupSession(chatId, chat, bookName, true);
    if (turnBusy(chatId) || !active()) return;
    const entry = {scope};
    legacyChecks.set(chat, entry);
    entry.job = (async () => {
        try {
            const book = await boundedTurnWait(ctx.loadWorldInfo(bookName), 3500, jobState.turnController?.signal);
            if (!book || !active() || turnBusy(chatId)) return;
            const ok = await storeFollowups(chatId, chat, active, (sources, storyFilter) => {
                const result = legacyFollowups({graph, context:getContext(), bookName, book, storyFilter, ...sources});
                if (!result.eligible) return {items:[]};
                return {items:result.items, legacy:{scope,total:result.total,duplicates:result.duplicates}};
            });
            if (ok && active()) {
                entry.done = true;
                if (graph.followupImport?.scope === scope) {
                    syncHooks.syncHaroBridgeState();
                    refreshMemoryPanel();
                }
            }
        } catch (error) {
            if (error?.name !== 'AbortError') log('旧未决事项暂时无法核对', error?.message);
        } finally {
            if (!entry.done && legacyChecks.get(chat) === entry) legacyChecks.delete(chat);
        }
    })();
    await entry.job;
}

// The preset reads totals on panel refresh, never a second copy of the records.
const followupCounts = new WeakMap();
export function followupOverview(chatId) {
    if (!chatId || chatId !== currentChatId() || chatId !== storeState.activeGraphChatId ||
        !getSettings().enabled || turnBusy(chatId) || failedTail(chatId)) return null;
    const atFloor = getContext().chat.length - 1;
    let cached = followupCounts.get(graph.facts);
    if (cached?.version !== graph.graphVersion || cached.chatId !== chatId || cached.atFloor !== atFloor) {
        const pending = graph.listCommitments({atFloor}).filter(c => ['open', 'progress', 'partial'].includes(c.status)).length;
        const threads = openGraphThreads(graph, atFloor).length;
        cached = { version:graph.graphVersion, chatId, atFloor, pending, threads };
        followupCounts.set(graph.facts, cached);
    }
    return { pending:cached.pending, threads:cached.threads };
}

// Handover is an author action. Share only source-verified common knowledge,
// never the unrestricted counts' underlying records or an individual view.
export function publicFollowups(chatId) {
    const ctx = getContext();
    const settings = getSettings();
    if (!chatId || chatId !== currentChatId() || chatId !== storeState.activeGraphChatId ||
        !settings.enabled || turnBusy(chatId) || failedTail(chatId)) return '';
    const snapshot = analysisSnapshot({
        graph, context: ctx, activeChat: storeState.activeGraphChatId, enabled: true, busy: false, access: settings.analysisAccess
    }, { chatId, toIndex: ctx.chat.length - 1, perspective: 'public', writing: true, followupsOnly: true, maxChars: 1200 });
    return (snapshot?.writer?.rows || []).map(row =>
        '- ' + (row.kind === 'promise' ? '待兑现约定' : '伏笔') + ' · ' + row.text).join('\n');
}
