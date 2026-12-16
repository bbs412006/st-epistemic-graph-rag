// An equality proof for a few unambiguous, single-clause paraphrases. No
// substring matching, fuzzy deletion, or rewriting of stored memories.
const uncertain = /未|没|不|无|否|别|禁止|拒绝|可能|也许|或许|疑似|大概|似乎|估计|仿佛|听|消息|据|传闻|谣|声称|宣称|自称|以为|猜|误|假|梦|是否|难道|如果|倘|打算|想要|准备|计划|希望|决定|答应|承诺|试图|尝试|请求|要求|必须|应该|应当|将要|将会|即将|原本|本来|差点|险些|再次|重新|又|仍|才|却|终于|撤回|取消|说|吗|呢|吧/;
const tuple = (...parts) => JSON.stringify(parts);

export function paraphraseKey(text) {
    if (typeof text !== 'string' || text.length > 100) return null;
    const t = text.trim().replace(/[。.]$/u, '');
    if (!/^[\p{Script=Han}a-zA-Z0-9·_-]{4,96}$/u.test(t) || uncertain.test(t)) return null;
    // The roles, including the direction of the exchange, are part of the key.
    let m = /^(.{1,16}?)[把将](.{1,36}?)(交给|递给|递交给|转交给|归还给|还给)了?(.{1,16})$/u.exec(t);
    if (m) return tuple(/还给/.test(m[3]) ? 'return' : m[3] === '转交给' ? 'relay' : 'give', m[1], m[2], m[4]);
    m = /^(.{1,16}?)从(.{1,16}?)手(?:中|里)接过了?(.{1,36})$/u.exec(t);
    if (m) return tuple('give', m[2], m[3], m[1]);
    m = /^(.{1,16}?)[把将](.{1,36}?)(放入|放进|装入|装进|收进|藏进|藏入)了?(.{1,36})$/u.exec(t);
    if (m) {
        const action = m[3].startsWith('藏') ? 'hide' : 'put';
        return tuple(action, m[1], m[2], m[4]);
    }
    m = /^(.{1,16}?)从(.{1,36}?)(?:取出|拿出)了?(.{1,36})$/u.exec(t);
    if (m) return tuple('take', m[1], m[3], m[2]);
    m = /^(.{1,16}?)(抵达|到达|离开|告知|告诉|约好|约定|拾起|捡起|打开|开启|关上|关闭)了?(.{1,40})$/u.exec(t);
    if (!m) return null;
    const action = { 抵达: '到达', 告知: '告诉', 约好: '约定', 拾起: '捡起', 开启: '打开', 关上: '关闭' };
    return tuple(action[m[2]] || m[2], m[1], m[3]);
}

// Keep exact and structured keys in separate namespaces. Exact equality
// remains available for unrestricted text even if no template applies.
export function evidenceKey(floor, text, structured = true) {
    const key = structured && paraphraseKey(text);
    return floor + (key ? '|fact|' + key : '|text|' + text.trim().replace(/\s+/g, ' '));
}

function simpleEdge(edge) {
    return (edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS') &&
        !edge.distortedContent && !edge.conflictRumor && !edge.noticedCue;
}

function plainFact(fact) {
    return fact.eventId && !fact.state && !fact.narrative && !fact.subtle && !fact.inferenceTarget &&
        !fact.supersedesFactId && !fact.supersededBy && !fact.requiresAbilities?.length;
}

// Multi-character prompts can omit the source type on a shared line. Never
// treat an unlabelled report, inference or conflicting account as direct proof.
export function allowSummaryParaphrase(fact, edgesByNpc) {
    if (fact.isSecret || !plainFact(fact) || !(edgesByNpc instanceof Map)) return false;
    let direct = false;
    for (const edges of edgesByNpc.values()) {
        const edge = edges.get(fact.id);
        if (!edge) continue;
        if (!simpleEdge(edge) || edge.learnedAtMsg !== fact.messageId) return false;
        direct = true;
    }
    return direct;
}

function sameAudience(edgesByNpc, first, second) {
    for (const edges of edgesByNpc.values()) {
        const a = edges.get(first), b = edges.get(second);
        if (!a && !b) continue;
        if (!a || !b || !simpleEdge(a) || !simpleEdge(b) || a.sourceType !== b.sourceType ||
            a.learnedAtMsg !== b.learnedAtMsg || a.sourceNpc !== b.sourceNpc || a.confidence !== b.confidence) return false;
    }
    return true;
}

// Called in descending relevance order. Keep the best representative before
// MMR and guard downstream expansion against filling the slot twice.
export function redundantEvidence(sorted, visible, edgesByNpc) {
    const seen = new Map(), skipped = new Set();
    for (const {factId} of sorted) {
        const {fact, edge, text} = visible.get(factId);
        if (!simpleEdge(edge) || !plainFact(fact)) continue;
        const key = paraphraseKey(text);
        if (!key) continue;
        const group = tuple(fact.eventId, fact.messageId, fact.timestamp, fact.isSecret, fact.anchor, key);
        const first = seen.get(group);
        if (!first) seen.set(group, factId);
        else if (sameAudience(edgesByNpc, first, factId)) skipped.add(factId);
    }
    return skipped;
}
