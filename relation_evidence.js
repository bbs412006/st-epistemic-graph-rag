// A relationship is the owner's stance. An observed gesture, a quoted opinion
// of a third person or an unrelated fact is never a license to publish a note.
import {splitBalancedSentences} from './graph_primitives.js';
import {findQuoteSpan, normalizeQuoteText} from './quote_match.js';
import {isDisguise} from './character_identity.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const clean = value => normalizeQuoteText(value).replace(/[.!]+$/u, '');
const attitude = /^(?:(?:不再|不太|并不|不|很|非常|更|有点|开始|依然|完全|十分|极为|深深|格外|越发|始终|越来越|逐渐|有所|心存|保持|充满|仍然|仍|重新|更加|心怀|暗中|深感|高度|只能|半信半疑地)?(?:信任|信赖|信得过|警惕|提防|戒备|感激|感谢|敌视|欣赏|尊重|敬重|依赖|怀疑|讨厌|厌恶|喜欢|爱慕|仰慕|敬佩|厌倦|畏惧|害怕|憎恨|反感|疏远|亲近|防备|信服|爱上|认同|相信|担心|关心|疑虑|好奇|好感|在意|友好|冷淡|不满|感恩|钦佩|动心|倾心|迷恋|依恋|厌烦|失望|愧疚|愤怒|警觉|尊敬|崇拜|忌惮|敬畏|信心|恨意|爱|恨)|半信半疑|心生好感|另眼相看|不屑一顾|心存疑虑|心怀感激)$/u;
const prefix = /^(?:(?:现在|依旧|已经|再次|仍然|仍|终于|开始|渐渐|逐渐|更加|有点|更|变得|十分|很|非常|一直|完全|始终|越发|极为|格外|重新|越来越|保持|心存|心怀|心生|充满|表现出|产生了|深感|愈发|依然|决定|愿意|感到|暗中|出奇地|也|从此|因此|于是)){0,4}$/u;
const reject = /[?<>"'“”「」『』]|倘若|如果|即使|假如|假设|要是|或许|似乎|可能|也许|未必|以为|假装|假意|佯装|演戏|装作|据说|听说|据传|传言|传闻|声称|口头|只是说|骗|被迫|开玩笑|否认|梦见|想象|从前|曾经|回忆|原本|过去|当年|其实不|并非|并不是|实际上|只是表面|未曾|压根没|谎称|转述|转告|听闻|转达|要求|希望|猜测|谎言|假话|撒谎|敷衍|反话|复述|威胁/u;
const trust = /^(?:很高|极高|较高|偏高|高|很低|极低|较低|偏低|低|中|中等|一般|有限|不足|尚可|增强|增加|降低|下降|上升|不变|提升|有所下降|有所提升|完全丧失|荡然无存)$/u;

// A generic title or a shared nickname cannot identify either endpoint.
export function relationLabels(graph,id) {
    const npc=graph.npcs.get(id);
    const name=npc?.name;
    const labels=[...new Set([name,id,...(graph.getUniqueAliasesForNpc(id)||[])])]
        .filter(n=>text(n) && graph.resolveNpcId(n)===id && (!graph.isContextualAlias(n) || (n===id && isDisguise(n))));
    if (graph.isProtagonistId?.(id) && !labels.includes('你')) labels.push('你');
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
