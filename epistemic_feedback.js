import { pendingCommitment } from './commitment_history.js';
import { commitmentTimeStage } from './commitment_time.js';

/**
 * v1.0 Phase 2 纯函数辅助模块：
 * 1. 角色知情的承诺/伏笔主动唤醒匹配（时间/地点/立约人/物品触发，严格遵守知情白名单）
 * 2. 单向主观关系（A -> B）筛选与紧凑格式化
 * 3. AI 裁判反馈触发词提炼（用于漏召回闭环补词）
 */

const FEEDBACK_STOPWORDS = new Set([
    '我们', '你们', '他们', '她们', '自己', '这里', '那里', '什么', '怎么', '为什么', '哪里', '哪个',
    '时候', '现在', '刚才', '今天', '昨天', '明天', '已经', '还是', '可以', '不能', '没有', '不是',
    '知道', '记得', '听说', '看到', '觉得', '认为', '真的', '到底', '一下', '那个', '这个', '事情',
    '东西', '地方', '关于', '之前', '以后', '然后', '但是', '因为', '所以', '如果', '虽然', '就是',
    '一个', '一些', '这种', '那种', '这样', '那样', '突然', '慢慢', '轻轻', '微微', '似乎', '好像'
]);

const wordSeg = new Intl.Segmenter('zh', { granularity: 'word' });

function toLowerSet(selfNames) {
    if (selfNames instanceof Set) {
        return new Set([...selfNames].map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
    }
    return new Set((Array.isArray(selfNames) ? selfNames : []).map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
}

export function sanitizeFeedbackTerms(rawTerms = [], existingText = '', selfNames = new Set(), maxTerms = 4, { skipExisting = true } = {}) {
    if (!Array.isArray(rawTerms) || !rawTerms.length) return [];
    const selfSet = toLowerSet(selfNames);
    const existingLower = String(existingText || '').toLowerCase();
    const out = [];
    const seen = new Set();
    for (const raw of rawTerms) {
        if (typeof raw !== 'string') continue;
        const cleaned = raw.trim()
            .replace(/^[「」『』“”"'《》【】\[\]()（）]+|[「」『』“”"'《》【】\[\]()（）]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (cleaned.length < 2 || cleaned.length > 12) continue;
        if (/[{}:;\\/<>\n\r\t]/.test(cleaned) || /^[\d\s.,!?;:，。！？；：\-_+=~·…]+$/.test(cleaned)) continue;
        const low = cleaned.toLowerCase();
        if (FEEDBACK_STOPWORDS.has(low) || selfSet.has(low)) continue;
        if (skipExisting && existingLower && existingLower.includes(low)) continue;
        if (seen.has(low)) continue;
        seen.add(low);
        out.push(cleaned);
        if (out.length >= maxTerms) break;
    }
    return out;
}

export function extractFeedbackTriggerTerms(queryText = '', existingText = '', selfNames = new Set(), maxTerms = 4, queryStart = null) {
    const raw = String(queryText || '').trim();
    if (!raw) return [];
    const selfSet = toLowerSet(selfNames);
    const existingLower = String(existingText || '').toLowerCase();
    const scan = (text, limit, out, seen) => {
        for (const part of wordSeg.segment(text.toLowerCase())) {
            if (!part.isWordLike) continue;
            const seg = part.segment.trim();
            if (seg.length < 2 || seg.length > 10) continue;
            if (/^\d+$/.test(seg)) continue;
            if (FEEDBACK_STOPWORDS.has(seg)) continue;
            if (selfSet.has(seg)) continue;
            if (existingLower.includes(seg)) continue;
            if (seen.has(seg)) continue;
            seen.add(seg);
            out.push(seg);
            if (out.length >= limit) break;
        }
    };
    const out = [];
    const seen = new Set();
    const hasScopedStart = Number.isInteger(queryStart) && queryStart > 0 && queryStart < raw.length;
    if (hasScopedStart) {
        scan(raw.slice(queryStart), maxTerms, out, seen);
        if (out.length > 0) return out;
    }
    scan(raw, maxTerms, out, seen);
    return out;
}

function collectProbeTokens(text, selfSet) {
    const tokens = new Set();
    if (!text) return tokens;
    for (const part of wordSeg.segment(String(text).toLowerCase())) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || seg.length > 12 || /^\d+$/.test(seg)) continue;
        if (FEEDBACK_STOPWORDS.has(seg) || selfSet.has(seg)) continue;
        tokens.add(seg);
    }
    return tokens;
}

/**
 * 回复后本地回扫（Post-Reply Retro-Probe）：
 * 在绝对遵守角色知情隔离与楼层边界的前提下，用「当前轮查询 + 实际回复正文」
 * 扫描主召回 Top-K 与原落选 Top-10 之外的深层已知记忆，捞出最多 maxResults 条
 * 疑似漏召回候选供裁判模型审阅（零额外接口开销）。
 */
export function probeRetroMissedCandidates(graph, entry = {}, replyText = '', { maxResults = 5 } = {}) {
    if (!graph?.knowledgeEdges || !graph?.facts || !entry) return [];
    const reply = String(replyText || entry.replyFull || entry.replyExcerpt || '').trim();
    const queryRaw = String(entry.queryText || '');
    const currentQuery = (Number.isInteger(entry.queryStart) && entry.queryStart >= 0 && entry.queryStart < queryRaw.length)
        ? queryRaw.slice(entry.queryStart)
        : queryRaw;
    if (!reply && !currentQuery.trim()) return [];
    const clippedReply = reply.length > 3600 ? `${reply.slice(0, 2400)}\n${reply.slice(-1200)}` : reply;
    const probeText = `${currentQuery}\n${clippedReply}`.trim();
    const probeLower = probeText.toLowerCase();
    if (!probeLower) return [];

    const floor = Number.isInteger(entry.retrievalMsgId)
        ? entry.retrievalMsgId
        : (Number.isInteger(entry.floor) ? entry.floor : Infinity);

    const targetNpcs = [];
    const seenNpcs = new Set();
    const pushNpc = (raw) => {
        const resolved = typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(raw) : String(raw || '').trim();
        if (resolved && graph.knowledgeEdges.has(resolved) && !seenNpcs.has(resolved)) {
            seenNpcs.add(resolved);
            targetNpcs.push(resolved);
        }
    };
    if (entry.isSceneMode && Array.isArray(entry.sceneNpcs) && entry.sceneNpcs.length) {
        for (const n of entry.sceneNpcs) pushNpc(n);
    } else if (entry.speaker) {
        pushNpc(entry.speaker);
    }
    if (!targetNpcs.length) return [];

    const alreadyShown = new Set();
    const markShown = (it) => {
        if (!it?.factId) return;
        const npc = it.npcId || (!entry.isSceneMode ? targetNpcs[0] : '');
        if (npc) alreadyShown.add(`${npc}::${it.factId}`);
        if (Array.isArray(it.sharedNpcs)) {
            for (const sn of it.sharedNpcs) alreadyShown.add(`${sn}::${it.factId}`);
        }
    };
    for (const it of (Array.isArray(entry.items) ? entry.items : [])) markShown(it);
    for (const it of (Array.isArray(entry.historicalItems) ? entry.historicalItems : [])) markShown(it);
    for (const it of (Array.isArray(entry.runnerUpCandidates) ? entry.runnerUpCandidates : [])) {
        if (!it?.retroProbed) markShown(it);
    }

    const candidates = [];
    for (const npcId of targetNpcs) {
        const edges = graph.knowledgeEdges.get(npcId);
        if (!edges || !edges.size) continue;
        const npcObj = graph.npcs?.get?.(npcId);
        const selfNames = new Set([npcId, npcObj?.name, ...(Array.isArray(npcObj?.aliases) ? npcObj.aliases : [])]
            .map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
        const probeTokens = collectProbeTokens(probeText, selfNames);
        if (!probeTokens.size) continue;

        for (const [factId] of edges) {
            if (alreadyShown.has(`${npcId}::${factId}`)) continue;
            const fact = graph.facts.get(factId);
            if (!fact || fact.compacted || fact.messageId > floor) continue;
            if (typeof graph.isFactSourceDeleted === 'function' && graph.isFactSourceDeleted(fact)) continue;
            if (Array.isArray(fact.authorRevoked) && fact.authorRevoked.includes(npcId)) continue;
            const edge = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(npcId, factId, floor)
                : edges.get(factId);
            if (!edge || edge.forgotten || edge.mergedInto || (edge.leakFlag && (!edge.leakFlag.status || edge.leakFlag.status === 'quarantined')) ||
                (Number.isInteger(edge.learnedAtMsg) && edge.learnedAtMsg > floor)) continue;

            // Skip facts already superseded in this NPC's own mind as of floor
            if (fact.supersededBy) {
                const supEdge = typeof graph._evidenceAt === 'function'
                    ? graph._evidenceAt(npcId, fact.supersededBy, floor)
                    : edges.get(fact.supersededBy);
                if (supEdge && !supEdge.forgotten) continue;
            }

            const visibleText = String(edge.distortedContent || fact.content || '').trim();
            if (!visibleText) continue;

            let matchScore = 0;
            let strongHits = 0;
            if (!edge.distortedContent) {
                const ents = new Set([...(Array.isArray(fact.focalEntities) ? fact.focalEntities : []), ...(Array.isArray(fact.entities) ? fact.entities : [])]);
                for (const ent of ents) {
                    const cleanEnt = String(ent || '').trim().toLowerCase();
                    if (cleanEnt.length < 2 || selfNames.has(cleanEnt) || FEEDBACK_STOPWORDS.has(cleanEnt)) continue;
                    if (probeLower.includes(cleanEnt)) {
                        matchScore += 2.2;
                        strongHits++;
                    }
                }
                for (const kw of (Array.isArray(fact.keywords) ? fact.keywords : [])) {
                    const cleanKw = String(kw || '').trim().toLowerCase();
                    if (cleanKw.length < 2 || selfNames.has(cleanKw) || FEEDBACK_STOPWORDS.has(cleanKw)) continue;
                    if (probeLower.includes(cleanKw)) {
                        matchScore += 1.4;
                        strongHits++;
                    }
                }
            }
            if (Array.isArray(edge.learnedTriggers)) {
                for (const lt of edge.learnedTriggers) {
                    const cleanLt = String(lt || '').trim().toLowerCase();
                    if (cleanLt.length >= 2 && probeLower.includes(cleanLt)) {
                        matchScore += 2.0;
                        strongHits++;
                    }
                }
            }
            const factTokens = collectProbeTokens(visibleText, selfNames);
            let tokenHits = 0;
            for (const tok of factTokens) {
                if (probeTokens.has(tok)) {
                    tokenHits++;
                    matchScore += 1.0;
                    if (tokenHits >= 4) break;
                }
            }
            if (matchScore < 2.2 || (strongHits === 0 && tokenHits < 2)) continue;
            candidates.push({
                factId: fact.id,
                shortId: fact.shortId || fact.id,
                npcId,
                messageId: Number.isFinite(Number(fact.messageId)) ? Number(fact.messageId) : 0,
                learnedAtMsg: Number.isFinite(Number(edge.learnedAtMsg)) ? Number(edge.learnedAtMsg) : 0,
                effectiveText: visibleText.length > 220 ? visibleText.slice(0, 219) + '…' : visibleText,
                sourceType: edge.sourceType || '',
                score: Math.round(Math.min(0.99, matchScore / 8) * 1000) / 1000,
                retroProbed: true,
                _rawMatch: matchScore
            });
        }
    }

    candidates.sort((a, b) => (b._rawMatch - a._rawMatch) || (b.messageId - a.messageId));
    return candidates.slice(0, Math.max(0, maxResults)).map(({ _rawMatch, ...rest }) => rest);
}

/**
 * 智能按需自动评分判定（autoJudgeMode === 'smart'）：
 * 本地 0 成本分流，只在冷启动、精排回退、深层疑似漏召回、低召回利用率或定期抽检时触发裁判模型。
 */
export function shouldTriggerSmartAutoJudge(entry = {}, replyText = '', { turnsSinceLastRated = 0, retroCandidates = [], ratedCount = 0 } = {}) {
    if (ratedCount < 3) {
        return { shouldJudge: true, reason: '冷启动校准' };
    }
    const rerankStatus = String(entry.stats?.rerankStatus || entry.stats?.rerankState || '').toLowerCase();
    if (entry.stats?.rerankFallback || entry.stats?.rerankTimeout || /timeout|fail|error|fallback/.test(rerankStatus)) {
        return { shouldJudge: true, reason: '精排超时回退' };
    }
    if (Array.isArray(retroCandidates) && retroCandidates.some(c => Number(c?.score) >= 0.38)) {
        return { shouldJudge: true, reason: '疑似漏召回深层记忆' };
    }
    const emitted = (Array.isArray(entry.items) ? entry.items : []).filter(it => it?.emitted);
    if (emitted.length >= 3 && replyText) {
        const replyLower = String(replyText).toLowerCase();
        const selfSet = toLowerSet([entry.speaker, ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : [])]);
        const replyTokens = collectProbeTokens(replyLower, selfSet);
        let utilized = 0;
        for (const it of emitted) {
            const toks = collectProbeTokens(it.effectiveText || '', selfSet);
            let overlap = 0;
            for (const t of toks) {
                if (replyTokens.has(t)) {
                    overlap++;
                    if (overlap >= 2) break;
                }
            }
            if (overlap >= 2) utilized++;
        }
        if (utilized === 0) {
            return { shouldJudge: true, reason: '召回利用率偏低' };
        }
    }
    if (turnsSinceLastRated >= 5) {
        return { shouldJudge: true, reason: '定期抽检' };
    }
    return { shouldJudge: false, reason: '本轮召回平稳，智能跳过' };
}

const timeSignals = {
    near: [3, '约定时间临近'],
    due: [5, '已到约定时间'],
    late: [2, '约定时间已过，履行情况待核实']
};
const clean = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const notAnEvent = /[?？]|尚未|未曾|没有|还没|并未|未能|没能|不曾|不在|不是|不会|不要|别去|不去|别到|未到|没到|无法|不能|如果|假如|倘若|万一|要是|听说|据说|假装|准备|希望|打算|计划|想象|梦见|可能|或许|想去|等到|将要|明天|后天|相约|提议|见面吧|会合吧/;
const clauses = text => text.split(/[，,。！!；;\n]/).filter(s => s && !notAnEvent.test(s));
const conditionText = value => clean(value).replace(/^(?:等到|待到|等|待)/, '').replace(/(?:以后|之后|的时候|后|时)$/, '')
    .replace(/(?:已经|终于|顺利|已|了|的)/g, '')
    .replace(/伤(?:势|口)?(?:完全)?(?:痊愈|康复|复原|愈合|愈|好(?!转))/g, '伤好');

// Normalize once per character, even if many commitments share a prerequisite.
// An offer, question or promise cannot be evidence of its own prerequisite.
function conditionEvidence(facts) {
    if (!Array.isArray(facts)) return '';
    const parts = [];
    for (const f of facts) {
        for (const part of clauses(clean(f))) {
            if (!/没|未|不|如若|答应|约定|约好|承诺|说好|(?:等|待).{0,24}后|再说|的话|之前|一旦|才能|好转/.test(part)) {
                parts.push(conditionText(part));
            }
        }
    }
    return parts.join('\n');
}

function partyMatch(cmt, resolvedNpc, present, scene, query, activePersonaId, personaNames) {
    let mentioned = false;
    for (const raw of Array.isArray(cmt.withNpcs) ? cmt.withNpcs : []) {
        const person = typeof raw === 'string' ? raw.trim() : '';
        if (!person || person === resolvedNpc) continue;
        const isPersona = Boolean(activePersonaId && person === activePersonaId);
        if (!isPersona && person.startsWith('@user:')) continue;
        const labels = isPersona ? [...new Set([person, ...(Array.isArray(personaNames) ? personaNames : []), '主角', '玩家'])] : [person];
        const displayName = isPersona ? (personaNames?.[0] || person) : person;
        for (const label of labels) {
            const name = clean(label);
            if (!name) continue;
            const pos = query.indexOf(name);
            if (pos >= 0) {
                mentioned = true;
                if (/^(?:仍然|已经|还|早已)?(?:离开|不在|缺席|走了|在外地|没来|没到|未到)/.test(query.slice(pos + name.length))) continue;
            }
            if (present.has(person) || present.has(label) || scene.some(part => {
                const at = part.indexOf(name);
                if (at < 0 || /缺席|已离开|没来|没到|未到|未出现|还在外地/.test(part)) return false;
                return /^(?:刚刚?|已经|又|终于)?(?:来访|到场|现身|出现|走进|进来|来了|回来了|到了)/.test(part.slice(at + name.length)) ||
                    /(?:见到|碰到|遇到|遇见|碰见|见到了|遇见了)$/.test(part.slice(0, at));
            })) return { name: displayName, mentioned };
        }
    }
    return { name: '', mentioned };
}

// Inputs are taken from the selected branch and the NPC's own version of each
// commitment. This function is also called for previews and never writes state.
export function matchProactiveCommitments(commitmentsMap, {
    resolvedNpc = '',
    currentMsgId = Infinity,
    queryText = '',
    presentNpcs = [],
    currentLocation = '',
    currentStoryTime = '',
    activePersonaId = null,
    personaNames = [],
    availableFacts = [],
    causalById = null,
    maxResults = 2
} = {}) {
    if (!resolvedNpc || typeof commitmentsMap?.values !== 'function') return [];
    const floor = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    // The previous reply can contain plans and discarded conversation topics.
    const query = clean(queryText).split('\n').at(-1).trim();
    const scene = clauses(query);
    const asking = /[?？]|还记得|别忘|提醒|呢$|怎么|是否|什么时候|怎样|了吗|如何/.test(query);
    const aboutPromise = asking && /约定|承诺|兑现|赴约|履约|说好|答应|失约|约好|之约/.test(query);
    const subjectTerms = aboutPromise ? extractFeedbackTriggerTerms(query, '', new Set(), 10)
        .filter(t => !/^(?:约定|承诺|兑现|赴约|履约|说好|答应|失约|约好|忘记|上次|上回|之前|怎样|好的|还算|准备|我的|提到)$/.test(t)) : [];
    const location = clean(currentLocation);
    const present = new Set(Array.isArray(presentNpcs) ? presentNpcs : []);
    const scored = [];
    let genericFollowup, evidence;
    let pendingCount = 0;
    for (const cmt of commitmentsMap.values()) {
        if (!pendingCommitment(cmt?.status) || cmt.createdAtMsg > floor ||
            !Array.isArray(cmt.knowers) || !cmt.knowers.includes(resolvedNpc)) continue;
        pendingCount++;
        const reasons = [], signals = [];
        let score = 0;
        const cue = (signal, weight, reason) => {
            score += weight;
            reasons.push(reason);
            signals.push(signal);
        };
        const place = clean(cmt.triggerLocation);
        const time = clean(cmt.triggerTime);
        const items = Array.isArray(cmt.triggerItems) ? cmt.triggerItems.map(clean).filter(s => s.length >= 2) : [];
        const party = partyMatch(cmt, resolvedNpc, present, scene, query, activePersonaId, personaNames);
        const mentioned = items.some(s => query.includes(s)) ||
            ((aboutPromise || /还记得/.test(query)) && (party.mentioned || (place && query.includes(place)) ||
            (time && query.includes(time)) || subjectTerms.some(t => clean(cmt.content).includes(t))));
        const condition = conditionText(cmt.condition);
        const meeting = /(?:下次|再次|再度|重新)(?:见面|相遇|碰面|见到|遇见)/.test(condition);
        if (condition && !meeting) evidence ??= conditionEvidence(availableFacts);
        const causal = causalById instanceof Map ? causalById.get(cmt.id) : null;
        const hasUnsatisfiedPrereqs = Array.isArray(cmt.prerequisites) && cmt.prerequisites.length > 0 && causal && !causal.allPrerequisitesMet;
        const ready = (!condition || (meeting ? Boolean(party.name) : condition.length >= 2 && evidence.includes(condition))) &&
            (!hasUnsatisfiedPrereqs || Boolean(causal?.readyByCausality));
        if (asking && mentioned) cue('ask', 6, ready ? '本轮追问约定' : '本轮追问约定，前提待核实');
        if (ready && (cmt.updatedAtMsg ?? cmt.createdAtMsg) !== floor) {
            const stage = commitmentTimeStage(time, cmt.createdStoryTime, currentStoryTime);
            if (stage) cue(stage, ...timeSignals[stage]);
            if (condition && !meeting) cue('condition', 3, '本人所知线索符合约定条件');
            if (causal?.readyByCausality && causal.signal) {
                const w = causal.allPrerequisitesMet ? 4.2 : (causal.unlockedByCommitment ? 3.8 : 3.2);
                cue(causal.signal, w, causal.reason || '因果线索推进旧约');
            }
            const arrived = place.length >= 2 && (location.includes(place) || scene.some(part => {
                const at = part.indexOf(place);
                if (at < 0) return false;
                const actor = part.slice(0, at).match(/^(.*?)(?:终于|刚刚?|已经)?(?:来到|抵达|走进|回到|进入|已到|到|在)了?$/)?.[1];
                return actor === clean(resolvedNpc) || /^(?:我|你|我们|你们|众人|大家|一行人)?$/.test(actor);
            }));
            if (arrived) cue('loc', 3, '到达约定地点「' + cmt.triggerLocation + '」');
            if (party.name) cue('who', 2.2, '遇到立约对象「' + party.name + '」');
            const item = items.find(s => scene.some(part => part.includes(s)));
            if (item) cue('item', 2.4, '提及关联物「' + item + '」');
        }
        if (score > 0) scored.push({ commitment: cmt, score, reasons, signal: signals.join('+'), ...(causal?.summary ? { causal } : {}) });
        else if (aboutPromise && !subjectTerms.length && (!genericFollowup || genericFollowup.createdAtMsg < cmt.createdAtMsg)) {
            genericFollowup = cmt;
        }
    }
    // "我们说好的呢？" may refer to an otherwise untriggered recent promise.
    // Never wake a whole list merely because the promises were recently made.
    if (genericFollowup && !scored.length && (pendingCount === 1 || floor - genericFollowup.createdAtMsg <= 12)) {
        scored.push({ commitment: genericFollowup, score: 1, reasons: ['本轮追问约定'], signal: 'ask' });
    }
    scored.sort((a, b) => Number(b.signal.startsWith('ask')) - Number(a.signal.startsWith('ask')) ||
        b.score - a.score || (b.commitment.createdAtMsg - a.commitment.createdAtMsg));
    return scored.slice(0, Math.max(0, maxResults));
}

/**
 * 格式化某角色的单向主观关系列表（仅展示该角色自己的主观判断，严禁跨角色共享）。
 */
export function selectSubjectiveRelations(relationsObj, { presentNpcs = [], queryText = '', maxCount = 4, priorityTargets = [] } = {}) {
    if (!relationsObj || typeof relationsObj !== 'object') return [];
    const qLower = String(queryText || '').toLowerCase();
    const presentSet = new Set((Array.isArray(presentNpcs) ? presentNpcs : []).map(n => String(n || '').trim()));
    const prioritySet = new Set((Array.isArray(priorityTargets) ? priorityTargets : []).map(n => String(n || '').trim()).filter(Boolean));
    const list = [];
    for (const [target, rel] of Object.entries(relationsObj)) {
        if (!target || target.startsWith('@user:') || !rel || typeof rel !== 'object') continue;
        if (!rel.kind && !rel.stance && !rel.note && !rel.trust && !rel.addressAs) continue;
        let priority = 0;
        if (presentSet.has(target)) priority += 3;
        if (target.length >= 2 && qLower.includes(target.toLowerCase())) priority += 2;
        if (prioritySet.has(target) || /^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(target)) priority += 1.5;
        if (['hostile', 'tense', 'ambivalent', 'intimate', 'fearful'].includes(rel.polarity)) priority += 0.6;
        else if (rel.polarity === 'estranged' || rel.polarity === 'reverent' || rel.kind) priority += 0.35;
        if (Array.isArray(rel.keyFactIds) && rel.keyFactIds.length) priority += 0.3;
        list.push({ target, ...rel, priority });
    }
    list.sort((a, b) => (b.priority - a.priority) || ((b.updatedAtMsg ?? -1) - (a.updatedAtMsg ?? -1)));
    return list.slice(0, maxCount);
}
