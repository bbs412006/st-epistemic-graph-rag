import { remapRoleReferences } from './perspective_beliefs.js';
import { quoteMatches, wholeRolePassage } from './backfill_evidence.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';

// Keep each call inside the existing silent extraction prompt limits. Offsets
// count UTF-16 code units, like String.slice and the local evidence checks.
const assistantLimit = 4200;
const userLimit = 1400;
const text = value => typeof value === 'string' ? value : '';
const list = value => Array.isArray(value) ? value : [];
const ref = value => typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value).trim();
const unique = values => [...new Set(values.map(v => text(v).trim()).filter(Boolean))];
const scene = /\n[ \t]*(?:(?:[-—*=_~·][ \t]*){3,}|#{1,6}[ \t]+|第[一二三四五六七八九十百\d]+[章节幕场])/gu;
const sentence = /[。！？!?；;…]+[”’」』）》)]*|[.](?=\s)|\n/gu;

function boundary(source, offset) {
    if (/[\uD800-\uDBFF]/.test(source[offset - 1]) || (source[offset - 1] === '\r' && source[offset] === '\n')) return offset - 1;
    return offset;
}

function* slices(source, limit, from = 0, to = source.length) {
    const overlap = Math.floor(limit / 24);
    for (let start = from; start < to;) {
        const cap = Math.min(to, start + limit);
        if (cap === to) {
            yield [start, to];
            break;
        }
        // Never take a tiny early break if a later, clean boundary is available.
        const min = start + Math.floor(limit * 0.65);
        const tail = source.slice(min, cap);
        let end, next;
        for (const m of tail.matchAll(scene)) end = next = min + m.index + 1;
        if (!end) {
            for (const re of [/\n[ \t]*\n/g, /\n/g, sentence, /[，,、\s]/g]) {
                for (const m of tail.matchAll(re)) end = min + m.index + m[0].length;
                if (end) break;
            }
            end = boundary(source, end ?? cap);
            next = boundary(source, end - overlap);
            // Start the overlap on a whole preceding sentence if possible.
            const rest = source.slice(next, end);
            const m = rest.match(sentence);
            if (m) {
                const offset = rest.indexOf(m[0]) + m[0].length;
                if (offset < rest.length - 12) next += offset;
            }
        }
        yield [start, end];
        start = next;
    }
}

// A review hint may narrow the allowed prose, never add new prose. Even a
// malformed hint containing summary text cannot enter the provider request.
function repairRanges(source, gaps) {
    const ranges = [];
    let missing = false;
    for (const gap of gaps) {
        const quote = text(gap?.text);
        const pos = Number.isInteger(gap?.start) ? gap.start : source.indexOf(quote);
        if (!quote.trim() || pos < 0 || !source.startsWith(quote, pos)) {
            missing = true;
            continue;
        }
        const end = pos + quote.length;
        let left = boundary(source, Math.max(0, pos - 128));
        let right = boundary(source, Math.min(source.length, end + 128));
        const before = source.slice(left, pos);
        const after = source.slice(end, right);
        // Include the preceding sentence for pronouns, and finish the clause
        // after the claim so a denial ("但她没听到") cannot be cut away.
        const stops = [...before.matchAll(sentence)];
        const prior = stops.at(-2);
        if (prior) left += prior.index + prior[0].length;
        const following = after.match(sentence)?.[0];
        if (following) right = end + after.indexOf(following) + following.length;
        for (const m of before.matchAll(scene)) left = Math.max(left, pos - before.length + m.index + m[0].length);
        const cut = after.search(scene);
        if (cut >= 0) right = Math.min(right, end + cut);
        ranges.push([left, right]);
    }
    const merged = [];
    for (const [a,b] of ranges.sort((x,y) => x[0] - y[0])) {
        const previous = merged.at(-1);
        if (previous && previous[1] >= a) previous[1] = Math.max(previous[1], b);
        else merged.push([a,b]);
    }
    return { ranges: merged, missing };
}

export function splitTurnSources({ assistantText = '', userText = '', gaps = [], smaller=false } = {}) {
    const prose = text(assistantText);
    if (!prose.trim()) return [];
    const targeted = list(gaps).length > 0;
    const { ranges, missing } = targeted ? repairRanges(prose, gaps) : { ranges: [[0, prose.length]] };
    const user = targeted ? '' : text(userText);
    const inputs = [...slices(user, userLimit)];
    const parts = [];
    // User text precedes the reply. Keep only its final piece attached to
    // the opening of the reply. Never generate a cross product of requests.
    const add = (a, b, [u, v] = [0,0]) => parts.push({
        assistantText: prose.slice(a,b), assistantStart: a,
        userText: user.slice(u,v), userStart: u,
        targeted, partIndex: parts.length,
        ...(missing && { incompleteSource: true })
    });
    const last = inputs.pop();
    for (const input of inputs) add(0, 0, input);
    for (const [from,to] of ranges) {
        for (const [start,end] of slices(prose, smaller ? Math.min(2100,Math.max(400,Math.ceil(prose.length/2))) : assistantLimit, from, to)) {
            add(start, end, start === 0 ? last : undefined);
        }
    }
    for (const part of parts) part.partCount = parts.length;
    return parts;
}

// Without offsets, only the literal shared suffix/prefix is overlap. An
// identical action in two disjoint passages is two different occurrences.
function sharedPassage(previous, current) {
    if (!previous) return '';
    const a = text(previous.assistantText), b = text(current.assistantText);
    if (Number.isInteger(previous.assistantStart) && Number.isInteger(current.assistantStart)) {
        const count = previous.assistantStart + a.length - current.assistantStart;
        if (count <= 0 || count > a.length || count > b.length) return '';
        const suffix = a.slice(-count);
        return b.startsWith(suffix) ? suffix : '';
    }
    for (let n = Math.min(a.length, b.length, assistantLimit / 24); n > 0; n--) {
        if (a.endsWith(b.slice(0, n))) return b.slice(0, n);
    }
    return '';
}

const clock = value => value.storyTime || value.timestamp || value.time;
function proofKey(fact, location) {
    return JSON.stringify([fact.content.trim(), location, clock(fact), !!fact.isSecret, !!fact.subtle,
        !!fact.inferenceTarget, unique(list(fact.requiresAbilities)).sort(), fact.supersedesFactId]);
}

// An overlap may contain a richer rendering of the same state or clue.
// Combine optional fields only when there is no conflicting observation.
function sameObservation(current, prior, passage, literal) {
    if (!prior || !includesQuote(passage, literal) || !includesQuote(passage, prior.literal)) return false;
    for (const key of ['state','narrative']) {
        if (current[key] && prior.fact[key] && JSON.stringify(current[key]) !== JSON.stringify(prior.fact[key])) return false;
    }
    return true;
}

function appendUnique(target, key, items, seen, prior) {
    for (const item of items) {
        const signature = key + JSON.stringify(item);
        if (seen.has(signature)) continue;
        seen.add(signature);
        if (prior?.has(signature)) continue;
        (target[key] ??= []).push(item);
    }
}

// Reuse the ordinary ingestion path after a *single* merge. No facts are
// committed between calls. Local IDs restart in each answer and may collide
// with persistent short IDs, so never fall through to a different part's map.
export function mergeTurnResponses(parts, { knownFactIds = [], graph = null, roleParts, fullProse } = {}) {
    const ordered = Array.from(parts, (part,index) => part ?? { partIndex:index })
        .sort((a,b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
    if (ordered.length === 1 && ordered[0]?.payload && (ordered[0].partCount ?? 1) === 1 &&
        !ordered[0].incompleteSource && (ordered[0].partIndex ?? 0) === 0) {
        const p=ordered[0].payload;
        if (typeof p!=='object' || Array.isArray(p)) return p;
        const {personaGrants,...clean}=p;
        const legacy = Array.isArray(personaGrants) && graph?.activePersonaId
            ? personaGrants.filter(g => g && typeof g === 'object').map(g => ({ ...g, npcId: g.npcId || graph.activePersonaId }))
            : [];
        if (legacy.length) clean.grants = [...(Array.isArray(p.grants) ? p.grants : []), ...legacy];
        return clean;
    }
    const result = { facts: [], grants: [], present: [], userPresent: [] };
    const known = new Set([...knownFactIds].map(ref).filter(Boolean));
    const aliases = new Map(), seen = new Set(), tracked = [], allSeenPresent = [];
    let explicitTracking = false, previous, previousFacts = new Map(), previousMetadata, lastPresent = null;
    const fail = () => { result.incompleteExtraction = true; };
    let lastIndex = -1;
    for (const [i, part] of ordered.entries()) {
        if (part.incompleteSource || (part.partCount ?? ordered.length) !== ordered.length ||
            (part.partIndex ?? i) !== i) fail();
        if (part.partIndex === lastIndex) continue;
        lastIndex = part.partIndex ?? i;
        const p = part.payload;
        if (!p || typeof p !== 'object') { fail(); continue; }
        const facts = list(p.facts);
        const legacyPersona = Array.isArray(p.personaGrants) && graph?.activePersonaId
            ? p.personaGrants.filter(g => g && typeof g === 'object').map(g => ({ ...g, npcId: g.npcId || graph.activePersonaId }))
            : [];
        const grants = [...list(p.grants), ...legacyPersona];
        const hasUpdates = !!(facts.length || grants.length || p.commitments?.length);
        // A targeted patch may return only grants or commitment updates to
        // an existing fact. Its original scene will be checked at commit.
        const referencesOnly = part.targeted && hasUpdates && !facts.length &&
            [...grants,...list(p.commitments)].every(item => known.has(ref(item?.factId)));
        if (p.incompleteExtraction || p.partialDelta ||
            (!Array.isArray(p.facts) && !(referencesOnly && p.facts === undefined)) ||
            (!Array.isArray(p.grants) && !(referencesOnly && p.grants === undefined))) fail();
        for (const name of ['present','participants','earlierPresent','earlierParticipants','trackedNpcs','userPresent','userMsgPresent']) {
            if (p[name] !== undefined && (!Array.isArray(p[name]) || p[name].some(person => !text(person).trim()))) fail();
        }
        for (const name of ['commitments']) {
            if (p[name] !== undefined && !Array.isArray(p[name])) fail();
        }
        if (p.noNewFacts !== undefined && typeof p.noNewFacts !== 'boolean') fail();
        if ((p.noNewFacts === true && hasUpdates) || (p.noNewFacts === false && !hasUpdates)) fail();
        const prose = text(part.assistantText);
        if (!prose.trim()) {
            // An input-only piece is context, not authorization or evidence.
            if (hasUpdates || !text(part.userText).trim()) fail();
            continue;
        }
        const present = unique(list(p.present ?? p.participants));
        const earlier = unique(list(p.earlierPresent ?? p.earlierParticipants));
        const roster = unique([...present, ...earlier]);
        if (!previous && !part.targeted && !part.assistantStart) result.userPresent = unique(list(p.userPresent ?? p.userMsgPresent));
        allSeenPresent.push(...roster);
        if (Array.isArray(p.present) || Array.isArray(p.participants)) lastPresent = present;
        explicitTracking ||= Array.isArray(p.trackedNpcs);
        tracked.push(...(Array.isArray(p.trackedNpcs) ? p.trackedNpcs : roster));
        if (clock(p)) result.storyTime = clock(p);
        for (const key of ['summary','location']) if (p[key]) result[key] = p[key];
        for (const [name, names] of Object.entries(p.aliases || {})) {
            aliases.set(name, unique([...(aliases.get(name) || []), ...[names].flat()]));
        }
        const evidence = fullProse && Number.isInteger(part.assistantStart)
            ? wholeRolePassage(fullProse, part.assistantStart, prose.length) : prose;
        const patches = p.profilePatches || [];
        // Only remove adjacent repetitions. A change back to an earlier
        // stance or profile after a distinct one is a real update.
        const metadata = new Set();
        const profiles = Array.isArray(patches) ? patches :
            Object.entries(patches).map(([npc,patch]) => ({npc, ...patch}));
        appendUnique(result, 'profilePatches', profiles.filter(row=>!row?.quote || includesQuote(evidence,row.quote)),
            metadata, previousMetadata);

        const ids = new Map(), local = new Map(), duplicates = new Set(), currentFacts = new Map();
        const used = new Set();
        const resolve = value => {
            const id = ref(value);
            if (!id || duplicates.has(id)) return null;
            if (used.has(id)) return ids.get(id);
            return known.has(id) ? id : null;
        };
        const overlap = sharedPassage(previous, part);
        for (const f of facts) {
            const id = ref(f?.id);
            if (id && used.has(id)) {
                duplicates.add(id);
                fail();
            }
            used.add(id);
        }
        const quotes = new Map();
        for (const g of grants) {
            const span = text(g?.quote).trim() && findQuoteSpan(prose, g.quote);
            if (span) quotes.set(ref(g.factId), span.matched);
        }
        const isPublicFact = (f) => Boolean(f && !f.isSecret && !f.subtle &&
            !(Array.isArray(f.requiresAbilities) && f.requiresAbilities.length) &&
            !/(?:藏进|藏入|暗藏|内藏|藏好|藏起|藏到|藏在|藏着|藏有|锁进|封入|塞进|塞入|暗格|暗袋|暗中|偷偷|悄悄|独自|私下|背着|瞒着|避开|私密|秘密|密谋|趁人不备|\b(?:hid|hidden|secret|password|concealed)\b)/iu.test(text(f.content)));
        for (const [seq, source] of facts.entries()) {
            if (!text(source?.content).trim()) { fail(); continue; }
            const id = ref(source.id);
            const rawFactQuote = text(source.quote).trim();
            const sourceQuoteSpan = rawFactQuote ? findQuoteSpan(prose, rawFactQuote) : null;
            const sourceQuoteGrounded = !sourceQuoteSpan && rawFactQuote && !/[<>]/u.test(rawFactQuote) &&
                isPublicFact(source) && quoteMatches(prose, rawFactQuote);
            if (rawFactQuote && !sourceQuoteSpan && !sourceQuoteGrounded) { fail(); continue; }
            const literalSpan = sourceQuoteSpan || [source.anchor, source.content, quotes.get(id)]
                .map(s => text(s).trim() && findQuoteSpan(prose, s)).find(Boolean);
            if (!literalSpan && !sourceQuoteGrounded) { fail(); continue; }
            const literal = literalSpan ? literalSpan.matched : rawFactQuote;
            const fact = { ...source };
            if (sourceQuoteSpan) fact.quote = sourceQuoteSpan.matched;
            const anchorSpan = text(fact.anchor).trim() && findQuoteSpan(prose, fact.anchor);
            fact.anchor = anchorSpan ? anchorSpan.matched : literal;
            delete fact.segmentIndex;
            delete fact.shortId;
            delete fact.supersededBy;
            if (!clock(fact) && clock(p)) fact.storyTime = clock(p);
            if (fact.supersedesFactId != null) {
                const earlier = resolve(fact.supersedesFactId);
                if (!earlier || ref(fact.supersedesFactId) === id) {
                    fail();
                    delete fact.supersedesFactId;
                } else fact.supersedesFactId = earlier;
            }
            const key = proofKey(fact, p.location);
            const prior = previousFacts.get(key);
            let target;
            if (sameObservation(fact, prior, overlap, literal)) {
                target = prior.fact;
                previousFacts.delete(key);
                for (const field of ['state','narrative','anchor','quote']) if (!target[field] && fact[field]) target[field] = fact[field];
                for (const field of ['entities','keywords']) if (fact[field]) {
                    target[field] = unique([...list(target[field]), ...list(fact[field])]);
                }
            } else {
                let keyId = 'chunk_' + i + '_' + seq;
                while (known.has(keyId)) keyId += '_';
                target = { ...fact, id: keyId, orderIndex: result.facts.length };
                result.facts.push(target);
            }
            currentFacts.set(key, { fact: target, literal });
            if (id) ids.set(id, target.id);
            local.set(target.id, target);
        }
        // Keep role evidence in its own numbered passage. A later scene
        // may repeat a local ID, name or quote without sharing the evidence.
        const owns = row => roster.includes(row?.npcId) ||
            roster.includes(graph?.resolveNpcId?.(row?.npcId,{contextNpcs:roster}));
        const roles = { present, ...(earlier.length ? { earlierPresent: earlier } : {}) };
        for (const key of ['relations','beliefs']) {
            let rows = remapRoleReferences(p[key],resolve);
            if (key === 'beliefs') rows = rows.filter(row=>owns(row) &&
                includesQuote(evidence, text(row.evidence).trim()));
            const start = result[key]?.length || 0;
            appendUnique(result, key, rows, metadata, previousMetadata);
            if (result[key]?.length > start) roles[key] = result[key].slice(start);
        }
        previousMetadata = metadata;
        if (roles.beliefs || roles.relations)
            roleParts?.push({ payload:roles, evidence, segment:i });
        const verify = npcGrantVerifier(prose, graph, roster, { presentRoster: roster });
        for (const key of ['grants','commitments']) {
            for (const item of (key==='grants'?grants:list(p[key]))) {
                const factId = resolve(item?.factId);
                const fact = local.get(factId);
                if (!factId || (!fact && !part.targeted && key === 'commitments')) { fail(); continue; }
                const fallbackFactQuote = text(fact?.quote).trim() || text(fact?.content).trim();
                const allowEmptyFallback = key === 'grants' && ['ACTOR', 'WITNESS'].includes(item?.sourceType) && isPublicFact(fact);
                const rawQuote = item.quote == null
                    ? fallbackFactQuote
                    : (text(item.quote).trim() || (allowEmptyFallback ? fallbackFactQuote : ''));
                const quoteSpan = rawQuote ? findQuoteSpan(prose, rawQuote) : null;
                if (key !== 'grants' && !quoteSpan) { fail(); continue; }
                if (key === 'grants' && !rawQuote) { fail(); continue; }
                const quote = quoteSpan ? quoteSpan.matched : rawQuote;
                const grant = { ...item, factId, quote };
                delete grant.segmentIndex;
                delete grant.sceneId;
                if (Array.isArray(item.basisFactIds)) {
                    grant.basisFactIds = item.basisFactIds.map(resolve);
                    if (grant.basisFactIds.some(id => !id || id === factId)) { fail(); continue; }
                }
                const patch = part.targeted && !fact;
                const presentMatch = roster.includes(grant.npcId) || (graph && roster.some(n =>
                    graph.resolveNpcId?.(n) === graph.resolveNpcId?.(grant.npcId)));
                const allowRemoteActor = grant.sourceType === 'ACTOR' && grant.remote === true;
                if (key === 'grants' && (!text(grant.npcId).trim() || !grant.sourceType || verify(grant, fact) ||
                    (!patch && ['ACTOR','WITNESS'].includes(grant.sourceType) && !presentMatch && !allowRemoteActor))) {
                    fail();
                    continue;
                }
                appendUnique(result, key, [grant], seen);
            }
        }
        previousFacts = currentFacts;
        previous = part;
    }
    const finalPresent = lastPresent !== null ? unique(lastPresent) : unique(allSeenPresent);
    const finalPresentSet = new Set(finalPresent);
    const finalEarlier = unique(allSeenPresent).filter(name => !finalPresentSet.has(name));
    result.present = finalPresent;
    if (finalEarlier.length) result.earlierPresent = finalEarlier;
    if (explicitTracking) result.trackedNpcs = unique(tracked);
    if (aliases.size) result.aliases = Object.fromEntries(aliases);
    if (!previous) fail();
    if (!result.facts.length && !result.grants.length && !result.commitments?.length) {
        result.noNewFacts = !result.incompleteExtraction;
    }
    return result;
}
