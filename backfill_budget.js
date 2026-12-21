// Token budgeting and eligible batch selection.
import { buildFloorCoverageIndex, settledUnit, backfillUnitStatus } from './floor_coverage.js';

const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;

function clampInt(value, min, max) {
    return Math.min(max, Math.max(min, Math.round(value)));
}

export function estimateBackfillTokens(text) {
    if (typeof text !== 'string' || !text) return 0;
    let total = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (CJK_CHAR_RE.test(ch)) total += 1.0;
        else if (ASCII_ALNUM_RE.test(ch)) total += 0.28;
        else total += 0.5;
    }
    return Math.ceil(total);
}

export function resolveBackfillBudget({ batchTokens = 0, model = '', maxContext = 0 } = {}) {
    const rawManual = Number(batchTokens);
    const isManual = Number.isFinite(rawManual) && rawManual > 0;
    const modelLower = String(model || '').trim().toLowerCase();
    const rawMaxContext = Number(maxContext);
    const validMaxContext = Number.isFinite(rawMaxContext) && rawMaxContext > 0 ? Math.floor(rawMaxContext) : 0;

    let inputTokens;
    if (isManual) {
        inputTokens = clampInt(rawManual, 1500, 200000);
    } else {
        if (/gemini-2\.5|gemini-3|gemini-4|gemini-(?:hydrogen|helium|neon|carbon|pro|flash)|claude-3\.5|claude-3-5|claude-3\.7|claude-4|claude-sonnet-4|claude-opus-4|gpt-4\.1|gpt-5/.test(modelLower)) {
            inputTokens = 100000;
        } else if (/deepseek|gpt-4o|qwen|glm-4|glm-5|moonshot|kimi/.test(modelLower)) {
            inputTokens = 48000;
        } else if (validMaxContext > 0) {
            inputTokens = clampInt(Math.floor(validMaxContext * 0.65), 2000, 100000);
        } else {
            inputTokens = 32000;
        }
        if (validMaxContext > 0) {
            inputTokens = Math.min(inputTokens, Math.max(1500, Math.floor(validMaxContext * 0.7)));
        }
    }

    const maxCount = clampInt(Math.floor(inputTokens / 1200), 4, 80);

    let maxOutputTokens = 16384;
    if (/gemini-2\.5|gemini-3|gemini-4|gemini-(?:hydrogen|helium|neon|carbon)/.test(modelLower)) {
        maxOutputTokens = 32768;
    } else if (/claude-3\.5|claude-3-5|claude-3\.7|claude-4|claude-sonnet-4|claude-opus-4|gpt-4\.1|gpt-5/.test(modelLower)) {
        maxOutputTokens = 16384;
    } else if (/deepseek/.test(modelLower)) {
        maxOutputTokens = 8192;
    }

    return {
        inputTokens,
        maxCount,
        maxOutputTokens,
        mode: isManual ? 'manual' : 'auto',
    };
}

export function estimateBatchTokens(batch, { overheadTokens = 900, perSourceOverheadTokens = 32 } = {}) {
    if (!Array.isArray(batch) || !batch.length) return 0;
    let total = Number(overheadTokens) || 0;
    const perItem = Number(perSourceOverheadTokens) || 0;
    for (const s of batch) {
        total += estimateBackfillTokens(s?.text) + perItem;
    }
    return Math.ceil(total);
}

export function nextBatch(sources, graph, maxCountOrOptions = 2, maxChars = 3600, index = buildFloorCoverageIndex(graph, { requireKnowledge: true })) {
    const batch = [];
    if (maxCountOrOptions && typeof maxCountOrOptions === 'object') {
        const opts = maxCountOrOptions;
        const idx = opts.index || index;
        const maxTokens = Math.max(1, Number(opts.maxTokens) || 32000);
        const overheadTokens = Math.max(0, Number(opts.overheadTokens ?? 900) || 0);
        const perSourceOverheadTokens = Math.max(0, Number(opts.perSourceOverheadTokens ?? 32) || 0);
        const maxCount = Math.max(1, Number(opts.maxCount ?? 64) || 64);
        let usedTokens = overheadTokens;
        for (const s of sources) {
            if (settledUnit(backfillUnitStatus(graph, s, idx))) continue;
            const itemTokens = estimateBackfillTokens(s.text) + perSourceOverheadTokens;
            if (batch.length && (batch.length >= maxCount || usedTokens + itemTokens > maxTokens)) break;
            batch.push(s);
            usedTokens += itemTokens;
        }
        return batch;
    }
    const maxCount = maxCountOrOptions;
    let chars = 0;
    for (const s of sources) {
        if (settledUnit(backfillUnitStatus(graph, s, index))) continue;
        if (batch.length && (batch.length >= maxCount || chars + s.text.length > maxChars)) break;
        batch.push(s);
        chars += s.text.length;
    }
    return batch;
}
