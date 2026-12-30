// A relationship is the owner's stance. An observed gesture, a quoted opinion
// of a third person or an unrelated fact is never a license to publish a note.
import {isGenericTitleAlias, splitBalancedSentences} from './graph_primitives.js';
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
const RELATIONAL_SIGNAL_RE = /师父|师尊|师徒|徒弟|弟子|同门|师兄|师姐|师弟|师妹|导师|学生|同窗|同学|学长|学姐|学弟|学妹|室友|邻居|房东|租客|主仆|旧主|主人|属下|部下|上司|下属|同事|合伙人|雇主|雇员|老板|员工|客户|医患|保镖|搭档|同伴|伙伴|队友|同盟|盟友|战友|仇敌|宿敌|死敌|死对头|敌人|竞争对手|对手|政敌|情敌|欢喜冤家|冤家|旧识|故人|故交|失散重逢|一面之缘|素昧平生|挚友|好友|密友|闺蜜|青梅竹马|发小|兄弟|姐妹|兄妹|姐弟|义兄|义妹|义父|义母|养父|养母|监护人|血亲|远亲|世交|联姻|父子|父女|母子|母女|夫妻|道侣|未婚[夫妻]|恋人|情人|契约伴侣|暗恋|单恋|白月光|替身|旧爱|前任|恩人|救命恩人|救命之恩|债主|债务人|金主|线人|情报贩子|共犯|帮凶|交易对象|互相利用|庇护者|猎人|猎物|看守|囚徒|监视|叛徒|弑亲|报恩|养大|抚养|结盟|联手|合作|效忠|追随|庇护|保护|照顾|收留|囚禁|软禁|挟制|控制|利用|背叛|出卖|决裂|绝交|断交|和解|冰释|订婚|婚约|退婚|成亲|拜师|逐出师门|信任|信赖|信得过|信服|依赖|依恋|亲近|温柔|宠溺|纵容|偏爱|护短|心疼|怜惜|动容|心动|倾心|爱慕|迷恋|痴迷|深爱|爱上|喜欢|在乎|在意|关心|牵挂|思念|敬重|尊敬|敬佩|崇拜|仰慕|敬畏|感激|感谢|感恩|愧疚|亏欠|怜悯|同情|欣赏|认可|认同|好奇|玩味|戏谑|暧昧|撩拨|占有欲|执念|偏执|醋意|吃醋|嫉妒|忌惮|戒备|警惕|警觉|提防|防备|怀疑|猜忌|多疑|疑虑|冷淡|疏远|疏离|嫌弃|轻蔑|鄙夷|不屑|嘲讽|冷笑|讥讽|恼怒|愤怒|憎恨|怨恨|怨毒|痛恨|敌视|杀意|仇恨|仇怨|恨意|厌恶|讨厌|反感|失望|寒心|畏惧|惧怕|恐惧|害怕|屈服|妥协|讨饶|讨好|顺从|违抗|反抗|挑衅|威胁|强迫|羞辱|报复|清算|算账|旧账|纠缠|纠葛|托付|信任度|好感|怨念|仇|爱|恨/u;
const POSSESSIVE_OTHER_RE = /^的(?:哥哥|姐姐|弟弟|妹妹|父亲|母亲|爸爸|妈妈|儿子|女儿|丈夫|妻子|师父|师尊|师兄|师姐|师弟|师妹|徒弟|弟子|朋友|同伴|同事|同学|室友|邻居|合伙人|雇主|保镖|部下|手下|属下|上司|下属|家人|亲人|管家|侍女|随从|主子|兄长|故友|同门|未婚[夫妻]|恋人|道侣|盟友|搭档|前任|金主)/u;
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
        if (kind && kind.length<=32 && !/[<>\r\n]/u.test(kind) && evidence.includes(kind)) patch.kind = kind;
        const pol = normalizeRelationPolarity(rel.polarity);
        if (pol) patch.polarity = pol;
        const addr = cleanAddressForm(rel.addressAs || '');
        if (addr && !owners.includes(addr) && evidence.includes(addr) && !ADDRESS_IRONY_RE.test(evidence)) {
            patch.addressAs = addr;
        }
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
            const patch = {stance:'自述·'+stance};
            const addr = cleanAddressForm(rel.addressAs || '');
            if (addr && !owners.includes(addr) && row.speech.includes(addr) && !ADDRESS_IRONY_RE.test(row.line)) {
                patch.addressAs = addr;
            }
            changes = [{patch,evidence:row.line}];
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

    const kindVal = text(rel.kind).slice(0, 32);
    const stanceVal = text(rel.stance).slice(0, 48);
    const trustVal = text(rel.trust).slice(0, 48);
    const rawNote = text(rel.note).slice(0, 140);
    const addressAsVal = cleanAddressForm(rel.addressAs || '');
    if (!kindVal && !stanceVal && !trustVal && !rawNote && !addressAsVal) {
        return { ok: false, changes: null, reason: '关系变更内容为空' };
    }
    if (/[<>\r\n]/u.test(kindVal) || /[<>\r\n]/u.test(stanceVal) || /[<>\r\n]/u.test(trustVal)) {
        return { ok: false, changes: null, reason: '关系字段包含非法字符' };
    }
    if (stanceVal && hasPolarityContradiction(matched, stanceVal)) {
        return { ok: false, changes: null, reason: '申报态度与正文否定极性冲突' };
    }

    const hasVerifiedRelationFact = Boolean(cause && (cause.category === 'relation' || RELATIONAL_SIGNAL_RE.test(cause.content || '')));
    const hasRelationalSignal = RELATIONAL_SIGNAL_RE.test(matched) || hasVerifiedRelationFact;
    const hasAddressEvidence = Boolean(
        addressAsVal &&
        !owners.includes(addressAsVal) &&
        matched.includes(addressAsVal) &&
        !ADDRESS_IRONY_RE.test(matched) &&
        !ADDRESS_IRONY_RE.test(sentence) &&
        (/(?:改口|称呼?|唤|喊|叫)/u.test(sentence) || /[“「『"]/u.test(sentence))
    );
    if (!hasRelationalSignal && !hasAddressEvidence) {
        return { ok: false, changes: null, reason: '引文仅为中性动作，缺少明确关系或态度依据' };
    }

    const patch = {};
    if (hasRelationalSignal) {
        if (kindVal) patch.kind = kindVal;
        if (stanceVal) patch.stance = stanceVal;
        if (trustVal && (trust.test(trustVal) || /信任|信赖|信得过|信服/u.test(matched))) patch.trust = trustVal;
        const pol = normalizeRelationPolarity(rel.polarity) || inferRelationPolarity({ kind: kindVal, stance: stanceVal, trust: patch.trust || '' });
        if (pol) patch.polarity = pol;
        const safeNote = safeRelationNote(rawNote, matched, prose, cause?.content || '', otherNpcNames);
        if (safeNote) patch.note = safeNote;
    }
    if (hasAddressEvidence) {
        patch.addressAs = addressAsVal;
    }
    if (!patch.kind && !patch.stance && !patch.trust && !patch.addressAs && !patch.note) {
        return { ok: false, changes: null, reason: '关系字段未通过正文核验' };
    }
    return { ok: true, changes: [{ patch, evidence: matched }], mode: 'natural', reason: '' };
}

const ADDRESS_INVALID_RE = /[<>\r\n。！？；;?!，,：:]/u;
const ADDRESS_PRONOUN_OR_FILLER_RE = /^(?:你|您|他|她|它|我|咱|咱们|我们|你们|他们|她们|大家|各位|对方|这人|那人|某人|别人|那位|这位|喂|嗯|啊|哎|唉|哦|噢|呵|哼|哈|哇|咦|呀|好|行|对|不|别|快|请|等等|等一下|算了|罢了|没事|没关系|谢谢|多谢|抱歉|对不起|救命|慢着|住手|站住|闭嘴|滚|走吧|过来|其实|所以|但是|不过|可是|如果|假如|而且|因为|难道|既然|原来|真的|确实|当然|是的|不是|没有|知道|明白|听着|看|听我说|说真的|说实话|怎么|为什么|什么|哪儿|哪里|还好|放心)$/u;
const ADDRESS_IRONY_RE = /开玩笑|戏称|嘲讽|讥讽|反讽|挖苦|假装|佯装|演戏|学着|模仿|如果|假如|倘若|不再|拒绝|别叫|不要叫|不准叫|禁止|从前|曾经|原本|以前/u;
const ADDRESS_HONORIFIC_SUFFIX_RE = /(?:公子|姑娘|小姐|大人|殿下|陛下|王爷|侯爷|将军|师父|师尊|师兄|师姐|师弟|师妹|前辈|老板|掌柜|队长|主任|船长|警官|医生|大夫|先生|夫人|少爷|少主|主子|兄台|老兄|哥|姐|弟|妹|叔|姨|伯|爷爷|奶奶|阿哥|阿姐|殿主|长老|宗主|盟主|道友|阁下|小友|殿|卿)$/u;

export function cleanAddressForm(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw
        .replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned || cleaned.length > 16) return '';
    if (ADDRESS_INVALID_RE.test(cleaned) || ADDRESS_PRONOUN_OR_FILLER_RE.test(cleaned)) return '';
    if (/^\d+$/.test(cleaned)) return '';
    return cleaned;
}

function buildTargetStems(graph, targetId) {
    const stems = new Set();
    const npc = graph?.npcs?.get(targetId);
    const names = [targetId, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])];
    for (const raw of names) {
        const s = typeof raw === 'string' ? raw.trim() : '';
        if (!s || /^@user:/i.test(s) || s.length > 16) continue;
        stems.add(s.toLowerCase());
        if (/^[\p{Script=Han}]{2,4}$/u.test(s)) {
            stems.add(s[0].toLowerCase());
            stems.add(s.slice(-1).toLowerCase());
            if (s.length >= 3) stems.add(s.slice(-2).toLowerCase());
        }
    }
    return stems;
}

function matchesTargetAddressStem(addr, stems) {
    if (!addr || !stems?.size) return false;
    const low = addr.toLowerCase();
    if (stems.has(low)) return true;
    // e.g. 阿昭 / 小星 / 老顾 / 沈公子 / 陆小姐
    if (/^[阿小老大][\p{Script=Han}]{1,2}$/u.test(addr)) {
        const tail = addr.slice(1).toLowerCase();
        if (stems.has(tail)) return true;
    }
    if (/^[\p{Script=Han}]{1,2}/u.test(addr) && ADDRESS_HONORIFIC_SUFFIX_RE.test(addr)) {
        const head1 = addr[0].toLowerCase();
        const head2 = addr.slice(0, 2).toLowerCase();
        if (stems.has(head1) || stems.has(head2)) return true;
    }
    return false;
}

function resolveAddressActor(graph, rawLabel, floor, rosterIds) {
    const cleanLbl = text(rawLabel);
    if (!cleanLbl) return '';
    if (/^你(?!们)$/u.test(cleanLbl)) {
        const pid = graph.personaIdAtFloor?.(floor) || graph.activePersonaId;
        return pid && graph.npcs?.has(pid) ? pid : '';
    }
    for (const id of rosterIds) {
        const labels = relationLabels(graph, id);
        if (labels.includes(cleanLbl)) return id;
    }
    const resolved = graph.resolveNpcId?.(cleanLbl);
    if (resolved && rosterIds.includes(resolved) && graph.npcs?.has(resolved)) return resolved;
    return '';
}

/**
 * 纯本地零成本提取角色间的有据「互称」：
 * 1) 显式改口/称呼叙述（如「沈星改口称陆离为“阿昭”」），单次高置信入账；
 * 2) 明确归属说话人与听者的直接引语句首呼语（如「沈星看着陆离：“陆公子，请留步。”」）。
 */
export const EXPLICIT_RENAME_CUE_RE = /(?:改口|从此|此后|从那天起|从今日起|从今往后|改称|改以|改为|换称|唤作)/u;

export function extractVerifiedAddressForms(prose, graph, floor, presentNpcs = []) {
    if (!prose || typeof prose !== 'string' || !graph?.npcs?.size) return [];
    const rosterSet = new Set();
    for (const raw of Array.isArray(presentNpcs) ? presentNpcs : []) {
        const id = graph.npcs.has(raw) ? raw : graph.resolveNpcId?.(raw);
        if (id && graph.npcs.has(id) && !graph.findExcludedNpc?.(id) && !graph.isNpcArchived?.(id)) {
            rosterSet.add(id);
        }
    }
    const protagId = graph.personaIdAtFloor?.(floor) || graph.activePersonaId;
    if (protagId && graph.npcs.has(protagId) && !graph.isNpcArchived?.(protagId)) {
        rosterSet.add(protagId);
    }
    const rosterIds = [...rosterSet];
    if (rosterIds.length < 2) return [];

    const out = [];
    const seen = new Set();
    const sentences = splitBalancedSentences(prose);
    const pushItem = (from, to, addressAs, explicit, evidence) => {
        if (!from || !to || from === to || !addressAs) return;
        const k = `${from}\x00${to}\x00${addressAs}`;
        if (seen.has(k)) return;
        seen.add(k);
        const stems = buildTargetStems(graph, to);
        const matchesTargetStem = matchesTargetAddressStem(addressAs, stems);
        const cleanEv = String(evidence || '').trim().slice(0, 240);
        out.push({
            from,
            to,
            addressAs,
            explicit,
            rename: Boolean(explicit && EXPLICIT_RENAME_CUE_RE.test(cleanEv)),
            matchesTargetStem,
            evidence: cleanEv
        });
    };

    const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const actorLabels = new Set(['你']);
    for (const id of rosterIds) {
        for (const lbl of relationLabels(graph, id)) {
            if (lbl && lbl.length <= 20) actorLabels.add(lbl);
        }
    }
    const actorPat = [...actorLabels].sort((a, b) => b.length - a.length).map(escRe).join('|');
    if (!actorPat) return [];

    const explicitRe = new RegExp(`(${actorPat})(?:从此|此后|便|遂|开始|悄悄|低声|笑着|轻轻|顺口)?(?:改口)?(?:称呼?|唤|喊|叫)(${actorPat})(?:为|一声|作)?[「“『"]([^」”』"，。！？；\\r\\n]{1,12})[」”』"]`, 'gu');
    const directedSpeechRe = new RegExp(`(${actorPat})(?:看着|望着|对|向|朝|冲|轻声对|笑着对|低声对|转头对|唤)(${actorPat})[^。！？\\r\\n“「『"]{0,18}[：:，,]?\\s*[“「『"]([^”」』"\\r\\n]{2,120})[”」』"]`, 'gu');
    const soloPairSpeechRe = new RegExp(`(${actorPat})(?:说道?|问道?|开口|轻声道?|低声道?|笑道?|冷声道?|叹道?|唤道?|喊道?)[^。！？\\r\\n“「『"]{0,12}[：:，,]?\\s*[“「『"]([^”」』"\\r\\n]{2,120})[”」』"]`, 'gu');

    for (const rawSent of sentences) {
        const sent = rawSent.trim();
        if (!sent || sent.length > 260) continue;
        if (ADDRESS_IRONY_RE.test(sent)) continue;

        let matchedExplicit = false;
        for (const m of sent.matchAll(explicitRe)) {
            const from = resolveAddressActor(graph, m[1], floor, rosterIds);
            const to = resolveAddressActor(graph, m[2], floor, rosterIds);
            const addr = cleanAddressForm(m[3]);
            if (from && to && from !== to && addr) {
                pushItem(from, to, addr, true, sent);
                matchedExplicit = true;
            }
        }
        if (matchedExplicit) continue;

        let matchedDirected = false;
        for (const m of sent.matchAll(directedSpeechRe)) {
            const from = resolveAddressActor(graph, m[1], floor, rosterIds);
            const to = resolveAddressActor(graph, m[2], floor, rosterIds);
            if (!from || !to || from === to) continue;
            const speech = String(m[3] || '').trim();
            const lead = speech.match(/^([^，,！!？?……—\s]{1,8})[，,！!？?……]/u)?.[1];
            const addr = cleanAddressForm(lead || '');
            if (!addr) continue;
            const stems = buildTargetStems(graph, to);
            if (matchesTargetAddressStem(addr, stems) || ADDRESS_HONORIFIC_SUFFIX_RE.test(addr)) {
                pushItem(from, to, addr, false, sent);
                matchedDirected = true;
            }
        }
        if (matchedDirected || rosterIds.length !== 2) continue;

        for (const m of sent.matchAll(soloPairSpeechRe)) {
            const from = resolveAddressActor(graph, m[1], floor, rosterIds);
            if (!from) continue;
            const to = rosterIds.find(id => id !== from);
            if (!to) continue;
            const speech = String(m[2] || '').trim();
            const lead = speech.match(/^([^，,！!？?……—\s]{1,8})[，,！!？?……]/u)?.[1];
            const addr = cleanAddressForm(lead || '');
            if (!addr) continue;
            const stems = buildTargetStems(graph, to);
            if (matchesTargetAddressStem(addr, stems) || ADDRESS_HONORIFIC_SUFFIX_RE.test(addr)) {
                pushItem(from, to, addr, false, sent);
            }
        }
    }
    return out;
}

/**
 * 将提取到的有据互称写入单向关系使用记录与「最近常用」主称呼：
 * - 人工修改作为当前最高权重基准（同楼/早楼不被剧情覆盖；后续单次偶发记为偶用变体，显式改口或跨多楼持续改称可自然演进）；
 * - 显式改口叙述或已有称呼时的有据呼语直接记入 addressLog，由「最近常用」加权防抖决定主称呼与偶用变体；
 * - 首次无目标词干的泛呼语需跨 2 楼累计出现 ≥ 2 次才入账，防偶发戏称误记。
 */
export function isManualAddressLocked(graph, fromId, toId, floor = Infinity) {
    if (!graph || !fromId || !toId) return false;
    const ownerNpc = graph.npcs?.get(fromId);
    const existingRec = ownerNpc?.relations?.[toId];
    const revs = Array.isArray(existingRec?.revisions) ? existingRec.revisions : [];
    for (let i = revs.length - 1; i >= 0; i--) {
        const rev = revs[i];
        if (!rev || (Number.isFinite(floor) && rev.floor > floor)) continue;
        if (rev.next && Object.hasOwn(rev.next, 'addressAs')) {
            return rev.source === 'manual';
        }
    }
    return false;
}

export function applyVerifiedAddressForms(graph, prose, floor, presentNpcs = [], originEvent = null) {
    if (!graph || !prose || !Number.isInteger(floor) || floor < 0) return 0;
    const forms = extractVerifiedAddressForms(prose, graph, floor, presentNpcs);
    if (!forms.length) return 0;
    if (!(graph._addressCandidates instanceof Map)) graph._addressCandidates = new Map();
    let applied = 0;

    for (const item of forms) {
        const current = graph.getNpcRelationsAtFloor?.(item.from, floor, false)?.[item.to];
        const currentAddr = String(current?.addressAs || '').trim();

        // First-time non-explicit generic vocative without target stem still stages across >= 2 distinct floors.
        if (!currentAddr && !item.explicit && !item.matchesTargetStem) {
            const candKey = `${item.from}\x00${item.to}\x00${item.addressAs}`;
            const floors = graph._addressCandidates.get(candKey) || new Set();
            floors.add(floor);
            graph._addressCandidates.set(candKey, floors);
            if (floors.size < 2) continue;
            graph._addressCandidates.delete(candKey);
        }

        const res = typeof graph.recordAddressUsage === 'function'
            ? graph.recordAddressUsage(item.from, item.to, item.addressAs, {
                floor,
                source: 'story',
                explicit: Boolean(item.explicit),
                rename: Boolean(item.rename),
                evidence: item.evidence,
                ...(originEvent ? { originEvent } : {})
            })
            : graph.updateNpcRelation?.(item.from, item.to, { addressAs: item.addressAs }, {
                floor,
                source: 'story',
                evidence: item.evidence,
                ...(originEvent ? { originEvent } : {})
            });
        if (res?.primaryChanged || (!res?.usage && res?.changed)) applied++;
    }
    return applied;
}

const SELF_TITLE_INVALID_RE = /[<>\r\n。！？；;?!，,、：:]/u;
const SELF_TITLE_TRIVIAL_RE = /^(?:我|咱|咱们|我们|俺们|本人|自己|自身|主角|玩家|角色|她|他|它|你|您|你们|他们|她们|对方|某人|别人|无|暂无|未知|不详|普通|一般|默认|第一人称|null|undefined|none|i|me|myself)$/iu;

const CURATED_MULTI_SELF_TITLES = [
    '本小王', '本王爷', '本世子', '本郡主', '本皇子', '本公主', '本太子', '本太后', '本太师',
    '本仙君', '本仙子', '本神君', '本魔尊', '本剑尊', '本宗师', '本师尊', '本掌教', '本道尊',
    '小女子', '本公子', '本小姐', '本少爷', '本大爷', '本姑娘', '本大王', '本宗主', '本掌门', '本教主',
    '本座', '本尊', '在下', '鄙人', '贫道', '贫僧', '贫尼',
    '老夫', '老朽', '老身', '老汉', '老衲', '老道', '老奴', '老臣',
    '妾身', '奴家', '奴婢', '臣妾', '哀家', '奴才', '奴身', '民女',
    '小生', '小人', '草民', '微臣', '寡人', '本王', '本宫', '本殿', '本侯', '本宗', '本官', '本帅',
    '属下', '卑职', '下官', '末将', '晚辈', '晚生', '弟子', '愚兄', '愚弟', '洒家', '某家', '咱家', '小的', '小可'
].sort((a, b) => b.length - a.length);

const CURATED_SELF_TITLE_SET = new Set([...CURATED_MULTI_SELF_TITLES, '朕', '孤', '臣']);
const NON_SELF_BEN_RE = /^本(?:来|身|人|地|事|质|领|分|钱|心|意|能|性|色|源|末|金|息|月|周|日|次|轮|届|年|季|案|职|校|院|城|镇|村|国|朝|族|家|门|派|帮|书|文|页|段|句|帖|楼|品|厂|店|行|馆|局|处|所|室|部|队|组|班|船|车|机|该|应|就|是|不|无|没|非|欲|想|拟|待|以为|打算|可以|应该|需要)/u;
const SELF_TITLE_NARRATION_REJECT_RE = /开玩笑|戏称|嘲讽|讥讽|反讽|挖苦|假装|佯装|演戏|装作|学着|模仿|扮演|冒充|假扮|如果|假如|倘若|要是|或许|也许|未必|不再|拒绝|不曾|从未|并非|不是|否认|听说|据说|据传|传言|传闻|转述|以为|猜测|梦见|想象|从前|曾经|原本|以前|[?？]/u;
const SELF_TITLE_CLAUSE_PREFIX_RE = /^(?:(?:但|可|可是|不过|然而|只是|其实|倒|反而|所以|因此|既然|因为|若|哪怕|就算|如今|现在|今日|今夜|此前|先前|方才|刚才|此刻|眼下|对此|至于|实不相瞒|说来|恕|请恕|还望|还请|望|愿|哼|呵|嗯|唉|哎|哦|罢了|算了|行|好)[，,]?\s*)?/u;
const SELF_TITLE_PRE_POSSESSIVE_RE = /(?:的|这|那|个|位|名|些|众|诸|群|你|他|她|其|门下|亲传|内门|外门|大|朝|权|奸|忠|功|重|近|君|称|收|派|杀|骂|斥|做|当|算|一介|作为|身为|像个|真是个|什么|哪个|哪位)$/u;
const SELF_TITLE_GU_FOLLOW_RE = /^(?:要|会|不|没|已|正|倒|自|乃|为|是|意|心|知|闻|观|赐|准|许|令|命|问|且|岂|绝|定|必|尚|亦|曾|早|既|今|如今|向来|从不|并不|不想|不会|不能|觉得|以为|看|听|说|让|叫|给|把|将|对|向|与|和|来|去|在|也|还|都|就|才|却|便|可|愿|只|宁|的)/u;
const SELF_TITLE_GU_COMPOUND_RE = /^(?:独|单|儿|立|身|影|魂|注|城|岛|峰|零|傲|僻|苦|寂|芳|掌|舟|灯|烟|雁|军|本|品|狼|寒|冷|陋|高|绝|悬|寡)/u;
const SELF_TITLE_CHEN_FOLLOW_RE = /^(?:遵旨|领旨|明白|知罪|叩谢|拜见|参见|启奏|禀|奏|敢|不敢|愿|不愿|已|正|曾|定|必|绝|岂|倒|只|且|亦|也|还|都|就|便|会|要|想|不|没|无|有|在|为|乃|是|以为|觉得|恳请|请|谢|告退|领命|遵命|效忠|誓死|万死|罪该万死|愚钝|惶恐|斗胆|的)/u;
const SELF_TITLE_CHEN_COMPOUND_RE = /^(?:子|民|服|属|僚|工|妾|下|等|仆)/u;
const SELF_TITLE_OCCUPATION_END_RE = /(?:医生|大夫|护士|警察|捕快|探员|侦探|队长|主管|学生|助理|职员|店员|船员|研究员|管理员|科员|专员|馆长|船长|站长|经理|掌柜|老板|店主|店长|主任|教授|会长|保镖|骑士|侍卫|记者|秘书|律师|编辑|院长|局长|校长|总裁|总监|导演|演员|顾问|讲师|导师|工程师|科学家|法官)$/u;

export function normalizeSelfTitle(raw, { maxLen = 12 } = {}) {
    if (typeof raw !== 'string') return '';
    let s = raw
        .replace(/^[\s“”「」『』"'《》<>【】\[\]（()）]+|[\s“”「」『』"'《》<>【】\[\]（()）]+$/gu, '')
        .replace(/\s+/g, '')
        .trim();
    s = s.replace(/^(?:平素|平时|一向|习惯|常|对外)?自称(?:为|作)?[：:]?/u, '')
        .replace(/^[\s“”「」『』"'《》<>【】\[\]（()）]+|[\s“”「」『』"'《》<>【】\[\]（()）]+$/gu, '')
        .trim();
    const limit = Number.isInteger(maxLen) && maxLen >= 1 ? maxLen : 12;
    if (!s || s.length < 1 || s.length > limit) return '';
    if (SELF_TITLE_INVALID_RE.test(s) || SELF_TITLE_TRIVIAL_RE.test(s)) return '';
    if (/^\d+$/.test(s)) return '';
    return s;
}

function isIndexInsideQuotes(textStr, idx) {
    let doubleCurly = 0;
    let corner = 0;
    let doubleCorner = 0;
    let straightDouble = false;
    for (let i = 0; i < idx && i < textStr.length; i++) {
        const ch = textStr[i];
        if (ch === '“') doubleCurly++;
        else if (ch === '”') doubleCurly = Math.max(0, doubleCurly - 1);
        else if (ch === '「') corner++;
        else if (ch === '」') corner = Math.max(0, corner - 1);
        else if (ch === '『') doubleCorner++;
        else if (ch === '』') doubleCorner = Math.max(0, doubleCorner - 1);
        else if (ch === '"') straightDouble = !straightDouble;
    }
    return doubleCurly > 0 || corner > 0 || doubleCorner > 0 || straightDouble;
}

function matchDialogueSelfTitle(rawSpeech, existingSelfTitle = '') {
    if (typeof rawSpeech !== 'string' || !rawSpeech.trim()) return '';
    // Strip nested inner quotes so quoting someone else's self-title never attributes to the current speaker.
    const speech = rawSpeech
        .replace(/‘[^’]*(?:’|$)|『[^』]*(?:』|$)|'[^']*(?:'|$)/gu, ' ')
        .trim();
    if (!speech) return '';
    const clauses = speech.split(/[，,。！？!?;；：:……—\r\n]+/u).map(c => c.trim()).filter(Boolean);
    const hasBenBase = typeof existingSelfTitle === 'string' && existingSelfTitle.startsWith('本');
    for (const clause of clauses) {
        if (/学着|模仿|假装|开玩笑|戏称|口口声声|自称|说自己/u.test(clause)) continue;
        const stripped = clause.replace(SELF_TITLE_CLAUSE_PREFIX_RE, '').trim();
        if (!stripped) continue;

        // 1. Check multi-char curated self-titles longest-first
        for (const term of CURATED_MULTI_SELF_TITLES) {
            const idx = stripped.indexOf(term);
            if (idx < 0) continue;
            const before = stripped.slice(0, idx);
            const after = stripped.slice(idx + term.length);
            if (after.startsWith('们')) continue;
            if (term === '小人' && /^(?:行径|嘴脸|把戏|之心|得志|作祟)/u.test(after)) continue;
            if (before) {
                if (before.length > 6 || SELF_TITLE_PRE_POSSESSIVE_RE.test(before)) continue;
                if (/(?:他|她|你|那|这|谁|别人|旁人|对方|说|道|喊|叫|唤|称)/u.test(before)) continue;
            }
            return term;
        }

        // 1.5. Sibling 本+1~3字 self-title variant when character already uses a 本X self-title (e.g. 本王 -> 本小王/本亲王)
        if (hasBenBase) {
            const benMatch = stripped.match(/^(本[\p{Script=Han}]{1,3})(?=(?:要|会|不|没|已|正|倒|自|乃|为|是|意|心|知|闻|赐|准|许|令|命|且|岂|绝|定|必|尚|亦|曾|早|今|向来|从不|并不|不想|不会|不能|觉得|以为|让|叫|给|把|将|对|向|与|和|来|去|在|也|还|都|就|才|却|便|可|愿|只|宁|的|这|那|今日|今天|今夜|刚|方才|亲自|亲口|说话|办事|$))/u);
            if (benMatch) {
                const cand = benMatch[1];
                if (!NON_SELF_BEN_RE.test(cand) && !SELF_TITLE_OCCUPATION_END_RE.test(cand) && !isGenericTitleAlias(cand) && !isDisguise(cand)) {
                    return cand;
                }
            }
        }

        // 2. Check single-char curated self-titles strictly at clause start
        if (stripped.startsWith('朕') && !stripped.startsWith('朕兆')) return '朕';
        if (stripped.startsWith('孤') && !SELF_TITLE_GU_COMPOUND_RE.test(stripped.slice(1)) && SELF_TITLE_GU_FOLLOW_RE.test(stripped.slice(1))) {
            return '孤';
        }
        if (stripped.startsWith('臣') && !SELF_TITLE_CHEN_COMPOUND_RE.test(stripped.slice(1)) && SELF_TITLE_CHEN_FOLLOW_RE.test(stripped.slice(1))) {
            return '臣';
        }
    }
    return '';
}

function isValidExplicitSelfTitleCandidate(candidate, graph) {
    if (!candidate) return false;
    if (CURATED_SELF_TITLE_SET.has(candidate)) return true;
    if (candidate.length > 6 || SELF_TITLE_OCCUPATION_END_RE.test(candidate)) return false;
    if (NON_SELF_BEN_RE.test(candidate)) return false;
    if (isGenericTitleAlias(candidate) || isDisguise(candidate)) return false;
    if (graph?.npcs instanceof Map) {
        for (const [id, npc] of graph.npcs) {
            if (id === candidate || npc?.name === candidate) return false;
            if (Array.isArray(npc?.aliases) && npc.aliases.includes(candidate)) return false;
        }
    }
    return /^本[\p{Script=Han}]{1,4}$/u.test(candidate);
}

/**
 * 纯本地零成本提取角色的显式特色自称（如本座/在下/妾身/老夫/本王/本小王/朕）：
 * 1) 显式叙述（如「沈星平素自称「本座」」「沈星以「老夫」自称」），单次高置信入账；
 * 2) 明确归属说话人的本人台词内自称，过滤第三人转述、嵌套引语、假设与反讽。
 */
export function extractVerifiedSelfTitle(prose, graph, floor, presentNpcs = []) {
    if (!prose || typeof prose !== 'string' || !graph?.npcs?.size) return [];
    const rosterSet = new Set();
    for (const raw of Array.isArray(presentNpcs) ? presentNpcs : []) {
        const id = graph.npcs.has(raw) ? raw : graph.resolveNpcId?.(raw);
        if (id && graph.npcs.has(id) && !graph.findExcludedNpc?.(id) && !graph.isNpcArchived?.(id)) {
            rosterSet.add(id);
        }
    }
    const protagId = graph.personaIdAtFloor?.(floor) || graph.activePersonaId;
    if (protagId && graph.npcs.has(protagId) && !graph.isNpcArchived?.(protagId)) {
        rosterSet.add(protagId);
    }
    const rosterIds = [...rosterSet];
    if (!rosterIds.length) return [];

    const out = [];
    const seen = new Set();
    const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const actorLabels = new Set(['你']);
    if (protagId) actorLabels.add('我');
    for (const id of rosterIds) {
        for (const lbl of relationLabels(graph, id)) {
            if (lbl && lbl.length >= 2) actorLabels.add(lbl);
        }
    }
    const actorPat = [...actorLabels].sort((a, b) => b.length - a.length).map(escRe).join('|');
    if (!actorPat) return [];

    const resolveSpeaker = (rawLabel) => {
        const cleanLbl = text(rawLabel);
        if (!cleanLbl) return '';
        if (/^(?:你|我)(?!们)$/u.test(cleanLbl)) {
            return protagId && graph.npcs?.has(protagId) ? protagId : '';
        }
        return resolveAddressActor(graph, cleanLbl, floor, rosterIds);
    };

    const pushItem = (npcId, selfTitle, explicit, evidence) => {
        if (!npcId || !selfTitle) return;
        const k = `${npcId}\x00${selfTitle}`;
        if (seen.has(k)) return;
        seen.add(k);
        const cleanEv = String(evidence || '').trim().slice(0, 240);
        out.push({
            npcId,
            selfTitle,
            explicit,
            rename: Boolean(explicit && EXPLICIT_RENAME_CUE_RE.test(cleanEv)),
            evidence: cleanEv
        });
    };

    const explicitRe = new RegExp(
        `(${actorPat})(?:平素|平时|一向|向来|习惯|从此|此后|便|遂|开始|改口|改)?(?:以[「“『"]([^」”』"，。！？；\\r\\n]{1,12})[」”』"]自称|自称(?:为|作)?[「“『"]([^」”』"，。！？；\\r\\n]{1,12})[」”』"]|的?(?:自我称谓|第一人称自称|第一人称)(?:是|为)[「“『"]?([^」”』"，。！？；\\r\\n]{1,12})[」”』"]?)`,
        'gu'
    );
    const speechRe = new RegExp(
        `(${actorPat})(?:[^。！？\\r\\n“「『"]{0,28}?)(?:说道?|问道?|答道?|笑道?|冷笑道?|轻笑道?|嗤笑道?|沉声道?|低声道?|轻声道?|冷声道?|缓声道?|淡声道?|叹道?|喝道?|哼道?|怒道?|斥道?|开口|回道?|应道?|吟道?|朗声道?|慢悠悠地道?|傲然道?|拱手道?|行礼道?|俯身道?|跪地道?|垂首道?|抱拳道?)(?:[^。！？\\r\\n“「『"]{0,10}?)[：:，,]?\\s*[“「『"]([^”」』"\\r\\n]{2,180})[”」』"]`,
        'gu'
    );

    const sentences = splitBalancedSentences(prose);
    for (const rawSent of sentences) {
        const sent = rawSent.trim();
        if (!sent || sent.length > 360) continue;

        // Pattern 1: Explicit narration (must be outside quotes and non-hypothetical)
        if (!SELF_TITLE_NARRATION_REJECT_RE.test(sent)) {
            explicitRe.lastIndex = 0;
            let m;
            while ((m = explicitRe.exec(sent)) !== null) {
                if (isIndexInsideQuotes(sent, m.index)) continue;
                const npcId = resolveSpeaker(m[1]);
                if (!npcId) continue;
                const isExplicitSelfTermPhrase = Boolean(m[2] || m[4]);
                const rawTerm = m[2] || m[3] || m[4] || '';
                const normalized = normalizeSelfTitle(rawTerm);
                if (!normalized) continue;
                if (!isExplicitSelfTermPhrase && !isValidExplicitSelfTitleCandidate(normalized, graph)) continue;
                if (isExplicitSelfTermPhrase && !CURATED_SELF_TITLE_SET.has(normalized)) {
                    if (SELF_TITLE_OCCUPATION_END_RE.test(normalized) || isDisguise(normalized) || graph.npcs.has(normalized)) continue;
                }
                pushItem(npcId, normalized, true, sent);
            }
        }

        // Pattern 2: Speaker-attributed direct dialogue
        speechRe.lastIndex = 0;
        let sm;
        while ((sm = speechRe.exec(sent)) !== null) {
            if (isIndexInsideQuotes(sent, sm.index)) continue;
            const prefix = sent.slice(0, sm.index + sm[0].indexOf(sm[2]));
            if (SELF_TITLE_NARRATION_REJECT_RE.test(prefix)) continue;
            const npcId = resolveSpeaker(sm[1]);
            if (!npcId) continue;
            const existingTitle = String(graph.getNpcProfileAtFloor?.(npcId, floor)?.selfTitle || '').trim();
            const found = matchDialogueSelfTitle(sm[2], existingTitle);
            if (!found) continue;
            pushItem(npcId, found, false, sent);
        }
    }

    return out;
}

/**
 * 将已核验的特色自称写回 profile.selfTitleLog 与「最近常用」profile.selfTitle：
 * - 人工修改作为当前最高权重基准（同楼/早楼不被剧情覆盖；后续单次偶发记为偶用变体，显式改口或跨多楼持续改称可自然演进）；
 * - 显式叙述（X自称「Y」）或已有自称时的本人台词直接记入使用记录，由「最近常用」加权防抖决定主自称与偶用变体；
 * - 尚无自称时，台词观察到的自称需跨 >= 2 楼累计出现（通过 graph._selfTitleCandidates）才写入，防偶发戏称/模仿抖动；
 * - 对 noNewFacts / metadataOnly 空白轮次可传 allowDialogue:false 仅允许显式叙述写入。
 */
export function applyVerifiedSelfTitle(graph, prose, floor, presentNpcs = [], originEvent = null, { allowDialogue = true } = {}) {
    if (!graph || !prose || !Number.isInteger(floor) || floor < 0) return 0;
    const items = extractVerifiedSelfTitle(prose, graph, floor, presentNpcs);
    if (!items.length) return 0;
    if (!(graph._selfTitleCandidates instanceof Map)) graph._selfTitleCandidates = new Map();
    let applied = 0;

    for (const item of items) {
        if (!item.explicit && !allowDialogue) continue;
        const npc = graph.npcs?.get(item.npcId);
        if (!npc || graph.isNpcArchived?.(item.npcId) || graph.findExcludedNpc?.(item.npcId)) continue;

        const currentTitle = String(graph.getNpcProfileAtFloor?.(item.npcId, floor)?.selfTitle || '').trim();

        // First-time dialogue-observed self-title when NPC has no selfTitle yet still stages across >= 2 distinct floors.
        if (!currentTitle && !item.explicit) {
            const candKey = `${item.npcId}\x00${item.selfTitle}`;
            const floors = graph._selfTitleCandidates.get(candKey) || new Set();
            floors.add(floor);
            graph._selfTitleCandidates.set(candKey, floors);
            if (floors.size < 2) continue;
            graph._selfTitleCandidates.delete(candKey);
        }

        const res = typeof graph.recordSelfTitleUsage === 'function'
            ? graph.recordSelfTitleUsage(item.npcId, item.selfTitle, {
                floor,
                source: 'story',
                explicit: Boolean(item.explicit),
                rename: Boolean(item.rename),
                ...(originEvent ? { originEvent } : {}),
                ...(item.evidence ? { evidence: item.evidence } : {})
            })
            : graph.updateNpcProfile?.(item.npcId, { selfTitle: item.selfTitle }, {
                floor,
                source: 'story',
                recordRevision: true,
                allowAbilities: false,
                ...(originEvent ? { originEvent } : {}),
                ...(item.evidence ? { proofs: { selfTitle: { quote: item.evidence } } } : {})
            });
        if (res?.primaryChanged || (!res?.usage && res?.changed)) applied++;
    }
    return applied;
}

const ADDRESS_LIKE_ALIAS_SUFFIX_RE = /(?:师兄|师姐|师弟|师妹|师父|师尊|师叔|师伯|师姑|师母|大人|公子|姑娘|小姐|少爷|少主|先生|夫人|娘子|相公|掌柜|老板|主公|主人|主子|陛下|殿下|王爷|侯爷|世子|娘娘|哥哥|姐姐|弟弟|妹妹|兄长|叔叔|阿姨|大叔|前辈|后辈|学长|学姐|学弟|学妹|老公|老婆|宝贝|亲爱的|笨蛋|傻瓜|蠢货|混蛋|家伙|小子|丫头|小鬼|老东西|狗东西|爱卿|卿家|爱妃|阁下|道友|兄台)$/u;
const GLOBAL_ALIAS_CUE_RE = /(?:别名|别称|小名|乳名|外号|绰号|昵称|爱称|代号|又名|又叫|也叫|人称|江湖人称|(?:大家|大伙儿?|众人|世人|人们|同事|朋友|家里人)(?:平时)?(?:都)?(?:叫|喊|唤|称呼?))/u;

/**
 * 判断候选别名是否属于「人与人之间的定向称呼 / 敬称 / 亲属称谓 / 爱称 / 纯对话呼语」，
 * 若为 true 则应拦截进入全局 aliases / aliasCandidates（改由关系侧 addressAs 承载）。
 */
export function isAddressLikeAliasTerm(term, graph = null, ownerId = '', prose = '') {
    const cleanTerm = typeof term === 'string' ? term.trim() : '';
    if (!cleanTerm) return false;
    const lower = cleanTerm.toLowerCase();

    // (a) Already exists as a live interpersonal addressAs in any NPC's relations
    if (graph?.npcs instanceof Map) {
        for (const npc of graph.npcs.values()) {
            if (!npc?.relations || typeof npc.relations !== 'object') continue;
            for (const rel of Object.values(npc.relations)) {
                if (!rel || typeof rel !== 'object' || rel.deleted) continue;
                if (typeof rel.addressAs === 'string' && rel.addressAs.trim().toLowerCase() === lower) {
                    return true;
                }
            }
        }
    }

    // (b) Matches or ends with interpersonal title / kinship / honorific / pet-name forms
    if (ADDRESS_LIKE_ALIAS_SUFFIX_RE.test(cleanTerm)) return true;

    // (c) In supplied prose, only appears as direct dialogue vocative or one-sided rename
    // without any global nickname-definition cue (别名/小名/外号/绰号/又名/人称/大家叫)
    const proseText = Array.isArray(prose) ? prose.filter(Boolean).join('\n') : String(prose || '');
    if (proseText && proseText.includes(cleanTerm)) {
        const esc = cleanTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const hasGlobalCue = proseText.split(/[。！？!\n]/u).some(sent =>
            sent.includes(cleanTerm) && GLOBAL_ALIAS_CUE_RE.test(sent)
        );
        if (!hasGlobalCue) {
            const vocativeRe = new RegExp(`[“「『"]\\s*${esc}(?:\\s*[，,！!？?……—~～]|\\s*[。.]?\\s*[”」』"])`, 'u');
            const oneSidedRenameRe = new RegExp(`(?:改口)?(?:称呼?|唤|喊|叫)[^，。！？\\r\\n]{1,12}(?:为|作|一声)?[「“『"]${esc}[」”』"]`, 'u');
            const outsideDialogue = proseText.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu, ' ');
            if ((vocativeRe.test(proseText) || oneSidedRenameRe.test(proseText)) && !outsideDialogue.includes(cleanTerm)) {
                return true;
            }
        }
    }

    return false;
}


