import { handoverRefused } from './encounter_action.js';
import {roleNarration} from './role_pov.js';
import { findQuoteSpan, includesQuote, normalizeQuoteText } from './quote_match.js';

// Seeing an envelope is different from reading the message. A quoted
// announcement or an explicitly shared reading still goes through all
// ordinary speaker, timing and evidence checks.
export function privateReading(content,quote) {
    const medium=/(?:读|看|翻|拆|打开)(?:了|到|过|完|开)?(?:这|那|一)?(?:封|条|张)?(?:来信|信件|信纸|信|短信|私信|纸条|邮件|日记|微信)|(?:信中|信上|纸条上|日记里|短信里|邮件中|屏幕上)(?:写着|写道|显示)/u;
    const knowledge=/得知|获悉|知道了|读到|了解到|发现|确认|写着|写道|信中|信上|内容|显示|通知|消息/u;
    if (!medium.test(quote) && !medium.test(content)) return false;
    if (!knowledge.test(content) && !(knowledge.test(quote) && !medium.test(content)))return false;
    return !/一起读|一起看|一同|共同阅读|凑过来|读给|拿给|递给|展示|念出|读出|念给|朗读|宣读|宣告|宣布|告诉|转告|告知|大声|公开|广播|投影/u.test(quote);
}

// A bystander's name may share the reader's sentence. Require evidence
// of reading or receiving the words, not just watching the reader.
export function watchingReader(content,quote,names) {
    if (!privateReading(content,quote))return false;
    let spectator=false;
    for (const n of names) {
        if (!n || !quote.includes(n))continue;
        for (const tail of quote.split(n).slice(1)) {
            if (/^(?:也|随后|亲眼|凑近|偷偷|又|终于|直接|同样|从旁){0,3}(?:读|阅|看清|看懂|听到|听见|看(?:见|到|了)?(?:这封|那封)?信|得知|获悉)/u.test(tail))return false;
            if (/^(?:只|也|就|在旁|默默|静静地?){0,3}(?:站在|坐在|在旁|在场|看着|望着|目送|盯着|注视着?|旁观)/u.test(tail))spectator=true;
        }
    }
    return spectator;
}

const BENIGN_BLOCK_HTML_RE = /<\/?(?:br|p|div|hr|blockquote|h[1-6])\b[^>]*>/giu;
const BENIGN_INLINE_HTML_RE = /<\/?(?:span|font|b|strong|i|em|u|s|del|ins|small|big|sub|sup|ruby|rt|rp)\b[^>]*>/giu;

// Only for model-generated grants. Imports, author edits, and existing knowledge
// keep their own provenance. A rejected observation never invalidates the fact.
const clean = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase()
    .replace(BENIGN_BLOCK_HTML_RE, '\n')
    .replace(BENIGN_INLINE_HTML_RE, '')
    .replace(/\*\*|__|~~|\*|`/gu, '')
    .replace(/[“”「」『』]/gu, '"').replace(/[‘’]/gu, "'").replace(/。/gu, '.')
    .replace(/……|…|\.{3,}/gu, '…').replace(/——|--/gu, '—')
    .replace(/[ \t]+/g, ' ').replace(/ ?([,.!?:;"]) ?/gu, '$1').trim() : '';

const absent = /^(?:已|早就|早已|刚刚|已经|先行|转身|悄悄|暂时|当时)*(?:(?:不|未|没(?:有)?)在(?:场|这里|现场|屋内|房里|附近|$)|缺席|(?:没|未)到场|离场|离席|离开|走远|走了|退场|不知情|毫不知情|一无所知|was absent\b|was not present\b|had (?:already )?left\b)/u;
const denied = /^(?:没(?:有|能)?|未(?:能|曾)?|无法|不曾|不能|并非|并不|不|毫无)(?:能|够|亲眼|亲耳)?(?:看见|看到|看清|听到|听见|听清|听闻|听说|目睹|目击|见到|注意|察觉|发现|知道|得知|获悉|知晓|意识到|认出|读到|猜到|推断出)|^(?:看|听)(?:不见|不到|不清)|^(?:did not|didn't|never|could not|couldn't) (?:see|hear|notice|know|witness|read|learn)\b/u;
const untold = /^(?:没(?:有|能)?|未(?:能|曾)?|无法|不曾|并不|不)(?:告诉|转告|告知|通知|提及|说给|对|向|跟)|^(?:did not|didn't|never) (?:tell|inform)\b/u;
const hypothetical = /(?:如果|假如|倘若|假设|要是|若是|设想|想象|梦见|并非|并不是|\bif |\bimagine )[^,.;!?\n]{0,10}$/u;
const unreal = /^(?:如果|假如|假设|若是?|要是|倘若|假装|佯装|梦见|想象|本以为|差点(?:儿)?|pretended\b|imagined\b|dreamed\b)/u;
const perceived = /(?:看见|看到|看清|见到|瞥见|瞟见|撞见|目击|目睹|察觉|发现|认出|听见|听清|听到|得知|知道|获悉|推断|猜到|推测|\b(?:saw|heard|noticed|learned)\b)/u;
const noInference = /^(?:没(?:有|能)?|未(?:能|曾)?|无法|不曾|不能)(?:推断|推测|猜到|判断|想到|意识到)/u;
const onlyPresence = /^(?:只是|仅仅?|恰好|刚好|也)?(?:在场|在旁|在一旁|站在一旁|在附近|在屋里|在屋内|路过|在场旁观)$/u;
const modifiers = /^(?:也|却|并|竟|都|仍|从|还|尚|完全|根本就?|压根|一直|始终|全程|从头到尾|自始至终|全然|其实|当时|似乎|亲眼|亲耳|虽然)*/u;

const unaware = /^(?:对(?:于)?|关于)[^,.;!?\n]{1,180}(?:一无所知|毫不知情|全然不知|并不知情|毫无察觉|浑然不觉|全不知晓|完全不知道)/u;
const asleep = /^(?:仍在|正(?:在)?|尚在|还在|依旧|已经|已|早已|在[^,.;!?\n]{1,12}?)?(?:熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|睡得正熟)(?!前|之前)/u;
const noObservation = predicate => denied.test(predicate) || unaware.test(predicate);

// Old edges have no original quote. Only quarantine an explicit denial of this
// exact event, never a partial keyword match, ambiguous speaker or later sighting.
export function deniedWitnessInSource(prose, names, content, otherNames = []) {
    const body = clean(prose);
    const topic = clean(content).replace(/[.!?]+$/u, '');
    if (topic.length < 5 || /[.!?\n;]/u.test(topic)) return false;
    const own = names.map(clean).filter(Boolean);
    const others = otherNames.map(clean).filter(n => n && !own.includes(n));
    let found = false;
    for (const paragraph of body.split(/\n\s*\n/u)) {
        let previous = false;
        for (const line of paragraph.split(/[.!?;\n]/u)) {
            if (!line) continue;
            const pos = Math.max(...own.map(n => line.lastIndexOf(n)));
            const subject = own.find(n => pos >= 0 && line.startsWith(n, pos));
            const prefix = line.match(/^(?:趁着?|而|但)?(她|他|对方)/u);
            const start = subject ? pos + subject.length : previous && prefix ? prefix[0].length : -1;
            previous = !!subject && !others.some(n => line.includes(n));
            if (start < 0) continue;
            const tail = line.slice(start).replace(modifiers, '');
            const [first, next = ''] = tail.split(',', 2);
            if (perceived.test(tail) && (!noObservation(first) || perceived.test(next))) return false;
            if (line.includes('"') || hypothetical.test(line.slice(0, start))) continue;
            if ((noObservation(first) && first.includes(topic)) ||
                (asleep.test(first) && next.replace(/悄悄(?:地)?/gu, '').includes(topic))) found = true;
        }
    }
    return found;
}

// Require some common subject matter before treating a denial about a
// different object as a contradiction. The observer's own name is not proof.
function overlaps(text, topic) {
    if (!text || !topic) return false;
    if (text.includes(topic)) return true;
    for (const [word] of topic.matchAll(/[\p{L}\p{N}]{2,}/gu)) {
        if (text.includes(word)) return true;
        if (/\p{Script=Han}/u.test(word)) {
            for (let i = word.length > 2 ? 1 : 0; i + 1 < word.length; i++) {
                if (text.includes(word.slice(i, i + 2))) return true;
            }
        }
    }
    return false;
}

// Sharing a noun (the envelope) proves neither its contents nor who hid
// them. Compare the proposition within the observer's own perceptual scope.
const concealed = /藏进|藏入|暗藏|内藏|藏好|藏起|藏到|藏在|藏着|藏有|锁进|封入|塞进|塞入|装有|装着|内有|里面有|里有|暗格|暗袋|暗中|偷偷|悄悄|真实身份|化名|假名|内心|动机|故意骗|密令|密码|暗号|秘密|隐私|隐情|私密|\b(?:hid|hidden|secret|password|concealed)\b/iu;
const observation = /亲眼看见|亲眼看到|看见|看到|看清|瞧见|望见|瞥见|瞟见|撞见|目击|目睹|见到|注意到|察觉|发现|认出|听见|听清|听到|读到|读出|读完|翻阅|查明|\b(?:saw|witnessed|noticed|observed|heard|read|discovered)\b/u;
const uncertainObservation = /怀疑|猜|认为|以为|据说|听说|传言|传闻|仿佛|似乎|好像|可能|假装|假设|设想|想象|梦见|如果|假如|倘若|并非|声称|据称|并未|否认|不曾|未曾|没有|不知|不会|无法|没能|没看|没听|未看|未听|看不|听不|\b(?:if|not|never|pretend\w*|thought|perhaps|maybe)\b/u;
const reported = /说|声称|宣称|转述|声言|提到|提起|告诉|转告|据称|\b(?:said|say|told)\b/u;
const containing = /^([^,.;!?]{2,28}?)(?:里面|里|内|中)(?:装着|装有|藏着|藏有|放着|有|是)([^,.;!?]{2,50})$/u;
const opening = /(?:打开|拆开|翻开|拉开|揭开)/u;
const delegated = /让|请|叫|命令|托|帮忙|想要|准备|打算|未(?:能|曾)?|没|并不|不肯|拒绝/u;
const sameItem = (seen, item) => seen === item || seen.replace(/^一[个张枚把本条封只份]/u, '') === item;
const contents = /^(?:里面|里头|其中|内)(?:装的|装着的|装着|装有|放的|放着|有|竟)?(?:是)?/u;
const hiddenAction = /^([^,.;!?"\n]{1,20}?)(?:把|将)([^,.;!?"\n]{2,30}?)(?:藏进|藏入|塞入|封入|塞进)了?([^,.;!?"\n]{2,30})$/u;

// Keep names, colours, numbers, negations and attribution intact.
function proposition(text) {
    return text.replace(/\s+/gu, '').replace(/[.!]+$/u, '')
        .replace(/(藏进|藏入|藏起|塞入|塞进|打开|拆开|发现|看到|看见)了/gu, '$1')
        .replace(/藏入/gu, '藏进').replace(/将(?=[^,.;!?]{1,40}(?:藏进|塞入|塞进))/gu,'把');
}

// Opening a container can establish the item, never the earlier action.
function provesContent(prefix, seen, target) {
    const parts = containing.exec(target);
    if (!parts) return false;
    const [, container, item] = parts;
    const visible = containing.exec(seen);
    if (visible) return visible[1] === container && sameItem(visible[2], item);
    return opening.test(prefix) && !uncertainObservation.test(prefix) && !delegated.test(prefix) &&
        prefix.endsWith(container) && contents.test(seen) && sameItem(seen.replace(contents, ''), item);
}

const NEG_POLARITY_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无)/gu;
function seenCoversTarget(seen, target) {
    if (!seen || !target || uncertainObservation.test(seen)) return false;
    const seenNeg = (seen.match(NEG_POLARITY_RE) || []).length;
    const targetNeg = (target.match(NEG_POLARITY_RE) || []).length;
    if (seenNeg !== targetNeg) return false;
    const hiding = hiddenAction.exec(target);
    if (hiding) {
        const [, actor, item, container] = hiding;
        if (!seen.includes(actor) || !/[藏塞锁封]/u.test(seen)) return false;
        for (const part of [item, container]) {
            const core = part.replace(/^一[个张枚把本条封只份]|的/gu, '');
            if (core.length >= 2 && !seen.includes(core)) {
                for (let i = 0; i + 2 <= core.length; i++) {
                    if (!seen.includes(core.slice(i, i + 2))) return false;
                }
            }
        }
    }
    const stripped = target.replace(/[的了着过把将在给进到里中内,.;!?"']/gu, ' ');
    let units = 0;
    for (const [run] of stripped.matchAll(/[\p{L}\p{N}_-]+/gu)) {
        if (!run) continue;
        if (/\p{Script=Han}/u.test(run)) {
            if (run.length === 1) continue;
            if (run.length === 2) {
                if (!seen.includes(run)) return false;
                units++;
            } else {
                for (let i = 0; i + 2 <= run.length; i++) {
                    if (!seen.includes(run.slice(i, i + 2))) return false;
                    units++;
                }
            }
        } else if (run.length >= 2) {
            if (!seen.includes(run)) return false;
            units++;
        }
    }
    return units >= 2;
}

function witnessed(prose, names, content, others) {
    const target = proposition(content);
    if (!target) return false;
    const narrative = prose.replace(/"[^"]*(?:"|$)/gu, '…');
    for (const sentence of narrative.split(/[.!?;\n]/u)) {
        for (const name of names) {
            if (!name) continue;
            for (let i = sentence.indexOf(name); i >= 0; i = sentence.indexOf(name, i + name.length)) {
                if (name === '你' && sentence[i + 1] === '们') continue;
                if (name === 'you' && (/[\p{L}\p{N}_]/u.test(sentence[i - 1] || '') || /[\p{L}\p{N}_]/u.test(sentence[i + 3] || ''))) continue;
                const before = sentence.slice(Math.max(0, i - 80), i).split(',').at(-1);
                if (uncertainObservation.test(before) || reported.test(before) || observation.test(before)) continue;
                const clauses = sentence.slice(i + name.length, i + name.length + 1800).trimStart().split(',', 3);
                const [first, next = ''] = clauses;
                if (opening.test(first) && contents.test(next) && !others.some(n => first.includes(n)) &&
                    provesContent(proposition(first), proposition(next), target)) return true;
                for (let k = 0; k < Math.min(clauses.length, 2); k++) {
                    // The first clause may describe opening an object, or
                    // an unrelated failed observation followed by 但.
                    if (k && !/^(?:却|但|又|后来|随后|亲眼|亲耳|看见|看到|发现|认出|听到|读到)/u.test(clauses[k])) break;
                    const clause = clauses[k];
                    const sense = observation.exec(clause);
                    if (!sense) continue;
                    const prefix = clause.slice(0, sense.index);
                    if (uncertainObservation.test(prefix) || others.some(n => prefix.includes(n))) continue;
                    const seen = proposition(clause.slice(sense.index + sense[0].length).replace(/^了/u,''));
                    if (!seen || reported.test(seen)) continue;
                    if (seen === target || seenCoversTarget(seen, target)) return true;
                    if (uncertainObservation.test(seen)) continue;
                    if (provesContent(proposition(k ? clauses[0] : prefix), seen, target)) return true;
                    // A fact may itself name the observer. Do not include
                    // a narrator's subsequent clause in what they saw.
                    const own = proposition(name + clause);
                    if (!k && (target === own || (/^(?:认出|看清|发现)/u.test(clauses[1]) &&
                        target === own + ',' + proposition(clauses[1]) && !uncertainObservation.test(clauses[1])))) return true;
                }
            }
        }
    }
    return false;
}

// Old edges do not preserve their quote. Correct only an unambiguous
// container-only observation on a selected, verbatim hiding event. Further
// sightings or other possible evidence leave the older account untouched.
export function surfaceWitnessInSource(prose, names, content) {
    const target = clean(content).replace(/[.!]$/u, '');
    const parts = hiddenAction.exec(target);
    if (!parts) return false;
    const [, actor, item, container] = parts;
    const own = names.map(clean).filter(Boolean);
    const body = clean(prose);
    if (own.some(n => target.includes(n)) || /["?]|他|她|对方|转告|告诉|听说|得知|发现|原来|打开|拆开|揭开/u.test(body)) return false;
    const lines = body.split(/[.!;\n]/u).map(s => s.trim()).filter(Boolean);
    const observations = lines.filter(s => own.some(n => s.includes(n)));
    if (observations.length !== 1 || !lines.includes(target)) return false;
    const s = observations[0];
    if (!s.endsWith(container) || s.includes(actor) || s.includes(item)) return false;
    return own.some(n => s.startsWith(n) && /^(?:只|仅|只是|仅仅|亲眼)?(?:看见|看到|瞧见|望见)了?(?:[^,.;!?"\n]{1,12}?(?:有|放着|摆着|搁着))?(?:一?个|一?只|一?封)?$/u.test(
        s.slice(n.length, -container.length)));
}

function contradiction(body, start, quote, names, topic, { speaker = false, type, heard = '' }) {
    // Look at the actual clause boundaries, even if the excerpt starts just
    // after “如果” or omits the end of a question.
    const wordsAt = heard ? body.indexOf(heard, start) : -1;
    let end = quote ? start + quote.length : body.length;
    if (quote && !/[.!?\n;]$/u.test(quote)) {
        // “沈星对陆离说了地址，但陆离没有听清。” The speaker's part
        // alone cannot prove receipt. Stay within this sentence.
        end += body.slice(end, end + 120).split(/[.!?\n;]/u, 1)[0].length;
    }
    for (const name of names) {
        for (let pos = body.indexOf(name, start); pos >= 0 && pos < end; pos = body.indexOf(name, pos + name.length)) {
            if (name === '你' && body[pos + 1] === '们') continue;
            if (name === 'you' && (/[\p{L}\p{N}_]/u.test(body[pos - 1] || '') || /[\p{L}\p{N}_]/u.test(body[pos + 3] || ''))) continue;
            if (wordsAt >= 0 && pos >= wordsAt && pos < wordsAt + heard.length) continue;
            const before = body.slice(Math.max(0, pos - 60), pos);
            const tail = body.slice(pos + name.length, pos + name.length + 240).trimStart();
            const [first, next = ''] = tail.split(/[,.!?\n;]/u, 2);
            const predicate = first.replace(modifiers, '');
            const unconscious = !speaker && type !== 'INFERRED' && asleep.test(predicate);
            const away = !speaker && type !== 'INFERRED' && absent.test(predicate) &&
                !/^(?:已|早已|刚刚|已经)?(?:离开|离场|退场)[^,.;!?]{0,12}前/u.test(predicate);
            const conditional = hypothetical.test(before) || unreal.test(predicate);
            const negative = speaker ? untold.test(predicate) : type === 'INFERRED' ? noInference.test(predicate) : noObservation(predicate) || unconscious;
            const act = type === 'ACTOR' && predicate.match(/^(?:没有|并未|未曾|没|未|不曾)(.{2,})$/u);
            if (act && topic.includes(act[1]) && !topic.includes(predicate)) return true;
            const question = tail[first.length] === '?' && perceived.test(predicate);
            if (!away && !conditional && !negative && !question) {
                // “陆离站在门外，没听见……” omits the same subject in
                // the following clause. Never transfer another name's denial.
                const omitted = next.replace(modifiers, '');
                if (!speaker && type !== 'INFERRED' && tail[first.length] === ',' &&
                    noObservation(omitted) && overlaps(omitted, topic)) return true;
                if (type === 'ACTOR' && tail[first.length] === ',') {
                    const nextAct = next.replace(/^(?:最终|最后|终究|还是|始终|依然|仍然|也|却|并|竟|都|仍|根本就?|压根|其实|当时)*/u, '')
                        .match(/^(?:没有|并未|未曾|没|未|不曾)(.{2,})$/u);
                    if (nextAct && topic.includes(nextAct[1]) && !topic.includes(nextAct[0])) return true;
                }
                continue;
            }
            // “甲没听清前半句，但听到了乙说的地址。” The later receipt
            // establishes only the words or detail actually perceived.
            const continuation = next.replace(/^(?:但|却|可|又|后来|亲眼|亲耳|终于|还是|也|他|她|竟|才)*/u, '');
            if ((!quote || quote.includes(next)) && overlaps(next, topic) &&
                (next.includes(name) || perceived.exec(continuation)?.index === 0) &&
                perceived.test(next) && !denied.test(continuation.replace(name, ''))) continue;
            // Leaving is an action the character can experience. A character
            // leaving after an observation does not disprove the observation.
            if (away && type === 'ACTOR' && overlaps(predicate, topic)) continue;
            if (away && /(?:看见|听见|发现|察觉|看到|目睹)/u.test(before) && overlaps(before, topic)) continue;
            const vague = /(?:(?:看|听)不?[清见到]|目睹|知道|察觉|注意到|发现|得知)(?:了|这一幕|这件事|此事|任何事|这一切)?$/u.test(predicate);
            if ((unconscious && (overlaps(next, topic) || quote)) || overlaps(first, topic) || ((vague || conditional || away || speaker) && overlaps(next, topic)) ||
                (away && overlaps(tail, topic)) || ((vague || away) && overlaps(before, topic)) ||
                (quote && (vague || away || conditional || question || speaker))) return true;
        }
    }
    return false;
}

const PROTAG_TOKENS = new Set(['user', '{{user}}', '{user}', '主角', '玩家']);
const protagSecondPerson = (slice) => {
    const out = [];
    if (/你(?!们)/u.test(slice)) out.push('你');
    if (/\byou\b/i.test(slice)) out.push('you');
    return out;
};
const speakerFirstPerson = (slice) => {
    const out = [];
    if (/我(?!们)/u.test(slice)) out.push('我');
    if (/\bi\b/i.test(slice)) out.push('i');
    return out;
};
const indexOfRef = (text, ref) => {
    if (ref === '你') return text.search(/你(?!们)/u);
    if (ref === 'you') return text.search(/\byou\b/i);
    if (ref === '我') return text.search(/我(?!们)/u);
    if (ref === 'i') return text.search(/\bi\b/i);
    return text.indexOf(ref);
};

const TITLE_SUFFIX_RE = /[人者师员生长官手客鬼神王皇帝公爷婆娘姐妹哥弟叔伯姨姑妈爸父母夫妻兵卫警医护童仆佣奴徒匠家主头仔佬汉妇男女老少总董秘导编记商贩贼匪盗魔妖灵兽怪物厅号队组部局会派宗门阁楼馆店铺堂院社帮团军]$/u;
const GIVEN_NAME_STOPWORDS = new Set([
    '先生', '小姐', '女士', '大人', '殿下', '陛下', '老板', '经理', '队长', '主管',
    '主任', '老师', '医生', '同学', '朋友', '同事', '陌生', '神秘', '黑衣', '白衣',
    '灰衣', '蒙面', '男子', '女子', '男人', '女人', '少女', '少年', '女孩', '男孩',
    '老人', '青年', '中年', '身影', '声音', '对方', '自己', '众人', '大家', '旁白'
]);

export function uniqueChineseGivenName(fullName, otherNames = [], isContextual = null) {
    const trimmed = String(fullName || '').trim();
    if (!/^[\p{Script=Han}]{3,4}$/u.test(trimmed)) return '';
    if (TITLE_SUFFIX_RE.test(trimmed)) return '';
    const given = trimmed.slice(-2);
    if (GIVEN_NAME_STOPWORDS.has(given) || isContextual?.(given)) return '';
    const givenLower = given.toLowerCase();
    const selfLower = trimmed.toLowerCase();
    for (const raw of otherNames || []) {
        const other = String(raw || '').trim().toLowerCase();
        if (!other || other === selfLower) continue;
        if (other === givenLower || other.includes(givenLower)) return '';
    }
    return given;
}

const projectLettersDigits = (text) => {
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
    return { norm, starts, ends };
};

const SOLO_OR_PRIVATE_RE = /独自|一个人|私下|暗自|心想|内心|暗想|心中|心里|悄悄|偷偷|背着|瞒着|避开|私密|秘密|密谋|只身|单独|趁着?|趁人不备/u;
const CO_PRESENT_BREAK_RE = /次日|翌日|第二天|几天后|数日后|与此同时|另一边|镜头一转|另一处|转场|---|离开|离场|离席|走出|出门|走远|退场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|反锁|门外|隔壁|独自|分别后|分开后|各自回/u;
// The end-of-turn roster is not an attendance record for an earlier
// announcement. Require a physical action before it, outside quoted speech.
const physicalPresence = /^(?:也|还|就|已|已经|正|正在|一直|仍|仍然|始终|默默|静静地?|安静地?|一起|并肩|刚刚|早已)*(?:坐在|坐到|站在|站到|靠在|靠着|倚在|倚着|蹲在|围坐|在座|入座|落座|就座|走进|走入|进入|赶到|抵达|到场|留在|推门|出席|参加|正在听|侧耳|抬头|望向|看向|望着|看着|听着|盯着|在.{1,18}(?:坐着|站着|看着|翻着|等待|等候|听讲|旁听|发言))/u;
// A named participant can already be taking part in the scene without
// sitting down or entering it. Require an affirmative, physical action.
const localAction = /^(?:(?:在|从|当着)[^,.;!?"\n]{1,16}?(?:前|旁|边|里|中|上|面|处|下|内))?(?:也|还|正(?:在)?|已(?:经)?|亲手|亲自|当场|随即|随后|接着|顺手|慢慢|缓缓|伸手|轻轻|低头|抬手|弯腰|俯身|转身|默默|笑着|一边|一把|刚刚|又){0,5}(?:点了?点头|摇了?摇头|点头|摇头|抬起|端起|拿起|捡起|拾起|递给|递出|接过|接住|收起|收下|放下|合上|翻开|翻了翻|翻看|推开|打开|拉开|关上|抽出|取出|拿出|掏出|签下|签收|签署|写下|握住|握紧|拍了拍|拦住|走到|走上|走近|走向|走了过来|停下|停在|转过身|回过头|系好|解开|侧过身|举起|举着|挽着|靠近|拉住|敲了敲|端着|翻着|捏着|抱着|指着|伸出|伸手|弯腰|低下头|(?:把|将)[^,.;!?"\n]{1,24}?(?:拿|捡|递|接|收|交|放|合|摊|翻|握|推|拉|打开|关上))/u;
const remoteContext = /电话|听筒|短信|屏幕|视频|通话|微信|传音|邮件|远程|隔着|另一端|另一头/u;
const nonEvent = /不曾|没(?:有|能)?|尚未|并未|不肯|拒绝|差点|险些|未能|无法|决定要|准备|将要|将会|希望|以为|曾经|从前|回忆|记得|想起|梦见|想象|假装|假如|假设|如果|据说|听说|提到|或许|也许|可能|打算|计划|命令|要求|试图|[?]/u;
const continuity = /^(?:随后|接着|紧接着|随即|继而|然后|旋即|又|再|顺手|趁势|说完|说罢|做完这些|转身|低头|抬手|伸手|俯身|弯腰|便|就)[, ]*/u;

// A card's first-person narrator is normally the card character. Only
// an explicit, local POV heading can change that interpretation. Dialogue
// does not declare the narrator, and a later section cannot rebind it.
function viewpointAt(narration,offset) {
    const context=narration.slice(Math.max(0,offset-1400),offset);
    const heading=/(?:^|[\n:>])\s*(?:【|\[|#{1,5}\s*)(?:视角[:：]\s*([\p{L}·]{2,32})|([\p{L}·]{2,32})视角)(?:】|\]|(?=\s|$))/gu;
    const label=[...context.matchAll(heading)].at(-1);
    if (!label || /(?:^|\n)\s*(?:【|\[|#{1,5})|镜头一转|转场|另一边|与此同时/u.test(context.slice(label.index+label[0].length))) return '';
    return label[1] || label[2] || '';
}
const perceptionBlocked = /(?:没(?:有|能)?|未(?:曾|能)?|无法|不能|不曾|并未|并不)(?:能|够|亲眼|亲耳)?(?:听|看|目睹|察觉|注意|得知|知道)|[听看](?:不见|不到|不清)|隔音|降噪耳机|捂住.{0,3}耳|塞着耳塞|毫不知情|浑然不觉|毫无察觉|睡得正熟/u;

// Old automatic edges have no excerpt. Revoke only an unambiguous match:
// a single literal announcement, one named listener, and an explicit
// statement that they arrived too late or could not hear that announcement.
export function contradictedAnnouncement(prose,names,content) {
    if (!/才|听不见|没听|没有听|未听/.test(prose)) return false;
    const body=clean(prose), topic=clean(content);
    const matches=[...body.matchAll(/(?:宣布|通知|喊道|说道|说):?"([^"\n]{6,140})"/gu)]
        .filter(m=>topic.includes(m[1].replace(/[.!?]$/u,'')));
    if (matches.length!==1) return false;
    const hit=matches[0], after=hit.index+hit[0].length;
    const narration=body.replace(/"[^"]*(?:"|$)/gu,m=>' '.repeat(m.length));
    const refs=[...new Set(names.map(clean).filter(n=>n.length>=2))];
    const positions=new Set();
    for (const name of refs) {
        const at=narration.indexOf(name);
        if (at<0) continue;
        if (at!==narration.lastIndexOf(name)) return false;
        positions.add(at+name.length);
    }
    if (positions.size!==1) return false;
    const [end]=positions;
    if (end>=after && end-after<=80) {
        const tail=narration.slice(end,end+75).split(/[.!?;\n]/u)[0];
        return /^(?:这时|随后|在散会后|直到.{1,12})?才(?:第一次)?(?:走进|抵达|赶到|到达|进场|到场|回到|返回)/u.test(tail)
            && /(?:第一|散会后|没听到|没有听见|没听见|未听到|未听见)/u.test(tail);
    }
    if (end>=hit.index || hit.index-end>100) return false;
    const before=narration.slice(end,hit.index);
    return /(?:降噪耳机|捂住.{0,3}耳|塞着耳塞)[^.!?;\n]{0,28}(?:听不见|听不到)/u.test(before)
        && !/摘下|取下|松开|后来|随后|听见|听到/u.test(before);
}

// One verifier per filtered scene/source. Never use approximate n-gram quote
// matching here: losing a single 没 can reverse the entire observation.
export function npcGrantVerifier(prose, graph = null, knownRoster = [], options = {}) {
    // Raw greetings can still contain the unexpanded ST persona macro.
    // Normalize the matching view only; speech remains masked below.
    const view = s=>clean(s).replace(/\{\{\s*user\s*\}\}|\{\s*user\s*\}|您(?!们)/gu,'你');
    const body = view(prose);
    const opts = options && typeof options === 'object' ? options : {};
    const narrator=graph?.npcs?.get(opts.personaId || graph.activePersonaId);
    const playerNames=[narrator?.name,narrator?.id,...(narrator?.aliases || [])].filter(Boolean).map(clean);
    const rivals=[...knownRoster||[],...(opts.narrationPov==='third' && graph?.npcs ? graph.npcs.keys():[])]
        .filter(n=>typeof n==='string').map(clean);
    const narrativeBody=roleNarration(body,opts.narrationPov,playerNames,rivals);
    const speakerNpcClean = clean(opts.speakerNpc || '');
    const extraAliasesMap = opts.extraAliases instanceof Map ? opts.extraAliases : null;
    const activeRosterRaw = Array.isArray(opts.presentRoster) ? opts.presentRoster : knownRoster;
    const ELLIPSIS_UNSAFE_GAP_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|拒绝|如果|假如|假设|要是|若是|假装|梦见|想象|本以为|以为|怀疑|听说|据说|传言|传闻|离开|离场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|\b(?:not|never|didn't|did not|couldn't|if|pretend\w*|imagined|dreamed)\b)/iu;
    let bodyLDProj = null;
    const getBodyLD = () => (bodyLDProj ??= projectLettersDigits(body));
    const findPunctFlexibleSpan = (rawQuote, minOffset = 0, maxOffset = body.length) => {
        const qProj = projectLettersDigits(rawQuote);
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
                    return { start, end, exact: false, matched };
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
                // Always expand to the literal prose span so any elided negation/denial
                // in the middle is exposed to downstream contradiction and witness checks.
                return { start: firstStart, end: cursor, exact: false, matched: body.slice(firstStart, cursor) };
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
        // Fallback for comma/semicolon-separated clause quotes where the model
        // omitted a harmless middle descriptive clause without writing "……".
        const clauses = rawQuote.split(/[,;]/u).map(s => s.trim()).filter(Boolean);
        if (clauses.length >= 2 && clauses.length <= 3 && clauses.every(s => s.length >= 4 && /[\p{L}\p{N}]/u.test(s))) {
            const hit = findSequentialSpan(clauses, 160, 10);
            if (hit) return hit;
        }
        // Fallback for model-condensed "Speaker: spoken quote" excerpts
        // (e.g. "陈墨：明天两点开会" for "陈墨推门进来：“明天两点开会”").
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
    const allKnownPeopleNames = () => {
        const out = [];
        if (graph?.npcs?.size) {
            for (const [id, npc] of graph.npcs) {
                if (id) out.push(id);
                if (npc?.name) out.push(npc.name);
                for (const al of npc?.aliases || []) if (al) out.push(al);
            }
        }
        if (Array.isArray(knownRoster)) {
            for (const r of knownRoster) if (r) out.push(r);
        }
        return out;
    };
    const people = new Map();
    const namesFor = (raw, known) => {
        if (people.has(raw)) return people.get(raw);
        const id = graph?.resolveNpcId?.(raw);
        const npc = known || graph?.npcs?.get(id);
        const aliases = [npc?.name, ...(npc?.aliases || [])].filter(n => n && (!graph || graph.resolveNpcId?.(n) === id));
        const extraAl = extraAliasesMap ? [
            ...(extraAliasesMap.get(id) || []),
            ...(extraAliasesMap.get(raw) || []),
            ...(npc?.name ? (extraAliasesMap.get(npc.name) || []) : [])
        ] : [];
        const rawClean = clean(raw);
        const includeRaw = rawClean && !(id && id !== raw && PROTAG_TOKENS.has(rawClean));
        const baseName = String(npc?.name || raw || '').trim();
        const primary = baseName.split(/[·•・\s]+/)[0];
        const includePrimary = primary && primary.length >= 2 && primary !== baseName &&
            !PROTAG_TOKENS.has(clean(primary)) && !graph?.isContextualAlias?.(primary);
        const given = uniqueChineseGivenName(baseName, allKnownPeopleNames(), n => graph?.isContextualAlias?.(n));
        const names = [...new Set([
            includeRaw ? raw : '',
            id,
            ...aliases,
            ...extraAl,
            includePrimary ? primary : '',
            given
        ].map(clean).filter(Boolean))];
        people.set(raw, names);
        return names;
    };
    const otherNamesFor = (names) => {
        const own = new Set(names);
        const out = new Set();
        const add = (raw) => {
            const c = clean(raw);
            if (!c || c.length < 2 || PROTAG_TOKENS.has(c)) return;
            const resolved = graph?.resolveNpcId?.(raw);
            if (resolved && own.has(clean(resolved))) return;
            if (!own.has(c) && !names.some(n => n.includes(c))) out.add(c);
        };
        if (graph?.npcs?.size) {
            for (const [id, npc] of graph.npcs) {
                add(id);
                add(npc?.name);
                for (const al of npc?.aliases || []) add(al);
            }
        }
        if (Array.isArray(knownRoster)) {
            for (const r of knownRoster) add(r);
        }
        return [...out];
    };
    const isInActiveRoster = (rawNpc, ownerId, names) => {
        if (!Array.isArray(activeRosterRaw) || !activeRosterRaw.length) return false;
        const ownSet = new Set([...names, clean(rawNpc), clean(ownerId)].filter(Boolean));
        for (const r of activeRosterRaw) {
            const rc = clean(r);
            if (rc && ownSet.has(rc)) return true;
            const rId = graph?.resolveNpcId?.(r);
            if (rId && ownSet.has(clean(rId))) return true;
        }
        return false;
    };
    const resolvePronounAntecedent = (quote, start, names, type) => {
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        const pronMatch = /(?:她|他|对方)/u.exec(quote);
        if (!pronMatch) return null;
        const otherNames = otherNamesFor(names);
        const beforePronInQuote = quote.slice(0, pronMatch.index);
        if (otherNames.some(other => beforePronInQuote.includes(other))) return null;
        if (/(?:趁着?|瞒着|背着|避开|绕过|躲着|为了不让|没有让|没让|没有告诉|没告诉|不让|以为)$/u.test(body.slice(Math.max(0, start + pronMatch.index - 8), start + pronMatch.index))) return null;
        const pronounNames = ['她', '他', '对方'].filter(p => quote.includes(p));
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
            const lead=sliceText.slice(0,lastStart).split(/[.!?;\n]/u).pop();
            if (/(?:与|和|同|、|及|跟|带着|抱着|牵着|扶着)$/u.test(lead) && otherNames.some(n=>lead.includes(n))) return null;
            const between = sliceText.slice(lastEnd);
            if (otherNames.some(other => between.includes(other))) return null;
            if (crossPara) {
                if (/次日|翌日|第二天|几天后|数日后|与此同时|另一边|镜头一转|另一处|---/u.test(between)) return null;
                if (/离开|离场|走远|退场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识/u.test(between)) return null;
            }
            return { contextStart: winStart + sliceOffset + lastStart, pronounNames };
        };
        // 1. Prefer same paragraph (up to 600 chars back).
        const sameParaWin = Math.max(0, start - 600);
        const beforeSame = body.slice(sameParaWin, start);
        const paraBreak = beforeSame.lastIndexOf('\n\n');
        const sliceOffset = paraBreak >= 0 ? paraBreak + 2 : 0;
        const sameParaHit = findInSlice(sameParaWin, sliceOffset, beforeSame.slice(sliceOffset), false);
        if (sameParaHit) return sameParaHit;
        // 2. Fallback across paragraph breaks (up to 1000 chars back) only when
        //    no other character, scene/time skip, or departure/sleep intervened.
        if (paraBreak >= 0 || start > 600) {
            const wideWin = Math.max(0, start - 1000);
            const wideBefore = body.slice(wideWin, start);
            return findInSlice(wideWin, 0, wideBefore, true);
        }
        return null;
    };
    const resolveSameSentenceSubject = (quote, start, names, type, fact, isProtag = false, isCardSpeaker = false) => {
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        if (!quote || /^(?:我|你|i\b|you\b)/iu.test(quote)) return null;
        const beforeBody = body.slice(0, start);
        if ((beforeBody.match(/"/g)?.length || 0) % 2) return null;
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
        let lastStart = -1;
        let lastEnd = -1;
        let matchedSecondPerson = '';
        let matchedFirstPerson = '';
        for (const n of names) {
            if (!n) continue;
            const pos = sameSentBefore.lastIndexOf(n);
            if (pos > lastStart) {
                lastStart = pos;
                lastEnd = pos + n.length;
                matchedSecondPerson = '';
                matchedFirstPerson = '';
            }
        }
        if (isProtag) {
            const narrBefore = narrativeBody.slice(sentStart, start);
            for (const m of narrBefore.matchAll(/你(?!们)|\byou\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedSecondPerson = m[0].toLowerCase();
                    matchedFirstPerson = '';
                }
            }
        }
        if (isCardSpeaker) {
            const narrBefore = narrativeBody.slice(sentStart, start);
            for (const m of narrBefore.matchAll(/我(?!们)|\bi\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedFirstPerson = m[0].toLowerCase();
                    matchedSecondPerson = '';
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
            pronounNames: matchedSecondPerson ? [...names, matchedSecondPerson] : (matchedFirstPerson ? [...names, matchedFirstPerson] : names),
            sameSentence: true,
            ...(matchedSecondPerson ? { secondPerson: true, secondPersonRefs: [matchedSecondPerson] } : {}),
            ...(matchedFirstPerson ? { firstPerson: true, firstPersonRefs: [matchedFirstPerson] } : {}),
            expandedQuote: body.slice(contextStart, start + quote.length)
        };
    };
    // An omitted subject is recoverable only for a unique, connected action
    // in the same paragraph. Never step across another speaker, a request,
    // a negative condition, a scene break or a private action.
    const continuedActor = (quote,start,names,type,fact,isProtag,isCardSpeaker) => {
        if (type!=='ACTOR' || !quote || fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length ||
            concealed.test(fact?.content) || SOLO_OR_PRIVATE_RE.test(quote) || body.indexOf(quote)!==body.lastIndexOf(quote)) return null;
        const left=body.slice(Math.max(0,start-200),start);
        const match=left.match(/(?:^|[.!?;\n])([^.!?;\n"]{2,90})[.!;]\s*([^.!?;\n"]{0,22})$/u);
        if (!match || match[0].trim().includes('\n')) return null;
        const previous=match[1].trim(), next=(match[2]+quote).trim();
        const forms=[...names,...(isProtag?['你']:[]),...(isCardSpeaker?['我']:[])];
        const subject=forms.find(n=>previous.startsWith(n) && !previous.startsWith(n+'们'));
        if (!subject || !continuity.test(next) || !localAction.test(next.replace(continuity,'')) ||
            !(localAction.test(previous.slice(subject.length)) || physicalPresence.test(previous.slice(subject.length)))) return null;
        const passage=previous+'.'+next;
        if (nonEvent.test(passage) || CO_PRESENT_BREAK_RE.test(passage) || perceptionBlocked.test(passage) ||
            remoteContext.test(passage) || /["他她它]|对方|别人|两人|双方|大家|众人/u.test(passage) ||
            (!isProtag && passage.includes('你')) || (!isCardSpeaker && passage.includes('我')) ||
            otherNamesFor(forms).some(n=>passage.includes(n)) ||
            !overlaps(quote,clean(fact?.content))) return null;
        const contextStart=start-left.length+left.lastIndexOf(previous);
        if (!narrativeBody.startsWith(subject,contextStart)) return null;
        return {sameSentence:true,contextStart,pronounNames:forms,expandedQuote:body.slice(contextStart,start+quote.length)};
    };
    // Public, non-concealed scene events (spoken dialogue / open actions) witnessed
    // by a verified co-present participant whose physical presence is anchored in the
    // same unbroken scene without any denial, departure, sleep, or scene switch.
    const resolveCoPresentWitness = (quote, start, names, rawNpc, ownerId, isProtag, isCardSpeaker, type, fact,deny) => {
        if (type !== 'WITNESS' || !quote) return null;
        if (!isInActiveRoster(rawNpc, ownerId, names)) return deny('引文未包含获知者，且不在本场名单中');
        const content = clean(fact?.content);
        if (!content) return deny('目击授权缺少可核对的事实内容');
        if (privateReading(content,quote))return deny('同场只能看到阅读动作，不能证明读到具体内容');
        if (fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length)
            return deny('秘密、隐蔽或需专长的事实不能仅凭同场授予');
        if (concealed.test(content) || SOLO_OR_PRIVATE_RE.test(content) || SOLO_OR_PRIVATE_RE.test(quote))
            return deny('隐瞒、独处或私下行为缺少直接目击证据');
        let topicCheck = content;
        for (const n of names) topicCheck = topicCheck.replaceAll(n, ' ');
        topicCheck = topicCheck.replace(/[.,;!?"]/gu, ' ').trim();
        if (!overlaps(quote, topicCheck || content)) return deny('同场引文未覆盖该事实的内容');
        const preClause = body.slice(Math.max(0, start - 60), start).split(/[.!?;\n]/u).pop() || '';
        if (hypothetical.test(preClause) || /(?:回忆|梦里|梦见|听说|据说|传闻|传言|想象|假设|如果|假如|假装|谎称)/u.test(preClause))
            return deny('引文处于回忆、假设或转述语境，不能证明现场目击');
        // Never use a later arrival or a mere mention (including a name in
        // dialogue) as the anchor. A new arrival can support subsequent events.
        const winStart = Math.max(0, start - 1400);
        const winEnd = start;
        const candidates = [];
        const pushCandidate = (absPos, len, kind) => {
            if (absPos < 0) return;
            // Skip bare "Name:" speaker header prefix unless this is the speaking card character.
            if (absPos === 0 && body[len] === ':' && !isCardSpeaker) return;
            const beforeAnchor = narrativeBody.slice(Math.max(0, absPos - 64), absPos).split(/[.!?;\n,]/u).pop().trim();
            if (hypothetical.test(beforeAnchor) || /听说|据说|以为|梦见|提到|说起|提起|想到|想起|转述|希望|邀请|要求|让|通知|告诉/u.test(beforeAnchor)) return;
            const anchorPred = narrativeBody.slice(absPos + len, start).split(/[,.!?\n;]/u)[0].trim();
            if (onlyPresence.test(anchorPred)) return;
            if (!physicalPresence.test(anchorPred)) {
                if (!localAction.test(anchorPred) || nonEvent.test(beforeAnchor+anchorPred) ||
                    /(?:对着?|向|朝着?|叫|请|命令|提起|等着|跟着|看见|看着|望着|以为|如果|听说|的)$/u.test(beforeAnchor) ||
                    remoteContext.test(beforeAnchor+narrativeBody.slice(absPos,start))) return;
            }
            candidates.push({ pos: absPos, len, kind, dist: absPos <= start ? (start - (absPos + len)) : (absPos - (start + quote.length)) });
        };
        const sliceBody = narrativeBody.slice(winStart, winEnd);
        for (const n of names) {
            if (!n) continue;
            for (let idx = sliceBody.indexOf(n); idx >= 0; idx = sliceBody.indexOf(n, idx + n.length)) {
                pushCandidate(winStart + idx, n.length, 'name');
            }
        }
        const sliceNarr = narrativeBody.slice(winStart, winEnd);
        if (isProtag) {
            for (const m of sliceNarr.matchAll(/你(?!们)|\byou\b/giu)) {
                pushCandidate(winStart + m.index, m[0].length, 'secondPerson');
            }
        }
        if (isCardSpeaker) {
            for (const m of sliceNarr.matchAll(/我(?!们)|\bi\b/giu)) {
                pushCandidate(winStart + m.index, m[0].length, 'firstPerson');
            }
        }
        if (!candidates.length) return deny(contradictedAnnouncement(prose,names,fact?.content)
            ? '原文显示事后才到或当时未听到发言' : '引文未包含获知者，事发前未找到实际在场的证据');
        candidates.sort((a, b) => a.dist - b.dist);
        const quoteEnd = start + quote.length;
        let blocked=false;
        for (const cand of candidates) {
            const between = cand.pos + cand.len <= start
                ? body.slice(cand.pos + cand.len, start)
                : (cand.pos >= quoteEnd ? body.slice(quoteEnd, cand.pos) : '');
            if (CO_PRESENT_BREAK_RE.test(between)) continue;
            if (perceptionBlocked.test(narrativeBody.slice(cand.pos, start))) { blocked=true;continue; }
            const spanStart = Math.min(cand.pos, start);
            const spanEnd = Math.max(cand.pos + cand.len, quoteEnd);
            return {
                coPresent: true,
                contextStart: spanStart,
                spanStart,
                spanEnd,
                pronounNames: names,
                ...(isProtag ? { secondPersonRefs: ['你', 'you'] } : {}),
                ...(isCardSpeaker ? { firstPersonRefs: ['我', 'i'] } : {})
            };
        }
        return deny(blocked ? '在场至事发之间出现听不见、看不到或感知受阻的描述' :
            '在场至事发之间出现离场、失去意识或转场等中断');
    };
    const resolveQuotedSpeakerActor = (quote, start, names, isProtag, isCardSpeaker, type, fact) => {
        if (type !== 'ACTOR' || !quote) return null;
        const content = clean(fact?.content);
        if (fact?.isSecret || (content && concealed.test(content))) return null;
        let topicCheck = content;
        for (const n of names) topicCheck = topicCheck.replaceAll(n, ' ');
        topicCheck = topicCheck.replace(/[.,;!?"]/gu, ' ').trim();
        if (topicCheck && !overlaps(quote, topicCheck)) return null;
        const beforeStart = body.slice(0, start);
        const insideOpenQuote = (beforeStart.match(/"/g)?.length || 0) % 2 === 1;
        const openQuotePos = quote.startsWith('"') ? start : (insideOpenQuote ? body.lastIndexOf('"', start - 1) : -1);
        if (openQuotePos < 0) return null;
        const otherNames = otherNamesFor(names);
        const ADDRESSEE_PREP_RE = /(?:对着?|向着?|跟|给|朝|冲|望着|看着|盯着|问|听)$/u;
        const UNSAFE_LEAD_RE = /(?:没(?:有|能)?|未(?:曾|能)?|并非|并不|不曾|不能|无法|假装|以为|如果|假如|假设|要是|若是|梦见|想象|听说|据说|传言|传闻)/u;
        // 1. Check immediate leading speaker attribution right before opening quote.
        if (openQuotePos > 0) {
            const winStart = Math.max(0, openQuotePos - 90);
            let leadSlice = body.slice(winStart, openQuotePos);
            const cutAt = Math.max(leadSlice.lastIndexOf('"'), leadSlice.lastIndexOf('\n\n'));
            const leadOffset = cutAt >= 0 ? cutAt + (leadSlice[cutAt] === '"' ? 1 : 2) : 0;
            leadSlice = leadSlice.slice(leadOffset);
            const leadAbsStart = winStart + leadOffset;
            const trimmedLead = leadSlice.replace(/[:.,\n\s]+$/u, '');
            if (trimmedLead && !hypothetical.test(trimmedLead) && !UNSAFE_LEAD_RE.test(trimmedLead)) {
                let bestPos = -1, bestLen = 0, secondRef = '', firstRef = '';
                for (const n of names) {
                    if (!n) continue;
                    const p = trimmedLead.lastIndexOf(n);
                    if (p > bestPos) { bestPos = p; bestLen = n.length; secondRef = ''; firstRef = ''; }
                }
                if (isProtag) {
                    for (const m of trimmedLead.matchAll(/你(?!们)|\byou\b/giu)) {
                        if (m.index > bestPos) { bestPos = m.index; bestLen = m[0].length; secondRef = m[0].toLowerCase(); firstRef = ''; }
                    }
                }
                if (isCardSpeaker) {
                    for (const m of trimmedLead.matchAll(/我(?!们)|\bi\b/giu)) {
                        if (m.index > bestPos) { bestPos = m.index; bestLen = m[0].length; firstRef = m[0].toLowerCase(); secondRef = ''; }
                    }
                }
                if (bestPos >= 0) {
                    const beforeHit = trimmedLead.slice(0, bestPos);
                    const afterHit = trimmedLead.slice(bestPos + bestLen);
                    const otherBefore = otherNames.some(o => beforeHit.split(/[.!?;\n]/u).pop().includes(o));
                    const otherAfterIsSubject = otherNames.some(o => {
                        const idx = afterHit.indexOf(o);
                        return idx >= 0 && !ADDRESSEE_PREP_RE.test(afterHit.slice(0, idx));
                    });
                    if (!ADDRESSEE_PREP_RE.test(beforeHit) && !otherBefore && !otherAfterIsSubject) {
                        const ctxStart = leadAbsStart + bestPos;
                        return {
                            sameSentence: true,
                            contextStart: ctxStart,
                            pronounNames: secondRef ? [...names, secondRef] : (firstRef ? [...names, firstRef] : names),
                            ...(secondRef ? { secondPerson: true, secondPersonRefs: [secondRef] } : {}),
                            ...(firstRef ? { firstPerson: true, firstPersonRefs: [firstRef] } : {}),
                            expandedQuote: body.slice(ctxStart, start + quote.length)
                        };
                    }
                }
            }
        }
        // 2. Check immediate trailing speaker tag right after closing quote: "……"陈墨低声说道。
        const closeQuotePos = quote.endsWith('"') ? (start + quote.length) : (() => {
            const c = body.indexOf('"', start + quote.length);
            return c >= 0 && c - (start + quote.length) <= 80 ? c + 1 : -1;
        })();
        if (closeQuotePos > 0 && closeQuotePos < body.length) {
            const trail = body.slice(closeQuotePos, Math.min(body.length, closeQuotePos + 48)).split(/[.!?;\n"]/u, 1)[0];
            const SPEECH_TAIL_RE = /(?:说|道|问|答|喊|叫|笑|叹|哼|嘟囔|低声|轻声|冷笑|开口|补充|解释|回答|反问|叮嘱|提醒|承诺|答应|保证|告诉|回应|\b(?:said|asked|replied|whispered|murmured)\b)/iu;
            if (trail && SPEECH_TAIL_RE.test(trail) && !UNSAFE_LEAD_RE.test(trail)) {
                const hit = names.find(n => n && trail.trimStart().startsWith(n))
                    || (isProtag && /^(?:你(?!们)|you\b)/iu.test(trail.trimStart()) ? trail.trimStart().match(/^(?:你|you)/iu)[0].toLowerCase() : '')
                    || (isCardSpeaker && /^(?:我(?!们)|i\b)/iu.test(trail.trimStart()) ? trail.trimStart().match(/^(?:我|i)/iu)[0].toLowerCase() : '');
                if (hit) {
                    const isSec = isProtag && (hit === '你' || hit === 'you');
                    const isFirst = isCardSpeaker && (hit === '我' || hit === 'i');
                    return {
                        sameSentence: true,
                        contextStart: start,
                        pronounNames: isSec || isFirst ? [...names, hit] : names,
                        ...(isSec ? { secondPerson: true, secondPersonRefs: [hit] } : {}),
                        ...(isFirst ? { firstPerson: true, firstPersonRefs: [hit] } : {}),
                        expandedQuote: body.slice(start, closeQuotePos + trail.length)
                    };
                }
            }
        }
        return null;
    };
    return (grant, fact, owner = null) => {
        if (grant.quote != null && typeof grant.quote !== 'string') return '引文格式无效';
        const rawQuote = view(grant.quote);
        const span = rawQuote
            ? (findQuoteSpan(body, rawQuote) || findPunctFlexibleSpan(rawQuote) || findEllipsisSpan(rawQuote))
            : { start: 0, matched: '' };
        if (!span || rawQuote.length > 1800 || /[<>]/u.test(rawQuote)) return '本段正文没有这句引文';
        const start = span.start;
        const quote = span.matched;
        const narrativeQuote = quote ? narrativeBody.slice(start, start + quote.length) : narrativeBody;
        const ownerId = owner?.id || graph?.resolveNpcId?.(grant.npcId) || '';
        const isProtag = Boolean(ownerId && graph?.isProtagonistId?.(ownerId) && (!opts.personaId || opts.personaId===ownerId));
        const names = namesFor(grant.npcId, owner);
        const pov=quote && /我(?!们)|\bi\b/iu.test(narrativeBody.slice(Math.max(0,start-1400),start+quote.length))
            ? viewpointAt(narrativeBody,start) : '';
        const speakerMatches=Boolean(speakerNpcClean && !isProtag && (
            speakerNpcClean === clean(grant.npcId) ||
            (ownerId && speakerNpcClean === clean(ownerId)) ||
            names.includes(speakerNpcClean)
        ));
        const isCardSpeaker=pov ? !!ownerId && (pov===clean(ownerId) || graph?.resolveNpcId?.(pov)===ownerId) :
            speakerMatches && opts.narrationPov!=='first';
        const protagRefs = isProtag ? protagSecondPerson(narrativeQuote) : [];
        if (opts.narrationPov==='third' && isProtag && !protagRefs.length &&
            !names.some(n=>narrativeQuote.includes(n)) && /^(?:随后|接着|然后|这时|于是)?[，,]?[他她](?!们)/u.test(narrativeQuote) &&
            grant.sourceType==='ACTOR') return '第三人称主语不唯一，不能确定本人亲历';
        const cardSpeakerRefs = isCardSpeaker ? speakerFirstPerson(narrativeQuote) : [];
        if (grant.sourceType==='ACTOR' && !protagRefs.length && !cardSpeakerRefs.length &&
            names.some(n=>quote.includes(n)) && !names.some(n=>narrativeQuote.includes(n)) &&
            !grant.remote) return '角色仅在引语中被提及，无法证实本人行动';
        const type = grant.sourceType ?? 'WITNESS';
        if (type === 'WITNESS' && quote) {
            // A provider can include the listener's *later* arrival or a
            // quoted mention in the excerpt itself. Neither proves perception.
            const refs = [...names,...protagRefs,...cardSpeakerRefs];
            if (watchingReader(clean(fact?.content),quote,refs))return '仅见阅读动作，原文未证实读到信中内容';
            if (refs.some(n=>quote.includes(n)) && !refs.some(n=>narrativeQuote.includes(n)))
                return '仅在对白中提及，无法证实目击';
            for (const n of refs) {
                const at = indexOfRef(narrativeQuote,n);
                if (at < 0) continue;
                const after = narrativeQuote.slice(at+n.length).split(/[.!?;\n]/u)[0];
                // Explicit observations have their own subject-aware checks
                // below. A denial in another person's clause cannot veto one.
                if ((perceptionBlocked.test(after.split(',',1)[0]) && !observation.test(after)) ||
                    (at > 0 && /^(?:这时|这才|才|刚刚|刚|随后|此时|直到.{0,12}才)*(?:第一次)?(?:走进|抵达|赶到|到达|进场|到场|回到|返回)/u.test(after) &&
                    !observation.test(after) && overlaps(quote.slice(0,at),clean(fact?.content))))
                    return '事件发生时未能目击';
            }
        }
        let pronounInfo = null;
        if (quote && !names.some(n => quote.includes(n))) {
            if (protagRefs.length) {
                pronounInfo = { contextStart: start, pronounNames: protagRefs, secondPerson: true };
            } else if (cardSpeakerRefs.length) {
                pronounInfo = { contextStart: start, pronounNames: cardSpeakerRefs, firstPerson: true };
            } else {
                let witnessIssue='';
                pronounInfo = resolvePronounAntecedent(quote, start, names, type)
                    || resolveSameSentenceSubject(quote, start, names, type, fact, isProtag, isCardSpeaker)
                    || continuedActor(quote,start,names,type,fact,isProtag,isCardSpeaker)
                    || resolveQuotedSpeakerActor(quote, start, names, isProtag, isCardSpeaker, type, fact)
                    || resolveCoPresentWitness(quote, start, names, grant.npcId, ownerId, isProtag, isCardSpeaker, type, fact,
                        reason=>{witnessIssue=reason;return null;});
                if (!pronounInfo) return witnessIssue || '引文未包含获知者';
            }
        }
        const evalQuote = pronounInfo?.sameSentence ? pronounInfo.expandedQuote : quote;
        const evalStart = pronounInfo?.sameSentence ? pronounInfo.contextStart : start;
        const evalNarrativeQuote = pronounInfo?.sameSentence ? narrativeBody.slice(evalStart, start + quote.length) : narrativeQuote;
        const told = type === 'HEARSAY' || type === 'RUMOR_FALSE';
        const version = clean(grant.distortedContent);
        const heard = told ? version : '';
        const speakers = told ? namesFor(grant.sourceNpc) : [];
        const sourceId = told ? graph?.resolveNpcId?.(grant.sourceNpc) : '';
        const sourceProtagRefs = told && sourceId && graph?.isProtagonistId?.(sourceId) ? protagSecondPerson(narrativeQuote) : [];
        const hasSpeakerInQuote = speakers.some(n => quote.includes(n)) || sourceProtagRefs.length > 0;
        if (quote && told && (!hasSpeakerInQuote || !heard || !includesQuote(quote, heard) || normalizeQuoteText(heard) === normalizeQuoteText(quote))) {
            return '引文缺少传话者或实际听到的内容';
        }
        const effectiveSpeakers = sourceProtagRefs.length ? [...speakers, ...sourceProtagRefs] : speakers;
        const listenerRefs = protagRefs.length ? [...names, ...protagRefs] : (cardSpeakerRefs.length ? [...names, ...cardSpeakerRefs] : names);
        if (quote && told && listenerRefs.some(n => {
            const hay = (protagRefs.includes(n) || cardSpeakerRefs.includes(n)) ? narrativeQuote : quote;
            const at = indexOfRef(hay, n);
            if (at < 0) return false;
            const after = quote.slice(at + n.length).trimStart();
            const match = after.match(/^(?:告诉|转告|通知|告知|提醒|叮嘱|told\b|informed\b)了?\s*/u);
            return match && effectiveSpeakers.some(s => {
                const rest = after.slice(match[0].length);
                return s === '你' ? /^你(?!们)/u.test(rest) : s === 'you' ? /^you\b/i.test(rest) : rest.startsWith(s);
            });
        })) return '引文中的传话方向相反';
        if (quote && type === 'INFERRED' && (!version || !includesQuote(quote, version) || normalizeQuoteText(version) === normalizeQuoteText(quote))) {
            return '引文缺少角色实际推断的内容';
        }
        let topic = heard || (type === 'INFERRED' && version) || clean(fact?.content);
        for (const name of names) topic = topic.replaceAll(name, ' ');
        topic = topic.replace(/[.,;!?"]/gu, ' ').trim();
        const subjectNames = pronounInfo ? pronounInfo.pronounNames : (protagRefs.length ? [...names, ...protagRefs] : (cardSpeakerRefs.length ? [...names, ...cardSpeakerRefs] : names));
        if (type === 'WITNESS' || type === 'ACTOR') {
            const content = clean(fact?.content);
            const restricted = content && (fact?.isSecret || concealed.test(content));
            if (version && (!evalQuote || !includesQuote(evalQuote, version))) {
                // Older models sometimes quote the listener's reaction to
                // the immediately preceding direct speech, not the speech.
                const received = type === 'WITNESS' && !restricted &&
                    body.slice(0, start).endsWith('"' + version + '"') &&
                    listenerRefs.some(n => {
                        const hay = (protagRefs.includes(n) || cardSpeakerRefs.includes(n)) ? narrativeQuote : quote;
                        return (n === '你' ? /^你(?!们)/u.test(hay) : n === 'you' ? /^you\b/i.test(hay) : hay.startsWith(n)) &&
                            /^(?:只|也|亲耳)?听到(?:了)?这句话(?:[,.]|$)/u.test(quote.slice(n.length));
                    });
                if (!received) return '直接获知的版本须有原句';
            }
            // Compatible with older public observations such as the light
            // coming on. A roster alone cannot witness another person's act.
            if (type === 'WITNESS' && !quote && !restricted && !names.some(n => body.includes(n)) && !protagRefs.length &&
                otherNamesFor(names).some(n => content.includes(n))) return '未在原文找到该行为的目击者';
            if (restricted && type === 'ACTOR' && !quote && !names.some(n => content.includes(n)) &&
                otherNamesFor(names).some(n => content.includes(n))) return '未在原文找到该行为的亲历者';
            if (restricted && type === 'WITNESS') {
                const prefix = body.slice(0, evalStart);
                if (evalQuote && ((prefix.match(/"/g)?.length || 0) % 2 ||
                    uncertainObservation.test(prefix.split(/[.!?;,\n]/u).at(-1)))) return '引文位于对话或非实述语境';
                if (!witnessed(evalQuote || body, subjectNames, content, otherNamesFor(names))) return '目击原句未证实完整事实';
            }
            if (type === 'ACTOR' && evalQuote && subjectNames.some(n => handoverRefused(body, evalQuote, n))) {
                return '原文明确拒收，不能记为已收到';
            }
            if (restricted && type === 'ACTOR') {
                if (listenerRefs.some(n => {
                    const at = indexOfRef(content, n);
                    return at > 0 && /(?:装有|藏有|暗藏|装着|内藏)[^.,;!?]*(?:交给|递给|送给|还给|交到|递到)了?$/u.test(content.slice(0, at));
                })) return '收到容器不能证明知道隐藏内容';
                const hiding = hiddenAction.exec(content.replace(/[.!]$/u, ''));
                if (hiding && ![...names, ...subjectNames].some(n => hiding[1].includes(n))) return '不能把他人隐藏的动作记作本人亲历';
                if (evalQuote && ![...names, ...subjectNames].some(n => content.includes(n))) {
                    if (containing.test(proposition(content))) {
                        if (!witnessed(evalQuote, subjectNames, content, otherNamesFor(names))) return '原文未证实本人获知容器内的物件';
                    } else if (!includesQuote(evalQuote, content.replace(/[.!]$/u, '')) && perceived.test(evalQuote)) {
                        return '不能据观察线索认定本人做过此事';
                    }
                }
            }
        }
        if (evalQuote && (type === 'WITNESS' || type === 'ACTOR')) {
            const cue = clean(grant.noticedCue);
            if (type === 'WITNESS' && (fact?.subtle || fact?.requiresAbilities?.length) && (!cue || !includesQuote(evalQuote, cue))) {
                return '引文缺少观察线索';
            }
            if (fact?.isSecret && !overlaps(evalQuote, topic)) return '引文没有对应的秘密';
            if (!perceived.test(evalQuote) && subjectNames.some(n => {
                const hay = (protagRefs.includes(n) || cardSpeakerRefs.includes(n)) ? evalNarrativeQuote : evalQuote;
                const at = indexOfRef(hay, n);
                return at >= 0 && onlyPresence.test(evalQuote.slice(at + n.length).split(/[,.!?\n;]/u)[0]);
            })) return '仅在场不能证明亲历或目击';
        }
        // A quote may include both the named antecedent and the negative
        // pronoun sentence. A clipped quote cannot change its actual subject.
        if (!pronounInfo && (type === 'WITNESS' || type === 'ACTOR')) {
            for (const match of (quote || body).matchAll(/(?:^|[.!?;,\n])(?:趁着?|而|但)?(她|他|对方)/gu)) {
                const pos = start + match.index + match[0].length - match[1].length;
                const part = body.slice(pos, pos + 240).split(/[.!?;\n]/u, 1)[0];
                const predicate = part.slice(match[1].length).replace(modifiers, '');
                if (!(noObservation(predicate) || asleep.test(predicate)) || !overlaps(part, topic)) continue;
                const prev = body.slice(Math.max(0, pos - 260), pos).split('\n\n').pop();
                const last = Math.max(...names.map(n => prev.lastIndexOf(n)));
                if (last >= 0 && !otherNamesFor(names).some(n => prev.lastIndexOf(n) > last)) return '正文与获知方式冲突';
            }
        }
        // Older realtime deltas have no quote. Keep them unless the narrative
        // itself explicitly contradicts the proposed acquisition.
        if (pronounInfo) {
            if (pronounInfo.coPresent) {
                const spanBody = body.slice(pronounInfo.spanStart, pronounInfo.spanEnd);
                const spanNarr = narrativeBody.slice(pronounInfo.spanStart, pronounInfo.spanEnd);
                if (contradiction(body, pronounInfo.spanStart, spanBody, names, topic, {type, heard}) ||
                    (pronounInfo.secondPersonRefs?.length && contradiction(narrativeBody, pronounInfo.spanStart, spanNarr, pronounInfo.secondPersonRefs, topic, {type, heard})) ||
                    (pronounInfo.firstPersonRefs?.length && contradiction(narrativeBody, pronounInfo.spanStart, spanNarr, pronounInfo.firstPersonRefs, topic, {type, heard})) ||
                    deniedWitnessInSource(spanBody, [...names, ...(pronounInfo.secondPersonRefs || []), ...(pronounInfo.firstPersonRefs || [])], clean(fact?.content), otherNamesFor(names))) {
                    return '正文与获知方式冲突';
                }
                return '';
            }
            if (pronounInfo.sameSentence) {
                if (contradiction(body, evalStart, evalQuote, names, topic, {type, heard}) ||
                    (pronounInfo.secondPersonRefs?.length && contradiction(narrativeBody, evalStart, evalNarrativeQuote, pronounInfo.secondPersonRefs, topic, {type, heard})) ||
                    (pronounInfo.firstPersonRefs?.length && contradiction(narrativeBody, evalStart, evalNarrativeQuote, pronounInfo.firstPersonRefs, topic, {type, heard}))) {
                    return '正文与获知方式冲突';
                }
                return '';
            }
            if (pronounInfo.secondPerson || pronounInfo.firstPerson) {
                if (contradiction(narrativeBody, start, narrativeQuote, pronounInfo.pronounNames, topic, {type, heard}) ||
                    contradiction(body, start, quote, names, topic, {type, heard}) ||
                    (told && contradiction(body, start, quote, speakers, topic, {speaker:true, type, heard})) ||
                    (told && sourceProtagRefs.length && contradiction(narrativeBody, start, narrativeQuote, sourceProtagRefs, topic, {speaker:true, type, heard}))) {
                    return '正文与获知方式冲突';
                }
                return '';
            }
            const contextQuote = body.slice(pronounInfo.contextStart, start + quote.length);
            if (contradiction(body, pronounInfo.contextStart, contextQuote, names, topic, {type, heard}) ||
                contradiction(body, start, quote, pronounInfo.pronounNames, topic, {type, heard})) {
                return '正文与获知方式冲突';
            }
            return '';
        }
        if (contradiction(body, start, quote, names, topic, {type, heard}) ||
            (protagRefs.length && contradiction(narrativeBody, start, narrativeQuote, protagRefs, topic, {type, heard})) ||
            (cardSpeakerRefs.length && contradiction(narrativeBody, start, narrativeQuote, cardSpeakerRefs, topic, {type, heard})) ||
            (told && contradiction(body, start, quote, speakers, topic, {speaker:true, type, heard})) ||
            (told && sourceProtagRefs.length && contradiction(narrativeBody, start, narrativeQuote, sourceProtagRefs, topic, {speaker:true, type, heard}))) {
            return '正文与获知方式冲突';
        }
        return '';
    };
}
