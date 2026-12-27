// Haro runtime · Match generation attempts to replies, settle receipts and reminders.
import { isOpeningResponse } from './opening_turn.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp } from './floor_source.js';
import { floorState, promptState, scoreState, storeState } from './runtime_state.js';
import { graph } from './runtime_session.js';
import { logFloorStamp, memoryLogStore } from './diagnostics.js';
import { currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { getContext } from '../../../extensions.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { initFloorSwipeMap } from './branch_sync.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { enqueueAutoRecallJudge, isRecallEntryAlreadyRated, rememberSettledRecallLog } from './judge_queue.js';
import { judgePrefix } from './turn_identity.js';

export function resolvePendingRecallTarget(ctx, captured, rawCandidateIdx = null, { requireChangedStamp = false } = {}) {
    if (!captured || !ctx || captured.chatId !== ctx.chatId || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
        return null;
    }
    if (captured.createdAt && (Date.now() - captured.createdAt) > 15 * 60 * 1000) {
        return null;
    }
    const isValidAssistantFloor = (idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= ctx.chat.length) return false;
        const msg = ctx.chat[idx];
        // A streaming ENDED can precede RECEIVED with just a placeholder.
        // Leave the pending log for the actual answer.
        if (!isOpeningResponse(msg) || msg.is_system) return false;
        if (requireChangedStamp && captured.beforeFloorStamp && idx === captured.expectedFloor) {
            if (floorStamp(msg) === captured.beforeFloorStamp) return false;
        }
        return true;
    };

    const hasExplicitCandidate = rawCandidateIdx !== null && rawCandidateIdx !== undefined && rawCandidateIdx !== '';
    if (hasExplicitCandidate) {
        const candIdx = Number(rawCandidateIdx);
        if (!Number.isInteger(candIdx)) return null;
        if (candIdx === captured.expectedFloor && isValidAssistantFloor(candIdx)) return candIdx;
        if (Math.abs(candIdx - captured.expectedFloor) <= 1 && isValidAssistantFloor(candIdx)) {
            const minAllowed = Number.isInteger(captured.baseChatLen) ? Math.max(0, captured.baseChatLen - 1) : 0;
            if (candIdx >= minAllowed) return candIdx;
        }
        return null;
    }

    if (isValidAssistantFloor(captured.expectedFloor)) return captured.expectedFloor;
    const lastAssistantIdx = ctx.chat.findLastIndex(m => m && !m.is_user && !m.is_system);
    if (lastAssistantIdx >= 0 && Math.abs(lastAssistantIdx - captured.expectedFloor) <= 1 && isValidAssistantFloor(lastAssistantIdx)) {
        const minAllowed = Number.isInteger(captured.baseChatLen) ? Math.max(0, captured.baseChatLen - 1) : 0;
        if (lastAssistantIdx >= minAllowed) return lastAssistantIdx;
    }
    return null;
}

// Some hosts generate a new candidate without sending MESSAGE_SWIPED first.
// Remember the outgoing branch before refreshing the floor map, then archive it
// once inside the write queue even when both completion events are delivered.
export function captureGeneratedSwipe(captured, floor, next) {
    if (captured?.triggerType !== 'swipe' || captured.expectedFloor !== floor) return;
    const prev = floorState.floorSwipeMap.get(floor);
    if (prev === undefined || prev === next) return;
    captured.outgoingBranch = { floor, prev, next, stamp: floorState.lastChatFloorStamps[floor]?.split('#',1)[0] };
}

export function archiveGeneratedSwipe(captured) {
    if (!captured?.outgoingBranch) return false;
    const {floor, prev, next, stamp} = captured.outgoingBranch;
    delete captured.outgoingBranch;
    graph.switchSwipeBranch(floor, prev, next, () => false, stamp);
    return true;
}

// Keep display totals independent from recallLog (actual mentions) and the
// bounded diagnostic log. Receipts are scoped to a completed, verified request.
export function recordCompletedRecall(ctx, captured, floor, delivered) {
    if (!captured?.recallLogId || captured.expectedFloor !== floor ||
        captured.chatId !== ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId) return false;
    const id = captured.recallLogId;
    const replaced = ['regenerate','swipe'].includes(captured.triggerType);
    const removed = replaced && graph.discardVerifiedRecallsAt(floor,id);
    const rows = memoryLogStore.verifiedRecalls(ctx.chatId,ctx.chat,logFloorStamp,graph,id);
    // The reply was bound to this branch before reaching either completion
    // path. A reminder may be the only item sent, even with no fact rows.
    const reminded = delivered && captured.sentReminders?.length && getSettings().autoCommitments !== false &&
        graph.recordCommitmentReminders(floor, captured.sentReminders);
    return graph.recordVerifiedRecalls(rows) > 0 || removed || Boolean(reminded);
}

// Some hosts finish without MESSAGE_RECEIVED. A render callback can occur
// during streaming, so wait for the end event if that event is available.
export function persistFallbackRecall(captured) {
    if (!captured?.recallLogId || !captured.replySettled) return;
    const {chatId,recallLogId,expectedFloor} = captured;
    captureGeneratedSwipe(captured, expectedFloor, getContext()?.chat?.[expectedFloor]?.swipe_id ?? 0);
    return enqueueGraphWrite(chatId,async()=>{
        const ctx = getContext();
        if (ctx?.chatId !== chatId || !memoryLogStore.hasCompletedReply(chatId,recallLogId,ctx.chat,logFloorStamp)) return;
        const archived = archiveGeneratedSwipe(captured);
        if (recordCompletedRecall(ctx,captured,expectedFloor,captured.replyVerified) || archived) {
            initFloorSwipeMap(ctx.chat);
            await persistCurrentGraph(chatId);
            if (currentChatId() === chatId) refreshMemoryPanel();
        }
    });
}

// Bind the actual reply independently of graph extraction or local storage
// failures. Only the serial worker may send a score request, after ingest.
export function bindRecallReply(ctx, captured, floor, { allowEmpty = false } = {}) {
    if (!captured?.recallLogId || captured.chatId !== ctx.chatId || !getSettings().enabled) return;
    const msg = ctx.chat[floor];
    const prose = extractQueryFloorText(msg, currentStoryFilter(), floor).text.trim();
    const entry = prose && memoryLogStore?.attachReply(ctx.chatId, captured.recallLogId, prose, {
        chat:ctx.chat, floor, stamp:logFloorStamp
    });
    const bound = Boolean(entry?.replyStamp);
    if (bound || allowEmpty) {
        captured.replySettled = true;
        captured.replyVerified = entry?.deliveryStatus === 'sent';
    }
    return {prose, bound};
}

export function finishRecallReply(captured, { allowEmpty = false } = {}) {
    const id = captured?.recallLogId;
    if (!id || !captured.replySettled || scoreState.settledRecallLogIds.has(id) ||
        captured.chatId !== currentChatId() || captured.chatId !== storeState.activeGraphChatId) return;
    const entry = memoryLogStore.getEntry(captured.chatId, id);
    if (!entry) return;
    if (!allowEmpty && !entry.replyStamp) return;
    rememberSettledRecallLog(id);
    const settings = getSettings();
    if (settings.enabled && settings.autoJudgeRecall === true) {
        if (!entry.recallSkipped && !isRecallEntryAlreadyRated(entry)) {
            memoryLogStore.retainJudge?.(captured.chatId,id);
            scoreState.judgeTickets.set(id,{chatId:captured.chatId,route:captured.analysisRoute,
                prefix:judgePrefix(getContext(),entry.floor)});
        }
        enqueueAutoRecallJudge(captured.chatId, id);
    }
    else refreshMemoryPanel();
}

export function settlePendingRecallFallback(sourceEvent, rawCandidateIdx = null) {
    const captured = promptState.pendingRecallContext;
    if (!captured || captured.replySettled) return false;
    const s = getSettings();
    if (!s.enabled) return false;
    const ctx = getContext();
    const chatId = ctx?.chatId;
    if (!chatId || captured.chatId !== chatId) return false;
    const matchedFloor = resolvePendingRecallTarget(ctx, captured, rawCandidateIdx, { requireChangedStamp: true });
    if (matchedFloor === null) return false;

    log(`回复落定兜底触发（${sourceEvent}，#${matchedFloor}楼）`);
    bindRecallReply(ctx,captured,matchedFloor);
    finishRecallReply(captured);
    return true;
}
