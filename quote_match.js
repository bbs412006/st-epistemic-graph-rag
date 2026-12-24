// Single source of truth for locating model-submitted quotes in story prose.
// Delegates character projection to text_norm.js while preserving exact offsets
// back to the original prose.
import { projectQuote } from './text_norm.js';

function project(text) {
    return projectQuote(text, { stripHtml: false });
}

export function normalizeQuoteText(text) {
    return project(text).norm;
}

export function findQuoteSpan(prose, quote) {
    if (typeof prose !== 'string' || typeof quote !== 'string') return null;
    const q = quote.trim();
    if (!q) return null;
    const exactAt = prose.indexOf(q);
    if (exactAt >= 0) {
        return { start: exactAt, end: exactAt + q.length, exact: true, matched: q };
    }
    const qProj = project(q);
    if (qProj.norm.length < 2 || !/[\p{L}\p{N}]/u.test(qProj.norm)) return null;
    const pProj = project(prose);
    const at = pProj.norm.indexOf(qProj.norm);
    if (at < 0) return null;
    const start = pProj.starts[at];
    const end = pProj.ends[at + qProj.norm.length - 1];
    return { start, end, exact: false, matched: prose.slice(start, end) };
}

export function includesQuote(prose, quote) {
    return Boolean(findQuoteSpan(prose, quote));
}
