import { handoverRefused, literalAction } from './encounter_action.js';
import { sceneOnly } from './fact_policy.js';
import { literalSentences, attributionKey } from './narrator_memory.js';
import { ownChange } from './turn_proofs.js';
import { paraphraseKey } from './memory_equivalence.js';
import { missingKnowledge } from './grant_review.js';
import { roleNarration } from './role_pov.js';

// Review only the selected reply. A match here is a reason to ask for a
// second reading, never evidence for writing a fact or granting knowledge.
const canonical = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '');
const hidden = /^(?:(?:ta|tw)_(?:user_record|inner|npc_inner|source|status|choices|plan|hub|resolve|graph_delta)|think|thinking|thought|graph_op|style|script|updatevariable|jsonpatch)$/i;
const record = /^(?:ta|tw)_record$/i;

// Keep JS offsets into the actual prompt text. In particular never paste
// words from a summary (which may know more than the speaker) into a gap.
function* passages(text, summaries = false) {
    const tags = /<!--[\s\S]*?(?:-->|$)|[<【\[]\s*(?:(\/)\s*)?([\w-]+)\b[^>】\]\n]{0,240}[>】\]]/g;
    let blocked = '', inRecord = '', pos = 0;
    for (const m of text.matchAll(tags)) {
        if (!blocked && Boolean(inRecord) === summaries && pos < m.index) {
            yield { text: text.slice(pos, m.index), start: pos };
        }
        pos = m.index + m[0].length;
        if (!m[2]) continue;
        const tag = m[2].toLowerCase();
        if (blocked) {
            if (m[1] && tag === blocked) blocked = '';
        } else if (!m[1] && hidden.test(tag)) blocked = tag;
        else if (record.test(tag)) inRecord = m[1] ? '' : tag;
    }
    if (!blocked && !inRecord && !summaries && pos < text.length) yield { text: text.slice(pos), start: pos };
}

const uncertain = /[?？]|假如|假设|如果|倘若|要是|若是|或许|也许|可能|据说|据传|听说|回忆|记得|重提|提到|提起|复述|曾经|当初|打算|准备|计划|想要|希望|提议|建议|是否|以为|猜想|几乎|差点|险些|假装|梦见|梦到|想象|心想|暗想|心里|独白|无人(?:知|见|发现)|没人(?:知道|看见)|\b(?:if|maybe|might|would|planned|imagined|dreamed|thought|pretended)\b/iu;
const negative = /没(?!收)|并非|尚未|拒绝|拒收|拒接|从未|不曾|不再|未能|不会|不能|不肯|未(?:交|还|收|接|递|签|答应|约定|履行|兑现|告知|通知|告诉|看到|听到)|不(?:答应|同意|交给|接|签|愿意|打算)|\b(?:not|never|didn't)\b/iu;
const requested = /(?:要求|请求|建议|决定|请你?|务必|必须|赶快|不要|不许|别再).{0,16}(?:交给|交出|交到|递到|签署|签收|归还|交付|告诉|告知|转告|通知|取消|承诺|答应|透露|泄露)/u;
const future = /明[天日早晚]|后天|下周|到时|将会|将要|即将|待会|以后|届时|明年|\b(?:will|tomorrow)\b/iu;
const promised = /约好|说好|约定|相约|承诺|许诺|答应|保证|发誓|签约|一言为定|\b(?:promised|agreed|pledged)\b/iu;
const revised = /改期|改约|推迟|延期|违约|爽约|失约|毁约|食言|兑现|履约|如约|履行|(?:取消|解除|撤销|改为|改到).{0,10}(?:约定|承诺|婚约|约会)|(?:约定|承诺|婚约|约会).{0,14}(?:取消|作废|改为|改到)|\b(?:rescheduled|cancelled|fulfilled)\b/iu;
const actions = {
    transfer: /交给|交出|交到|递到|签收|归还|交付|还给|移交|交还|递交|转交|转让|丢失|缴获|没收|夺走|取走|领走|收下|易主|\b(?:gave|returned|handed|lost|delivered)\b/iu,
    state: /签署|接任|升任|就任|当选|受伤|负伤|骨折|重伤|昏迷|失明|失忆|痊愈|康复|中毒|伤势(?:加重|恶化)|任命|辞去|辞职|晋升|被开除|被捕|获释|加入了|脱离了|\b(?:injured|arrested|promoted|resigned)\b/iu,
    communication: /告诉|告知|转告|转述|通知|透露|泄露|传达|坦白|供认|获悉|得知|\b(?:told|informed|revealed|learned)\b/iu,
    relationship: /决裂|绝交|断绝关系|和解|结盟|解除婚约|订婚|结婚|离婚|分手|正式交往|认作.{0,6}(?:亲人|兄弟|姐妹)/u,
    revelation: /查明|揭晓|证实|揭穿|识破|揭开|破译|破解|(?:发现|找到).{0,16}(?:线索|密信|证据|暗号|密码|真相)|(?:真实身份|真凶|幕后主使)(?:竟|原来|就)?是/u
};
const subtleChange = /接过|收好|收起|拿走|递给|交到|落入|换手|归属|归了|藏进|藏在|签下|取出|打开|交接|改到|改在|摔伤|唤醒|苏醒|听见|看见|认出|获知|发现|得到了|成为了/u;
const direct = /交|收|递|签署|签收|接任|升任|就任|当选|接过|保管|保存|送给|还给|归还|拿|夺|取|带走|领走|拾起|放进|藏|打开|说好|答应|约好|约定|承诺|许诺|改期|履行|兑现|告知|告诉|转告|透露|通知|得知|看见|看到|听见|听到|听清|目睹|发现|读到|认出|抵达|受伤|负伤|签下|写下|\b(?:gave|told|promised|heard|saw|handed|received|returned)\b/iu;
const cue = new RegExp([direct, subtleChange, promised, revised, ...Object.values(actions)].map(re => re.source).join('|'), 'giu');

function action(text) {
    // “沈星告诉陆离，陈岚承诺……” establishes a report, not a fresh
    // undertaking by 陈岚. “沈星承诺会告诉陆离” is the reverse.
    const told = text.search(actions.communication);
    if (told >= 0 && !promised.test(text.slice(0, told))) return 'communication';
    if (revised.test(text)) return 'revision';
    if (promised.test(text) && !/答应(?:了一声|一声|着|了?[，。！？]|$)|(?:答应|承诺|约定)过|(?:想起|关于|的|记住|遵守|那个|这个)(?:约定|承诺)/.test(text)) return 'promise';
    for (const [name, re] of Object.entries(actions)) if (re.test(text)) return name;
    return '';
}

// Unpunctuated prose can run for thousands of characters. Keep a distant
// final change addressable without turning the whole reply into one gap.
function* focused(text, start) {
    if (text.length <= 1200) {
        yield { text, start };
        return;
    }
    let left = -1, right = 0;
    for (const m of text.matchAll(cue)) {
        const end = m.index + m[0].length + 240;
        if (left < 0 || right < m.index || end - left > 1200) {
            if (left >= 0) yield { text:text.slice(left, right), start:start + left };
            left = Math.max(0, m.index - 120);
        }
        right = end;
    }
    if (left >= 0) yield { text:text.slice(left, right), start:start + left };
}

function* sentences(text, summaries = false) {
    for (const part of passages(text, summaries)) {
        for (const match of part.text.matchAll(/[^。！？；.!?;\r\n]+[。！？；.!?;]*[”」』"]?/gu)) {
            const sentence = match[0].trim();
            if (sentence.length < 4 || uncertain.test(sentence) || negative.test(sentence) || requested.test(sentence)) continue;
            // Distinct actions on either side of a comma need independent checks.
            // Retain a quotation or the terms following a commitment intact.
            const clauses = sentence.split(/(?<=[，,])/u);
            const split = clauses.length > 1 && clauses.every(s => s.length >= 4 && action(s)) &&
                !/["“「『：:]/.test(sentence) && !actions.communication.test(sentence) &&
                !/^(?:明[天日]|后天|下周)/.test(clauses[1]);
            let start = part.start + match.index + match[0].indexOf(sentence);
            for (const clause of split ? clauses : [sentence]) {
                for (const piece of focused(clause, start)) {
                    const type = action(piece.text);
                    const enacted = type === 'promise' || !future.test(piece.text) || /改期|改约|推迟|延期|改到|取消/.test(piece.text) ||
                        (type === 'communication' && !future.test(piece.text.slice(0, piece.text.search(actions.communication))));
                    if (enacted && (summaries || type || direct.test(piece.text) || subtleChange.test(piece.text))) {
                        yield { ...piece, type, norm: canonical(piece.text) };
                    }
                }
                start += clause.length;
            }
        }
    }
}

// Names and generic verbs alone do not identify the subject of an action.
// E.g. two transfers by the same person may concern two different objects.
const glue = /交给|交出|交付|交还|还给|归还|递交|转交|收下|收好|拿走|答应|承诺|明天|明日|明晚|下周|今天|现在|自己|刚才|突然|东西|这个|那个|约好|约定|履行|兑现|告诉|告知|通知|转告|已经|亲手|亲自|随后|接过|看见|听见|发现|[给将了的把与和向在]/gu;
function topicWords(norm, names) {
    let text = norm;
    for (const name of names) text = text.replaceAll(name, ' ');
    const terms = new Set();
    for (const [word] of text.replace(glue, ' ').matchAll(/[\p{L}\p{N}]{2,}/gu)) {
        if (!/\p{Script=Han}/u.test(word)) terms.add(word);
        else for (let i = 1; i < word.length; i++) terms.add(word.slice(i - 1, i + 1));
    }
    return terms;
}

function sameTopic(a, b) {
    for (const word of a) if (b.has(word)) return true;
    return false;
}

function summaryHint(sentence, summaries, names) {
    if (!summaries.length || !subtleChange.test(sentence.text)) return false;
    // “陆离在渡口收好了账本” and “陆离在渡口吹风” share a person
    // and place. For verbs with an explicit object require that object too.
    const object = sentence.text.match(/(?:接过|收好|收起|拿走|取出|打开|听见|看见|认出|发现)了?([^，,。！？]{2,})/u)?.[1];
    const terms = topicWords(object ? canonical(object) : sentence.norm, names);
    return summaries.some(r => sameTopic(terms, r.terms));
}

function namedAction(text, name, type) {
    // A name inside a message is not one of the parties to its delivery.
    if (type === 'communication') text = text.split(/[：:“「『，,]/u, 1)[0];
    let pos;
    if (name === '你') {
        const narrative = text.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu, m => ' '.repeat(m.length));
        const m = [...narrative.matchAll(/你(?!们)/gu)].at(-1);
        pos = m ? m.index : -1;
    } else {
        pos = text.lastIndexOf(name);
    }
    if (pos < 0) return false;
    const before = text.slice(Math.max(0, pos - 12), pos);
    const after = text.slice(pos + name.length).split(/[，,：:]/u, 1)[0].trimStart();
    if (type==='state' && ownChange(text,name)) return true;
    if (type==='transfer' && /(?:交到|递到)了?$/.test(before) && /^的?手(?:中|里|上)/.test(after)) return true;
    if (type==='transfer' && /从$/.test(before) && /^的?手(?:中|里)接过/.test(after)) return true;
    if (/^(?:的|离场|离开|离席|不在场|缺席|站在|在场|路过|听不见|看不见|在旁|不知道|不知情)/.test(after)) return false;
    if (type !== 'promise' && /(?:告诉|告知|转告|转述给|通知|交给|递给|交还给|还给|转交给|送给)了?$/.test(before)) return true;
    if (type === 'communication' && /(?:向|对)$/.test(before) && /^(?:透露|转述|传达|坦白)/.test(after)) return true;
    if (/(?:向|对|从|和|与|交给|还给|递给|通知|告诉|转告|告知)了?$/.test(before)) {
        return /^(?:听见|听到|听清|看见|收到|收下|接过|约好|约定)/.test(after);
    }
    return direct.test(after.slice(0, 20)) || (type === 'promise' && promised.test(after)) ||
        (type === 'communication' && actions.communication.test(after.slice(0, 20)));
}

function missingCommitment(graph, floor, sentence, fact) {
    let expected = sentence.type === 'promise' || sentence.type === 'revision';
    if (!expected && sentence.type !== 'transfer') return false;
    for (const row of graph.commitments?.values() || []) {
        // A promise may be fulfilled without the narrator using "如约".
        // Check for the specific promised item and one of its informed actors.
        if (sentence.type === 'transfer' && row.createdAtMsg < floor && ['open','progress','partial'].includes(row.status) &&
            row.triggerItems?.some(item => item.length >= 2 && sentence.text.includes(item)) &&
            row.knowers.some(id => graph.knowledgeEdges?.get(id)?.has(fact.id))) expected = true;
        for (const v of row.history || []) {
            if (v.floor !== floor) continue;
            if (v.factId === fact.id || (v.quote && canonical(v.quote).includes(sentence.norm))) return false;
            if (!v.factId && v.content && sentence.norm.includes(canonical(v.content))) return false;
        }
    }
    return expected;
}

function currentScenes(graph, floor, event) {
    const scenes = new Map([[event.id, event]]);
    for (const id of event.segmentIds || []) {
        const ev = graph.events.get(id);
        if (ev?.messageId === floor && ev.segmentOf === event.id && ev.swipe === event.swipe &&
            ev.userStamp === event.userStamp && ev.userSwipe === event.userSwipe &&
            ev.floorStamp === event.floorStamp && !ev.sourceDeleted) scenes.set(id, ev);
    }
    return scenes;
}

export function reviewTurn({ graph, floor, prose, raw = '', event, report, autoCommitments = true, rawBackfill = false, supplement }) {
    const gaps = [], seenGaps = new Set();
    event ??= graph?.events?.get(report?.eventId);
    if (!graph || !event || event.messageId !== floor || event.sourceDeleted || event.npcRepair ||
        (event.backfill && (!rawBackfill || event.backfill.book || event.backfill.refs?.length!==1)) ||
        typeof prose !== 'string' || !prose.trim()) return { gaps };

    const scenes = currentScenes(graph, floor, event);
    if (supplement && supplement.messageId===floor && !supplement.sourceDeleted && !supplement.backfill?.book &&
        !supplement.backfill?.sourceDeleted && supplement.backfill?.archiveComplete &&
        supplement.backfill.refs?.length===1 && supplement.backfill.refs[0][0]===floor &&
        supplement.backfill.refs[0][1]===event.floorStamp) scenes.set(supplement.id,supplement);
    const people = new Map(), candidates = new Map();
    for (const scene of scenes.values()) {
        const ids = new Set([...(scene.participants || []), ...(scene.trackedNpcs || [])]);
        if (scenes.size === 1) for (const row of [...(scene.rejectedPairs || []),
            ...(report?.refusedGrantObjects || []), ...(report?.refusedEvidence || [])]) {
            if (row?.npcId) ids.add(row.npcId);
        }
        candidates.set(scene.id, ids);
        for (const id of ids) {
            if (people.has(id) || !graph.npcs?.has(id) || graph.excludedNpcs?.has(id)) continue;
            const person = graph.npcs.get(id);
            const labels = [...new Set([id, person.name, ...(graph.getUniqueAliasesForNpc?.(id) || [])].filter(Boolean))];
            if (graph.isProtagonistId?.(id) && !labels.includes('你')) labels.push('你');
            people.set(id, labels);
        }
    }
    const ownerId = graph.personaIdAtFloor?.(floor);
    const owner = ownerId ? graph.npcs?.get(ownerId) : null;
    const names = [...people.values(), owner?.name, ...(owner?.aliases || [])].flat().map(canonical)
        .filter(n => n && n !== '你').sort((a,b) => b.length - a.length);
    const roster=[...new Set([...people.values()].flat().filter(n => n !== '你'))];
    // An omitted speaker may still sign a different document. The subject
    // is used solely to distinguish sentences, never as a roster entry.
    const identify=line=>{
        const signing=line.match(/^([\p{L}·]{2,12}?)(?:亲手|亲自|当场|正式|已经|刚刚)?(?:签署|签收|签下)/u);
        return literalAction(line,roster) || (signing && literalAction(line,[signing[1]]));
    };
    const shared=new Set(event.backfill?.sharedFactIds || []);
    const facts = [];
    for (const id of graph.factsByFloor?.get(floor) || []) {
        const fact = graph.facts.get(id);
        if (!fact?.content || fact.messageId !== floor || (!scenes.has(fact.eventId) && !shared.has(id)) || fact.sourceDeleted) continue;
        const norm = canonical(fact.content);
        facts.push({ fact, norm, type: action(fact.content), terms: topicWords(norm, names),
            exactAction:identify(fact.content), key:paraphraseKey(fact.content), quotes: [fact.anchor, fact.authorOriginalContent, fact.content]
                .filter(Boolean).map(canonical).filter(s => s.length >= 4) });
    }
    const summaries = [...sentences(String(raw || ''), true)].map(s => ({ ...s, terms: topicWords(s.norm, names) }));
    const add = (kind, sentence, fact, npcId, actorOnly = false) => {
        const scene = fact ? scenes.get(fact.eventId) : scenes.size === 1 ? event : null;
        const signature=JSON.stringify([kind,sentence.start,fact?.id,npcId]);
        if (seenGaps.has(signature)) return;
        seenGaps.add(signature);
        gaps.push({ kind, ...(actorOnly && {actorOnly:true}), text: sentence.text, start: sentence.start, ...(fact && { factId: fact.id }),
            ...(npcId && { npcId }), ...(scene && { sceneId: scene.id }),
            ...(Number.isInteger(scene?.segmentIndex) && { segmentIndex: scene.segmentIndex }) });
    };
    // A private action may be worth a second reading even when there is no
    // public change. Ask only about a single identified actor in a complete
    // sentence. The reviewer cannot add bystanders or reveal a hidden cause.
    let literals;
    for (const {fact} of facts) {
        if (!(fact.isSecret || fact.isCore || fact.state || fact.narrative || ['high','milestone'].includes(fact.importance)) ||
            fact.manual || fact.authorRevoked?.length || fact.authorOriginalContent || fact.supersededBy ||
            fact.narratorChoice || fact.evidenceIssue || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length ||
            graph.hasFactHolderAtFloor(fact.id)) continue;
        const scene=scenes.get(fact.eventId) ?? event;
        if (scene.rejectedPairs?.some(p=>p.factId===fact.id)) continue;
        const text=fact.content.trim(), start=prose.indexOf(text);
        if (start<0 || start!==prose.lastIndexOf(text) || text.length>108 || uncertain.test(text) || negative.test(text) ||
            future.test(text) || /[，,、：:“”「」]|声称|故意骗|佯装|试图|似乎|据称|暗示|只是想|谎|听闻|并不|假扮|从未|否认/u.test(text)) continue;
        const actors=(scene.participants || []).filter(id=>{
            const name=graph.npcs.get(id)?.name;
            if (!people.has(id) || !name || name.length<2 || !text.startsWith(name) || graph.resolveNpcId(name)!==id ||
                graph.archivedNpcs?.has(id) || (scene.trackedNpcs?.length && !scene.trackedNpcs.includes(id))) return false;
            return /^(?:独自|亲手|亲自|悄悄|偷偷|秘密|暗中)?(?:(?:把|将)[\p{L}\d]{1,24}?(?:藏进|藏在|封入|锁进|转移到|移到|放进|存入)|藏起了|销毁了|锁上了|密封了|转移了|取出了|打开了|发现了)[\p{L}\d]{2,64}[。！!]?$/u.test(text.slice(name.length));
        });
        if (actors.length!==1) continue;
        const rest=text.slice(graph.npcs.get(actors[0]).name.length);
        if (names.some(n=>n.length>=2 && rest.includes(n)) || /交给|转交|委托|命令|要求|指示|让|请|打算|阻止|还未|拒绝|未把|不会|没能/u.test(rest)) continue;
        literals ??= literalSentences(prose);
        if (literals.has(attributionKey(text))) add('grant',{text,start},fact,actors[0],true);
    }
    const mode=event.backfill?.narrationPov || event.narrationPov;
    const view=owner && mode ? roleNarration(prose,mode,[owner.name,...(owner.aliases||[])],roster) : '';
    for (const s of sentences(prose)) {
        if (sceneOnly({content:s.text}) && !facts.some(row=>row.norm===s.norm)) continue;
        // A rewritten quote may have been rejected on the resolution
        // while the initial "opened the box" matched a separate fact.
        // Request a fresh literal quote for the specifically rejected pair.
        for (const pair of event.rejectedPairs || []) {
            const fact = graph.facts.get(pair.factId);
            const prior = fact?.supersedesFactId && graph.facts.get(fact.supersedesFactId);
            const topic = prior?.narrative?.key;
            const mentionsPair = s.text.includes(pair.npcId) || (graph.isProtagonistId?.(pair.npcId) && /你(?!们)/u.test(s.text));
            if (!topic || !s.text.includes(topic) || !mentionsPair ||
                fact.eventId!==event.id || fact.authorRevoked?.includes(pair.npcId) ||
                !graph.knowledgeAt(pair.npcId,prior.id,floor-1) || graph.knowledgeAt(pair.npcId,fact.id,floor) ||
                !/确认|查明|揭晓|证实|揭开|破解|解开|发现/u.test(s.text)) continue;
            add('grant',s,fact,pair.npcId);
        }
        const terms = topicWords(s.norm, names);
        const key = paraphraseKey(s.text);
        const eventAction=identify(s.text) || (owner && /^你(?!们)/u.test(s.text) && identify(owner.name+s.text.slice(1)));
        if (eventAction?.to && handoverRefused(prose,s.text,eventAction.to)) continue;
        // The extractor writes the name in content while narration retains
        // 你. Keep a handover separate from a later receipt of the same item.
        // A sentence can contain both someone's action and the protagonist's
        // own observation. Match both clauses before testing for omissions.
        // Preserve the source and offsets for any subsequent review request.
        const narrative=view ? view.slice(s.start,s.start+s.text.length) : s.text;
        const namedProse=owner && /你(?!们)/u.test(narrative) && !/[“「『"]/u.test(s.text)
            ? canonical(narrative.replace(/你(?!们)/gu,owner.name)) : '';
        const exact = facts.filter(row => {
            if (namedProse && namedProse===row.norm) return true;
            if (eventAction && row.exactAction) return row.exactAction.key===eventAction.key;
            return (key && key === row.key) || row.quotes.some(q => s.norm.includes(q) || namedProse.includes(q)) ||
                (s.norm.length>=6 && row.norm.includes(s.norm) && prose.includes(row.fact.content));
        });
        const matches = exact.length ? exact : facts.filter(row => {
            if ((key && row.key) || (eventAction && row.exactAction)) return false;
            if (s.type && row.type && s.type !== row.type) return false;
            // A fact about possessing the ledger is not the later promise
            // to deliver it, even when both involve exactly the same names.
            if (!row.type && ['promise','revision','communication'].includes(s.type)) return false;
            if (!sameTopic(terms, row.terms)) return false;
            if (names.some(name => s.norm.includes(name) && row.norm.includes(name))) return true;
            return s.type && s.type === row.type &&
                (!names.some(n => s.norm.includes(n)) || !names.some(n => row.norm.includes(n)));
        });
        // “某人亲眼看见…” already used verbatim for this person's
        // WITNESS edge is evidence of that event, not another missing fact.
        const witnessed = (report?.witnessEvidence || []).find(w =>
            prose.includes(w.quote) && w.quote.includes(s.text) && s.text.startsWith(w.npcId) &&
            /^亲(?:眼看见|耳听到)[^，；。！？\n]{1,48}[。！]?$/u.test(s.text.slice(w.npcId.length)) &&
            facts.some(row=>row.fact.id===w.factId));
        if (witnessed && !matches.length) continue;
        if (!matches.length) {
            // One verified transaction may span the handover and its receipt.
            // Only suppress a repeated check for the exact settled passage.
            if (s.type==='transfer' && facts.some(({fact,norm}) => norm.includes(s.norm) &&
                [...graph.commitments.values()].some(c=>c.history?.some(h=>h.floor===floor &&
                    h.factId===fact.id && h.status==='fulfilled' && h.quote?.includes(s.text))))) continue;
            // A weaker cue needs independently matching subject matter in the
            // companion summary. Its text and names never enter the result.
            if (s.type || eventAction?.to || summaryHint(s, summaries, names)) add('fact', s);
            continue;
        }
        for (const { fact, norm } of matches) {
            if (fact.authorOriginalContent || fact.manual || fact.supersededBy || fact.isSecret || fact.subtle || fact.inferenceTarget ||
                fact.requiresAbilities?.length) continue;
            for (const id of candidates.get(fact.eventId) || candidates.get(event.id)) {
                if (witnessed?.npcId===id || fact.authorRevoked?.includes(id) || graph.knowledgeEdges?.get(id)?.has(fact.id)) continue;
                // A separately documented receipt already accounts for the
                // named recipient of this exact handover, not a second item.
                if (eventAction?.to===id && facts.some(({fact:other,exactAction:a})=>
                    a?.from===id && a.item===eventAction.item && /^(?:接过|收下)$/u.test(a.verb) &&
                    other.eventId===fact.eventId && graph.knowledgeAt(id,other.id,floor)?.sourceType==='ACTOR')) continue;
                if (people.get(id)?.some(name => (matches.length === 1 || norm.includes(canonical(name))) &&
                    namedAction(s.text, name, s.type))) add('grant', s, fact, id);
            }
            if (autoCommitments && !fact.authorRevoked?.length && missingCommitment(graph, floor, s, fact)) {
                add('commitment', s, fact);
            }
        }
    }
    for (const gap of missingKnowledge(graph,event,prose,facts.map(row=>row.fact))) {
        const existing=gaps.find(g=>g.kind==='grant' && g.factId===gap.factId && g.npcId===gap.npcId);
        if (!existing) gaps.push(gap);
        else if (gap.sourceType==='HEARSAY' || (!existing.sourceType && !existing.actorOnly)) Object.assign(existing,gap);
    }
    return { gaps };
}
