// Re-rank only the current viewpoint's live candidates. No global graph walk, extra model or larger topK.
const generic = new Set([
    '我们','他们','她们','自己','玩家','用户','大家','对方','别人','附近','这里','那里','事情','东西','地方',
    '昨天','今天','明天','现在','刚才','之前','以后','最近','时候','当时','那个','这个','怎么','什么',
]);

// A trie intentionally returns overlapping phrases. A structured label containing a code,
// on the other hand, must not turn "A-712" into a hit for "A-7".
export function atLabelBoundary(text, label, i) {
    const left = text[i - 1] || '', right = text[i + label.length] || '';
    return !(/[a-z0-9_]/i.test(left) && /^[a-z0-9_]/i.test(label)) &&
        !(/[a-z0-9_]/i.test(right) && /[a-z0-9_]$/i.test(label));
}

export function containsLabel(text, label) {
    if (!label) return false;
    let i = text.indexOf(label);
    while (i >= 0) {
        if (atLabelBoundary(text, label, i)) return true;
        i = text.indexOf(label, i + 1);
    }
    return false;
}

const round = n => Math.round(n * 1000) / 1000;
const order = (a, b) => b.weight - a.weight || b.cand.score - a.cand.score ||
    (a.cand.factId < b.cand.factId ? -1 : a.cand.factId > b.cand.factId ? 1 : 0);

export function rankEvidencePaths({ query, visible, candidateMap, selfNames, options }) {
    if ((!options.queryExpansion && !options.episodes) || !query.trim()) return;
    const index = new Map(), topics = new Map(), cues = new Map();
    const focus = query.trim().split('\n').at(-1);
    const reference = /当年|当初|那时|曾经|从前|往事|早先|过去|旧事|那次|那晚|起初|当时|回忆|最初|remember|back then/i.test(query);
    const relationCue = /联系|有关|关系|牵连|牵涉|牵扯|相关|来历|缘由|线索|经手|背后|下落|去向|后来|查|追溯|源头|关联|原委|related|linked|involved|connection/i;
    const relational = relationCue.test(query);
    const focusedQuestion = relationCue.test(focus);
    const allow = t => t.length >= 2 && t.length <= 96 && !generic.has(t) && !selfNames.has(t) && !/^\d+$/.test(t);

    // The normal term index contains fragments and expansions. For links we need an
    // exact shared entity, attested on both sides, with its *local* document frequency.
    for (const [id, entry] of visible) {
        const cand = candidateMap.get(id);
        if (!cand || cand.scoreBreakdown.noisePenalty || cand.isSupersededInNpcMind || entry.edge.distortedContent ||
            entry.edge.conflictRumor || !['WITNESS', 'ACTOR'].includes(entry.edge.sourceType)) continue;
        // Retrieval has already checked that each entity occurs literally.
        const entities = new Set();
        for (const entity of entry.entities) {
            const term = entity.trim().toLowerCase();
            if (allow(term)) entities.add(term);
        }
        // Some imports carry keywords only. Avoid using short verbs as bridges.
        if (!entities.size && entry.fact.keywords?.length) {
            const text = entry.text.toLowerCase();
            for (const word of entry.fact.keywords) {
                if (typeof word !== 'string') continue;
                const term = word.trim().toLowerCase();
                if (term.length >= 3 && allow(term) && containsLabel(text, term)) entities.add(term);
            }
        }
        for (const term of entities) {
            if (!index.has(term)) index.set(term, []);
            index.get(term).push(cand);
        }
        if (entities.size) topics.set(id, entities);
    }
    const n = topics.size;
    if (!n) return;
    for (const [term, group] of index) {
        if (!containsLabel(query, term)) continue;
        const signal = Math.log((n + 1) / group.length) / Math.log(n + 1);
        if (group.length > 3 && signal < .24) continue;
        const weight = signal * (containsLabel(focus, term) ? 1 : .6);
        for (const cand of group) {
            if (!cues.has(cand)) cues.set(cand, []);
            cues.get(cand).push({term, weight});
        }
    }
    const anchors = [];
    for (const [cand, hits] of cues) {
        // Nested labels are a single observation, not independent corroboration.
        const independent = hits.filter(h => !hits.some(other => other !== h && other.term.includes(h.term)));
        independent.sort((a,b) => b.weight - a.weight);
        const best = independent[0].weight;
        const weight = Math.min(1, best + .45 * (independent[1]?.weight || 0));
        const detail = cand.scoreBreakdown;
        const reinforced = reference && options.strength ? detail.strength : 0;
        const boost = .22 * best ** 2 + .07 * (independent[1]?.weight || 0) +
            .22 * weight * reinforced;
        cand.score += boost;
        detail.anchorBoost = round(boost);
        if (weight >= .54 && (reference || relational || best >= .82)) {
            const focused = focusedQuestion && independent.some(h => h.weight >= .65 && containsLabel(focus, h.term));
            anchors.push({cand, weight, focused});
        }
    }
    anchors.sort((a,b) => Number(b.focused) - Number(a.focused) || order(a, b));
    let strongestChain;
    const paths = new Map();
    const remember = (anchor, cand, via, kind, weight) => {
        if (cand === anchor.cand || cand.scoreBreakdown.noisePenalty || weight <= 0) return;
        const prev = paths.get(cand.factId);
        if (!prev || weight > prev.weight) paths.set(cand.factId, {cand, origin: anchor.cand, weight, via, kind});
    };
    for (const anchor of anchors.slice(0, 3)) {
        const {cand: seed, weight} = anchor;
        for (const term of topics.get(seed.factId)) {
            const group = index.get(term);
            if (group.length < 2) continue;
            const linkQuery = anchor.focused ? focus : query;
            const unmentioned = !containsLabel(linkQuery, term);
            // A place alone is often ambiguous. Restrict incident reconstruction to
            // separate nearby events that share the explicitly anchored topic.
            if (options.episodes && (reference || weight > .8)) {
                for (const cand of group) {
                    const distance = Math.abs(cand.messageId - seed.messageId);
                    if (!distance || distance > 5) continue;
                    const locality = 1 - .08 * (distance - 1);
                    const specificity = Math.min(1, Math.log((n + 1) / group.length) / 1.6);
                    // An incidental shared person is weaker than the location or
                    // object explicitly named by the user.
                    const relevance = unmentioned ? .8 : 1;
                    remember(anchor, cand, term, 'episode', weight * locality * specificity * relevance);
                }
            }
            if (!options.queryExpansion || !unmentioned || group.length > 6 ||
                (n >= 8 && group.length * 3 > n)) continue;
            // Only one new entity may be crossed per edge. Stop at hubs, and never
            // accumulate a large bonus from many paths through the same people.
            const link = weight * Math.sqrt(2 / group.length) * (relational ? 1 : .76);
            for (const cand of group) {
                if (cand === seed) continue;
                remember(anchor, cand, term, 'entity', link);
                if (!relational || link < .65) continue;
                for (const next of topics.get(cand.factId)) {
                    if (topics.get(seed.factId).has(next) || containsLabel(linkQuery, next)) continue;
                    const others = index.get(next);
                    if (others.length < 2 || others.length > 4 || (n >= 8 && others.length * 3 > n)) continue;
                    for (const end of others) {
                        if (end === cand || end === seed) continue;
                        const strength = link * Math.sqrt(2 / others.length);
                        remember(anchor, end, next, 'chain', strength * .72);
                        if (anchor.focused && strength >= .65 && (!strongestChain || strength > strongestChain.strength)) {
                            strongestChain = { strength, path: [seed, cand, end] };
                        }
                    }
                }
            }
        }
    }
    // Apply before truncation and MMR; a corroborated fact still consumes a normal
    // slot. Cap the bonus and never displace the anchor with its own explanation.
    // Give separate events a first pass. Several background facts parsed from
    // one turn should not exhaust the entire budget for the next few turns.
    const seenEvents = new Set(), first = [], rest = [];
    for (const path of [...paths.values()].sort(order)) {
        const event = visible.get(path.cand.factId).fact.eventId || path.cand.factId;
        if (path.kind === 'episode' && seenEvents.has(event)) rest.push(path);
        else first.push(path);
        seenEvents.add(event);
    }
    for (const {cand, origin, weight, via, kind} of first.concat(rest).slice(0, 5)) {
        const boost = Math.min(.52 * weight, Math.max(0, origin.score - .015 - cand.score));
        if (boost <= 0) continue;
        cand.score += boost;
        Object.assign(cand.scoreBreakdown, {pathBoost: round(boost), pathKind: kind, pathTerm: via, pathOrigin: origin.factId});
    }
    return strongestChain?.path;
}

// One explicit, strongly connected three-fact path may use existing slots.
// Never resurrect a deduplicated candidate, or expand the caller's budget.
export function retainFocusedPath(seeds, pool, path) {
    if (!path || seeds.length < path.length || !path.every(item => pool.includes(item))) return;
    for (const item of path) {
        if (!seeds.includes(item)) {
            const replace = seeds.findLastIndex(seed => !path.includes(seed));
            if (replace < 0) return;
            seeds[replace] = item;
        }
        item.scoreBreakdown.focusedPath = path.indexOf(item) + 1;
    }
}
