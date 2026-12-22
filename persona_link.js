import { plainPersonaName } from './persona_identity.js';
import { listNpcThreads } from './narrative_threads.js';
export { listNpcThreads };

// Author views. Never use the whole graph, private Persona notes or real names as NPC prompts.
export function currentRelations(graph,id) {
    return graph.getNpcRelations(id)
        .filter(r => {
            if (r.target.startsWith('@user:')) return false;
            const npc = graph.npcs.get(r.target);
            if (npc?.isProtagonist && graph.activePersonaId && r.target !== graph.activePersonaId) return false;
            return true;
        })
        .map(r => {
            const npc = graph.npcs.get(r.target);
            if (npc) return npc.name && npc.name !== r.target ? {...r, targetLabel: npc.name} : r;
            return {...r, targetLabel: plainPersonaName(r.target)};
        });
}

// The profile is a filtered view. A routine observation still belongs in the
// knowledge matrix, and must remain available as a basis for later inferences.
function specialKind(fact, edge, importantThreads) {
    if (edge.conflictRumor) return '存疑';
    if (edge.sourceType === 'RUMOR_FALSE') return '误信';
    if (edge.sourceType === 'INFERRED') return '推断';
    if (edge.sourceType === 'HEARSAY') return '听传';
    if (edge.distortedContent) return '部分知情';
    if (fact.isSecret) return '秘密';
    if ((edge.noticedCue && (fact.subtle || fact.requiresAbilities?.length)) ||
        importantThreads.has(fact.id)) return '重要线索';
    return '';
}

export function personaDetails(graph, description = '', {specialOnly = false} = {}) {
    const id = graph.activePersonaId;
    const persona = id ? graph.npcs.get(id) : null;
    if (!persona) return null;
    const known = graph.listCommitments({npcId:id});
    const commitments = [], closedCommitments = [];
    for (const c of known) {
        if (specialOnly && !['open','partial','progress'].includes(c.status)) closedCommitments.push(c);
        else commitments.push(c);
    }
    const promiseFacts = new Set(known.map(c=>c.factId).filter(Boolean));
    const promiseTexts = new Set(known.map(c => c.content.trim()));
    const threads = listNpcThreads(graph,id).filter(t=>t.status!=='resolved' && t.importance>=2);
    const importantThreads = new Set(threads.map(t=>t.factId));
    const memories = [];
    const edges = graph.knowledgeEdges.get(id) || new Map();
    for (const [factId, stored] of edges) {
        const fact = graph.facts.get(factId);
        if (!fact || graph.isFactSourceDeleted(fact)) continue;
        if (specialOnly && !stored.history?.length && !specialKind(fact, stored, importantThreads)) continue;
        const edge = graph._evidenceAt(id, factId);
        if (!edge || edge.forgotten) continue;
        const status = graph.knowledgeStatus(id, fact, edge);
        const kind = specialKind(fact, edge, importantThreads);
        const content = edge.distortedContent || fact.content;
        if (specialOnly && (!kind || ['historical','invalid','revoked','forgotten'].includes(status) ||
            (kind === '重要线索' && promiseFacts.has(factId)) || promiseTexts.has(content.trim()))) continue;
        memories.push({
            factId, shortId: fact.shortId || factId, messageId: fact.messageId,
            learnedAtMsg: edge.learnedAtMsg, orderIndex: fact.orderIndex || 0,
            sourceType: edge.sourceType, sourceNpc: edge.sourceNpc || null,
            content, distortedContent: edge.distortedContent || null, isSecret: !!fact.isSecret,
            status, kind
        });
    }
    memories.sort((a,b) => b.learnedAtMsg - a.learnedAtMsg || b.messageId - a.messageId || b.orderIndex - a.orderIndex);
    return { id, name: persona.name || id, description, memories, commitments, ...(specialOnly && {closedCommitments}), threads, relations: currentRelations(graph,id) };
}

// Connectivity is derived on demand. Never manufacture a reciprocal record or register an NPC
// merely because somebody typed a free-form target name into the profile editor.
export function relationView(graph, {chatId, maxFloor, asOf, stamp}) {
    const floor = asOf == null || asOf === '' ? null : Math.min(maxFloor,Math.max(0,Math.floor(Number(asOf)||0)));
    const centerId = floor == null ? graph.activePersonaId : graph.personaIdAtFloor(floor);
    const centerNpc = centerId ? graph.npcs.get(centerId) : null;
    const center = centerNpc ? centerNpc.id : '玩家';
    const people = new Map([[center,{id:center, name:centerNpc ? (centerNpc.name || centerNpc.id) : '主角',kind:'persona'}]]);
    for (const [id,n] of graph.npcs) {
        if (id === center || n?.isProtagonist || graph.excludedNpcs.has(id) || graph.isNpcArchived?.(id)) continue;
        people.set(id, {id,name:n.name || id,kind:'npc'});
    }
    const relations = [];
    for (const from of [...people.keys()]) {
        if (!centerNpc && from === center) continue;
        const edges = graph.getNpcRelationsAtFloor(from, floor ?? Infinity);
        for (const [to,r] of Object.entries(edges)) {
            const toNpc = graph.npcs.get(to);
            if (!to || to === from || to.startsWith('@user:') || (toNpc?.isProtagonist && to !== center) || graph.excludedNpcs.has(to) || graph.isNpcArchived?.(to)) continue;
            if (!people.has(to)) people.set(to,{id:to,name:plainPersonaName(to) || '待核对',kind:'unresolved'});
            relations.push({from,to,stance:r.stance,trust:r.trust,note:r.note,updatedAtMsg:r.updatedAtMsg});
        }
    }
    return {chatId,centerId:center,people:[...people.values()],relations,maxFloor,asOf:floor,stamp};
}

// The model may suggest a change, but only the player's own explicit statement is evidence.
// Keep the quoted attitude rather than persisting a guessed trust score or private motive.
export function explicitUserAttitude(rel, target, persona, userText) {
    const evidence = typeof rel.evidence === 'string' ? rel.evidence.trim() : '';
    const stance = typeof rel.stance === 'string' ? rel.stance.trim() : '';
    if (!evidence || evidence.length > 140 || !stance || stance.length > 48 ||
        !target || !evidence.includes(target) || !evidence.includes(stance) || !userText) return null;
    if (!userText.includes(evidence) || /[？?<>]/.test(evidence)) return null;
    const line = evidence.trim().replace(/^[“「『"']+|[！!。.”」』"']+$/gu, '');
    // Ignore a quoted line from a third party, a conditional and model-provided
    // fragments of a longer sentence. Negation has to be part of the stance itself.
    const exact = userText.split(/(?<=[。！？?!；;])|[\r\n]+/u).some(raw => {
        const s = raw.trim();
        return !/[?？]/.test(s) && s.replace(/^[“「『"']+|[！!。.”」』"']+$/gu, '') === line;
    });
    if (!exact || /[“「『”」』"：:，,]|如果|假如|假设|也许|可能|好像|难道|是否|据说|听说|并非|不是说|装作|假装|要是|万一|开玩笑|骗|假意|未必|以为|除非|为什么|吗$|吧$/u.test(line)) return null;
    const actor = line.startsWith('我') ? '我' : persona?.name;
    if (!actor || !line.startsWith(actor) || !/^(?:不再|不太|不|很|非常|更|有点|开始|依然)?(?:信任|信赖|信得过|信|警惕|提防|戒备|感激|感谢|敌视|欣赏|尊重|敬重|依赖|怀疑|讨厌|厌恶|喜欢|爱慕|仰慕|敬佩|厌倦|畏惧|害怕|憎恨|反感|疏远|亲近|防备|信服|爱上|认同|相信|担心|关心|爱|恨)$/u.test(stance)) return null;
    const statement = line.slice(actor.length).trim();
    const prefix = /^(?:现在|真的|仍然|一直|已经|依旧|还是|很|更加|完全|开始|也|愿意|决定|非常|有点|只|终于|确实|仍|挺|十分|最|更|越来越)*$/u;
    const suffix = statement.slice(statement.indexOf(stance) + stance.length);
    const lead = statement.slice(0,statement.indexOf(stance));
    if (!((prefix.test(lead) && (suffix===target || suffix===target+'了')) ||
        (lead.startsWith('对'+target) && prefix.test(lead.slice(1+target.length)) && !suffix))) return null;
    return {stance,note:evidence};
}
