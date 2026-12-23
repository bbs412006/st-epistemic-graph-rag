import { handoverRefused } from './encounter_action.js';
import { findQuoteSpan, includesQuote, normalizeQuoteText } from './quote_match.js';

// Only for model-generated grants. Imports, author edits, and existing knowledge
// keep their own provenance. A rejected observation never invalidates the fact.
const clean = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase()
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
const indexOfRef = (text, ref) => {
    if (ref === '你') return text.search(/你(?!们)/u);
    if (ref === 'you') return text.search(/\byou\b/i);
    return text.indexOf(ref);
};

// One verifier per filtered scene/source. Never use approximate n-gram quote
// matching here: losing a single 没 can reverse the entire observation.
export function npcGrantVerifier(prose, graph = null, knownRoster = []) {
    const body = clean(prose);
    const narrativeBody = body.replace(/"[^"]*(?:"|$)/gu, m => ' '.repeat(m.length));
    const ELLIPSIS_UNSAFE_GAP_RE = /(?:没(?:有|能)?|未(?:能|曾)?|并非|并不|不曾|不能|无法|否[认决]|拒绝|如果|假如|假设|要是|若是|假装|梦见|想象|本以为|以为|怀疑|听说|据说|传言|传闻|离开|离场|缺席|不在场|熟睡|沉睡|睡着|昏睡|昏迷|不省人事|失去意识|\b(?:not|never|didn't|did not|couldn't|if|pretend\w*|imagined|dreamed)\b)/iu;
    const findEllipsisSpan = (rawQuote) => {
        if (!rawQuote || !rawQuote.includes('…')) return null;
        const segs = rawQuote.split('…').map(s => s.trim()).filter(Boolean);
        if (segs.length < 2 || segs.length > 4) return null;
        if (segs.some(s => s.length < 2 || !/[\p{L}\p{N}]/u.test(s))) return null;
        if (segs.reduce((sum, s) => sum + s.length, 0) < 6) return null;
        let searchFrom = 0;
        for (let tries = 0; tries < 8 && searchFrom < body.length; tries++) {
            const firstHit = findQuoteSpan(body.slice(searchFrom), segs[0]);
            if (!firstHit) break;
            const firstStart = searchFrom + firstHit.start;
            let cursor = searchFrom + firstHit.end;
            let matchedAll = true;
            for (let k = 1; k < segs.length; k++) {
                const winEnd = Math.min(body.length, cursor + 240);
                const nextHit = findQuoteSpan(body.slice(cursor, winEnd), segs[k]);
                if (!nextHit) { matchedAll = false; break; }
                const gap = body.slice(cursor, cursor + nextHit.start);
                if (gap.includes('\n\n') || ELLIPSIS_UNSAFE_GAP_RE.test(gap)) { matchedAll = false; break; }
                cursor = cursor + nextHit.end;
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
    const people = new Map();
    const namesFor = (raw, known) => {
        if (people.has(raw)) return people.get(raw);
        const id = graph?.resolveNpcId?.(raw);
        const npc = known || graph?.npcs?.get(id);
        const aliases = [npc?.name, ...(npc?.aliases || [])].filter(n => n && (!graph || graph.resolveNpcId?.(n) === id));
        const rawClean = clean(raw);
        const includeRaw = rawClean && !(id && id !== raw && PROTAG_TOKENS.has(rawClean));
        const primary = String(npc?.name || raw || '').trim().split(/[·•・\s]+/)[0];
        const includePrimary = primary && primary.length >= 2 && primary !== (npc?.name || raw) &&
            !PROTAG_TOKENS.has(clean(primary)) && !graph?.isContextualAlias?.(primary);
        const names = [...new Set([includeRaw ? raw : '', id, ...aliases, includePrimary ? primary : ''].map(clean).filter(Boolean))];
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
    const resolveSameSentenceSubject = (quote, start, names, type, fact, isProtag = false) => {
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
        for (const n of names) {
            if (!n) continue;
            const pos = sameSentBefore.lastIndexOf(n);
            if (pos > lastStart) {
                lastStart = pos;
                lastEnd = pos + n.length;
                matchedSecondPerson = '';
            }
        }
        if (isProtag) {
            const narrBefore = narrativeBody.slice(sentStart, start);
            for (const m of narrBefore.matchAll(/你(?!们)|\byou\b/giu)) {
                if (m.index > lastStart) {
                    lastStart = m.index;
                    lastEnd = m.index + m[0].length;
                    matchedSecondPerson = m[0].toLowerCase();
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
            pronounNames: matchedSecondPerson ? [...names, matchedSecondPerson] : names,
            sameSentence: true,
            ...(matchedSecondPerson ? { secondPerson: true, secondPersonRefs: [matchedSecondPerson] } : {}),
            expandedQuote: body.slice(contextStart, start + quote.length)
        };
    };
    return (grant, fact, owner = null) => {
        if (grant.quote != null && typeof grant.quote !== 'string') return '引文格式无效';
        const rawQuote = clean(grant.quote);
        const span = rawQuote ? (findQuoteSpan(body, rawQuote) || findEllipsisSpan(rawQuote)) : { start: 0, matched: '' };
        if (!span || rawQuote.length > 1800 || /[<>]/u.test(rawQuote)) return '本段正文没有这句引文';
        const start = span.start;
        const quote = span.matched;
        const narrativeQuote = quote ? narrativeBody.slice(start, start + quote.length) : narrativeBody;
        const ownerId = owner?.id || graph?.resolveNpcId?.(grant.npcId) || '';
        const isProtag = Boolean(ownerId && graph?.isProtagonistId?.(ownerId));
        const names = namesFor(grant.npcId, owner);
        const protagRefs = isProtag ? protagSecondPerson(narrativeQuote) : [];
        const type = grant.sourceType ?? 'WITNESS';
        let pronounInfo = null;
        if (quote && !names.some(n => quote.includes(n))) {
            if (protagRefs.length) {
                pronounInfo = { contextStart: start, pronounNames: protagRefs, secondPerson: true };
            } else {
                pronounInfo = resolvePronounAntecedent(quote, start, names, type)
                    || resolveSameSentenceSubject(quote, start, names, type, fact, isProtag);
                if (!pronounInfo) return '引文未包含获知者';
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
        const listenerRefs = protagRefs.length ? [...names, ...protagRefs] : names;
        if (quote && told && listenerRefs.some(n => {
            const hay = protagRefs.includes(n) ? narrativeQuote : quote;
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
        const subjectNames = pronounInfo ? pronounInfo.pronounNames : (protagRefs.length ? [...names, ...protagRefs] : names);
        if (type === 'WITNESS' || type === 'ACTOR') {
            const content = clean(fact?.content);
            const restricted = content && (fact?.isSecret || concealed.test(content));
            if (version && (!evalQuote || !includesQuote(evalQuote, version))) {
                // Older models sometimes quote the listener's reaction to
                // the immediately preceding direct speech, not the speech.
                const received = type === 'WITNESS' && !restricted &&
                    body.slice(0, start).endsWith('"' + version + '"') &&
                    listenerRefs.some(n => {
                        const hay = protagRefs.includes(n) ? narrativeQuote : quote;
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
                const hay = protagRefs.includes(n) ? evalNarrativeQuote : evalQuote;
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
            if (pronounInfo.sameSentence) {
                if (contradiction(body, evalStart, evalQuote, names, topic, {type, heard}) ||
                    (pronounInfo.secondPersonRefs?.length && contradiction(narrativeBody, evalStart, evalNarrativeQuote, pronounInfo.secondPersonRefs, topic, {type, heard}))) {
                    return '正文与获知方式冲突';
                }
                return '';
            }
            if (pronounInfo.secondPerson) {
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
            (told && contradiction(body, start, quote, speakers, topic, {speaker:true, type, heard})) ||
            (told && sourceProtagRefs.length && contradiction(narrativeBody, start, narrativeQuote, sourceProtagRefs, topic, {speaker:true, type, heard}))) {
            return '正文与获知方式冲突';
        }
        return '';
    };
}
