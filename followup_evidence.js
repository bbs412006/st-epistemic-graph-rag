// Summary and legacy-book entries can point to a passage. Only an existing
// fact and its current-branch evidence may supply the text or the audience.
import { applyCommitmentChanges, deliveryObject, isNewPromise, unconfirmedOutcome } from './commitment_extraction.js';
export { deliveryObject };
import { pendingCommitment } from './commitment_history.js';
import { extractFeedbackTriggerTerms } from './epistemic_feedback.js';
import { projectThreads } from './narrative_threads.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const literal = value => text(value).replace(/[。！.!]$/u, '').trim();
const normalized = value => literal(value).toLowerCase().replace(/[\s\p{P}]/gu, '');
const terms = value => literal(value).replace(/约好|商定/g, '约定').replace(/交还/g, '归还');
const claims = new Set(['add','progress','partial','reschedule','fulfill','cancel','breach']);
const uncertain = /[?？]|假如|如果|倘若|假设|想象|要是|万一|可能|或许|似乎|猜测|也许|以为|打算|计划|谎称|谎报|虚构|梦见|梦到|回忆|想起|据说|听说|传闻|据传|重提|提醒|复述|提议|假装|差点|险些|并非|\b(?:if|might|rumou?red|alleged|imagined|suggested|recalled)\b/iu;
const sentenceEnd = /[。！？；.!?;\n]/u;
const generic = /^(?:承诺|约定|约在|答应|履行|如约|约好|相约|保证|兑现|完成|交付|交给|交还|还给|归还|见面|会面|交出|知道|认出|线索|发现|出现|来源|来历|未知|不明|陌生|可疑|失踪|异常|当天|明早|明晚|明日|后天|次日|今天|今晚|早上|下午|上午|晚上|中午|一起|那天|原来|正在|[零一二三四五六七八九十\d]+(?:月|日|号|点|天|时|分)?|the|for|and|was|will|promised|agreed|with|tomorrow)$/iu;

function direct(graph, id, fact, at) {
    if (fact.authorRevoked?.includes(id)) return false;
    const edge = graph.personas.has(id) ? graph.personaEvidenceAt(id,fact.id,at)
        : graph.knowledgeAt(id,fact.id,at);
    return edge && !edge.distortedContent && !edge.forgotten && !edge.conflictRumor &&
        edge.confidence !== 0 && ['ACTOR','WITNESS'].includes(edge.sourceType) &&
        edge.learnedAtMsg === fact.messageId;
}

// An anchor must account for the entire fact. Shared words, participant
// names or a matching object by themselves cannot make a paraphrase safe.
export function factPassage(fact, prose) {
    const body = literal(fact?.content);
    if (body.length < 4 || body.length > 180) return '';
    if (prose.includes(body)) return body;
    const anchor = literal(fact.anchor);
    return terms(anchor) === terms(body) && prose.includes(anchor) ? anchor : '';
}

function bindPassage(graph, item, prose, valid) {
    const {floor} = item;
    const quote = text(item.quote);
    if (quote.length < 4 || quote.length > 240 || /[<>{}\r\n]/u.test(quote) ||
        sentenceEnd.test(quote.slice(0,-1))) return;
    const offset = prose.indexOf(quote);
    if (offset < 0 || prose.indexOf(quote,offset + 1) >= 0) return;
    // A narrow excerpt can omit a negative or a question mark at the end.
    const left = prose.slice(0,offset).split(sentenceEnd).at(-1);
    const right = sentenceEnd.test(quote.at(-1)) ? '' :
        prose.slice(offset + quote.length).match(/^[^。！？；.!?;\n]*[？?]?/u)[0];
    const sentence = left + quote + right;
    if (uncertain.test(sentence) || /未归还|未送达|未收到|未结清|仍未交|没能|拒绝|未答应|推测|猜想|打听|误传/.test(sentence)) return;
    let fact, passage;
    for (const fid of graph.factsByFloor.get(floor) || []) {
        const f = graph.facts.get(fid);
        const body = factPassage(f,quote);
        if (!body) continue;
        if (fact || !valid(f) || f.messageId !== floor || f.authorOriginalContent || f.manual ||
            f.inferenceTarget || f.supersededBy || f.narrative) return;
        fact = f;
        passage = body;
    }
    if (!fact || (item.factId && ![fact.id,fact.shortId].includes(item.factId))) return;
    if (prose.indexOf(passage) !== prose.lastIndexOf(passage)) return;
    const owners = [...graph.knowledgeEdges.keys()];
    const persona = graph.personaIdAtFloor(floor);
    if (persona) owners.push(persona);
    const knowers = owners.filter(id => direct(graph,id,fact,floor));
    if (knowers.length) return {fact, knowers, passage, sentence};
}

// Names, generic actions and dates cannot distinguish two agreements. A supplied
// ID or prior quote can narrow a match, never substitute for the shared subject.
function subjectLookup(people) {
    const cache = new Map();
    return content => {
        if (!cache.has(content)) {
            let line = content;
            for (const name of people) if (line.includes(name)) line = line.replaceAll(name, ' ');
            cache.set(content,extractFeedbackTriggerTerms(line, '', people, 28).filter(term => !generic.test(term)));
        }
        return cache.get(content);
    };
}

function priorMatches(item, id, texts) {
    if (item.id && item.id !== id) return false;
    if (!item.prior) return true;
    const prior = normalized(terms(item.prior));
    return prior.length >= 3 && texts.some(value => normalized(terms(value)).includes(prior));
}

function promiseFields(item, passage) {
    const value = s => text(s) && passage.includes(text(s)) ? text(s) : '';
    const when = passage.match(/(?:大?后[天日]|明[天日早晚晨夜]|今[天晚夜]|次日|\d{1,2}月\d{1,2}[日号])(?:上午|下午|中午|晚上)?(?:[\d一二三四五六七八九十两]+(?:点半?|:\d\d))?/gu);
    const where = passage.match(/(?:在|到)([\p{L}]{0,8}?(?:馆|楼|店|家|口|边|站|校|场|院|码头|咖啡厅|门前|桥下))(?=见面|会合|碰面|等候|归还|交还|交付|还书)/u);
    const items = Array.isArray(item.triggerItems) ? item.triggerItems.slice(0,6).map(value)
        .filter(v=>v.length >= 2 && !generic.test(v)) : [];
    const object = deliveryObject(passage);
    if (!items.length && object) {
        const parts = object.split(/[和与及、]/u);
        items.push(...(parts.every(part=>part.length >= 2) ? parts : [object]));
    }
    return {
        triggerTime: value(item.triggerTime) || (when?.length === 1 ? when[0] : ''),
        triggerLocation: value(item.triggerLocation) || (where?.[1].length >= 2 ? where[1] : ''),
        triggerItems: items, condition: value(item.condition)
    };
}

function reviewPromise(graph, item, evidence, prose, subjectsOf, valid) {
    const {floor, action} = item;
    const {fact, passage, knowers} = evidence;
    const rows = [...graph.commitments.values()];
    const overlap = c => c.knowers.some(id => knowers.includes(id));
    const sameSubject = c => {
        const object = deliveryObject(c.content);
        if (object) return action === 'partial' ? object.split(/[和与及、]/u).some(o=>o.length>=2 && passage.includes(o))
            : passage.includes(object);
        const subjects = c.triggerItems?.length ? c.triggerItems : subjectsOf(c.content);
        // A delivery at the same café is not proof that the right object changed hands.
        const objects = subjects.filter(label => !c.triggerLocation?.includes(label));
        return (objects.length ? objects : subjects).some(label =>
            label.length > 1 && passage.toLowerCase().includes(label.toLowerCase()));
    };
    const addition = action === 'add';
    const change = {action, factId:fact.id, quote:passage, knowers, content:fact.content};
    if (addition) {
        // Include later versions and closed agreements. Replaying an old source
        // must never create a second copy of an already fulfilled promise.
        if (/曾经?|原本|当初|答应过|约定过|承诺过|已(?:经)?(?:履约|解决|失约)/.test(evidence.sentence)) return false;
        const label = normalized(terms(passage));
        if (rows.some(c => c.history.some(v => normalized(terms(v.content)) === label ||
            normalized(terms(v.quote)) === label) || (overlap(c) && sameSubject(c)))) return false;
        Object.assign(change, promiseFields(item, passage));
    } else {
        const matches = rows.filter(c => c.createdAtMsg < floor && overlap(c) && sameSubject(c) &&
            priorMatches(item,c.id,[c.content,c.history[0].content,c.history[0].quote]));
        const c = matches[0];
        if (matches.length !== 1 || !pendingCommitment(c.status) || c.updatedAtMsg >= floor ||
            c.history.some(v => v.factId && !valid(graph.facts.get(v.factId)))) return false;
        // A shared witness may have watched an unrelated person deliver the
        // same object. Reject an explicit change of the promising actor.
        const actor = c.knowers.find(id=>c.content.startsWith(id) && /^(?:答应|承诺|许诺|保证|发誓)/.test(c.content.slice(id.length)));
        if (actor && !passage.includes(actor) && [...graph.npcs.keys()].some(id=>passage.startsWith(id))) return false;
        // Only advance an existing personal version. Seeing the delivery does
        // not disclose the terms of a private agreement.
        change.knowers = knowers.filter(npcId => graph.listCommitments({npcId,atFloor:floor-1})
            .some(row => row.id === c.id && pendingCommitment(row.status)));
        if (!change.knowers.length) return false;
        change.id = c.id;
        if (action === 'reschedule') {
            const after = passage.split(/改期|改约|改在|改为|改成|改到|改至|延后|推迟|延期|顺延|提前到|提前至|变更|另约|换到|换成|\brescheduled\b/iu).at(-1);
            Object.assign(change, promiseFields(item, after));
        }
    }
    return Boolean(applyCommitmentChanges(graph, [change], {
        floor, prose, storyTime:graph.calendarAt(floor,false), source:'backfill',
        factIds:new Map([[fact.id,fact.id]]), resolvePerson:id=>id
    }));
}

const clues = {
    open:/不明(?!白|确)|未知|不知去向|蹊跷|可疑|神秘|谜团|谜题|未解|未明|未查明|待查|不详|失踪|无名信|匿名信|未署名|暗号|血迹|手印|脚印|鞋印|靴印|指纹|疑点|线索|\b(?:unexplained|unknown|mysterious|clue|footprints?)\b/iu,
    progress:/认出|发现|找到|追查|查到|查出|比对|追踪|指向|朝向|辨认|辨出|锁定|查证|确认|线索有了|\b(?:tracked|identified|found|traced)\b/iu,
    partial:/部分|一半|半数|仅查|只查|初步|尚不知|还剩|\b(?:partially|half)\b/iu,
    resolved:/查明|弄清|揭晓|揭开|破解|真相大白|水落石出|解开|破案|属于|来自|原来是|证实是|确认是|\b(?:solved|resolved|belonged to)\b/iu
};

export function isOpenClue(value) {
    return clues.open.test(text(value)) && !isNewPromise(value);
}

export function isResolvedClue(value) {
    const line = text(value);
    return clues.resolved.test(line) && !unconfirmedOutcome(line);
}

// Retain an explicit qualifier when tokenization separates it from the noun.
// A red trace cannot answer a question about a black trace in the same room.
const clueObject = /(?:红|蓝|白|黑|绿|黄|紫|灰|金|银|铜|青铜)(?:色)?(?:的)?(?:手印|脚印|鞋印|靴印|指纹|刻痕|血迹|暗号|匿名信|无名信|印记|印章)/u;
function sameClue(before, now, subjectsOf) {
    const object = before.match(clueObject)?.[0];
    if (object) return now.replace(/[色的]/gu,'').includes(object.replace(/[色的]/gu,''));
    return subjectsOf(before).some(term=>now.toLowerCase().includes(term));
}

function reviewThread(graph, item, evidence, heads, subjectsOf, valid) {
    const {fact, passage, sentence, knowers} = evidence;
    const {action,floor} = item;
    if (typeof action !== 'string' || !Object.hasOwn(clues, action) || !clues[action].test(passage) ||
        /并未|没有|没能|未曾|并不|未能|不能|未发现|没发现|未找到|未认出|不是|不属于|不来自|想要|试图|将要|尚待|准备|打算|希望|\b(?:not|never|without|will)\b/iu.test(sentence)) return false;
    if (action !== 'open' && /尚未|还未|未查明|仍未|未解|不明|未知/.test(sentence)) return false;
    if (action !== 'resolved' && isResolvedClue(passage)) return false;
    if (action === 'resolved' && (clues.partial.test(sentence) || unconfirmedOutcome(sentence))) return false;
    const same = [...heads.values()].filter(row=>sameClue(row.content,passage,subjectsOf));
    let key = fact.shortId, reference = key, importance = 2;
    if (action === 'open') {
        if (!key || same.length || heads.has(key) || !isOpenClue(passage)) return false;
    } else {
        const targets = same.filter(row=>row.floor < floor && priorMatches(item,graph.facts.get(row.factId)?.shortId,[row.content]));
        const head = targets[0];
        if (targets.length !== 1 || head.status === 'resolved' ||
            (action === 'progress' && head.status === 'partial')) return false;
        const prior = graph.facts.get(head.factId);
        if (!valid(prior) || !prior.shortId || prior.supersededBy ||
            !knowers.some(id=>direct(graph,id,prior,floor-1))) return false;
        key = head.key;
        reference = prior.shortId;
        importance = head.importance;
    }
    // A short reference is resolved again for each viewpoint and after edits.
    // Do not copy a private key, name or explanation onto a later public fact.
    const narrative = {key:reference, status:action, importance};
    graph.facts.set(fact.id,{...fact,narrative});
    heads.set(key,{...narrative,key,factId:fact.id,floor,content:fact.content});
    graph.graphVersion++;
    return true;
}

// P32 clients send individual rows. P33 can carry several diagnoses of a
// single quote inside one row. Recheck the shared identity at this boundary.
function groupedCandidates(candidates) {
    const groups = new Map();
    for (const row of candidates) {
        if (!Number.isSafeInteger(row?.floor) || row.floor < 0 || !text(row.quote)) continue;
        const {alternatives, ...base} = row;
        const key = JSON.stringify([base.floor,base.kind,base.quote]);
        if (!groups.has(key)) groups.set(key,new Map());
        const choices = groups.get(key);
        const variants = Array.isArray(alternatives) ? alternatives.slice(0,11) : [];
        for (const v of [base,...variants]) {
            if (!v || typeof v.action !== 'string' || choices.size >= 12) continue;
            const {floor,kind,quote,factId} = base;
            const {action,id,prior,triggerTime,triggerLocation,triggerItems,condition} = v;
            const item = {floor,kind,quote,factId,action,id,prior,triggerTime,triggerLocation,triggerItems,condition};
            choices.set(JSON.stringify(item),item);
        }
    }
    return [...groups.values()].map(map=>[...map.values()]).sort((a,b)=>a[0].floor-b[0].floor);
}

export function applyFollowupEvidence({graph,items,proseAt,autoCommitments=true,validFact=()=>true}) {
    const candidates = Array.isArray(items) ? items : [];
    const counts = {applied:0,promises:0,threads:0,skipped:candidates.length};
    const valid = fact => {
        const event = fact && graph.events.get(fact.eventId);
        return event && !event.manual && !event.npcRepair && !event.sourceDeleted &&
            !graph.isFactSourceDeleted(fact) && validFact(fact);
    };
    const subjectsOf = subjectLookup(new Set([...graph.npcs.keys(), ...Array.from(graph.personas.values(),p=>p.name)].filter(Boolean)));
    let heads;
    const sources = new Map();
    for (const choices of groupedCandidates(candidates)) {
        const {floor,kind} = choices[0];
        if (kind !== 'thread' && (kind !== 'promise' || !autoCommitments)) continue;
        if (!sources.has(floor)) sources.set(floor,text(proseAt(floor)));
        const prose = sources.get(floor);
        let winner;
        for (const item of choices) {
            if (kind === 'promise' && !claims.has(item.action)) continue;
            const evidence = prose && bindPassage(graph,item,prose,valid);
            if (!evidence || [...graph.commitments.values()].some(c=>c.history.some(v=>v.factId===evidence.fact.id))) continue;
            // Only conflicts need speculative state. Each candidate must pass
            // independently on the same branch. Two valid but conflicting
            // readings leave that passage for the author instead of guessing.
            const trial = choices.length === 1 ? graph : Object.create(graph);
            let projection;
            if (kind === 'promise') {
                if (trial !== graph) trial.commitments = new Map(graph.commitments);
                if (!reviewPromise(trial,item,evidence,prose,subjectsOf,valid)) continue;
            } else {
                heads ??= projectThreads(graph,Array.from(graph.facts.values()).filter(f=>f.narrative).map(fact=>({fact}))).heads;
                if (trial !== graph) trial.facts = new Map(graph.facts);
                projection = trial === graph ? heads : new Map(heads);
                if (!reviewThread(trial,item,evidence,projection,subjectsOf,valid)) continue;
            }
            if (winner) {
                const outcome = state => {
                    if (kind === 'thread') return state.facts.get(evidence.fact.id)?.narrative;
                    const [id, record] = [...state.commitments].find(([id,c])=>graph.commitments.get(id)!==c);
                    // Ignore only the random ID allocated by a trial addition.
                    return [graph.commitments.has(id) ? id : '',record.history];
                };
                if (JSON.stringify(outcome(winner.trial)) === JSON.stringify(outcome(trial))) continue;
                winner = null;
                break;
            }
            winner = {trial,projection};
        }
        if (!winner) continue;
        if (winner.trial !== graph) {
            if (kind === 'promise') {
                graph.commitments = winner.trial.commitments;
                graph.commitmentSeq = winner.trial.commitmentSeq;
            } else {
                graph.facts = winner.trial.facts;
                heads = winner.projection;
            }
            graph.graphVersion = winner.trial.graphVersion;
        }
        if (kind === 'promise') counts.promises++;
        else counts.threads++;
        counts.applied++;
        counts.skipped--;
    }
    return counts;
}
