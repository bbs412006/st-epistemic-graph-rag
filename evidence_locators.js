// Layered quote anchoring locators extracted from npc_evidence.js (L1 Anchor tier).
// Pure module returning both the exact matched span and which anchoring tier matched.

import { findQuoteSpan } from './quote_match.js';
import { cleanProseText, projectLettersAndStops } from './text_norm.js';

export const ELLIPSIS_UNSAFE_GAP_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|拒绝|如果|假如|假设|要是|若是|假装|梦见|想象|本以为|以为|怀疑|听说|据说|传言|传闻|离开|离场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|\b(?:not|never|didn't|did not|couldn't|if|pretend\w*|imagined|dreamed)\b)/iu;

export const GROUNDED_NEG_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|否定|驳斥|拒绝|推翻|反对|假装|谎称|编造|怀疑|如果|假如|假设|要是|若是|梦见|想象|本以为|以为|听说|据说|传言|传闻|无|\b(?:not|never|didn't|did not|couldn't|denied|deny|refuse|refused|pretend\w*|imagined|dreamed)\b)/giu;

export const EXPLICIT_PERCEPTION_CLAIM_RE = /(?:亲眼|亲耳|盯着|目睹|目击|看见|看到|看清|听见|听到|听清|发现|察觉)/u;

export function extractGroundedUnits(text) {
    const stripped = String(text || '').replace(/[的了着过地得把将在给向对和与于这那一个些份张条封只件位句段,.;:!?"'—…\s]/gu, ' ');
    const units = [];
    for (const [run] of stripped.matchAll(/[\p{L}\p{N}_-]+/gu)) {
        if (!run) continue;
        if (/\p{Script=Han}/u.test(run)) {
            if (run.length === 2) units.push(run);
            else if (run.length >= 3) {
                for (let i = 0; i + 2 <= run.length; i++) units.push(run.slice(i, i + 2));
            }
        } else if (run.length >= 2) {
            units.push(run);
        }
    }
    return [...new Set(units)];
}

export function createEvidenceLocators(body, deps = {}) {
    const {
        concealed,
        soloOrPrivate,
        perceptionBlocked,
        absent,
        asleep,
        hypothetical,
        unreal,
        observation,
        overlaps,
        clean = cleanProseText,
    } = deps;

    let bodyLDProj = null;
    const getBodyLD = () => (bodyLDProj ??= projectLettersAndStops(body));

    const findPunctFlexibleSpan = (rawQuote, minOffset = 0, maxOffset = body.length) => {
        const qProj = projectLettersAndStops(rawQuote);
        if (qProj.norm.length < 4) return null;
        const pProj = getBodyLD();
        let searchFrom = 0;
        while (searchFrom < pProj.norm.length) {
            const at = pProj.norm.indexOf(qProj.norm, searchFrom);
            if (at < 0) return null;
            const start = pProj.starts[at];
            const end = pProj.ends[at + qProj.norm.length - 1];
            if (start >= minOffset && end <= maxOffset && end - start <= 1800) {
                const matched = body.slice(start, end);
                if (!matched.includes('\n\n')) {
                    return { start, end, exact: false, matched, tier: 'punct_flex' };
                }
            }
            if (start > maxOffset) return null;
            searchFrom = at + 1;
        }
        return null;
    };

    const matchSegment = (seg, minOffset, maxOffset) => {
        const slice = body.slice(minOffset, maxOffset);
        const direct = findQuoteSpan(slice, seg);
        if (direct) return { start: minOffset + direct.start, end: minOffset + direct.end };
        const flex = findPunctFlexibleSpan(seg, minOffset, maxOffset);
        if (flex) return { start: flex.start, end: flex.end };
        return null;
    };

    const findSequentialSpan = (segs, maxGap, minTotalChars) => {
        if (segs.length < 2 || segs.length > 4) return null;
        if (segs.reduce((sum, s) => sum + s.length, 0) < minTotalChars) return null;
        let searchFrom = 0;
        for (let tries = 0; tries < 8 && searchFrom < body.length; tries++) {
            const firstHit = matchSegment(segs[0], searchFrom, body.length);
            if (!firstHit) break;
            const firstStart = firstHit.start;
            let cursor = firstHit.end;
            let matchedAll = true;
            for (let k = 1; k < segs.length; k++) {
                const winEnd = Math.min(body.length, cursor + maxGap);
                const nextHit = matchSegment(segs[k], cursor, winEnd);
                if (!nextHit) { matchedAll = false; break; }
                const gap = body.slice(cursor, nextHit.start);
                if (gap.includes('\n\n') || ELLIPSIS_UNSAFE_GAP_RE.test(gap)) { matchedAll = false; break; }
                cursor = nextHit.end;
            }
            if (matchedAll && cursor - firstStart <= 1800) {
                return { start: firstStart, end: cursor, exact: false, matched: body.slice(firstStart, cursor), tier: 'ellipsis' };
            }
            searchFrom = firstStart + 1;
        }
        return null;
    };

    const findEllipsisSpan = (rawQuote) => {
        if (!rawQuote) return null;
        if (rawQuote.includes('…')) {
            const segs = rawQuote.split('…').map(s => s.trim()).filter(Boolean);
            if (segs.length >= 2 && segs.length <= 4 && segs.every(s => s.length >= 2 && /[\p{L}\p{N}]/u.test(s))) {
                const hit = findSequentialSpan(segs, 240, 6);
                if (hit) return hit;
            }
        }
        const clauses = rawQuote.split(/[,;]/u).map(s => s.trim()).filter(Boolean);
        if (clauses.length >= 2 && clauses.length <= 3 && clauses.every(s => s.length >= 4 && /[\p{L}\p{N}]/u.test(s))) {
            const hit = findSequentialSpan(clauses, 160, 10);
            if (hit) return hit;
        }
        const colonAt = rawQuote.indexOf(':');
        if (colonAt >= 2 && colonAt <= 20) {
            const lead = rawQuote.slice(0, colonAt).trim();
            const tail = rawQuote.slice(colonAt + 1).trim();
            if (lead.length >= 2 && tail.length >= 6 && /^[\p{L}\p{N}·•・\s]+$/u.test(lead) && /[\p{L}\p{N}]/u.test(tail)) {
                return findSequentialSpan([lead, tail], 120, 8);
            }
        }
        return null;
    };

    let bodySentences = null;
    const getBodySentences = () => {
        if (bodySentences) return bodySentences;
        const out = [];
        for (const m of body.matchAll(/[^.!?\n;]+[.!?\n;]?/gu)) {
            const raw = m[0];
            const trimmed = raw.trim();
            if (trimmed.length < 4) continue;
            const start = m.index + raw.indexOf(trimmed);
            out.push({ start, end: start + trimmed.length, text: trimmed });
        }
        bodySentences = out;
        return out;
    };

    const findPublicGroundedSpan = (rawQuote, fact, type, grant) => {
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        if (!rawQuote || rawQuote.length < 4 || rawQuote.length > 600 || /[<>]/u.test(rawQuote)) return null;
        if (grant?.noticedCue || grant?.distortedContent) return null;
        const content = clean(fact?.content);
        if (!content || fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length) return null;
        if (concealed?.test(content) || soloOrPrivate?.test(content)) return null;
        if (rawQuote.endsWith('.')) {
            const stem = rawQuote.slice(0, -1) + ',';
            const at = body.indexOf(stem);
            if (at >= 0) {
                const rest = body.slice(at + stem.length).split(/[.!?\n;]/u, 1)[0];
                if (ELLIPSIS_UNSAFE_GAP_RE.test(rest) || concealed?.test(rest) ||
                    soloOrPrivate?.test(rest) || perceptionBlocked?.test(rest) ||
                    absent?.test(rest) || asleep?.test(rest)) {
                    return null;
                }
            }
        }
        const units = extractGroundedUnits(rawQuote);
        const minUnits = rawQuote.length <= 8 ? 2 : 3;
        if (units.length < minUnits) return null;
        const quoteNeg = (rawQuote.match(GROUNDED_NEG_RE) || []).length;
        const claimsPerception = EXPLICIT_PERCEPTION_CLAIM_RE.test(rawQuote);
        let best = null;
        let bestScore = 0;
        for (const s of getBodySentences()) {
            if (hypothetical?.test(s.text) || unreal?.test(s.text)) continue;
            if (((s.text.match(GROUNDED_NEG_RE) || []).length) !== quoteNeg) continue;
            if (claimsPerception && !observation?.test(s.text) && !s.text.includes('盯着')) continue;
            let hits = 0;
            for (const u of units) {
                if (s.text.includes(u)) hits++;
            }
            const ratio = hits / units.length;
            if (hits >= minUnits && ratio >= 0.65 && (!overlaps || overlaps(s.text, content)) && ratio > bestScore) {
                bestScore = ratio;
                best = s;
            }
        }
        return best ? { start: best.start, end: best.end, exact: false, matched: best.text, grounded: true, tier: 'grounded' } : null;
    };

    const locateGrantSpan = (rawQuote, fact, type, grant) => {
        if (!rawQuote) return { start: 0, end: 0, exact: true, matched: '', tier: 'empty' };
        const direct = findQuoteSpan(body, rawQuote);
        if (direct) return { ...direct, tier: direct.exact ? 'exact' : 'normalized' };
        return findPunctFlexibleSpan(rawQuote) || findEllipsisSpan(rawQuote) || findPublicGroundedSpan(rawQuote, fact, type, grant);
    };

    return {
        getBodyLD,
        getBodySentences,
        findPunctFlexibleSpan,
        findSequentialSpan,
        findEllipsisSpan,
        findPublicGroundedSpan,
        locateGrantSpan,
    };
}
