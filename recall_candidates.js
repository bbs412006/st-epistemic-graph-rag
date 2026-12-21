import { buildRecallQuerySignals, detectAnaphoraQuery, extractConceptSlots } from './recall_signals.js';
import { visibleLexicon } from './recall_lexicon.js';
import { words } from './graph_primitives.js';
import { containsLabel } from './recall_paths.js';
import { wakeNpcThreads } from './narrative_threads.js';

export function collectVisibleEvidence({
    graph, queryText, currentMsgId, queryContext, resolvedNpc, npcEdges, rOpts
}) {
    const visible = new Map();
    const byTerm = new Map();
    const conceptDf = new Map();
    const query = queryText.toLowerCase();

    // 仅收集当前角色可见词典，防止未获知实体的词频/分词影响已知子图排序
    const visibleDictTerms = [];
    for (const npc of graph.npcs.values()) {
        if (npc.id) visibleDictTerms.push(npc.id);
        if (npc.name) visibleDictTerms.push(npc.name);
        if (Array.isArray(npc.aliases)) visibleDictTerms.push(...npc.aliases);
    }
    for (const factId of npcEdges.keys()) {
        const fact = graph.facts.get(factId);
        const edge = graph._evidenceAt(resolvedNpc, factId, currentMsgId ?? Infinity);
        if (!edge) continue;
        visible.set(factId, { fact, edge });
        if (!edge.distortedContent) {
            if (Array.isArray(fact.entities)) visibleDictTerms.push(...fact.entities);
            if (Array.isArray(fact.keywords)) visibleDictTerms.push(...fact.keywords);
        }
        if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
            visibleDictTerms.push(...edge.learnedTriggers);
        }
    }

    // Thousands of visible facts can share the same cast, location and keywords.
    // Deduplicate before walking the trie, keeping the dictionary local to this role.
    const lexicon=visibleLexicon(npcEdges,visibleDictTerms);
    const dictionary=lexicon.dictionary;
    const queryTerms = words(query, dictionary);

    for (const [factId, { fact, edge }] of visible) {
        const text = edge.distortedContent || fact.content;
        // Tokenization depends on the NPC's visible dictionary. Never reuse
        // a global fact cache populated under another NPC's knowledge.
        const terms = lexicon.read(fact,text);

        if (edge.conflictRumor?.distortedContent) {
            for (const ct of words(edge.conflictRumor.distortedContent, dictionary)) {
                terms.add(ct);
            }
        }

        const entities = [];
        const focalFieldTerms = new Set();
        const strongFieldTerms = new Set();
        const keywordFieldTerms = new Set();
        const secondaryFieldTerms = new Set();
        if (!edge.distortedContent) {
            const literal = text.toLowerCase();
            const namedEntities = new Set(fact.entities || []);
            const focalSet = new Set((fact.focalEntities || []).map(x => typeof x === 'string' ? x.trim().toLowerCase() : '').filter(Boolean));
            const secondarySet = new Set((fact.secondaryEntities || []).map(x => typeof x === 'string' ? x.trim().toLowerCase() : '').filter(Boolean));
            const keywordSet = new Set(fact.keywords || []);
            for (const label of new Set([...namedEntities, ...(fact.focalEntities || []), ...keywordSet])) {
                if (typeof label !== 'string') continue;
                const term = label.trim().toLowerCase();
                if (!term || (!fact.authorTags && !containsLabel(literal, term))) continue;
                terms.add(term);
                if (containsLabel(query, term)) queryTerms.add(term);
                if (focalSet.has(term)) {
                    if (!entities.includes(label)) entities.push(label);
                    focalFieldTerms.add(term);
                    strongFieldTerms.add(term);
                } else if (namedEntities.has(label)) {
                    entities.push(label);
                    if (secondarySet.has(term)) {
                        secondaryFieldTerms.add(term);
                    } else {
                        strongFieldTerms.add(term);
                    }
                } else if (keywordSet.has(label)) {
                    keywordFieldTerms.add(term);
                }
            }
        }
        if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
            for (const lt of edge.learnedTriggers) {
                const cleanLt = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
                if (!cleanLt) continue;
                terms.add(cleanLt);
                focalFieldTerms.add(cleanLt);
                strongFieldTerms.add(cleanLt);
                if (query.includes(cleanLt)) queryTerms.add(cleanLt);
            }
        }
        const concepts = extractConceptSlots(text);
        for (const cId of concepts) {
            conceptDf.set(cId, (conceptDf.get(cId) || 0) + 1);
        }
        visible.set(factId, { fact, edge, text, terms, entities, focalFieldTerms, strongFieldTerms, keywordFieldTerms, secondaryFieldTerms, concepts });
        for (const term of terms) {
            const bucket = byTerm.get(term);
            if (bucket) bucket.push(factId);
            else byTerm.set(term, [factId]);
        }
    }

    // 先判定角色视角下已被新事实覆盖的旧事实，供查询扩展与后续打分共用
    // P1 修复：若角色对新事实仅拿到部分披露/失真转述，需验证可见文本确实传达了状态变更才退化旧认知
    const supersededIds = new Set();
    for (const [factId, { fact }] of visible) {
        if (!fact.supersededBy) continue;
        let curr = fact;
        const visited = new Set([fact.id]);
        while (curr && curr.supersededBy && !visited.has(curr.supersededBy)) {
            visited.add(curr.supersededBy);
            const nextVisible = visible.get(curr.supersededBy);
            if (nextVisible && graph._doesVisibleEdgeConveyStateSupersession(fact, nextVisible)) {
                supersededIds.add(factId);
                break;
            }
            curr = graph.facts.get(curr.supersededBy);
        }
    }

    const turn = (queryContext?.turnText ?? query.trim().split('\n').at(-1)).toLowerCase();
    wakeNpcThreads(graph, resolvedNpc, visible, {
        floor: currentMsgId, query: turn, anaphora: detectAnaphoraQuery(turn), supersededIds
    });
    // 阶段 1 - ① 场景查询扩展（严格限定在当前角色可见子图内）
    const querySignals = buildRecallQuerySignals({
        graph: graph,
        resolvedNpc,
        queryText,
        baseQueryTerms: queryTerms,
        currentMsgId,
        visible,
        byTerm,
        dictionary,
        tokenizeFn: words,
        supersededIds,
        queryContext,
        enabled: rOpts.queryExpansion
    });
    const weightedTerms = querySignals.weightedTerms;
    const topicQuery = querySignals.focusText?.toLowerCase() || query;
    return { visible, byTerm, conceptDf, query, queryTerms, supersededIds, querySignals, weightedTerms,
        topicQuery };
}
