// Character epistemic evolution & information-asymmetry summaries.
// Strictly read-only and perspective-isolated: never consults facts or edges
// unknown to resolvedNpc at <= maxFloor, and never exposes another NPC's true
// private knowledge state.
import { EDGE_PRIORITY, historyOf } from './knowledge_history.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';

const SOURCE_LABELS = Object.freeze({
    ACTOR: '亲身经历',
    WITNESS: '亲眼目击',
    INFERRED: '据线索推测',
    HEARSAY: '听闻转述',
    RUMOR_FALSE: '误信传言'
});

function shortSnippet(text, maxLen = 36) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function sourceSummary(rec) {
    if (!rec) return '';
    const base = SOURCE_LABELS[rec.sourceType] || rec.sourceType || '获知';
    if ((rec.sourceType === 'HEARSAY' || rec.sourceType === 'RUMOR_FALSE') && rec.sourceNpc) {
        return `听${rec.sourceNpc}${rec.sourceType === 'RUMOR_FALSE' ? '传言' : '转述'}`;
    }
    return base;
}

function describeStage(rec, factContent) {
    const text = String(rec.distortedContent || factContent || '').trim();
    const prio = EDGE_PRIORITY[rec.sourceType] || 0;
    let kind = 'confirmed';
    if (rec.sourceType === 'RUMOR_FALSE') kind = 'misconception';
    else if (rec.sourceType === 'INFERRED') kind = 'hypothesis';
    else if (rec.sourceType === 'HEARSAY') kind = rec.distortedContent ? 'misconception' : 'hearsay';
    else if (rec.distortedContent) kind = 'partial';
    return {
        floor: Number.isInteger(rec.learnedAtMsg) ? rec.learnedAtMsg : 0,
        sourceType: rec.sourceType || '',
        sourceNpc: rec.sourceNpc || null,
        confidence: rec.confidence ?? 1,
        priority: prio,
        text,
        kind,
        label: `第${Number.isInteger(rec.learnedAtMsg) ? rec.learnedAtMsg : 0}楼${sourceSummary(rec)}`,
        noticedCue: rec.noticedCue || '',
        basisFactIds: Array.isArray(rec.basisFactIds) ? [...rec.basisFactIds] : []
    };
}

/**
 * 推导单一角色在某条事实（及其自身可见的先前替代链）上的完整认知演变轨迹：
 * 1) 现在相信什么 (currentBelief)
 * 2) 过去误以为什么 (priorMisconceptions)
 * 3) 为什么改变了看法 (shiftReason)
 * 4) 还有哪些未解疑问 (openQuestions)
 * 5) 紧凑注入注记 (promptNote，无演变/无疑问时为空串以保持零膨胀)
 */
export function summarizeEpistemicArc(graph, npcId, factId, maxFloor = Infinity) {
    const empty = {
        currentBelief: null,
        priorMisconceptions: [],
        shiftReason: '',
        openQuestions: [],
        basisClues: [],
        stages: [],
        hasEvolution: false,
        promptNote: ''
    };
    if (!graph || !npcId || !factId) return empty;
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
    if (!resolvedNpc || !fact || graph.isFactSourceDeleted?.(fact)) return empty;
    const npcEdges = graph.knowledgeEdges?.get(resolvedNpc);
    if (!npcEdges) return empty;
    const liveEdge = typeof graph._evidenceAt === 'function'
        ? graph._evidenceAt(resolvedNpc, fact.id, maxFloor)
        : npcEdges.get(fact.id);
    if (!liveEdge || liveEdge.forgotten || isEdgeLeakQuarantined(liveEdge)) return empty;

    const stages = [];
    const seenSig = new Set();
    const pushStage = (st, stageFactId) => {
        if (!st || !st.text || st.floor > maxFloor) return;
        const sig = `${stageFactId}|${st.floor}|${st.sourceType}|${st.sourceNpc || ''}|${st.text}`;
        if (seenSig.has(sig)) return;
        seenSig.add(sig);
        stages.push({ ...st, factId: stageFactId });
    };

    // 1) Collect superseded predecessor facts that THIS NPC actually knew <= maxFloor
    const predChain = [];
    const visitedPred = new Set([fact.id]);
    let cursor = fact.supersedesFactId;
    while (cursor && !visitedPred.has(cursor) && predChain.length < 6) {
        visitedPred.add(cursor);
        const pf = graph.facts?.get(cursor);
        if (!pf) break;
        if (!graph.isFactSourceDeleted?.(pf) && (pf.messageId ?? 0) <= maxFloor) {
            const pStored = npcEdges.get(pf.id);
            const pLive = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(resolvedNpc, pf.id, maxFloor)
                : pStored;
            if (pLive && !pLive.forgotten && !isEdgeLeakQuarantined(pLive)) {
                predChain.unshift({ fact: pf, stored: pStored || pLive });
            }
        }
        cursor = pf.supersedesFactId;
    }

    for (const { fact: pf, stored: pStored } of predChain) {
        const recs = historyOf(pStored).filter(r => !r.forgotten && (r.learnedAtMsg ?? 0) <= maxFloor);
        for (const r of recs) {
            pushStage(describeStage(r, pf.content), pf.id);
        }
    }

    // 2) Collect testimony history on the current fact itself <= maxFloor
    const storedEdge = npcEdges.get(fact.id) || liveEdge;
    const currentRecs = historyOf(storedEdge).filter(r => !r.forgotten && (r.learnedAtMsg ?? 0) <= maxFloor);
    for (const r of currentRecs) {
        pushStage(describeStage(r, fact.content), fact.id);
    }

    stages.sort((a, b) => (a.floor - b.floor) || (a.priority - b.priority));
    const currentBelief = describeStage(liveEdge, fact.content);
    const currentText = currentBelief.text;

    // 3) Identify prior misconceptions / earlier superseded beliefs
    const priorMisconceptions = [];
    for (const st of stages) {
        const isCurrentSame = st.factId === fact.id &&
            st.floor === currentBelief.floor &&
            st.sourceType === currentBelief.sourceType &&
            st.text === currentText;
        if (isCurrentSame) continue;
        const isSupersededPrior = st.factId !== fact.id && st.text !== currentText;
        const isWeakerOrDifferent = st.factId === fact.id &&
            st.floor <= currentBelief.floor &&
            (st.text !== currentText || st.priority < currentBelief.priority);
        if (isSupersededPrior || isWeakerOrDifferent) {
            priorMisconceptions.push({
                floor: st.floor,
                sourceType: st.sourceType,
                sourceNpc: st.sourceNpc,
                label: st.label,
                text: st.text,
                superseded: isSupersededPrior
            });
        }
    }

    // 4) Collect visible supporting basis clues (why this character inferred or shifted belief)
    const basisClues = [];
    const basisIds = new Set([
        ...(Array.isArray(liveEdge.basisFactIds) ? liveEdge.basisFactIds : []),
        ...stages.flatMap(s => s.basisFactIds || [])
    ]);
    for (const bid of basisIds) {
        const bf = graph.facts?.get(bid);
        if (!bf || graph.isFactSourceDeleted?.(bf) || (bf.messageId ?? 0) > maxFloor) continue;
        const bEdge = typeof graph._evidenceAt === 'function'
            ? graph._evidenceAt(resolvedNpc, bid, maxFloor)
            : npcEdges.get(bid);
        if (!bEdge || bEdge.forgotten || isEdgeLeakQuarantined(bEdge)) continue;
        basisClues.push({
            factId: bf.id,
            floor: bEdge.learnedAtMsg ?? bf.messageId ?? 0,
            text: String(bEdge.distortedContent || bf.content || '').trim()
        });
    }

    // 5) Build concise shiftReason explaining WHY the belief changed
    let shiftReason = '';
    if (priorMisconceptions.length > 0) {
        const earliest = priorMisconceptions[0];
        const latestPrior = priorMisconceptions[priorMisconceptions.length - 1];
        if (currentBelief.priority >= 4 && latestPrior.sourceType === 'RUMOR_FALSE') {
            shiftReason = `第${currentBelief.floor}楼${sourceSummary(liveEdge)}证实，识破此前误信的传言`;
        } else if (currentBelief.priority >= 4 && latestPrior.sourceType === 'INFERRED') {
            shiftReason = `第${currentBelief.floor}楼${sourceSummary(liveEdge)}坐实了此前推测`;
        } else if (currentBelief.priority >= 4 && latestPrior.superseded) {
            shiftReason = `第${currentBelief.floor}楼${sourceSummary(liveEdge)}更新了第${earliest.floor}楼的旧认知`;
        } else if (liveEdge.noticedCue) {
            shiftReason = `第${currentBelief.floor}楼凭「${shortSnippet(liveEdge.noticedCue, 24)}」改观`;
        } else if (basisClues.length) {
            shiftReason = `第${currentBelief.floor}楼结合线索「${shortSnippet(basisClues[0].text, 24)}」改变看法`;
        } else {
            shiftReason = `第${currentBelief.floor}楼因${sourceSummary(liveEdge)}改变看法`;
        }
    } else if (currentBelief.sourceType === 'INFERRED' && basisClues.length) {
        shiftReason = `依据「${shortSnippet(basisClues[0].text, 26)}」推测得出`;
    }

    // 6) Identify open questions / unresolved doubts visible to THIS NPC
    const openQuestions = [];
    if (liveEdge.sourceType === 'INFERRED') {
        openQuestions.push(`「${shortSnippet(currentText, 30)}」尚属本人推测，未获证实`);
    } else if (liveEdge.sourceType === 'RUMOR_FALSE') {
        openQuestions.push(`听${liveEdge.sourceNpc || '他人'}说「${shortSnippet(currentText, 28)}」，真伪未明`);
    } else if (liveEdge.sourceType === 'HEARSAY' && (liveEdge.confidence ?? 0.8) <= 0.65) {
        openQuestions.push(`转述「${shortSnippet(currentText, 28)}」可信度偏低，待求证`);
    }
    if (liveEdge.conflictRumor && (liveEdge.conflictRumor.learnedAtMsg ?? 0) <= maxFloor) {
        openQuestions.push(`收到与亲历矛盾的传闻（来自${liveEdge.conflictRumor.sourceNpc || '他人'}）`);
    }

    // 7) Build ultra-compact inline prompt note (ONLY when meaningful evolution or basis exists;
    //    never duplicate conflictRumor which formatLine already renders explicitly)
    let promptNote = '';
    if (priorMisconceptions.length > 0) {
        const firstMis = priorMisconceptions[0];
        const priorPart = firstMis.text !== currentText
            ? `原第${firstMis.floor}楼${firstMis.sourceType === 'RUMOR_FALSE' ? '误信' : firstMis.sourceType === 'INFERRED' ? '曾怀疑' : '曾以为'}「${shortSnippet(firstMis.text, 24)}」`
            : `原第${firstMis.floor}楼仅${SOURCE_LABELS[firstMis.sourceType] || '间接得知'}`;
        promptNote = `认知演变：${priorPart} → ${shiftReason}`;
    } else if (currentBelief.sourceType === 'INFERRED' && basisClues.length > 0) {
        promptNote = `推测依据：${shortSnippet(basisClues[0].text, 28)}`;
    }
    if (promptNote.length > 100) promptNote = promptNote.slice(0, 99) + '…';

    return {
        currentBelief,
        priorMisconceptions,
        shiftReason,
        openQuestions,
        basisClues,
        stages,
        hasEvolution: priorMisconceptions.length > 0 || basisClues.length > 0 || openQuestions.length > 0,
        promptNote
    };
}

/**
 * 汇总角色在当前选中记忆上的未解疑问与信息差博弈点（用于单人视角紧凑补充段）。
 * 严格不超过 maxItems 条，无真实疑点或博弈时返回空数组（零字数膨胀）。
 */
export function collectOpenEpistemicQuestions(graph, npcId, selectedFacts = [], maxFloor = Infinity, { maxItems = 2 } = {}) {
    if (!graph || !npcId || !Array.isArray(selectedFacts) || !selectedFacts.length) return [];
    const notes = [];
    const seen = new Set();
    const push = (txt) => {
        const clean = String(txt || '').trim();
        if (!clean || seen.has(clean) || notes.length >= maxItems) return;
        seen.add(clean);
        notes.push(clean);
    };

    for (const item of selectedFacts) {
        if (notes.length >= maxItems) break;
        const arc = item.epistemicArc || ((Number.isFinite(maxFloor) || maxFloor === Infinity) ? summarizeEpistemicArc(graph, npcId, item.factId, maxFloor) : null);
        if (arc?.openQuestions?.length) {
            push(arc.openQuestions[0]);
        }
        if (notes.length >= maxItems) break;
        if (Array.isArray(item.secondOrderAware)) {
            for (const tom of item.secondOrderAware) {
                if (notes.length >= maxItems) break;
                if (tom.relation === 'belief' && ['pretending', 'unsure', 'unaware'].includes(tom.stance)) {
                    push(tom.label);
                } else if (tom.relation === 'told_distorted_by_self') {
                    push(tom.label);
                }
            }
        }
    }
    return notes;
}
