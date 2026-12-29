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
import { recordMemoryOp, traceApiCall } from './diagnostics.js';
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

export function canRunCoexistBackdropApi(settings = getSettings(), { manual = false } = {}) {
    const provider = analysisProvider(settings);
    if (settings?.enabled === false) return { ok: false, provider, reason: 'disabled' };
    if (settings?.transamArchivePolicy !== 'coexist') return { ok: false, provider, reason: 'policy' };
    if (settings?.coexistApiRefine === false) return { ok: false, provider, reason: 'refine_off' };
    if (!manual && settings?.pauseBackground) return { ok: false, provider, reason: 'paused' };
    if (!provider?.config || provider.config.mode === 'tavern') return { ok: false, provider, reason: 'tavern_only' };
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

export async function runCoexistBackdropSync(chatId = currentChatId(), { manual = false, batches = null, force = false } = {}) {
    const settings = getSettings();
    const check = canRunCoexistBackdropApi(settings, { manual });
    if (!check.ok) {
        return { ok: false, reason: check.reason, processed: 0, skipped: 0, failed: 0 };
    }
    const ctx = getContext();
    const cid = chatId || ctx?.chatId;
    const bookName = summaryBook(ctx || {});
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId || !bookName || typeof ctx?.loadWorldInfo !== 'function') {
        return { ok: false, reason: 'no_book', processed: 0, skipped: 0, failed: 0 };
    }
    if (detectTransAmPresence(ctx, globalThis).busy) {
        return { ok: false, reason: 'busy', processed: 0, skipped: 0, failed: 0 };
    }

    const epoch = storeState.sessionEpoch;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
    abortCoexistBackdropJobs();
    archiveState.coexistController = ctrl;
    archiveState.coexistRunning = true;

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
    let book = null;
    try {
        book = await ctx.loadWorldInfo(bookName);
        if (!book || !stillValid()) {
            return { ok: false, reason: 'aborted', processed: 0, skipped: 0, failed: 0 };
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
            const prompt = buildCoexistSplitPrompt(source, graph);
            const firstFloor = source.refs?.[0]?.[0] ?? null;
            try {
                const rawText = await traceApiCall('协同底稿脱敏', liveCtx, async diagnostics => {
                    const out = await generateSummary(provider.config, {
                        ...STRUCTURED_EXTRACTION_OPTIONS,
                        kind: provider.kind,
                        systemPrompt,
                        prompt,
                        diagnostics,
                        singleResult: true,
                        requireComplete: true,
                        responseLength: 2048,
                        signal: ctrl.signal,
                        timeoutMs: 90000
                    });
                    if (diagnostics) diagnostics.responseChars = out?.length;
                    return out;
                }, firstFloor);
                if (!stillValid()) break;
                const record = parseCoexistSplitResponse(rawText, source, graph, { model: modelLabel });
                if (!record) {
                    failed++;
                    archiveState.coexistFailures.set(failKey, (archiveState.coexistFailures.get(failKey) || 0) + 1);
                    continue;
                }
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
                }
            } catch {
                if (ctrl.signal?.aborted) break;
                failed++;
                archiveState.coexistFailures.set(failKey, (archiveState.coexistFailures.get(failKey) || 0) + 1);
            }
        }

        if (processed > 0 && storeState.sessionEpoch === epoch && currentChatId() === cid) {
            const finalCtx = getContext();
            reconcileTransamSyncState(finalCtx, { book, bookName, notify: false });
            recordMemoryOp(cid, {
                opType: 'transam_batch',
                title: '协同共存 · 宏观底稿精细脱敏',
                summary: `已通过记忆分析接口（${modelLabel}）生成 ${processed} 条纯净宏观底稿，出站 0ms 复用并保留本地规则双保险`,
                stats: { processed, skipped, failed, model: modelLabel }
            });
            uiHooks.updateStatus?.();
        }
        return { ok: true, processed, skipped, failed };
    } finally {
        if (archiveState.coexistController === ctrl) {
            archiveState.coexistController = null;
            archiveState.coexistRunning = false;
        }
    }
}

export function enqueueCoexistBackdropSync(chatId = currentChatId(), opts = {}) {
    const cid = chatId || currentChatId();
    if (!cid) return Promise.resolve({ ok: false, reason: 'no_chat', processed: 0, skipped: 0, failed: 0 });
    const next = (archiveState.coexistChain || Promise.resolve())
        .catch(() => {})
        .then(() => runCoexistBackdropSync(cid, opts));
    archiveState.coexistChain = next.catch(() => {});
    return next;
}
