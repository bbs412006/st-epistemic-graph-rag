/**
 * Recall v2 检索信号与后处理纯函数模块
 *
 * 所有计算严格限定在「当前角色自己的认知边 / 可见子图」之内，绝不读取他人私密知识或不可见参与者。
 * 覆盖：
 * - 阶段 1：① 场景查询扩展（buildRecallQuerySignals）+ ② MMR 多样性去重（selectWithMMR）
 * - 阶段 2：③ 每角色记忆强度（computeRecallStrength）+ ④ 派生角色重要度（computeRoleSalience）
 * - 阶段 3：⑤ 角色视角事件段分段与两阶段召回（buildNpcEpisodes / selectEpisodeCandidateIds）
 * - 阶段 4：⑥ 二阶认知推导（deriveSecondOrderAwareness）
 */

import { containsLabel } from './recall_paths.js';

export const DEFAULT_RECALL_V2_OPTIONS = Object.freeze({
    queryExpansion: true,
    mmr: true,
    strength: true,
    salience: true,
    episodes: true,
    episodeHeaders: true,
    theoryOfMind: true,
    episodeLlmSummary: false
});

export const RECALL_V2_WEIGHTS = Object.freeze({
    v1: Object.freeze({ vector: 0.55, lexical: 0.30, recency: 0.15 }),
    v2: Object.freeze({ vector: 0.45, lexical: 0.25, recency: 0.10, salience: 0.10, strength: 0.10 })
});

const SOURCE_SALIENCE_BASE = Object.freeze({
    ACTOR: 1.0,
    WITNESS: 0.8,
    INFERRED: 0.7,
    HEARSAY: 0.6,
    RUMOR_FALSE: 0.5
});

export function normalizeRecallV2Options(raw = null) {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_RECALL_V2_OPTIONS };
    const out = { ...DEFAULT_RECALL_V2_OPTIONS };
    for (const key of Object.keys(DEFAULT_RECALL_V2_OPTIONS)) {
        if (typeof raw[key] === 'boolean') out[key] = raw[key];
    }
    return out;
}

const ANAPHORA_PATTERN = /那件事|上次|还记得|那个|那桩|说好的|约定的|这事|那次|那晚|刚才那个|之前.{0,6}(?:那|说|约|提)|咱们说|你答应|那位|[这那](?:东西|地方)|[这那](?:件|条|把|本|封)(?=呢|吗|[？?]|$)|(?:后来|然后|[它他她])呢|[它他她](?:又|现在|到底)?(?:在哪|怎么了|是谁)|刚(?:才|刚)(?:你|他|她)?(?:说|提)/i;

const GENERIC_EXPANSION_STOPWORDS = new Set([
    '今天', '昨天', '明天', '现在', '刚才', '之前', '以后', '时候', '这里', '那里',
    '地方', '东西', '事情', '问题', '情况', '大家', '众人', '我们', '你们', '他们',
    '自己', '别人', '一起', '开始', '结束', '已经', '还是', '可以', '不能', '没有',
    '知道', '觉得', '认为', '听到', '看到', '发现', '表示', '说道', '继续', '一直',
    '清晨', '上午', '午后', '傍晚', '深夜', '白天', '晚上', '夜里', '中午'
]);

// Asking to remember or elaborate is not an entity cue. Keep these words in
// ordinary literal retrieval, but do not let them veto anaphora resolution.
const FOLLOWUP_WORDS = new Set([
    '这', '那', '谁', '哪', '我', '你', '他', '她', '它', '刚', '还', '又', '呢', '吗',
    '关键', '重点', '细节', '详情', '具体', '过程', '经过', '内容', '进展', '后续',
    '话题', '问题', '提到', '记得', '来龙去脉', '补充', '处理', '讨论', '核对'
]);

export function detectAnaphoraQuery(queryText) {
    if (typeof queryText !== 'string' || !queryText.trim()) return false;
    return ANAPHORA_PATTERN.test(queryText);
}

/**
 * 收集当前角色本人及别名的小写集合，用于过滤自指噪音词。
 */
function buildSelfNameSet(graph, resolvedNpc) {
    const selfNames = new Set();
    if (!resolvedNpc) return selfNames;
    selfNames.add(resolvedNpc.toLowerCase());
    const npcObj = graph?.npcs?.get(resolvedNpc);
    if (npcObj) {
        if (typeof npcObj.name === 'string' && npcObj.name.trim()) {
            selfNames.add(npcObj.name.trim().toLowerCase());
        }
        if (Array.isArray(npcObj.aliases)) {
            const isCtx = typeof graph?.isContextualAlias === 'function' ? (a) => graph.isContextualAlias(a) : () => false;
            for (const a of npcObj.aliases) {
                if (typeof a === 'string' && a.trim() && !isCtx(a)) selfNames.add(a.trim().toLowerCase());
            }
        }
    }
    return selfNames;
}

const QUESTION = /[?？]|哪里|在哪|哪儿|什么|为何|为什么|怎么|何时|多少|是谁|谁的|哪[个件位天家]|能否|是否|问道|问起|告诉我|还记得|说说/;
const NON_TOPIC = /^(?:哪里|在哪|哪儿|什么|为何|为什么|怎么|到底|究竟|何时|多少|是谁|谁的|那个|这个|那件|它们|还有|后来|然后|记得|上次|说好|告诉|一下|现在|有关|事情|问道|the|that|this|where|what|when|which|who|why)$/i;

function buildFocusedVectorQuery(queryText, focusText, turnInput, priorRaw) {
    if (focusText) return focusText;
    const raw = String(queryText || '').trim();
    if (!raw || !turnInput || !priorRaw) return raw;
    if (priorRaw.length <= 280) return raw;
    const tail = priorRaw.slice(-260).trim();
    return tail ? `${tail}\n${turnInput}` : turnInput;
}

// The normal query is two filtered rows. Prefer an explicit question over
// incidental detail in the older row, but only if this viewpoint has a hit.
// A caller supplying turnText='' is continuing narration, not asking a question.
function turnSignals({ graph, resolvedNpc, queryText, queryContext, baseQueryTerms, selfNames,
    visible, byTerm, supersededIds, currentMsgId }) {
    const input = (queryContext?.turnText ?? queryText.trim().split('\n').at(-1)).trim();
    const turn = input.toLowerCase();
    const priorRaw = input && queryText.trim().endsWith(input)
        ? queryText.trim().slice(0, -input.length).trim() : '';
    const prior = priorRaw.toLowerCase();
    const isAnaphora = detectAnaphoraQuery(input || queryText);
    const turnBoost = new Map(), referenceBoost = new Map();
    const result = { isAnaphora, turnBoost, referenceBoost, turnInput: input, priorRaw };
    if (!input || (!isAnaphora && !(prior && QUESTION.test(turn)))) return result;

    // Re-use this role's index. No graph-wide entity search, inherited aliases,
    // feedback terms or hidden originals of distorted accounts as referents.
    const hits = text => {
        const ids = new Set();
        const match = (term, bucket) => {
            if (!bucket || bucket.length > Math.max(4, visible.size * .35)) return;
            for (const id of bucket) {
                if (!supersededIds?.has(id) && containsLabel(visible.get(id).text.toLowerCase(), term)) ids.add(id);
            }
        };
        for (const term of baseQueryTerms) {
            if (term.length < 2 || selfNames.has(term) || NON_TOPIC.test(term) || (isAnaphora && FOLLOWUP_WORDS.has(term)) ||
                GENERIC_EXPANSION_STOPWORDS.has(term) || !containsLabel(text,term)) continue;
            match(term, byTerm.get(term));
        }
        // Intl.Segmenter can split a specific noun such as 木盒 into two
        // single characters. Require their exact adjacency in both texts.
        for (let i = 1; i < text.length; i++) {
            const a = text[i-1], b = text[i], pair = a + b;
            if (!baseQueryTerms.has(a) || !baseQueryTerms.has(b) || !/^[\u3400-\u9fff]{2}$/.test(pair) ||
                selfNames.has(pair) || NON_TOPIC.test(pair) || GENERIC_EXPANSION_STOPWORDS.has(pair)) continue;
            const first = byTerm.get(a), second = byTerm.get(b);
            if (first && second) match(pair, first.length < second.length ? first : second);
        }
        return ids;
    };
    const direct = hits(turn);
    if (direct.size) {
        if (prior && QUESTION.test(turn)) {
            result.focusText = input;
            result.isAnaphora = false;
            for (const id of direct) turnBoost.set(id, .22);
        }
        return result;
    }
    if (!isAnaphora || !Number.isSafeInteger(currentMsgId)) return result;

    // Resolve short follow-ups from actual mentions, never from everything we
    // previously injected. Lookup at read time follows swipe, delete and rewind.
    const topic = hits(prior.slice(-240));
    for (let floor = currentMsgId; floor >= Math.max(0, currentMsgId - 7); floor--) {
        const used = graph?.recallLog?.get(floor)?.get(resolvedNpc);
        if (!used?.size) continue;
        const eligible = [...used].filter(id => {
            const entry = visible.get(id);
            return entry && !supersededIds?.has(id) && entry.edge.learnedAtMsg <= floor &&
                (!topic.size || topic.has(id));
        });
        if (!eligible.length) continue;
        if (eligible.length === 1) {
            const boost = (topic.size ? .42 : .32) / (1 + .15 * (currentMsgId - floor));
            referenceBoost.set(eligible[0], boost);
            result.referenceOnTopic = topic.size > 0;
        }
        break; // Several equally plausible references cannot identify one fact.
    }
    return result;
}

/**
 * ① 场景查询扩展（严格仅读取当前角色可见子图 + 当前角色亲眼在场的同场人物）
 *
 * 返回：
 * - isAnaphora: boolean
 * - weightedTerms: Map<string, number>  // term -> weight (原文词=1.0, 扩展词=0.4~0.85)
 * - expandedTerms: string[]             // 仅记录新增的扩展词（便于预览与调试）
 * - vectorQueryText: string             // 指代触发时附加扩展词，平时保持原文不稀释语义
 */
export function buildRecallQuerySignals({
    graph,
    resolvedNpc,
    queryText = '',
    baseQueryTerms,
    currentMsgId,
    visible,
    byTerm,
    dictionary,
    tokenizeFn = null,
    supersededIds = null,
    queryContext = null,
    enabled = true
}) {
    const weightedTerms = new Map();
    for (const t of baseQueryTerms) {
        weightedTerms.set(t, 1.0);
    }
    if (!enabled || !visible || visible.size === 0) {
        return { isAnaphora: detectAnaphoraQuery(queryText), weightedTerms, expandedTerms: [], vectorQueryText: queryText };
    }

    const selfNames = buildSelfNameSet(graph, resolvedNpc);
    const signals = turnSignals({ graph, resolvedNpc, queryText, queryContext, baseQueryTerms,
        selfNames, visible, byTerm, supersededIds, currentMsgId });
    const { isAnaphora, focusText, turnInput, priorRaw } = signals;
    if (focusText) {
        const lower = focusText.toLowerCase();
        for (const t of baseQueryTerms) weightedTerms.set(t, containsLabel(lower, t) ? 1.35 : 0.22);
    } else if (turnInput && priorRaw && priorRaw.length > Math.max(120, turnInput.length * 1.5)) {
        // 长篇前文 + 本轮玩家输入：突出本轮动作与话题词，防止上一楼大量环境描写稀释词频排序
        const turnLow = turnInput.toLowerCase();
        let hasTurnTopicTerm = false;
        for (const t of baseQueryTerms) {
            if (t.length >= 2 && !selfNames.has(t) && !NON_TOPIC.test(t) &&
                !GENERIC_EXPANSION_STOPWORDS.has(t) && containsLabel(turnLow, t)) {
                hasTurnTopicTerm = true;
                break;
            }
        }
        if (hasTurnTopicTerm) {
            for (const t of baseQueryTerms) {
                weightedTerms.set(t, containsLabel(turnLow, t) ? 1.25 : 0.55);
            }
        }
    }
    const baseVectorQuery = buildFocusedVectorQuery(queryText, focusText, turnInput, priorRaw);
    const rarity = (term) => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
    const maxMsgId = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;

    // 1) 同场在场角色：仅当当前角色本人在当前场景中时才可见，绝不跨场景窥探他人行踪
    const presentOtherIds = new Set();
    const presentOtherTerms = new Set();
    const rawPresent = Array.isArray(queryContext?.presentNpcs) ? queryContext.presentNpcs : null;
    if (rawPresent && rawPresent.length > 0) {
        const resolvedPresent = rawPresent
            .map(n => graph?.resolveNpcId?.(n) || (typeof n === 'string' ? n.trim() : ''))
            .filter(Boolean);
        // 隔离守门：只有当前角色自己就在该场景名单内，才允许看到同场其他人
        if (resolvedPresent.includes(resolvedNpc)) {
            for (const pid of resolvedPresent) {
                if (pid === resolvedNpc) continue;
                presentOtherIds.add(pid);
                const pLow = pid.toLowerCase();
                if (!selfNames.has(pLow)) presentOtherTerms.add(pLow);
                const pObj = graph?.npcs?.get(pid);
                if (pObj?.name && !selfNames.has(pObj.name.toLowerCase())) {
                    presentOtherTerms.add(pObj.name.toLowerCase());
                }
            }
        }
    }

    // 0) 聚焦交互角色实体加权：
    // - 唯一真名/唯一专属别名可全局匹配并加权（含别名 -> 规范名映射）；
    // - 泛称/冲突共享别名（如「大叔」「老板」）仅在当前同场人员 presentOtherIds 中唯一锁定 1 人时消歧，绝不给不在场角色加权！
    const queryLower = String(focusText || queryText || '').toLowerCase();
    const explicitFocusSet = new Set(
        (Array.isArray(queryContext?.focusNpcs) ? queryContext.focusNpcs : [])
            .map(n => graph?.resolveNpcId?.(n) || (typeof n === 'string' ? n.trim() : ''))
            .filter(Boolean)
    );
    if (graph?.npcs?.size && (queryLower || explicitFocusSet.size)) {
        const contextualOwnersInRoom = new Map(); // lowerAlias -> Set<npcId>
        if (presentOtherIds.size > 0 && typeof graph.getContextualAliasesForNpc === 'function') {
            for (const pid of presentOtherIds) {
                for (const ca of graph.getContextualAliasesForNpc(pid)) {
                    const key = ca.trim().toLowerCase();
                    if (!key) continue;
                    if (!contextualOwnersInRoom.has(key)) contextualOwnersInRoom.set(key, new Set());
                    contextualOwnersInRoom.get(key).add(pid);
                }
            }
        }

        for (const [npcId, npcObj] of graph.npcs) {
            const idLow = String(npcId || '').trim().toLowerCase();
            if (!idLow || selfNames.has(idLow)) continue;
            const nameLow = typeof npcObj?.name === 'string' ? npcObj.name.trim().toLowerCase() : '';
            if (nameLow && selfNames.has(nameLow)) continue;
            const rawUniqueAliases = typeof graph.getUniqueAliasesForNpc === 'function'
                ? graph.getUniqueAliasesForNpc(npcId)
                : (Array.isArray(npcObj?.aliases) ? npcObj.aliases : []);
            const uniqueAliasLows = rawUniqueAliases
                .map(a => String(a || '').trim().toLowerCase())
                .filter(a => a.length >= 2 && !selfNames.has(a));
            const uniqueForms = [...new Set([idLow, nameLow, ...uniqueAliasLows].filter(t => t && t.length >= 2 && !selfNames.has(t)))];
            const mentionedUniquely = uniqueForms.some(t => containsLabel(queryLower,t));

            let mentionedContextually = false;
            if (!mentionedUniquely && presentOtherIds.has(npcId) && typeof graph.getContextualAliasesForNpc === 'function') {
                for (const ca of graph.getContextualAliasesForNpc(npcId)) {
                    const key = ca.trim().toLowerCase();
                    if (key && contextualOwnersInRoom.get(key)?.size === 1 && containsLabel(queryLower,key)) {
                        mentionedContextually = true;
                        break;
                    }
                }
            }

            const isExplicitFocus = explicitFocusSet.has(npcId);
            if (!mentionedUniquely && !mentionedContextually && !isExplicitFocus) continue;
            const boostWeight = mentionedUniquely ? 1.45 : (mentionedContextually ? 1.3 : 1.2);
            for (const form of uniqueForms) {
                if (!(byTerm.get(form)?.length > 0)) continue;
                if (weightedTerms.has(form)) {
                    weightedTerms.set(form, Math.max(weightedTerms.get(form), boostWeight));
                } else if (mentionedUniquely || mentionedContextually) {
                    weightedTerms.set(form, 1.2);
                }
            }
        }
    }

    // 评估原文直接查询本身在可见子图中的锚点强度：
    // 若原文已命中高稀有度专有锚点（如特定证物/暗号/地名组合），绝不让无关的扩展词反客为主压过直接命中！
    let maxDirectRarity = 0;
    let directRaritySum = 0;
    for (const t of baseQueryTerms) {
        if (selfNames.has(t) || GENERIC_EXPANSION_STOPWORDS.has(t) || (isAnaphora && FOLLOWUP_WORDS.has(t))) continue;
        const df = byTerm.get(t)?.length || 0;
        if (df === 0) continue;
        const r = rarity(t);
        if (r > maxDirectRarity) maxDirectRarity = r;
        if (r >= 2.2) directRaritySum += r;
    }
    const hasStrongDirectAnchor = maxDirectRarity >= 5.2 || directRaritySum >= 9.0;
    // The last thing mentioned may concern someone else. Keep the current
    // partner's visible clues in play unless the preceding topic corroborates it.
    const narrowReference = signals.referenceBoost.size && (signals.referenceOnTopic || !presentOtherIds.size);
    const strongExpansion = isAnaphora && !hasStrongDirectAnchor && !focusText && !narrowReference;

    // 收集候选扩展词：term -> { score, weight }
    const expansionPool = new Map();
    const addCandidateTerm = (rawTerm, score, weight) => {
        if (typeof rawTerm !== 'string') return;
        const t = rawTerm.trim().toLowerCase();
        if (t.length < 2) return;
        if (weightedTerms.has(t) || selfNames.has(t) || GENERIC_EXPANSION_STOPWORDS.has(t)) return;
        // 必须是当前角色可见子图里真实出现过的词项，避免引入无效噪音
        const df = byTerm.get(t)?.length || 0;
        if (df === 0) return;
        // 过度高频的泛化词不作为扩展词
        if (visible.size >= 12 && df > visible.size * 0.45) return;
        const prev = expansionPool.get(t);
        if (!prev) {
            expansionPool.set(t, { score, weight });
        } else {
            prev.score += score;
            if (weight > prev.weight) prev.weight = weight;
        }
    };

    // 精确查询（已有强直接锚点）时，仅加入极轻权重的同场人物作为 tie-breaker，不再注入无关剧情线词冲淡精确命中
    if (!strongExpansion) {
        for (const pTerm of presentOtherTerms) {
            addCandidateTerm(pTerm, rarity(pTerm), 0.12);
        }
        const expandedTerms = [];
        const expandedWeights = new Map();
        for (const [term, info] of [...expansionPool.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 4)) {
            weightedTerms.set(term, info.weight);
            expandedWeights.set(term, info.weight);
            expandedTerms.push(term);
        }
        return {
            ...signals,
            strongExpansion: false,
            hasStrongDirectAnchor,
            weightedTerms,
            expandedWeights,
            expandedTerms,
            vectorQueryText: baseVectorQuery
        };
    }

    // 弱锚点指代查询：全功率从同场人物 + 最近 30 楼工作记忆 + 未完结剧情线提取当前角色可见锚点词
    const presenceBaseWeight = 0.65;
    for (const pTerm of presentOtherTerms) {
        addCandidateTerm(pTerm, rarity(pTerm) * 2.2, presenceBaseWeight);
    }

    // 2) 从当前角色可见子图中提取工作记忆（最近 30 楼）与未完结剧情线锚点词
    const workingWindow = 30;
    const baseExpWeight = 0.72;

    for (const [factId, entry] of visible) {
        if (supersededIds?.has(factId)) continue;
        const { fact, edge, text, terms, entities } = entry;
        const learnedAt = Number.isFinite(edge.learnedAtMsg) ? edge.learnedAtMsg : (fact.messageId ?? 0);
        const age = Number.isFinite(maxMsgId) ? Math.max(0, maxMsgId - learnedAt) : 0;
        const inWorkingMemory = Number.isFinite(maxMsgId) && age <= workingWindow;
        const isOpenNarrative = Boolean(entry.thread);
        if (!inWorkingMemory && !isOpenNarrative) continue;

        // 判断该可见事实是否涉及当前亲眼见到的同场同伴（仅检查可见文本/可见实体，绝不偷看客观 participants）
        let involvesPresentOther = false;
        if (presentOtherTerms.size > 0) {
            const lowerText = text.toLowerCase();
            for (const pt of presentOtherTerms) {
                if (lowerText.includes(pt)) {
                    involvesPresentOther = true;
                    break;
                }
            }
        }

        const recencyFactor = inWorkingMemory ? (1 / (1 + 0.06 * age)) : (1 / (1 + 0.004 * age));
        const narrativeBoost = isOpenNarrative ? (1.0 + 0.45 * entry.thread.importance) : 1.0;
        const secretBoost = !edge.distortedContent && fact.isSecret ? 1.35 : 1.0;
        const partnerBoost = involvesPresentOther ? 2.4 : 1.0;
        const factGain = recencyFactor * narrativeBoost * secretBoost * partnerBoost;
        const termWeight = (involvesPresentOther && (inWorkingMemory || isOpenNarrative))
            ? 0.85
            : baseExpWeight;

        // 提取该可见事实自身的锚点词（若为扭曲传话则只用扭曲文本分词，绝不读取原 fact.entities/keywords）
        const sourceLabels = edge.distortedContent
            ? [...terms]
            : [...new Set([
                ...(entities || []),
                ...(Array.isArray(fact.keywords) ? fact.keywords : [])
            ])];

        for (const label of sourceLabels) {
            if (typeof label !== 'string') continue;
            const norm = label.trim().toLowerCase();
            if (!norm) continue;
            if (!edge.distortedContent && !text.toLowerCase().includes(norm)) continue;
            addCandidateTerm(norm, rarity(norm) * factGain, termWeight);
            if (norm.length >= 4 && typeof tokenizeFn === 'function') {
                for (const sub of tokenizeFn(norm, dictionary)) {
                    addCandidateTerm(sub, rarity(sub) * factGain * 0.5, termWeight * 0.85);
                }
            }
        }
    }

    const rankedExpanded = [...expansionPool.entries()]
        .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
        .slice(0, 14);

    const expandedTerms = [];
    const expandedWeights = new Map();
    for (const [term, info] of rankedExpanded) {
        weightedTerms.set(term, info.weight);
        expandedWeights.set(term, info.weight);
        expandedTerms.push(term);
    }

    const vectorQueryText = expandedTerms.length > 0
        ? `${baseVectorQuery}\n${expandedTerms.slice(0, 12).join(' ')}`
        : baseVectorQuery;

    return {
        ...signals,
        strongExpansion: true,
        hasStrongDirectAnchor,
        weightedTerms,
        expandedWeights,
        expandedTerms,
        vectorQueryText
    };
}

/**
 * 计算两条候选事实之间的基础相似度（纯文本词集 + 同空间向量，不含动态同事件惩罚，便于跨轮缓存复用）。
 */
function computeBasePairSimilarity(a, b, { visible, embedder, space }) {
    const va = visible.get(a.factId);
    const vb = visible.get(b.factId);
    let sim = 0;

    // 1) 同空间向量相似度
    if (embedder && space && va && vb) {
        const vecA = va.edge.distortedContent
            ? (va.edge.distortedEmbeddingSpace === space ? va.edge.distortedEmbedding : null)
            : (va.fact.embeddingSpace === space ? va.fact.embedding : null);
        const vecB = vb.edge.distortedContent
            ? (vb.edge.distortedEmbeddingSpace === space ? vb.edge.distortedEmbedding : null)
            : (vb.fact.embeddingSpace === space ? vb.fact.embedding : null);
        if (vecA && vecB && vecA.length === vecB.length) {
            sim = Math.max(0, embedder.cosineSimilarity(vecA, vecB));
        }
    }

    // 2) 词集 Jaccard（无向量时作为主相似度，有向量时取较大值兜底近义文本）
    if (va && vb && va.terms.size > 0 && vb.terms.size > 0) {
        let inter = 0;
        const [smaller, larger] = va.terms.size <= vb.terms.size ? [va.terms, vb.terms] : [vb.terms, va.terms];
        for (const t of smaller) {
            if (larger.has(t)) inter++;
        }
        const union = va.terms.size + vb.terms.size - inter;
        const jaccard = union > 0 ? inter / union : 0;
        if (jaccard > sim) sim = jaccard;
    }

    return Math.min(1, sim);
}

/**
 * ② MMR（Maximal Marginal Relevance）多样性去重选取
 * P3 优化：增量维护每个候选与已选集合的最大基础相似度（每轮仅与最新选中的 1 条计算），
 * 将复杂度从 O(pool × K²) 降至 O(pool × K)，并将动态同事件惩罚独立叠加。
 */
export function selectWithMMR(sortedCandidates, {
    leadIndex = 0,
    topK = 8,
    visible,
    embedder = null,
    space = null,
    lambda = 0.70,
    sameEventFloor = 0.65,
    poolMultiplier = 4
} = {}) {
    if (!Array.isArray(sortedCandidates) || sortedCandidates.length <= 1 || topK <= 0) {
        return Array.isArray(sortedCandidates) ? sortedCandidates.slice(0, topK) : [];
    }

    const poolSize = Math.min(sortedCandidates.length, Math.max(topK * poolMultiplier, 32));
    const pool = sortedCandidates.slice(0, poolSize);
    const maxScore = Math.max(1e-9, pool[0].score || 0);

    const selected = [];
    const remaining = pool.map(cand => ({
        cand,
        normScore: Math.max(0, (cand.score || 0) / maxScore),
        eventId: visible.get(cand.factId)?.fact?.eventId || '',
        maxBaseSim: 0
    }));
    const eventCounts = new Map();

    // 精确查询沿用最高分。仅综合查询可指定同一候选池内的独立来源。
    const firstItem = remaining.splice(leadIndex > 0 && leadIndex < remaining.length ? leadIndex : 0, 1)[0];
    selected.push(firstItem.cand);
    if (firstItem.eventId) eventCounts.set(firstItem.eventId, 1);
    let lastPicked = firstItem.cand;

    while (selected.length < topK && remaining.length > 0) {
        let bestIdx = 0;
        let bestMmr = -Infinity;

        for (let i = 0; i < remaining.length; i++) {
            const entry = remaining[i];
            // 增量更新：仅与上一轮刚选入的那 1 条计算基础相似度
            const pairBaseSim = computeBasePairSimilarity(entry.cand, lastPicked, { visible, embedder, space });
            if (pairBaseSim > entry.maxBaseSim) entry.maxBaseSim = pairBaseSim;

            let maxSim = entry.maxBaseSim;
            // 动态叠加同事件惩罚下限（同事件已选条目越多惩罚越强）
            const sameEvCount = entry.eventId ? (eventCounts.get(entry.eventId) || 0) : 0;
            if (sameEvCount > 0) {
                const floorSim = sameEvCount >= 2 ? 0.92 : Math.max(sameEventFloor, 0.82);
                if (floorSim > maxSim) maxSim = floorSim;
            }

            const mmr = lambda * entry.normScore - (1 - lambda) * maxSim;
            if (mmr > bestMmr + 1e-12 || (Math.abs(mmr - bestMmr) <= 1e-12 && entry.cand.score > remaining[bestIdx].cand.score)) {
                bestMmr = mmr;
                bestIdx = i;
            }
        }

        const chosen = remaining.splice(bestIdx, 1)[0];
        selected.push(chosen.cand);
        lastPicked = chosen.cand;
        if (chosen.eventId) eventCounts.set(chosen.eventId, (eventCounts.get(chosen.eventId) || 0) + 1);
    }

    return selected;
}

/**
 * ③ 计算当前角色在 currentMsgId 之前对各可见事实的累计记忆强度（按楼层索引，前向隔离）。
 * 若提供 npcEdges，则额外确保不会把早于当前认知边 learnedAtMsg 的陈旧提及计入强度。
 */
export function buildRecallStrengthIndex(recallLog, resolvedNpc, currentMsgId, halfLifeFloors = 300, npcEdges = null) {
    const out = new Map();
    if (!recallLog || !(recallLog instanceof Map) || recallLog.size === 0 || !resolvedNpc) {
        return out;
    }
    const maxFloor = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const hl = Math.max(1, Number(halfLifeFloors) || 300);

    for (const [floor, npcMap] of recallLog) {
        if (!Number.isFinite(floor) || floor > maxFloor) continue;
        const factSet = npcMap?.get(resolvedNpc);
        if (!factSet || factSet.size === 0) continue;
        const delta = Math.max(0, Number.isFinite(maxFloor) ? (maxFloor - floor) : 0);
        const decay = Math.pow(0.5, delta / hl);
        for (const factId of factSet) {
            if (npcEdges) {
                const edge = npcEdges.get(factId);
                if (!edge) continue;
                if (Number.isFinite(edge.learnedAtMsg) && floor < edge.learnedAtMsg) continue;
            }
            const cur = out.get(factId);
            if (!cur) {
                out.set(factId, { rawStrength: decay, mentionCount: 1, lastMentionFloor: floor });
            } else {
                cur.rawStrength += decay;
                cur.mentionCount += 1;
                if (floor > cur.lastMentionFloor) cur.lastMentionFloor = floor;
            }
        }
    }

    for (const info of out.values()) {
        info.strengthNorm = info.rawStrength / (1 + info.rawStrength);
    }
    return out;
}

/**
 * ④ 派生每角色对单条可见事实的重要度（不持久化，严格基于该角色可见视角）。
 * 返回归一化到 [0, 1] 的 salience 分值。
 */
export function computeRoleSalience({ fact, edge, visibleText, selfNames, thread }) {
    const sourceBase = SOURCE_SALIENCE_BASE[edge?.sourceType] ?? 0.6;
    let raw = sourceBase;
    const isDistorted = Boolean(edge?.distortedContent);

    if (!isDistorted && fact?.isSecret) {
        raw += 0.35;
    }

    // 仅从当前角色可见文本/可见实体判断该事实是否涉及自己，绝不偷看扭曲边背后的客观实体
    let mentionsSelf = false;
    if (selfNames && selfNames.size > 0) {
        const lowerText = String(visibleText || '').toLowerCase();
        for (const name of selfNames) {
            if (name && lowerText.includes(name)) {
                mentionsSelf = true;
                break;
            }
        }
        if (!mentionsSelf && !isDistorted && Array.isArray(fact?.entities)) {
            for (const ent of fact.entities) {
                if (typeof ent === 'string' && selfNames.has(ent.trim().toLowerCase())) {
                    mentionsSelf = true;
                    break;
                }
            }
        }
    }
    if (mentionsSelf) {
        raw += 0.30;
    }

    if (!isDistorted && thread) raw += 0.10 * thread.importance;

    if (!isDistorted && fact?.state && typeof fact.state === 'object') {
        raw += 0.10;
    }

    return Math.min(1, Math.max(0, raw / 2.0));
}

/**
 * 回复落定时，判定本次回复实际引用/复用了哪些已注入事实（纯词法与实体匹配，零 LLM 开销）。
 * Codex #12 修复：排除普通角色名（npcNames），避免“Alex 去散步”仅因角色名命中就误强化无关记忆。
 */
export function detectMentionedFactIds(replyText, injectedFacts = [], tokenizeFn = null, npcNames = null) {
    if (typeof replyText !== 'string' || !replyText.trim() || !Array.isArray(injectedFacts) || !injectedFacts.length) {
        return [];
    }
    const lowerReply = replyText.toLowerCase();
    const replyTerms = typeof tokenizeFn === 'function' ? tokenizeFn(lowerReply) : null;
    const isCastName = (t) => Boolean(npcNames && npcNames.has(t));
    const matched = [];

    for (const item of injectedFacts) {
        if (!item?.factId) continue;
        // 1) 命中非角色名、非泛词的区分度专有实体（长度 >= 3）视为明确提及
        let hit = false;
        if (Array.isArray(item.entities)) {
            for (const ent of item.entities) {
                const e = typeof ent === 'string' ? ent.trim().toLowerCase() : '';
                if (e.length >= 3 && !GENERIC_EXPANSION_STOPWORDS.has(e) && !isCastName(e) && lowerReply.includes(e)) {
                    hit = true;
                    break;
                }
            }
        }
        // 2) 否则需要稀有词项重叠 >= 2，且至少包含 1 个非角色名的事实特征词
        if (!hit && Array.isArray(item.rareTerms) && item.rareTerms.length >= 2) {
            let overlap = 0;
            let nonCastHits = 0;
            for (const rawTerm of item.rareTerms) {
                const t = typeof rawTerm === 'string' ? rawTerm.trim().toLowerCase() : '';
                if (t.length < 2 || GENERIC_EXPANSION_STOPWORDS.has(t)) continue;
                if (replyTerms ? replyTerms.has(t) : lowerReply.includes(t)) {
                    overlap++;
                    if (!isCastName(t)) nonCastHits++;
                    if (overlap >= 2 && nonCastHits >= 1) { hit = true; break; }
                }
            }
        }
        if (hit) matched.push(item.factId);
    }

    return matched;
}

export { buildSelfNameSet };

const EPISODE_SOURCE_LABEL = Object.freeze({
    ACTOR: '你亲历',
    WITNESS: '你目击',
    INFERRED: '你推测',
    HEARSAY: '你听闻',
    RUMOR_FALSE: '传言'
});

function dayKeySignature(dayKey) {
    if (!dayKey) return '';
    if (dayKey.kind === 'day') return `d:${dayKey.day}`;
    if (dayKey.kind === 'gregorian' || dayKey.kind === 'monthday') return `e:${dayKey.epochDays}`;
    return '';
}

function setJaccard(setA, setB) {
    if (!setA.size || !setB.size) return 0;
    let inter = 0;
    const [s, l] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    for (const v of s) if (l.has(v)) inter++;
    const union = setA.size + setB.size - inter;
    return union > 0 ? inter / union : 0;
}

/**
 * ⑤ 构建当前角色视角的派生事件段（绝不读取客观 event.participants，全部来自当前角色可见子图）。
 * 切段条件：楼层间隔 > 12，或故事时间跨天，或相邻可见实体集合 Jaccard < 0.20（间隔 > 2 楼），或单段达到 24 条。
 */
export function buildNpcEpisodes({
    visible,
    supersededIds = null,
    selfNames = null,
    embedder = null,
    space = null,
    parseStoryDayKeyFn = null
}) {
    if (!visible || visible.size === 0) return [];

    const ordered = [];
    for (const [factId, entry] of visible) {
        if (supersededIds?.has(factId)) continue;
        const { fact, edge, text, terms, entities } = entry;
        const floor = Number.isFinite(fact.messageId) ? fact.messageId : (edge.learnedAtMsg ?? 0);
        const orderIndex = Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0;
        const ts = edge.distortedContent ? '' : (fact.timestamp || '');
        const daySig = (ts && typeof parseStoryDayKeyFn === 'function')
            ? dayKeySignature(parseStoryDayKeyFn(ts))
            : '';

        // 仅提取当前角色可见的实体集合（扭曲传话仅取扭曲文本中长度>=2的词项，绝不读取客观 fact.entities）
        const visEnts = new Set();
        if (edge.distortedContent) {
            for (const t of terms) {
                if (t.length >= 2 && !selfNames?.has(t) && !GENERIC_EXPANSION_STOPWORDS.has(t)) {
                    visEnts.add(t);
                }
            }
        } else {
            for (const e of entities || []) {
                const low = typeof e === 'string' ? e.trim().toLowerCase() : '';
                if (low.length >= 2 && !selfNames?.has(low) && !GENERIC_EXPANSION_STOPWORDS.has(low)) {
                    visEnts.add(low);
                }
            }
            if (visEnts.size === 0) {
                for (const t of terms) {
                    if (t.length >= 2 && !selfNames?.has(t) && !GENERIC_EXPANSION_STOPWORDS.has(t)) {
                        visEnts.add(t);
                    }
                }
            }
        }

        const vec = (embedder && space)
            ? (edge.distortedContent
                ? (edge.distortedEmbeddingSpace === space ? edge.distortedEmbedding : null)
                : (fact.embeddingSpace === space ? fact.embedding : null))
            : null;

        ordered.push({ factId, floor, orderIndex, daySig, visEnts, terms, sourceType: edge.sourceType || 'WITNESS', vec });
    }

    ordered.sort((a, b) => a.floor - b.floor || a.orderIndex - b.orderIndex || a.factId.localeCompare(b.factId));
    if (!ordered.length) return [];

    const rawSegments = [];
    let curSeg = [ordered[0]];

    for (let i = 1; i < ordered.length; i++) {
        const prev = ordered[i - 1];
        const curr = ordered[i];
        const gap = curr.floor - prev.floor;
        const dayChanged = Boolean(prev.daySig && curr.daySig && prev.daySig !== curr.daySig);
        const lowOverlap = gap > 2 && prev.visEnts.size > 0 && curr.visEnts.size > 0 && setJaccard(prev.visEnts, curr.visEnts) < 0.20;
        const tooBig = curSeg.length >= 24;

        if (gap > 12 || dayChanged || lowOverlap || tooBig) {
            rawSegments.push(curSeg);
            curSeg = [curr];
        } else {
            curSeg.push(curr);
        }
    }
    rawSegments.push(curSeg);

    const episodes = [];
    for (let idx = 0; idx < rawSegments.length; idx++) {
        const items = rawSegments[idx];
        const factIds = [];
        const visibleEntities = new Set();
        const termSet = new Set();
        const entityFreq = new Map();
        const sourceCounts = new Map();
        let vecSum = null;
        let vecCount = 0;

        for (const it of items) {
            factIds.push(it.factId);
            for (const e of it.visEnts) {
                visibleEntities.add(e);
                entityFreq.set(e, (entityFreq.get(e) || 0) + 1);
            }
            for (const t of it.terms) termSet.add(t);
            sourceCounts.set(it.sourceType, (sourceCounts.get(it.sourceType) || 0) + 1);
            if (it.vec && it.vec.length > 0) {
                if (!vecSum) vecSum = new Float32Array(it.vec.length);
                if (vecSum.length === it.vec.length) {
                    for (let d = 0; d < it.vec.length; d++) vecSum[d] += it.vec[d];
                    vecCount++;
                }
            }
        }

        let centroidVec = null;
        if (vecSum && vecCount > 0) {
            let norm = 0;
            for (let d = 0; d < vecSum.length; d++) norm += vecSum[d] * vecSum[d];
            norm = Math.sqrt(norm);
            if (norm > 0) {
                for (let d = 0; d < vecSum.length; d++) vecSum[d] /= norm;
                centroidVec = vecSum;
            }
        }

        let dominantSourceType = 'WITNESS';
        let bestSrcCount = -1;
        for (const [st, cnt] of sourceCounts) {
            if (cnt > bestSrcCount) { bestSrcCount = cnt; dominantSourceType = st; }
        }

        const topEnts = [...entityFreq.entries()]
            .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
            .slice(0, 2)
            .map(([e]) => e);
        const floorStart = items[0].floor;
        const floorEnd = items[items.length - 1].floor;
        const rangeLabel = floorStart === floorEnd ? `第${floorStart}楼` : `第${floorStart}–${floorEnd}楼`;
        const srcLabel = EPISODE_SOURCE_LABEL[dominantSourceType] || '你已知';
        const title = topEnts.length
            ? `${rangeLabel} · ${topEnts.join(' / ')}（${srcLabel}）`
            : `${rangeLabel}（${srcLabel}）`;

        episodes.push({
            id: `ep_${idx}`,
            floorStart,
            floorEnd,
            factIds,
            visibleEntities,
            termSet,
            dominantSourceType,
            centroidVec,
            title
        });
    }

    return episodes;
}

/**
 * ⑤ 两阶段事件段打分与协同增益：
 * 先挑出与当前查询最相关的 Top-3 事件段，再给段内成员计算 episodeBoost，
 * 同时调用方保留全局直接打分 Top-3K 候选兜底，绝不会因选错段而漏召回。
 */
export function scoreNpcEpisodes({
    episodes,
    candidateMap,
    visible,
    weightedTerms,
    rarityFn,
    queryVec = null,
    embedder = null,
    topEpisodes = 2
}) {
    if (!Array.isArray(episodes) || episodes.length === 0) {
        return { selectedEpisodes: [], memberBoosts: new Map(), factEpisodeMeta: new Map() };
    }

    const factEpisodeMeta = new Map();
    const scoredEps = [];

    for (const ep of episodes) {
        for (const fId of ep.factIds) {
            factEpisodeMeta.set(fId, {
                episodeId: ep.id,
                episodeTitle: ep.title,
                floorStart: ep.floorStart,
                floorEnd: ep.floorEnd
            });
        }
        // 只对包含 >= 2 条事实且跨越 >= 2 个不同 eventId 的事件段启用段级上下文协同，
        // 绝不把同一事件里的近义重复事实打包互相抬分（以免破坏 MMR 去重）
        if (ep.factIds.length < 2) continue;
        const distinctEventIds = new Set();
        for (const fId of ep.factIds) {
            const evId = visible?.get(fId)?.fact?.eventId || fId;
            distinctEventIds.add(evId);
        }
        if (distinctEventIds.size < 2) continue;

        let overlap = 0;
        for (const [term, weight] of weightedTerms) {
            if (ep.termSet.has(term)) overlap += rarityFn(term) * weight;
        }
        const epLex = overlap / (1 + overlap);

        let epVec = epLex;
        if (queryVec && ep.centroidVec && embedder && ep.centroidVec.length === queryVec.length) {
            epVec = Math.max(0, embedder.cosineSimilarity(queryVec, ep.centroidVec));
        }

        let maxMemberScore = 0;
        let maxSalience = 0;
        let maxMemberDirect = 0;
        let anchorFactId = null;
        let anchorEventId = null;
        for (const fId of ep.factIds) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            const dRel = Math.max(cand.scoreBreakdown?.vector || 0, cand.scoreBreakdown?.lexical || 0);
            if (cand.score > maxMemberScore) {
                maxMemberScore = cand.score;
            }
            if (dRel > maxMemberDirect) {
                maxMemberDirect = dRel;
                anchorFactId = fId;
                anchorEventId = visible?.get(fId)?.fact?.eventId || fId;
            }
            const sal = cand.scoreBreakdown?.salience || 0;
            if (sal > maxSalience) maxSalience = sal;
        }

        // 必须段内存在真实强命中锚点事实，才允许该段进入 Top-2 协同提权
        if (maxMemberDirect < 0.48) continue;

        const anchorScore = anchorFactId ? (candidateMap.get(anchorFactId)?.score || 0) : maxMemberScore;
        const epScore = 0.35 * epVec + 0.30 * epLex + 0.30 * maxMemberScore + 0.05 * maxSalience;
        scoredEps.push({ ep, epScore, epLex, epVec, maxMemberScore, anchorScore, maxMemberDirect, anchorFactId, anchorEventId });
    }

    scoredEps.sort((a, b) => b.epScore - a.epScore || a.ep.floorStart - b.ep.floorStart);
    const selectedEpisodes = scoredEps.slice(0, topEpisodes);
    const memberBoosts = new Map();

    for (let rank = 0; rank < selectedEpisodes.length; rank++) {
        const { ep, epScore, anchorEventId, anchorScore } = selectedEpisodes[rank];
        const rankDecay = rank === 0 ? 1.0 : 0.72;
        // 仅对与段锚点不同 eventId 的高重要度补充事实提权，每段最多提权 2 条（且互不同 eventId），避免杂鱼刷屏
        const companions = [];
        for (const fId of ep.factIds) {
            const cand = candidateMap.get(fId);
            if (!cand || cand.isSupersededInNpcMind) continue;
            const evId = visible?.get(fId)?.fact?.eventId || fId;
            if (evId === anchorEventId) continue;
            const sal = cand.scoreBreakdown?.salience ?? 0.5;
            const dRel = Math.max(cand.scoreBreakdown?.vector || 0, cand.scoreBreakdown?.lexical || 0);
            // 仅提权段内高重要度核心事实（如亲历秘密/关键结论）或本身已有相关度支撑的同段事实
            if (sal < 0.58 && dRel < 0.25) continue;
            companions.push({ fId, evId, sal, dRel, priority: sal * 0.65 + dRel * 0.35 });
        }
        companions.sort((a, b) => b.priority - a.priority || a.fId.localeCompare(b.fId));

        const boostedEvents = new Set();
        let boostedCount = 0;
        for (const comp of companions) {
            if (boostedCount >= 2) break;
            if (boostedEvents.has(comp.evId)) continue;
            boostedEvents.add(comp.evId);
            const cand = candidateMap.get(comp.fId);
            const rawBoost = 0.30 * epScore * rankDecay * (0.45 + 0.55 * comp.sal);
            // Codex #13 修复：补充事实的最终分绝不超过触发该段的直接查询锚点（anchorFactId）自身得分
            const maxAllowedBoost = Math.max(0, (anchorScore - 0.005) - (cand?.score || 0));
            const boost = Math.min(rawBoost, maxAllowedBoost);
            if (boost <= 0) continue;
            const prev = memberBoosts.get(comp.fId) || 0;
            if (boost > prev) memberBoosts.set(comp.fId, boost);
            boostedCount++;
        }
    }

    return { selectedEpisodes, memberBoosts, factEpisodeMeta };
}

/**
 * ⑥ 二阶认知推导（Theory of Mind）
 * 严格从现有认知边（<= currentMsgId）推导「当前角色 A 是否知道同场另一角色 B 也知道事实 f」。
 * 自动推导只用直接可见线索。显式主观判断优先，绝不把猜测提升为对方的实际权限。
 */
export function deriveSecondOrderAwareness({
    graph,
    resolvedNpc,
    selectedFacts = [],
    presentNpcs = null,
    currentMsgId = Infinity,
    maxAnnotations = 3
}) {
    if (!graph || !resolvedNpc || !Array.isArray(selectedFacts) || !selectedFacts.length) {
        return { byFactId: new Map(), totalAnnotated: 0 };
    }
    if (!Array.isArray(presentNpcs) || presentNpcs.length < 2) {
        return { byFactId: new Map(), totalAnnotated: 0 };
    }

    const resolvedPresent = [...new Set(
        presentNpcs.map(n => graph.resolveNpcId(n)).filter(n => n && !graph.findExcludedNpc?.(n))
    )];
    // 隔离守门：只有 A 本人就在当前场内，才允许针对眼前其他同场人物推导二阶认知
    if (!resolvedPresent.includes(resolvedNpc)) {
        return { byFactId: new Map(), totalAnnotated: 0 };
    }
    const others = resolvedPresent.filter(n => n !== resolvedNpc);
    if (!others.length) {
        return { byFactId: new Map(), totalAnnotated: 0 };
    }

    const maxMsg = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const aEdges = graph.knowledgeEdges.get(resolvedNpc);
    if (!aEdges) return { byFactId: new Map(), totalAnnotated: 0 };

    const byFactId = new Map();
    let totalAnnotated = 0;

    // 按相关性得分降序优先分配有限的标注配额（最多 maxAnnotations 条），避免提示词膨胀
    const prioritized = [...selectedFacts].sort((a, b) => (b.score || 0) - (a.score || 0));

    for (const item of prioritized) {
        const factId = item?.factId;
        if (!factId) continue;
        const fact = graph.facts.get(factId);
        const aEdge = graph.knowledgeAt ? graph.knowledgeAt(resolvedNpc, factId, maxMsg) : aEdges.get(factId);
        if (!fact || graph.isFactSourceDeleted?.(fact) || !aEdge || aEdge.forgotten || aEdge.confidence === 0) continue;
        const aLearned = Number.isFinite(aEdge.learnedAtMsg) ? aEdge.learnedAtMsg : (fact.messageId ?? 0);
        if (aLearned > maxMsg) continue;

        const ev = fact.eventId ? graph.events.get(fact.eventId) : null;
        const factFloor = Number.isFinite(fact.messageId) ? fact.messageId : aLearned;
        const floorPresence = graph.messagePresence?.get(factFloor);
        const evParticipants = Array.isArray(ev?.participants) ? ev.participants : [];

        const awareOthers = [];
        const explicit = new Set();
        for (const row of graph.beliefsFor?.(resolvedNpc, factId, maxMsg) || []) {
            if (!others.includes(row.targetNpcId)) continue;
            const npcName = graph.npcs.get(row.targetNpcId)?.name || row.targetNpcId;
            // Never include the evidence quote, target's account or their actual
            // authorization in this label. A conjecture may be completely wrong.
            const claim = {
                knows: `认为${npcName}已知道此事`,
                unaware: `以为${npcName}还不知情`,
                pretending: `怀疑${npcName}在装作不知`,
                unsure: `拿不准${npcName}是否知道此事`
            }[row.stance];
            if (!claim) continue;
            explicit.add(row.targetNpcId);
            awareOthers.push({
                npcId: row.targetNpcId, npcName, relation: 'belief', stance: row.stance, floor: row.observedAtMsg,
                label: `第${row.observedAtMsg}楼本人${claim}，仅属本人判断`
            });
        }
        for (const otherId of others) {
            if (explicit.has(otherId)) continue;
            const otherEdge = graph.knowledgeAt ? graph.knowledgeAt(otherId, factId, maxMsg)
                : graph.knowledgeEdges.get(otherId)?.get(factId);
            const bEdge = otherEdge?.forgotten || otherEdge?.confidence === 0 ? null : otherEdge;
            const otherName = graph.npcs.get(otherId)?.name || otherId;

            // 规则 1：A 告诉过 B（B 对 f 的边是 HEARSAY/RUMOR_FALSE 且 sourceNpc === A 且 <= currentMsgId）
            // Codex #2 (P1) 修复：若 B 收到的是删节/扭曲/虚假版本，绝不可标注为“B 也知道”共知措辞，避免把隐瞒细节误当共享知识
            if (bEdge) {
                const bLearned = Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : (fact.messageId ?? 0);
                if (bLearned <= maxMsg &&
                    (bEdge.sourceType === 'HEARSAY' || bEdge.sourceType === 'RUMOR_FALSE') &&
                    bEdge.sourceNpc === resolvedNpc) {
                    const aVisible = String(aEdge.distortedContent || fact.content || '').trim();
                    const bVisible = String(bEdge.distortedContent || fact.content || '').trim();
                    const isMatchingVersion = bEdge.sourceType !== 'RUMOR_FALSE' &&
                        (!bEdge.distortedContent || bVisible === aVisible);
                    if (isMatchingVersion) {
                        awareOthers.push({
                            npcId: otherId,
                            npcName: otherName,
                            relation: 'told_by_self',
                            floor: bLearned,
                            label: `${otherName}也知道：你告诉过${otherName}，第${bLearned}楼`
                        });
                    } else {
                        awareOthers.push({
                            npcId: otherId,
                            npcName: otherName,
                            relation: 'told_distorted_by_self',
                            floor: bLearned,
                            label: `你曾向${otherName}转述过删节或不同版本·非完整真相，第${bLearned}楼`
                        });
                    }
                    continue;
                }
            }

            // 规则 2：B 告诉过 A（A 对 f 的边是 HEARSAY/RUMOR_FALSE 且 sourceNpc === B）
            if ((aEdge.sourceType === 'HEARSAY' || aEdge.sourceType === 'RUMOR_FALSE') &&
                aEdge.sourceNpc === otherId) {
                awareOthers.push({
                    npcId: otherId,
                    npcName: otherName,
                    relation: 'told_by_other',
                    floor: aLearned,
                    label: aEdge.distortedContent || aEdge.sourceType === 'RUMOR_FALSE'
                        ? `第${aLearned}楼${otherName}向你说过这个版本，不代表对方掌握实情`
                        : `${otherName}也知道：${otherName}告诉过你，第${aLearned}楼`
                });
                continue;
            }

            // 规则 3：共同公开亲历（A、B 均在发生楼层亲历/目击，非扭曲、非秘密、非细微、无特殊能力要求、非推理结论）
            // Codex #4 修复：排除 fact.isSecret，避免暗中偷看/私密动作被误标为公开共知
            if (bEdge &&
                !aEdge.distortedContent && !bEdge.distortedContent &&
                !fact.isSecret && !fact.subtle && !fact.inferenceTarget &&
                (!Array.isArray(fact.requiresAbilities) || fact.requiresAbilities.length === 0) &&
                (aEdge.sourceType === 'ACTOR' || aEdge.sourceType === 'WITNESS') &&
                (bEdge.sourceType === 'ACTOR' || bEdge.sourceType === 'WITNESS')) {
                const bLearned = Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : (fact.messageId ?? 0);
                const bothAtOrigin = aLearned === factFloor && bLearned === factFloor && bLearned <= maxMsg;
                const bothInScene = (evParticipants.includes(resolvedNpc) && evParticipants.includes(otherId)) ||
                    Boolean(floorPresence?.has(resolvedNpc) && floorPresence?.has(otherId));
                if (bothAtOrigin && bothInScene) {
                    awareOthers.push({
                        npcId: otherId,
                        npcName: otherName,
                        relation: 'co_present',
                        floor: factFloor,
                        label: `${otherName}也知道：你们都在场，第${factFloor}楼`
                    });
                }
            }
        }

        if (awareOthers.length > 0) {
            // 始终把完整结构化 secondOrderAware 挂到结果供逻辑检查，但控制注入文本配额 <= maxAnnotations
            const injectThis = totalAnnotated < maxAnnotations;
            byFactId.set(factId, { entries: awareOthers, inject: injectThis });
            if (injectThis) totalAnnotated++;
        }
    }

    return { byFactId, totalAnnotated };
}
