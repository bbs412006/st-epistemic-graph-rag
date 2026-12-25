import { applyCommitmentChanges } from './commitment_extraction.js';
import { evidenceKey, forgottenPassages } from './memory_equivalence.js';
import { normalizeNarrative } from './narrative_threads.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';
import { secondPersonId } from './grant_review.js';
import { auditFactOwners, auditWrite, grantDecisionLogger } from './write_audit.js';
import { stripEndPunct } from './text_norm.js';

const list = v => Array.isArray(v) ? v : [];
const text = v => typeof v === 'string' ? v.trim() : '';
const ref = v => Number.isSafeInteger(v) ? String(v) : text(v);
const clean = v => stripEndPunct(v, { all: true, stripMarkdown: true });
const same = (a, b) => !!clean(a) && evidenceKey(0, clean(a)) === evidenceKey(0, clean(b));
const direct = type => type === 'ACTOR' || type === 'WITNESS';
const relay = type => type === 'HEARSAY' || type === 'RUMOR_FALSE';
const protectedFact = f => f.manual || f.authorOriginalContent || f.supersededBy || f.sourceDeleted;
const sameReply = (a, b) => a && b && ['messageId', 'floorStamp', 'swipe', 'userStamp', 'userSwipe']
    .every(k => a[k] === b[k]);
const present = (who, scene) => list(scene.participants).includes(who);
const sceneRosterOf = (scene) => [...new Set([...list(scene.participants), ...list(scene.earlierParticipants)])];
const wasInScene = (who, scene) => present(who, scene) || list(scene.earlierParticipants).includes(who);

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
    if (graph.isProtagonistId?.(npc)) {
        if (!names.includes('你')) names.push('你');
        const narr = quote.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu, ' ');
        if (/我(?!们)/u.test(narr) && !/你(?!们)/u.test(narr) && !names.includes('我')) names.push('我');
    }
    return names.some(name => {
        if (!name) return false;
        const at = name === '你' ? quote.search(/你(?!们)/u) : name === '我' ? quote.search(/我(?!们)/u) : quote.indexOf(name);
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
    const from = graph.resolveNpcId(edge.sourceNpc, { contextNpcs: sceneRosterOf(scene) });
    if (!from || from === npcId || !wasInScene(from, scene) || !edge.distortedContent) return false;
    const lead = quote.slice(0, quote.indexOf(edge.distortedContent));
    const names = [from, graph.npcs.get(from)?.name, ...graph.getUniqueAliasesForNpc(from)];
    if (graph.isProtagonistId?.(from)) {
        if (!names.includes('你')) names.push('你');
        const narr = quote.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu, ' ');
        if (/我(?!们)/u.test(narr) && !/你(?!们)/u.test(narr) && !names.includes('我')) names.push('我');
    }
    return names.some(name => {
        if (!name) return false;
        const at = name === '你' ? lead.search(/你(?!们)/u) : name === '我' ? lead.search(/我(?!们)/u) : lead.indexOf(name);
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
    event, floor, prose, payload, gaps, canCommit, autoCommitments = true, segmentTexts, supportedPersonaGrant, grantsOnly=false, audit
}) {
    const main = graph.events.get(event?.id);
    if (!sameReply(main, event) || main.messageId !== floor || main.sourceDeleted || main.segmentOf ||
        (main.backfill && (!grantsOnly || main.backfill.book || main.backfill.sourceDeleted ||
            main.backfill.refs?.length!==1 || main.backfill.refs[0][0]!==floor)) ||
        main.npcRepair || canCommit?.() === false) return null;
    if (grantsOnly) {
        gaps=list(gaps).filter(g=>g.kind==='grant' && g.factId && g.npcId);
        payload={
            grants:payload?.grants,
            present:payload?.present || payload?.participants,
            earlierPresent:payload?.earlierPresent || payload?.earlierParticipants
        };
    }
    const result = { addedFacts:0, addedFactIds:[], addedGrants:0, commitmentUpdatedCount:0, refusedGrants:0,
        narrativeUpdatedCount:0, grantedPairs:[] };
    const scopes = reviewScope(graph, main, text(prose), gaps, segmentTexts);
    const stage=grantsOnly ? '旧档补缺' : '后台补缺';
    const decision=grantDecisionLogger(audit,graph,floor,stage,true);
    if (!scopes.length || !payload) {
        for (const gap of list(gaps)) auditWrite(audit,graph,floor,gap,stage,'未补齐',
            !payload ? '接口未返回有效结果' : '原文、分段或受保护的旧记录不满足补缺条件');
        return result;
    }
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
    const grantRepair=scopes.every(s=>s.gap.kind==='grant');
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
        if (!grantRepair && narrative && !fact.narrative && same(fact.content, content)) narratives.set(fact.id, narrative);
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
                !wasInScene(who, s.scene) || fact.authorRevoked?.length || fact.evidenceIssue || fact.subtle ||
                fact.inferenceTarget || fact.requiresAbilities?.length || graph.hasFactHolderAtFloor(fact.id))) return false;
            if (who && s.gap.npcId && s.gap.npcId !== who) return false;
            if (s.gap.sourceType && s.gap.sourceType!==claim.sourceType) return false;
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
    const answered=new Set();
    for (const claim of grants) {
        const row = known.get(ref(claim?.factId));
        if (!row) {
            auditWrite(audit,graph,floor,claim,stage,'未写入','返回的事实编号不在可补范围内',true,{local:true});
            continue;
        }
        const npcId = secondPersonId(claim.npcId) ? graph.personaIdAtFloor(floor) :
            graph.resolvePersonaId(text(claim.npcId), floor) || graph.resolveNpcId(text(claim.npcId), {contextNpcs:sceneRosterOf(row.scene)});
        const t = npcId && target(claim, npcId);
        const pair={factId:row.fact.id,npcId:npcId || claim.npcId,sourceType:claim.sourceType};
        if (audit) answered.add(JSON.stringify([pair.factId,npcId]));
        if (!t || graph.findExcludedNpc(npcId)) {
            const why=!npcId ? '角色无法识别' : t ? '角色已被排除' :
                !scopes.some(s=>quoted(s,text(claim.quote))) ? '引文未命中本次核对的原句' :
                !scopes.some(s=>!s.gap.npcId || s.gap.npcId===npcId) ? '不属于本次指定的知情人' :
                '事实、分段或获知方式与本次缺项不符';
            decision?.(pair,why);
            result.refusedGrants++;
            continue;
        }
        const { fact, quote, scene, body } = t;
        if (graph.knowledgeEdges.get(npcId)?.has(fact.id)) {
            const existing=graph.knowledgeEdges.get(npcId).get(fact.id);
            auditWrite(audit,graph,floor,pair,stage,'已保留',existing.forgotten ? '已遗忘，不自动恢复' :
                existing.manual ? '保留人工授权' : '该角色已有记录，不重复补授',!!existing.forgotten);
            continue;
        }
        const sceneRoster = sceneRosterOf(scene);
        if (!verifiers.has(scene.id)) {
            verifiers.set(scene.id, npcGrantVerifier(body, graph, sceneRoster, {
                presentRoster: sceneRoster,
                sceneFacts: candidates
            }));
        }
        if (!forgotten.has(npcId)) forgotten.set(npcId, forgottenPassages(graph, npcId));
        const receipt = scene.backfill || { refs:[[floor, scene.floorStamp]], swipe:scene.swipe };
        const edge = edgeFor(claim, fact);
        const onStage = wasInScene(npcId, scene);
        const namedHere = [...list(payload.present || payload.participants), ...list(payload.earlierPresent || payload.earlierParticipants)].some(name =>
            (graph.resolvePersonaId(text(name), floor) || graph.resolveNpcId(text(name), {contextNpcs:sceneRoster})) === npcId);
        const isPublicFact = !fact.isSecret && !fact.subtle && !fact.requiresAbilities?.length &&
            !/(?:藏进|藏入|暗藏|内藏|藏好|藏起|藏到|藏在|藏着|藏有|锁进|封入|塞进|塞入|暗格|暗袋|暗中|偷偷|悄悄|独自|私下|背着|瞒着|避开|私密|秘密|密谋|趁人不备|\b(?:hid|hidden|secret|password|concealed)\b)/iu.test(fact.content || '');
        const npcForms = [npcId, graph.npcs.get(npcId)?.name, ...graph.getUniqueAliasesForNpc(npcId)].filter(Boolean);
        if (graph.isProtagonistId?.(npcId)) {
            if (!npcForms.includes('你')) npcForms.push('你');
            const narr = quote.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu, ' ');
            if (/我(?!们)/u.test(narr) && !/你(?!们)/u.test(narr) && !npcForms.includes('我')) npcForms.push('我');
        }
        const mentionsNpcInQuote = npcForms.some(n => n === '你' ? /你(?!们)/u.test(quote) : n === '我' ? /我(?!们)/u.test(quote) : quote.includes(n));
        const allowCoPresentPatchDirect = onStage && isPublicFact && direct(claim.sourceType) && !mentionsNpcInQuote;
        const issue=fact.authorRevoked?.includes(npcId) ? '人工撤权，不自动恢复' :
            forgotten.get(npcId)(receipt, fact.content, floor) || forgotten.get(npcId)(receipt, edge.distortedContent, floor)
                ? '同源记忆已遗忘，不自动恢复' :
            !onStage && (!namedHere || !direct(claim.sourceType)) ? '缺少当时在场证明' :
            !allowCoPresentPatchDirect && !explicitRole(graph, npcId, quote, claim.sourceType) ? '未证实本人亲历或目击' :
            !actualSpeaker(graph, scene, npcId, quote, edge) ? '传话者或实际听闻内容不符' :
            edge.noticedCue && !includesQuote(quote, edge.noticedCue) ? '观察线索不在引文中' :
            verifiers.get(scene.id)({ ...claim, npcId, quote }, fact);
        if (issue) {
            decision?.(pair,issue);
            result.refusedGrants++;
            continue;
        }
        // A new participant must have an accepted, explicitly named direct
        // observation or action. Merely being listed in present is insufficient.
        const before = scene.participants;
        if (!onStage) scene.participants = [...list(before), npcId];
        const refused = graph.applyGrants([{ ...edge, npcId, sceneId:scene.id, segmentIndex:scene.segmentIndex }],decision);
        if (refused.length) {
            if (!onStage) scene.participants = before;
            result.refusedGrants++;
            continue;
        }
        if (!onStage && scene.id === main.id && !scene.backfill) graph.messagePresence.set(floor, new Set(scene.participants));
        result.addedGrants++;
        result.grantedPairs.push({ npcId, factId:fact.id });
    }

    if (audit) for (const gap of list(gaps)) {
        if (gap.kind==='grant' && gap.npcId && gap.factId && !answered.has(JSON.stringify([gap.factId,gap.npcId]))) {
            auditWrite(audit,graph,floor,gap,stage,'未补齐','模型未返回该事实与角色对应的授权');
        }
    }
    auditFactOwners(audit,graph,result.addedFactIds,floor);
    const personaId = graph.personaIdAtFloor(floor);
    if (canCommit?.() === false) return null;
    for (const [id, narrative] of narratives) {
        const fact = graph.facts.get(id);
        if (!fact || fact.narrative || protectedFact(fact)) continue;
        fact.narrative = narrative;
        graph.graphVersion++;
        result.narrativeUpdatedCount++;
    }
    if (autoCommitments && !grantRepair) for (const change of list(payload.commitments)) {
        const t = target(change);
        if (!t) continue;
        const contextNpcs = sceneRosterOf(t.scene);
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
