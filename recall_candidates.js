import { buildRecallQuerySignals, detectAnaphoraQuery, extractConceptSlots } from './recall_signals.js';
import { visibleLexicon } from './recall_lexicon.js';
import { wordSegmenter, words } from './graph_primitives.js';
import { containsLabel } from './recall_paths.js';
import { wakeNpcThreads } from './narrative_threads.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';

const SHORT_DIGIT_NOISE_RE = /^\d{1,2}$/;
const COMPOUND_TAIL_STOPWORDS = new Set([
    '助理', '经理', '人员', '时候', '地方', '东西', '事情', '问题',
    '方面', '情况', '房间', '走廊', '大厅', '中心', '系统', '部门',
    '公司', '手机', '终端', '大叔', '老板', '先生', '小姐', '女士',
    '男人', '女人', '男孩', '女孩'
]);

export function extractCompoundTail(graphOrLabel, maybeLabel) {
    const graph = typeof graphOrLabel === 'string' ? null : graphOrLabel;
    const label = typeof graphOrLabel === 'string' ? graphOrLabel : maybeLabel;
    if (typeof label !== 'string') return null;
    const trimmed = label.trim();
    if (trimmed.length < 4) return null;
    const resolvedEnt = graph?.resolveNpcId?.(trimmed);
    if (graph?.npcs?.has(trimmed) || (resolvedEnt && graph?.npcs?.has(resolvedEnt))) return null;
    let lastSeg = null;
    for (const part of wordSegmenter.segment(trimmed.toLowerCase())) {
        if (!part.isWordLike) continue;
        if (part.segment.length >= 2) lastSeg = part.segment;
    }
    if (!lastSeg || lastSeg === trimmed.toLowerCase()) return null;
    if (COMPOUND_TAIL_STOPWORDS.has(lastSeg) || SHORT_DIGIT_NOISE_RE.test(lastSeg)) return null;
    return lastSeg;
}

export function collectVisibleEvidence({
    graph, queryText, currentMsgId, queryContext, resolvedNpc, npcEdges, rOpts
}) {
    const visible = new Map();
    const byTerm = new Map();
    const conceptDf = new Map();
    const query = queryText.toLowerCase();

    // 仅收集当前角色可见词典，防止未获知实体的词频/分词影响已知子图排序
    const visibleDictTerms = [];
    const npcNameBlacklist = new Set();
    for (const npc of graph.npcs.values()) {
        if (npc.id) {
            visibleDictTerms.push(npc.id);
            npcNameBlacklist.add(npc.id.trim().toLowerCase());
        }
        if (npc.name) {
            visibleDictTerms.push(npc.name);
            npcNameBlacklist.add(npc.name.trim().toLowerCase());
        }
        if (Array.isArray(npc.aliases)) {
            visibleDictTerms.push(...npc.aliases);
            for (const al of npc.aliases) {
                if (typeof al === 'string' && al.trim()) npcNameBlacklist.add(al.trim().toLowerCase());
            }
        }
    }
    for (const factId of npcEdges.keys()) {
        const fact = graph.facts.get(factId);
        if (!fact || (fact.compacted && !rOpts?.includeCompacted)) continue;
        const edge = graph._evidenceAt(resolvedNpc, factId, currentMsgId ?? Infinity);
        if (!edge || isEdgeLeakQuarantined(edge)) continue;
        if (edge.mergedInto) {
            const masterFact = graph.facts.get(edge.mergedInto);
            const masterEdge = masterFact && !graph.isFactSourceDeleted?.(masterFact)
                ? graph._evidenceAt(resolvedNpc, edge.mergedInto, currentMsgId ?? Infinity)
                : null;
            if (masterEdge && !masterEdge.forgotten && !isEdgeLeakQuarantined(masterEdge)) continue;
        }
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
        const compoundTails = new Set();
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
                if (namedEntities.has(label) || focalSet.has(term)) {
                    const tail = extractCompoundTail(graph, label);
                    if (tail) {
                        terms.add(tail);
                        compoundTails.add(tail);
                        if (!strongFieldTerms.has(tail) && !keywordFieldTerms.has(tail)) {
                            secondaryFieldTerms.add(tail);
                        }
                        if (containsLabel(query, tail)) queryTerms.add(tail);
                    }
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
        visible.set(factId, { fact, edge, text, terms, entities, compoundTails, focalFieldTerms, strongFieldTerms, keywordFieldTerms, secondaryFieldTerms, concepts });
        for (const term of terms) {
            const bucket = byTerm.get(term);
            if (bucket) bucket.push(factId);
            else byTerm.set(term, [factId]);
        }
    }

    // 角色级学习代称扩展：严格要求 (1) 属于当前角色、(2) 习得楼层 <= 当前检索楼层、(3) 规范词命中当前角色可见子图
    const aliasExpandedTerms = [];
    const aliasBoostedTerms = new Set();
    const activeFloor = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    if (graph.learnedAliases instanceof Map && graph.learnedAliases.size > 0) {
        const seenCanon = new Set();
        for (const entry of graph.learnedAliases.values()) {
            if (!entry || entry.legacyUnscoped || !entry.npcId || entry.npcId !== resolvedNpc) continue;
            const learnedFloor = Number.isInteger(entry.floor) ? entry.floor : Infinity;
            if (learnedFloor > activeFloor) continue;
            const termLow = String(entry.term || '').trim().toLowerCase();
            const canonRaw = String(entry.canonical || '').trim();
            const canonLow = canonRaw.toLowerCase();
            if (termLow.length < 2 || canonLow.length < 2 || seenCanon.has(canonLow)) continue;
            if (!containsLabel(query, termLow)) continue;
            const subTokens = [...words(canonLow, dictionary)].filter(t => t.length >= 2);
            const candidateTokens = [...new Set([canonLow, ...subTokens])];
            const hitsVisible = candidateTokens.some(tok => (byTerm.get(tok)?.length || 0) > 0);
            if (!hitsVisible) continue;
            seenCanon.add(canonLow);
            aliasExpandedTerms.push(canonRaw);
            for (const tok of candidateTokens) {
                if ((byTerm.get(tok)?.length || 0) > 0) {
                    queryTerms.add(tok);
                    aliasBoostedTerms.add(tok);
                }
            }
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
    if (aliasBoostedTerms.size > 0) {
        for (const tok of aliasBoostedTerms) {
            if ((weightedTerms.get(tok) || 0) < 0.9) weightedTerms.set(tok, 0.9);
        }
        if (Array.isArray(querySignals.expandedTerms)) {
            for (const canon of aliasExpandedTerms) {
                if (!querySignals.expandedTerms.includes(canon)) querySignals.expandedTerms.push(canon);
            }
        }
        if (querySignals.isChitchat) querySignals.isChitchat = false;
    }
    const topicQuery = querySignals.focusText?.toLowerCase() || query;
    return { visible, byTerm, conceptDf, dictionary, npcNameBlacklist, query, queryTerms, supersededIds, querySignals, weightedTerms,
        topicQuery };
}
