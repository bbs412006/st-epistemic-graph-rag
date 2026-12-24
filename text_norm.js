// Single source of truth for text normalization and offset-preserving projections.
// Pure leaf module with zero internal dependencies so both domain verifiers and
// runtime adapters can share identical canonicalization rules.

export const BENIGN_BLOCK_HTML_RE = /<\/?(?:br|p|div|hr|blockquote|h[1-6])\b[^>]*>/giu;
export const BENIGN_INLINE_HTML_RE = /<\/?(?:span|font|b|strong|i|em|u|s|del|ins|small|big|sub|sup|ruby|rt|rp)\b[^>]*>/giu;
export const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
export const MARKDOWN_EMPHASIS_RE = /\*\*|__|~~|\*|`/gu;
export const END_PUNCT_ALL_RE = /[。！？；，、.!?;,]+$/gu;
export const END_PUNCT_ONE_RE = /[。！？；.!?;]$/u;

export const NORM_PROFILES = Object.freeze({
    QUOTE: 'QUOTE',
    QUOTE_HTML: 'QUOTE_HTML',
    LETTERS: 'LETTERS',
    KEY: 'KEY',
    TRIM_END: 'TRIM_END',
    PROSE_CLEAN: 'PROSE_CLEAN',
});

export function stripBenignHtml(text) {
    if (typeof text !== 'string' || !text) return '';
    return text
        .replace(HTML_COMMENT_RE, '')
        .replace(BENIGN_BLOCK_HTML_RE, '\n')
        .replace(BENIGN_INLINE_HTML_RE, '');
}

export function cleanProseText(value) {
    if (typeof value !== 'string' || !value) return '';
    return value
        .normalize('NFKC')
        .toLowerCase()
        .replace(HTML_COMMENT_RE, '')
        .replace(BENIGN_BLOCK_HTML_RE, '\n')
        .replace(BENIGN_INLINE_HTML_RE, '')
        .replace(MARKDOWN_EMPHASIS_RE, '')
        .replace(/[“”「」『』]/gu, '"')
        .replace(/[‘’]/gu, "'")
        .replace(/。/gu, '.')
        .replace(/……|…|\.{3,}/gu, '…')
        .replace(/——|--/gu, '—')
        .replace(/[ \t]+/g, ' ')
        .replace(/ ?([,.!?:;"]) ?/gu, '$1')
        .trim();
}

export function stripEndPunct(value, { all = true, stripMarkdown = false, nfkc = false } = {}) {
    if (typeof value !== 'string') return '';
    let out = nfkc ? value.normalize('NFKC') : value;
    if (stripMarkdown) out = out.replace(MARKDOWN_EMPHASIS_RE, '');
    out = out.replace(/\s+/g, ' ').trim();
    return out.replace(all ? END_PUNCT_ALL_RE : END_PUNCT_ONE_RE, '').trim();
}

export function normalizeComparisonKey(value, { stripSymbols = true } = {}) {
    if (typeof value !== 'string' || !value) return '';
    const pattern = stripSymbols ? /[\p{P}\p{S}\s]+/gu : /[\p{P}\s]+/gu;
    return value.normalize('NFKC').toLowerCase().replace(pattern, '');
}

export function projectQuote(text, { stripHtml = false } = {}) {
    const src = stripHtml ? stripBenignHtml(String(text || '')) : String(text || '');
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
    return { norm, starts, ends, source: src };
}

export function projectLetters(text) {
    const src = String(text || '');
    let norm = '';
    const starts = [];
    const ends = [];
    let i = 0;
    while (i < src.length) {
        const cp = src.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        const folded = src.slice(i, i + step).normalize('NFKC').toLowerCase();
        for (const ch of folded) {
            if (/[\p{L}\p{N}]/u.test(ch)) {
                norm += ch;
                starts.push(i);
                ends.push(i + step);
            }
        }
        i += step;
    }
    return { norm, starts, ends, source: src };
}

// Preserves sentence-ending stops (. ! ? ;) so replacing a continuation comma
// with a forged period can never bypass punct-flexible quote anchoring.
export function projectLettersAndStops(text) {
    const src = String(text || '');
    let norm = '';
    const starts = [];
    const ends = [];
    let i = 0;
    while (i < src.length) {
        const cp = src.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        const ch = src.slice(i, i + step);
        if (/[\p{L}\p{N}.!?;]/u.test(ch)) {
            norm += ch;
            starts.push(i);
            ends.push(i + step);
        }
        i += step;
    }
    return { norm, starts, ends, source: src };
}

export function projectText(text, profile = NORM_PROFILES.QUOTE) {
    switch (profile) {
        case NORM_PROFILES.QUOTE_HTML:
            return projectQuote(text, { stripHtml: true });
        case NORM_PROFILES.LETTERS:
            return projectLetters(text);
        case NORM_PROFILES.KEY: {
            const norm = normalizeComparisonKey(String(text || ''));
            return { norm, starts: [], ends: [], source: String(text || '') };
        }
        case NORM_PROFILES.TRIM_END: {
            const norm = stripEndPunct(String(text || ''));
            return { norm, starts: [], ends: [], source: String(text || '') };
        }
        case NORM_PROFILES.PROSE_CLEAN: {
            const norm = cleanProseText(String(text || ''));
            return { norm, starts: [], ends: [], source: String(text || '') };
        }
        case NORM_PROFILES.QUOTE:
        default:
            return projectQuote(text, { stripHtml: false });
    }
}

export function normalizeByProfile(text, profile = NORM_PROFILES.QUOTE) {
    return projectText(text, profile).norm;
}
