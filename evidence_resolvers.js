// Subject, antecedent, co-present witness, quoted-speaker and pro-drop continuation
// resolvers extracted from npc_evidence.js (L3 Subject layer).
// Pure module operating on a pre-built prose context.

import { includesQuote } from './quote_match.js';
import { cleanProseText } from './text_norm.js';

export function createSubjectResolvers(ctx) {
    const {
        prose,
        body,
        narrativeBody,
        dialogueMask,
        inDialogueBefore,
        findOuterOpenQuotePos,
        spokenTextInSpan,
        cardUsesFirstPerson,
        protagUsesFirstPerson,
        hasSafePronounInSlice,
        getScenePronounState,
        otherNamesFor,
        otherNamesSameOrUnknownGender,
        isInActiveRoster,
        canonicalKeyFor,
        indexOfRef,
        overlaps,
        contradictedAnnouncement,
        clean = cleanProseText,
        re,
    } = ctx;

    const {
        absent,
        asleep,
        concealed,
        hypothetical,
        observation,
        onlyPresence,
        perceptionBlocked,
        reported,
        uncertainObservation,
        CO_PRESENT_BREAK_RE,
        EXCLUDED_PRON_PREFIX_RE,
        HE_RE_G,
        LATE_ARRIVAL_RE,
        OBJECT_PRON_VERB_RE,
        POSSESSIVE_OTHER_RE,
        REMOTE_MENTION_RE,
        SHE_RE_G,
        SOLO_OR_PRIVATE_NARR_RE,
        SOLO_OR_PRIVATE_RE,
    } = re;

    const dialogueAddressesProtag = (quote, start, names, sliceNarr, fact) => {
        const spokenText = spokenTextInSpan(start, start + quote.length);
        const addressesProtag = /你(?!们)|\byou\b/iu.test(spokenText);
        if (!addressesProtag || contradictedAnnouncement(prose, names, fact?.content)) return false;
        const outerOpen = findOuterOpenQuotePos(start);
        const openQuoteAt = outerOpen >= 0 ? outerOpen : (quote.includes('"') ? start + quote.indexOf('"') : start);
        const leadNarr = narrativeBody.slice(Math.max(0, openQuoteAt - 80), openQuoteAt).split(/[.!?;\n]/u).pop() || '';
        const selfTalkOrUnreal = /(?:自言自语|喃喃|默念|心想|心里|对着空气|对着空|对着照片|回忆|梦里|梦见|如果|假如|假设)/u.test(leadNarr);
        if (selfTalkOrUnreal) return false;
        const otherNames = otherNamesFor(names);
        const addressedOther = otherNames.some(o => {
            const esc = o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`(?:对着?|向着?|跟|给|朝|冲|问|告诉|通知|提醒)[^.!?\n;"]{0,6}${esc}`, 'u').test(leadNarr);
        });
        if (addressedOther) return false;
        const selfTokens = [...names, '你', 'you', ...(protagUsesFirstPerson ? ['我', 'i'] : [])].filter(Boolean);
        const hasNegativeNarr = selfTokens.some(t => {
            const at = indexOfRef(sliceNarr, t);
            if (at < 0) return false;
            const tail = sliceNarr.slice(at + t.length, at + t.length + 64).split(/[.!?;\n]/u)[0];
            return absent.test(tail) || asleep.test(tail) || perceptionBlocked.test(tail) || LATE_ARRIVAL_RE.test(sliceNarr.slice(Math.max(0, at - 24), at + t.length + 48));
        });
        return !hasNegativeNarr;
    };

    const resolvePronounAntecedent = (quote, start, names, type, uniquePron = '', rawNpc = '', ownerId = '') => {
        if (type !== 'ACTOR' && type !== 'WITNESS' && !(uniquePron && (type === 'HEARSAY' || type === 'RUMOR_FALSE'))) return null;
        const narrQuote = narrativeBody.slice(start, start + quote.length);
        if (uniquePron && hasSafePronounInSlice(narrQuote, start, uniquePron)) {
            const sameGenderOthers = otherNamesSameOrUnknownGender(names, uniquePron);
            const pronPos = indexOfRef(narrQuote, uniquePron);
            const beforePron = narrQuote.slice(0, pronPos);
            if (!sameGenderOthers.some(o => beforePron.includes(o))) {
                const winStart = Math.max(0, start - 2800);
                const wideBefore = narrativeBody.slice(winStart, start);
                let lastStart = -1, lastEnd = -1;
                for (const n of names) {
                    if (!n) continue;
                    const pos = wideBefore.lastIndexOf(n);
                    if (pos > lastStart) { lastStart = pos; lastEnd = pos + n.length; }
                }
                if (lastStart >= 0) {
                    const betweenNarr = narrativeBody.slice(winStart + lastEnd, start);
                    if (!sameGenderOthers.some(o => betweenNarr.includes(o)) && !CO_PRESENT_BREAK_RE.test(betweenNarr)) {
                        return { contextStart: winStart + lastStart, pronounNames: [...names, uniquePron] };
                    }
                } else if (isInActiveRoster(rawNpc, ownerId, names) && !CO_PRESENT_BREAK_RE.test(narrativeBody.slice(Math.max(0, start - 1400), start))) {
                    return { contextStart: start, pronounNames: [...names, uniquePron] };
                }
            }
        }
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        if (!uniquePron) {
            const state = getScenePronounState();
            const selfKey = clean(ownerId) || canonicalKeyFor(rawNpc);
            if (state.activeKeys.length === 2 && state.activeKeys.includes(selfKey)) {
                const otherKey = state.activeKeys.find(k => k !== selfKey);
                const otherForms = state.keyToNames.get(otherKey) || [];
                const otherHitPos = Math.min(...otherForms.map(n => narrQuote.indexOf(n)).filter(i => i >= 0));
                if (Number.isFinite(otherHitPos) && otherHitPos >= 0) {
                    const tailAfterOther = narrQuote.slice(otherHitPos);
                    const nonActiveOthers = otherNamesFor([...names, ...otherForms]);
                    for (const om of tailAfterOther.matchAll(OBJECT_PRON_VERB_RE)) {
                        const pron = om[1];
                        const pronRel = otherHitPos + om.index + om[0].lastIndexOf(pron);
                        const between = narrQuote.slice(otherHitPos, pronRel);
                        const absIdx = start + pronRel;
                        if (!nonActiveOthers.some(o => between.includes(o)) &&
                            !EXCLUDED_PRON_PREFIX_RE.test(body.slice(Math.max(0, absIdx - 10), absIdx))) {
                            return { contextStart: start, pronounNames: [...names, pron] };
                        }
                    }
                }
            }
        }
        const pronMatch = /(?:(?<![其])她(?!们)|(?<![其无别])他(?![们人日处方乡辈])|对方)/u.exec(quote);
        if (!pronMatch) return null;
        const matchedPron = pronMatch[0];
        const blockingOthers = (matchedPron === '她' || matchedPron === '他')
            ? otherNamesSameOrUnknownGender(names, matchedPron)
            : otherNamesFor(names);
        const beforePronInQuote = quote.slice(0, pronMatch.index);
        if (blockingOthers.some(other => beforePronInQuote.includes(other))) return null;
        if (EXCLUDED_PRON_PREFIX_RE.test(body.slice(Math.max(0, start + pronMatch.index - 8), start + pronMatch.index))) return null;
        const pronounNames = ['她', '他', '对方'].filter(p => (p === '对方' ? quote.includes(p) : indexOfRef(quote, p) >= 0));
        const findInSlice = (winStart, sliceOffset, sliceText, crossPara) => {
            let lastStart = -1;
            let lastEnd = -1;
            for (const n of names) {
                if (!n) continue;
                const pos = sliceText.lastIndexOf(n);
                if (pos > lastStart) {
                    lastStart = pos;
                    lastEnd = pos + n.length;
                }
            }
            if (lastStart < 0) return null;
            const between = sliceText.slice(lastEnd);
            if (blockingOthers.some(other => between.includes(other))) return null;
            if (crossPara) {
                if (/次日|翌日|第二天|几天后|数日后|与此同时|另一边|镜头一转|另一处|---/u.test(between)) return null;
                if (/离开|离场|走远|退场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识/u.test(between)) return null;
            }
            return { contextStart: winStart + sliceOffset + lastStart, pronounNames };
        };
        const sameParaWin = Math.max(0, start - 600);
        const beforeSame = body.slice(sameParaWin, start);
        const paraBreak = beforeSame.lastIndexOf('\n\n');
        const sliceOffset = paraBreak >= 0 ? paraBreak + 2 : 0;
        const sameParaHit = findInSlice(sameParaWin, sliceOffset, beforeSame.slice(sliceOffset), false);
        if (sameParaHit) return sameParaHit;
        if (paraBreak >= 0 || start > 600) {
            const wideWin = Math.max(0, start - 1400);
            const wideBefore = body.slice(wideWin, start);
            return findInSlice(wideWin, 0, wideBefore, true);
        }
        return null;
    };

    const resolveSameSentenceSubject = (quote, start, names, type, fact, isProtag = false, isCardSpeaker = false, uniquePron = '') => {
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        if (!quote || /^(?:我|你|i\b|you\b)/iu.test(quote)) return null;
        if (inDialogueBefore(start)) return null;
        const sentStart = Math.max(
            0,
            body.lastIndexOf('.', start - 1) + 1,
            body.lastIndexOf('!', start - 1) + 1,
            body.lastIndexOf('?', start - 1) + 1,
            body.lastIndexOf('\n', start - 1) + 1,
            body.lastIndexOf(';', start - 1) + 1,
            body.lastIndexOf(':', start - 1) + 1
        );
        const sameSentBefore = body.slice(sentStart, start);
        if (!sameSentBefore) return null;
        let lastStart = -1, lastEnd = -1;
        let matchedSecondPerson = '', matchedFirstPerson = '', matchedThirdPerson = '';
        for (const n of names) {
            if (!n) continue;
            const pos = sameSentBefore.lastIndexOf(n);
            if (pos > lastStart) {
                lastStart = pos; lastEnd = pos + n.length;
                matchedSecondPerson = ''; matchedFirstPerson = ''; matchedThirdPerson = '';
            }
        }
        const narrBefore = narrativeBody.slice(sentStart, start);
        if (isProtag) {
            for (const m of narrBefore.matchAll(/你(?!们)|\byou\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index; lastEnd = m.index + m[0].length;
                    matchedSecondPerson = m[0].toLowerCase(); matchedFirstPerson = ''; matchedThirdPerson = '';
                }
            }
        }
        if ((isCardSpeaker && cardUsesFirstPerson) || (isProtag && protagUsesFirstPerson)) {
            for (const m of narrBefore.matchAll(/我(?!们)|\bi\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index; lastEnd = m.index + m[0].length;
                    matchedFirstPerson = m[0].toLowerCase(); matchedSecondPerson = ''; matchedThirdPerson = '';
                }
            }
        }
        if (uniquePron) {
            const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
            for (const m of narrBefore.matchAll(pRe)) {
                if (m.index > lastStart) {
                    lastStart = m.index; lastEnd = m.index + m[0].length;
                    matchedThirdPerson = uniquePron; matchedSecondPerson = ''; matchedFirstPerson = '';
                }
            }
        }
        if (lastStart < 0) return null;
        const otherNames = otherNamesFor(names);
        const beforeName = sameSentBefore.slice(0, lastStart);
        const between = sameSentBefore.slice(lastEnd);
        if (beforeName.includes('"') || between.includes('"') || beforeName.includes(':') || between.includes(':')) return null;
        if (otherNames.some(other => beforeName.includes(other) || between.includes(other))) return null;
        if (hypothetical.test(beforeName) || uncertainObservation.test(beforeName) || reported.test(beforeName) ||
            /(?:趁着?|瞒着|背着|避开|绕过|躲着|为了不让|没[有能]?让|没[有能]?告诉|不让)$/u.test(beforeName)) {
            return null;
        }
        if (/(?:趁着?|瞒着|背着|避开|绕过|躲着|为了不让|没[有能]?|未[曾能]?|不曾|不能|无法|不让|不在场|离场|离开|缺席|不知|不知道|不知情|毫无察觉|浑然不觉|看[不见不到不清]|听[不见不到不清]|如果|假如|假设|要是|若是|以为|误以为|听说|据说|传言|传闻|怀疑|猜测|否认|拒绝|假装|梦见|想象|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|让|请|叫|命令|托|打算|准备|计划|想要)/u.test(between)) {
            return null;
        }
        const content = clean(fact?.content);
        const restricted = Boolean(fact?.isSecret || (content && concealed.test(content)));
        if (between.includes(',')) {
            if (restricted) return null;
            if (otherNames.some(other => quote.startsWith(other))) return null;
            if (onlyPresence.test(between.replace(/,+$/u, '').trim())) return null;
        }
        const contextStart = sentStart + lastStart;
        return {
            contextStart,
            pronounNames: matchedSecondPerson ? [...names, matchedSecondPerson] : (matchedFirstPerson ? [...names, matchedFirstPerson] : (matchedThirdPerson ? [...names, matchedThirdPerson] : names)),
            sameSentence: true,
            ...(matchedSecondPerson ? { secondPerson: true, secondPersonRefs: [matchedSecondPerson] } : {}),
            ...(matchedFirstPerson ? { firstPerson: true, firstPersonRefs: [matchedFirstPerson] } : {}),
            expandedQuote: body.slice(contextStart, start + quote.length)
        };
    };

    const isSubjectPerceptionBlocked = (sliceNarr, candPos, names, isProtag, isCardSpeaker, uniquePron = '') => {
        if (!sliceNarr || !perceptionBlocked.test(sliceNarr)) return false;
        const otherNames = otherNamesFor(names);
        const selfTokens = [
            ...names,
            ...(isProtag ? ['你', 'you'] : []),
            ...((isProtag && protagUsesFirstPerson) || (isCardSpeaker && cardUsesFirstPerson) ? ['我', 'i'] : []),
            ...(uniquePron ? [uniquePron] : [])
        ].filter(Boolean);
        let offset = 0;
        let lastSubjectSelf = true;
        for (const seg of sliceNarr.split(/([.!?\n;]+)/u)) {
            const sent = seg.trim();
            const isFirst = offset === 0;
            offset += seg.length;
            if (!sent || /^[.!?\n;]+$/u.test(sent)) continue;
            const hasSelf = isFirst || selfTokens.some(t => indexOfRef(sent, t) >= 0);
            const hasOther = otherNames.some(o => sent.includes(o));
            const startsPron = /^(?:她|他|对方)/u.test(sent);
            const aboutSelf = hasSelf || (startsPron && lastSubjectSelf && !hasOther);
            if (aboutSelf && perceptionBlocked.test(sent) && !observation.test(sent)) {
                if (isFirst || !hasOther || selfTokens.some(t => {
                    const at = indexOfRef(sent, t);
                    if (at < 0) return false;
                    const tail = sent.slice(at + t.length);
                    return perceptionBlocked.test(tail) && !otherNames.some(o => {
                        const oAt = tail.indexOf(o);
                        return oAt >= 0 && oAt < tail.search(perceptionBlocked);
                    });
                })) return true;
            }
            if (hasOther && !hasSelf) lastSubjectSelf = false;
            else if (hasSelf && !hasOther) lastSubjectSelf = true;
        }
        return false;
    };

    const resolveCoPresentWitness = (quote, start, names, rawNpc, ownerId, isProtag, isCardSpeaker, type, fact, deny, uniquePron = '') => {
        if ((type !== 'WITNESS' && type !== 'ACTOR') || !quote) return null;
        const reportDeny = type === 'WITNESS' ? deny : (() => null);
        if (!isInActiveRoster(rawNpc, ownerId, names)) return reportDeny('引文未包含获知者，且不在本场名单中');
        const content = clean(fact?.content);
        if (!content) return reportDeny('目击授权缺少可核对的事实内容');
        if (fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length)
            return reportDeny('秘密、隐蔽或需专长的事实不能仅凭同场授予');
        const narrQuoteSlice = narrativeBody.slice(start, start + quote.length);
        if (concealed.test(content) || SOLO_OR_PRIVATE_RE.test(content) || SOLO_OR_PRIVATE_NARR_RE.test(narrQuoteSlice))
            return reportDeny('隐瞒、独处或私下行为缺少直接目击证据');
        if (type === 'ACTOR') {
            const involvedInFact = names.some(n => content.includes(n))
                || (isProtag && /(?:你(?!们)|我(?!们)|(?<![其无别])他(?![们人日处方乡辈])|(?<![其])她(?!们)|\byou\b)/iu.test(content));
            if (!involvedInFact) return null;
            const otherNames = otherNamesFor(names);
            const isQuotedSpeech = quote.startsWith('"') || inDialogueBefore(start);
            if (isQuotedSpeech) {
                const openPos = inDialogueBefore(start) ? findOuterOpenQuotePos(start) : start;
                if (openPos > 0) {
                    const lead = body.slice(Math.max(0, openPos - 70), openPos).split(/[.!?;\n"]/u).pop() || '';
                    const ADDR_PREP = /(?:对着?|向着?|跟|给|朝|冲|望着|看着|盯着|问|听)$/u;
                    const otherSpokeSolo = otherNames.some(o => {
                        const at = lead.lastIndexOf(o);
                        return at >= 0 && !ADDR_PREP.test(lead.slice(0, at)) && !content.includes(o);
                    });
                    if (otherSpokeSolo) return null;
                }
            }
            if (/^(?:她(?!们)|他(?![们人日处方乡辈]))/u.test(quote)) {
                const sameGenderOthers = otherNamesSameOrUnknownGender(names, quote[0]);
                const recentBefore = narrativeBody.slice(Math.max(0, start - 180), start);
                const lastSelfPos = Math.max(-1, ...names.map(n => recentBefore.lastIndexOf(n)));
                const closerOtherSolo = sameGenderOthers.some(o => {
                    const p = recentBefore.lastIndexOf(o);
                    return p > lastSelfPos && !content.includes(o);
                });
                if (closerOtherSolo) return null;
            }
            const startsExplicit = quote.startsWith('"') || /^(?:我|你|他|她|i\b|you\b)/iu.test(quote) || names.some(n => quote.startsWith(n));
            if (!startsExplicit) {
                const paraWin = narrativeBody.slice(Math.max(0, start - 260), start);
                const paraBreak = paraWin.lastIndexOf('\n\n');
                const paraBefore = paraBreak >= 0 ? paraWin.slice(paraBreak + 2) : paraWin;
                const lastSelfPos = Math.max(-1, ...names.map(n => paraBefore.lastIndexOf(n)));
                const closerOtherSolo = otherNames.some(o => {
                    const p = paraBefore.lastIndexOf(o);
                    return p > lastSelfPos && !content.includes(o);
                });
                if (closerOtherSolo) return null;
            }
        }
        let topicCheck = content;
        for (const n of names) topicCheck = topicCheck.replaceAll(n, ' ');
        topicCheck = topicCheck.replace(/[.,;!?"]/gu, ' ').trim();
        const factQuoteClean = clean(fact?.quote);
        const quoteMatchesFact = Boolean(factQuoteClean && (includesQuote(quote, factQuoteClean) || includesQuote(factQuoteClean, quote)));
        if (!quoteMatchesFact && !overlaps(quote, topicCheck || content)) return reportDeny('同场引文未覆盖该事实的内容');
        const preClause = narrativeBody.slice(Math.max(0, start - 60), start).split(/[.!?;\n]/u).pop() || '';
        if (hypothetical.test(preClause) || /(?:回忆|梦里|梦见|听说|据说|传闻|传言|想象|假设|如果|假如|假装|谎称)/u.test(preClause))
            return reportDeny('引文处于回忆、假设或转述语境，不能证明现场目击');
        const quoteEnd = start + quote.length;
        const winStart = Math.max(0, start - 2800);
        const winEnd = Math.min(body.length, quoteEnd + 800);
        const candidates = [];
        const pushCandidate = (absPos, len, kind) => {
            if (absPos < 0) return;
            if (absPos >= start && absPos < quoteEnd) return;
            if (absPos === 0 && body[len] === ':' && !isCardSpeaker) return;
            const beforeAnchor = narrativeBody.slice(Math.max(0, absPos - 64), absPos).split(/[.!?;\n,]/u).pop().trim();
            if (hypothetical.test(beforeAnchor) || REMOTE_MENTION_RE.test(beforeAnchor)) return;
            const afterLimit = absPos < start ? start : Math.min(body.length, absPos + len + 64);
            const anchorPred = narrativeBody.slice(absPos + len, afterLimit).split(/[,.!?\n;]/u)[0].trim();
            if (onlyPresence.test(anchorPred) || POSSESSIVE_OTHER_RE.test(anchorPred)) return;
            if (absent.test(anchorPred) || asleep.test(anchorPred)) return;
            const isAfter = absPos >= quoteEnd;
            if (isAfter && (LATE_ARRIVAL_RE.test(beforeAnchor + ' ' + anchorPred) || LATE_ARRIVAL_RE.test(narrativeBody.slice(quoteEnd, Math.min(body.length, absPos + len + 48))))) {
                return;
            }
            candidates.push({
                pos: absPos, len, kind, isAfter,
                dist: absPos <= start ? (start - (absPos + len)) : (absPos - quoteEnd)
            });
        };
        const sliceNarr = narrativeBody.slice(winStart, winEnd);
        for (const n of names) {
            if (!n) continue;
            for (let idx = sliceNarr.indexOf(n); idx >= 0; idx = sliceNarr.indexOf(n, idx + n.length)) {
                pushCandidate(winStart + idx, n.length, 'name');
            }
        }
        if (isProtag) {
            for (const m of sliceNarr.matchAll(/你(?!们)|\byou\b/giu)) pushCandidate(winStart + m.index, m[0].length, 'secondPerson');
        }
        if ((isProtag && protagUsesFirstPerson) || (isCardSpeaker && cardUsesFirstPerson)) {
            for (const m of sliceNarr.matchAll(/我(?!们)|\bi\b/giu)) pushCandidate(winStart + m.index, m[0].length, 'firstPerson');
        }
        if (uniquePron) {
            const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
            for (const m of sliceNarr.matchAll(pRe)) pushCandidate(winStart + m.index, m[0].length, 'thirdPerson');
        }
        if (!candidates.length) {
            if (isProtag && dialogueAddressesProtag(quote, start, names, sliceNarr, fact)) {
                return {
                    coPresent: true,
                    contextStart: start,
                    spanStart: start,
                    spanEnd: quoteEnd,
                    pronounNames: uniquePron ? [...names, uniquePron] : names,
                    secondPersonRefs: ['你', 'you']
                };
            }
            return reportDeny(contradictedAnnouncement(prose, names, fact?.content)
                ? '原文显示事后才到或当时未听到发言' : '引文未包含获知者，事发前未找到实际在场的证据');
        }
        candidates.sort((a, b) => Number(a.isAfter) - Number(b.isAfter) || a.dist - b.dist);
        let blocked = false;
        for (const cand of candidates) {
            const betweenNarr = cand.pos + cand.len <= start
                ? narrativeBody.slice(cand.pos + cand.len, start)
                : (cand.pos >= quoteEnd ? narrativeBody.slice(quoteEnd, cand.pos) : '');
            if (CO_PRESENT_BREAK_RE.test(betweenNarr)) continue;
            const checkSlice = cand.pos < start
                ? narrativeBody.slice(cand.pos, start)
                : narrativeBody.slice(quoteEnd, Math.min(body.length, cand.pos + cand.len + 60));
            if (isSubjectPerceptionBlocked(checkSlice, cand.pos, names, isProtag, isCardSpeaker, uniquePron)) {
                blocked = true;
                continue;
            }
            if (contradictedAnnouncement(prose, names, fact?.content)) {
                return reportDeny('原文显示事后才到或当时未听到发言');
            }
            const spanStart = Math.min(cand.pos, start);
            const spanEnd = Math.max(cand.pos + cand.len, quoteEnd);
            return {
                coPresent: true,
                contextStart: spanStart,
                spanStart,
                spanEnd,
                pronounNames: uniquePron ? [...names, uniquePron] : names,
                ...(isProtag ? { secondPersonRefs: ['你', 'you'] } : {}),
                ...((isProtag && protagUsesFirstPerson) || (isCardSpeaker && cardUsesFirstPerson) ? { firstPersonRefs: ['我', 'i'] } : {})
            };
        }
        return reportDeny(blocked ? '在场至事发之间出现听不见、看不到或感知受阻的描述' :
            '在场至事发之间出现离场、失去意识或转场等中断');
    };

    const resolveQuotedSpeakerActor = (quote, start, names, isProtag, isCardSpeaker, type, fact, uniquePron = '') => {
        if (type !== 'ACTOR' || !quote) return null;
        const content = clean(fact?.content);
        if (fact?.isSecret || (content && concealed.test(content))) return null;
        let topicCheck = content;
        for (const n of names) topicCheck = topicCheck.replaceAll(n, ' ');
        topicCheck = topicCheck.replace(/[.,;!?"]/gu, ' ').trim();
        if (topicCheck && !overlaps(quote, topicCheck)) return null;
        const insideOpenQuote = inDialogueBefore(start);
        const openQuotePos = insideOpenQuote ? findOuterOpenQuotePos(start) : (quote.startsWith('"') ? start : -1);
        if (openQuotePos < 0) return null;
        const otherNames = otherNamesFor(names);
        const blockingOthers = uniquePron ? otherNamesSameOrUnknownGender(names, uniquePron) : otherNames;
        const ADDRESSEE_PREP_RE = /(?:对着?|向着?|跟|给|朝|冲|望着|看着|盯着|问|听)$/u;
        const UNSAFE_LEAD_RE = /(?:没(?:有|能)?|未(?:曾|能)?|并非|并不|不曾|不能|无法|假装|以为|如果|假如|假设|要是|若是|梦见|想象|听说|据说|传言|传闻)/u;
        const allowFirst = (isCardSpeaker && cardUsesFirstPerson) || (isProtag && protagUsesFirstPerson);
        if (openQuotePos > 0) {
            const winStart = Math.max(0, openQuotePos - 180);
            const rawSlice = body.slice(winStart, openQuotePos);
            const lastQuote = rawSlice.lastIndexOf('"');
            let leadSlice = lastQuote >= 0 ? rawSlice.slice(lastQuote + 1) : rawSlice;
            let leadAbsStart = winStart + (lastQuote >= 0 ? lastQuote + 1 : 0);
            const paraBreak = leadSlice.lastIndexOf('\n\n');
            if (paraBreak >= 0) {
                const afterBreak = leadSlice.slice(paraBreak + 2).replace(/[:.,\n\s]+$/u, '');
                if (afterBreak) {
                    leadSlice = leadSlice.slice(paraBreak + 2);
                    leadAbsStart += paraBreak + 2;
                } else {
                    const beforeBreak = leadSlice.slice(0, paraBreak);
                    const prevBreak = beforeBreak.lastIndexOf('\n\n');
                    if (prevBreak >= 0) {
                        leadSlice = beforeBreak.slice(prevBreak + 2);
                        leadAbsStart += prevBreak + 2;
                    } else {
                        leadSlice = beforeBreak;
                    }
                }
            }
            const trimmedLead = leadSlice.replace(/[:.,\n\s]+$/u, '');
            if (trimmedLead && !hypothetical.test(trimmedLead) && !UNSAFE_LEAD_RE.test(trimmedLead) && !CO_PRESENT_BREAK_RE.test(trimmedLead)) {
                let bestPos = -1, bestLen = 0, secondRef = '', firstRef = '', thirdRef = '';
                for (const n of names) {
                    if (!n) continue;
                    const p = trimmedLead.lastIndexOf(n);
                    if (p > bestPos) { bestPos = p; bestLen = n.length; secondRef = ''; firstRef = ''; thirdRef = ''; }
                }
                if (isProtag) {
                    for (const m of trimmedLead.matchAll(/你(?!们)|\byou\b/giu)) {
                        if (m.index > bestPos) { bestPos = m.index; bestLen = m[0].length; secondRef = m[0].toLowerCase(); firstRef = ''; thirdRef = ''; }
                    }
                }
                if (allowFirst) {
                    for (const m of trimmedLead.matchAll(/我(?!们)|\bi\b/giu)) {
                        if (m.index > bestPos) { bestPos = m.index; bestLen = m[0].length; firstRef = m[0].toLowerCase(); secondRef = ''; thirdRef = ''; }
                    }
                }
                if (uniquePron) {
                    const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
                    for (const m of trimmedLead.matchAll(pRe)) {
                        if (m.index > bestPos) { bestPos = m.index; bestLen = m[0].length; thirdRef = uniquePron; secondRef = ''; firstRef = ''; }
                    }
                }
                if (bestPos >= 0) {
                    const beforeHit = trimmedLead.slice(0, bestPos);
                    const afterHit = trimmedLead.slice(bestPos + bestLen);
                    const checkBeforeOthers = thirdRef ? blockingOthers : otherNames;
                    const otherBefore = checkBeforeOthers.some(o => beforeHit.split(/[.!?;\n]/u).pop().includes(o));
                    const otherAfterIsSubject = otherNames.some(o => {
                        const idx = afterHit.indexOf(o);
                        if (idx < 0) return false;
                        const prefix = afterHit.slice(0, idx);
                        if (ADDRESSEE_PREP_RE.test(prefix)) return false;
                        return /[,.!?;\n]/u.test(prefix) && !ADDRESSEE_PREP_RE.test(prefix.split(/[,.!?;\n]/u).pop());
                    });
                    if (!ADDRESSEE_PREP_RE.test(beforeHit) && !otherBefore && !otherAfterIsSubject) {
                        const ctxStart = leadAbsStart + bestPos;
                        return {
                            sameSentence: true,
                            contextStart: ctxStart,
                            pronounNames: secondRef ? [...names, secondRef] : (firstRef ? [...names, firstRef] : (thirdRef ? [...names, thirdRef] : names)),
                            ...(secondRef ? { secondPerson: true, secondPersonRefs: [secondRef] } : {}),
                            ...(firstRef ? { firstPerson: true, firstPersonRefs: [firstRef] } : {}),
                            expandedQuote: body.slice(ctxStart, start + quote.length)
                        };
                    }
                }
            }
        }
        const closeQuotePos = (() => {
            const qEnd = start + quote.length;
            if (qEnd > 0 && dialogueMask[qEnd - 1] === 1 && (qEnd >= body.length || dialogueMask[qEnd] === 0)) return qEnd;
            const limit = Math.min(body.length, qEnd + 120);
            for (let p = qEnd; p < limit; p++) {
                if (dialogueMask[p] === 0) return p;
            }
            const c = body.indexOf('"', qEnd);
            return c >= 0 && c - qEnd <= 80 ? c + 1 : -1;
        })();
        if (closeQuotePos > 0 && closeQuotePos < body.length) {
            const trail = body.slice(closeQuotePos, Math.min(body.length, closeQuotePos + 48)).split(/[.!?;\n"]/u, 1)[0];
            const SPEECH_TAIL_RE = /(?:说|道|问|答|喊|叫|笑|叹|哼|嘟囔|低声|轻声|冷笑|开口|补充|解释|回答|反问|叮嘱|提醒|承诺|答应|保证|告诉|回应|\b(?:said|asked|replied|whispered|murmured)\b)/iu;
            if (trail && SPEECH_TAIL_RE.test(trail) && !UNSAFE_LEAD_RE.test(trail)) {
                const leadTrail = trail.trimStart();
                const hit = names.find(n => n && leadTrail.startsWith(n))
                    || (isProtag && /^(?:你(?!们)|you\b)/iu.test(leadTrail) ? leadTrail.match(/^(?:你|you)/iu)[0].toLowerCase() : '')
                    || (allowFirst && /^(?:我(?!们)|i\b)/iu.test(leadTrail) ? leadTrail.match(/^(?:我|i)/iu)[0].toLowerCase() : '')
                    || (uniquePron && (uniquePron === '她' ? /^她(?!们)/u.test(leadTrail) : /^他(?![们人日处方乡辈])/u.test(leadTrail)) ? uniquePron : '');
                if (hit) {
                    const isSec = isProtag && (hit === '你' || hit === 'you');
                    const isFirst = allowFirst && (hit === '我' || hit === 'i');
                    const isThird = Boolean(uniquePron && hit === uniquePron);
                    return {
                        sameSentence: true,
                        contextStart: start,
                        pronounNames: isSec || isFirst || isThird ? [...names, hit] : names,
                        ...(isSec ? { secondPerson: true, secondPersonRefs: [hit] } : {}),
                        ...(isFirst ? { firstPerson: true, firstPersonRefs: [hit] } : {}),
                        expandedQuote: body.slice(start, closeQuotePos + trail.length)
                    };
                }
            }
        }
        return null;
    };

    const resolveZeroSubjectContinuation = (quote, start, names, rawNpc, ownerId, isProtag, isCardSpeaker, type, fact, uniquePron = '') => {
        if (type !== 'ACTOR' || !quote || quote.startsWith('"') || /^(?:我|你|i\b|you\b)/iu.test(quote)) return null;
        if (inDialogueBefore(start)) return null;
        const otherNames = otherNamesFor(names);
        if (otherNames.some(o => quote.startsWith(o))) return null;
        const allowFirst = (isCardSpeaker && cardUsesFirstPerson) || (isProtag && protagUsesFirstPerson);
        const content = clean(fact?.content);
        const contentMentionsSelf = Boolean(content && (
            names.some(n => content.includes(n)) ||
            (isProtag && /你(?!们)|\byou\b/iu.test(content)) ||
            (allowFirst && /我(?!们)|\bi\b/iu.test(content))
        ));
        if (!contentMentionsSelf && !isInActiveRoster(rawNpc, ownerId, names)) return null;
        const winStart = Math.max(0, start - 400);
        const beforeFull = narrativeBody.slice(winStart, start);
        const paraBreak = beforeFull.lastIndexOf('\n\n');
        const offset = paraBreak >= 0 ? paraBreak + 2 : 0;
        const paraBefore = beforeFull.slice(offset);
        let lastPos = -1, lastLen = 0, secondRef = '', firstRef = '', thirdRef = '';
        for (const n of names) {
            if (!n) continue;
            const pos = paraBefore.lastIndexOf(n);
            if (pos > lastPos) { lastPos = pos; lastLen = n.length; secondRef = ''; firstRef = ''; thirdRef = ''; }
        }
        if (isProtag) {
            for (const m of paraBefore.matchAll(/你(?!们)|\byou\b/giu)) {
                if (m.index > lastPos) { lastPos = m.index; lastLen = m[0].length; secondRef = m[0].toLowerCase(); firstRef = ''; thirdRef = ''; }
            }
        }
        if (allowFirst) {
            for (const m of paraBefore.matchAll(/我(?!们)|\bi\b/giu)) {
                if (m.index > lastPos) { lastPos = m.index; lastLen = m[0].length; firstRef = m[0].toLowerCase(); secondRef = ''; thirdRef = ''; }
            }
        }
        if (uniquePron) {
            const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
            for (const m of paraBefore.matchAll(pRe)) {
                if (m.index > lastPos) { lastPos = m.index; lastLen = m[0].length; thirdRef = uniquePron; secondRef = ''; firstRef = ''; }
            }
        }
        if (lastPos < 0) return null;
        const absPos = winStart + offset + lastPos;
        if (absPos === 0 && body[lastLen] === ':' && !isCardSpeaker) return null;
        const beforeHit = paraBefore.slice(Math.max(0, lastPos - 40), lastPos);
        if (hypothetical.test(beforeHit) || REMOTE_MENTION_RE.test(beforeHit.trim())) return null;
        const betweenNarr = narrativeBody.slice(absPos + lastLen, start);
        if (otherNames.some(o => betweenNarr.includes(o))) return null;
        if (CO_PRESENT_BREAK_RE.test(betweenNarr)) return null;
        return {
            sameSentence: true,
            contextStart: absPos,
            pronounNames: secondRef ? [...names, secondRef] : (firstRef ? [...names, firstRef] : (thirdRef ? [...names, thirdRef] : names)),
            ...(secondRef ? { secondPerson: true, secondPersonRefs: [secondRef] } : {}),
            ...(firstRef ? { firstPerson: true, firstPersonRefs: [firstRef] } : {}),
            expandedQuote: body.slice(absPos, start + quote.length)
        };
    };

    return {
        dialogueAddressesProtag,
        resolvePronounAntecedent,
        resolveSameSentenceSubject,
        resolveCoPresentWitness,
        resolveQuotedSpeakerActor,
        resolveZeroSubjectContinuation,
    };
}
