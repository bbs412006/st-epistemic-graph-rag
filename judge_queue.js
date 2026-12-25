// Haro runtime · Automatic and manual grades, delivery checks and transactional feedback.
import { archiveState, floorState, jobState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { logFloorStamp, memoryLogStore, recordMemoryOp, traceApiCall, traceFlow } from './diagnostics.js';
import { analysisRoute, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { canReadRealtimeReply } from './turn_source.js';
import { extractQueryFloorText } from './story_filter.js';
import { judgePrefix } from './turn_identity.js';
import { beginManualJob, finishManualJob, backgroundSuspended, boundedTurnWait, createLinkedAbort, judgeDeferred, notifyTurnWaiters, queueTurnTask, rubyBusy } from './turn_lifecycle.js';
import { drainDeferredSilentJobs, inheritPaused } from './task_recovery.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { analysisProvider, evaluateRecall } from './judge_tasks.js';
import { generateSummary } from './provider_api.js';
import { enqueueGraphWrite, commitStagedGraph } from './graph_commit.js';
import { graph } from './runtime_session.js';

export function judgeModelLabel(cfg = {}) {
    const mode = cfg?.mode || 'tavern';
    if (mode === 'openai-compatible') return cfg.model || '自定义副 API';
    if (mode === 'profile') return '酒馆连接档';
    return '酒馆主模型';
}

export function stopRecallJudgeJob() {
    if (!scoreState.recallJudgeJob) return false;
    scoreState.recallJudgeJob.stop = true;
    try { scoreState.recallJudgeJob.controller?.abort(); } catch { /* ignore */ }
    refreshMemoryPanel();
    return true;
}

export function isRecallEntryAlreadyRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    if (typeof memoryLogStore?.isRecallEntryRated === 'function') {
        return memoryLogStore.isRecallEntryRated(entry);
    }
    return entry.aiEval?.status === 'done';
}

export function rememberSettledRecallLog(logId) {
    if (!logId) return;
    scoreState.settledRecallLogIds.add(logId);
    if (scoreState.settledRecallLogIds.size > 200) {
        const first = scoreState.settledRecallLogIds.values().next().value;
        if (first) scoreState.settledRecallLogIds.delete(first);
    }
}
function releaseJudgeTicket(chatId,logId) {
    scoreState.judgeTickets.delete(logId);
    memoryLogStore?.releaseJudge?.(chatId,logId);
}
function currentJudgeProse(ctx, entry, settings = getSettings()) {
    const row = ctx?.chat?.[entry?.floor];
    if (!entry?.replyStamp || ctx?.chatId !== entry.chatId || !canReadRealtimeReply(row, true)) return '';
    const prose = extractQueryFloorText(row, currentStoryFilter(settings), entry.floor).text.trim();
    const ticket=scoreState.judgeTickets.get(entry.id);
    if (ticket && (ticket.chatId!==ctx.chatId || ticket.prefix!==judgePrefix(ctx,entry.floor))) return '';
    return memoryLogStore.matchesJudgeReply(entry, ctx.chat, logFloorStamp, prose, !!ticket) ? prose : '';
}

function resolveLiveReplyProseForLog(ctx, entry, settings = getSettings()) {
    // Manual replay may use the original snapshot even after switching swipes.
    return currentJudgeProse(ctx, entry, settings) || String(entry?.replyFull || entry?.replyExcerpt || '').trim();
}

function markAutoJudge(chatId, logId, code, issue = false) {
    if (!memoryLogStore?.setAutoJudgeStatus?.(chatId,logId,code)) return;
    const entry = memoryLogStore.getEntry(chatId,logId);
    traceFlow(code,entry.floor,{},issue,chatId);
    if (chatId === currentChatId()) refreshMemoryPanel();
}

function cancelJudgeWake() {
    if (scoreState.judgeWakeTimer != null && typeof clearTimeout === 'function') clearTimeout(scoreState.judgeWakeTimer);
    scoreState.judgeWakeTimer = null;
}

export function clearDeferredAutoJudge() {
    cancelJudgeWake();
    for (const [id,t] of scoreState.judgeTickets) releaseJudgeTicket(t.chatId,id);
    for (const queue of [scoreState.deferredAutoJudgeLogs,scoreState.queuedAutoJudgeLogs]) {
        for (const {chatId,logId} of queue.values()) markAutoJudge(chatId,logId,'judgeInterrupted');
        queue.clear();
    }
    scoreState.lastAutoJudgeNote = '';
}

// A host can drop a busy-change event. Recheck locally, never resend a
// provider request. A hidden/paused client is woken by resumeRecovery.
function scheduleJudgeWake() {
    if (scoreState.judgeWakeTimer != null || !scoreState.deferredAutoJudgeLogs.size || backgroundSuspended() || jobState.linkedStages.size ||
        typeof setTimeout !== 'function') return;
    scoreState.judgeWakeTimer = setTimeout(() => {
        scoreState.judgeWakeTimer = null;
        if (!scoreState.deferredAutoJudgeLogs.size || backgroundSuspended()) return;
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }, 1000);
    scoreState.judgeWakeTimer?.unref?.();
}

function queueDeferredAutoJudge(chatId, logId, code = 'judgeBusy') {
    if (!chatId || !logId) return;
    const key = `${chatId}:${logId}`;
    scoreState.deferredAutoJudgeLogs.set(key, { chatId, logId });
    if (scoreState.deferredAutoJudgeLogs.size > 12) {
        const [oldest, item] = scoreState.deferredAutoJudgeLogs.entries().next().value;
        scoreState.deferredAutoJudgeLogs.delete(oldest);
        markAutoJudge(item.chatId, item.logId, 'judgeDropped', true);
        releaseJudgeTicket(item.chatId,item.logId);
    }
    const reason = code === 'judgeLinked' ? '等待归档或写作分析' : code === 'judgePaused' ? '后台暂缓' : '其他任务运行中';
    scoreState.lastAutoJudgeNote = `${reason}，已排队等待空闲后自动 AI 评分（队列 ${scoreState.deferredAutoJudgeLogs.size} 条）…`;
    markAutoJudge(chatId, logId, code);
    scheduleJudgeWake();
}

export function drainDeferredAutoJudge() {
    if (!scoreState.deferredAutoJudgeLogs.size) return;
    const s = getSettings();
    if (!s.enabled || !s.autoJudgeRecall) {
        clearDeferredAutoJudge();
        return;
    }
    const ctx = getContext();
    const cid = currentChatId();
    if (!cid || judgeDeferred(cid) || archiveState.backfillJob || scoreState.recallJudgeJob || rubyBusy(cid) || detectTransAmPresence(ctx, globalThis).busy) {
        scheduleJudgeWake();
        return;
    }
    // Hand the whole batch to the serial worker. A stale or manually rated
    // first item must not strand every later turn.
    cancelJudgeWake();
    const pending = [...scoreState.deferredAutoJudgeLogs.values()];
    scoreState.deferredAutoJudgeLogs.clear();
    scoreState.lastAutoJudgeNote = '';
    for (const item of pending) {
        if (item.chatId === cid) enqueueAutoRecallJudge(cid, item.logId);
    }
}

export async function runRecallJudgeSingle(chatId, logId, { signal = null, isAuto = false, ownedJob = null, force = false } = {}) {
    if (!memoryLogStore || typeof evaluateRecall !== 'function') {
        throw Error('当前环境未加载召回裁判模块');
    }
    const cid = String(chatId || currentChatId() || '').trim();
    if (!cid || !logId) throw Error('缺少有效的聊天或日志条目');
    const entry = memoryLogStore.getEntry(cid, logId);
    if (!entry || entry.kind !== 'recall') throw Error('未找到对应的召回日志条目');
    const ctx = getContext();
    const otherJudgeRunning = Boolean(scoreState.recallJudgeJob && (!ownedJob || scoreState.recallJudgeJob !== ownedJob));
    if (isAuto && (archiveState.backfillJob || otherJudgeRunning || detectTransAmPresence(ctx, globalThis).busy || currentChatId() !== cid)) {
        if (currentChatId() === cid) queueDeferredAutoJudge(cid, logId);
        return null;
    }
    const liveSettings = getSettings();
    const {kind, config:cfg} = analysisProvider(liveSettings);
    const expectedRoute = isAuto ? scoreState.judgeTickets.get(logId)?.route : ownedJob ? ownedJob.route : analysisRoute(liveSettings);
    if (!expectedRoute || expectedRoute!==analysisRoute()) {
        markAutoJudge(cid,logId,'judgeRoute',true);
        return null;
    }
    const modelLbl = judgeModelLabel(cfg);
    const liveReplyText = isAuto ? currentJudgeProse(ctx, entry, liveSettings)
        : resolveLiveReplyProseForLog(ctx, entry, liveSettings);
    if (isAuto && !liveReplyText) {
        markAutoJudge(cid, logId, entry.replyStamp ? 'judgeStale' : 'judgeNoBody', true);
        return null;
    }
    if (liveReplyText && (!entry.replyExcerpt || liveReplyText.length > entry.replyExcerpt.length)) {
        memoryLogStore.attachReply(cid, logId, liveReplyText);
    }
    if (isAuto) traceFlow('judge',entry.floor);
    memoryLogStore.saveAiEval(cid, logId, { status: 'pending', model: modelLbl });
    refreshMemoryPanel();
    let timedOut = false;
    try {
        const parsed=await traceApiCall('召回评分',ctx,diagnostics=>evaluateRecall({
            entry,replyText:liveReplyText,config:cfg,kind,model:modelLbl,signal,diagnostics,
            chatId:cid,cache:scoreState.judgeLruCache,forceRefresh:Boolean(force),
            customSystemRules:liveSettings?.customPrompts?.recallJudge || '',
            send:async (config,opts)=>{
                const call = createLinkedAbort(opts?.signal || signal);
                try {
                    return await boundedTurnWait(
                        generateSummary(config, { ...opts, signal: call.signal }, ctx),
                        120000,
                        opts?.signal || signal,
                        () => { timedOut = true; call.abort(); }
                    );
                } finally {
                    call.cleanup();
                }
            }
        }),entry.floor);
        if (expectedRoute!==analysisRoute()) {
            memoryLogStore.saveAiEval(cid,logId,null);
            markAutoJudge(cid,logId,'judgeRoute',true);
            return null;
        }
        if (signal?.aborted || (isAuto && !currentJudgeProse(getContext(),entry))) {
            memoryLogStore.saveAiEval(cid,logId,null);
            if (isAuto) markAutoJudge(cid, logId, signal?.aborted ? 'judgeInterrupted' : 'judgeStale', true);
            return null;
        }
        const saved = memoryLogStore.saveAiEval(cid, logId, parsed);
        if (saved && getSettings().autoApplyJudgeFeedback !== false) {
            try {
                await applyFeedbackFromRecallEntry(cid, saved, { source: 'ai_judge', previous:entry, signal });
            } catch (fbErr) {
                log('自动应用 AI 裁判闭环反哺失败:', fbErr?.message || fbErr);
            }
        }
        scoreState.lastAutoJudgeNote = '';
        refreshMemoryPanel();
        return saved;
    } catch (err) {
        const timeout = timedOut || err?.code === 'TURN_TIMEOUT' || err?.code === 'TIMEOUT' || err?.name === 'TimeoutError';
        if (!timeout && (signal?.aborted || err?.name === 'AbortError')) {
            memoryLogStore.saveAiEval(cid, logId, entry.aiEval?.status === 'done' ? entry.aiEval : null);
            if (isAuto) markAutoJudge(cid,logId,'judgeInterrupted');
            refreshMemoryPanel();
            return null;
        }
        const reason = timeout ? '评分请求超时，结果未知，请核实后重试' : err?.message || String(err);
        memoryLogStore.saveAiEval(cid, logId, {
            status: 'error',
            error: reason,
            model: modelLbl
        });
        if (timeout) traceFlow('judgeTimeout',entry.floor,{},true,cid);
        if (isAuto && currentChatId() === cid) {
            scoreState.lastAutoJudgeNote = `自动 AI 评分失败：${reason}`;
        }
        refreshMemoryPanel();
        if (!isAuto) throw err;
        log('后台自动召回评分失败:', err?.message || err);
        return null;
    }
}

export function enqueueAutoRecallJudge(chatId, logId) {
    if (!chatId || !logId) return;
    const key = chatId + ':' + logId;
    if (scoreState.queuedAutoJudgeLogs.has(key) || scoreState.recallJudgeJob?.currentLogId === logId) return;
    const entry = memoryLogStore?.getEntry?.(chatId, logId);
    if (!entry || entry.recallSkipped || isRecallEntryAlreadyRated(entry)) { releaseJudgeTicket(chatId,logId); return; }
    if (!entry.replyStamp) {
        markAutoJudge(chatId,logId,'judgeNoBody',true);
        return;
    }
    if (judgeDeferred(chatId)) {
        queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
        return;
    }
    const ticket = {chatId,logId};
    scoreState.queuedAutoJudgeLogs.set(key,ticket);
    markAutoJudge(chatId, logId, 'judgeQueued');
    queueTurnTask(chatId, 'judge', async (taskSignal) => {
        if (scoreState.queuedAutoJudgeLogs.get(key) !== ticket) return;
        scoreState.queuedAutoJudgeLogs.delete(key);
        if (taskSignal?.aborted) {
            markAutoJudge(chatId, logId, 'judgeInterrupted');
            return;
        }
        if (judgeDeferred(chatId)) {
            queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
            return;
        }
        const s = getSettings();
        if (!s.enabled || !s.autoJudgeRecall) {
            scoreState.lastAutoJudgeNote = '';
            markAutoJudge(chatId, logId, 'judgeInterrupted');
            return;
        }
        if (analysisProvider(s).config.mode === 'tavern' || inheritPaused(s)) {
            scoreState.lastAutoJudgeNote = inheritPaused(s) ? '共用的建图接口暂不可用，已跳过自动评分。' :
                '当前使用酒馆主模型，仅支持手动评分。自动评分请在记忆分析接口选择副模型。';
            markAutoJudge(chatId, logId, inheritPaused(s) ? 'judgeHeld' : 'judgeMain', true);
            return;
        }
        const ctx = getContext();
        if (currentChatId() !== chatId) return;
        const existing = memoryLogStore?.getEntry?.(chatId, logId);
        // The judge uses the pre-generation recall snapshot and the selected
        // reply, not newly extracted facts. A graph failure cannot veto it.
        if (!existing || existing.kind !== 'recall' || existing.recallSkipped || isRecallEntryAlreadyRated(existing)) return;
        const taBusy = detectTransAmPresence(ctx, globalThis).busy || rubyBusy(chatId);
        if (archiveState.backfillJob || scoreState.recallJudgeJob || taBusy) {
            queueDeferredAutoJudge(chatId, logId, taBusy ? 'judgeLinked' : 'judgeBusy');
            return;
        }
        scoreState.deferredAutoJudgeLogs.delete(key);
        scoreState.lastAutoJudgeNote = '';
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const abortOnQueueReset = () => controller?.abort();
        taskSignal?.addEventListener?.('abort', abortOnQueueReset, { once: true });
        const job = scoreState.recallJudgeJob = { chatId, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在后台 AI 评分…', isAuto: true };
        refreshMemoryPanel();
        try {
            const judged = await runRecallJudgeSingle(chatId, logId, { signal: controller?.signal, isAuto: true, ownedJob: job });
            if (currentChatId()===chatId && (judged || memoryLogStore.getEntry(chatId,logId)?.aiEval?.status === 'error')) {
                traceFlow(judged?'rated':'judgeFailed',existing.floor,{},!judged);
            }
        } finally {
            taskSignal?.removeEventListener?.('abort', abortOnQueueReset);
            if (scoreState.recallJudgeJob === job) { scoreState.recallJudgeJob = null; notifyTurnWaiters(); drainDeferredSilentJobs(); }
            refreshMemoryPanel();
            drainDeferredAutoJudge();
        }
    },undefined,null,entry.floor).catch((err) => {
        log('自动召回评分队列异常:', err?.message || err);
        markAutoJudge(chatId,logId,'judgeInterrupted',true);
        if (currentChatId() !== chatId) return;
        scoreState.lastAutoJudgeNote = `自动 AI 评分队列异常：${err?.message || String(err)}`;
        refreshMemoryPanel();
    }).finally(()=>{
        if (!scoreState.deferredAutoJudgeLogs.has(key) && !scoreState.queuedAutoJudgeLogs.has(key) && scoreState.recallJudgeJob?.currentLogId!==logId)
            releaseJudgeTicket(chatId,logId);
    });
}

export async function waitBeforeManualJudge() {
    const id = currentChatId(), route = analysisRoute();
    if (jobState.turnTasks.size) await boundedTurnWait(jobState.silentExtractChain, 120000, jobState.turnController?.signal);
    if (id !== currentChatId() || jobState.turnTasks.size || archiveState.backfillJob || scoreState.recallJudgeJob ||
        rubyBusy(id) || detectTransAmPresence(getContext(),globalThis).busy) throw Error('请等待本轮建图和分析结束');
    if (!route || route!==analysisRoute()) throw Error('无法核验原分析连接，请确认连接后重新评分');
    return route;
}

export async function runRecallJudgeBatch({ limit = 10 } = {}) {
    if (archiveState.backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
    if (scoreState.recallJudgeJob) throw Error('已有召回评分任务正在运行');
    const route = await waitBeforeManualJudge();
    const cid = currentChatId();
    if (!cid || !memoryLogStore) throw Error('请先打开聊天');
    if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
    const logs = memoryLogStore.getLogs(cid);
    const maxItems = Math.max(1, Math.min(30, Number(limit) || 10));
    const targets = logs.filter(e => e.kind === 'recall' && !e.recallSkipped && !isRecallEntryAlreadyRated(e)).slice(0, maxItems);
    if (!targets.length) return { total: 0, succeeded: 0, failed: 0, aborted: false };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const job = beginManualJob('judge',{
        chatId: cid,
        stop: false,
        controller,
        total: targets.length,
        done: 0,
        route, currentLogId: '',
        progress: `准备 AI 评分 0/${targets.length}…`,
        isAuto: false
    });
    let succeeded = 0;
    let failed = 0;
    try {
        refreshMemoryPanel();
        for (let i = 0; i < targets.length; i++) {
            if (job.stop || scoreState.recallJudgeJob !== job || currentChatId() !== cid) break;
            const target = targets[i];
            job.currentLogId = target.id;
            job.progress = `正在 AI 评分 ${i + 1}/${targets.length}（#${target.floor ?? '?'}楼）…`;
            refreshMemoryPanel();
            try {
                const res = await runRecallJudgeSingle(cid, target.id, { signal: controller?.signal, isAuto: false, ownedJob: job, force: true });
                if (res?.aiEval?.status === 'done') succeeded++;
            } catch {
                failed++;
            }
            job.done = i + 1;
            refreshMemoryPanel();
        }
        return { total: targets.length, succeeded, failed, aborted: Boolean(job.stop) };
    } finally {
        finishManualJob(job);
        drainDeferredSilentJobs();
        refreshMemoryPanel();
        drainDeferredAutoJudge();
    }
}

export async function applyFeedbackFromRecallEntry(chatId, entry, { source = 'ai_judge', previous = entry, signal } = {}) {
    const unchanged = { changed:false, triggersAdded:0, noiseUpdated:0, hitsReset:0 };
    if (!chatId || entry?.chatId !== chatId || entry.aiEval?.status !== 'done' ||
        !entry.branch || !entry.replyStamp || entry.deliveryStatus !== 'sent' || entry.traceReduced) return unchanged;
    const chat = getContext()?.chat;
    const current = () => {
        if (signal?.aborted || archiveState.backfillJob || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId ||
            chat !== getContext()?.chat || (source === 'ai_judge' && getSettings().autoApplyJudgeFeedback === false)) return null;
        const live = memoryLogStore.getEntry(chatId, entry.id);
        return live?.aiEval?.status === 'done' && live.aiEval.evaluatedAt === entry.aiEval.evaluatedAt &&
            live.branch === entry.branch && live.replyStamp === entry.replyStamp &&
            currentJudgeProse(getContext(),live) ? live : null;
    };

    // Read the applied verdict inside the same queue as the graph write.
    // Two clicks must never compute a delta from the same stale snapshot.
    const result = await enqueueGraphWrite(chatId, async () => {
        const live = current();
        if (!live) return unchanged;
        const stateKey = JSON.stringify([entry.id, entry.branch, entry.replyStamp]);
        const version=graph.graphVersion;
        const proposal=graph.stageJudgeFeedback(stateKey,live,memoryLogStore.feedbackTargets(live,graph),
            !graph.judgeFeedback.has(stateKey) && memoryLogStore.hasFeedbackOp(previous));
        if (!proposal) return unchanged;
        const {staged,result:res}=proposal;
        const anyChanged=res.changed;
        const data = staged.serialize({binaryEmbeddings:true});
        if (floorState.lastChatFloorStamps.length) data._floorStamps = floorState.lastChatFloorStamps.map(k => k.split('#', 1)[0]);
        if (!await commitStagedGraph(chatId,data,{version,valid:current,targetGraph:staged})) return unchanged;
        graph.judgeFeedback = staged.judgeFeedback;
        graph.graphVersion=staged.graphVersion;
        if (anyChanged) {
            graph.knowledgeEdges = staged.knowledgeEdges;
            graph._episodeCache.clear();
            const parts = [];
            if (res.triggersAdded > 0) parts.push(`学习触发词 +${res.triggersAdded}`);
            if (res.noiseUpdated > 0) parts.push(`噪声降权 ${res.noiseUpdated}`);
            if (res.hitsReset > 0) parts.push(`命中/撤回恢复 ${res.hitsReset}`);
            recordMemoryOp(chatId, {
                opType: 'judge_feedback',
                floor: Number.isInteger(entry.floor) ? entry.floor : null,
                title: source === 'manual' ? '手动写回召回闭环' : '召回裁判自动反哺',
                summary: parts.join(' · ') || '已更新角色私有触发词与噪声权重',
                stats: { ...res, source, logId: entry.id }
            });
            uiHooks.updateStatus();
        }
        return res;
    });
    return result || unchanged;
}
