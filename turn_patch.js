import { applyCommitmentChanges } from './commitment_extraction.js';
import { evidenceKey, forgottenPassages } from './memory_equivalence.js';
import { normalizeNarrative } from './narrative_threads.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';

const list = v => Array.isArray(v) ? v : [];
const text = v => typeof v === 'string' ? v.trim() : '';
const ref = v => Number.isSafeInteger(v) ? String(v) : text(v);
const stripMd = v => text(v).replace(/\*\*|__|~~|\*|`/gu, '');
const clean = v => stripMd(v).replace(/[\s。！？.!?]+$/u, '');
const same = (a, b) => !!clean(a) && evidenceKey(0, clean(a)) === evidenceKey(0, clean(b));
const direct = type => type === 'ACTOR' || type === 'WITNESS';
const relay = type => type === 'HEARSAY' || type === 'RUMOR_FALSE';
const protectedFact = f => f.manual || f.authorOriginalContent || f.supersededBy || f.sourceDeleted;
const sameReply = (a, b) => a && b && ['messageId', 'floorStamp', 'swipe', 'userStamp', 'userSwipe']
    .every(k => a[k] === b[k]);
const present = (who, scene) => list(scene.participants).includes(who);

// The prompt also contains context and candidate IDs. Neither is permission
// to repair a different claim, floor or Continue scene.
function reviewScope(graph, head, prose, gaps, segmentTexts) {
    const scenes = [head, ...list(head.segmentIds).map(id => graph.events.get(id))
        .filter(ev => sameReply(head, ev) && ev.segmentOf === head.id && !ev.sourceDeleted)];
    const scopes = [];
    for (const gap of list(gaps)) {
        const passage = text(gap?.text);
        if (!passage || !prose.includes(passage)) continue;
        const known = gap.factId && graph.resolveFactRef(ref(gap.factId));
        if (gap.factId && (!known || protectedFact(known))) continue;
        const possible = scenes.filter(scene => (!known || known.eventId === scene.id) &&
            (!gap.sceneId || gap.sceneId === scene.id) &&
            (gap.segmentIndex == null || (known?.segmentIndex ?? scene.segmentIndex) === gap.segmentIndex));
        const matches = list(segmentTexts).filter(s => text(s?.text).includes(passage));
        const eligible = possible.filter(scene => !segmentTexts?.length ||
            matches.some(s => (s.eventId ?? s.sceneId) === scene.id));
        if (eligible.length !== 1) continue;
        const scene = eligible[0];
        const body = matches.find(s => (s.eventId ?? s.sceneId) === scene.id)?.text || prose;
        if (body.indexOf(passage) !== body.lastIndexOf(passage) && !known) continue;
        scopes.push({ gap, scene, body, passage, known });
    }
    return scopes;
}

function quoteSpan(scope, quote) {
    if (quote.length < 3 || quote.length > 1800 || /[<>]/.test(quote)) return null;
    if (!includesQuote(scope.passage, quote)) return null;
    return findQuoteSpan(scope.body, quote);
}

function quoted(scope, quote) {
    return Boolean(quoteSpan(scope, quote));
}

function supportsFact(scope, quote, content) {
    const span = quoteSpan(scope, quote);
    if (!span || clean(content).length < 3 ||
        !(includesQuote(span.matched, clean(content)) || same(span.matched, content))) return false;
    // A clipped affirmative substring inside a question or denial is not an event.
    const matched = span.matched;
    const left = scope.body.slice(0, span.start).split(/[。！？\n.!?]/u).pop();
    const suffix = /[。！？.!?]$/u.test(matched) ? '' : scope.body.slice(span.end).match(/^[^。！？\n.!?]*[?？]?/u)[0];
    if (/如果|假如|倘若|想象|假装|梦见|猜测|据说|并非|也许|可能会|[?？]/u.test(left + matched + suffix)) return false;
    if (/(?:没有|未曾|并不|不会|没有人|没|未|不|否认)\s*$/u.test(left)) return false;
    if (/答应|承诺|约好|计划|提议|打算|准备|假设/u.test(left + matched) && !same(content, matched)) return false;
    return !/(?:没有|并未|不曾|没能|未曾|否认|不会)/u.test(matched) || same(matched, content);
}

// A proposed future recipient is not automatically a participant or a
// witness to the promise. Require the corresponding action in the excerpt.
function explicitRole(graph, npc, quote, type) {
    if (!direct(type)) return true;
    const names = [npc, graph.npcs.get(npc)?.name, ...graph.getUniqueAliasesForNpc(npc)];
    if (graph.isProtagonistId?.(npc) && !names.includes('你')) names.push('你');
    return names.some(name => {
        if (!name) return false;
        const at = name === '你' ? quote.search(/你(?!们)/u) : quote.indexOf(name);
        if (at < 0) return false;
        const before = quote.slice(0, at);
        const after = quote.slice(at + name.length).trimStart();
        if (type === 'WITNESS') return /^打开[^，。！？]{1,20}，亲眼(?:看见|读到)/u.test(after) || /^(?:亲眼|亲耳|清楚地|当场|也|终于|恰好)*(?:看见|看到|看清|目睹|听到|听见|听清|察觉|发现|认出|读到|saw\b|heard\b)/iu.test(after);
        if (/答应|承诺|约好|计划|提议|打算|准备|明天|将会/u.test(before)) return false;
        if (/(?:交给|还给|递给|交到|送给|递交给|转交给|交还给)了?$/u.test(before)) return true;
        return !!after && !/^[，,。.;；！？!?\s]|^(?:在场|在旁|站在|路过|没有|未曾|不在场)/u.test(after);
    });
}

function actualSpeaker(graph, scene, npcId, quote, edge) {
    if (!relay(edge.sourceType)) return true;
    const from = graph.resolveNpcId(edge.sourceNpc, { contextNpcs:scene.participants });
    if (!from || from === npcId || !present(from, scene) || !edge.distortedContent) return false;
    const lead = quote.slice(0, quote.indexOf(edge.distortedContent));
    const names = [from, graph.npcs.get(from)?.name, ...graph.getUniqueAliasesForNpc(from)];
    if (graph.isProtagonistId?.(from) && !names.includes('你')) names.push('你');
    return names.some(name => {
        if (!name) return false;
        const at = name === '你' ? lead.search(/你(?!们)/u) : lead.indexOf(name);
        return at >= 0 && /^(?:对|向|给|跟|告诉|转告|通知|告知|提醒|警告|解释|说|骗|透露|told\b|informed\b)/iu
            .test(lead.slice(at + name.length).trimStart());
    });
}

function newFact(input, id, floor, scene, orderIndex, quote) {
    // Only accept model-facing fields. In particular, never replay server
    // identifiers, timestamps, supersession links, embeddings or author flags.
    const labels = values => list(values).map(text).filter(v => v && quote.includes(v)).slice(0, 20);
    const state = input.state;
    const groundedState = state && ['entity', 'value'].every(k => text(state[k]) && quote.includes(state[k]));
    return {
        id, messageId:floor, content:text(input.content), anchor:quote, orderIndex,
        timestamp:scene.timestamp, entities:labels(input.entities), keywords:labels(input.keywords),
        isSecret:input.isSecret === true, subtle:input.subtle === true,
        requiresAbilities:list(input.requiresAbilities).map(text).filter(Boolean),
        ...(groundedState && { state }),
        ...(Number.isInteger(scene.segmentIndex) && { segmentIndex:scene.segmentIndex })
    };
}

// Called on a detached graph. The caller rechecks the chat, source and branch
// before publishing it, and decides coverage after another pass of reviewTurn.
export async function applyTurnPatch(graph, {
    event, floor, prose, payload, gaps, canCommit, autoCommitments = true, segmentTexts, supportedPersonaGrant
}) {
    const main = graph.events.get(event?.id);
    if (!sameReply(main, event) || main.messageId !== floor || main.sourceDeleted || main.segmentOf ||
        main.backfill || main.npcRepair || canCommit?.() === false) return null;
    const result = { addedFacts:0, addedFactIds:[], addedGrants:0, commitmentUpdatedCount:0, refusedGrants:0,
        narrativeUpdatedCount:0, grantedPairs:[] };
    const scopes = reviewScope(graph, main, text(prose), gaps, segmentTexts);
    if (!scopes.length || !payload) return result;
    const known = new Map();
    const addRef = (id, row) => {
        if (id) known.set(id, known.has(id) && known.get(id)?.fact?.id !== row.fact.id ? null : row);
    };
    for (const s of scopes) if (s.known) {
        const row = { fact:s.known, scene:s.scene };
        addRef(s.known.id, row);
        addRef(s.known.shortId, row);
    }
    const candidates = [...(graph.factsByFloor.get(floor) || [])].map(id => graph.facts.get(id)).filter(Boolean);
    const pending = new Map(), narratives = new Map();
    const proposals = [...list(payload.grants), ...list(payload.commitments)];
    let order = candidates.reduce((n, f) => Math.max(n, f.orderIndex ?? 0), -1);
    let seq = 0;
    for (const raw of list(payload.facts)) {
        const local = ref(raw?.id), content = text(raw?.content);
        if (!local || !content || /[<>]/.test(content)) continue;
        const quote = text(raw.quote) || text(raw.anchor) || text(proposals.find(p =>
            ref(p?.factId) === local && includesQuote(text(p.quote), clean(content)))?.quote);
        const matches = scopes.filter(s => supportsFact(s, quote, content));
        if (new Set(matches.map(s => s.scene.id)).size !== 1) continue;
        const { scene } = matches[0];
        const matchedQuote = quoteSpan(matches[0], quote)?.matched || quote;
        const existing = candidates.filter(f => f.eventId === scene.id &&
            (same(f.content, content) || same(f.authorOriginalContent, content) || same(f.anchor, matchedQuote)));
        if (existing.length > 1 || existing.some(protectedFact)) continue;
        let fact = existing[0];
        if (!fact) {
            // A request to repair only a grant or an existing commitment must
            // never create a duplicate fact under the provider's fresh ID.
            if (!matches.some(s => !s.known && (s.gap.kind === 'fact' || s.gap.kind === 'commitment'))) continue;
            let id;
            do { id = 'turn_' + floor + '_patch_' + (++seq); } while (graph.facts.has(id));
            fact = { ...newFact(raw, id, floor, scene, ++order, matchedQuote), eventId:scene.id };
            candidates.push(fact);
            if (!pending.has(scene)) pending.set(scene, []);
            pending.get(scene).push(fact);
        }
        const row = { fact, scene };
        addRef(local, row);
        const narrative = normalizeNarrative(raw.narrative);
        if (narrative && !fact.narrative && same(fact.content, content)) narratives.set(fact.id, narrative);
    }

    const presence = graph.messagePresence.get(floor);
    for (const [scene, facts] of pending) {
        const accepted = await graph.ingestEvent({ event:{...scene}, facts }, { beforeCommit:canCommit });
        if (accepted === null || canCommit?.() === false) return null;
        // Ingest updates the participant projection for a normal new event.
        // A patch must leave the selected scene's roster and receipt intact.
        graph.events.set(scene.id, scene);
        if (presence) graph.messagePresence.set(floor, presence);
        else graph.messagePresence.delete(floor);
        for (const f of facts) {
            if (Number.isInteger(f.segmentIndex)) graph.facts.get(f.id).segmentIndex = f.segmentIndex;
            result.addedFactIds.push(f.id);
        }
        result.addedFacts += facts.length;
    }

    const target = (claim, who = '') => {
        const row = known.get(ref(claim?.factId));
        if (!row) return null;
        const fact = graph.facts.get(row.fact.id);
        const rawQuote = text(claim.quote);
        if (!fact || protectedFact(fact) || fact.eventId !== row.scene.id) return null;
        let matched = null;
        const scope = scopes.find(s => {
            if (s.scene.id !== row.scene.id) return false;
            const span = quoteSpan(s, rawQuote);
            if (!span) return false;
            if (s.gap.actorOnly && (!who || claim.sourceType!=='ACTOR' || !same(span.matched, fact.content) ||
                !present(who,s.scene) || fact.authorRevoked?.length || fact.evidenceIssue || fact.subtle ||
                fact.inferenceTarget || fact.requiresAbilities?.length || graph.hasFactHolderAtFloor(fact.id))) return false;
            if (who && s.gap.npcId && s.gap.npcId !== who) return false;
            const ok = s.known ? s.known.id === fact.id :
                (includesQuote(s.passage, fact.anchor || fact.content) && (includesQuote(span.matched, clean(fact.content)) ||
                same(span.matched, fact.anchor) || same(span.matched, fact.content)));
            if (!ok) return false;
            matched = span.matched;
            return true;
        });
        return scope && { ...scope, fact, quote: matched };
    };
    const edgeFor = (claim, fact) => ({
        factId:fact.id, learnedAtMsg:floor, sourceType:claim.sourceType,
        sourceNpc:relay(claim.sourceType) ? text(claim.sourceNpc) : null,
        distortedContent:direct(claim.sourceType) ? null : text(claim.distortedContent),
        noticedCue:text(claim.noticedCue),
        basisFactIds:list(claim.basisFactIds).map(id => known.get(ref(id))?.fact.id || ref(id))
    });
    const verifiers = new Map(), forgotten = new Map();
    const grants = list(payload.grants).slice().sort((a, b) => Number(direct(b?.sourceType)) - Number(direct(a?.sourceType)));
    for (const claim of grants) {
        const row = known.get(ref(claim?.factId));
        if (!row) continue;
        const npcId = graph.resolvePersonaId(text(claim.npcId), floor) || graph.resolveNpcId(text(claim.npcId), {contextNpcs:row.scene.participants});
        const t = npcId && target(claim, npcId);
        if (!t || graph.findExcludedNpc(npcId)) {
            result.refusedGrants++;
            continue;
        }
        const { fact, quote, scene, body } = t;
        if (graph.knowledgeEdges.get(npcId)?.has(fact.id)) continue;
        if (!verifiers.has(scene.id)) verifiers.set(scene.id, npcGrantVerifier(body, graph));
        if (!forgotten.has(npcId)) forgotten.set(npcId, forgottenPassages(graph, npcId));
        const receipt = { refs:[[floor, scene.floorStamp]], swipe:scene.swipe };
        const edge = edgeFor(claim, fact);
        const onStage = present(npcId, scene);
        const namedHere = list(payload.present || payload.participants).some(name =>
            (graph.resolvePersonaId(text(name), floor) || graph.resolveNpcId(text(name), {contextNpcs:scene.participants})) === npcId);
        if (fact.authorRevoked?.includes(npcId) || forgotten.get(npcId)(receipt, fact.content, floor) ||
            forgotten.get(npcId)(receipt, edge.distortedContent, floor) ||
            (!onStage && (!namedHere || !direct(claim.sourceType))) ||
            !explicitRole(graph, npcId, quote, claim.sourceType) ||
            !actualSpeaker(graph, scene, npcId, quote, edge) ||
            (edge.noticedCue && !includesQuote(quote, edge.noticedCue)) ||
            verifiers.get(scene.id)({ ...claim, npcId, quote }, fact)) {
            result.refusedGrants++;
            continue;
        }
        // A new participant must have an accepted, explicitly named direct
        // observation or action. Merely being listed in present is insufficient.
        const before = scene.participants;
        if (!onStage) scene.participants = [...list(before), npcId];
        const refused = graph.applyGrants([{ ...edge, npcId, sceneId:scene.id, segmentIndex:scene.segmentIndex }]);
        if (refused.length) {
            if (!onStage) scene.participants = before;
            result.refusedGrants++;
            continue;
        }
        if (!onStage && scene.id === main.id) graph.messagePresence.set(floor, new Set(scene.participants));
        result.addedGrants++;
        result.grantedPairs.push({ npcId, factId:fact.id });
    }

    const personaId = graph.personaIdAtFloor(floor);
    if (canCommit?.() === false) return null;
    for (const [id, narrative] of narratives) {
        const fact = graph.facts.get(id);
        if (!fact || fact.narrative || protectedFact(fact)) continue;
        fact.narrative = narrative;
        graph.graphVersion++;
        result.narrativeUpdatedCount++;
    }
    if (autoCommitments) for (const change of list(payload.commitments)) {
        const t = target(change);
        if (!t) continue;
        const contextNpcs = list(t.scene.participants);
        const resolvePerson = value => {
            const person = graph.resolvePersonaId(value, floor);
            if (person) return person === personaId && graph.npcs.has(person) ? person : '';
            const npcId = graph.resolveNpcId(value, {contextNpcs});
            return graph.npcs.has(npcId) ? npcId : '';
        };
        result.commitmentUpdatedCount += applyCommitmentChanges(graph, [change], {
            floor, storyTime:t.scene.timestamp, prose:t.body, contextNpcs, resolvePerson,
            factIds:new Map([[ref(change.factId), t.fact.id]])
        });
    }
    return result;
}
