// Read-only, per-observer continuity. Never merge NPC IDs, grants or the
// speaker's vector query just because the author knows somebody's identity.
import { effectiveProfileProjection } from './character_sheet.js';
import { identityLinks, isDisguise } from './character_identity.js';
import { atLabelBoundary, containsLabel } from './recall_paths.js';
import { formatAddressWithVariants } from './address_usage.js';

const direct = type => type === 'ACTOR' || type === 'WITNESS';
const reunion = /好久不见|久别|重逢|再次相见|多年未见|上(?:一)?次(?:见面|碰面|分别|相见|告别)|临别时|分别(?:时|那天)|再会时/u;
const jointAction = /交给|递给|递到|相约|约好|约定|说好|答应|承诺|交还|转交|归还|借给|托付|送给|交换|一同|共同|一起|救下|救了|握手|拥抱|亲吻|争执|争吵|和解|分别|告别|道别|遇见|见面|碰面|相遇/u;

// Chinese names have no word boundaries. A registered 沈星岚 should
// never bring back 沈星's mask by matching just the first two characters.
function nameMatcher(graph, name) {
    const longer = [];
    for (const other of graph.npcs.keys()) {
        if (other.length > name.length && other.includes(name)) longer.push([other,other.indexOf(name)]);
    }
    if (!longer.length) return text => containsLabel(text,name);
    return text => {
        for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name,i+1)) {
            if (atLabelBoundary(text,name,i) && !longer.some(([full,offset]) => i>=offset && text.startsWith(full,i-offset))) return true;
        }
        return false;
    };
}

// Only direct recognition can connect accounts for local ranking. A report
// about somebody's identity is still recalled as a report in its own words.
function relatedNames(graph, observer, floor, query, present = []) {
    const byMask = new Map();
    for (const link of identityLinks(graph,observer,floor)) {
        if (!direct(link.sourceType)) continue;
        // Reuse of the same disguise is not enough to disambiguate its
        // earlier appearances. Retain the revelations as ordinary evidence.
        const unique = !byMask.has(link.mask) || byMask.get(link.mask)?.name === link.name;
        byMask.set(link.mask,unique ? link : null);
    }
    const relevant = term => present.includes(term) || (query.includes(term) && nameMatcher(graph,term)(query));
    const result = [];
    for (const link of [...byMask.values()].reverse()) {
        if (!link) continue;
        if (relevant(link.mask)) result.push({ ...link, related:link.name });
        if (relevant(link.name)) result.push({ ...link, related:link.mask });
        if (result.length >= 4) break;
    }
    return result.slice(0,4);
}

// Preserve the original target label and impression. Knowing both names
// makes the older one relevant, not a second relationship with a new owner.
export function relationAudience(graph, observer, floor, query, present) {
    if (!Array.isArray(present)) present = [];
    const links = relatedNames(graph, observer, floor, String(query || ''), present);
    return links.length ? [...present, ...links.map(link => link.related)] : present;
}

// Reuse only an actual attendee for meeting conditions. A mere mention in
// a question must never count as an encounter or change the stored parties.
export function recognizedPresent(graph, observer, floor, context) {
    const present = context.presentNpcs;
    if (!Array.isArray(present) || !present.includes(observer) || present.length<2) return present || [];
    const turn = String(context.queryText || '').trim().split('\n').at(-1);
    if (/缺席|离开|不在|走了|在外地|没来|没到|未到|未出现|未见到/u.test(turn)) return present;
    const others = present.filter(id => id !== observer);
    const links = relatedNames(graph,observer,floor,'',others);
    return links.length ? [...present, ...links.map(link => link.related)] : present;
}

export function profileForSpeaker(graph, npc, floor) {
    if (!isDisguise(npc)) return graph.formatNpcProfileText(npc,{includePrivate:true,maxFloor:floor});
    // A mask is its own stage identity. A profession or personal secret on an
    // old imported mask card may itself disclose the person behind the mask.
    const safeLook = text => {
        if (!text || /真实|其实|原来|身份|就是|竟是|真名|假名|化名|伪装|假扮|自称|名叫|冒充/u.test(text)) return '';
        for (const name of graph.npcs.keys()) {
            if (name !== npc && containsLabel(text, name)) return '';
        }
        return text;
    };
    const { selfTitle, selfTitleVariants, appearance, outfit } = effectiveProfileProjection(graph, npc, floor);
    const safeTitle = safeLook(selfTitle);
    const safeVariants = Array.isArray(selfTitleVariants)
        ? selfTitleVariants.map(safeLook).filter(v => v && v !== safeTitle)
        : [];
    const look = safeLook(appearance);
    const worn = safeLook(outfit);
    const parts = [];
    if (safeTitle) parts.push(`自称${formatAddressWithVariants(safeTitle, safeVariants)}`);
    if (look && worn && look !== worn) {
        parts.push('固有外貌：' + look, '当前穿戴：' + worn);
    } else if (look) {
        parts.push('外貌：' + look);
    } else if (worn) {
        parts.push('当前穿戴：' + worn);
    }
    return parts.length ? { publicText: parts.join(' ｜ '), privateText: '' } : {};
}

function reunionPartners(graph, observer, floor, turn, present) {
    if (!reunion.test(turn) || !Array.isArray(present)) return [];
    const cast = present.includes(observer) ? present.filter(name => name!==observer && graph.npcs.has(name)) : [];
    const explicit = cast.filter(name => turn.includes(name) && nameMatcher(graph,name)(turn));
    if (explicit.length) return explicit;
    const actor = graph.npcs.get(graph.personaIdAtFloor?.(floor));
    // A greeting from the user can look back at their own earlier meeting.
    return actor?.id && actor.id !== observer ? [actor.id] : cast.length===1 ? cast : [];
}

function jointExperience(graph, observer, partners, row) {
    const {fact,edge,text} = row;
    if (edge.distortedContent || !direct(edge.sourceType) || edge.learnedAtMsg!==fact.messageId ||
        fact.isFalseRumor || fact.inferenceTarget || !jointAction.test(text) ||
        /提到|听说|据说|如果|假如|打算|计划|曾听|梦见|照片|肖像|请求|安排|未曾|没有|拒绝|未能/u.test(text)) return false;
    const event = graph.events.get(fact.eventId);
    const observerProtag = Boolean(graph.isProtagonistId?.(observer));
    const hasObserver = containsLabel(text,observer) || (observerProtag && /你(?!们)/u.test(text));
    if (!event?.participants?.includes(observer) || !hasObserver) return false;
    return partners.some(name => {
        const isProtag = Boolean(graph.isProtagonistId?.(name)) || name === graph.personaIdAtFloor?.(fact.messageId);
        const npc = graph.npcs.get(name);
        const label = npc?.name || name;
        if (isProtag) {
            return (event.participants.includes(name) || graph.personaIdAtFloor?.(fact.messageId) === name) &&
                (containsLabel(text, name) || containsLabel(text, label) || /你(?!们)/u.test(text));
        }
        return graph.npcs.has(name) && event.participants.includes(name) && containsLabel(text, name);
    });
}

export function rankCharacterEvidence(view,evidence,candidates) {
    const {graph,resolvedNpc:npc,currentMsgId:floor,queryContext,rOpts} = view;
    const turn = queryContext?.turnText ?? queryContext?.querySegments?.currentText ??
        view.queryText.trim().split('\n').at(-1);
    if (!turn || typeof turn !== 'string' || !rOpts.queryExpansion) return;
    const links = relatedNames(graph,npc,floor,turn);
    const related = links.map(link => nameMatcher(graph,link.related));
    const partners = reunionPartners(graph,npc,floor,turn,queryContext?.presentNpcs || []);
    const askingWho = /谁(?:说|告诉|转告|通知)|听谁说|从哪(?:里)?听/u.test(turn);
    const askingWhat = /亲眼|亲耳|亲历|当时(?:听|看)[见到]/u.test(turn);
    if (!links.length && !partners.length && !askingWho && !askingWhat) return;
    let meeting;
    for (const [factId, candidate] of candidates) {
        const {scoreBreakdown:sb} = candidate;
        if (candidate.isSupersededInNpcMind || sb.noisePenalty) continue;
        const row = evidence.visible.get(factId);
        if (!row) continue;
        if (links.length) {
            const reveal = links.some(link => link.factId===factId);
            if (reveal || related.some(matches => matches(row.text))) {
                sb.identityBoost = reveal ? 0.22 : 0.15;
                candidate.score += sb.identityBoost;
            }
        }
        if (partners.length && (!meeting || meeting.messageId < candidate.messageId ||
            (meeting.messageId === candidate.messageId && meeting.orderIndex < candidate.orderIndex)) &&
            jointExperience(graph,npc,partners,row)) meeting=candidate;
        if ((sb.topicLexical || sb.lexical || sb.referenceBoost || sb.turnBoost) &&
            ((askingWho && candidate.sourceNpc && ['HEARSAY','RUMOR_FALSE'].includes(candidate.sourceType)) ||
                (askingWhat && direct(candidate.sourceType) && !row.edge.distortedContent))) {
            sb.sourceBoost = 0.10;
            candidate.score += sb.sourceBoost;
        }
    }
    if (meeting) {
        meeting.scoreBreakdown.reunionBoost=0.36;
        meeting.score+=meeting.scoreBreakdown.reunionBoost;
    }
}
