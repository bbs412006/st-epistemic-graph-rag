// Haro runtime · Background analysisApi worker for Plan-C Coexist macro/private backdrop splitting.
import { getContext } from '../../../extensions.js';
import { bookSources } from './archive_sources.js';
import {
    COEXIST_SPLIT_SYSTEM_RULES,
    buildCoexistSplitPrompt,
    coexistFactsDigest,
    coexistNeedsApiSplit,
    coexistSourceStamp,
    getValidCoexistBackdrop,
    parseCoexistSplitResponse
} from './coexist_backdrop.js';
import { beginLiveOp, recordMemoryOp, traceApiCall } from './diagnostics.js';
import { summaryBook } from './floor_source.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { currentChatId, getSettings } from './runtime_config.js';
import { graph } from './runtime_session.js';
import { archiveState, storeState, uiHooks } from './runtime_state.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { reconcileTransamSyncState } from './transam_sync_state.js';

function coexistModelLabel(cfg = {}) {
    const mode = cfg?.mode || 'tavern';
    if (mode === 'openai-compatible') return cfg.model || '记忆分析副 API';
    if (mode === 'profile') return cfg.profileId || '酒馆连接档';
    return '酒馆主模型';
}

export function resolveCoexistProvider(settings = getSettings()) {
    const base = analysisProvider(settings);
    const analysis = settings?.analysisApi;
    const summary = settings?.summaryApi;
    if ((!analysis?.mode || analysis.mode === 'inherit') && summary && base.config) {
        const cfg = { ...base.config };
        const hasAnalysisThinking = analysis?.disableThinking !== undefined ||
            (typeof analysis?.thinkingLevel === 'string' && analysis.thinkingLevel && analysis.thinkingLevel !== 'default');
        if (!hasAnalysisThinking) {
            if (summary.disableThinking !== undefined) cfg.disableThinking = summary.disableThinking;
            if (summary.thinkingLevel !== undefined) cfg.thinkingLevel = summary.thinkingLevel;
            if (summary.thinkingParam !== undefined) cfg.thinkingParam = summary.thinkingParam;
        }
        if (analysis?.maxOutputTokens === undefined && summary.maxOutputTokens !== undefined) {
            cfg.maxOutputTokens = summary.maxOutputTokens;
        }
        if (analysis?.stream === undefined && summary.stream === true) {
            cfg.stream = true;
        }
        if (analysis?.customSystemPrefix === undefined && typeof summary.customSystemPrefix === 'string' && summary.customSystemPrefix.trim()) {
            cfg.customSystemPrefix = summary.customSystemPrefix;
        }
        if (!analysis?.twinTailMode && summary.twinTailMode) {
            cfg.twinTailMode = summary.twinTailMode;
        }
        return { kind: base.kind, config: cfg };
    }
    return base;
}

export function canRunCoexistBackdropApi(settings = getSettings(), { manual = false } = {}) {
    const provider = resolveCoexistProvider(settings);
    if (settings?.enabled === false) return { ok: false, provider, reason: 'disabled' };
    if (settings?.transamArchivePolicy !== 'coexist') return { ok: false, provider, reason: 'policy' };
    if (settings?.coexistApiRefine === false) return { ok: false, provider, reason: 'refine_off' };
    if (!manual && settings?.pauseBackground) return { ok: false, provider, reason: 'paused' };
    const cfg = provider?.config;
    if (!cfg || cfg.mode === 'tavern') return { ok: false, provider, reason: 'tavern_only' };
    if (cfg.mode === 'profile' && !String(cfg.profileId || '').trim()) {
        return { ok: false, provider, reason: 'incomplete_api' };
    }
    if (cfg.mode === 'openai-compatible' && (!String(cfg.baseUrl || '').trim() || !String(cfg.model || '').trim())) {
        return { ok: false, provider, reason: 'incomplete_api' };
    }
    return { ok: true, provider, reason: '' };
}

export function abortCoexistBackdropJobs() {
    if (archiveState.coexistController) {
        const ctrl = archiveState.coexistController;
        archiveState.coexistController = null;
        try { ctrl.abort(); } catch { /* ignore */ }
    }
    archiveState.coexistRunning = false;
}

export function pruneInvalidatedCoexistBackdrops(targetGraph, batchName = '') {
    if (!targetGraph?.coexistBackdrops?.size || !batchName) return 0;
    let removed = 0;
    for (const key of [...targetGraph.coexistBackdrops.keys()]) {
        try {
            const parsed = JSON.parse(key);
            if (Array.isArray(parsed) && parsed[0] === 'book' && parsed[2] === batchName) {
                targetGraph.coexistBackdrops.delete(key);
                removed++;
            }
        } catch { /* keep non-json keys */ }
    }
    if (removed > 0) targetGraph.graphVersion++;
    return removed;
}

const COEXIST_SKIP_REASONS = {
    disabled: '哈罗记忆库当前未启用',
    policy: '当前未处于协同共存模式',
    refine_off: '已关闭「副 API 精细脱敏」开关',
    paused: '后台任务已暂停',
    tavern_only: '未配置独立副 API，协同模式自动使用本地 0-API 脱敏',
    incomplete_api: '记忆分析接口配置不完整（请先选择连接档或填写 Base URL 与模型名）',
    no_book: '当前聊天的图谱尚未载入或未绑定三红总结书',
    busy: '三红大总结正在运行，请稍后重试',
    aborted: '生成已取消或聊天已切换'
};

export async function runCoexistBackdropSync(chatId = currentChatId(), { manual = false, batches = null, force = false } = {}) {
    const settings = getSettings();
    const check = canRunCoexistBackdropApi(settings, { manual });
    if (!check.ok) {
        const msg = COEXIST_SKIP_REASONS[check.reason] || '';
        if (manual && check.reason === 'incomplete_api') {
            archiveState.coexistLastError = msg;
            uiHooks.updateStatus?.();
        }
        return { ok: false, reason: check.reason, processed: 0, skipped: 0, failed: 0, lastError: msg };
    }
    const ctx = getContext();
    const cid = chatId || ctx?.chatId;
    const bookName = summaryBook(ctx || {});
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId || !bookName || typeof ctx?.loadWorldInfo !== 'function') {
        return { ok: false, reason: 'no_book', processed: 0, skipped: 0, failed: 0, lastError: COEXIST_SKIP_REASONS.no_book };
    }
    if (detectTransAmPresence(ctx, globalThis).busy) {
        return { ok: false, reason: 'busy', processed: 0, skipped: 0, failed: 0, lastError: COEXIST_SKIP_REASONS.busy };
    }

    const epoch = storeState.sessionEpoch;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
    abortCoexistBackdropJobs();
    archiveState.coexistController = ctrl;
    archiveState.coexistRunning = true;
    archiveState.coexistLastError = '';
    const liveOp = beginLiveOp(cid, {
        opType: 'transam_batch',
        title: '协同共存 · 宏观底稿生成',
        summary: '正在读取三红归档批次并核对脱敏缓存…'
    });
    uiHooks.updateStatus?.();

    const stillValid = () => {
        if (ctrl.signal?.aborted) return false;
        const liveCtx = getContext();
        const liveSettings = getSettings();
        if (storeState.sessionEpoch !== epoch || liveCtx?.chatId !== cid || storeState.activeGraphChatId !== cid) return false;
        if (summaryBook(liveCtx || {}) !== bookName) return false;
        if (!liveSettings.enabled || liveSettings.transamArchivePolicy !== 'coexist' || liveSettings.coexistApiRefine === false) return false;
        if (!manual && liveSettings.pauseBackground) return false;
        if (detectTransAmPresence(liveCtx, globalThis).busy) return false;
        return true;
    };

    let processed = 0;
    let skipped = 0;
    let failed = 0;
    let lastError = '';
    const items = [];
    let book = null;
    try {
        book = await ctx.loadWorldInfo(bookName);
        if (!book || !stillValid()) {
            return { ok: false, reason: 'aborted', processed: 0, skipped: 0, failed: 0, lastError: COEXIST_SKIP_REASONS.aborted, items };
        }
        const liveCtx = getContext();
        const allSources = bookSources(bookName, book, liveCtx.chat);
        const batchSet = Array.isArray(batches) && batches.length ? new Set(batches.filter(Boolean)) : null;
        const candidates = batchSet
            ? allSources.filter(s => (s.contributingBatches || []).some(b => batchSet.has(b)))
            : allSources;

        const provider = check.provider;
        const modelLabel = coexistModelLabel(provider.config);
        const systemPrompt = buildBackfillSystemPrompt(COEXIST_SPLIT_SYSTEM_RULES, {
            mode: provider.config.mode,
            customSystemPrefix: provider.config.customSystemPrefix
        });

        let stepIdx = 0;
        const estimatedNeed = candidates.filter(s => coexistNeedsApiSplit(s, graph) && (force || !getValidCoexistBackdrop(graph, s, { requireDigest: true }))).length;
        for (const source of candidates) {
            if (!stillValid()) break;
            if (!coexistNeedsApiSplit(source, graph)) {
                skipped++;
                continue;
            }
            if (!force && getValidCoexistBackdrop(graph, source, { requireDigest: true })) {
                skipped++;
                continue;
            }
            const stamp = coexistSourceStamp(source);
            const digest = coexistFactsDigest(source, graph);
            const failKey = `${cid}\0${source.key}\0${stamp}\0${digest}`;
            if (!manual && !force && (archiveState.coexistFailures.get(failKey) || 0) >= 2) {
                skipped++;
                continue;
            }
            stepIdx++;
            const prompt = buildCoexistSplitPrompt(source, graph);
            const floors = [...new Set((source.refs || []).map(([fl]) => fl).filter(fl => Number.isInteger(fl) && fl >= 0))].sort((a, b) => a - b);
            const rangeLabel = floors.length > 1 ? `#${floors[0]}–#${floors[floors.length - 1]}` : (floors.length === 1 ? `#${floors[0]}` : '归档单元');
            const firstFloor = floors[0] ?? null;
            liveOp.update({
                floor: firstFloor,
                summary: `正在使用 ${modelLabel} 精细脱敏第 ${stepIdx}/${Math.max(stepIdx, estimatedNeed)} 条三红归档（${rangeLabel}）…`
            });
            try {
                const record = await traceApiCall('协同底稿脱敏', liveCtx, async diagnostics => {
                    // Do not hardcode a tight responseLength cap (e.g. 2048): let thinking/custom endpoints use
                    // their native limit or the user's explicit maxOutputTokens, matching backfill_requests.js.
                    const out = await generateSummary(provider.config, {
                        ...STRUCTURED_EXTRACTION_OPTIONS,
                        kind: provider.kind,
                        systemPrompt,
                        prompt,
                        diagnostics,
                        singleResult: true,
                        requireComplete: true,
                        signal: ctrl.signal,
                        timeoutMs: 180000
                    }, liveCtx);
                    if (diagnostics) {
                        diagnostics.responseChars = out?.length;
                        diagnostics.decoding = true;
                    }
                    let rejectReason = '';
                    const parsedRecord = parseCoexistSplitResponse(out, source, graph, {
                        model: modelLabel,
                        onReject: reason => { rejectReason = reason; }
                    });
                    if (!parsedRecord) {
                        throw Object.assign(
                            new Error(`模型返回内容无法解析为底稿拆分 JSON（${rejectReason || '格式不符'}）`),
                            { code: 'INVALID_JSON' }
                        );
                    }
                    return parsedRecord;
                }, firstFloor);
                if (!stillValid()) break;
                const saved = await enqueueGraphWrite(cid, async () => {
                    if (!stillValid()) return false;
                    if (!graph.coexistBackdrops) graph.coexistBackdrops = new Map();
                    graph.coexistBackdrops.set(source.key, record);
                    graph.graphVersion++;
                    await persistCurrentGraph(cid);
                    return true;
                });
                if (saved) {
                    processed++;
                    archiveState.coexistFailures.delete(failKey);
                    items.push({
                        key: source.key,
                        label: rangeLabel,
                        batches: Array.isArray(source.contributingBatches) ? [...source.contributingBatches] : [],
                        status: record.clean ? 'clean' : 'ready',
                        gatedCount: Array.isArray(record.gatedDetails) ? record.gatedDetails.length : 0,
                        error: ''
                    });
                }
            } catch (err) {
                if (ctrl.signal?.aborted) break;
                failed++;
                lastError = String(err?.message || err || '请求失败').slice(0, 180);
                archiveState.coexistFailures.set(failKey, (archiveState.coexistFailures.get(failKey) || 0) + 1);
                items.push({
                    key: source.key,
                    label: rangeLabel,
                    batches: Array.isArray(source.contributingBatches) ? [...source.contributingBatches] : [],
                    status: 'failed',
                    gatedCount: 0,
                    error: lastError
                });
                console.warn('[EpistemicGraphRAG] 协同底稿脱敏失败:', source.key, lastError);
            }
        }

        if (storeState.sessionEpoch === epoch && currentChatId() === cid) {
            if (lastError && failed > 0) archiveState.coexistLastError = lastError;
            else if (processed > 0) archiveState.coexistLastError = '';
            const finalCtx = getContext();
            if (book) reconcileTransamSyncState(finalCtx, { book, bookName, notify: false });
            if (processed > 0 || failed > 0) {
                archiveState.lastTransamSyncResult = {
                    chatId: cid,
                    at: Date.now(),
                    kind: 'backdrop',
                    title: '协同共存 · 精细宏观底稿生成',
                    outcome: failed > 0 && !processed ? 'backdrop_failed' : (failed > 0 ? 'partial_failed' : 'synced'),
                    summary: processed > 0
                        ? `已生成 ${processed} 条精细宏观底稿${failed > 0 ? `，另有 ${failed} 条失败` : ''}`
                        : `${failed} 条精细宏观底稿生成失败`,
                    model: modelLabel,
                    processed,
                    skipped,
                    failed,
                    lastError,
                    items
                };
            }
            if (processed > 0) {
                liveOp.finish({
                    opType: 'transam_batch',
                    status: failed > 0 ? 'warn' : 'done',
                    title: '协同共存 · 宏观底稿精细脱敏',
                    summary: `已通过记忆分析接口（${modelLabel}）生成 ${processed} 条纯净宏观底稿${failed > 0 ? `（另有 ${failed} 条失败：${lastError}）` : '，出站 0ms 复用并保留本地规则双保险'}`,
                    stats: { processed, skipped, failed, model: modelLabel }
                });
            } else if (failed > 0 && manual) {
                liveOp.finish({
                    opType: 'transam_batch',
                    status: 'error',
                    title: '协同共存 · 宏观底稿生成失败',
                    summary: `${failed} 条底稿生成失败（${lastError}），当前继续使用本地 0-API 规则安全兜底`,
                    stats: { processed, skipped, failed, model: modelLabel, error: lastError }
                });
            }
        }
        return { ok: failed === 0 || processed > 0, processed, skipped, failed, lastError, model: modelLabel, items };
    } finally {
        if (!liveOp.settled) liveOp.discard();
        if (archiveState.coexistController === ctrl) {
            archiveState.coexistController = null;
            archiveState.coexistRunning = false;
            uiHooks.updateStatus?.();
        }
    }
}

export function enqueueCoexistBackdropSync(chatId = currentChatId(), opts = {}) {
    const cid = chatId || currentChatId();
    if (!cid) return Promise.resolve({ ok: false, reason: 'no_chat', processed: 0, skipped: 0, failed: 0, lastError: '' });
    const next = (archiveState.coexistChain || Promise.resolve())
        .catch(() => {})
        .then(() => runCoexistBackdropSync(cid, opts));
    archiveState.coexistChain = next.catch(() => {});
    return next;
}
