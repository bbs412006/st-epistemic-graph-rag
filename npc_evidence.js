import { handoverRefused } from './encounter_action.js';
import { findQuoteSpan, includesQuote, normalizeQuoteText } from './quote_match.js';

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
            if ((name === '你' || name === '我' || name === '他' || name === '她') && body[pos + 1] === '们') continue;
            if ((name === 'you' || name === 'i') && (/[\p{L}\p{N}_]/u.test(body[pos - 1] || '') || /[\p{L}\p{N}_]/u.test(body[pos + name.length] || ''))) continue;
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
const SHE_RE = /(?<![其])她(?!们)/u;
const SHE_RE_G = /(?<![其])她(?!们)/gu;
const HE_RE = /(?<![其无别])他(?![们人日处方乡辈])/u;
const HE_RE_G = /(?<![其无别])他(?![们人日处方乡辈])/gu;
const CARD_TITLE_NOISE_RE = /(?:模拟器|世界|物语|剧本|群像|故事|传记|合集|后宫|篇章|系统|助手|旁白|narrator|scenario|world|simulator)/iu;

// Keep 1:1 character alignment with clean(prose) while distinguishing quote kinds
// so nested “...「照顾」...” and unclosed multi-paragraph dialogue never invert narration.
const cleanWithQuoteKinds = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase()
    .replace(BENIGN_BLOCK_HTML_RE, '\n')
    .replace(BENIGN_INLINE_HTML_RE, '')
    .replace(/\*\*|__|~~|\*|`/gu, '')
    .replace(/“/gu, '\uE001').replace(/”/gu, '\uE002')
    .replace(/「/gu, '\uE003').replace(/」/gu, '\uE004')
    .replace(/『/gu, '\uE005').replace(/』/gu, '\uE006')
    .replace(/[‘’]/gu, "'").replace(/。/gu, '.')
    .replace(/……|…|\.{3,}/gu, '…').replace(/——|--/gu, '—')
    .replace(/[ \t]+/g, ' ').replace(/ ?([,.!?:;"\uE001-\uE006]) ?/gu, '$1').trim() : '';

function buildNarrativeDialogueMask(prose, body) {
    const typed = cleanWithQuoteKinds(prose);
    const len = body.length;
    const mask = new Uint8Array(len);
    const depthBefore = new Uint8Array(len);
    if (typed.length !== len) {
        // Fallback: line-safe ASCII quote masking preserving exact length.
        let out = '';
        let inQ = false;
        for (let i = 0; i < len; i++) {
            const ch = body[i];
            if (ch === '\n') {
                if (inQ && (body[i + 1] === '\n' || body[i + 1] === '"')) inQ = false;
                depthBefore[i] = inQ ? 1 : 0;
                mask[i] = inQ ? 1 : 0;
                out += ch;
                continue;
            }
            depthBefore[i] = inQ ? 1 : 0;
            if (ch === '"') {
                mask[i] = 1;
                out += ' ';
                inQ = !inQ;
            } else if (inQ) {
                mask[i] = 1;
                out += ' ';
            } else {
                out += ch;
            }
        }
        return { narrativeBody: out, dialogueMask: mask, depthBefore };
    }
    const OPEN_TO_CLOSE = { '\uE001': '\uE002', '\uE003': '\uE004', '\uE005': '\uE006', '"': '"' };
    const CLOSE_CHARS = new Set(['\uE002', '\uE004', '\uE006']);
    const stack = [];
    const chars = new Array(len);
    for (let i = 0; i < len; i++) {
        const ch = typed[i];
        if (ch === '\n') {
            if (stack.length) {
                let nextIdx = i + 1;
                while (nextIdx < len && typed[nextIdx] === ' ') nextIdx++;
                const nextCh = typed[nextIdx] || '';
                if (nextCh === '\n' || Object.hasOwn(OPEN_TO_CLOSE, nextCh)) {
                    stack.length = 0;
                }
            }
            depthBefore[i] = stack.length;
            mask[i] = stack.length ? 1 : 0;
            chars[i] = '\n';
            continue;
        }
        depthBefore[i] = stack.length;
        if (ch === '"') {
            mask[i] = 1;
            chars[i] = ' ';
            if (stack.length && stack[stack.length - 1] === '"') stack.pop();
            else stack.push('"');
        } else if (Object.hasOwn(OPEN_TO_CLOSE, ch)) {
            mask[i] = 1;
            chars[i] = ' ';
            stack.push(OPEN_TO_CLOSE[ch]);
        } else if (CLOSE_CHARS.has(ch)) {
            const idx = stack.lastIndexOf(ch);
            if (idx >= 0) {
                stack.length = idx;
                mask[i] = 1;
                chars[i] = ' ';
            } else {
                chars[i] = body[i];
            }
        } else if (stack.length) {
            mask[i] = 1;
            chars[i] = ' ';
        } else {
            chars[i] = body[i];
        }
    }
    return { narrativeBody: chars.join(''), dialogueMask: mask, depthBefore };
}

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
    if (ref === '他') return text.search(HE_RE);
    if (ref === '她') return text.search(SHE_RE);
    return text.indexOf(ref);
};
const FEMALE_CUE_RE = /(?<![\p{L}其])她(?!们)|少女|女子(?![常衣寝服鞋袍衫裤])|女性|姑娘|佳人|美人|绝色|师姐|师妹|姐姐|妹妹|小姐|夫人|公主|女王|魔女|妖女|圣女|仙子|女修|女(?=[掌宗帝侠魔仙师长徒主配神冠])|长裙|红裙|白裙|裙摆|襦裙|素裙|旗袍|嫁衣|发钗|发簪|凤钗|红唇|纤腰|娇躯|玉腿|玉足|乳头|乳尖|酥胸|胸乳|束胸|阴蒂|春水|穴口|花穴/u;
const MALE_CUE_RE = /(?<![\p{L}其无别])他(?![们人日处方乡辈])|少年|男子(?![常衣寝服鞋袍衫裤])|男性|公子|师兄|师弟|哥哥|弟弟|先生|少爷|皇子|王爷|男修|男(?=[掌宗帝侠魔仙师长徒主配神])|帮主|老祖宗|喉结|胡茬|柱身|阳物|男根|宽肩/u;
const OBJECT_PRON_VERB_RE = /(?:将|把|对|向|给|跟|朝|冲|替|为|帮|带|扶|抱|压着?|吻|亲吻|轻吻|深吻|舔吻?|推|拉住?|拽|按住?|按压|反压|捏住?|握住?|封住|扯开|搂住?|揽住?|牵住?|捧住?|托起|扶起|游近|跨坐在|坐在|贴近|靠近|逼近|抵在?|顶着?|叫|让|问|告诉|通知|提醒|望着|看着|盯着|看向|望向|瞥向|转向|不等|剥|脱|解开|邀|回敬|反驳|打断|回应|逗弄)[^.!?\n;,]{0,8}(她|他)(?!们)/gu;
const EXCLUDED_PRON_PREFIX_RE = /(?:趁着?|瞒着|背着|避开|绕过|躲着|为了不让|没有让|没让|没有告诉|没告诉|不让|以为)$/u;
const HEARSAY_POLARITY_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|拒绝|并非|假装|谎称|无|\b(?:not|never|didn't|did not|couldn't|no|none|denied)\b)/giu;
const oppositePronoun = (g) => (g === '她' ? '他' : (g === '他' ? '她' : ''));
const heardMatchesQuote = (quoteText, heardText, strict = false) => {
    if (!quoteText || !heardText) return false;
    if (includesQuote(quoteText, heardText)) return true;
    if (strict || heardText.length < 4) return false;
    // Allow minor particle/pronoun edits on non-secret HEARSAY only when negation polarity
    // matches exactly and >= 65% of content bigrams from heardText appear in quoteText.
    const spokenParts = (quoteText.match(/"[^"]*(?:"|$)/gu) || [quoteText]).join(' ');
    const negSpoken = (spokenParts.match(HEARSAY_POLARITY_RE) || []).length;
    const negHeard = (heardText.match(HEARSAY_POLARITY_RE) || []).length;
    if (negSpoken !== negHeard) return false;
    const strip = s => s.replace(/[的了着过地得把将在给向对和与于这那一个些,.;:!?"'—…\s]/gu, '');
    const h = strip(heardText);
    const q = strip(quoteText);
    if (h.length < 4 || q.length < 4) return false;
    const grams = new Set();
    for (let i = 0; i + 2 <= h.length; i++) grams.add(h.slice(i, i + 2));
    let hits = 0;
    for (const g of grams) if (q.includes(g)) hits++;
    return grams.size >= 3 && (hits / grams.size) >= 0.65;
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
const SOLO_OR_PRIVATE_NARR_RE = /独自|一个人|私下|悄悄|偷偷|背着|瞒着|避开|私密|秘密|密谋|只身|单独|趁着?|趁人不备|(?:心想|内心|暗想|心中|心里|暗自)(?:想|暗想|默念|盘算|打算|决定|怀疑|猜测|觉得|认为|思忖|念头)/u;
const CO_PRESENT_BREAK_RE = /次日|翌日|第二天|几天后|数日后|与此同时|另一边|镜头一转|另一处|转场|---|离开|离场|离席|走出|出门|走远|退场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|反锁|门外|隔壁|独自|分别后|分开后|各自回/u;
const REMOTE_MENTION_RE = /(?:听说|据说|以为|梦见|提到|说起|提起|想到|想起|转述|希望|邀请|要求|联系|写信给|寄给|想念|担心|思念|关于|询问|打听|问起|谈到|谈起|聊起|聊到)$/u;
const POSSESSIVE_OTHER_RE = /^的(?:哥哥|姐姐|弟弟|妹妹|父亲|母亲|上司|同事|朋友|亲属|妻子|丈夫|女儿|儿子|同学|助手|手下|消息|来信|去向|下落|照片|名字|信)/u;
const LATE_ARRIVAL_RE = /(?:这时|这才|才|刚刚|刚|随后|此时|几分钟后|十分钟后|片刻后|散会后|事后|直到.{0,12}才).{0,8}(?:第一次)?(?:走进|走入|抵达|赶到|到达|进场|到场|回到|返回|推门进来|进来|回来)/u;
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
    const { narrativeBody: narration } = buildNarrativeDialogueMask(prose, body);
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
    const body = clean(prose);
    const { narrativeBody, dialogueMask, depthBefore } = buildNarrativeDialogueMask(prose, body);
    const inDialogueBefore = (pos) => pos > 0 && pos < depthBefore.length && depthBefore[pos] > 0;
    const findOuterOpenQuotePos = (pos) => {
        for (let p = Math.min(pos, body.length - 1); p >= 0; p--) {
            if (dialogueMask[p] === 1 && depthBefore[p] === 0) return p;
            if (dialogueMask[p] === 0 && p < pos) return -1;
        }
        return -1;
    };
    const spokenTextInSpan = (spanStart, spanEnd) => {
        let out = '';
        for (let p = Math.max(0, spanStart); p < Math.min(body.length, spanEnd); p++) {
            out += dialogueMask[p] === 1 ? body[p] : ' ';
        }
        return out;
    };
    const opts = options && typeof options === 'object' ? options : {};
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
    const extractGroundedUnits = (text) => {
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
    };
    const EXPLICIT_PERCEPTION_CLAIM_RE = /(?:亲眼|亲耳|盯着|目睹|目击|看见|看到|看清|听见|听到|听清|发现|察觉)/u;
    // Stratified Tier-1 span grounding: for PUBLIC, non-secret, non-concealed
    // ACTOR/WITNESS grants, map a mildly paraphrased quote back to its real literal
    // prose sentence so downstream contradiction/denial checks still run on true prose.
    const findPublicGroundedSpan = (rawQuote, fact, type, grant) => {
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        if (!rawQuote || rawQuote.length < 4 || rawQuote.length > 600 || /[<>]/u.test(rawQuote)) return null;
        if (grant?.noticedCue || grant?.distortedContent) return null;
        const content = clean(fact?.content);
        if (!content || fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length) return null;
        if (concealed.test(content) || SOLO_OR_PRIVATE_RE.test(content)) return null;
        // Reject forged sentence-ending period when the truncated post-comma continuation
        // contains negation, denial, concealment, absence, or perception blocks.
        if (rawQuote.endsWith('.')) {
            const stem = rawQuote.slice(0, -1) + ',';
            const at = body.indexOf(stem);
            if (at >= 0) {
                const rest = body.slice(at + stem.length).split(/[.!?\n;]/u, 1)[0];
                if (ELLIPSIS_UNSAFE_GAP_RE.test(rest) || concealed.test(rest) ||
                    SOLO_OR_PRIVATE_RE.test(rest) || perceptionBlocked.test(rest) ||
                    absent.test(rest) || asleep.test(rest)) {
                    return null;
                }
            }
        }
        const units = extractGroundedUnits(rawQuote);
        const minUnits = rawQuote.length <= 8 ? 2 : 3;
        if (units.length < minUnits) return null;
        const GROUNDED_NEG_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|否定|驳斥|拒绝|推翻|反对|假装|谎称|编造|怀疑|如果|假如|假设|要是|若是|梦见|想象|本以为|以为|听说|据说|传言|传闻|无|\b(?:not|never|didn't|did not|couldn't|denied|deny|refuse|refused|pretend\w*|imagined|dreamed)\b)/giu;
        const quoteNeg = (rawQuote.match(GROUNDED_NEG_RE) || []).length;
        const claimsPerception = EXPLICIT_PERCEPTION_CLAIM_RE.test(rawQuote);
        let best = null;
        let bestScore = 0;
        for (const s of getBodySentences()) {
            if (hypothetical.test(s.text) || unreal.test(s.text)) continue;
            if (((s.text.match(GROUNDED_NEG_RE) || []).length) !== quoteNeg) continue;
            if (claimsPerception && !observation.test(s.text) && !s.text.includes('盯着')) continue;
            let hits = 0;
            for (const u of units) {
                if (s.text.includes(u)) hits++;
            }
            const ratio = hits / units.length;
            if (hits >= minUnits && ratio >= 0.65 && overlaps(s.text, content) && ratio > bestScore) {
                bestScore = ratio;
                best = s;
            }
        }
        return best ? { start: best.start, end: best.end, exact: false, matched: best.text, grounded: true } : null;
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
        const isProtagNpc = Boolean(id && graph?.isProtagonistId?.(id));
        const aliases = [
            ...(npc?.name && (isProtagNpc || !graph || graph.resolveNpcId?.(npc.name) === id) ? [npc.name] : []),
            ...(npc?.aliases || []).filter(n => n && (!graph || graph.resolveNpcId?.(n) === id))
        ];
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
    // Distinguish narrative "我" belonging to a 1st-person NPC character card
    // vs narrative "我" belonging to a 1st-person protagonist POV.
    const bodyAfterSpeakerHeader = speakerNpcClean
        ? narrativeBody.replace(/^[^:\n]{1,24}:/u, '')
        : narrativeBody;
    const narrFirstMatches = [...bodyAfterSpeakerHeader.matchAll(/(?:我(?!们)|\bi\b)/giu)];
    const narrSecondMatches = [...bodyAfterSpeakerHeader.matchAll(/(?:你(?!们)|\byou\b)/giu)];
    const hasNarrFirstPerson = narrFirstMatches.length > 0;
    const hasNarrSecondPerson = narrSecondMatches.length > 0;
    const speakerNpcForms = speakerNpcClean ? namesFor(speakerNpcClean) : [];
    const speakerNamedInNarr = speakerNpcForms.some(n => bodyAfterSpeakerHeader.includes(n));

    const canonicalKeyFor = (raw) => {
        const id = graph?.resolveNpcId?.(raw);
        return clean(id || raw);
    };
    const speakerKey = speakerNpcClean ? canonicalKeyFor(speakerNpcClean) : '';
    const rosterCanonical = (activeRosterRaw || []).map(canonicalKeyFor).filter(Boolean);
    const speakerInRoster = Boolean(
        speakerKey && (
            rosterCanonical.includes(speakerKey) ||
            (knownRoster || []).some(r => canonicalKeyFor(r) === speakerKey)
        )
    );
    const speakerExcludedOrTitle = Boolean(
        speakerNpcClean && (
            graph?.findExcludedNpc?.(opts.speakerNpc) ||
            CARD_TITLE_NOISE_RE.test(speakerNpcClean) ||
            /[《》【】\[\]()（）/|]/u.test(opts.speakerNpc || '')
        )
    );
    // Only treat the card name as a 1st-person speaking NPC when it is not an excluded/scenario
    // title AND either participates in this floor's roster or no roster was supplied at all.
    const cardUsesFirstPerson = Boolean(
        speakerNpcClean &&
        !speakerExcludedOrTitle &&
        hasNarrFirstPerson &&
        !speakerNamedInNarr &&
        !opts.isUserMessage &&
        (speakerInRoster || rosterCanonical.length === 0)
    );
    const protagUsesFirstPerson = Boolean(
        hasNarrFirstPerson &&
        !cardUsesFirstPerson &&
        (!hasNarrSecondPerson || (narrFirstMatches.length >= 3 && narrFirstMatches.length >= narrSecondMatches.length * 3))
    );
    const hasSafePronounInSlice = (sliceNarr, sliceAbsStart, pron) => {
        if (!pron || !sliceNarr) return false;
        const re = pron === '她' ? SHE_RE_G : (pron === '他' ? HE_RE_G : null);
        if (!re) return false;
        for (const m of sliceNarr.matchAll(re)) {
            const absIdx = sliceAbsStart + m.index;
            if (!EXCLUDED_PRON_PREFIX_RE.test(body.slice(Math.max(0, absIdx - 10), absIdx))) return true;
        }
        return false;
    };
    let scenePronounCache = null;
    const getScenePronounState = () => {
        if (scenePronounCache) return scenePronounCache;
        const votes = new Map(); // canonicalKey -> { f: number, m: number }
        const objectPron = new Map(); // canonicalKey -> Set<'她'|'他'>
        const vote = (key, pron, weight = 1) => {
            if (!key || (pron !== '她' && pron !== '他')) return;
            const entry = votes.get(key) || { f: 0, m: 0 };
            if (pron === '她') entry.f += weight;
            else entry.m += weight;
            votes.set(key, entry);
        };
        const recordObj = (key, pron) => {
            if (!key || (pron !== '她' && pron !== '他')) return;
            if (!objectPron.has(key)) objectPron.set(key, new Set());
            objectPron.get(key).add(pron);
        };
        const activeKeys = [];
        const activeKeySet = new Set();
        const keyToNames = new Map();
        const registerPerson = (raw, isActive) => {
            const key = canonicalKeyFor(raw);
            if (!key || PROTAG_TOKENS.has(key)) return;
            if (isActive && !activeKeySet.has(key)) {
                activeKeySet.add(key);
                activeKeys.push(key);
            }
            if (!keyToNames.has(key)) {
                keyToNames.set(key, namesFor(raw));
            }
        };
        for (const r of activeRosterRaw || []) registerPerson(r, true);
        for (const r of knownRoster || []) registerPerson(r, false);
        if (graph?.npcs?.size) {
            for (const [id, npc] of graph.npcs) {
                const key = clean(id);
                if (!key) continue;
                const forms = namesFor(id, npc);
                if (activeKeySet.has(key) || forms.some(n => narrativeBody.includes(n))) {
                    registerPerson(id, false);
                }
            }
            const stripOtherNpcClauses = (text, selfKey) => {
                const otherTokens = [];
                for (const [k, fs] of keyToNames) {
                    if (k === selfKey) continue;
                    for (const f of fs) if (f && f.length >= 2) otherTokens.push(f);
                }
                if (!otherTokens.length) return text;
                return String(text || '').split(/[，,。；;！？!\n]+/u)
                    .filter(clause => !otherTokens.some(o => clean(clause).includes(o)))
                    .join(' ');
            };
            for (const [id, npc] of graph.npcs) {
                const key = clean(id);
                if (!key) continue;
                const profile = npc?.profile || {};
                const selfProfileText = stripOtherNpcClauses(
                    [profile.identity, profile.role, profile.appearance]
                        .filter(v => typeof v === 'string' && v.trim()).join('，'),
                    key
                );
                let votedFromProfile = false;
                if (selfProfileText) {
                    const hasF = FEMALE_CUE_RE.test(selfProfileText);
                    const hasM = MALE_CUE_RE.test(selfProfileText);
                    if (hasF && !hasM) { vote(key, '她', 3); votedFromProfile = true; }
                    else if (hasM && !hasF) { vote(key, '他', 3); votedFromProfile = true; }
                }
                if (!votedFromProfile) {
                    const extProfileText = stripOtherNpcClauses(
                        [profile.publicTraits, profile.privateTraits, profile.status]
                            .filter(v => typeof v === 'string' && v.trim()).join('，'),
                        key
                    );
                    if (extProfileText) {
                        const hasF = FEMALE_CUE_RE.test(extProfileText);
                        const hasM = MALE_CUE_RE.test(extProfileText);
                        if (hasF && !hasM) vote(key, '她', 2);
                        else if (hasM && !hasF) vote(key, '他', 2);
                    }
                }
            }
        }
        // Scan narrative sentences for objective subject/object pronoun cues.
        const OTHER_BODY_PHRASE_RE = /(?:(?:他|她|其|对方)的?|(?:露出|放着|挂着|存着|收着|供着|藏着|摆着|挠|捏住?|含吮|舔吻?|摸|握住?|按压?|推开|涂抹|揉扯|解开|扯开)[^,.!?\n;"]{0,8})(?:长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|男子常服|男装|女装|喉结|胡茬|柱身|阳物|男根)/gu;
        const sents = narrativeBody.split(/[.!?\n;]+/u).map(s => s.trim()).filter(Boolean);
        let prevSoloKey = '';
        let prevHadObjPron = false;
        for (const sent of sents) {
            const presentInSent = [];
            for (const [key, forms] of keyToNames) {
                if (forms.some(n => n && sent.includes(n))) presentInSent.push(key);
            }
            const activeInSent = presentInSent.filter(k => activeKeySet.has(k));
            const soloKey = presentInSent.length === 1
                ? presentInSent[0]
                : (activeInSent.length === 1 ? activeInSent[0] : '');
            if (soloKey) {
                const key = soloKey;
                const forms = keyToNames.get(key) || [];
                const hitPos = Math.min(...forms.map(n => sent.indexOf(n)).filter(i => i >= 0));
                const rawTail = hitPos >= 0 ? sent.slice(hitPos) : sent;
                const otherSentForms = presentInSent
                    .filter(k => k !== key)
                    .flatMap(k => keyToNames.get(k) || [])
                    .filter(n => n && n.length >= 2);
                const tail = otherSentForms.length
                    ? rawTail.split(',').filter(cl => !otherSentForms.some(o => cl.includes(o))).join(',')
                    : rawTail;
                const objHits = [...tail.matchAll(OBJECT_PRON_VERB_RE)];
                for (const om of objHits) recordObj(key, om[1]);
                const subjMatch = tail.match(/,(?:随后|随即|缓缓|轻轻|低声|轻声|又|却|也|便|仍)?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u)
                    || tail.match(/(?:说|称|道|自称|说明|觉得|认为|以为|知道|记得|想|决定|发现|坚持|表示)[^,.!?\n;"]{0,14}(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                if (subjMatch) vote(key, subjMatch[1], 2);
                const cleanTail = tail.replace(OTHER_BODY_PHRASE_RE, ' ');
                const hasFBody = /长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂/u.test(cleanTail);
                const hasMBody = /喉结|胡茬|柱身|阳物|男根/u.test(cleanTail);
                if (hasFBody && !hasMBody) vote(key, '她', 2);
                else if (hasMBody && !hasFBody) vote(key, '他', 2);
                prevSoloKey = presentInSent.length === 1 ? key : '';
                prevHadObjPron = objHits.length > 0;
            } else if (presentInSent.length === 0 && prevSoloKey && !prevHadObjPron) {
                const startPron = sent.match(/^(?:随后|随即|接着|于是|然后)?(她|他)(?![们人日处方乡辈])/u);
                if (startPron) vote(prevSoloKey, startPron[1], 1);
                prevSoloKey = '';
                prevHadObjPron = false;
            } else {
                prevSoloKey = '';
                prevHadObjPron = false;
            }
        }
        // Optional floor-level fact summaries (from the same batch/turn) and prior non-secret graph
        // facts supply objective grammatical gender cues when a continuation floor uses only pronouns.
        const OBJ_BEFORE_PRON_RE = /(?:带|替|为|帮|将|把|对着?|向着?|给|跟|陪|抱|压着?|吻|推|拉|拽|按住?|逼|叫|让|问|告诉|照顾|服侍|绑|抵在?|剥|玩弄|磨蹭|套弄|挑逗|涂抹|夹着?|磨伤|推开|要求|邀)$/u;
        const voteFromFactContent = (rawContent, targetKeys = null) => {
            const fc = clean(rawContent);
            if (!fc) return;
            for (const [key, forms] of keyToNames) {
                if (targetKeys && !targetKeys.has(key)) continue;
                const hitPositions = [];
                for (const n of forms) {
                    if (!n) continue;
                    for (let idx = fc.indexOf(n); idx >= 0 && hitPositions.length < 3; idx = fc.indexOf(n, idx + n.length)) {
                        hitPositions.push(idx);
                    }
                }
                if (!hitPositions.length) continue;
                hitPositions.sort((a, b) => a - b);
                for (const hitPos of hitPositions) {
                    const tail = fc.slice(hitPos);
                    const nextOtherPos = [...keyToNames.entries()]
                        .filter(([k]) => k !== key)
                        .flatMap(([, fs]) => fs.map(fn => tail.indexOf(fn, 1)).filter(i => i > 0))
                        .reduce((m, i) => Math.min(m, i), tail.length);
                    const ownSpan = tail.slice(0, Math.min(nextOtherPos, 32));
                    const ownBodySpan = ownSpan.replace(OTHER_BODY_PHRASE_RE, ' ');
                    const hasF = /长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|妖女|圣女|仙子|女修/u.test(ownBodySpan);
                    const hasM = /喉结|胡茬|柱身|阳物|男根|帮主|老祖宗|男修/u.test(ownBodySpan);
                    if (hasF && !hasM) vote(key, '她', 2);
                    else if (hasM && !hasF) vote(key, '他', 2);
                    const selfPron = ownSpan.match(/^[^,.!?\n;"]{0,16}(?:说|称|道|自称|说明|表示|认为|以为|要求|坚持)[^,.!?\n;"]{0,16}?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                    if (selfPron && !OBJ_BEFORE_PRON_RE.test(selfPron[0].slice(0, -1))) vote(key, selfPron[1], 1);
                }
            }
        };
        if (Array.isArray(opts.sceneFacts) && opts.sceneFacts.length) {
            for (const sf of opts.sceneFacts) voteFromFactContent(sf?.content);
        }
        // Fallback to already-committed non-secret graph facts for active participants still missing
        // grammatical gender votes (e.g. continuation floors where an established NPC is only "她").
        const unvotedActive = new Set(activeKeys.filter(k => !votes.has(k)));
        if (unvotedActive.size && graph?.facts?.size) {
            let scanned = 0;
            const allFacts = [...graph.facts.values()];
            for (let idx = allFacts.length - 1; idx >= 0 && scanned < 24 && unvotedActive.size; idx--) {
                const gf = allFacts[idx];
                if (!gf || gf.isSecret || gf.sourceDeleted || !gf.content) continue;
                voteFromFactContent(gf.content, unvotedActive);
                scanned++;
                for (const k of [...unvotedActive]) {
                    const v = votes.get(k);
                    if (v && (v.f >= 2 || v.m >= 2)) unvotedActive.delete(k);
                }
            }
        }
        const resolved = new Map();
        for (const [key, v] of votes) {
            if (v.f > 0 && (v.m === 0 || v.f >= v.m * 3)) resolved.set(key, '她');
            else if (v.m > 0 && (v.f === 0 || v.m >= v.f * 3)) resolved.set(key, '他');
        }
        const hasF = SHE_RE.test(narrativeBody);
        const hasM = HE_RE.test(narrativeBody);
        // General complement: when N >= 2 active participants have exactly 1 unresolved key and all
        // other N-1 keys share the same resolved gender g, deduce the opposite pronoun when present.
        if (activeKeys.length >= 2) {
            const unresolvedKeys = activeKeys.filter(k => !resolved.has(k));
            if (unresolvedKeys.length === 1) {
                const resolvedGenders = new Set(activeKeys.filter(k => resolved.has(k)).map(k => resolved.get(k)));
                if (resolvedGenders.size === 1) {
                    const knownG = [...resolvedGenders][0];
                    const opp = oppositePronoun(knownG);
                    if ((opp === '他' && hasM) || (opp === '她' && hasF)) {
                        resolved.set(unresolvedKeys[0], opp);
                    }
                }
            }
        }
        // In a 2-person active scene [A, B] where neither is resolved yet, use subject-acts-on-object
        // ("洛玉衡将他抱起" => 他 is B) or sole 3rd-person pronoun with 1st/2nd-person protagonist.
        if (activeKeys.length === 2) {
            const [kA, kB] = activeKeys;
            const gA = resolved.get(kA) || '';
            const gB = resolved.get(kB) || '';
            if (!gA && !gB) {
                const objA = objectPron.get(kA);
                const objB = objectPron.get(kB);
                if (objA?.size === 1 && !objB?.size) {
                    const pB = [...objA][0];
                    resolved.set(kB, pB);
                    const pA = oppositePronoun(pB);
                    if ((pA === '她' && hasF) || (pA === '他' && hasM)) resolved.set(kA, pA);
                } else if (objB?.size === 1 && !objA?.size) {
                    const pA = [...objB][0];
                    resolved.set(kA, pA);
                    const pB = oppositePronoun(pA);
                    if ((pB === '她' && hasF) || (pB === '他' && hasM)) resolved.set(kB, pB);
                } else if ((hasF !== hasM) && (hasNarrSecondPerson || protagUsesFirstPerson)) {
                    const idA = graph?.resolveNpcId?.(kA) || kA;
                    const idB = graph?.resolveNpcId?.(kB) || kB;
                    const aIsProtag = Boolean(idA && graph?.isProtagonistId?.(idA));
                    const bIsProtag = Boolean(idB && graph?.isProtagonistId?.(idB));
                    const otherUnrosteredNamed = [...keyToNames.entries()].some(([k, fs]) =>
                        k !== kA && k !== kB && fs.some(n => n && narrativeBody.includes(n)));
                    if (!otherUnrosteredNamed && (aIsProtag !== bIsProtag)) {
                        resolved.set(aIsProtag ? kB : kA, hasF ? '她' : '他');
                    }
                }
            }
        }
        scenePronounCache = { resolved, activeKeys, keyToNames };
        return scenePronounCache;
    };
    const genderFor = (rawNpc, ownerId, names, fact = null) => {
        const state = getScenePronounState();
        const key = clean(ownerId) || canonicalKeyFor(rawNpc);
        const cached = state.resolved.get(key) || '';
        if (cached) return cached;
        const fc = clean(fact?.content);
        if (fc && names?.length) {
            const OBJ_BEFORE_PRON_RE = /(?:带|替|为|帮|将|把|对着?|向着?|给|跟|陪|抱|压着?|吻|推|拉|拽|按住?|逼|叫|让|问|告诉|照顾|服侍|绑|抵在?|剥|玩弄|磨蹭|套弄|挑逗|涂抹|夹着?|磨伤|推开|要求|邀)$/u;
            const OTHER_BODY_PHRASE_RE = /(?:(?:他|她|其|对方)的?|(?:露出|放着|挂着|存着|收着|供着|藏着|摆着|挠|捏住?|含吮|舔吻?|摸|握住?|按压?|推开|涂抹|揉扯|解开|扯开)[^,.!?\n;"]{0,8})(?:长裙|裙摆|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|男子常服|男装|女装|喉结|胡茬|柱身|阳物|男根)/gu;
            for (const n of names) {
                const at = fc.indexOf(n);
                if (at < 0) continue;
                const tail = fc.slice(at + n.length);
                const m = tail.match(/^[^,.!?\n;"]{0,14}(?:说|称|道|自称|说明|表示|认为|以为|要求|坚持)[^,.!?\n;"]{0,16}?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                if (m && !OBJ_BEFORE_PRON_RE.test(m[0].slice(0, -1))) return m[1];
                const shortSpan = tail.slice(0, 18).replace(OTHER_BODY_PHRASE_RE, ' ');
                if (/长裙|裙摆|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|女修/u.test(shortSpan)) return '她';
                if (/喉结|胡茬|柱身|阳物|男根|男修/u.test(shortSpan)) return '他';
            }
        }
        return '';
    };
    const uniquePronounFor = (rawNpc, ownerId, names, fact = null) => {
        const g = genderFor(rawNpc, ownerId, names, fact);
        if (!g) return '';
        const state = getScenePronounState();
        const selfKey = clean(ownerId) || canonicalKeyFor(rawNpc);
        if (!state.activeKeys.includes(selfKey)) return '';
        const opp = oppositePronoun(g);
        for (const otherKey of state.activeKeys) {
            if (otherKey === selfKey) continue;
            const otherG = state.resolved.get(otherKey) || '';
            if (otherG === g) return '';
            if (otherG === opp) continue;
            const otherId = graph?.resolveNpcId?.(otherKey) || otherKey;
            const otherIsProtag = Boolean(otherId && graph?.isProtagonistId?.(otherId));
            if (otherIsProtag && (hasNarrSecondPerson || protagUsesFirstPerson)) continue;
            return '';
        }
        return g;
    };
    const otherNamesSameOrUnknownGender = (names, pron) => {
        const others = otherNamesFor(names);
        if (!pron) return others;
        const opp = oppositePronoun(pron);
        const state = getScenePronounState();
        return others.filter(o => {
            const key = canonicalKeyFor(o);
            const g = state.resolved.get(key) || '';
            return g !== opp;
        });
    };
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
        // Fast path: gender-marked pronoun uniquely bound to this character in the active scene
        // (e.g. "她" for sole female in 2-person scene, unaffected by opposite-gender partner mentions).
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
                    // Continuous 3rd-person floor where this character is only referred to by their unique pronoun.
                    return { contextStart: start, pronounNames: [...names, uniquePron] };
                }
            }
        }
        if (type !== 'ACTOR' && type !== 'WITNESS') return null;
        // Cold-start 2-person object-pronoun path: in [A, B], when named A acts directly on
        // object pronoun 他/她 ("洛玉衡抱着他" / "洛玉衡邀他一同"), that pronoun cannot be A.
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
        // 1. Prefer same paragraph (up to 600 chars back).
        const sameParaWin = Math.max(0, start - 600);
        const beforeSame = body.slice(sameParaWin, start);
        const paraBreak = beforeSame.lastIndexOf('\n\n');
        const sliceOffset = paraBreak >= 0 ? paraBreak + 2 : 0;
        const sameParaHit = findInSlice(sameParaWin, sliceOffset, beforeSame.slice(sliceOffset), false);
        if (sameParaHit) return sameParaHit;
        // 2. Fallback across paragraph breaks (up to 1400 chars back) only when
        //    no same-gender character, scene/time skip, or departure/sleep intervened.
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
        let lastStart = -1;
        let lastEnd = -1;
        let matchedSecondPerson = '';
        let matchedFirstPerson = '';
        let matchedThirdPerson = '';
        for (const n of names) {
            if (!n) continue;
            const pos = sameSentBefore.lastIndexOf(n);
            if (pos > lastStart) {
                lastStart = pos;
                lastEnd = pos + n.length;
                matchedSecondPerson = '';
                matchedFirstPerson = '';
                matchedThirdPerson = '';
            }
        }
        const narrBefore = narrativeBody.slice(sentStart, start);
        if (isProtag) {
            for (const m of narrBefore.matchAll(/你(?!们)|\byou\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedSecondPerson = m[0].toLowerCase();
                    matchedFirstPerson = '';
                    matchedThirdPerson = '';
                }
            }
        }
        if ((isCardSpeaker && cardUsesFirstPerson) || (isProtag && protagUsesFirstPerson)) {
            for (const m of narrBefore.matchAll(/我(?!们)|\bi\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedFirstPerson = m[0].toLowerCase();
                    matchedSecondPerson = '';
                    matchedThirdPerson = '';
                }
            }
        }
        if (uniquePron) {
            const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
            for (const m of narrBefore.matchAll(pRe)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedThirdPerson = uniquePron;
                    matchedSecondPerson = '';
                    matchedFirstPerson = '';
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
        let lastSubjectSelf = true; // candPos itself starts at the character's own mention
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
                // If another named character appears right before the blocked clause, don't blame self.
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
    // Stratified Tier-1 co-present participant (WITNESS & public interactive ACTOR):
    // for PUBLIC, non-concealed scene events, accept verified co-present participants
    // anchored in the same unbroken scene without a rigid verb whitelist, while strictly
    // blocking late arrivals, departures, sleep, remote mentions, subject-bound perception
    // blocks, and solo-action/speech misattribution to another character.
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
            // Public co-present ACTOR fallback requires the fact itself to involve this participant
            // and must NEVER steal another character's direct speech or solo pronoun/pro-drop action.
            const involvedInFact = names.some(n => content.includes(n))
                || (isProtag && /(?:你(?!们)|我(?!们)|(?<![其无别])他(?![们人日处方乡辈])|(?<![其])她(?!们)|\byou\b)/iu.test(content));
            if (!involvedInFact) return null;
            const otherNames = otherNamesFor(names);
            // Guard A: do not attribute another character's quoted speech to a non-speaker ACTOR.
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
            // Guard B1: pronoun-led sentence right after a same/unknown-gender OTHER character not in fact.content.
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
            // Guard B2: zero-subject sentence right after another character not in fact.content in the same paragraph.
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
        // Search both before start (-2800) and immediate post-quote reactions (+800),
        // strictly rejecting late arrivals and dialogue-only mentions.
        const winStart = Math.max(0, start - 2800);
        const winEnd = Math.min(body.length, quoteEnd + 800);
        const candidates = [];
        const pushCandidate = (absPos, len, kind) => {
            if (absPos < 0) return;
            if (absPos >= start && absPos < quoteEnd) return;
            // Skip bare "Name:" speaker header prefix unless this is the speaking card character.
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
                pos: absPos,
                len,
                kind,
                isAfter,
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
            for (const m of sliceNarr.matchAll(/你(?!们)|\byou\b/giu)) {
                pushCandidate(winStart + m.index, m[0].length, 'secondPerson');
            }
        }
        if ((isProtag && protagUsesFirstPerson) || (isCardSpeaker && cardUsesFirstPerson)) {
            for (const m of sliceNarr.matchAll(/我(?!们)|\bi\b/giu)) {
                pushCandidate(winStart + m.index, m[0].length, 'firstPerson');
            }
        }
        if (uniquePron) {
            const pRe = uniquePron === '她' ? SHE_RE_G : HE_RE_G;
            for (const m of sliceNarr.matchAll(pRe)) {
                pushCandidate(winStart + m.index, m[0].length, 'thirdPerson');
            }
        }
        if (!candidates.length) {
            // In 1v1 / dialogue-heavy RP replies, the character often speaks directly to the
            // protagonist ("你") inside dialogue with zero narrative mention of "你" outside quotes.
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
        // Prefer pre-quote anchors first, then nearest distance.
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
        // 1. Check immediate leading speaker attribution right before opening quote
        //    (allowing one preceding narration paragraph when dialogue starts on a new line).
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
                    // Dialogue starts on a fresh paragraph right after speaker's action line.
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
                    // Only treat an intervening other name as a new speaker subject if it
                    // follows a clause/sentence break (not when it is the direct object of the speaker).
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
        // 2. Check immediate trailing speaker tag right after outer closing quote: "……"陈墨低声说道。 / "……"她轻笑道。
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
    // Chinese pro-drop continuation: in a single-subject paragraph, sentence 2+
    // often drops both the character name and "他/她" (e.g. "苏晴推开门。放下伞后把请柬放到了桌角。").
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
    return (grant, fact, owner = null) => {
        if (grant.quote != null && typeof grant.quote !== 'string') return '引文格式无效';
        const rawQuote = clean(grant.quote);
        const type = grant.sourceType ?? 'WITNESS';
        const span = rawQuote
            ? (findQuoteSpan(body, rawQuote) || findPunctFlexibleSpan(rawQuote) || findEllipsisSpan(rawQuote) || findPublicGroundedSpan(rawQuote, fact, type, grant))
            : { start: 0, matched: '' };
        if (!span || rawQuote.length > 1800 || /[<>]/u.test(rawQuote)) return '本段正文没有这句引文';
        const start = span.start;
        const quote = span.matched;
        const narrativeQuote = quote ? narrativeBody.slice(start, start + quote.length) : narrativeBody;
        const ownerId = owner?.id || graph?.resolveNpcId?.(grant.npcId) || '';
        const isProtag = Boolean(ownerId && graph?.isProtagonistId?.(ownerId));
        const names = namesFor(grant.npcId, owner);
        const isCardSpeaker = Boolean(speakerNpcClean && !isProtag && (
            speakerNpcClean === clean(grant.npcId) ||
            (ownerId && speakerNpcClean === clean(ownerId)) ||
            names.includes(speakerNpcClean)
        ));
        const factContentClean = clean(fact?.content);
        const isRestrictedFact = Boolean(fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length ||
            (factContentClean && (concealed.test(factContentClean) || SOLO_OR_PRIVATE_RE.test(factContentClean))));
        const allowProtagFirstHere = protagUsesFirstPerson && !isRestrictedFact;
        const uniquePron = uniquePronounFor(grant.npcId, ownerId, names, fact);
        const protagThirdRefs = isProtag && uniquePron && hasSafePronounInSlice(narrativeQuote, start, uniquePron) ? [uniquePron] : [];
        const protagRefs = isProtag ? [
            ...protagSecondPerson(narrativeQuote),
            ...(allowProtagFirstHere ? speakerFirstPerson(narrativeQuote) : []),
            ...protagThirdRefs
        ] : [];
        const cardSpeakerRefs = isCardSpeaker && cardUsesFirstPerson ? speakerFirstPerson(narrativeQuote) : [];
        let dialogueMentionOnly = false;
        if (type === 'WITNESS' && quote) {
            // A provider can include the listener's *later* arrival or a
            // quoted mention in the excerpt itself. Neither proves perception.
            const refs = [...names, ...protagRefs, ...cardSpeakerRefs];
            if (refs.some(n => quote.includes(n)) && !refs.some(n => indexOfRef(narrativeQuote, n) >= 0)) {
                const factContent = clean(fact?.content);
                const isRestricted = Boolean(fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length ||
                    (factContent && (concealed.test(factContent) || SOLO_OR_PRIVATE_RE.test(factContent))));
                if (isRestricted) return '仅在对白中提及，无法证实目击';
                // For public spoken lines addressing a co-present character (e.g. "苏晴，明天开会"),
                // do not veto early — require physical co-presence in the narrative below.
                dialogueMentionOnly = true;
            }
            for (const n of refs) {
                const at = indexOfRef(narrativeQuote, n);
                if (at < 0) continue;
                const after = narrativeQuote.slice(at + n.length).split(/[.!?;\n]/u)[0];
                // Explicit observations have their own subject-aware checks
                // below. A denial in another person's clause cannot veto one.
                if ((perceptionBlocked.test(after.split(',', 1)[0]) && !observation.test(after)) ||
                    (at > 0 && /^(?:这时|这才|才|刚刚|刚|随后|此时|直到.{0,12}才)*(?:第一次)?(?:走进|抵达|赶到|到达|进场|到场|回到|返回)/u.test(after) &&
                    !observation.test(after) && overlaps(quote.slice(0, at), clean(fact?.content))))
                    return '事件发生时未能目击';
            }
        }
        let pronounInfo = null;
        if (quote && (dialogueMentionOnly || !names.some(n => quote.includes(n)))) {
            if (!dialogueMentionOnly && protagRefs.length) {
                pronounInfo = { contextStart: start, pronounNames: [...names, ...protagRefs], secondPerson: protagRefs.some(r => r === '你' || r === 'you') };
            } else if (!dialogueMentionOnly && cardSpeakerRefs.length) {
                pronounInfo = { contextStart: start, pronounNames: [...names, ...cardSpeakerRefs], firstPerson: true };
            } else {
                let witnessIssue = '';
                pronounInfo = (!dialogueMentionOnly && (
                    resolvePronounAntecedent(quote, start, names, type, uniquePron, grant.npcId, ownerId)
                    || resolveSameSentenceSubject(quote, start, names, type, fact, isProtag, isCardSpeaker, uniquePron)
                    || resolveQuotedSpeakerActor(quote, start, names, isProtag, isCardSpeaker, type, fact, uniquePron)
                    || resolveZeroSubjectContinuation(quote, start, names, grant.npcId, ownerId, isProtag, isCardSpeaker, type, fact, uniquePron)
                ))
                    || resolveCoPresentWitness(quote, start, names, grant.npcId, ownerId, isProtag, isCardSpeaker, type, fact,
                        reason => { witnessIssue = reason; return null; }, uniquePron);
                if (!pronounInfo && isProtag && (type === 'HEARSAY' || type === 'RUMOR_FALSE')) {
                    const winSlice = narrativeBody.slice(Math.max(0, start - 1400), Math.min(body.length, start + quote.length + 800));
                    if (dialogueAddressesProtag(quote, start, names, winSlice, fact)) {
                        pronounInfo = { contextStart: start, pronounNames: uniquePron ? [...names, uniquePron, '你', 'you'] : [...names, '你', 'you'], secondPerson: true };
                    }
                }
                if (!pronounInfo) return dialogueMentionOnly ? '仅在对白中提及，无法证实目击' : (witnessIssue || '引文未包含获知者');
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
        const sourceIsProtag = Boolean(told && sourceId && graph?.isProtagonistId?.(sourceId));
        const sourceIsCardSpeaker = Boolean(told && speakerNpcClean && !sourceIsProtag && (
            speakerNpcClean === clean(grant.sourceNpc) || (sourceId && speakerNpcClean === clean(sourceId)) || speakers.includes(speakerNpcClean)
        ));
        const sourceUniquePron = told ? uniquePronounFor(grant.sourceNpc, sourceId, speakers, fact) : '';
        const sourceProtagRefs = sourceIsProtag ? [
            ...protagSecondPerson(narrativeQuote),
            ...(protagUsesFirstPerson ? speakerFirstPerson(narrativeQuote) : []),
            ...(sourceUniquePron && hasSafePronounInSlice(narrativeQuote, start, sourceUniquePron) ? [sourceUniquePron] : [])
        ] : [];
        const sourcePronHit = Boolean(told && !sourceIsProtag && (
            (sourceIsCardSpeaker && cardUsesFirstPerson && speakerFirstPerson(narrativeQuote).length > 0) ||
            (sourceUniquePron && hasSafePronounInSlice(narrativeQuote, start, sourceUniquePron))
        ));
        let speakerQuotedExpansion = null;
        let hasSpeakerInQuote = speakers.some(n => quote.includes(n)) || sourceProtagRefs.length > 0 || sourcePronHit;
        if (quote && told && !hasSpeakerInQuote && speakers.length) {
            speakerQuotedExpansion = resolveQuotedSpeakerActor(quote, start, speakers, sourceIsProtag, sourceIsCardSpeaker, 'ACTOR', fact, sourceUniquePron);
            if (speakerQuotedExpansion) hasSpeakerInQuote = true;
        }
        const heardQuoteCheck = speakerQuotedExpansion?.expandedQuote || quote;
        if (quote && told && (!hasSpeakerInQuote || !heard || !heardMatchesQuote(heardQuoteCheck, heard, isRestrictedFact) || normalizeQuoteText(heard) === normalizeQuoteText(heardQuoteCheck))) {
            return '引文缺少传话者或实际听到的内容';
        }
        const effectiveSpeakers = [
            ...speakers,
            ...sourceProtagRefs,
            ...(sourceUniquePron ? [sourceUniquePron] : [])
        ];
        const listenerRefs = pronounInfo ? [...new Set([...names, ...pronounInfo.pronounNames])] : (protagRefs.length ? [...names, ...protagRefs] : (cardSpeakerRefs.length ? [...names, ...cardSpeakerRefs] : names));
        if (quote && told && listenerRefs.some(n => {
            const hay = (protagRefs.includes(n) || cardSpeakerRefs.includes(n) || n === '你' || n === 'you' || n === '我' || n === 'i' || n === '他' || n === '她') ? narrativeQuote : quote;
            const at = indexOfRef(hay, n);
            if (at < 0) return false;
            const after = quote.slice(at + n.length).trimStart();
            const match = after.match(/^(?:告诉|转告|通知|告知|提醒|叮嘱|told\b|informed\b)了?\s*/u);
            return match && effectiveSpeakers.some(s => {
                const rest = after.slice(match[0].length);
                return s === '你' ? /^你(?!们)/u.test(rest) : s === 'you' ? /^you\b/i.test(rest) : (s === '我' ? /^我(?!们)/u.test(rest) : (s === '他' ? /^他(?!们)/u.test(rest) : (s === '她' ? /^她(?!们)/u.test(rest) : rest.startsWith(s))));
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
                if (evalQuote && (inDialogueBefore(evalStart) ||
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
