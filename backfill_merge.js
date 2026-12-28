import { remapRoleReferences } from './perspective_beliefs.js';
import { literalAction } from './encounter_action.js';
// Merge verified sources without replacing user edits or reviving revoked knowledge.
import { factSource, sameBackfillOrigin } from './backfill_sources.js';
import { floorStamp } from './floor_source.js';
import { forgottenPassages } from './memory_equivalence.js';
import { applyCommitmentChanges } from './commitment_extraction.js';

export function shareBackfillFact(event, factId) {
    const source = event.backfill || event.npcRepair;
    if (!source) return event;
    const sharedFactIds = [...new Set([...(source.sharedFactIds || []), factId])];
    return { ...event, [event.backfill ? 'backfill' : 'npcRepair']: { ...source, sharedFactIds } };
}

// Store offsets only while a raw source is incomplete. A changed filter,
// swipe or split must not allow two unrelated passages to match.
function quoteRange(source, quote) {
    if (typeof quote!=='string' || quote.length<7 || quote.length>500) return null;
    const start=source.indexOf(quote);
    return start>=0 && source.indexOf(quote,start+1)<0 ? [start,start+quote.length] : null;
}
function nestedRange(a,b) {
    return a && b && ((a[0]<=b[0] && a[1]>=b[1]) || (b[0]<=a[0] && b[1]>=a[1]));
}
const sortedNames = f => [...new Set((Array.isArray(f.entities)?f.entities:[]).filter(x=>typeof x==='string' && x))].sort();
const grams = text => new Set([...text.matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].map(m=>m[1]));
const markers = text => (text.match(/(?:不知|未曾|并非|没有|尚未|已无|没事|无碍|未|不|没|无|否认|可能|据说|传闻|猜测|假装|如果|打算|希望|想要|拒绝|取消|失去|死亡|受伤|骨折|痊愈|康复|[左右]|[0-9一二三四五六七八九十]+)/gu)||[])
    .map(t=>/^(?:已无|没事|无碍)$/.test(t)?'无碍':t).join('|');

function sameRetryClaim(prior,next,passage,source,unassigned) {
    const a=prior.authorOriginalContent || prior.content, b=next.content;
    if (!a || !b || a.length>320 || b.length>320 ||
        prior.isSecret || next.isSecret || prior.inferenceTarget || next.inferenceTarget ||
        prior.subtle || next.subtle || prior.requiresAbilities?.length || next.requiresAbilities?.length ||
        prior.isCore || next.isCore || prior.supersedesFactId || next.supersedesFactId ||
        (prior.timestamp && next.timestamp && prior.timestamp!==next.timestamp)) return false;
    const names=sortedNames(prior);
    if (!names.length || JSON.stringify(names)!==JSON.stringify(sortedNames(next))) return false;
    // An account of someone else's ignorance can be restated by another
    // narrator, but must never confer the narrator's knowledge on anyone.
    const negative=unassigned && /不知(?:道|情)/u.test(passage) && /不知(?:道|情)/u.test(a) && /不知(?:道|情)/u.test(b);
    if (!negative && !a.startsWith(b.slice(0,2))) return false;
    if (prior.state && next.state) {
        if (prior.state.entity!==next.state.entity) return false;
        const left=String(prior.state.value||''), right=String(next.state.value||'');
        if (!left || !right || !(left.endsWith(right)||right.endsWith(left))) return false;
    }
    if (prior.narrative && next.narrative && (prior.narrative.key!==next.narrative.key ||
        prior.narrative.status!==next.narrative.status)) return false;
    const sides=/([左右])(?=肩|臂|手|脚|腿|腕|踝|膝|肘|眼|耳)/gu;
    const sideLabels=source.match(sides) || [];
    // Keep a more specific side only if the source has no competing side.
    const flags=text=>markers(sideLabels.length===1 ? text.replace(sides,side=>side===sideLabels[0]?'':side) : text);
    if (flags(a)!==flags(b) || /交给|交付|递给|归还|承诺|约定|转交|交还|借给|告诉|转述|听说|猜测|谎|假装/u.test(a+b)) return false;
    const normalize=text=>text.replace(/已经无碍|已无碍|没事(?:了)?/gu,'无碍');
    const left=grams(normalize(a)),right=grams(normalize(b));
    const evidence=normalize(passage);
    const shared=[...left].filter(t=>right.has(t));
    // A long prefix can describe two different actions in the very same
    // quotation. Distinct literal details on both sides are conflicting proof.
    const exclusive=(one,other)=>[...one].some(t=>!other.has(t) && evidence.includes(t));
    if (exclusive(left,right) && exclusive(right,left)) return false;
    return shared.length>=Math.max(6, Math.min(left.size,right.size)*.6) &&
        shared.filter(t=>evidence.includes(t) && !names.includes(t)).length>=2;
}

// Retry IDs reflect response order, not fact identity. Prefer an exact
// fact on the same source/branch, and never replace previous facts or edges
// simply because the extractor omitted them on a later pass.
export function mergeBackfillItem(graph, item, chat = null, sourceText = '', {remap=new Map(),onSkip}={}) {
    let { event } = item;
    const receipt = event.backfill;
    const prior = graph.events.get(event.id);
    if (prior) {
        event.participants = [...new Set([...(prior.participants || []), ...event.participants])];
        if (prior.backfill?.sharedFactIds) receipt.sharedFactIds = prior.backfill.sharedFactIds;
        if (Array.isArray(prior.reviewedNoGrantPairs) && prior.reviewedNoGrantPairs.length) {
            event.reviewedNoGrantPairs = prior.reviewedNoGrantPairs.map(p => ({ ...p }));
        }
    }
    const raw= !receipt.book && receipt.refs?.length===1 && typeof sourceText==='string' && sourceText;
    // v2 local action recovery omitted the sentence-ending punctuation.
    // Keep the old ID and all its revocations when that sentence returns.
    const text = s => {
        const value=String(s || '').trim().replace(/\s+/g, ' ');
        return raw && /[。！!.]$/u.test(value) && literalAction(value,event.participants || [])
            ? value.slice(0,-1) : value;
    };
    const byFloor = new Map();
    function candidatesFor(floor) {
        if (byFloor.has(floor)) return byFloor.get(floor);
        const candidates = [];
        for (const id of graph.factsByFloor.get(floor) || []) {
            const fact = graph.facts.get(id);
            const owner = graph.events.get(fact?.eventId);
            const source = factSource(owner);
            if (fact?.messageId !== floor || !source || source.sourceDeleted || owner.sourceDeleted || fact.sourceDeleted) continue;
            if (!sameBackfillOrigin(source, receipt, floor)) continue;
            if (chat && source.swipe != null && source.swipe !== (chat[floor]?.swipe_id ?? 0)) continue;
            if (chat && owner.userStamp != null) {
                const user = chat[floor - 1];
                if (!user?.is_user || floorStamp(user) !== owner.userStamp ||
                    (owner.userSwipe != null && owner.userSwipe !== (user.swipe_id ?? 0))) continue;
            }
            candidates.push(fact);
        }
        byFloor.set(floor, candidates);
        return candidates;
    }
    const signature=raw && floorStamp({mes:raw});
    const ranges=raw ? item.facts.map(f=>quoteRange(raw,f.quote)) : [];
    const previous=prior?.backfill;
    const retry=raw && previous?.archiveComplete===false && previous.stamp===receipt.stamp &&
        previous.retryTextStamp===signature && Array.isArray(previous.retrySpans);
    const priorRanges=new Map();
    if (retry) {
        for (const span of previous.retrySpans) {
            if (!Array.isArray(span)) continue;
            const [id,start,end]=span;
            if (Number.isInteger(start) && Number.isInteger(end) && start>=0 && end<=raw.length && end-start>=7)
                priorRanges.set(id,[start,end]);
        }
    }
    const facts = [], reserved = new Set(), blocked = new Set();
    for (const [index,incoming] of item.facts.entries()) {
        const content = text(incoming.content);
        const candidates = candidatesFor(incoming.messageId ?? event.messageId);
        const sameStatement = fact => text(fact.content) === content || text(fact.authorOriginalContent) === content;
        let matches = candidates.filter(sameStatement);
        const range=ranges[index];
        if (!matches.length && retry && range && !ranges.some((other,j)=>j!==index && nestedRange(other,range))) {
            const anchored=candidates.filter(f=>f.eventId===event.id && graph.facts.has(f.id) &&
                nestedRange(priorRanges.get(f.id),range));
            if (anchored.length===1) {
                const previous=anchored[0], [start,end]=priorRanges.get(previous.id);
                const proof=raw.slice(Math.max(start,range[0]),Math.min(end,range[1]));
                const claims=item.epistemicGrants.filter(g=>g.factId===incoming.id);
                if (!claims.some(g=>g.distortedContent || !['ACTOR','WITNESS'].includes(g.sourceType)) &&
                    sameRetryClaim(previous,incoming,proof,raw, !claims.length && !graph.hasFactHolderAtFloor(previous.id))) {
                    matches=anchored;
                    if (previous.manual || previous.authorOriginalContent || previous.authorRevoked?.length ||
                        previous.supersededBy || previous.narratorChoice) blocked.add(incoming.id);
                }
            }
        }
        // An extractor may summarize the same action using identical wording
        // in two passes even when neither repeats the underlying prose. Only
        // trust an unambiguous existing fact inside the verified archive.
        if (receipt.book && receipt.refs.length > 1 && incoming.messageId == null) {
            const overlap = receipt.refs.flatMap(([floor]) => candidatesFor(floor).filter(f => graph.facts.has(f.id) && sameStatement(f)));
            if (overlap.length) matches = overlap;
        }
        const segmented = matches.some(f => Number.isInteger(graph.events.get(f.eventId)?.segmentIndex));
        if (matches.length > 1 && (segmented || matches.some(f => f.messageId !== matches[0].messageId))) {
            // Separate rows or Continue scenes can repeat a sentence at distinct
            // times or locations. The summary cannot choose a witness for us.
            for (const f of matches) if (f.eventId !== event.id) event = shareBackfillFact(event, f.id);
            blocked.add(incoming.id);
            onSkip?.({factId:incoming.id},'多楼或多个分段重复，无法定位唯一事件');
            continue;
        }
        const compatible = matches.find(fact => {
            if (!graph.facts.has(fact.id) && (fact.timestamp !== incoming.timestamp ||
                JSON.stringify(fact.state) !== JSON.stringify(incoming.state))) return false;
            if (!fact.authorOriginalContent && Boolean(fact.isSecret) !== Boolean(incoming.isSecret)) return false;
            return Boolean(fact.subtle) === Boolean(incoming.subtle) &&
                JSON.stringify(fact.requiresAbilities || []) === JSON.stringify(incoming.requiresAbilities || []);
        });
        // A mismatched extraction flag cannot downgrade the original scene,
        // lift an author's veto or reactivate a superseded state.
        const match = compatible || matches.find(f => graph.events.get(f.eventId)?.floorStamp ||
            f.authorRevoked?.length || f.supersededBy ||
            [...graph.knowledgeEdges.values()].some(edges => edges.get(f.id)?.forgotten));
        if (!match) {
            let id = incoming.id;
            for (let i = 1; graph.facts.has(id) || reserved.has(id); i++) id = incoming.id + '~' + i;
            remap.set(incoming.id, id);
            reserved.add(id);
            facts.push({ ...incoming, id });
            candidates.push({ ...incoming, id, eventId: event.id });
            continue;
        }
        if (!compatible) blocked.add(incoming.id);
        remap.set(incoming.id, match.id);
        if (compatible && !receipt.book && incoming.narrative && !match.narrative &&
            !match.authorOriginalContent && graph.facts.has(match.id)) {
            match.narrative = incoming.narrative;
        }
        if (match.eventId === event.id) continue;
        const owner = graph.events.get(match.eventId);
        // Prefer direct raw evidence. Later invalidating a summary must not
        // deactivate a fact independently extracted from the original row.
        const promote = owner.npcRepair ? !receipt.book || owner.npcRepair.sourceKind === 'summary'
            : owner.backfill?.book && !receipt.book;
        if (promote) {
            graph.events.set(owner.id, shareBackfillFact(owner, match.id));
            match.eventId = event.id;
        } else {
            event = shareBackfillFact(event, match.id);
        }
    }
    const epistemicGrants = [];
    const forgottenByNpc = new Map();
    const incomingById = new Map(item.facts.map(f => [f.id, f]));
    for (const grant of item.epistemicGrants) {
        if (blocked.has(grant.factId) || grant.basisFactIds?.some(id => blocked.has(id))) {
            onSkip?.(grant,'原事实或推断依据存在冲突、保护或多处匹配');
            continue;
        }
        const factId = remap.get(grant.factId);
        const existingFact = graph.facts.get(factId);
        const owner = graph.events.get(existingFact?.eventId);
        const directScene = Number.isInteger(owner?.segmentIndex) && ['ACTOR', 'WITNESS'].includes(grant.sourceType);
        const npcId = graph.resolveNpcId(grant.npcId, { contextNpcs: directScene ? owner.participants : [
            ...(owner?.participants || event.participants),
            ...(graph.messagePresence?.get(grant.learnedAtMsg ?? event.messageId) || []),
        ] });
        const existing = graph.knowledgeEdges.get(npcId)?.get(factId);
        if (existingFact?.authorRevoked?.includes(npcId) || (existing && (existing.forgotten || existing.manual || existing.confidence !== 0))) {
            const revoked=existingFact?.authorRevoked?.includes(npcId);
            onSkip?.({...grant,npcId},revoked ? '人工撤权，不自动恢复' : existing.forgotten ?
                '已遗忘，不自动恢复' : existing.manual ? '保留人工授权' : '已有同一条记忆，不重复写入',!revoked && !existing?.forgotten);
            continue;
        }
        if (!forgottenByNpc.has(npcId)) forgottenByNpc.set(npcId, forgottenPassages(graph, npcId));
        const forgotten = forgottenByNpc.get(npcId);
        const incoming = incomingById.get(grant.factId);
        if (forgotten(receipt, incoming.content, incoming.messageId) ||
            forgotten(receipt, grant.distortedContent, grant.learnedAtMsg)) {
            onSkip?.({...grant,npcId},'同源记忆已遗忘，不自动恢复');
            continue;
        }
        epistemicGrants.push({ ...grant, factId,
            ...(directScene && { sceneId: owner.id, segmentIndex: existingFact.segmentIndex ?? owner.segmentIndex }),
            basisFactIds: (grant.basisFactIds || []).map(id => remap.get(id) || id) });
    }
    const commitmentChanges = [];
    for (const row of item.commitmentChanges || []) {
        const local = row.change.factId;
        if (!remap.has(local) || blocked.has(local)) continue;
        const factId = remap.get(local);
        const existing = graph.facts.get(factId);
        if (existing && (existing.messageId !== row.floor ||
            text(existing.content) !== text(incomingById.get(local)?.content))) continue;
        commitmentChanges.push({ ...row, change: { ...row.change, factId } });
    }
    if (raw && !previous && ranges.some(Boolean)) {
        receipt.retryTextStamp=signature;
        receipt.retrySpans=ranges.flatMap((range,i)=>range ? [[remap.get(item.facts[i].id),...range]] : []);
    }
    if (receipt.rejectedFactIds) receipt.rejectedFactIds = receipt.rejectedFactIds.map(id => remap.get(id)).filter(Boolean);
    // The same raw occurrence may now belong to a pre-existing fact.
    // Do not attach observations to a mismatched or author-edited account.
    const roles = {};
    if (raw) for (const key of ['beliefs','relations']) {
        const rows = remapRoleReferences(item[key],id=>{
            if (blocked.has(id) || !remap.has(id)) return null;
            const finalId=remap.get(id);
            const fact=graph.facts.get(finalId);
            if (fact && (fact.messageId!==event.messageId || fact.authorOriginalContent ||
                text(fact.content)!==text(incomingById.get(id)?.content))) return null;
            return finalId;
        });
        if (rows.length) roles[key]=rows;
    }
    return { event, facts, epistemicGrants, ...roles,
        ...(commitmentChanges.length && { commitmentChanges }) };
}

// Commit after ingest, when the event, its NPC testimony and the final fact
// IDs are present. Private evidence never contributes to archive coverage.
// Compatibility entry point for pre-2.1 clients. Imported history is read-only.
export function applyBackfillPersonaGrants() { return 0; }

// The extraction's knowers are claims. Check the actually accepted grant
// after ingest, including previous author edits, revocations and Persona binding.
export function applyBackfillCommitments(graph, merged) {
    let applied = 0;
    const contextNpcs = merged.event.participants || [];
    for (const { change, floor, prose, storyTime } of merged.commitmentChanges || []) {
        const fact = graph.facts.get(change.factId);
        if (!fact || fact.messageId !== floor || graph.isFactSourceDeleted(fact)) continue;
        const resolvePerson = name => {
            if (typeof name !== 'string' || !name.trim()) return '';
            const person = graph.resolvePersonaId(name, floor);
            if (person) return graph.personaIdAtFloor(floor) === person && graph.npcs.has(person) && !graph.findExcludedNpc(person) ? person : '';
            const npc = graph.resolveNpcId(name, { contextNpcs });
            return graph.npcs.has(npc) && !graph.findExcludedNpc(npc) ? npc : '';
        };
        const knowers = change.knowers.filter(name => {
            const id = resolvePerson(name);
            if (!id) return false;
            const edge = graph.knowledgeAt(id, fact.id, floor);
            if (change.action === 'inform' && edge?.sourceType === 'HEARSAY') {
                return edge.distortedContent && change.quote.includes(edge.distortedContent);
            }
            return edge && !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
        });
        applied += applyCommitmentChanges(graph, [{...change, knowers}], {
            floor, storyTime, prose, contextNpcs, resolvePerson, source:'backfill',
            factIds: new Map([[fact.id, fact.id]])
        });
    }
    return applied;
}
