import { mismatchedCommitmentDay, sameCommitmentMoment } from './commitment_time.js';
// A model may propose a change, but the current branch's prose must support it.
// Use the same checks for inline, silent and archival extraction.
import { findQuoteSpan } from './quote_match.js';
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
const done = /放回|兑现|履行|履约|办妥|完成|办完|交付|交给|交还|交回|交到|交出|递给|递交|送达|送到|送给|付清|结清|还给|归还|还清|偿还|交齐|收齐|收到|如约|赴约|碰面|会合|见了面|见面了|见到了|取回了|\b(?:fulfilled|completed|paid|gave|delivered|returned|met)\b/iu;
const uncertain = /[?？]|假如|假设|倘若|要是|如果|万一|想象|梦见|梦到|假装|佯装|谎称|谎报|误以为|以为|猜测|可能|或许|也许|似乎|好像|据说|听说|传闻|据传|回忆|记得|回想|想起|提起|提到|重提|提醒|复述|原本|当初|打算|计划|想要|试图|差点|差一点|险些|是否|准备(?:要|把|将|去|明天|交|还|履行|兑现|取消|改期)|将要|将会|即将|\b(?:if|might|possibly|would|plan(?:ned)?|pretended|recalled|rumou?r(?:ed)?|reminded)\b/iu;
const denied = /没[有能]?|并非|并不|不曾|不能|不会|尚未|还未|未曾|未能|未[按如约履兑交还取消完付见达告诉]|拒绝|否认|无法|别再|不要|不[交还履兑取完赴告]|\b(?:not|never|didn't|hasn't|without)\b/iu;
const communicated = /告诉|告知|转告|通知|转述|得知|获悉|听到|听见|知晓|收到了?.{0,12}(?:信件|消息|来信|通知)|\b(?:told|informed|notified|learned)\b/iu;

// A lookup hint for legacy rows, never sufficient proof of an undertaking.
export function isNewPromise(value) {
    return agreed.test(text(value));
}

// A statement that someone might, will, or is said to have performed an
// action is not proof of the action. Inspect the surrounding sentence too.
// Strip a leading narrative time-jump opener (e.g. "次日清晨，…") so completed
// actions on the next day are not mistaken for future plans ("承诺次日归还").
const sceneTimeOpener = /^(?:\s*(?:到了|直到|直至))?(?:次日|翌日)(?:清晨|清早|一早|早晨|早上|上午|中午|正午|午后|下午|傍晚|黄昏|入夜|晚上|晚间|夜里|夜间|深夜|午夜|凌晨|黎明|破晓|天明|天亮|天刚亮|[子丑寅卯辰巳午未申酉戌亥]时|[\d一二三四五六七八九十两]{1,2}[点时](?:半|整|许)?)?[，,]\s*/u;
export function unconfirmedOutcome(value) {
    const line = text(value).replace(sceneTimeOpener, '');
    return uncertain.test(line) || denied.test(line) ||
        /尚未|仍未|并未|从未|未[曾归送收结查揭破弄解]|拒不|不肯|转述|转告|声称|自称|推测|否认|辟谣|催促|请求|命令|要求|将[归交还送查揭破]|会[归交还送查揭破]|明[天日晨早晚夜]|次日|翌日|后天|下周|改天|稍后|待[查归交还]|打算|试图|准备|希望|计划|\b(?:will|tomorrow|denied|refused|reported|claims?)\b/iu.test(line);
}

function supportedAction(action, quote, prose) {
    if (quote.length < 4 || quote.length > 1000 || /[<>]/.test(quote)) return false;
    const span = findQuoteSpan(prose, quote);
    if (!span) return false;
    // An excerpt can omit a preceding "没有" or a final question mark.
    const left = prose.slice(0, span.start).split(/[。！？；.!?;\n]/u).pop();
    const right = /[。！？；.!?;\n]$/u.test(span.matched) ? '' : prose.slice(span.end).match(/^[^。！？；.!?;\n]*[?？]?/u)[0];
    const sentence = left + span.matched + right;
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
    const future = /明天|明日|明晚|明早|明晨|明夜|后天|下周|\btomorrow\b/iu;
    if (action === 'cancel') return cancelled.test(quote) && !future.test(sentence.slice(0, sentence.search(cancelled)));
    if (future.test(sentence)) return false;
    if (action === 'breach') return breached.test(quote);
    if (cancelled.test(sentence) || breached.test(sentence) || changed.test(sentence)) return false;
    if (action === 'progress') return progressing.test(quote);
    if (unconfirmedOutcome(claim)) return false;
    if (action === 'partial') return partial.test(quote) && (done.test(claim) || /交了|还了|付了|送了|做了/.test(claim));
    if (agreed.test(sentence) && !/兑现|履行|完成|如约|按约|按照约定|按承诺|已[经把将交付归]/.test(sentence)) return false;
    return done.test(quote) && !partial.test(sentence) &&
        !/还在|正在|准备|尚欠|仍欠|将[交还履兑现]|要[交还履兑]|会[交还履兑]|再[交还履兑]/.test(sentence);
}

function names(graph, id) {
    const list = unique([id, graph.npcs.get(id)?.name, ...array(graph.getUniqueAliasesForNpc?.(id))]);
    if (graph.isProtagonistId?.(id) && !list.includes('你')) list.push('你');
    return list;
}

const namePos = (hay, n) => n === '你' ? hay.search(/你(?!们)/u) : hay.indexOf(n);
const hasName = (hay, n) => namePos(hay, n) >= 0;

const handover = /交还|归还|送还|还给|交给|交到|交付|交出|递给|递交|送到|送给|送达|送回|\b(?:delivered|returned|gave|handed)\b/iu;
const observing = /目击|目睹|看着|看到|看见|发现|听见|听到|得知|注意到|确认|见证|获悉|旁观|见到|\b(?:saw|watched|witnessed)\b/iu;
const clause = s => s.split(observing).at(-1).trim();

// Preserve the whole noun phrase rather than reducing 铜钥匙 and 银钥匙
// to the same keyword. Ignore any recipient after the object.
export function deliveryObject(passage) {
    const line = text(passage).replace(/[。！？.!?]$/u, '');
    const before = /(?:把|将)([\p{L}\p{N}]{2,10}?)(?=交还|归还|送还|还给|交给|交到|交付|交出|递给|送回)/u.exec(line);
    const match = before || /(?:交还|归还|交付|送还|交出|取回|送回)([\p{L}\p{N}]{2,10}?)(?=给|$)/u.exec(line);
    if (!match || /^(?:给|到|了|并|剩|所有|全部|这个|那个|一下|它们)/u.test(match[1])) return '';
    return match[1];
}

function handedOver(object, quote) {
    const at = quote.indexOf(object);
    if (at < 0) return false;
    const left = quote.slice(0,at), right = quote.slice(at + object.length);
    // “把钥匙的照片交给…” and “归还了钥匙的复制品” concern another object.
    if (/^(?:的|照片|图片|副本|复制品|模型|仿品|样本|线索|图纸|消息)/u.test(right)) return false;
    const verb = handover.exec(left);
    if (verb) {
        const middle = left.slice(verb.index + verb[0].length);
        return /^(?:了|给|一半|部分|一部分|第一批|第一份|首批|全部|这把|那把|那封|这封|一把|一封|\s|\bthe\b)*$/iu.test(middle) ||
            /^(?:交给|还给|递给|送给)了?[\p{L}]{1,8}$/u.test(verb[0]+middle);
    }
    return /^(?:已经|已|亲手|如约|正式|当面|全部|也|又|都|终于|一并|直接|先|当场|\s)*(?:交还|归还|送还|还给|交给|交到|交付|交出|递给|递交|送到|送给|送达|送回)/u.test(right);
}

// The witness list identifies who can learn the result. It says nothing
// about who owed the action. Recover that direction from the original terms.
function matchesPerformance(graph, commitment, quote, context, action) {
    const origin = graph.commitments.get(commitment.id)?.history?.[0] || commitment;
    const prior = origin.quote || origin.content;
    const agreement = prior.search(agreed);
    const start = clause(agreement < 0 ? prior : prior.slice(0,agreement));
    const speakers = start.split(/当着|[向对给把将]/u)[0];
    const named = unique([...origin.knowers, ...array(origin.withNpcs), ...(origin.actorId?[origin.actorId]:[])].flatMap(id=>names(graph,id))
        .concat([...graph.npcs.keys()].filter(name=>speakers.includes(name))));
    const actors = named.filter(n => hasName(speakers, n));
    const transfer = handover.test(origin.content) || handover.test(prior);
    const predicate = transfer ? handover : done;
    const position = quote.search(predicate);
    if (position < 0) return false;
    const performer = clause(quote.slice(0,position)).split(/把|将|向|替|让|请/u)[0];
    const nonProtagContext = context.filter(cid => cid !== graph.activePersonaId);
    const dialogue = (origin.actorId && /^你(?!们)/u.test(performer)) ||
        (nonProtagContext.length === 1 && graph.activePersonaId && /^我/.test(performer) && quote.includes('你'));
    if (actors.length && !actors.some(name=>hasName(performer, name)) && !dialogue) return false;
    if (quote.includes('放回')) {
        if (!/(放回|归还|还回|送回)/.test(prior)) return false;
        const location=origin.triggerLocation;
        if (location && !quote.includes(location)) return false;
        const item=origin.triggerItems?.length ? origin.triggerItems :
            [prior.match(/(?:把|将)([^，。]{2,12}?)放回/)?.[1]].filter(Boolean);
        return item.some(name=>quote.includes(name) && !quote.includes(name+'的'));
    }
    if (!transfer) {
        if (/见面|碰面|会合|赴约/u.test(origin.content)) return /见了面|见面了|见到了|碰面|会合|赴约/u.test(quote);
        return true;
    }
    // A second sentence may describe the acceptance. It must not become
    // part of the object or turn the recipient into a co-promiser.
    const terms = prior.split(/[。！？\n]/u).find(line=>handover.test(line)) || prior;
    const object = deliveryObject(terms) || deliveryObject(origin.content.split(/[，。！？\n]/u)[0]);
    if (object) {
        const objects = action === 'partial' ? object.split(/[和与及、]/u) : [object];
        if (!objects.some(o=>o.length >= 2 && handedOver(o, quote))) return false;
    }
    if (!object && origin.triggerItems?.length && !origin.triggerItems.some(item=>handedOver(item,quote))) return false;
    const hand = quote.slice(0,position+1) + quote.slice(position+1).split(/[，。！？\n]/u)[0];
    const allRecipientLabels = unique([
        ...named,
        ...[...graph.npcs.keys()].flatMap(id => names(graph, id))
    ]);
    const expandAliasForms = list => unique(list.flatMap(n => {
        const id = graph.resolveNpcId?.(n);
        return id && graph.npcs.has(id) ? names(graph, id) : [n];
    }));
    const explicitRecipientsIn = text => expandAliasForms(allRecipientLabels.filter(n => n && !actors.includes(n) &&
        (text.includes('向' + n) || text.includes('交给' + n) || text.includes('还给' + n) ||
         text.includes('递给' + n) || text.includes('送给' + n) || text.includes('交予' + n) ||
         text.includes('交于' + n) || text.includes('转交' + n) || text.includes('给' + n) ||
         (text.includes('当着' + n + '的面') && /向[他她]/u.test(text)))));
    const handMatches = list => {
        const checks = dialogue && list.some(n => graph.resolvePersonaId?.(n) === graph.activePersonaId)
            ? [...list, '你'] : list;
        return checks.some(n => ['给', '给了', '向', '交予', '交于', '转交', '递与'].some(prefix => hand.includes(prefix + n)));
    };
    const quoteIntended = explicitRecipientsIn(terms);
    const contentText = typeof origin.content === 'string' ? origin.content : '';
    const contentIntended = contentText ? explicitRecipientsIn(contentText) : [];
    const withRecipients = expandAliasForms(array(origin.withNpcs).flatMap(id => names(graph, id)).filter(n => n && !actors.includes(n)));
    if (/给|向|交予|交于|转交|递与/.test(hand)) {
        if (quoteIntended.length && !handMatches(quoteIntended)) return false;
        if (contentIntended.length && !handMatches(contentIntended)) return false;
        if (withRecipients.length && (quoteIntended.length || contentIntended.length) && !handMatches(withRecipients)) return false;
    }
    const recipient = prior.match(/(?:交给|还给|给|递给|送给)了?([\p{L}·]{1,12}?)(?:了)?[。！？.!?]?$/u)?.[1];
    if (recipient && !quote.includes('给'+recipient) && !quote.includes('给了'+recipient)) return false;
    return true;
}

function groundedPerson(graph, id, quote, fact, floor, context, action) {
    const protagAtFloor = graph.personaIdAtFloor(floor);
    const isProtag = id === protagAtFloor || graph.isProtagonistId?.(id);
    if (fact) {
        const edge = graph.knowledgeAt(id, fact.id, floor);
        if (!edge || fact.authorRevoked?.includes(id) || edge.forgotten || edge.confidence === 0 || edge.conflictRumor ||
            edge.learnedAtMsg !== floor) return false;
        if (action === 'inform' && edge.sourceType === 'HEARSAY') {
            return !!(edge.sourceNpc && edge.distortedContent && quote.includes(edge.distortedContent));
        }
        return !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
    }
    const named = names(graph, id).find(n => hasName(quote, n));
    if (named) {
        const after = quote.slice(namePos(quote, named) + named.length);
        return !/^(?:当时|还|仍|却|已|已经|早已|并|根本|完全)*(?:不在场|不在这里|缺席|不知情|不知此事|不知道|不清楚|一无所知|离开|离场|毫不知情|听不见|听不到|没[有能]?听)/u.test(after);
    }
    // In clear two-party dialogue allow a named speaker and a single addressee.
    // Never map an ambiguous pronoun to an entire cast.
    const nonProtag = context.filter(cid => cid !== protagAtFloor);
    if (nonProtag.length !== 1 || !protagAtFloor || !/[我你](?!们)/u.test(quote)) return false;
    if (isProtag) return id === protagAtFloor &&
        (names(graph,nonProtag[0]).some(n => hasName(quote, n)) || (/我/.test(quote) && /你/.test(quote)));
    return id === nonProtag[0] && /我/.test(quote) && /你/.test(quote);
}

// Match a concrete subject, never just the name of a participant or "约定".
function sharedSubject(record, quote, omit) {
    if (array(record.triggerItems).some(item => quote.includes(item))) return true;
    let subject = text(record.content);
    for (const n of omit) if (n.length >= 2) subject = subject.replaceAll(n, ' ');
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

function findTarget(graph, rows, action, id, knowers, fields, quote, storyTime) {
    const candidates = rows.filter(c => {
        if (id && c.id !== id) return false;
        if (action !== 'inform' && !live(c)) return false;
        const parties = [...c.knowers, ...array(c.withNpcs)];
        const actor=graph.commitments.get(c.id)?.history?.[0]?.actorId;
        if (actor) parties.push(actor);
        if (action !== 'inform' && !knowers.some(n => parties.includes(n))) return false;
        if (fields.withNpcs.length && !fields.withNpcs.some(n => parties.includes(n))) return false;
        if (action !== 'reschedule') {
            // A deadline and an actual delivery can differ. An explicitly
            // dated or punctual performance must agree with the scene clock.
            const dated=/按时|准时|如期|如约|第[〇零一二两三四五六七八九十百\d]+[天日]|正午|中午|清晨|上午|傍晚|下午|晚间|夜晚|\d+[月日号时点]/u.test(quote);
            if (action==='fulfill' && dated && handover.test(c.content) &&
                !/提前|迟到|迟了|延期|逾期|推迟|补交/u.test(quote) && mismatchedCommitmentDay(c.triggerTime,c.createdStoryTime,storyTime)) return false;
            if (c.triggerTime && fields.triggerTime && canon(c.triggerTime) !== canon(fields.triggerTime) &&
                !sameCommitmentMoment(c.triggerTime, fields.triggerTime, c.createdStoryTime, storyTime)) return false;
            if (c.triggerLocation && fields.triggerLocation && canon(c.triggerLocation) !== canon(fields.triggerLocation)) return false;
        }
        const omit = parties.flatMap(n => names(graph,n));
        const concrete = sharedSubject(c, quote, omit);
        if (!id) {
            // The same location, object, or two characters of a name do not
            // identify an undertaking. Require the actual terms as well.
            if (!concrete || !fields.content) return false;
            const terms = s => canon(omit.reduce((v,n) => n.length >= 2 ? v.replaceAll(n,'') : v, s));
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
    const senders = c.knowers.filter(current).flatMap(id => names(graph,id)).filter(n => hasName(quote, n));
    if (c.actorId && graph.personaIdAtFloor(floor)===c.actorId)
        senders.push(...names(graph,c.actorId).filter(n=>quote.startsWith(n) && !(n==='你' && quote.startsWith('你们'))));
    if (!senders.length) return [];
    const proof = { fulfilled:done, cancelled, breached, partial, progress:progressing };
    if (proof[c.status] && !proof[c.status].test(quote)) return [];
    if (c.status === 'open' && c.triggerTime && !quote.includes(c.triggerTime)) return [];
    return knowers.filter(id => {
        if (current(id) || !graph.listCommitments({atFloor:floor,npcId:id}).some(r=>r.id===c.id)) return false;
        const edge = fact && graph.knowledgeAt(id,fact.id,floor);
        let speakers = senders;
        if (edge?.sourceType === 'HEARSAY') {
            if (!current(edge.sourceNpc) && !(c.actorId && graph.resolvePersonaId(edge.sourceNpc,floor)===c.actorId)) return false;
            speakers = senders.filter(s=>names(graph,edge.sourceNpc).includes(s) || (c.actorId && names(graph,c.actorId).includes(s)));
            const heard = edge.distortedContent;
            if (!heard || denied.test(heard) || uncertain.test(heard) ||
                (proof[c.status] && !proof[c.status].test(heard)) ||
                !sharedSubject(c,heard,senders)) return false;
            if (c.status === 'open' && c.triggerTime && !heard.includes(c.triggerTime)) return false;
        }
        return names(graph,id).some(n => {
            const at = namePos(quote, n);
            if (at < 0) return false;
            const prefix = quote.slice(0,at), tail = quote.slice(at+n.length);
            return speakers.some(s => (hasName(prefix, s) &&
                (/(?:告诉|告知|转告|通知|转述给|\btold|\binformed|\bnotified)了?\s*$/iu.test(prefix) ||
                (/(?:对|向|给)$/.test(prefix) && /^(?:说|讲|转述|发来)/.test(tail)))) ||
                (hasName(tail, s) && /^(?:从|听到|听见|收到)/.test(tail)));
        });
    });
}

function fieldsFor(change, resolve) {
    return {
        content:text(change.content), withNpcs:resolve(change.withNpcs),
        triggerLocation:text(change.triggerLocation), triggerTime:text(change.triggerTime),
        condition:text(change.condition), triggerItems:unique(array(change.triggerItems).map(text)),
        prerequisites:unique(array(change.prerequisites).map(s => text(s).slice(0, 80)).filter(Boolean)).slice(0, 6),
        dependsOnIds:unique(array(change.dependsOnIds).map(s => text(s).slice(0, 120)).filter(Boolean)).slice(0, 4)
    };
}

// An observed performance belongs to this ledger only. It can advance the
// author view even when nobody witnessed it. It never creates an NPC grant.
function participatingPersona(g,floor,quote,fact,action,prose) {
    const id=g.personaIdAtFloor?.(floor);
    if (!id || !fact || !quote || action==='inform' || fact.authorRevoked?.includes(id)) return null;
    const at=prose.indexOf(quote);
    if (at<0 || prose.indexOf(quote,at+1)>=0 || /[“「"『]|听说|据说|假装|传闻|声称|回忆/.test(
        prose.slice(0,at).split(/[。！？\n]/).at(-1)+quote)) return null;
    const owner=[...names(g,id),'你'].find(n=>quote.startsWith(n) && !quote.startsWith(n+'们'));
    if (!owner || !sharedSubject({content:fact.content},quote,[owner])) return null;
    const predicate=quote.slice(owner.length).trim();
    if (/^(?:的|让|要|请|替|帮|听|目|看|得知|发现|说|转述|告诉|被)/u.test(predicate)) return null;
    const verb=action==='add'?agreed:action==='reschedule'?changed:action==='cancel'?cancelled:
        action==='breach'?breached:action==='progress'?progressing:done;
    const pos=predicate.search(verb);
    if (pos<0 || pos>36 || /[。！？]/u.test(predicate.slice(0,pos))) return null;
    return id;
}

// A provider can send the item as the promise ID and quote only the receipt.
// Rebind only an unambiguous, two-party delivery with its literal full passage.
// Never redirect a real ID, a typo in a numbered ID, or an unrelated quote.
function deliveryReceipt(graph, floor, prose, fact, change, id, quote) {
    if (!fact || fact.manual || fact.authorOriginalContent || fact.authorRevoked?.length ||
        fact.isSecret || fact.evidenceIssue || fact.subtle || fact.requiresAbilities?.length ||
        !quote || !prose.includes(quote) || !/(?:已|确认|如约).{0,12}(?:履约|履行|兑现|交付)/u.test(quote)) return;
    const pos = prose.indexOf(quote);
    if (prose.indexOf(quote,pos+1)!==-1) return;
    const lead = prose.slice(Math.max(pos-160,0),pos).match(/[^。！？\n]+。$/u)?.[0] || '';
    const full = [quote,lead+quote].find(q=>canon(q)===canon(fact.content) && handover.test(q) && supportedAction('fulfill',q,prose));
    if (!full || /[“”「」"'<>]|谎|骗|代交|转述|声称|假装|误认/u.test(full)) return;
    const object = deliveryObject(full.split('。')[0]);
    if (!object || !text(change.content).includes(object)) return;
    const hasId = graph.commitments.has(id);
    if (!hasId && id && ![object+'约定',object+'的约定',object+'交付'].includes(id)) return;
    const matches = graph.listCommitments({atFloor:floor}).filter(c=>{
        if ((hasId && id!==c.id) || !live(c) || c.createdAtMsg>=floor ||
            c.condition || c.triggerItems?.length!==1 || c.triggerItems[0]!==object ||
            (c.triggerLocation && !full.includes(c.triggerLocation))) return false;
        const parties=unique([...c.knowers,...array(c.withNpcs)]);
        return parties.length===2 && parties.every(n=>names(graph,n).some(name=>full.includes(name)) &&
            groundedPerson(graph,n,full,fact,floor,parties,'fulfill'));
    });
    if (matches.length===1) return {id:matches[0].id,quote:full};
}

export function applyCommitmentChanges(graph, changes, {
    floor, storyTime = '', prose = '', contextNpcs = [], resolvePerson, factIds = new Map(), source = 'realtime', report = null
} = {}) {
    if (!Number.isSafeInteger(floor) || floor < 0 || typeof resolvePerson !== 'function') return 0;
    const resolve = values => unique(array(values).map(text).filter(Boolean).map(n => resolvePerson(n)));
    const context = resolve(contextNpcs).filter(id => graph.npcs.has(id));
    let count = 0;
    const note = key => { if (report) report[key]=(report[key] || 0)+1; };
    for (const change of array(changes)) {
        if (!change || typeof change !== 'object') continue;
        const raw = text(change.action).toLowerCase() || 'add';
        const action = Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
        if (!Object.hasOwn(statusOf, action) && !['add','reschedule','inform'].includes(action)) continue;
        const rawId = text(change.id);
        let id = action === 'add' || graph.commitments.has(rawId) ? rawId : rawId.replace(/^(?:#|id=)/i,'');
        let quote = text(change.quote);
        const ref = typeof change.factId === 'number' ? String(change.factId) : text(change.factId);
        const fact = ref ? graph.facts.get(factIds.get(ref)) : null;
        if ((source === 'backfill' && !ref) || (ref && (!fact || fact.messageId !== floor || graph.isFactSourceDeleted(fact)))) continue;
        const factId = fact?.id || null;
        if (action==='fulfill' && source==='realtime') {
            const proof=deliveryReceipt(graph,floor,text(prose),fact,change,id,quote);
            if (proof) ({id,quote}=proof);
        }
        const fields = fieldsFor(change, resolve);
        // P28 did not request an excerpt for inline additions. This exception
        // never accepts a submitted but unverified quote, a backfill or an edit.
        const legacy = action === 'add' && change.quote == null && !ref && source === 'realtime';
        if (!legacy && !supportedAction(action, quote, text(prose))) { note('promiseQuote'); continue; }
        const actorId=legacy?null:participatingPersona(graph,floor,quote,fact,action,text(prose));
        let knowers = resolve(change.knowers).filter(n=>graph.npcs.has(n));
        if (!legacy) knowers = knowers.filter(n => groundedPerson(graph, n, quote, fact, floor, context, action));
        if (!knowers.length && !actorId) { note('promiseEvidence'); continue; }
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
                fields.prerequisites = fields.prerequisites.filter(p => quote.includes(p) || sharedSubject({ content: p }, quote, omit));
            }
            const visibleOwners = unique([...knowers, ...(actorId ? [actorId] : [])]);
            fields.dependsOnIds = fields.dependsOnIds.filter(depId => {
                const dep = rows.find(r => r.id === depId);
                return Boolean(dep && visibleOwners.some(o => dep.knowers?.includes(o)));
            });
            if (rows.some(c => {
                if (!live(c) && c.createdAtMsg !== floor) return false;
                // A second extraction may replay the same add after another
                // segment has already modified the commitment on this floor.
                const original = graph.commitments.get(c.id)?.history?.[0];
                if (c.createdAtMsg === floor && original && (!quote || original.quote === quote) &&
                    ((actorId && actorId===original.actorId) || original.knowers.some(n => knowers.includes(n))) && canon(original.content) === label) return true;
                if (canon(c.content) !== label || (!(actorId && actorId===original?.actorId) && !c.knowers.some(n => knowers.includes(n)))) return false;
                if (['triggerTime','triggerLocation','condition'].some(key => fields[key] && c[key] && fields[key] !== c[key])) return false;
                return !fields.withNpcs.length || !c.withNpcs?.length || c.withNpcs.some(n => fields.withNpcs.includes(n));
            })) continue;
            if (graph.addCommitment({ ...fields, id, knowers, actorId, createdAtMsg:floor, createdStoryTime:storyTime, factId, quote, source })) count++;
            continue;
        }

        const c = findTarget(graph, rows, action, id, actorId?[...knowers,actorId]:knowers, fields, quote, storyTime);
        if (!c) { note('promiseMatch'); continue; }
        if ((action === 'fulfill' || action === 'partial') && !matchesPerformance(graph,c,quote,context,action)) {
            note('promiseQuote');
            continue;
        }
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
        if (graph.resolveCommitment(c.id, { status, floor, knowers, actorId, patch, quote, factId, source, keepStatus:action === 'reschedule', inform:action === 'inform' })) count++;
    }
    return count;
}
