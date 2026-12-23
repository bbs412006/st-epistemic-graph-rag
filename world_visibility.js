import { previousStorage, verifiedBodyChange } from './turn_proofs.js';
import { acceptedPromise, soloAction, explicitLie } from './action_evidence.js';
// Narrator classification and verified public background.
import { attributionKey, attributionRows, literalActor, literalSentences, serviceNotice } from './narrator_memory.js';
import { historyOf, rebuildKnowledge } from './knowledge_history.js';
import { contradictedAnnouncement, deniedWitnessInSource, npcGrantVerifier, surfaceWitnessInSource } from './npc_evidence.js';
import { compareFactsChronologically, escapeXmlCloseTags, formatChronologicalLabel, words } from './graph_primitives.js';


export function hasFactHolderAtFloor(graph, factId, currentMsgId = Infinity) {
    for (const edges of graph.knowledgeEdges.values()) {
        const edge = edges?.get?.(factId);
        if (edge && !(edge.learnedAtMsg > currentMsgId)) return true;
    }
    return false;
}

export function isSupersededAtFloor(graph, fact, currentMsgId = Infinity) {
    if (!fact) return false;
    const seen = new Set([fact.id]);
    let next = graph.facts.get(fact.supersededBy);
    while (next && !seen.has(next.id)) {
        if (!(next.messageId > currentMsgId)) return true;
        seen.add(next.id);
        next = graph.facts.get(next.supersededBy);
    }
    return false;
}

export function listNarratorCandidates(graph) {
    const candidates = attributionRows(graph);
    candidates.sort((a, b) =>
        (Number(b.enabled) - Number(a.enabled)) ||
        ((b.messageId ?? -1) - (a.messageId ?? -1)) ||
        ((b.orderIndex ?? 0) - (a.orderIndex ?? 0))
    );
    return candidates;
}

export function setNarratorBackground(graph, id, enabled, secretConfirmed = false) {
    const fact = graph.resolveFactRef(id);
    if (!fact) throw new Error('未找到事实 ' + id);
    if (enabled) {
        if (graph.hasFactHolderAtFloor(fact.id)) throw new Error('已存在角色知情边，无法标记为旁白背景');
        if (fact.isSecret && secretConfirmed !== true) throw new Error('请先确认将这条秘密用于旁白');
        if (!attributionRows(graph).some(f => f.id === fact.id)) throw new Error('事实已有归属或来源已失效，请刷新列表');
    }
    fact.narratorBackground = enabled === true;
    fact.narratorChoice = enabled ? (fact.isSecret ? 'secret' : 'on') : 'off';
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return fact.narratorBackground;
}

// Revisit earlier versions' unambiguous omissions only when the host can
// still verify the original selected row. Never rewrite fact text, IDs,
// manually curated edges or a forgotten account.
function reconcileKnownChanges(graph,fact,event,source,onRepair) {
    if (!event?.floorStamp || event.backfill || event.npcRepair || event.partialDelta ||
        event.incompleteExtraction || event.segmentIds?.length || Number.isInteger(event.segmentIndex) ||
        !fact.state || fact.manual || fact.authorOriginalContent || fact.narratorChoice ||
        fact.sourceDeleted || fact.authorRevoked?.length || fact.evidenceIssue || fact.supersededBy ||
        event.rejectedPairs?.some(p=>p.factId===fact.id)) return false;
    const roster=event.participants || [];
    const owner=fact.state.entity;
    if (graph.npcs.has(owner) && roster.includes(owner) && !graph.hasFactHolderAtFloor(fact.id) &&
        !graph.knowledgeEdges.get(owner)?.has(fact.id) && /痊愈|康复|愈合|扭伤|骨折|脱臼/u.test(fact.content)) {
        const prose=source(fact)?.text;
        if (!prose) return false;
        const quote=fact.content.replace(/[，,](?=[^，,。]{2,36}不知情[。！!]?$)/u,'。');
        const own=verifiedBodyChange(graph,{...fact,quote},prose,roster);
        if (!own) return false;
        const grant={npcId:owner,sourceType:'ACTOR',factId:fact.id,sceneId:event.id,learnedAtMsg:fact.messageId,quote:own,
            ...(own!==fact.content && {distortedContent:own})};
        if (!npcGrantVerifier(prose,graph)(grant,fact)) {
            const applied=graph.grantKnowledge(grant);
            if (applied) onRepair?.(grant);
            return applied;
        }
    }
    if (!fact.supersedesFactId && /改藏|转移|改放/u.test(fact.content)) {
        const prose=source(fact)?.text;
        if (!prose) return false;
        const grants=[];
        for (const npcId of roster) {
            const known=graph.knowledgeAt(npcId,fact.id,fact.messageId);
            if (known?.sourceType==='ACTOR' && !known.distortedContent && known.confidence!==0 &&
                known.learnedAtMsg===fact.messageId) grants.push({npcId,sourceType:'ACTOR',factId:fact.id,quote:fact.content});
        }
        const prior=graph.facts.get(previousStorage(graph,fact,grants,prose));
        if (!prior || !graph.events.get(prior.eventId)?.floorStamp || !source(prior)?.text.includes(prior.content)) return false;
        prior.supersededBy=fact.id;
        fact.supersedesFactId=prior.id;
        graph.graphVersion++;
        graph._episodeCache?.clear();
        return true;
    }
    return false;
}

// The caller supplies only the current branch's filtered prose, after
// reconciling changed/deleted floors. No API, embedding or history replay.
export function reconcileAttribution(graph, sourceFor, { floor = null, audit = true, disabled = null, onRepair, onCorrection } = {}) {
    const result = { corrected: 0, repaired: 0, activated: 0 };
    const sources = new Map();
    const source = fact => {
        const event = graph.events.get(fact.eventId);
        if (!event || event.sourceDeleted || graph.isFactSourceDeleted(fact) ||
            event.npcRepair || event.backfill?.book || event.messageId !== fact.messageId) return null;
        if (!sources.has(event.id)) {
            const text = sourceFor(fact.messageId, event);
            sources.set(event.id, text ? { text, mayDeny: /没|不|未|无|睡|昏|离场|无法|never|didn|couldn/iu.test(text) } : null);
        }
        return sources.get(event.id);
    };
    if (disabled?.size) {
        for (const [shortId, summary] of disabled) {
            const fact = graph.resolveFactRef(shortId);
            if (!fact || fact.narratorChoice || fact.narratorBackground || (floor !== null && fact.messageId !== floor) ||
                !summary || fact.content.slice(0, 80) !== summary) continue;
            fact.narratorChoice = 'off';
            result.preserved = (result.preserved || 0) + 1;
        }
    }
    if (audit) {
        const roster = [...graph.npcs.values()].flatMap(n => [n.name, ...(n.aliases || [])]);
        for (const [npcId, edges] of graph.knowledgeEdges) {
            const npc = graph.npcs.get(npcId);
            if (!npc) continue;
            const names = [npcId, npc.name, ...(npc.aliases || [])].filter(n => n && graph.resolveNpcId(n) === npcId);
            for (const [id, edge] of edges) {
                const fact = graph.facts.get(id);
                if (!fact || (floor !== null && fact.messageId !== floor) || fact.manual || fact.authorOriginalContent ||
                    edge.forgotten || edge.manual || fact.sourceDeleted) continue;
                if (edge.sourceType !== 'WITNESS' && !edge.history?.some(r => r.sourceType === 'WITNESS')) continue;
                const basis = source(fact);
                if (!basis) continue;
                const event = graph.events.get(fact.eventId);
                const surfaceOnly = fact.isSecret && event?.floorStamp && !event.segmentOf && !event.segmentIds?.length &&
                    surfaceWitnessInSource(basis.text, names, fact.content);
                const late=!!(event && !event.manual && !event.segmentOf && !event.segmentIds?.length &&
                    (event.floorStamp || event.backfill?.refs?.length===1) && contradictedAnnouncement(basis.text,names,fact.content));
                if (!basis.mayDeny && !surfaceOnly && !late) continue;
                const history = historyOf(edge);
                const keep = history.filter(r => r.sourceType !== 'WITNESS' || r.learnedAtMsg !== fact.messageId ||
                    r.forgotten || r.manual || r.distortedContent);
                if (keep.length === history.length || !(late || surfaceOnly || deniedWitnessInSource(basis.text, names, fact.content, roster))) continue;
                const changes = graph._correctionPlan(npcId, id, graph._knowledgeEntries(), [],
                    keep.length ? rebuildKnowledge(keep) : null);
                graph._applyKnowledgeCorrection(changes);
                fact.evidenceIssue = true;
                onCorrection?.({factId:id,npcId,sourceType:'WITNESS',learnedAtMsg:fact.messageId},
                    late ? '原文明示事后到场或未听到发言' : surfaceOnly ? '只能观察到表象，无法得知隐情' : '原文明确否定了该角色的目击');
                result.corrected++;
            }
        }
    }
    // Inspect facts directly. An item location may also be projected into
    // a profile, which deliberately excludes it from the narrator's list.
    const candidates=floor===null ? graph.facts.values() :
        [...(graph.factsByFloor.get(floor)||[])].map(id=>graph.facts.get(id));
    for (const fact of candidates) {
        // A later public notice may already have a witness. Verify it to
        // retire the earlier state without adding duplicate narrator text.
        if (fact && !fact.worldVerified && serviceNotice(fact) &&
            !fact.narratorChoice && graph.hasFactHolderAtFloor(fact.id)) {
            const e=graph.events.get(fact.eventId);
            if (e && !e.partialDelta && !e.incompleteExtraction && !e.segmentOf && !e.segmentIds?.length &&
                !e.backfill?.rejectedFactIds?.includes(fact.id) && !e.rejectedPairs?.some(p=>p.factId===fact.id)) {
                const basis=source(fact);
                if (basis && (basis.sentences ??= literalSentences(basis.text)).has(attributionKey(fact.content))) {
                    fact.worldVerified=true;
                    result.verified=(result.verified||0)+1;
                }
            }
        }
        if (audit && fact?.state && reconcileKnownChanges(graph,fact,graph.events.get(fact.eventId),source,onRepair)) {
            result.repaired++;
            continue;
        }
        if (!fact || fact.manual || fact.authorOriginalContent || fact.authorRevoked?.length ||
            fact.sourceDeleted || fact.narratorChoice || fact.narratorBackground || fact.subtle ||
            fact.requiresAbilities?.length || fact.inferenceTarget || !/独自|亲自|亲手|故意骗|当面(?:答应|应允)/u.test(fact.content)) continue;
        const event=graph.events.get(fact.eventId);
        if (!event || event.partialDelta || event.incompleteExtraction || event.segmentOf || event.segmentIds?.length ||
            Number.isInteger(event.segmentIndex) || event.backfill?.rejectedFactIds?.includes(fact.id)) continue;
        const basis=source(fact);
        if (!basis) continue;
        const rejected=event.rejectedPairs?.filter(p=>p.factId===fact.id) || [];
        const present=event.participants || [];
        const recoverPresence=!present.length && rejected.length===1 && event.trackedNpcs?.includes(rejected[0].npcId);
        let grant;
        if (rejected.length===1 && fact.isSecret && fact.content.includes('故意骗')) {
            const listener=rejected[0].npcId, sender=present.filter(n=>fact.content.startsWith(n+'故意骗'+listener+'说：'));
            const version=fact.content.match(/说：“([^“”\n]+)”$/u)?.[1];
            if (!version || sender.length!==1 || !present.includes(listener)) continue;
            const rest=basis.text.slice(basis.text.indexOf(fact.content)+fact.content.length);
            const quote=fact.content+rest.split(/[。！？\n]/u)[0];
            const candidate={npcId:listener,factId:fact.id,sourceType:'HEARSAY',sourceNpc:sender[0],distortedContent:version,quote};
            if (explicitLie(candidate,fact,present,basis.text)) grant={...candidate,sourceType:'RUMOR_FALSE'};
        } else if (recoverPresence || (!fact.evidenceIssue && !rejected.length)) {
            const actors=(recoverPresence?[rejected[0].npcId]:present).filter(id=>graph.npcs.has(id) &&
                (!event.trackedNpcs?.length || event.trackedNpcs.includes(id)) && soloAction(graph,fact,id,basis.text));
            if (!actors.length && !recoverPresence && !rejected.length && /当面(?:答应|应允)/.test(fact.content)) {
                const person=acceptedPromise(graph,fact,present,basis.text);
                if (person) actors.push(person);
            }
            if (actors.length===1) grant={npcId:actors[0],factId:fact.id,sourceType:'ACTOR',quote:fact.content};
        }
        if (!grant || graph.knowledgeEdges.get(grant.npcId)?.has(fact.id) ||
            npcGrantVerifier(basis.text,graph)(grant,fact)) continue;
        if (recoverPresence) event.participants=[grant.npcId];
        if (!graph.grantKnowledge({...grant,sceneId:event.id,learnedAtMsg:fact.messageId})) {
            if (recoverPresence) event.participants=present;
            continue;
        }
        onRepair?.({...grant,learnedAtMsg:fact.messageId});
        if (recoverPresence) graph.messagePresence.set(fact.messageId,new Set(event.participants));
        if (rejected.length) {
            event.rejectedPairs=event.rejectedPairs.filter(p=>p.factId!==fact.id || p.npcId!==grant.npcId);
            if (!event.rejectedPairs.length) delete event.rejectedPairs;
            if (event.refusedGrantCount>0) event.refusedGrantCount--;
            if (!event.refusedGrantCount) delete event.refusedGrantCount;
            if (!event.rejectedPairs?.some(p=>p.factId===fact.id)) delete fact.evidenceIssue;
        }
        result.repaired++;
    }
    for (const row of attributionRows(graph, Infinity, { localFloor: floor })) {
        if (!row.canActivate && (row.kind !== 'review' || row.isSecret)) continue;
        const fact = graph.facts.get(row.id);
        const event = graph.events.get(fact.eventId);
        if (!event || event.partialDelta || event.incompleteExtraction || event.segmentOf ||
            event.segmentIds?.length || event.backfill?.rejectedFactIds?.includes(fact.id)) continue;
        const basis = source(fact);
        if (!basis) continue;
        basis.sentences ??= literalSentences(basis.text);
        if (row.canActivate && basis.sentences.has(attributionKey(fact.content))) {
            fact.worldVerified = true;
            fact.narratorChoice = 'auto';
            fact.narratorBackground = true;
            result.activated++;
            continue;
        }
        const npcId = literalActor(graph, fact, event, basis.sentences);
        if (!npcId) continue;
        const grant = { npcId, factId: fact.id, sourceType: 'ACTOR', sceneId: event.id,
            learnedAtMsg: fact.messageId, quote: fact.content };
        if (!npcGrantVerifier(basis.text, graph)(grant, fact) && graph.grantKnowledge(grant)) {
            result.repaired++;
            onRepair?.(grant);
        }
    }
    if (result.activated || result.preserved || result.verified) graph.graphVersion++;
    return result;
}

// A generic facility question can identify one verified public notice,
// never a secret, a thread title, or a character's individual observation.
function facilityQuestion(query) {
    const focus=query.trim().split('\n').at(-1).trim();
    const noun=focus.match(/^(?:请问|现在|目前|最近|当地|这边的|这里的|咱们的|那边的|这个|那个|本地的)*(港口|航线|车站|铁路|公路|大桥|机场|渡口|码头|地铁|隧道)(?:现在|目前|最近)?(?:有何|有什[么麼]|怎么|如何|还能|能否|是否|可以|还在|还通|发生了|开了|封了)/u)?.[1];
    if (!noun) return null;
    if (noun==='港口' || noun==='航线') return /(?:[东西南北]港|港口|航线).*(?:停航|通航|封港|复航|封闭)/u;
    return {test: text=>text.includes(noun)};
}

export function buildNarratorBlock(graph, query, currentMsgId = Infinity, budget = 0, { presetCalendar = false, visibleFullFloors = null } = {}) {
    const opening = '<narrator_memory>\nNarration only. NPCs need independent knowledge.';
    const closing = '</narrator_memory>';
    let remaining = budget - opening.length - closing.length - 1;
    if (remaining <= 0 || typeof query !== 'string' || !query.trim()) return '';
    const queryTerms = words(query);
    if (!queryTerms.size) return '';

    const lowerQuery = query.toLowerCase();
    const currentFacts = [];
    if (!graph.hasEnabledNarration()) return '';
    const facility=facilityQuestion(query);
    const localNotices=[];
    for (const row of attributionRows(graph, currentMsgId, { enabledOnly: true })) {
        if (row.automatic && visibleFullFloors?.has?.(row.messageId)) continue;
        const fact = graph.facts.get(row.id);
        const metadata = [...new Set([...(fact.entities || []), ...(fact.keywords || [])]
            .filter(term => typeof term === 'string' && term.trim())
            .map(term => term.trim().toLowerCase()))];
        const factTerms = words([fact.content, ...metadata].join(' '));
        let score = 0;
        for (const term of queryTerms) {
            if (term.length >= 2 && factTerms.has(term) &&
                !/^(?:今天|明天|昨天|刚才|这里|那里|现在|我们|他们|一个|什么|怎么|开始|全面|正式|即日起|一直|已经|仍然|the|this|that|and|with)$/iu.test(term)) score++;
        }
        for (const term of metadata) {
            if (term.length >= 2 && lowerQuery.includes(term) && words(term).size && fact.content.toLowerCase().includes(term)) score += 0.5;
        }
        if (score > 0) currentFacts.push({ fact, score });
        else if (facility && row.automatic && fact.worldVerified && !fact.isSecret && facility.test(fact.content)) localNotices.push(fact);
    }
    if (!currentFacts.length && localNotices.length===1) currentFacts.push({fact:localNotices[0],score:1});
    if (!currentFacts.length) return '';

    currentFacts.sort((a, b) => b.score - a.score || compareFactsChronologically(a, b));
    const lines = [];
    const storyTime = graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '';
    const floor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : null;
    for (const { fact } of currentFacts) {
        const time = formatChronologicalLabel(fact, null, storyTime, floor, presetCalendar);
        const line = escapeXmlCloseTags(`- [${time} | 旁白背景 | id=${fact.shortId || fact.id}] ${fact.content}`);
        if (line.length + 1 > remaining) continue;
        lines.push(line);
        remaining -= line.length + 1;
        if (lines.length === 3) break;
    }
    return lines.length ? [opening, ...lines, closing].join('\n') : '';
}
