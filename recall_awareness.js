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
                    continue;
                }
            }

            // 规则 4（严格零全知）：秘密事实且本人亲历/目击、对方事发时未在场、本人也未曾告知对方，
            // 且该秘密提及了对方或与对方直接相关 -> 仅从本人所见提醒“尚未向对方透露”，绝不读取对方实际知情边
            if (fact.isSecret &&
                (aEdge.sourceType === 'ACTOR' || aEdge.sourceType === 'WITNESS') &&
                !evParticipants.includes(otherId) &&
                !floorPresence?.has(otherId)) {
                const aText = String(aEdge.distortedContent || fact.content || '');
                const mentionsOther = aText.includes(otherName) ||
                    (Array.isArray(fact.entities) && fact.entities.includes(otherId));
                if (mentionsOther) {
                    awareOthers.push({
                        npcId: otherId,
                        npcName: otherName,
                        relation: 'not_disclosed_by_self',
                        floor: aLearned,
                        label: `你尚未向${otherName}透露此事（对方是否另行得知尚不确定）`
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
