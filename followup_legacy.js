import { bookSources } from './archive_sources.js';
import { extractAssistantStoryText } from './story_filter.js';
import { rowData } from './floor_source.js';
import { stripPrivatePanels, TRANSAM_BIG_SUMMARY_KEY as META } from './transam_bridge.js';
import { deliveryObject, factPassage, isOpenClue, isResolvedClue } from './followup_evidence.js';
import { followupSources } from './followup_review.js';
import { isNewPromise } from './commitment_extraction.js';
import { fingerprint } from './transam_patch_utils.js';

// A mounted book is often a read-only archive of a different conversation.
// Mirror TRANS-AM's writer ownership check, including a pending UI unbind.
export function ownedLegacyBook(context) {
    const id = context?.getCurrentChatId ? context.getCurrentChatId() : context?.chatId;
    const data = context?.chatMetadata;
    const meta = data?.[META];
    if (!id || (context.chatId && context.chatId !== id) || meta?.ownerChatId !== id ||
        (meta.autoBoundWorldInfo === true && !data.world_info?.trim?.())) return '';
    return typeof meta.book === 'string' ? meta.book.trim() : '';
}

const pendingName = '📌 未决定事项（解决即删）';
const meta = entry => entry?.extra?.[META];
const enabled = entry => !entry.disable && entry.enabled !== false;
const lines = text => typeof text === 'string' ? text.split(/\r?\n/)
    .map(line => line.trim().replace(/^[-*•]+\s*/, ''))
    .filter(line => line && !/^【未决定事项】|^（.*当前无未决定事项.*）$/.test(line)) : [];

// Normalize the lookup only. Old summaries may omit the agreement verb
// immediately before a date. Keep every participant and all terms intact.
function key(text) {
    if (typeof text !== 'string') return '';
    return text.normalize('NFKC').trim().replace(/[。.!！;；]+$/u, '')
        .replace(/[,;、(]\s*(?:待兑现|未兑现|尚未履行|待履行|待跟进|未完成|待查)\)?$/u, '')
        .replace(/约好了?|说好|商定/gu, '约定').replace(/交还/gu, '归还').replace(/\s+/gu, ' ')
        .replace(/^([\p{Script=Han}·]{2,12}?)(?:答应|承诺|约定)了?(?=(?:明[天日晚早晨夜]|今[天晚]|次日|大?后[天日]|\d{1,2}月).{2})/u, '$1');
}

function parseLine(line) {
    const text = line.normalize('NFKC').replace(/[–—−~～]/g,'-').replace(/【/g,'[').replace(/】/g,']');
    const match = /^\[(?:[^\]]*\|\s*)?#(\d+)(?:\s*-\s*#?(\d+))?\s*\]\s*(.+)$/u.exec(text) ||
        /^#(\d+)(?:\s*-\s*#?(\d+))?\s+(.+)$/u.exec(text);
    if (!match) return /[#\[\]<>]/.test(text) ? null : {text:key(text)};
    const from = Number(match[1]), to = Number(match[2] ?? match[1]);
    return !Number.isSafeInteger(to) || to < from ? null : {from, to, text:key(match[3])};
}

function readLedger(entries, sources) {
    const ledgers = entries.filter(e => meta(e)?.isPending === true || e?.name === pendingName || e?.comment === pendingName);
    if (ledgers.length) {
        // A disabled/empty ledger supersedes the per-event lines. Never
        // resurrect those lines, or pick arbitrarily among conflicting books.
        const time = e => Number(meta(e)?.updatedAt) || 0;
        ledgers.sort((a,b) => time(b)-time(a));
        const head = ledgers[0];
        if (!enabled(head) || (ledgers.length > 1 && time(head) === time(ledgers[1]))) return [];
        return lines(head.content);
    }
    // Before the dedicated entry was introduced, each archived event could
    // carry an open line. Only use events verified against the selected swipe.
    const verified = new Set(sources().map(s => s.m).filter(Boolean));
    const result = [];
    for (const entry of entries) {
        const info = meta(entry);
        if (!verified.has(info) || (!enabled(entry) && !info.closedByStage)) continue;
        const item = entry.content.match(/\n未决事项：([^\n]+)/u)?.[1]?.trim();
        if (!item || /^(?:无|未知|暂无|无未决事项)。?$/.test(item)) continue;
        const refs = info.source.map(([floor]) => floor);
        result.push('[#' + Math.min(...refs) + '-#' + Math.max(...refs) + '] ' + item);
    }
    return result;
}

function directWitness(graph, id, fact, at = fact.messageId) {
    const edge = graph.personas.has(id) ? graph.personaEvidenceAt(id, fact.id, at) : graph.knowledgeAt(id, fact.id, at);
    return edge && edge.learnedAtMsg === fact.messageId && ['WITNESS','ACTOR'].includes(edge.sourceType) &&
        !edge.forgotten && !edge.distortedContent && edge.confidence !== 0 && !edge.conflictRumor;
}

// Source and scope are revalidated by the shared summary verifier before any
// write. This earlier pass excludes stale rows and ambiguous matches locally.
function literalQuote(graph, fact, chat, sources) {
    const floor = fact.messageId;
    const row = chat[floor];
    if (!row || fact.manual || fact.inferenceTarget || graph.events.get(fact.eventId)?.manual ||
        fact.authorOriginalContent || fact.authorRevoked?.length || fact.supersededBy || !sources.validFact(fact)) return '';
    if ((row.is_hidden || row.is_system) && !rowData(row).mark?.batch && !row.extra?.epistemic_graph_hidden) return '';
    const prose = sources.proseAt(floor);
    if (!prose) return '';
    const literal = factPassage(fact, prose);
    if (!literal) return '';
    const at = prose.indexOf(literal);
    if (prose.indexOf(literal, at + 1) >= 0) return '';
    const before = prose.slice(0,at).split(/[。！？.!?；;\n]/u).at(-1);
    const after = prose.slice(at+literal.length).match(/^[^。！？.!?；;\n]*[。！？.!?；;]?/u)[0];
    const quote = (before + literal + after).trim();
    return /[<>?？]|并未|不曾|没有|拒绝|假如|如果|可能|计划|据说|听说|猜测|谎称|想象|打算|尚未|还未|未能|并非|准备|将会|试图/u.test(quote) ? '' : quote;
}

const changed = /取消|作废|撤回|改期|改约|推迟|延期|改到|改在|改为|改成|提前到|失约|违约|毁约|兑现|履行|履约/u;
const delivered = /交还|归还|还给|交付|交给|交回|送还|送达|交出|取回|送回/u;
const clueObject = /[红蓝白黑金银铜]?(?:手印|脚印|鞋印|靴印|指纹|刻痕|血迹|暗号|匿名信|无名信)/u;

function explicitChange(text, actor, subject) {
    if (!text.startsWith(actor)) return false;
    const act = text.slice(actor.length).trim().replace(/^(?:已(?:经)?|刚刚?|终于|随后|后来|如约|按(?:照)?约定|亲手|当场|正式|最终|主动|今天|今晚|当天)+/u,'');
    // “催促陆离归还钥匙” and “将归还钥匙” describe no actual handoff.
    if (changed.exec(act)?.index === 0) return true;
    const objectFirst = act.startsWith('把' + subject) || act.startsWith('将' + subject);
    if (objectFirst) {
        const verb = act.slice(1 + subject.length);
        return delivered.exec(verb)?.index === 0 || changed.exec(verb)?.index === 0;
    }
    if (/^(?:把|将)?(?:交还|归还|交付|送还|交出|取回|送回)/u.test(act) && changed.test(act)) return true;
    const verb = delivered.exec(act);
    return verb?.index === 0 && act.slice(verb[0].length).replace(/^了/u,'').startsWith(subject);
}

// A later delivery or discovery may never have received a status. Withhold
// the old opening only for a concrete match known to a common direct witness.
// Never infer a new status or give anyone the later information.
function contradicted(graph, fact, promise, witnesses, later, chat, sources) {
    const subject = promise ? deliveryObject(fact.content) : fact.content.match(clueObject)?.[0];
    if (!subject) return false;
    const actor = promise && fact.content.match(/^([\p{Script=Han}·]{2,12}?)(?=承诺|答应|许诺|保证|约好|约定|说好|商定)/u)?.[1];
    if (promise && !actor) return false;
    return later.some(next => {
        if (next.messageId <= fact.messageId || !next.content.includes(subject)) return false;
        if (promise ? !explicitChange(next.content, actor, subject) : !isResolvedClue(next.content)) return false;
        const line = literalQuote(graph,next,chat,sources);
        if (!line || /不(?:是|曾|会|属|来|取消)|没能|(?:未|没)(?:交|还|归|查|解|取|送|揭|取消)|部分|一半|正在|将要|或许|提议|催促|传闻|提醒|明天再|明晚再/u.test(line)) return false;
        return witnesses.some(id => directWitness(graph,id,next) && directWitness(graph,id,fact,next.messageId));
    });
}

// Only return identifiers and sentences from this conversation. Never turn
// prose in a ledger into new knowledge or infer a knower from an entry's name.
export function legacyFollowups({graph, context, bookName, book, storyFilter = null, proseAt, validFact}) {
    const report = {eligible:false, items:[], total:0, matched:0, skipped:0, duplicates:0, digest:''};
    if (!bookName || ownedLegacyBook(context) !== bookName || !Array.isArray(context.chat) || !book) return report;
    const entries = (Array.isArray(book) ? book : Object.values(book.entries || {}))
        .filter(e => e && (!e.world || e.world === bookName))
        .map(e => e.enabled === false ? {...e,disable:true} : e);
    const chat = context.chat;
    let cache;
    const archives = () => cache ??= bookSources(bookName, {entries}, chat);
    const legacy = readLedger(entries, archives);
    if (!legacy.length) return report;
    const sources = (proseAt && validFact) ? {proseAt,validFact} : followupSources(graph,chat,(text,floor) =>
        stripPrivatePanels(extractAssistantStoryText(text,storyFilter,floor).text)
            .replace(/<!--[\s\S]*?(?:-->|$)/g,'').replace(/<[^>]+>/g,'\n').trim());
    const resolved = entries.flatMap(e => Array.isArray(meta(e)?.resolvedHistory) ?
        meta(e).resolvedHistory.map(r => typeof r?.item === 'string' ? parseLine(r.item)?.text : '').filter(Boolean) : []);
    report.eligible = true;
    report.total = legacy.length;
    report.digest = fingerprint(JSON.stringify([legacy, resolved]));
    const existing = new Set(resolved);
    const usedIds = new Set();
    for (const c of graph.commitments.values()) {
        for (const v of c.history || [c]) {
            existing.add(key(v.content));
            if (v.factId) usedIds.add(v.factId);
        }
    }
    const requested = legacy.map(parseLine);
    const wanted = new Set(requested.map(i => i?.text).filter(s => s?.length >= 4));
    const candidates = new Map(), later = [];
    const people = [...graph.npcs.keys()];
    let verified;
    for (const fact of graph.facts.values()) {
        if (typeof fact.content !== 'string') continue;
        if (changed.test(fact.content) || delivered.test(fact.content) || isResolvedClue(fact.content)) later.push(fact);
        const text = key(fact.content);
        if (!wanted.has(text)) continue;
        if (fact.narrative || usedIds.has(fact.id)) existing.add(text);
        const row = chat[fact.messageId];
        if (!row) continue;
        const mark = rowData(row).mark;
        if (mark?.batch) {
            verified ??= new Set(archives().flatMap(s => s.refs.map(([floor]) => floor)));
            if (!verified.has(fact.messageId)) continue;
        }
        if (!candidates.has(text)) candidates.set(text, []);
        candidates.get(text).push({fact, origin:mark?.floor ?? fact.messageId});
    }
    for (const item of requested) {
        if (!item) continue;
        if (existing.has(item.text)) { report.duplicates++; continue; }
        const hits = candidates.get(item.text)?.filter(({origin}) =>
            item.from === undefined || (origin >= item.from && origin <= item.to));
        if (hits?.length !== 1) continue;
        const {fact} = hits[0];
        const quote = literalQuote(graph, fact, chat, sources);
        if (!quote || /已(?:经)?(?:履约|兑现|解决|揭晓|取消)/u.test(quote)) continue;
        const promise = isNewPromise(fact.content);
        if (!promise && !isOpenClue(fact.content)) continue;
        const witnesses = people.filter(id => directWitness(graph,id,fact));
        if (!witnesses.length || contradicted(graph,fact,promise,witnesses,later,chat,sources)) continue;
        report.items.push({floor:fact.messageId, factId:fact.id, quote,
            kind:promise ? 'promise' : 'thread', action:promise ? 'add' : 'open'});
        existing.add(item.text);
    }
    report.matched = report.items.length;
    report.skipped = report.total - report.matched;
    return report;
}
