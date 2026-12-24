// A relationship is the owner's stance. An observed gesture, a quoted opinion
// of a third person or an unrelated fact is never a license to publish a note.
import {splitBalancedSentences} from './graph_primitives.js';
import {findQuoteSpan, normalizeQuoteText} from './quote_match.js';
import {isDisguise} from './character_identity.js';
import {inferRelationPolarity, normalizeRelationPolarity} from './relation_history.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const clean = value => normalizeQuoteText(value).replace(/[.!]+$/u, '');
const attitude = /^(?:(?:不再|不太|并不|不|很|非常|更|有点|开始|依然|完全|十分|极为|深深|格外|越发|始终|越来越|逐渐|有所|心存|保持|充满|仍然|仍|重新|更加|心怀|暗中|深感|高度|只能|半信半疑地)?(?:信任|信赖|信得过|警惕|提防|戒备|感激|感谢|敌视|欣赏|尊重|敬重|依赖|怀疑|讨厌|厌恶|喜欢|爱慕|仰慕|敬佩|厌倦|畏惧|害怕|憎恨|反感|疏远|亲近|防备|信服|爱上|认同|相信|担心|关心|疑虑|好奇|好感|在意|友好|冷淡|不满|感恩|钦佩|动心|倾心|迷恋|依恋|厌烦|失望|愧疚|愤怒|警觉|尊敬|崇拜|忌惮|敬畏|信心|恨意|爱|恨)|半信半疑|心生好感|另眼相看|不屑一顾|心存疑虑|心怀感激)$/u;
const prefix = /^(?:(?:现在|依旧|已经|再次|仍然|仍|终于|开始|渐渐|逐渐|更加|有点|更|变得|十分|很|非常|一直|完全|始终|越发|极为|格外|重新|越来越|保持|心存|心怀|心生|充满|表现出|产生了|深感|愈发|依然|决定|愿意|感到|暗中|出奇地|也|从此|因此|于是)){0,4}$/u;
const reject = /[?<>"'“”「」『』]|倘若|如果|即使|假如|假设|要是|或许|似乎|可能|也许|未必|以为|假装|假意|佯装|演戏|装作|据说|听说|据传|传言|传闻|声称|口头|只是说|骗|被迫|开玩笑|否认|梦见|想象|从前|曾经|回忆|原本|过去|当年|其实不|并非|并不是|实际上|只是表面|未曾|压根没|谎称|转述|转告|听闻|转达|要求|希望|猜测|谎言|假话|撒谎|敷衍|反话|复述|威胁/u;
const trust = /^(?:很高|极高|较高|偏高|高|很低|极低|较低|偏低|低|中|中等|一般|有限|不足|尚可|增强|增加|降低|下降|上升|不变|提升|有所下降|有所提升|完全丧失|荡然无存)$/u;

// Broad natural-prose signals covering both stable bonds and dynamic attitudes/tension.
const NATURAL_HARD_REJECT_RE = /倘若|如果|即使|假如|假设|要是|或许|未必|假装|假意|佯装|演戏|装作|据说|听说|据传|传言|传闻|只是说|骗[他她你我人]|开玩笑|否认|梦见|想象|其实不|并非|并不是|只是表面|压根没|谎称|转述|转告|听闻|转达|猜测|谎言|假话|撒谎|敷衍|反话|复述|是假的/u;
const RELATIONAL_SIGNAL_RE = /师父|师尊|师徒|徒弟|弟子|同门|师兄|师姐|师弟|师妹|主仆|旧主|主人|属下|部下|上司|下属|搭档|同伴|伙伴|同盟|盟友|战友|仇敌|宿敌|死敌|敌人|对手|情敌|冤家|旧识|故人|故交|挚友|好友|闺蜜|兄弟|姐妹|兄妹|姐弟|父子|父女|母子|母女|夫妻|道侣|未婚[夫妻]|恋人|情人|旧爱|前任|恩人|救命之恩|债主|报恩|养大|抚养|结盟|联手|合作|效忠|追随|庇护|保护|照顾|收留|囚禁|软禁|挟制|控制|利用|背叛|出卖|决裂|绝交|断交|和解|冰释|订婚|婚约|退婚|成亲|拜师|逐出师门|信任|信赖|信得过|信服|依赖|依恋|亲近|温柔|宠溺|纵容|偏爱|护短|心疼|怜惜|动容|心动|倾心|爱慕|迷恋|痴迷|深爱|爱上|喜欢|在乎|在意|关心|牵挂|思念|敬重|尊敬|敬佩|崇拜|仰慕|敬畏|感激|感谢|感恩|愧疚|亏欠|怜悯|同情|欣赏|认可|认同|好奇|玩味|戏谑|暧昧|撩拨|占有欲|执念|偏执|醋意|吃醋|嫉妒|忌惮|戒备|警惕|警觉|提防|防备|怀疑|猜忌|多疑|疑虑|冷淡|疏远|疏离|嫌弃|轻蔑|鄙夷|不屑|嘲讽|冷笑|讥讽|恼怒|愤怒|憎恨|怨恨|怨毒|痛恨|敌视|杀意|仇恨|仇怨|恨意|厌恶|讨厌|反感|失望|寒心|畏惧|惧怕|恐惧|害怕|屈服|妥协|讨饶|讨好|顺从|违抗|反抗|挑衅|威胁|强迫|羞辱|报复|清算|算账|旧账|纠缠|纠葛|托付|信任度|好感|怨念|仇|爱|恨/u;
const POSSESSIVE_OTHER_RE = /^的(?:哥哥|姐姐|弟弟|妹妹|父亲|母亲|爸爸|妈妈|儿子|女儿|丈夫|妻子|师父|师尊|师兄|师姐|师弟|师妹|徒弟|弟子|朋友|同伴|部下|手下|属下|上司|下属|家人|亲人|管家|侍女|随从|主子|兄长|故友|同门|未婚[夫妻]|恋人|道侣|盟友|搭档)/u;
const NEGATION_RE = /(?:并不|不再|并未|未曾|绝不|毫不|不|没(?:有)?)(?:再|太|算|会|能)?$/u;
const POSITIVE_STANCE_RE = /^(?:信任|信赖|信得过|信服|相信|喜欢|爱慕|爱上|敬重|尊重|感激|感谢|欣赏|亲近|友好|友善|认同|依赖|满意)$/u;

// A generic title or a shared nickname cannot identify either endpoint.
export function relationLabels(graph,id) {
    const npc=graph.npcs.get(id);
    const name=npc?.name;
    const labels=[...new Set([name,id,...(graph.getUniqueAliasesForNpc(id)||[])])]
        .filter(n=>text(n) && graph.resolveNpcId(n)===id && (!graph.isContextualAlias(n) || (n===id && isDisguise(n))));
    if (graph.isProtagonistId?.(id)) {
        if (!labels.includes('你')) labels.push('你');
    }
    return labels;
}

// Retain grammatical polarity and direction. "不信任" must never become
// "信任" and "信任陆离的哥哥" cannot be shortened to "信任陆离".
function supports(clause, from, to, value, trustField) {
    if (!clause.startsWith(from) || !value || value.length > 48) return false;
    const body = clause.slice(from.length).replace(/了$/u,'');
    const at = body.indexOf(value);
    if (at < 0 || body.lastIndexOf(value) !== at) return false;
    const leading = body.slice(0, at), trailing = body.slice(at + value.length);
    const via = leading.split('对' + to);
    const directed = via.length === 2 && prefix.test(via[0]);
    if (trustField && trust.test(value)) {
        return directed && !trailing && /^的?信任(?:度|程度|感)?(?:为|是|变得|依然|仍然|仍|已经|有所)?$/u.test(via[1]);
    }
    if (!attitude.test(value) || (trustField && !/信任|信赖|相信|信得过|信服/u.test(value))) return false;
    return (prefix.test(leading) && trailing === to) ||
        (directed && prefix.test(via[1]) && !trailing);
}

// Keep the attribution with a self-report. A neutral acknowledgement may
// share the same balanced sentence, but it says nothing about the listener.
function declaration(line) {
    const said = /^([\p{L}\p{N}·]{1,40}?)(?:当面|亲口|郑重地?)?(?:对|向)([\p{L}\p{N}·]{1,40}?)(?:说(?:道)?|表示|坦白|表明|道)[：:]?\s*[“「『"]([^“”「」『』"\r\n]{3,48})[”」』"]/u.exec(line);
    if (!said || reject.test(normalizeQuoteText(line).replaceAll('"',''))) return null;
    const [quote,from,to,speech] = said;
    const tail = clean(line.slice(quote.length));
    if (tail && (!tail.startsWith(to) || !/^听(?:到|见|清)了?(?:这句话|这话|对方的话|[\p{L}·]{1,40}的话)(?:,?(?:没有表态|未作表态|没有回答))?$/u.test(tail.slice(to.length)))) return null;
    return {line:quote, normalized:clean(quote), full:clean(line), from, to, speech:clean(speech)};
}

export function relationSentences(prose) {
    return splitBalancedSentences(prose).flatMap(raw => {
        const line = raw.trim();
        if (!line || line.length > 240) return [];
        if (/[“「『"]/u.test(line)) return declaration(line) || [];
        const normalized = clean(line);
        if (reject.test(normalized) || /(?:说|道|问|表示|觉得|推断|认为|声称|猜想|推测|宣称|暗示|判断)[,;:]/u.test(normalized)) return [];
        return [{line, normalized}];
    });
}

// Keep only the exact supporting clause on each change. The rest of
// the sentence can contain secrets not known to the relationship owner.
function clauseChanges({line,normalized}, rel, owners, targets) {
    const changes = [];
    for (const clause of normalized.split(/[,;]/u)) {
        const patch = {};
        for (const key of ['stance','trust']) {
            const raw = text(rel[key]);
            if (!raw || raw.length > 48 || !line.includes(raw) || /[<>\r\n]/u.test(raw)) continue;
            const v = normalizeQuoteText(raw);
            if (owners.some(from=>targets.some(to=>supports(clause,from,to,v,key==='trust')))) patch[key] = raw;
        }
        if (!patch.stance && !patch.trust) continue;
        const evidence = clause===normalized ? line : findQuoteSpan(line,clause)?.matched;
        if (!evidence) continue;
        const note = text(rel.note);
        if (note && note.length<=140 && evidence.includes(note) && clean(note)===clause) patch.note=note;
        const kind = text(rel.kind);
        if (kind && kind.length<=24 && !/[<>\r\n]/u.test(kind) && evidence.includes(kind)) patch.kind = kind;
        const pol = normalizeRelationPolarity(rel.polarity);
        if (pol) patch.polarity = pol;
        changes.push({patch,evidence});
    }
    return changes;
}

export function verifiedAttitude(lines, rel, owners, targets) {
    const quote = text(rel.evidence ?? rel.quote);
    if ((rel.evidence != null || rel.quote != null) && (!quote || quote.length > 240)) return null;
    const wanted = clean(quote);
    if (rel.quote!=null && rel.evidence!=null && clean(text(rel.quote))!==wanted) return null;
    const names=owners.map(clean), addresses=targets.map(clean);
    let result;
    for (const row of lines) {
        if (quote && row.normalized !== wanted && row.full !== wanted) continue;
        let changes;
        if (row.speech) {
            const stance = text(rel.stance);
            if (!owners.includes(row.from) || !targets.includes(row.to) ||
                !supports(row.speech,'我','你',stance,false)) continue;
            changes = [{patch:{stance:'自述·'+stance},evidence:row.line}];
        } else {
            changes = clauseChanges(row,rel,names,addresses);
        }
        if (!changes.length) continue;
        if (result) return null; // ambiguous source
        result=changes;
    }
    return result;
}

function findLabelPositions(haystack, labels) {
    const hits = [];
    for (const lbl of labels) {
        if (!lbl) continue;
        for (let pos = haystack.indexOf(lbl); pos >= 0; pos = haystack.indexOf(lbl, pos + lbl.length)) {
            if (lbl === '你' && haystack[pos + 1] === '们') continue;
            if (/^[a-z0-9_]+$/i.test(lbl) && (/[\p{L}\p{N}_]/u.test(haystack[pos - 1] || '') || /[\p{L}\p{N}_]/u.test(haystack[pos + lbl.length] || ''))) continue;
            hits.push({ label: lbl, start: pos, end: pos + lbl.length });
        }
    }
    hits.sort((a, b) => a.start - b.start);
    return hits;
}

function hasDirectTargetMention(haystack, targets, prose = '', matchStart = 0) {
    const hits = findLabelPositions(haystack, targets);
    if (!hits.length) return false;
    return hits.some(h => {
        const tail = prose ? prose.slice(matchStart + h.end, matchStart + h.end + 10) : haystack.slice(h.end, h.end + 10);
        return !POSSESSIVE_OTHER_RE.test(tail);
    });
}

function isThirdPartyAttributed(sentence, quoteStartInSentence, owners) {
    const lead = sentence.slice(0, Math.max(0, quoteStartInSentence)).trim();
    const fullCheck = (lead || sentence).trim();
    const frameRe = /(?:据)?([\p{L}\p{N}·]{1,20}?)(?:以为|觉得|推断|认为|猜想|推测|听说|转述|声称|宣称|说(?:道)?|表示|称|笑道|冷笑道|低声道|问道)[：:，,、\s]*[“「『"]?/gu;
    let m;
    while ((m = frameRe.exec(fullCheck)) !== null) {
        const speaker = m[1];
        if (!speaker) continue;
        if (owners.some(o => o === speaker || speaker.startsWith(o) || speaker.endsWith(o))) continue;
        // Reject when a third party frames the quoted sentence or precedes the quote.
        if (m.index <= quoteStartInSentence + 4) return true;
    }
    return false;
}

function isReversedDirectionOnly(quote, owners, targets) {
    const norm = clean(quote);
    const clauses = norm.split(/[,;]/u).filter(Boolean);
    const ownerNorms = owners.map(clean).filter(Boolean);
    const targetNorms = targets.map(clean).filter(Boolean);
    let sawOwnerForward = false;
    let sawTargetReverse = false;
    for (const c of clauses) {
        const oHits = findLabelPositions(c, ownerNorms);
        const tHits = findLabelPositions(c, targetNorms);
        if (!oHits.length || !tHits.length) continue;
        if (oHits[0].start < tHits[0].start) {
            // Check passive ("被") or reverse ("陆离信任沈星" has tHits first)
            const between = c.slice(oHits[0].end, tHits[0].start);
            if (!/^被/u.test(between)) sawOwnerForward = true;
        } else if (tHits[0].start < oHits[0].start) {
            const between = c.slice(tHits[0].end, oHits[0].start);
            if (RELATIONAL_SIGNAL_RE.test(between) && !/^被/u.test(between)) sawTargetReverse = true;
            else sawOwnerForward = true;
        }
    }
    return sawTargetReverse && !sawOwnerForward;
}

function hasPolarityContradiction(quote, stance) {
    if (!stance || !POSITIVE_STANCE_RE.test(stance)) return false;
    const normQuote = clean(quote);
    const normStance = clean(stance);
    const idx = normQuote.indexOf(normStance);
    if (idx < 0) return false;
    const before = normQuote.slice(Math.max(0, idx - 8), idx);
    return NEGATION_RE.test(before);
}

function extractHanBigrams(str) {
    const out = new Set();
    for (const [run] of String(str || '').matchAll(/\p{Script=Han}{2,}/gu)) {
        if (run.length === 2) out.add(run);
        else {
            for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
        }
    }
    return out;
}

function safeRelationNote(note, matchedQuote, fullProse, causeContent = '', otherNpcNames = []) {
    if (!note || note.length > 140 || /[<>\r\n]/u.test(note)) return '';
    const allowed = `${matchedQuote || ''}\n${causeContent || ''}`;
    // Never leak another registered NPC not mentioned in the relation quote or its cause fact.
    for (const other of otherNpcNames) {
        if (other && other.length >= 2 && note.includes(other) && !allowed.includes(other)) return '';
    }
    // Never copy details exclusively from other sentences of the prose (prevents cross-clause secret leaks).
    const span = matchedQuote && fullProse ? findQuoteSpan(fullProse, matchedQuote) : null;
    if (span) {
        const outside = fullProse.slice(0, span.start) + '\n' + fullProse.slice(span.start + span.matched.length);
        const allowedBigrams = extractHanBigrams(allowed);
        const outsideBigrams = extractHanBigrams(outside);
        let foreignHits = 0;
        for (const bg of extractHanBigrams(note)) {
            if (!allowedBigrams.has(bg) && outsideBigrams.has(bg)) foreignHits++;
            if (foreignHits >= 2) return '';
        }
    }
    return note;
}

function enclosingSentence(prose, start, length) {
    let paraStart = start;
    while (paraStart > 0 && prose[paraStart - 1] !== '\n') paraStart--;
    const prefix = prose.slice(paraStart, start);
    let insideQuoteStart = -1;
    for (const [open, close] of [['“', '”'], ['「', '」'], ['『', '』']]) {
        const lastOpen = prefix.lastIndexOf(open);
        const lastClose = prefix.lastIndexOf(close);
        if (lastOpen > lastClose) {
            const absOpen = paraStart + lastOpen;
            if (insideQuoteStart < 0 || absOpen < insideQuoteStart) insideQuoteStart = absOpen;
        }
    }
    if (((prefix.match(/"/g) || []).length % 2) === 1) {
        const absOpen = paraStart + prefix.lastIndexOf('"');
        if (insideQuoteStart < 0 || absOpen < insideQuoteStart) insideQuoteStart = absOpen;
    }
    let left = insideQuoteStart >= 0 ? insideQuoteStart : start;
    while (left > paraStart && !/[。！？!?;\n]/u.test(prose[left - 1])) left--;
    let right = start + length;
    while (right < prose.length && !/[。！？!?;\n]/u.test(prose[right])) right++;
    if (right < prose.length && /[。！？!?;]/u.test(prose[right])) right++;
    return { text: prose.slice(left, right).trim(), offset: start - left };
}

/**
 * Unified relation claim verifier:
 * 1) Path A: strict clause/self-report match (100% backward-compatible with legacy & no-evidence rows)
 * 2) Path B: grounded natural-prose anchor verification (requires explicit quote in prose,
 *    both parties grounded, relational/bond/attitude cue or verified relation fact, zero redlines,
 *    and anti-secret-leak note check).
 */
export function verifyRelationClaimDetailed(prose, lines, rel, owners, targets, { cause = null, otherNpcNames = [] } = {}) {
    const strict = verifiedAttitude(lines, rel, owners, targets);
    if (strict?.length) return { ok: true, changes: strict, mode: 'strict', reason: '' };

    const quote = text(rel.evidence ?? rel.quote);
    if (!quote) return { ok: false, changes: null, reason: '缺少可核验的关系原文依据' };
    if (quote.length > 240 || /[<>\r\n]/u.test(quote)) return { ok: false, changes: null, reason: '关系引文格式无效' };
    if (rel.quote != null && rel.evidence != null && clean(text(rel.quote)) !== clean(quote)) {
        return { ok: false, changes: null, reason: '关系引文字段不一致' };
    }
    const span = findQuoteSpan(prose, quote);
    if (!span) return { ok: false, changes: null, reason: '本段正文未找到关系引文' };

    const matched = span.matched.trim();
    const { text: sentence, offset } = enclosingSentence(prose, span.start, span.matched.length);
    if (/[?？]/u.test(matched) || (/[?？]/u.test(sentence) && sentence.length <= matched.length + 18)) {
        return { ok: false, changes: null, reason: '疑问语境不能确立关系变化' };
    }
    if (NATURAL_HARD_REJECT_RE.test(matched) || NATURAL_HARD_REJECT_RE.test(sentence)) {
        return { ok: false, changes: null, reason: '假设、伪装或转述语境不能确立关系' };
    }
    if (isThirdPartyAttributed(sentence, offset, owners)) {
        return { ok: false, changes: null, reason: '他人转述或揣测不能代表本人态度' };
    }

    const ownerHits = findLabelPositions(matched, owners);
    const ownerInSentence = ownerHits.length > 0 || findLabelPositions(sentence, owners).some(h => h.start <= offset + matched.length);
    if (!ownerInSentence) return { ok: false, changes: null, reason: '关系引文未包含持有态度的一方' };
    const matchStart = span.start + (span.matched.length - span.matched.trimStart().length);
    if (!hasDirectTargetMention(matched, targets, prose, matchStart)) return { ok: false, changes: null, reason: '关系引文未直接指向目标角色' };

    if (isReversedDirectionOnly(matched, owners, targets)) {
        return { ok: false, changes: null, reason: '正文态度方向与申报方向相反' };
    }

    const kindVal = text(rel.kind).slice(0, 24);
    const stanceVal = text(rel.stance).slice(0, 48);
    const trustVal = text(rel.trust).slice(0, 48);
    const rawNote = text(rel.note).slice(0, 140);
    if (!kindVal && !stanceVal && !trustVal && !rawNote) {
        return { ok: false, changes: null, reason: '关系变更内容为空' };
    }
    if (/[<>\r\n]/u.test(kindVal) || /[<>\r\n]/u.test(stanceVal) || /[<>\r\n]/u.test(trustVal)) {
        return { ok: false, changes: null, reason: '关系字段包含非法字符' };
    }
    if (hasPolarityContradiction(matched, stanceVal)) {
        return { ok: false, changes: null, reason: '申报态度与正文否定极性冲突' };
    }

    const hasVerifiedRelationFact = Boolean(cause && (cause.category === 'relation' || RELATIONAL_SIGNAL_RE.test(cause.content || '')));
    if (!RELATIONAL_SIGNAL_RE.test(matched) && !hasVerifiedRelationFact) {
        return { ok: false, changes: null, reason: '引文仅为中性动作，缺少明确关系或态度依据' };
    }

    const patch = {};
    if (kindVal) patch.kind = kindVal;
    if (stanceVal) patch.stance = stanceVal;
    if (trustVal && (trust.test(trustVal) || /信任|信赖|信得过|信服/u.test(matched))) patch.trust = trustVal;
    const pol = normalizeRelationPolarity(rel.polarity) || inferRelationPolarity({ kind: kindVal, stance: stanceVal, trust: patch.trust || '' });
    if (pol) patch.polarity = pol;
    const safeNote = safeRelationNote(rawNote, matched, prose, cause?.content || '', otherNpcNames);
    if (safeNote) patch.note = safeNote;
    if (!patch.kind && !patch.stance && !patch.trust && !patch.note) {
        return { ok: false, changes: null, reason: '关系字段未通过正文核验' };
    }
    return { ok: true, changes: [{ patch, evidence: matched }], mode: 'natural', reason: '' };
}
