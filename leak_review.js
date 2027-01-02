// Automatic evidence re-verification and reversible revocation for judge-flagged leaks.
import { cloneEvidence, historyOf } from './knowledge_history.js';
import { deniedWitnessInSource, npcGrantVerifierDetailed } from './npc_evidence.js';
import { forgetLeakFlag } from './recall_feedback.js';
import { extractQueryFloorText } from './story_filter.js';
import { retractLoreStage } from './role_profiles.js';
import { reconcileRejectedPairs } from './floor_evidence.js';

export const leakPairKey = (npcId, factId) => JSON.stringify([String(npcId || ''), String(factId || '')]);

const HARD_CONTRADICTION_RE = /正文与获知方式冲突|原文明确拒收|传话方向相反|不能把他人隐藏的动作记作本人亲历|收到容器不能证明知道隐藏内容|仅在场不能证明亲历或目击|未在原文找到该行为的目击者|未在原文找到该行为的亲历者|直接获知的版本须有原句/u;

export function isManualProtectedEdge(edge, fact = null) {
    if (fact?.manual) return true;
    if (!edge) return false;
    if (edge.manual) return true;
    return historyOf(edge).some(r => Boolean(r?.manual));
}

function resolveFloorProse(chat, floor, storyFilter) {
    if (!Array.isArray(chat) || !Number.isInteger(floor) || floor < 0 || floor >= chat.length) return '';
    const row = chat[floor];
    if (!row) return '';
    if (row.is_user) return String(row.mes || '').trim();
    const extracted = extractQueryFloorText(row, storyFilter || {}, floor);
    const filtered = String(extracted?.text || '').trim();
    if (filtered) return filtered;
    const hasInclude = Boolean(
        (Array.isArray(storyFilter?.includeTags) && storyFilter.includeTags.length) ||
        (typeof storyFilter?.includeTags === 'string' && storyFilter.includeTags.trim())
    );
    return hasInclude ? '' : String(row.mes || '').trim();
}

export function evaluateLeakEvidence(graph, npcId, factId, { chat = null, storyFilter = null } = {}) {
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
    if (!resolvedNpc || !fact) return { outcome: 'skip', reviewStatus: 'missing', reviewReason: '目标角色或事实不存在' };
    const edge = graph.knowledgeEdges?.get(resolvedNpc)?.get(fact.id);
    if (!edge || edge.forgotten) return { outcome: 'skip', reviewStatus: 'missing', reviewReason: '目标知情边已不存在' };

    // 1) 严格保护人工修改与手动授权
    if (isManualProtectedEdge(edge, fact)) {
        return {
            outcome: 'manual_protected',
            reviewStatus: 'manual_protected',
            reviewReason: '含人工授权或手动编辑记录，已受保护并恢复召回'
        };
    }

    const evidenceFloor = Number.isInteger(edge.learnedAtMsg) ? edge.learnedAtMsg : fact.messageId;
    const event = graph.events?.get(fact.eventId);

    // 2) 获知链路完整性校验（无需正文即可发现断裂的转述/推断链）
    if ((edge.sourceType === 'HEARSAY' || edge.sourceType === 'RUMOR_FALSE') && edge.sourceNpc) {
        const srcNpc = graph.npcs?.has(edge.sourceNpc) ? edge.sourceNpc : graph.resolveNpcId?.(edge.sourceNpc);
        const srcEdge = srcNpc && typeof graph._evidenceAt === 'function'
            ? graph._evidenceAt(srcNpc, fact.id, evidenceFloor)
            : graph.knowledgeEdges?.get(srcNpc)?.get(fact.id);
        if (!srcEdge || srcEdge.forgotten || (srcEdge.leakFlag && (!srcEdge.leakFlag.status || srcEdge.leakFlag.status === 'quarantined'))) {
            return {
                outcome: 'revoked',
                reviewStatus: 'confirmed_error',
                reviewReason: `传话来源「${srcNpc || edge.sourceNpc}」在第 ${evidenceFloor} 楼时并未掌握该信息`
            };
        }
    }
    if (edge.sourceType === 'INFERRED' && Array.isArray(edge.basisFactIds) && edge.basisFactIds.length) {
        const missingBasis = edge.basisFactIds.find(bid => {
            const bEdge = typeof graph._evidenceAt === 'function'
                ? graph._evidenceAt(resolvedNpc, bid, evidenceFloor)
                : graph.knowledgeEdges?.get(resolvedNpc)?.get(bid);
            return !bEdge || bEdge.forgotten;
        });
        if (missingBasis) {
            return {
                outcome: 'revoked',
                reviewStatus: 'confirmed_error',
                reviewReason: '推断所依赖的前置记忆在当时尚未获知或已失效'
            };
        }
    }

    // 3) 定位原楼正文
    const prose = resolveFloorProse(chat, evidenceFloor, storyFilter);
    if (!prose) {
        return {
            outcome: 'quarantined',
            reviewStatus: 'insufficient',
            reviewReason: `未定位到第 ${evidenceFloor} 楼原文正文，保持隔离待确认`
        };
    }

    const presenceSet = new Set([
        ...(Array.isArray(event?.participants) ? event.participants : []),
        ...(Array.isArray(event?.earlierParticipants) ? event.earlierParticipants : []),
        ...(graph.messagePresence?.get(evidenceFloor) || [])
    ]);
    const hasPresenceRecord = presenceSet.size > 0;
    const isPresent = presenceSet.has(resolvedNpc);
    const npcObj = graph.npcs?.get(resolvedNpc);
    const ownNames = [...new Set([resolvedNpc, npcObj?.name, ...(Array.isArray(npcObj?.aliases) ? npcObj.aliases : [])].filter(Boolean))];
    const otherNames = [...(graph.npcs?.values() || [])]
        .filter(n => n?.id && n.id !== resolvedNpc)
        .flatMap(n => [n.id, n.name])
        .filter(Boolean);

    // 4) 原文显式否定目击/知情检查
    if ((edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS') &&
        deniedWitnessInSource(prose, ownNames, edge.distortedContent || fact.content, otherNames)) {
        return {
            outcome: 'revoked',
            reviewStatus: 'confirmed_error',
            reviewReason: '原楼正文明确否定该角色在场目击或知情'
        };
    }

    // 5) 复用现有知情证据核验器进行严谨核对
    const knownRoster = [...(graph.npcs?.keys() || [])];
    const grantQuote = typeof edge.verifiedSource === 'string' && edge.verifiedSource.trim()
        ? edge.verifiedSource.trim()
        : (typeof fact.anchor === 'string' && fact.anchor.trim() ? fact.anchor.trim() : '');
    const grantObj = {
        npcId: resolvedNpc,
        factId: fact.id,
        sourceType: edge.sourceType,
        ...(edge.sourceNpc ? { sourceNpc: edge.sourceNpc } : {}),
        ...(grantQuote ? { quote: grantQuote } : {}),
        ...(edge.distortedContent ? { distortedContent: edge.distortedContent } : {}),
        ...(edge.noticedCue ? { noticedCue: edge.noticedCue } : {}),
        ...(Array.isArray(edge.basisFactIds) ? { basisFactIds: [...edge.basisFactIds] } : {})
    };
    const verifier = npcGrantVerifierDetailed(prose, graph, knownRoster, {
        floor: evidenceFloor,
        presentNpcs: [...presenceSet],
        ...(Array.isArray(event?.earlierParticipants) ? { earlierPresentNpcs: event.earlierParticipants } : {})
    });
    const check = verifier(grantObj, fact, resolvedNpc);
    const failReason = String(check?.reason || '').trim();

    if (failReason) {
        const directAbsent = (edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS') && hasPresenceRecord && !isPresent;
        if (grantQuote || directAbsent || HARD_CONTRADICTION_RE.test(failReason)) {
            return {
                outcome: 'revoked',
                reviewStatus: 'confirmed_error',
                reviewReason: directAbsent ? `角色未在场（${failReason}）` : failReason
            };
        }
        return {
            outcome: 'quarantined',
            reviewStatus: 'insufficient',
            reviewReason: `${failReason}，保持隔离待确认`
        };
    }

    // 6) 核验器通过：仅在有原句证据或原楼正文确实包含该事实核心内容时自动恢复，否则维持隔离等待确认
    const isDirect = edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS';
    const isProtagFloor = graph.personaIdAtFloor?.(evidenceFloor) === resolvedNpc;
    const mentionedInProse = ownNames.some(n => prose.includes(n)) || (isProtagFloor && /(?:你|我)(?!们)/u.test(prose));
    const restricted = Boolean(fact.isSecret || fact.subtle || (Array.isArray(fact.requiresAbilities) && fact.requiresAbilities.length));
    const proseNorm = prose.replace(/\s+/gu, '');
    const factTopicMatchesProse = (() => {
        const cleanText = String(edge.distortedContent || fact.content || '').trim();
        if (!cleanText) return false;
        if (proseNorm.includes(cleanText.replace(/\s+/gu, '').replace(/[。！？.!?]+$/u, ''))) return true;
        const ownLow = new Set(ownNames.map(n => n.toLowerCase()));
        const topicTerms = new Set([
            ...(Array.isArray(fact.entities) ? fact.entities : []),
            ...(Array.isArray(fact.keywords) ? fact.keywords : [])
        ].map(s => String(s || '').trim()).filter(s => s.length >= 2 && !ownLow.has(s.toLowerCase())));
        let hits = 0;
        for (const t of topicTerms) {
            if (prose.includes(t)) hits++;
            if (hits >= 2) return true;
        }
        return topicTerms.size === 1 && hits === 1;
    })();

    if (grantQuote && (isDirect ? (!hasPresenceRecord || isPresent || mentionedInProse) : true)) {
        return {
            outcome: 'verified',
            reviewStatus: 'evidence_sufficient',
            reviewReason: '原楼引文与获知途径核验通过，已自动恢复召回'
        };
    }
    if (isDirect && !restricted && isPresent && mentionedInProse && factTopicMatchesProse) {
        return {
            outcome: 'verified',
            reviewStatus: 'evidence_sufficient',
            reviewReason: '原楼在场与正文事实内容一致，已自动恢复召回'
        };
    }
    if (isDirect && hasPresenceRecord && !isPresent && !mentionedInProse) {
        return {
            outcome: 'revoked',
            reviewStatus: 'confirmed_error',
            reviewReason: '原楼不在场名单中且正文未见该角色参与，已自动撤销授权'
        };
    }
    return {
        outcome: 'quarantined',
        reviewStatus: 'insufficient',
        reviewReason: factTopicMatchesProse
            ? '原楼缺少明确引文证据，保持隔离待确认'
            : '原楼正文未见该事实对应内容或引文，保持隔离待确认'
    };
}

function updateStoredLeakMetadata(graph, npcId, factId, patch) {
    for (const row of graph.judgeFeedback?.values?.() || []) {
        if (!Array.isArray(row?.changes)) continue;
        for (const c of row.changes) {
            if (c?.mark === 'leak' && c.npc === npcId && c.id === factId && c.leak) {
                c.leak = { ...c.leak, ...patch };
            }
        }
    }
}

export function autoRevokeLeakedGrant(graph, npcId, factId, { reason = '', reviewReason = '', flagFloor = 0, logId = '' } = {}) {
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
    if (!resolvedNpc || !fact) return null;
    const rootEdge = graph.knowledgeEdges?.get(resolvedNpc)?.get(fact.id);
    if (!rootEdge || rootEdge.forgotten || isManualProtectedEdge(rootEdge, fact)) return null;

    graph.unconsolidateEpisodesTouching?.({ factIds: [fact.id] });
    retractLoreStage(graph, fact, resolvedNpc);
    const changes = graph._correctionPlan(resolvedNpc, fact.id, graph._knowledgeEntries());

    const restorableEdges = [];
    for (const ch of changes.values()) {
        const prev = graph.knowledgeEdges.get(ch.npcId)?.get(ch.factId);
        if (!prev) continue;
        const cleanSnap = cloneEvidence(prev);
        delete cleanSnap.leakFlag;
        restorableEdges.push({ npcId: ch.npcId, factId: ch.factId, edge: cleanSnap });
    }
    if (!restorableEdges.length) return null;

    graph._applyKnowledgeCorrection(changes);
    const hadAuthorRevoked = Boolean(fact.authorRevoked?.includes(resolvedNpc));
    if (!hadAuthorRevoked) {
        fact.authorRevoked = [...(fact.authorRevoked || []), resolvedNpc];
    }
    reconcileRejectedPairs(graph, graph.events.get(fact.eventId), {
        pairs: [{ npcId: resolvedNpc, factId: fact.id }],
        floor: fact.messageId
    });
    forgetLeakFlag(graph, resolvedNpc, fact.id);

    if (!(graph.autoLeakCorrections instanceof Map)) graph.autoLeakCorrections = new Map();
    const pKey = leakPairKey(resolvedNpc, fact.id);
    const record = {
        id: `lc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        npcId: resolvedNpc,
        factId: fact.id,
        shortId: fact.shortId || fact.id,
        content: String(rootEdge.distortedContent || fact.content || '').slice(0, 140),
        factFloor: Number.isInteger(fact.messageId) ? fact.messageId : 0,
        flagFloor: Number.isInteger(flagFloor) ? flagFloor : 0,
        reason: String(reason || rootEdge.leakFlag?.reason || '裁判标记越界知识').slice(0, 120),
        reviewReason: String(reviewReason || '原楼核验确认授权缺乏依据').slice(0, 140),
        ...(logId ? { logId: String(logId).slice(0, 64) } : {}),
        ts: Date.now(),
        cascadedCount: Math.max(0, restorableEdges.length - 1),
        addedAuthorRevoked: !hadAuthorRevoked,
        restorableEdges
    };
    graph.autoLeakCorrections.set(pKey, record);
    while (graph.autoLeakCorrections.size > 64) {
        const oldest = graph.autoLeakCorrections.keys().next().value;
        if (!oldest) break;
        graph.autoLeakCorrections.delete(oldest);
    }
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return record;
}

export function reviewFlaggedLeaks(graph, targets = [], { chat = null, storyFilter = null } = {}) {
    const summary = {
        reviewed: 0,
        verified: 0,
        manualProtected: 0,
        quarantined: 0,
        revoked: 0,
        cascaded: 0,
        changed: false,
        details: []
    };
    if (!graph || !Array.isArray(targets) || !targets.length) return summary;
    const now = Date.now();
    for (const item of targets) {
        const npcId = item?.npcId;
        const factId = item?.factId;
        if (!npcId || !factId) continue;
        const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
        const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
        const edge = resolvedNpc && fact ? graph.knowledgeEdges?.get(resolvedNpc)?.get(fact.id) : null;
        if (!edge || edge.forgotten || !edge.leakFlag) continue;
        summary.reviewed++;
        const verdict = evaluateLeakEvidence(graph, resolvedNpc, fact.id, { chat, storyFilter });
        if (verdict.outcome === 'manual_protected' || verdict.outcome === 'verified') {
            delete edge.leakFlag;
            forgetLeakFlag(graph, resolvedNpc, fact.id);
            graph.graphVersion++;
            graph._episodeCache?.clear?.();
            summary.changed = true;
            if (verdict.outcome === 'manual_protected') summary.manualProtected++;
            else summary.verified++;
            summary.details.push({ npcId: resolvedNpc, factId: fact.id, shortId: fact.shortId || fact.id, ...verdict });
        } else if (verdict.outcome === 'revoked') {
            const rec = autoRevokeLeakedGrant(graph, resolvedNpc, fact.id, {
                reason: edge.leakFlag.reason,
                reviewReason: verdict.reviewReason,
                flagFloor: edge.leakFlag.floor,
                logId: edge.leakFlag.logId || ''
            });
            if (rec) {
                summary.changed = true;
                summary.revoked++;
                summary.cascaded += rec.cascadedCount;
                summary.details.push({
                    npcId: resolvedNpc,
                    factId: fact.id,
                    shortId: fact.shortId || fact.id,
                    ...verdict,
                    cascadedCount: rec.cascadedCount
                });
            }
        } else if (verdict.outcome === 'quarantined') {
            const patch = {
                status: 'quarantined',
                reviewStatus: verdict.reviewStatus || 'insufficient',
                reviewReason: verdict.reviewReason || '保持隔离待确认',
                reviewedAt: now
            };
            edge.leakFlag = { ...edge.leakFlag, ...patch };
            updateStoredLeakMetadata(graph, resolvedNpc, fact.id, patch);
            graph.graphVersion++;
            graph._episodeCache?.clear?.();
            summary.changed = true;
            summary.quarantined++;
            summary.details.push({ npcId: resolvedNpc, factId: fact.id, shortId: fact.shortId || fact.id, ...verdict });
        }
    }
    return summary;
}

export function undoAutoLeakCorrection(graph, npcId, factId) {
    if (!(graph?.autoLeakCorrections instanceof Map)) return { ok: false, restoredCount: 0 };
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
    const fid = fact?.id || factId;
    const pKey = leakPairKey(resolvedNpc || npcId, fid);
    const record = graph.autoLeakCorrections.get(pKey);
    if (!record) return { ok: false, restoredCount: 0 };

    let restoredCount = 0;
    const touchedFacts = new Set();
    const kind = record.kind || 'leak';
    if (kind === 'stale_link') {
        const targetFact = record.targetFactId ? graph.facts?.get(record.targetFactId) : null;
        if (fact && fact.supersededBy === record.targetFactId) {
            delete fact.supersededBy;
            touchedFacts.add(fact.id);
            restoredCount++;
        }
        if (targetFact && targetFact.supersedesFactId === record.factId) {
            delete targetFact.supersedesFactId;
            touchedFacts.add(targetFact.id);
        }
    } else if (kind === 'noise_merge') {
        const edges = graph.knowledgeEdges?.get(record.npcId);
        const curEdge = edges?.get(record.factId);
        if (curEdge && curEdge.mergedInto) {
            delete curEdge.mergedInto;
            touchedFacts.add(record.factId);
            restoredCount++;
        } else if (Array.isArray(record.restorableEdges)) {
            for (const item of record.restorableEdges) {
                if (!item?.npcId || !item?.factId || !item?.edge) continue;
                if (!graph.npcs?.has(item.npcId) || !graph.facts?.has(item.factId)) continue;
                if (!graph.knowledgeEdges.has(item.npcId)) graph.knowledgeEdges.set(item.npcId, new Map());
                const restored = cloneEvidence(item.edge);
                delete restored.mergedInto;
                graph.knowledgeEdges.get(item.npcId).set(item.factId, restored);
                touchedFacts.add(item.factId);
                restoredCount++;
            }
        }
    } else {
        for (const item of (Array.isArray(record.restorableEdges) ? record.restorableEdges : [])) {
            if (!item?.npcId || !item?.factId || !item?.edge) continue;
            if (!graph.npcs?.has(item.npcId) || !graph.facts?.has(item.factId)) continue;
            const targetFact = graph.facts.get(item.factId);
            if (graph.isFactSourceDeleted?.(targetFact)) continue;
            if (!graph.knowledgeEdges.has(item.npcId)) graph.knowledgeEdges.set(item.npcId, new Map());
            const edges = graph.knowledgeEdges.get(item.npcId);
            const existing = edges.get(item.factId);
            // 保护撤销后用户已做的手动编辑
            if (existing && isManualProtectedEdge(existing)) continue;
            const restored = cloneEvidence(item.edge);
            delete restored.leakFlag;
            edges.set(item.factId, restored);
            touchedFacts.add(item.factId);
            restoredCount++;
        }
        if (record.addedAuthorRevoked && fact && Array.isArray(fact.authorRevoked)) {
            fact.authorRevoked = fact.authorRevoked.filter(n => n !== record.npcId);
            if (!fact.authorRevoked.length) delete fact.authorRevoked;
        }
        forgetLeakFlag(graph, record.npcId, record.factId);
    }
    graph.autoLeakCorrections.delete(pKey);
    if (touchedFacts.size > 0) {
        graph.invalidateChaptersByFactIds?.(touchedFacts);
    }
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return { ok: true, restoredCount, record };
}

export function confirmAutoLeakCorrection(graph, npcId, factId) {
    if (!(graph?.autoLeakCorrections instanceof Map)) return false;
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    const fact = graph.resolveFactRef ? graph.resolveFactRef(factId) : graph.facts?.get(factId);
    const pKey = leakPairKey(resolvedNpc || npcId, fact?.id || factId);
    if (!graph.autoLeakCorrections.delete(pKey)) return false;
    graph.graphVersion++;
    return true;
}

export function serializeAutoLeakCorrections(graph) {
    if (!(graph?.autoLeakCorrections instanceof Map) || !graph.autoLeakCorrections.size) return [];
    const out = [];
    for (const [k, rec] of graph.autoLeakCorrections.entries()) {
        if (!rec || !rec.npcId || !rec.factId) continue;
        out.push([k, {
            ...rec,
            restorableEdges: Array.isArray(rec.restorableEdges)
                ? rec.restorableEdges.map(e => ({ npcId: e.npcId, factId: e.factId, edge: cloneEvidence(e.edge) }))
                : []
        }]);
    }
    return out;
}

export function deserializeAutoLeakCorrections(raw) {
    const map = new Map();
    if (!Array.isArray(raw)) return map;
    for (const row of raw.slice(-64)) {
        if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1] || typeof row[1] !== 'object') continue;
        const r = row[1];
        if (typeof r.npcId !== 'string' || !r.npcId || typeof r.factId !== 'string' || !r.factId) continue;
        const kind = ['leak', 'stale_link', 'noise_merge'].includes(r.kind) ? r.kind : 'leak';
        map.set(leakPairKey(r.npcId, r.factId), {
            id: typeof r.id === 'string' && r.id ? r.id : `lc_${r.factId}`,
            kind,
            npcId: r.npcId,
            factId: r.factId,
            ...(typeof r.targetFactId === 'string' && r.targetFactId ? { targetFactId: r.targetFactId } : {}),
            ...(typeof r.targetShortId === 'string' && r.targetShortId ? { targetShortId: r.targetShortId } : {}),
            shortId: typeof r.shortId === 'string' ? r.shortId : r.factId,
            content: typeof r.content === 'string' ? r.content.slice(0, 140) : '',
            factFloor: Number.isInteger(r.factFloor) ? r.factFloor : 0,
            ...(Number.isInteger(r.targetFloor) ? { targetFloor: r.targetFloor } : {}),
            flagFloor: Number.isInteger(r.flagFloor) ? r.flagFloor : 0,
            reason: typeof r.reason === 'string' ? r.reason.slice(0, 120) : '',
            reviewReason: typeof r.reviewReason === 'string' ? r.reviewReason.slice(0, 140) : '',
            ...(typeof r.logId === 'string' && r.logId ? { logId: r.logId.slice(0, 64) } : {}),
            ts: Number(r.ts) || 0,
            cascadedCount: Math.max(0, Number(r.cascadedCount) || 0),
            addedAuthorRevoked: Boolean(r.addedAuthorRevoked),
            restorableEdges: Array.isArray(r.restorableEdges)
                ? r.restorableEdges
                    .filter(e => e && typeof e.npcId === 'string' && typeof e.factId === 'string' && e.edge && typeof e.edge === 'object')
                    .map(e => ({ npcId: e.npcId, factId: e.factId, edge: cloneEvidence(e.edge) }))
                : []
        });
    }
    return map;
}

export function rollbackAutoLeakCorrectionsAtFloor(graph, floorIndex) {
    if (!(graph?.autoLeakCorrections instanceof Map) || !graph.autoLeakCorrections.size) return 0;
    let count = 0;
    for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
        if (rec.factFloor === floorIndex) {
            graph.autoLeakCorrections.delete(k);
            count++;
        } else if (rec.flagFloor === floorIndex || (Number.isInteger(rec.targetFloor) && rec.targetFloor === floorIndex)) {
            const isTargetStale = rec.kind === 'stale_link' && rec.targetFloor === floorIndex;
            undoAutoLeakCorrection(graph, rec.npcId, rec.factId);
            if (isTargetStale) {
                const oldFact = graph.facts?.get?.(rec.factId);
                if (oldFact && !oldFact.supersededBy) oldFact.supersededBy = null;
            }
            count++;
        }
    }
    return count;
}

export function shiftAutoLeakCorrectionsAfterDelete(graph, deletedIndex) {
    if (!(graph?.autoLeakCorrections instanceof Map) || !graph.autoLeakCorrections.size) return;
    for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
        if (rec.factFloor === deletedIndex) {
            graph.autoLeakCorrections.delete(k);
        } else if (rec.flagFloor === deletedIndex || (Number.isInteger(rec.targetFloor) && rec.targetFloor === deletedIndex)) {
            const isTargetStale = rec.kind === 'stale_link' && rec.targetFloor === deletedIndex;
            undoAutoLeakCorrection(graph, rec.npcId, rec.factId);
            if (isTargetStale) {
                const oldFact = graph.facts?.get?.(rec.factId);
                if (oldFact && !oldFact.supersededBy) oldFact.supersededBy = null;
            }
        } else {
            if (rec.factFloor > deletedIndex) rec.factFloor--;
            if (rec.flagFloor > deletedIndex) rec.flagFloor--;
            if (Number.isInteger(rec.targetFloor) && rec.targetFloor > deletedIndex) rec.targetFloor--;
            for (const item of rec.restorableEdges || []) {
                if (item?.edge && Number.isInteger(item.edge.learnedAtMsg) && item.edge.learnedAtMsg > deletedIndex) {
                    item.edge.learnedAtMsg--;
                }
            }
        }
    }
}

export function truncateAutoLeakCorrectionsFromFloor(graph, minFloor) {
    if (!(graph?.autoLeakCorrections instanceof Map) || !graph.autoLeakCorrections.size) return;
    for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
        if (rec.factFloor >= minFloor) {
            graph.autoLeakCorrections.delete(k);
        } else if (rec.flagFloor >= minFloor || (Number.isInteger(rec.targetFloor) && rec.targetFloor >= minFloor)) {
            const isTargetStale = rec.kind === 'stale_link' && rec.targetFloor >= minFloor;
            undoAutoLeakCorrection(graph, rec.npcId, rec.factId);
            if (isTargetStale) {
                const oldFact = graph.facts?.get?.(rec.factId);
                if (oldFact && !oldFact.supersededBy) oldFact.supersededBy = null;
            }
        }
    }
}
