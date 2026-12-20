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
const perceived = /(?:看见|看到|看清|见到|目击|目睹|察觉|发现|认出|听见|听清|听到|得知|知道|获悉|推断|猜到|推测|\b(?:saw|heard|noticed|learned)\b)/u;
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

// One verifier per filtered scene/source. Never use approximate n-gram quote
// matching here: losing a single 没 can reverse the entire observation.
export function npcGrantVerifier(prose, graph = null, knownRoster = []) {
    const body = clean(prose);
    const people = new Map();
    const namesFor = (raw, known) => {
        if (people.has(raw)) return people.get(raw);
        const id = graph?.resolveNpcId?.(raw);
        const npc = known || graph?.npcs?.get(id);
        const aliases = [npc?.name, ...(npc?.aliases || [])].filter(n => n && (!graph || graph.resolveNpcId?.(n) === id));
        const names = [...new Set([raw, id, ...aliases].map(clean).filter(Boolean))];
        people.set(raw, names);
        return names;
    };
    const otherNamesFor = (names) => {
        const own = new Set(names);
        const out = new Set();
        const add = (raw) => {
            const c = clean(raw);
            if (c && c.length >= 2 && !own.has(c) && !names.some(n => n.includes(c))) out.add(c);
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
        const windowStart = Math.max(0, start - 260);
        const beforeFull = body.slice(windowStart, start);
        const paraBreak = beforeFull.lastIndexOf('\n\n');
        const sliceOffset = paraBreak >= 0 ? paraBreak + 2 : 0;
        const before = beforeFull.slice(sliceOffset);
        let lastStart = -1;
        let lastEnd = -1;
        for (const n of names) {
            if (!n) continue;
            const pos = before.lastIndexOf(n);
            if (pos > lastStart) {
                lastStart = pos;
                lastEnd = pos + n.length;
            }
        }
        if (lastStart < 0) return null;
        const between = before.slice(lastEnd);
        if (otherNames.some(other => between.includes(other))) return null;
        const contextStart = windowStart + sliceOffset + lastStart;
        const pronounNames = ['她', '他', '对方'].filter(p => quote.includes(p));
        return { contextStart, pronounNames };
    };
    return (grant, fact, owner = null) => {
        if (grant.quote != null && typeof grant.quote !== 'string') return '引文格式无效';
        const rawQuote = clean(grant.quote);
        const span = rawQuote ? findQuoteSpan(body, rawQuote) : { start: 0, matched: '' };
        if (!span || rawQuote.length > 1800 || /[<>]/u.test(rawQuote)) return '本段正文没有这句引文';
        const start = span.start;
        const quote = span.matched;
        const names = namesFor(grant.npcId, owner);
        const type = grant.sourceType;
        let pronounInfo = null;
        if (quote && !names.some(n => quote.includes(n))) {
            pronounInfo = resolvePronounAntecedent(quote, start, names, type);
            if (!pronounInfo) return '引文未包含获知者';
        }
        const told = type === 'HEARSAY' || type === 'RUMOR_FALSE';
        const version = clean(grant.distortedContent);
        const heard = told ? version : '';
        const speakers = told ? namesFor(grant.sourceNpc) : [];
        if (quote && told && (!speakers.some(n => quote.includes(n)) || !heard || !includesQuote(quote, heard) || normalizeQuoteText(heard) === normalizeQuoteText(quote))) {
            return '引文缺少传话者或实际听到的内容';
        }
        if (quote && told && names.some(n => {
            const at = quote.indexOf(n);
            if (at < 0) return false;
            const after = quote.slice(at + n.length).trimStart();
            const match = after.match(/^(?:告诉|转告|通知|告知|提醒|叮嘱|told\b|informed\b)了?\s*/u);
            return match && speakers.some(s => after.slice(match[0].length).startsWith(s));
        })) return '引文中的传话方向相反';
        if (quote && type === 'INFERRED' && (!version || !includesQuote(quote, version) || normalizeQuoteText(version) === normalizeQuoteText(quote))) {
            return '引文缺少角色实际推断的内容';
        }
        let topic = heard || (type === 'INFERRED' && version) || clean(fact?.content);
        for (const name of names) topic = topic.replaceAll(name, ' ');
        topic = topic.replace(/[.,;!?"]/gu, ' ').trim();
        const subjectNames = pronounInfo ? pronounInfo.pronounNames : names;
        if (quote && (type === 'WITNESS' || type === 'ACTOR')) {
            const cue = clean(grant.noticedCue);
            if (type === 'WITNESS' && (fact?.subtle || fact?.requiresAbilities?.length) && (!cue || !includesQuote(quote, cue))) {
                return '引文缺少观察线索';
            }
            if (fact?.isSecret && !overlaps(quote, topic)) return '引文没有对应的秘密';
            if (!perceived.test(quote) && subjectNames.some(n => {
                const at = quote.indexOf(n);
                return at >= 0 && onlyPresence.test(quote.slice(at + n.length).split(/[,.!?\n;]/u)[0]);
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
            const contextQuote = body.slice(pronounInfo.contextStart, start + quote.length);
            if (contradiction(body, pronounInfo.contextStart, contextQuote, names, topic, {type, heard}) ||
                contradiction(body, start, quote, pronounInfo.pronounNames, topic, {type, heard})) {
                return '正文与获知方式冲突';
            }
            return '';
        }
        if (contradiction(body, start, quote, names, topic, {type, heard}) ||
            (told && contradiction(body, start, quote, speakers, topic, {speaker:true, type, heard}))) {
            return '正文与获知方式冲突';
        }
        return '';
    };
}
