// Haro runtime · Greeting deferral and first playable reply.
import { canReadRealtimeReply, pendingSilentTurn, reconcileLiveTurnSource, silentFailureMatches, silentSource } from './turn_source.js';
import { floorStamp, missingFoldedOriginal, rowData } from './floor_source.js';
import { buildState, jobState, promptState, recoveryHooks, storeState } from './runtime_state.js';
import { bindTurnConfig, changedTurnConfig, currentChatId, getSettings, log } from './runtime_config.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { graph } from './runtime_session.js';
import { traceFlow } from './diagnostics.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { watchTurnTask } from './turn_lifecycle.js';
import { getContext } from '../../../extensions.js';

// A character card can expose the first greeting at CHAT_CHANGED, send
// MESSAGE_RECEIVED(0, 'first_message') again and reuse the row on every swipe.
// A generated reply moved to #0 by a deletion is still a normal reply.
export function isCardOpening(first) {
    if (!canReadRealtimeReply(first) || first.gen_started || first.gen_finished) return false;
    // TRANS-AM may leave the previous swipe's backup on the live row.
    // Only a currently folded message (with or without its original) is history.
    return !missingFoldedOriginal(first) && rowData(first).text === (first.mes ?? '');
}

export function browsingOpening(rows) {
    return Array.isArray(rows) && isCardOpening(rows[0]) &&
        !rows.some((row, i) => i > 0 && row && !row.is_system && !row.is_hidden &&
            (row.mes?.trim?.() || row.extra?.media?.length || row.extra?.file));
}

// TauriTavern can emit MESSAGE_RECEIVED on a streaming error with the
// original "..." placeholder still in the assistant row.
export function isOpeningResponse(row) {
    if (!canReadRealtimeReply(row, true) || row.extra?.tool_invocations?.length) return false;
    const text = row.mes?.trim?.();
    return Boolean(text && text !== '...');
}

// On a failed send the player line may already be saved without a reply.
export function awaitingOpeningReply(rows) {
    return Array.isArray(rows) && isCardOpening(rows[0]) &&
        !rows.some((row, i) => i > 0 && isOpeningResponse(row));
}

// RECEIVED, ENDED, a swipe or an edit can all report the same reply while
// the greeting is being extracted. Keep only the current selection.
export function updateOpeningReply(ctx, floor, capturedRecall = null) {
    const batch = buildState.openingWork;
    if (!batch || batch.source.chatId !== ctx.chatId || batch.reply.floor !== floor) return false;
    if (!isOpeningResponse(ctx.chat[floor])) return true;
    if (!silentFailureMatches(ctx, batch.reply, true)) {
        batch.reply = silentSource(ctx, floor, true);
        batch.capturedRecall = capturedRecall;
    } else if (capturedRecall) {
        batch.capturedRecall = capturedRecall;
    }
    return true;
}

export function deferOpening(ctx) {
    if (!awaitingOpeningReply(ctx?.chat)) return false;
    if (ctx.chatId && ctx.chatId === storeState.activeGraphChatId) {
        buildState.deferredOpeningChatId = ctx.chatId;
        buildState.openingWork = null;
        recoveryHooks.forgetPendingTurn(0);
        // While the first response is being prepared keep the live swipe
        // identifier and receipt. No prompt/body checks are needed for #0.
        if (!browsingOpening(ctx.chat)) return true;
        jobState.preparingGeneration = null;
        jobState.lastSettledReply = null;
        promptState.pendingRecallContext = null;
        promptState.lastInterceptorSnapshot = null;
        promptState.regenerationSource = null;
    }
    return true;
}

// Only a delivered assistant reply can claim the pending greeting. Never
// hold the host's MESSAGE_RECEIVED event open for a provider request.
export function receiptKey(chatId) {
    return 'haro.received.'+floorStamp({mes:String(chatId)});
}
// More than one response may arrive while IndexedDB is busy. Do not let a
// later receipt erase an earlier one before either local write commits.
function readReceipts(key) {
    try {
        const data=JSON.parse(globalThis.localStorage?.getItem(key) || '[]');
        return (Array.isArray(data) ? data : [data]).slice(-32).filter(r=>r?.source);
    } catch { return []; }
}
export function saveReceipt(ctx,source) {
    const key=receiptKey(source.chatId);
    const receipt={key,uid:ctx.chatMetadata?.epistemic_graph_uid || '',source:bindTurnConfig(source),
        opening:buildState.deferredOpeningChatId===source.chatId ? silentSource(ctx,0):null};
    try {
        const queue=readReceipts(key).filter(r=>r.source.floor!==source.floor);
        globalThis.localStorage?.setItem(key,JSON.stringify([...queue.slice(-31),receipt]));
    } catch { /* graph journal still applies */ }
    return receipt;
}
export function forgetReceipt(ctx,receipt) {
    if (!receipt || ctx?.chatId!==receipt.source.chatId || storeState.unsavedGraph===receipt.source.chatId) return;
    const key=receiptKey(receipt.source.chatId);
    try {
        const ls=globalThis.localStorage;
        const queue=readReceipts(key).filter(r=>JSON.stringify(r)!==JSON.stringify(receipt));
        if (queue.length) ls?.setItem(key,JSON.stringify(queue));
        else ls?.removeItem(key);
    } catch { /* restricted storage */ }
}
export async function recoverReceipt(ctx) {
    if (!getSettings().enabled || !buildState.ingestReply) return;
    const queue=readReceipts(receiptKey(ctx.chatId));
    for (const receipt of queue) {
        if (currentChatId()!==ctx.chatId || storeState.activeGraphChatId!==ctx.chatId || !getSettings().enabled) return;
        const {source,opening}=receipt;
        if (source.chatId!==ctx.chatId || !Number.isInteger(source.floor) || source.floor<=0 ||
            (receipt.uid && receipt.uid!==ctx.chatMetadata?.epistemic_graph_uid) ||
            !silentFailureMatches(ctx,source) || (opening && !silentFailureMatches(ctx,opening))) continue;
        if (!pendingSilentTurn(ctx,source.floor) && !matchesTurn(realtimeEventAt(graph,source.floor),source) &&
            !buildState.failedSilentJobs.has(ctx.chatId+':'+source.floor)) {
            traceFlow('restored',source.floor);
            const live=silentSource(ctx,source.floor);
            if (source.route && source.rule && changedTurnConfig(source)) {
                for (const item of [opening,live].filter(Boolean)) {
                    if (matchesTurn(realtimeEventAt(graph,item.floor),item) || pendingSilentTurn(ctx,item.floor)) continue;
                    recoveryHooks.recordSilentFailure(item,recoveryHooks.retryLabels.switched,null,{stage:'config'});
                }
                await enqueueGraphWrite(ctx.chatId,()=>persistCurrentGraph(ctx.chatId));
            } else await watchTurnTask(ctx.chatId,()=>opening ? ingestFirstReply(ctx,live,null):buildState.ingestReply(ctx,live.floor,null));
        }
        forgetReceipt(ctx,receipt);
    }
}
export async function ingestFirstReply(ctx, reply, capturedRecall) {
    const {chatId, floor} = reply;
    buildState.deferredOpeningChatId = '';
    const source = silentSource(ctx, 0);
    const prior = realtimeEventAt(graph, 0);
    if (!source || !isCardOpening(ctx.chat[0]) || matchesTurn(prior, source) ||
        (!prior && graph.isCoveredFloor(0, ctx.chat[0], ctx.chat)) ||
        silentFailureMatches(ctx, buildState.failedSilentJobs.get(chatId + ':0'))) {
        return buildState.ingestReply(ctx, floor, capturedRecall);
    }
    const batch = buildState.openingWork = { source, reply, capturedRecall, profiles:[], ready:false };
    try {
        if (!pendingSilentTurn(ctx, 0)) await buildState.ingestReply(ctx, 0, null, batch);
    } catch {
        // A failed local opening write cannot swallow an already delivered reply.
        if (buildState.openingWork === batch && silentFailureMatches(getContext(), source)) {
            recoveryHooks.recordSilentFailure(source, '开场白写入或保存失败', null, {stage:'save'});
        }
    }
    batch.ready = true;
    return finishOpeningWork(batch);
}

export function finishOpeningWork(batch) {
    if (!batch?.ready || buildState.openingWork !== batch) return;
    const ctx = getContext();
    const {source, reply, capturedRecall} = batch;
    buildState.openingWork = null;
    if (!getSettings().enabled || storeState.activeGraphChatId !== source.chatId || currentChatId() !== source.chatId) return;
    const liveReply = silentSource(ctx, reply.floor, true);
    if (!liveReply || !isOpeningResponse(ctx.chat?.[reply.floor])) {
        traceFlow('rejected', reply.floor);
        return;
    }
    if (pendingSilentTurn(ctx, liveReply.floor) ||
        matchesTurn(realtimeEventAt(graph, liveReply.floor), liveReply)) return;
    // Host scripts (e.g. TRANS-AM / MVU / Tavern Helper) may rewrite #0 or #2
    // metadata in-place while #0 is saving without emitting MESSAGE_EDITED.
    // Still ingest the live first reply instead of silently dropping it.
    if (liveReply.stamp !== reply.stamp) traceFlow('rebound', liveReply.floor);
    const sameBranch = liveReply.swipe === reply.swipe &&
        liveReply.userStamp === reply.userStamp && liveReply.userSwipe === reply.userSwipe;
    const liveRecall = sameBranch ? capturedRecall : null;
    return watchTurnTask(source.chatId, () => buildState.ingestReply(ctx, liveReply.floor, liveRecall, batch)).catch(err => {
        log('首条回复写入失败', err?.name);
        if (getSettings().enabled && reconcileLiveTurnSource(getContext(), liveReply, { allowArchived: false }).ok) {
            recoveryHooks.recordSilentFailure(liveReply, '本地图谱写入或保存失败', null, {stage:'save'});
        }
    });
}
