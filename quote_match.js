// Single source of truth for locating model-submitted quotes in story prose.
// Preserves every word, negation, clause punctuation and tag delimiter while
// normalizing harmless visual Markdown emphasis and typographic punctuation
// variants, and maps every match back to exact offsets in the original prose.

function project(text) {
    const src = String(text || '');
    let norm = '';
    const starts = [];
    const ends = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        const next = src[i + 1];
        if ((ch === '*' && next === '*') || (ch === '_' && next === '_') || (ch === '~' && next === '~')) {
            i += 2;
            continue;
        }
        if (ch === '*' || ch === '`') {
            i += 1;
            continue;
        }
        if (/\s/u.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '。') {
            norm += '.';
            starts.push(i);
            ends.push(i + 1);
            i += 1;
            continue;
        }
        if (ch === '…') {
            const start = i;
            while (i < src.length && src[i] === '…') i++;
            norm += '…';
            starts.push(start);
            ends.push(i);
            continue;
        }
        if (ch === '.' && next === '.' && src[i + 2] === '.') {
            const start = i;
            while (i < src.length && src[i] === '.') i++;
            norm += '…';
            starts.push(start);
            ends.push(i);
            continue;
        }
        if (ch === '—' || (ch === '-' && next === '-')) {
            const start = i;
            if (ch === '—') while (i < src.length && src[i] === '—') i++;
            else while (i < src.length && src[i] === '-') i++;
            norm += '—';
            starts.push(start);
            ends.push(i);
            continue;
        }
        if (ch === '“' || ch === '”' || ch === '「' || ch === '」' || ch === '『' || ch === '』' || ch === '"') {
            norm += '"';
            starts.push(i);
            ends.push(i + 1);
            i += 1;
            continue;
        }
        if (ch === '‘' || ch === '’' || ch === "'") {
            norm += "'";
            starts.push(i);
            ends.push(i + 1);
            i += 1;
            continue;
        }
        const cp = src.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        const folded = src.slice(i, i + step).normalize('NFKC').toLowerCase();
        for (const out of folded) {
            if (/\s/u.test(out)) continue;
            norm += out;
            starts.push(i);
            ends.push(i + step);
        }
        i += step;
    }
    return { norm, starts, ends };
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
