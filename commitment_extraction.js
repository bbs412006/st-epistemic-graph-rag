// A model may propose a change, but the current branch's prose must support it.
// Use the same checks for inline, silent and archival extraction.
const text = s => typeof s === 'string' ? s.trim() : '';
const canon = s => text(s).normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');
const array = xs => Array.isArray(xs) ? xs : [];
const unique = xs => [...new Set(xs.filter(Boolean))];
const live = c => ['open', 'progress', 'partial'].includes(c.status);
const statusOf = { progress:'progress', partial:'partial', fulfill:'fulfilled', cancel:'cancelled', breach:'breached' };
const aliases = { fulfilled:'fulfill', cancelled:'cancel', canceled:'cancel', breached:'breach' };

const agreed = /约定|约好|约在|约了|相约|说好|说定|定下|定好|答应|同意|商定|约妥|约法|承诺|许诺|保证|发誓|立誓|签订|一言为定|不见不散|\b(?:agreed|promised|pledged|vowed)\b/iu;
const changed = /改期|改约|改在|改为|改成|改到|改至|延后|推迟|延期|顺延|提前到|提前至|变更|另约|换到|换成|\brescheduled\b/iu;
const cancelled = /取消|作废|撤销|撤回|解除|不作数|不再作数|算了|解约|\bcancel(?:l)?ed\b/iu;
const breached = /违约|失约|爽约|毁约|食言|背约|违背|\b(?:broke (?:his |her |their |the )?promise|breached)\b/iu;
const partial = /部分|一半|半数|一部分|第一批|首批|首款|首期|第一[步份件笔]|分期|仅[交送还付]|只[交送还付]|还剩|余下|剩下|\b(?:partially|half|first installment)\b/iu;
const progressing = /开始|着手|筹备|正在|已准备|准备好了?|已出发|找到|拿到|取到|办到|进展|已到达|已抵达|赶往|动身|\b(?:started|began|preparing)\b/iu;
const done = /兑现|履行|履约|办妥|完成|办完|交付|交给|交还|交回|交到|交出|递给|递交|送达|送到|送给|付清|结清|还给|归还|还清|偿还|交齐|收齐|收到|如约|赴约|碰面|会合|见了面|见面了|见到了|取回了|\b(?:fulfilled|completed|paid|gave|delivered|returned|met)\b/iu;
const uncertain = /[?？]|假如|假设|倘若|要是|如果|万一|想象|梦见|梦到|假装|佯装|谎称|谎报|误以为|以为|猜测|可能|或许|也许|似乎|好像|据说|听说|传闻|据传|回忆|记得|回想|想起|提起|提到|重提|提醒|复述|原本|当初|打算|计划|想要|试图|差点|差一点|险些|是否|准备(?:要|把|将|去|明天|交|还|履行|兑现|取消|改期)|将要|将会|即将|\b(?:if|might|possibly|would|plan(?:ned)?|pretended|recalled|rumou?r(?:ed)?|reminded)\b/iu;
const denied = /没[有能]?|并非|并不|不曾|不能|不会|尚未|还未|未曾|未能|未[按如约履兑交还取消完付见达告诉]|拒绝|否认|无法|别再|不要|不[交还履兑取完赴告]|\b(?:not|never|didn't|hasn't|without)\b/iu;
const communicated = /告诉|告知|转告|通知|转述|得知|获悉|听到|听见|知晓|收到了?.{0,12}(?:信件|消息|来信|通知)|\b(?:told|informed|notified|learned)\b/iu;

// A lookup hint for legacy rows, never sufficient proof of an undertaking.
export function isNewPromise(value) {
    return agreed.test(text(value));
}

function supportedAction(action, quote, prose) {
    if (quote.length < 4 || quote.length > 1000 || /[<>]/.test(quote)) return false;
    const i = prose.indexOf(quote);
    if (i < 0) return false;
    // An excerpt can omit a preceding "没有" or a final question mark.
    const left = prose.slice(0, i).split(/[。！？；.!?;\n]/u).pop();
    const right = /[。！？；.!?;\n]$/u.test(quote) ? '' : prose.slice(i + quote.length).match(/^[^。！？；.!?;\n]*[?？]?/u)[0];
    const sentence = left + quote + right;
    if (action === 'add') {
        // A condition may be part of the undertaking itself.
        const at = sentence.search(agreed);
        return at >= 0 && isNewPromise(quote) && !uncertain.test(sentence.slice(0, at)) &&
            !denied.test(sentence.slice(0, at)) && !/[?？]|没有答应|未答应|尚未同意|没有同意|并未接受|未接受|只[是有]?提议|提出建议|提议|作废|取消|履行|兑现|改期/.test(sentence);
    }
    const claim = action === 'partial' ? sentence.split(/[，,](?:但|尚|还|余|其余|剩|另)/u)[0] : sentence;
    if (uncertain.test(claim) || denied.test(claim) || /提议|提出|建议|想要|考虑|打算|准备在|将于|会在|\bwill\b/iu.test(claim)) return false;
    if (action === 'inform') return communicated.test(quote);
    if (action === 'reschedule') return changed.test(quote) && !cancelled.test(sentence);
    // "取消了明晚的约定" is an action now, "明晚再取消" is a plan.
    const future = /明天|明日|明晚|后天|下周|\btomorrow\b/iu;
    if (action === 'cancel') return cancelled.test(quote) && !future.test(sentence.slice(0, sentence.search(cancelled)));
    if (future.test(sentence)) return false;
    if (action === 'breach') return breached.test(quote);
    if (cancelled.test(sentence) || breached.test(sentence) || changed.test(sentence)) return false;
    if (action === 'progress') return progressing.test(quote);
    if (action === 'partial') return partial.test(quote) && (done.test(claim) || /交了|还了|付了|送了|做了/.test(claim));
    if (agreed.test(sentence) && !/兑现|履行|完成|如约|按约|按照约定|按承诺|已[经把将交付归]/.test(sentence)) return false;
    return done.test(quote) && !partial.test(sentence) &&
        !/还在|正在|准备|尚欠|仍欠|将[交还履兑现]|要[交还履兑]|会[交还履兑]|再[交还履兑]/.test(sentence);
}

function names(graph, id) {
    const p = graph.personas.get(id);
    if (p) return [p.name, ...array(p.aliases)].filter(n => n && !graph.npcs.has(n));
    return unique([id, graph.npcs.get(id)?.name, ...array(graph.getUniqueAliasesForNpc?.(id))]);
}

function groundedPerson(graph, id, quote, fact, floor, context, action) {
    const persona = graph.personas.has(id);
    if (fact) {
        const edge = persona ? graph.personaEvidenceAt(id, fact.id, floor) : graph.knowledgeAt(id, fact.id, floor);
        if (!edge || fact.authorRevoked?.includes(id) || edge.forgotten || edge.confidence === 0 || edge.conflictRumor ||
            edge.learnedAtMsg !== floor) return false;
        if (action === 'inform' && edge.sourceType === 'HEARSAY') {
            return !!(edge.sourceNpc && edge.distortedContent && quote.includes(edge.distortedContent));
        }
        return !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
    }
    const named = names(graph, id).find(n => quote.includes(n));
    if (named) {
        const after = quote.slice(quote.indexOf(named) + named.length);
        return !/^(?:当时|还|仍|却|已|已经|早已|并|根本|完全)*(?:不在场|不在这里|缺席|不知情|不知此事|不知道|不清楚|一无所知|离开|离场|毫不知情|听不见|听不到|没[有能]?听)/u.test(after);
    }
    // In clear two-party dialogue allow a named speaker and a single addressee.
    // Never map an ambiguous pronoun to an entire cast.
    if (context.length !== 1 || !graph.personaIdAtFloor(floor) || !/[我你](?!们)/u.test(quote)) return false;
    if (persona) return id === graph.personaIdAtFloor(floor) &&
        (names(graph,context[0]).some(n => quote.includes(n)) || (/我/.test(quote) && /你/.test(quote)));
    return id === context[0] && /我/.test(quote) && /你/.test(quote);
}

// Match a concrete subject, never just the name of a participant or "约定".
function sharedSubject(record, quote, omit) {
    if (array(record.triggerItems).some(item => quote.includes(item))) return true;
    let subject = text(record.content);
    for (const n of omit) subject = subject.replaceAll(n, ' ');
    subject = subject.replace(/承诺|约定|约好|如约|兑现|履行|完成|答应|取消|明天|明日|明晚|今日|今天|已经|到了|时候|改期|交给|还给|归还|交付|送到|这件事|之前|当初|延期|改到|改在/g, ' ');
    const target = canon(quote);
    for (const [word] of subject.toLowerCase().matchAll(/[\p{L}\p{N}]{2,}/gu)) {
        if (/^[a-z]+$/i.test(word)) {
            if (word.length > 3 && target.includes(word)) return true;
            continue;
        }
        for (let i = 0; i < word.length - 1; i++) if (target.includes(word.slice(i, i + 2))) return true;
    }
    return Boolean(record.triggerLocation && quote.includes(record.triggerLocation));
}

function findTarget(graph, rows, action, id, knowers, fields, quote) {
    const candidates = rows.filter(c => {
        if (id && c.id !== id) return false;
        if (action !== 'inform' && !live(c)) return false;
        const parties = [...c.knowers, ...array(c.withNpcs)];
        if (action !== 'inform' && !knowers.some(n => parties.includes(n))) return false;
        if (fields.withNpcs.length && !fields.withNpcs.some(n => parties.includes(n))) return false;
        if (action !== 'reschedule') {
            if (c.triggerTime && fields.triggerTime && canon(c.triggerTime) !== canon(fields.triggerTime)) return false;
            if (c.triggerLocation && fields.triggerLocation && canon(c.triggerLocation) !== canon(fields.triggerLocation)) return false;
        }
        const omit = parties.flatMap(n => names(graph,n));
        const concrete = sharedSubject(c, quote, omit);
        if (!id) {
            // The same location, object, or two characters of a name do not
            // identify an undertaking. Require the actual terms as well.
            if (!concrete || !fields.content) return false;
            const terms = s => canon(omit.reduce((v,n) => v.replaceAll(n,''), s));
            const before = terms(c.content), after = terms(fields.content);
            if (Math.min(before.length,after.length) < 2 || !(before.includes(after) || after.includes(before))) return false;
            if (c.triggerItems?.length && !c.triggerItems.some(item => quote.includes(item))) return false;
            return true;
        }
        if (action === 'fulfill' || action === 'partial') {
            if (c.triggerItems?.length && !c.triggerItems.some(item => quote.includes(item)) && !/兑现|履行|履约|完成/.test(quote)) return false;
        }
        return concrete || /约定|约好|承诺|约会|履约|兑现|如约|赴约|约期|之约|约了|约在|改期|失约|违约|爽约|毁约|食言|\b(?:promise|appointment)\b/iu.test(quote);
    });
    return candidates.length === 1 ? candidates[0] : null;
}

function reschedule(c, fields, quote, storyTime) {
    const patch = {};
    for (const key of ['triggerTime','triggerLocation','condition']) {
        const value = fields[key];
        const resetDate = key === 'triggerTime' && storyTime && storyTime !== c.createdStoryTime &&
            /今天|今晚|明[晚早日天]|次日|后天|[天日]后/u.test(value);
        if (!value || (!resetDate && value === c[key]) || !quote.includes(value)) continue;
        patch[key] = value;
    }
    if (!Object.keys(patch).length) return null;
    if (patch.triggerTime) patch.createdStoryTime = storyTime;
    return patch;
}

function informed(graph, c, knowers, floor, quote, fact) {
    const current = id => {
        const own = graph.listCommitments({atFloor:floor,npcId:id}).find(row => row.id === c.id);
        return own && own.status === c.status && own.content === c.content && own.triggerTime === c.triggerTime &&
            own.createdStoryTime === c.createdStoryTime &&
            own.triggerLocation === c.triggerLocation && own.condition === c.condition;
    };
    const senders = c.knowers.filter(current).flatMap(id => names(graph,id)).filter(n => quote.includes(n));
    if (!senders.length) return [];
    const proof = { fulfilled:done, cancelled, breached, partial, progress:progressing };
    if (proof[c.status] && !proof[c.status].test(quote)) return [];
    if (c.status === 'open' && c.triggerTime && !quote.includes(c.triggerTime)) return [];
    return knowers.filter(id => {
        if (current(id) || !graph.listCommitments({atFloor:floor,npcId:id}).some(r=>r.id===c.id)) return false;
        const edge = fact && (graph.personas.has(id) ? graph.personaEvidenceAt(id,fact.id,floor) : graph.knowledgeAt(id,fact.id,floor));
        let speakers = senders;
        if (edge?.sourceType === 'HEARSAY') {
            if (!current(edge.sourceNpc)) return false;
            speakers = senders.filter(s=>names(graph,edge.sourceNpc).includes(s));
            const heard = edge.distortedContent;
            if (!heard || denied.test(heard) || uncertain.test(heard) ||
                (proof[c.status] && !proof[c.status].test(heard)) ||
                !sharedSubject(c,heard,senders)) return false;
            if (c.status === 'open' && c.triggerTime && !heard.includes(c.triggerTime)) return false;
        }
        return names(graph,id).some(n => {
            const at = quote.indexOf(n);
            if (at < 0) return false;
            const prefix = quote.slice(0,at), tail = quote.slice(at+n.length);
            return speakers.some(s => (prefix.includes(s) &&
                (/(?:告诉|告知|转告|通知|转述给|\btold|\binformed|\bnotified)了?\s*$/iu.test(prefix) ||
                (/(?:对|向|给)$/.test(prefix) && /^(?:说|讲|转述|发来)/.test(tail)))) ||
                (tail.includes(s) && /^(?:从|听到|听见|收到)/.test(tail)));
        });
    });
}

function fieldsFor(change, resolve) {
    return {
        content:text(change.content), withNpcs:resolve(change.withNpcs),
        triggerLocation:text(change.triggerLocation), triggerTime:text(change.triggerTime),
        condition:text(change.condition), triggerItems:unique(array(change.triggerItems).map(text))
    };
}

export function applyCommitmentChanges(graph, changes, {
    floor, storyTime = '', prose = '', contextNpcs = [], resolvePerson, factIds = new Map(), source = 'realtime'
} = {}) {
    if (!Number.isSafeInteger(floor) || floor < 0 || typeof resolvePerson !== 'function') return 0;
    const resolve = values => unique(array(values).map(text).filter(Boolean).map(n => resolvePerson(n)));
    const context = resolve(contextNpcs).filter(id => graph.npcs.has(id));
    let count = 0;
    for (const change of array(changes)) {
        if (!change || typeof change !== 'object') continue;
        const raw = text(change.action).toLowerCase() || 'add';
        const action = Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
        if (!Object.hasOwn(statusOf, action) && !['add','reschedule','inform'].includes(action)) continue;
        const rawId = text(change.id);
        const id = action === 'add' || graph.commitments.has(rawId) ? rawId : rawId.replace(/^(?:#|id=)/i,'');
        const quote = text(change.quote);
        const ref = typeof change.factId === 'number' ? String(change.factId) : text(change.factId);
        const fact = ref ? graph.facts.get(factIds.get(ref)) : null;
        if ((source === 'backfill' && !ref) || (ref && (!fact || fact.messageId !== floor || graph.isFactSourceDeleted(fact)))) continue;
        const factId = fact?.id || null;
        const fields = fieldsFor(change, resolve);
        // P28 did not request an excerpt for inline additions. This exception
        // never accepts a submitted but unverified quote, a backfill or an edit.
        const legacy = action === 'add' && change.quote == null && !ref && source === 'realtime';
        if (!legacy && !supportedAction(action, quote, text(prose))) continue;
        let knowers = resolve(change.knowers);
        if (!legacy) knowers = knowers.filter(n => groundedPerson(graph, n, quote, fact, floor, context, action));
        if (!knowers.length) continue;
        const rows = graph.listCommitments({ atFloor:floor });
        if (action === 'add') {
            const label = canon(fields.content);
            if (!label || fields.content.length > 180) continue;
            if (!legacy) {
                const omit = [...knowers,...fields.withNpcs].flatMap(n => names(graph,n));
                if (!sharedSubject({content:fields.content},quote,omit)) continue;
                fields.triggerItems = fields.triggerItems.filter(item => quote.includes(item));
                for (const key of ['triggerTime','triggerLocation','condition']) {
                    if (!quote.includes(fields[key])) fields[key] = '';
                }
            }
            if (rows.some(c => {
                if (!live(c) && c.createdAtMsg !== floor) return false;
                // A second extraction may replay the same add after another
                // segment has already modified the commitment on this floor.
                const original = graph.commitments.get(c.id)?.history?.[0];
                if (c.createdAtMsg === floor && original && (!quote || original.quote === quote) &&
                    original.knowers.some(n => knowers.includes(n)) && canon(original.content) === label) return true;
                if (canon(c.content) !== label || !c.knowers.some(n => knowers.includes(n))) return false;
                if (['triggerTime','triggerLocation','condition'].some(key => fields[key] && c[key] && fields[key] !== c[key])) return false;
                return !fields.withNpcs.length || !c.withNpcs?.length || c.withNpcs.some(n => fields.withNpcs.includes(n));
            })) continue;
            if (graph.addCommitment({ ...fields, id, knowers, createdAtMsg:floor, createdStoryTime:storyTime, factId, quote, source })) count++;
            continue;
        }

        const c = findTarget(graph, rows, action, id, knowers, fields, quote);
        if (!c) continue;
        let patch = {};
        if (action === 'inform') {
            knowers = informed(graph,c,knowers,floor,quote,fact);
            // A report conveys only what was said, not the rest of the sender's terms.
            for (const k of ['triggerTime','triggerLocation','condition']) {
                if (c[k] && quote.includes(c[k])) patch[k] = c[k];
            }
            if (patch.triggerTime) patch.createdStoryTime = c.createdStoryTime;
            if (!knowers.length) continue;
        } else if (action === 'reschedule') {
            patch = reschedule(c, fields, quote, storyTime);
            if (!patch) continue;
        }
        const status = statusOf[action] || c.status;
        if (c.status === 'partial' && status === 'progress') continue;
        if (graph.commitments.get(c.id)?.history?.some(r =>
            r.floor === floor && r.quote === quote && r.status === status && knowers.every(n => r.knowers.includes(n)))) continue;
        if (graph.resolveCommitment(c.id, { status, floor, knowers, patch, quote, factId, source, keepStatus:action === 'reschedule', inform:action === 'inform' })) count++;
    }
    return count;
}
