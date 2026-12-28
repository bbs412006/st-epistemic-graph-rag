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
import { GENERIC_EXPANSION_STOPWORDS, CHITCHAT_STOPWORDS, computeHubDamp } from './recall_terms.js';
export { CHITCHAT_STOPWORDS, computeHubDamp };

export const DEFAULT_RECALL_V2_OPTIONS = Object.freeze({
    queryExpansion: true,
    mmr: true,
    strength: true,
    salience: true,
    episodes: true,
    episodeHeaders: true,
    theoryOfMind: true,
    reunionAnchor: true,
    rrfFusion: false,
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

export const IMPORTANCE_SALIENCE_DELTA = Object.freeze({
    milestone: 0.45,
    high: 0.22,
    normal: 0,
    low: -0.22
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
const TEMPORAL_RETROSPECTIVE_PATTERN = /最早|当初|当年|始末|演变|来龙去脉|回溯|追溯|对比|从头|前因后果|前后.{0,4}(?:经过|始末|变化)|后来(?:怎么|怎样|如何)|经历.{0,4}(?:转移|变化|演变)|最初|一开始/i;

// P1 #6: 10 个跨题材基础概念槽（纯本地正则匹配，零 LLM 成本，严格仅读取当前角色可见文本）
export const BASE_CONCEPT_SLOTS = Object.freeze([
    {
        id: 'injury_medical',
        label: '伤病救治',
        re: /受伤|伤口|流血|出血|包扎|止血|诊所|药箱|医官|药师|解药|中毒|剧毒|昏迷|发烧|高烧|疼|痛|伤疤|治疗|诊治|抢救|急救|医院|病重|药剂|骨折|晕倒|愈合|虚弱|痊愈|外伤|内伤|伤势|药盒/i
    },
    {
        id: 'conflict_combat',
        label: '冲突战斗',
        re: /打斗|交手|厮杀|冲突|袭击|伏击|枪声|拔刀|搏斗|决裂|争吵|对峙|追杀|围攻|暗算|防卫|武器|开火|击倒|血战|火拼|剑拔弩张|威胁|胁迫|殴打|抓捕|追捕|反抗|激战|动武/i
    },
    {
        id: 'betrayal_suspicion',
        label: '背叛猜忌',
        re: /背叛|内鬼|叛徒|卧底|出卖|猜忌|怀疑|陷阱|圈套|栽赃|诬陷|假扮|伪装|两面派|泄密|勾结|反水|试探|起疑|不对劲|阴谋|幕后黑手|串通|欺骗|撒谎|谎言|破绽/i
    },
    {
        id: 'trade_promise',
        label: '交易承诺',
        re: /交易|约定|承诺|答应|保证|密约|契约|签下|协议|报酬|欠债|条件|交换|交付|保管|委托|托付|发誓|立誓|担保|酬劳|租约|账簿|对账|买主|接头|买卖|酬金|定金|守约|违约/i
    },
    {
        id: 'investigation_clue',
        label: '探索线索',
        re: /线索|调查|排查|勘查|查封|暗格|夹层|密道|证据|证物|痕迹|印鉴|密码|密信|暗号|破译|追踪|潜入|搜查|查出|对账凭证|封条|残片|地窖图|侦查|取证|线索链|脚印|指纹/i
    },
    {
        id: 'supply_resource',
        label: '资源补给',
        re: /补给|干粮|粮食|水源|煤油|弹药|资金|盘缠|物资|库存|储备|货舱|货单|木材|提灯|行囊|装备|紧缺|筹集|清点|粮草|药品|军火|财物|银钱|存款/i
    },
    {
        id: 'relationship_emotion',
        label: '关系情感',
        re: /喜欢|爱慕|告白|表白|拥抱|亲吻|牵手|吃醋|误会|道歉|原谅|信任|依赖|关心|安慰|心疼|重逢|分别|告别|羁绊|亲人|搭档|红绳|定情|婚约|愧疚|思念|发怒|崩溃|哭泣/i
    },
    {
        id: 'faction_org',
        label: '组织势力',
        re: /组织|势力|帮派|商会|修道院|衙门|警署|协会|家族|长老|院长|头目|管事|副官|船长|走私|据点|堂口|分部|派系|调令|通行证|盟友|阵营|高层|委员会|公会/i
    },
    {
        id: 'life_death_turn',
        label: '生死转折',
        re: /死亡|去世|身亡|临终|遗言|丧命|救命|活下来|失踪|生死|殉职|遇害|凶手|谋杀|葬礼|墓碑|绝境|逃生|转折|自杀|遇险|灭口|幸存|牺牲/i
    },
    {
        id: 'secret_truth',
        label: '秘密真相',
        re: /秘密|真相|隐瞒|藏匿|暗室|伪造|幕后|绝密|密件|销毁|副本|偷听|偷看|不可告人|私下|悄悄|底细|真实身份|隐情|真相大白|封存|掩盖|假象|实情/i
    }
]);

export function detectTemporalRetrospectiveQuery(queryText) {
    if (typeof queryText !== 'string' || !queryText.trim()) return false;
    return TEMPORAL_RETROSPECTIVE_PATTERN.test(queryText);
}

export function extractConceptSlots(text) {
    const hits = new Set();
    if (typeof text !== 'string' || !text.trim()) return hits;
    for (const slot of BASE_CONCEPT_SLOTS) {
        if (slot.re.test(text)) hits.add(slot.id);
    }
    return hits;
}

const CHITCHAT_SINGLE_CHAR_STOPWORDS = new Set([
    '我', '你', '您', '他', '她', '它', '们', '这', '那', '的', '地', '得', '了',
    '一', '会', '儿', '没', '有', '不', '也', '很', '太', '真', '挺', '蛮', '算',
    '就', '才', '都', '还', '又', '把', '被', '让', '给', '跟', '和', '与', '在',
    '行', '先', '慢', '点', '走', '嗯', '好', '对', '是', '啊', '吧', '呢', '哦', '噢',
    '哈', '呵', '嘿', '嘻', '谢', '早', '晚', '再', '见', '笑', '吗', '呀', '哇',
    '啦', '咯', '嘛', '呗', '呐', '唔', '呃', '额', '诶', '哎', '唉', '喂', '嗨', '乖',
    '棒', '赞', '稳', '妥', '成', '中'
]);

const SINGLE_CJK_RE = /^[\u4e00-\u9fff]$/;
const PURE_PUNCT_RE = /^[\s\p{P}\p{S}]+$/u;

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
    const selfNames = buildSelfNameSet(graph, resolvedNpc);
    const rarity = (term) => Math.log((1 + (visible?.size || 0)) / (byTerm?.get(term)?.length || 1));

    const segs = queryContext?.querySegments && typeof queryContext.querySegments === 'object'
        ? queryContext.querySegments
        : null;
    const rawCurrentText = typeof segs?.currentText === 'string' && segs.currentText.trim()
        ? segs.currentText.trim()
        : '';
    const rawRecentTexts = Array.isArray(segs?.recentTexts)
        ? segs.recentTexts.filter(t => typeof t === 'string' && t.trim())
        : [];
    const effectiveTurnContext = rawCurrentText
        ? { ...(queryContext || {}), turnText: queryContext?.turnText ?? rawCurrentText }
        : queryContext;

    const signals = (enabled && visible && visible.size > 0)
        ? turnSignals({ graph, resolvedNpc, queryText, queryContext: effectiveTurnContext, baseQueryTerms,
            selfNames, visible, byTerm, supersededIds, currentMsgId })
        : { isAnaphora: detectAnaphoraQuery(rawCurrentText || queryText), turnBoost: new Map(), referenceBoost: new Map(), turnInput: rawCurrentText, priorRaw: '' };
    const { isAnaphora, focusText, turnInput, priorRaw } = signals;

    const primaryText = rawCurrentText || String(turnInput || queryText || '').trim();
    const primaryLower = primaryText.toLowerCase();
    const isTemporalRetrospective = detectTemporalRetrospectiveQuery(primaryText) || (!rawCurrentText && detectTemporalRetrospectiveQuery(queryText));
    const queryConcepts = extractConceptSlots(primaryText);

    // 收集当前轮词项（供闲聊判定、当前轮学习触发词校验与分轮加权共用）
    const currentTerms = new Set();
    if (primaryText && (rawCurrentText || priorRaw) && typeof tokenizeFn === 'function') {
        for (const t of tokenizeFn(primaryLower, dictionary)) currentTerms.add(t);
        if (baseQueryTerms) {
            for (const t of baseQueryTerms) {
                if (t && containsLabel(primaryLower, t)) currentTerms.add(t);
            }
        }
    } else if (baseQueryTerms) {
        for (const t of baseQueryTerms) currentTerms.add(t);
    }

    const isFillerTerm = (t) => {
        if (!t || PURE_PUNCT_RE.test(t) || selfNames.has(t) || CHITCHAT_STOPWORDS.has(t) || GENERIC_EXPANSION_STOPWORDS.has(t)) {
            return true;
        }
        if (t.length < 2) {
            // Codex #3 修复：保留有实质含义的单字中文名词/动词（如「钱呢？」中的「钱」），仅过滤寒暄/语气单字
            return !SINGLE_CJK_RE.test(t) || CHITCHAT_SINGLE_CHAR_STOPWORDS.has(t);
        }
        return false;
    };

    // 1) 同场在场角色与房间内上下文别名映射：仅当当前角色本人在当前场景中时才可见，绝不跨场景窥探他人行踪
    const presentOtherIds = new Set();
    const presentOtherTerms = new Set();
    const rawPresent = Array.isArray(queryContext?.presentNpcs) ? queryContext.presentNpcs : null;
    if (rawPresent && rawPresent.length > 0) {
        const resolvedPresent = rawPresent
            .map(n => graph?.resolveNpcId?.(n) || (typeof n === 'string' ? n.trim() : ''))
            .filter(Boolean);
        if (resolvedPresent.includes(resolvedNpc)) {
            for (const pid of resolvedPresent) {
                if (pid === resolvedNpc) continue;
                presentOtherIds.add(pid);
                const pLow = pid.toLowerCase();
                if (!selfNames.has(pLow)) presentOtherTerms.add(pLow);
                const pObj = graph?.npcs?.get(pid);
                if (typeof pObj?.name === 'string' && pObj.name.trim() && !selfNames.has(pObj.name.trim().toLowerCase())) {
                    presentOtherTerms.add(pObj.name.trim().toLowerCase());
                }
            }
        }
    }

    const contextualOwnersInRoom = new Map(); // lowerAlias -> Set<npcId>
    if (presentOtherIds.size > 0 && typeof graph?.getContextualAliasesForNpc === 'function') {
        for (const pid of presentOtherIds) {
            for (const ca of graph.getContextualAliasesForNpc(pid)) {
                const key = ca.trim().toLowerCase();
                if (!key) continue;
                if (!contextualOwnersInRoom.has(key)) contextualOwnersInRoom.set(key, new Set());
                contextualOwnersInRoom.get(key).add(pid);
            }
        }
    }

    // 评估本轮输入本身是否有直接有效信号（命中可见实词/单字实词/专名/同场消歧别名/指代）
    let hasDirectVisibleHit = false;
    let nonFillerTokenCount = 0;
    for (const t of currentTerms) {
        if (!t || PURE_PUNCT_RE.test(t)) continue;
        if (!isFillerTerm(t)) nonFillerTokenCount++;
        const df = byTerm?.get(t)?.length || 0;
        if (df > 0 && !selfNames.has(t) && !CHITCHAT_STOPWORDS.has(t)) {
            const r = rarity(t);
            const isSubstantiveSingle = SINGLE_CJK_RE.test(t) && !CHITCHAT_SINGLE_CHAR_STOPWORDS.has(t);
            if ((!GENERIC_EXPANSION_STOPWORDS.has(t) || r >= 2.5) && (t.length >= 2 || isSubstantiveSingle)) {
                hasDirectVisibleHit = true;
            }
        }
    }

    let hasDirectNpcMention = false;
    if (graph?.npcs?.size && primaryLower) {
        for (const [npcId, npcObj] of graph.npcs) {
            const idLow = String(npcId || '').trim().toLowerCase();
            if (!idLow || selfNames.has(idLow)) continue;
            if (idLow.length >= 2 && containsLabel(primaryLower, idLow)) { hasDirectNpcMention = true; break; }
            const nameLow = typeof npcObj?.name === 'string' ? npcObj.name.trim().toLowerCase() : '';
            if (nameLow.length >= 2 && !selfNames.has(nameLow) && containsLabel(primaryLower, nameLow)) { hasDirectNpcMention = true; break; }
            const uniqueAliases = typeof graph.getUniqueAliasesForNpc === 'function'
                ? graph.getUniqueAliasesForNpc(npcId)
                : (Array.isArray(npcObj?.aliases) ? npcObj.aliases : []);
            if (uniqueAliases.some(a => {
                const low = String(a || '').trim().toLowerCase();
                return low.length >= 2 && !selfNames.has(low) && containsLabel(primaryLower, low);
            })) {
                hasDirectNpcMention = true;
                break;
            }
        }
        if (!hasDirectNpcMention && contextualOwnersInRoom.size > 0) {
            for (const [aliasKey, owners] of contextualOwnersInRoom) {
                if (owners.size === 1 && (currentTerms.has(aliasKey) || containsLabel(primaryLower, aliasKey))) {
                    hasDirectNpcMention = true;
                    break;
                }
            }
        }
    }

    const hasDirectSignal = hasDirectVisibleHit || hasDirectNpcMention || isAnaphora || isTemporalRetrospective || queryConcepts.size > 0 || Boolean(focusText) || Boolean(signals.referenceBoost?.size);
    const isPureAnaphora = isAnaphora && !hasDirectVisibleHit && !hasDirectNpcMention && !focusText;
    // Codex #3 修复：硬性闲聊拦截严格限定为纯寒暄（无任何实质内容词 nonFillerTokenCount === 0）
    const isChitchat = Boolean(
        primaryText &&
        !hasDirectSignal &&
        nonFillerTokenCount === 0 &&
        primaryText.length <= 36
    );

    const weightedTerms = new Map();
    if (rawCurrentText && rawRecentTexts.length > 0 && typeof tokenizeFn === 'function') {
        for (const t of currentTerms) weightedTerms.set(t, focusText ? 1.35 : 1.0);
        const recentScale = hasDirectSignal ? 1.0 : 0.20;
        const baseTurnWeights = isPureAnaphora
            ? (rawRecentTexts.length === 1 ? [0.78] : [0.48, 0.78])
            : (rawRecentTexts.length === 1 ? [0.45] : [0.25, 0.45]);
        const recentSlice = rawRecentTexts.slice(-2);
        for (let idx = 0; idx < recentSlice.length; idx++) {
            const rText = recentSlice[idx];
            const len = Math.max(1, rText.length);
            const lenDecay = Math.max(0.15, Math.min(1, Math.sqrt(60 / Math.max(60, len))));
            const baseW = baseTurnWeights[idx] ?? 0.35;
            const turnW = baseW * recentScale * lenDecay;
            if (turnW < 0.015) continue;
            const rTerms = tokenizeFn(rText.toLowerCase(), dictionary);
            for (const rt of rTerms) {
                const prev = weightedTerms.get(rt) || 0;
                if (turnW > prev) weightedTerms.set(rt, turnW);
            }
        }
    } else {
        for (const t of baseQueryTerms) {
            weightedTerms.set(t, 1.0);
        }
        if (focusText) {
            const lower = focusText.toLowerCase();
            for (const t of baseQueryTerms) weightedTerms.set(t, containsLabel(lower, t) ? 1.35 : 0.22);
        } else if (turnInput && priorRaw && priorRaw.length > Math.max(120, turnInput.length * 1.5)) {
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
    }

    if (!enabled || !visible || visible.size === 0) {
        return {
            ...signals,
            isAnaphora,
            isTemporalRetrospective,
            queryConcepts,
            isChitchat,
            hasDirectSignal,
            currentTerms,
            weightedTerms,
            expandedTerms: [],
            vectorQueryText: (primaryText && isChitchat) ? primaryText : queryText
        };
    }

    // Codex #6 修复：纯闲聊轮的向量查询文本严格只看当前轮，不拼接上一轮故事文本防止被旧话题带高相似度
    const baseVectorQuery = (primaryText && isChitchat)
        ? primaryText
        : buildFocusedVectorQuery(queryText, focusText, turnInput || rawCurrentText, priorRaw);
    const maxMsgId = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;

    // 0) 聚焦交互角色实体加权：
    // - 唯一真名/唯一专属别名可全局匹配并加权（含别名 -> 规范名映射）；
    // - 泛称/冲突共享别名（如「大叔」「老板」）仅在当前同场人员 presentOtherIds 中唯一锁定 1 人时消歧，绝不给不在场角色加权！
    const queryLower = String(focusText || rawCurrentText || queryText || '').toLowerCase();
    const explicitFocusSet = new Set(
        (Array.isArray(queryContext?.focusNpcs) ? queryContext.focusNpcs : [])
            .map(n => graph?.resolveNpcId?.(n) || (typeof n === 'string' ? n.trim() : ''))
            .filter(Boolean)
    );
    if (graph?.npcs?.size && (queryLower || explicitFocusSet.size)) {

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
    const addCandidateTerm = (rawTerm, score, weight, { skipHubDamp = false } = {}) => {
        if (typeof rawTerm !== 'string') return;
        const t = rawTerm.trim().toLowerCase();
        if (t.length < 2) return;
        if (weightedTerms.has(t) || selfNames.has(t) || GENERIC_EXPANSION_STOPWORDS.has(t) || CHITCHAT_STOPWORDS.has(t)) return;
        // 必须是当前角色可见子图里真实出现过的词项，避免引入无效噪音
        const df = byTerm.get(t)?.length || 0;
        if (df === 0) return;
        // P1 #9: 用平滑 Hub 抑制曲线替代硬阈值截断，仅淘汰极端泛词 (>65%)；当前在场同伴名豁免 Hub 衰减
        if (!skipHubDamp && visible.size >= 12 && df > visible.size * 0.65) return;
        const damp = skipHubDamp ? 1 : computeHubDamp(df, visible.size);
        const dampedScore = score * damp;
        const dampedWeight = Math.max(0.08, weight * Math.max(0.35, damp));
        const prev = expansionPool.get(t);
        if (!prev) {
            expansionPool.set(t, { score: dampedScore, weight: dampedWeight });
        } else {
            prev.score += dampedScore;
            if (dampedWeight > prev.weight) prev.weight = dampedWeight;
        }
    };

    // 精确查询（已有强直接锚点）或闲聊时，仅加入极轻权重的同场人物作为 tie-breaker，不再注入无关剧情线词冲淡精确命中
    if (!strongExpansion) {
        if (!isChitchat) {
            for (const pTerm of presentOtherTerms) {
                addCandidateTerm(pTerm, rarity(pTerm), 0.12, { skipHubDamp: true });
            }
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
            isTemporalRetrospective,
            queryConcepts,
            isChitchat,
            hasDirectSignal,
            currentTerms,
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
        addCandidateTerm(pTerm, rarity(pTerm) * 2.2, presenceBaseWeight, { skipHubDamp: true });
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
        .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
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
        isTemporalRetrospective,
        queryConcepts,
        isChitchat,
        hasDirectSignal,
        currentTerms,
        strongExpansion: true,
        hasStrongDirectAnchor,
        weightedTerms,
        expandedWeights,
        expandedTerms,
        vectorQueryText
    };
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

    // P2 #11: 事实级四档重要度修正（严格受 !isDistorted 隔离约束，绝不从失真传闻背后的真相透漏重要度）
    if (!isDistorted && typeof fact?.importance === 'string' && Object.prototype.hasOwnProperty.call(IMPORTANCE_SALIENCE_DELTA, fact.importance)) {
        raw += IMPORTANCE_SALIENCE_DELTA[fact.importance];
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
export { computeNarrativeArcPRF, computeRrfScores, selectWithMMR } from './recall_ranking.js';
export { buildNpcEpisodes, scoreNpcEpisodes } from './recall_episodes.js';
export { deriveSecondOrderAwareness } from './recall_awareness.js';
