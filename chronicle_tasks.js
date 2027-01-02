// Haro runtime · Native per-floor chronicle background worker, relay/retry scheduler, backfill and worldbook export.
import { getContext } from '../../../extensions.js';
import {
    DEFAULT_CHRONICLE_PROMPT_RULES,
    buildStandaloneChronicleMessages,
    exportPublicChroniclesForWorldbook,
    parseChronicleOutput
} from './floor_chronicles.js';
import { floorStamp, isReadableChatRow, rowData } from './floor_source.js';
import { extractQueryFloorText, readTransAmCalendar } from './story_filter.js';
import { turnEvidence, usesTransAmCalendar } from './turn_source.js';
import { resolveCustomPrompt } from './prompt_registry.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { beginLiveOp, traceApiCall, traceFlow } from './diagnostics.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { backgroundSuspended, boundedTurnWait, createLinkedAbort, rubyBusy } from './turn_lifecycle.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { graph } from './runtime_session.js';
import { archiveState, chronicleState, runtimeBus, storeState, syncHooks, uiHooks } from './runtime_state.js';

const CHRONICLE_TASK_TIMEOUT_MS = 120000;
const CHRONICLE_DEFAULT_DEBOUNCE_MS = 600;
const CHRONICLE_MAX_AUTO_FAILURES = 2;

const CHRONICLE_SKIP_MESSAGES = {
    disabled: '哈罗记忆库当前未启用',
    chronicle_disabled: '每楼原生纪要功能当前未启用',
    paused: '后台任务已暂停',
    tavern_only: '未配置独立副 API（「建档、纪要与分析接口」或「建图与纪要主接口」），无法在后台单独生成纪要',
    incomplete_api: '纪要生成接口配置不完整（请先选择连接档或填写 Base URL 与模型名）',
    no_chat: '当前聊天的图谱尚未载入',
    already_running: '每楼纪要补齐任务正在运行中',
    empty_floor: '该楼层无可读剧情正文',
    manual_protected: '该楼层纪要已人工编辑，已跳过自动覆盖',
    already_valid: '该楼层已有有效纪要',
    stale_source: '楼层内容、分支或当前聊天已变化，已丢弃过期纪要',
    aborted: '生成已取消或聊天已切换'
};

export function isTransAmChronicleCoordinated() {
    return false;
}

function chronicleConfigComplete(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const mode = cfg.mode || 'tavern';
    if (mode === 'tavern' || mode === 'inherit') return false;
    if (mode === 'profile') return Boolean(String(cfg.profileId || '').trim());
    if (mode === 'openai-compatible') {
        return Boolean(String(cfg.baseUrl || '').trim() && String(cfg.model || '').trim());
    }
    return false;
}

function chronicleModelLabel(cfg = {}) {
    const mode = cfg?.mode || 'tavern';
    if (mode === 'openai-compatible') return cfg.model || '副 API';
    if (mode === 'profile') return cfg.profileId || '酒馆连接档';
    return '酒馆主模型';
}

function chronicleBuildSummaryFallbackConfig(settings) {
    const analysis = settings?.analysisApi;
    if (!analysis || !analysis.mode || analysis.mode === 'inherit') {
        return analysisProvider(settings)?.config || null;
    }
    const summary = settings?.summaryApi;
    if (!summary || typeof summary !== 'object') return null;
    return { ...summary };
}

export function resolveChronicleProvider(settings = getSettings(), { manual = false } = {}) {
    if (settings?.enabled === false) return { ok: false, provider: null, reason: 'disabled' };
    if (!manual && settings?.nativeChronicle?.enabled === false) {
        return { ok: false, provider: null, reason: 'chronicle_disabled' };
    }
    if (!manual && settings?.pauseBackground === true) {
        return { ok: false, provider: null, reason: 'paused' };
    }

    const analysis = settings?.analysisApi;
    const summary = settings?.summaryApi;

    // 1. Prefer explicitly configured non-inherit, non-tavern analysisApi.
    if (analysis && analysis.mode && analysis.mode !== 'inherit' && analysis.mode !== 'tavern') {
        const resolved = analysisProvider(settings);
        if (chronicleConfigComplete(resolved?.config)) {
            return { ok: true, provider: { kind: resolved.kind || 'analysis', config: resolved.config }, reason: '' };
        }
    }

    // 2. Fall back to summaryApi (non-tavern custom endpoint or profile).
    const summaryCfg = chronicleBuildSummaryFallbackConfig(settings);
    if (chronicleConfigComplete(summaryCfg)) {
        return { ok: true, provider: { kind: 'summary', config: summaryCfg }, reason: '' };
    }

    const analysisMode = analysis?.mode || 'inherit';
    const summaryMode = summary?.mode || 'tavern';
    const hasCustomAttempt = (analysisMode !== 'inherit' && analysisMode !== 'tavern') || summaryMode !== 'tavern';
    return {
        ok: false,
        provider: { kind: 'summary', config: summaryCfg || { mode: 'tavern' } },
        reason: hasCustomAttempt ? 'incomplete_api' : 'tavern_only'
    };
}

function chronicleCollectFloorInput(ctx, floor, settings) {
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || !Number.isInteger(floor) || floor < 0 || floor >= chat.length) return null;
    const msg = chat[floor];
    if (!isReadableChatRow(msg, { allowArchived: true, allowUser: false })) return null;
    const rawText = String(rowData(msg).text || '');
    const filter = currentStoryFilter(settings);
    const evBody = turnEvidence(rawText, floor, filter).prose;
    const fallbackBody = extractQueryFloorText(msg, filter, floor).text;
    const prose = String(evBody || fallbackBody || '').trim();
    if (!prose) return null;

    let userText = '';
    if (floor > 0) {
        const prev = chat[floor - 1];
        if (prev?.is_user && !prev.is_system) {
            userText = String(rowData(prev).text || '').trim();
        }
    }

    const floorEvents = [];
    for (const ev of graph.events?.values?.() || []) {
        if (!ev || ev.sourceDeleted || ev.npcRepair || ev.backfill?.sourceDeleted) continue;
        if (ev.messageId === floor) floorEvents.push(ev);
    }

    const participantSet = new Set();
    for (const id of graph.messagePresence?.get?.(floor) || []) {
        if (typeof id === 'string' && id.trim()) participantSet.add(id.trim());
    }
    let storyTime = '';
    let location = '';
    for (const ev of floorEvents) {
        if (!storyTime && typeof ev.timestamp === 'string' && ev.timestamp.trim()) storyTime = ev.timestamp.trim();
        if (!location && typeof ev.location === 'string' && ev.location.trim()) location = ev.location.trim();
        for (const list of [ev.participants, ev.earlierParticipants]) {
            if (!Array.isArray(list)) continue;
            for (const id of list) {
                if (typeof id === 'string' && id.trim()) participantSet.add(id.trim());
            }
        }
    }
    if (!storyTime && usesTransAmCalendar()) {
        storyTime = String(readTransAmCalendar(rawText) || '').trim();
    }
    if (!storyTime && typeof graph.calendarAt === 'function') {
        try {
            const cal = graph.calendarAt(floor);
            if (typeof cal === 'string' && cal.trim()) storyTime = cal.trim();
        } catch { /* ignore */ }
    }

    const facts = [];
    const seenFacts = new Set();
    for (const fid of graph.factsByFloor?.get?.(floor) || []) {
        if (seenFacts.has(fid)) continue;
        const fact = graph.facts?.get?.(fid);
        if (!fact || fact.sourceDeleted || fact.isEpisode || graph.isFactSourceDeleted?.(fact)) continue;
        if (!fact.content?.trim()) continue;
        seenFacts.add(fid);
        facts.push({
            id: fact.id,
            shortId: fact.shortId || fact.id,
            content: fact.content.trim(),
            isSecret: Boolean(fact.isSecret),
            subtle: Boolean(fact.subtle),
            inferenceTarget: Boolean(fact.inferenceTarget),
            requiresAbilities: Array.isArray(fact.requiresAbilities) ? [...fact.requiresAbilities] : []
        });
    }

    return {
        msg,
        stamp: floorStamp(msg),
        swipeId: msg.swipe_id ?? 0,
        prose,
        userText,
        storyTime,
        location,
        participants: [...participantSet],
        facts
    };
}

function chronicleSourceStillMatches(chatId, floor, expectedEpoch, expectedStamp, expectedSwipe, signal) {
    if (signal?.aborted) return false;
    if (storeState.sessionEpoch !== expectedEpoch) return false;
    const liveCtx = getContext();
    if (!liveCtx || liveCtx.chatId !== chatId || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) {
        return false;
    }
    const liveMsg = liveCtx.chat?.[floor];
    if (!liveMsg || !isReadableChatRow(liveMsg, { allowArchived: true, allowUser: false })) return false;
    if (floorStamp(liveMsg) !== expectedStamp) return false;
    if ((liveMsg.swipe_id ?? 0) !== expectedSwipe) return false;
    return true;
}

function chronicleShouldSkipExisting(floor, msg, { force = false, retryTruncated = false } = {}) {
    if (force) return '';
    const existing = graph.getFloorSummary?.(floor);
    if (existing?.manualEdited === true) return 'manual_protected';
    if (retryTruncated && existing?.source === 'combined_truncated') return '';
    if (graph.hasValidFloorSummary?.(floor, msg)) return 'already_valid';
    return '';
}

async function chronicleRunSingleFloor(chatId, floor, {
    force = false,
    manual = false,
    source = 'relay',
    retryTruncated = false,
    signal = null,
    liveOp = null,
    timeoutMs = CHRONICLE_TASK_TIMEOUT_MS
} = {}) {
    const settings = getSettings();
    const check = resolveChronicleProvider(settings, { manual });
    if (!check.ok) {
        return {
            ok: false,
            skipped: true,
            floor,
            reason: check.reason,
            error: CHRONICLE_SKIP_MESSAGES[check.reason] || ''
        };
    }

    const ctx = getContext();
    const cid = chatId || ctx?.chatId || '';
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId) {
        return { ok: false, skipped: true, floor, reason: 'no_chat', error: CHRONICLE_SKIP_MESSAGES.no_chat };
    }

    const input = chronicleCollectFloorInput(ctx, floor, settings);
    if (!input) {
        return { ok: false, skipped: true, floor, reason: 'empty_floor', error: CHRONICLE_SKIP_MESSAGES.empty_floor };
    }

    const skipExisting = chronicleShouldSkipExisting(floor, input.msg, { force, retryTruncated });
    if (skipExisting) {
        return {
            ok: true,
            skipped: true,
            floor,
            reason: skipExisting,
            chronicle: graph.getFloorSummary?.(floor) || null
        };
    }

    const epoch = storeState.sessionEpoch;
    const provider = check.provider;
    const modelLabel = chronicleModelLabel(provider.config);
    const nc = settings.nativeChronicle || {};
    const customRules = resolveCustomPrompt(settings.customPrompts, 'floorChronicle', DEFAULT_CHRONICLE_PROMPT_RULES);
    const { systemPrompt: rawSystemPrompt, prompt } = buildStandaloneChronicleMessages({
        floor,
        prose: input.prose,
        userText: input.userText,
        storyTime: input.storyTime,
        location: input.location,
        facts: input.facts,
        participants: input.participants,
        customRules,
        targetMinChars: nc.targetMinChars || 350
    });
    const systemPrompt = buildBackfillSystemPrompt(rawSystemPrompt, {
        mode: provider.config.mode,
        customSystemPrefix: provider.config.customSystemPrefix || ''
    });

    const opTitle = source === 'manual_regen'
        ? `重跑每楼纪要 · 第 ${floor} 楼`
        : `每楼纪要 · 第 ${floor} 楼`;
    const ownLiveOp = liveOp || beginLiveOp(cid, {
        opType: 'chronicle',
        floor,
        title: opTitle,
        summary: `正在生成 #${floor} 楼纪要（${modelLabel}）…`
    });

    const linked = createLinkedAbort(signal);
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : CHRONICLE_TASK_TIMEOUT_MS;
    const prevActiveFloor = chronicleState.activeFloor;
    chronicleState.activeFloor = floor;
    try {
        const rawOutput = await traceApiCall('每楼纪要生成', ctx, async diagnostics => {
            const out = await boundedTurnWait(
                generateSummary(provider.config, {
                    ...STRUCTURED_EXTRACTION_OPTIONS,
                    temperature: 0.25,
                    jsonMode: false,
                    kind: provider.kind,
                    systemPrompt,
                    prompt,
                    diagnostics,
                    singleResult: true,
                    requireComplete: true,
                    signal: linked.signal,
                    timeoutMs: effectiveTimeout
                }, ctx),
                effectiveTimeout,
                signal,
                linked.abort
            );
            if (diagnostics) diagnostics.responseChars = typeof out === 'string' ? out.length : 0;
            return out;
        }, floor);

        if (!chronicleSourceStillMatches(cid, floor, epoch, input.stamp, input.swipeId, linked.signal)) {
            return {
                ok: false,
                discarded: true,
                floor,
                reason: linked.signal?.aborted ? 'aborted' : 'stale_source',
                error: CHRONICLE_SKIP_MESSAGES[linked.signal?.aborted ? 'aborted' : 'stale_source']
            };
        }

        const parsed = parseChronicleOutput(rawOutput, {
            floor,
            storyTime: input.storyTime,
            location: input.location,
            sourceStamp: input.stamp,
            swipeId: input.swipeId,
            source
        });
        if (!parsed.chronicle || parsed.truncated) {
            const reason = parsed.truncated ? 'truncated_output' : (parsed.warning || 'parse_failed');
            chronicleState.lastError = parsed.truncated
                ? `第 ${floor} 楼纪要输出被截断，已拒绝写入`
                : `第 ${floor} 楼纪要解析失败（${reason}）`;
            traceFlow('chronicleFailed', floor, {}, true);
            if (!liveOp) {
                ownLiveOp.finish({
                    status: 'error',
                    summary: chronicleState.lastError,
                    stats: { floor, reason }
                });
            }
            return { ok: false, floor, reason, truncated: Boolean(parsed.truncated), error: chronicleState.lastError };
        }

        const writeResult = await enqueueGraphWrite(cid, async () => {
            if (!chronicleSourceStillMatches(cid, floor, epoch, input.stamp, input.swipeId, linked.signal)) {
                return {
                    ok: false,
                    discarded: true,
                    floor,
                    reason: linked.signal?.aborted ? 'aborted' : 'stale_source'
                };
            }
            const stored = graph.setFloorSummary?.(floor, parsed.chronicle, { force });
            if (!stored) {
                return { ok: true, skipped: true, floor, reason: 'manual_protected' };
            }
            const saved = await persistCurrentGraph(cid);
            if (!saved) {
                return { ok: false, floor, reason: 'persist_failed', error: '纪要已写入内存但持久化保存失败' };
            }
            return { ok: true, floor, chronicle: stored, truncated: parsed.truncated };
        });

        if (!writeResult || typeof writeResult !== 'object') {
            return {
                ok: false,
                discarded: true,
                aborted: true,
                floor,
                reason: 'aborted',
                error: CHRONICLE_SKIP_MESSAGES.aborted
            };
        }

        if (writeResult.ok && !writeResult.skipped) {
            chronicleState.lastError = '';
            const failKey = `${cid}\0${floor}\0${input.stamp}`;
            chronicleState.failures?.delete?.(failKey);
            const chars = writeResult.chronicle?.totalChars || 0;
            traceFlow('chronicleSaved', floor, { output: chars });
            try { uiHooks.updateStatus?.(); } catch { /* ignore */ }
            try { syncHooks.syncHaroBridgeState?.(); } catch { /* ignore */ }
            try { runtimeBus?.emit?.('ui:dirty', { slice: 'chronicles' }); } catch { /* ignore */ }
            if (!liveOp) {
                ownLiveOp.finish({
                    summary: `${source === 'manual_regen' ? '已重新生成' : '已生成'} #${floor} 楼纪要（${chars} 字）`,
                    stats: { floor, chars, source }
                });
            }
        } else if (writeResult && !writeResult.ok && !writeResult.discarded && !liveOp) {
            traceFlow('chronicleFailed', floor, {}, true);
            ownLiveOp.finish({
                status: 'error',
                summary: writeResult.error || `第 ${floor} 楼纪要写入失败`,
                stats: { floor, reason: writeResult.reason || 'write_failed' }
            });
        }
        return writeResult;
    } catch (err) {
        const aborted = Boolean(linked.signal?.aborted || err?.name === 'AbortError');
        const msg = String(err?.message || err || '生成失败').slice(0, 180);
        if (!aborted) {
            chronicleState.lastError = msg;
            log(`第 ${floor} 楼纪要生成失败:`, msg);
            traceFlow('chronicleFailed', floor, {}, true);
            if (!liveOp) ownLiveOp.finish({ status: 'error', summary: `生成失败：${msg}`, stats: { floor, error: msg } });
        }
        return {
            ok: false,
            floor,
            aborted,
            reason: aborted ? 'aborted' : (err?.code || 'request_failed'),
            error: aborted ? CHRONICLE_SKIP_MESSAGES.aborted : msg
        };
    } finally {
        linked.cleanup();
        chronicleState.activeFloor = prevActiveFloor;
        if (!liveOp && !ownLiveOp.settled) ownLiveOp.discard();
    }
}

export function abortChronicleJobs() {
    chronicleState.epoch = (chronicleState.epoch || 0) + 1;
    if (chronicleState.debounceTimer != null && typeof clearTimeout === 'function') {
        clearTimeout(chronicleState.debounceTimer);
    }
    chronicleState.debounceTimer = null;
    chronicleState.pendingFloors?.clear?.();
    if (chronicleState.controller) {
        const ctrl = chronicleState.controller;
        chronicleState.controller = null;
        try { ctrl.abort(); } catch { /* ignore */ }
    }
    chronicleState.running = false;
    chronicleState.activeFloor = -1;
    chronicleState.backfillRunning = false;
}

function chronicleDrainPendingQueue() {
    if (!chronicleState.pendingFloors?.size) return chronicleState.chain;
    const myEpoch = chronicleState.epoch || 0;
    const batch = [...chronicleState.pendingFloors.values()].sort((a, b) => a.floor - b.floor);
    chronicleState.pendingFloors.clear();

    const run = async () => {
        if ((chronicleState.epoch || 0) !== myEpoch) return;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
        const prevCtrl = chronicleState.controller;
        if (prevCtrl && !chronicleState.backfillRunning) {
            try { prevCtrl.abort(); } catch { /* ignore */ }
        }
        chronicleState.controller = ctrl;
        chronicleState.running = true;
        try {
            for (const item of batch) {
                if (ctrl.signal?.aborted || (chronicleState.epoch || 0) !== myEpoch) break;
                const liveCtx = getContext();
                if (!liveCtx || liveCtx.chatId !== item.chatId || currentChatId() !== item.chatId || storeState.activeGraphChatId !== item.chatId) {
                    continue;
                }
                if (backgroundSuspended() || archiveState.backfillJob || rubyBusy(item.chatId) || detectTransAmPresence(liveCtx, globalThis).busy) {
                    continue;
                }
                const liveMsg = liveCtx.chat?.[item.floor];
                const liveStamp = liveMsg ? floorStamp(liveMsg) : '';
                const failKey = `${item.chatId}\0${item.floor}\0${liveStamp}`;
                if (!item.force && (chronicleState.failures?.get?.(failKey) || 0) >= CHRONICLE_MAX_AUTO_FAILURES) {
                    continue;
                }
                const res = await chronicleRunSingleFloor(item.chatId, item.floor, {
                    force: item.force,
                    manual: false,
                    source: item.source || 'relay',
                    retryTruncated: item.retryTruncated,
                    signal: ctrl.signal
                });
                if (!res?.ok && !res?.skipped && !res?.discarded && !res?.aborted && liveStamp) {
                    chronicleState.failures?.set?.(failKey, (chronicleState.failures?.get?.(failKey) || 0) + 1);
                }
            }
        } finally {
            if (chronicleState.controller === ctrl) chronicleState.controller = null;
            chronicleState.running = false;
            chronicleState.activeFloor = -1;
            if (chronicleState.pendingFloors?.size && !ctrl.signal?.aborted && (chronicleState.epoch || 0) === myEpoch) {
                chronicleDrainPendingQueue();
            }
        }
    };

    chronicleState.chain = (chronicleState.chain || Promise.resolve())
        .catch(() => {})
        .then(run)
        .catch(err => log('后台每楼纪要任务异常:', err?.message || err));
    return chronicleState.chain;
}

export function flushPendingChronicles() {
    if (chronicleState.debounceTimer != null && typeof clearTimeout === 'function') {
        clearTimeout(chronicleState.debounceTimer);
    }
    chronicleState.debounceTimer = null;
    return chronicleDrainPendingQueue();
}

export function scheduleFloorChronicle(chatId, floor, {
    force = false,
    debounceMs = CHRONICLE_DEFAULT_DEBOUNCE_MS,
    source = 'relay',
    retryTruncated = false
} = {}) {
    try {
        const cid = chatId || currentChatId();
        if (!cid || !Number.isInteger(floor) || floor < 0) return false;
        if (cid !== currentChatId() || cid !== storeState.activeGraphChatId) return false;
        const settings = getSettings();
        if (!resolveChronicleProvider(settings, { manual: false }).ok) return false;

        const ctx = getContext();
        const msg = ctx?.chat?.[floor];
        if (!isReadableChatRow(msg, { allowArchived: true, allowUser: false })) return false;
        if (chronicleShouldSkipExisting(floor, msg, { force, retryTruncated })) return false;

        const stamp = floorStamp(msg);
        const failKey = `${cid}\0${floor}\0${stamp}`;
        if (!force && (chronicleState.failures?.get?.(failKey) || 0) >= CHRONICLE_MAX_AUTO_FAILURES) {
            return false;
        }

        const key = `${cid}:${floor}`;
        const prev = chronicleState.pendingFloors.get(key);
        chronicleState.pendingFloors.set(key, {
            chatId: cid,
            floor,
            force: Boolean(force || prev?.force),
            source: source || prev?.source || 'relay',
            retryTruncated: Boolean(retryTruncated || prev?.retryTruncated)
        });

        if (chronicleState.debounceTimer != null && typeof clearTimeout === 'function') {
            clearTimeout(chronicleState.debounceTimer);
            chronicleState.debounceTimer = null;
        }
        const delay = Number.isFinite(Number(debounceMs)) ? Math.max(0, Number(debounceMs)) : CHRONICLE_DEFAULT_DEBOUNCE_MS;
        if (delay <= 0) {
            Promise.resolve().then(() => chronicleDrainPendingQueue());
        } else if (typeof setTimeout === 'function') {
            const timer = setTimeout(() => {
                chronicleState.debounceTimer = null;
                chronicleDrainPendingQueue();
            }, delay);
            timer?.unref?.();
            chronicleState.debounceTimer = timer;
        }
        return true;
    } catch (err) {
        log('调度每楼纪要失败:', err?.message || err);
        return false;
    }
}

export function regenerateFloorChronicle(chatId = currentChatId(), floor, options = {}) {
    const cid = chatId || currentChatId();
    const targetFloor = Number(floor);
    if (!cid || !Number.isInteger(targetFloor) || targetFloor < 0) {
        return Promise.resolve({ ok: false, floor: targetFloor, reason: 'invalid_floor', error: '无效的楼层编号' });
    }
    const myEpoch = chronicleState.epoch || 0;
    const run = async () => {
        if ((chronicleState.epoch || 0) !== myEpoch) {
            return { ok: false, aborted: true, floor: targetFloor, reason: 'aborted', error: CHRONICLE_SKIP_MESSAGES.aborted };
        }
        const ctrl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
        if (chronicleState.controller) {
            try { chronicleState.controller.abort(); } catch { /* ignore */ }
        }
        chronicleState.controller = ctrl;
        chronicleState.running = true;
        try {
            const res = await chronicleRunSingleFloor(cid, targetFloor, {
                force: true,
                manual: true,
                source: options.source || 'manual_regen',
                signal: ctrl.signal,
                timeoutMs: options.timeoutMs
            });
            return res;
        } finally {
            if (chronicleState.controller === ctrl) chronicleState.controller = null;
            chronicleState.running = false;
            chronicleState.activeFloor = -1;
        }
    };
    const next = (chronicleState.chain || Promise.resolve()).catch(() => {}).then(run);
    chronicleState.chain = next.catch(() => {});
    return next;
}

export function backfillMissingChronicles(chatId = currentChatId(), {
    onlyMissing = true,
    force = false,
    floors = null,
    timeoutMs = CHRONICLE_TASK_TIMEOUT_MS
} = {}) {
    const cid = chatId || currentChatId();
    if (chronicleState.backfillRunning) {
        return Promise.resolve({
            ok: false,
            aborted: false,
            reason: 'already_running',
            error: CHRONICLE_SKIP_MESSAGES.already_running,
            total: 0,
            processed: 0,
            skipped: 0,
            failed: 0,
            floors: [],
            errors: []
        });
    }
    const settings = getSettings();
    const check = resolveChronicleProvider(settings, { manual: true });
    if (!check.ok) {
        return Promise.resolve({
            ok: false,
            aborted: false,
            reason: check.reason,
            error: CHRONICLE_SKIP_MESSAGES[check.reason] || '',
            total: 0,
            processed: 0,
            skipped: 0,
            failed: 0,
            floors: [],
            errors: []
        });
    }
    const ctx = getContext();
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId || !Array.isArray(ctx?.chat)) {
        return Promise.resolve({
            ok: false,
            aborted: false,
            reason: 'no_chat',
            error: CHRONICLE_SKIP_MESSAGES.no_chat,
            total: 0,
            processed: 0,
            skipped: 0,
            failed: 0,
            floors: [],
            errors: []
        });
    }

    const myEpoch = chronicleState.epoch || 0;
    chronicleState.backfillRunning = true;

    const run = async () => {
        if ((chronicleState.epoch || 0) !== myEpoch) {
            chronicleState.backfillRunning = false;
            return {
                ok: false,
                aborted: true,
                reason: 'aborted',
                error: CHRONICLE_SKIP_MESSAGES.aborted,
                total: 0,
                processed: 0,
                skipped: 0,
                failed: 0,
                floors: [],
                errors: []
            };
        }
        const liveCtx = getContext();
        const chat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
        const allowedSet = Array.isArray(floors) && floors.length
            ? new Set(floors.map(Number).filter(n => Number.isInteger(n) && n >= 0))
            : null;
        const targets = [];
        let skipped = 0;

        for (let fl = 0; fl < chat.length; fl++) {
            if (allowedSet && !allowedSet.has(fl)) continue;
            const msg = chat[fl];
            if (!isReadableChatRow(msg, { allowArchived: true, allowUser: false })) continue;
            const skipReason = onlyMissing && !force
                ? chronicleShouldSkipExisting(fl, msg, { force: false, retryTruncated: true })
                : '';
            if (skipReason) {
                skipped++;
                continue;
            }
            targets.push(fl);
        }

        if (!targets.length) {
            chronicleState.backfillRunning = false;
            return {
                ok: true,
                aborted: false,
                reason: 'none_missing',
                total: 0,
                processed: 0,
                skipped,
                failed: 0,
                floors: [],
                errors: []
            };
        }

        const ctrl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
        if (chronicleState.controller) {
            try { chronicleState.controller.abort(); } catch { /* ignore */ }
        }
        chronicleState.controller = ctrl;
        chronicleState.running = true;

        const epoch = storeState.sessionEpoch;
        const liveOp = beginLiveOp(cid, {
            opType: 'chronicle_backfill',
            floor: targets[0],
            title: '补齐缺失每楼纪要',
            summary: `准备为 ${targets.length} 个楼层补齐原生纪要…`
        });
        try { uiHooks.updateStatus?.(); } catch { /* ignore */ }

        let processed = 0;
        let failed = 0;
        let aborted = false;
        const processedFloors = [];
        const errors = [];

        try {
            for (let i = 0; i < targets.length; i++) {
                const fl = targets[i];
                if (ctrl.signal?.aborted || storeState.sessionEpoch !== epoch || currentChatId() !== cid) {
                    aborted = true;
                    break;
                }
                liveOp.update({
                    floor: fl,
                    summary: `正在生成 #${fl} 楼纪要（${i + 1}/${targets.length}）…`
                });
                const res = await chronicleRunSingleFloor(cid, fl, {
                    force,
                    manual: true,
                    source: 'backfill',
                    retryTruncated: true,
                    signal: ctrl.signal,
                    liveOp,
                    timeoutMs
                });
                if (res?.aborted || ctrl.signal?.aborted) {
                    aborted = true;
                    break;
                }
                if (res?.ok && !res.skipped) {
                    processed++;
                    processedFloors.push(fl);
                } else if (res?.skipped) {
                    skipped++;
                } else {
                    failed++;
                    errors.push({ floor: fl, reason: res?.reason || 'failed', error: res?.error || '' });
                }
            }

            if (aborted) {
                if (processed > 0 || failed > 0) {
                    liveOp.finish({
                        status: 'stopped',
                        summary: `已中止：已生成 ${processed} 楼${failed > 0 ? `，失败 ${failed} 楼` : ''}`,
                        stats: { total: targets.length, processed, skipped, failed }
                    });
                } else {
                    liveOp.discard();
                }
            } else {
                const summaryText = failed > 0
                    ? `补齐完成：成功 ${processed} 楼，跳过 ${skipped} 楼，失败 ${failed} 楼`
                    : `补齐完成：成功生成 ${processed} 楼原生纪要（跳过已有 ${skipped} 楼）`;
                traceFlow('chronicleBackfill', targets[0], { chronicles: processed }, failed > 0);
                liveOp.finish({
                    status: failed > 0 && processed === 0 ? 'error' : 'done',
                    summary: summaryText,
                    stats: { total: targets.length, processed, skipped, failed }
                });
            }
            return {
                ok: !aborted && failed === 0,
                aborted,
                total: targets.length,
                processed,
                skipped,
                failed,
                floors: processedFloors,
                errors
            };
        } finally {
            if (chronicleState.controller === ctrl) chronicleState.controller = null;
            chronicleState.running = false;
            chronicleState.activeFloor = -1;
            chronicleState.backfillRunning = false;
            if (!liveOp.settled) liveOp.discard();
            try { uiHooks.updateStatus?.(); } catch { /* ignore */ }
            try { runtimeBus?.emit?.('ui:dirty', { slice: 'chronicles' }); } catch { /* ignore */ }
        }
    };

    const next = (chronicleState.chain || Promise.resolve()).catch(() => {}).then(run);
    chronicleState.chain = next.catch(() => {});
    return next;
}

export async function exportPublicChroniclesToWorldbook(chatId = currentChatId(), { bookName = '' } = {}) {
    const entries = exportPublicChroniclesForWorldbook(graph);
    if (!entries.length) {
        return {
            ok: false,
            savedToHost: false,
            count: 0,
            entries: [],
            worldbook: { entries: {} },
            bookName: '',
            message: '当前聊天尚无公开可导出的每楼纪要'
        };
    }

    const ctx = getContext();
    const rawChat = String(chatId || ctx?.chatId || 'chat').trim();
    const safeChat = rawChat.replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36) || 'chat';
    const targetBook = String(bookName || '').trim() || `哈罗每楼纪要_${safeChat}`;

    const worldbookEntries = {};
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        worldbookEntries[String(i)] = {
            uid: i,
            key: Array.isArray(e.key) ? [...e.key] : [],
            keysecondary: [],
            comment: e.comment,
            content: e.content,
            constant: false,
            selective: true,
            order: Number.isInteger(e.order) ? e.order : (100 + i),
            position: 0,
            disable: false
        };
    }
    const worldbook = { entries: worldbookEntries };

    const hostSave = typeof ctx?.saveWorldInfo === 'function'
        ? ctx.saveWorldInfo.bind(ctx)
        : (typeof globalThis.saveWorldInfo === 'function' ? globalThis.saveWorldInfo.bind(globalThis) : null);

    if (hostSave) {
        try {
            await hostSave(targetBook, worldbook, true);
            return {
                ok: true,
                savedToHost: true,
                bookName: targetBook,
                count: entries.length,
                entries,
                worldbook,
                message: `已导出 ${entries.length} 条纯净公开纪要到世界书「${targetBook}」`
            };
        } catch (err) {
            const reason = String(err?.message || err || '写入失败').slice(0, 120);
            return {
                ok: true,
                savedToHost: false,
                bookName: targetBook,
                count: entries.length,
                entries,
                worldbook,
                message: `已生成 ${entries.length} 条纯净公开纪要（酒馆世界书写入失败：${reason}，可改用 JSON 导出）`
            };
        }
    }

    return {
        ok: true,
        savedToHost: false,
        bookName: targetBook,
        count: entries.length,
        entries,
        worldbook,
        message: `已生成 ${entries.length} 条纯净公开纪要世界书数据`
    };
}
