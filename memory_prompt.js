// Perspective-safe prompt composition for single speakers and ensembles.
import { isEdgeLeakQuarantined } from './recall_feedback.js';
import { profileForSpeaker, relationAudience } from './recall_character.js';
import { isDisguise } from './character_identity.js';
import { containsLabel } from './recall_paths.js';
import { filterSceneEvidence, groupSceneEvidence } from './recall_scene.js';
import { selectSpeakerBudget, selectSceneBudget } from './memory_budget.js';
import { formatRecallWindow, queryForRecipient } from './recall_pipeline.js';
import { normalizeRecallV2Options } from './recall_signals.js';
import { addMemoryReminder, compareFactsChronologically, escapeXmlCloseTags, focusFact, focusPromise, formatChronologicalLabel, parseStoryDayKey, questionGuard } from './graph_primitives.js';
import { threadHint } from './narrative_threads.js';
import { selectSubjectiveRelations } from './epistemic_feedback.js';
import { selectRelevantNpcChapters } from './chapter_consolidation.js';
import { collectOpenEpistemicQuestions } from './epistemic_evolution.js';
import { computeReunionAnchor } from './reunion_anchor.js';
import { DEFAULT_RECALL_SINGLE_RULES, DEFAULT_RECALL_SCENE_RULES, interpolatePromptTemplate, resolveCustomPrompt } from './prompt_registry.js';
import { relationPolarityLabel } from './relation_history.js';
import { computeAddressUsage, formatAddressWithVariants } from './address_usage.js';
import { applyChronicleRerankSelection, formatChronicleInjectionBlock, selectFloorChroniclesForRecall } from './floor_chronicles.js';

function parseFloorKey(rawFloor) {
    if (typeof rawFloor === 'number') return Number.isInteger(rawFloor) && rawFloor >= 0 ? rawFloor : -1;
    if (typeof rawFloor === 'string' && /^\d+$/.test(rawFloor.trim())) {
        const n = Number(rawFloor.trim());
        return Number.isInteger(n) && n >= 0 ? n : -1;
    }
    return -1;
}

function hasDirectFactScoreSignal(item) {
    if (!item?.isCore) return true;
    const b = item.scoreBreakdown;
    if (!b || typeof b !== 'object') return true;
    if (b.focusedPath || b.identityBoost || b.reunionBoost || b.learnedTriggerHit || b.currentTurnLearnedTriggerHit ||
        (b.turnBoost || 0) > 0 || (b.referenceBoost || 0) > 0 || (b.threadBoost || 0) > 0 ||
        (b.anchorBoost || 0) > 0 || (b.pathBoost || 0) > 0 || (b.episodeBoost || 0) > 0 ||
        (b.timeBoost || 0) > 0 || (b.llmScore || 0) > 0) return true;
    const lex = (b.topicLexical || 0) > 0 ? b.topicLexical : (b.lexical || 0);
    const vec = b.hasRealVector === true ? Math.max(0, b.vector || 0) : 0;
    const concept = b.concept || 0;
    return lex >= 0.10 || vec >= 0.24 || concept >= 0.35;
}

export function buildFactScoreByFloor(graph, factGroups = [], wideCandidateFloorMaps = []) {
    const scoreByFloor = new Map();
    if (Array.isArray(factGroups)) {
        for (const group of factGroups) {
            if (!group) continue;
            for (const raw of group) {
                if (!raw || typeof raw !== 'object') continue;
                const item = raw.sample || raw.item || raw;
                const edge = raw.edge || item.edge || null;
                if (item.distortedContent || edge?.distortedContent) continue;
                const srcType = edge?.sourceType || item.sourceType || raw.sourceType || '';
                if (srcType === 'RUMOR_FALSE' || srcType === 'INFERRED') continue;
                if (!hasDirectFactScoreSignal(item)) continue;
                const factId = item.factId || raw.factId || '';
                const fact = raw.fact || (factId ? graph?.facts?.get?.(factId) : null);
                if (fact && (fact.isFalseRumor || fact.inferenceTarget)) continue;
                const floor = Number.isInteger(fact?.messageId)
                    ? fact.messageId
                    : (Number.isInteger(item.messageId) ? item.messageId : null);
                if (floor === null || floor < 0) continue;
                const rawScore = Number(raw.score ?? item.score);
                if (!Number.isFinite(rawScore) || rawScore <= 0) continue;
                const score = Math.min(1, rawScore);
                const prev = scoreByFloor.get(floor) || 0;
                if (score > prev) scoreByFloor.set(floor, score);
            }
        }
    }
    const wideList = Array.isArray(wideCandidateFloorMaps)
        ? wideCandidateFloorMaps
        : (wideCandidateFloorMaps ? [wideCandidateFloorMaps] : []);
    for (const mapLike of wideList) {
        if (!mapLike || typeof mapLike !== 'object') continue;
        const entries = mapLike instanceof Map ? mapLike.entries() : Object.entries(mapLike);
        for (const [rawFloor, rawVal] of entries) {
            const floor = parseFloorKey(rawFloor);
            if (floor < 0) continue;
            const rawScore = Number(rawVal);
            if (!Number.isFinite(rawScore) || rawScore <= 0) continue;
            const damped = Math.min(1, rawScore * 0.85);
            const prev = scoreByFloor.get(floor) || 0;
            if (damped > prev) scoreByFloor.set(floor, damped);
        }
    }
    return scoreByFloor;
}

export function buildCommitmentHookBoostByFloor(graph, wokenEntries = [], cutoff = Infinity, baseHookMap = null) {
    const hookBoostByFloor = new Map();
    if (baseHookMap && typeof baseHookMap === 'object') {
        const baseEntries = baseHookMap instanceof Map ? baseHookMap.entries() : Object.entries(baseHookMap);
        for (const [rawFloor, rawBoost] of baseEntries) {
            const floor = parseFloorKey(rawFloor);
            if (floor < 0) continue;
            if (Number.isFinite(cutoff) && floor > cutoff) continue;
            const b = Number(rawBoost);
            if (!Number.isFinite(b) || b <= 0) continue;
            const clamped = Math.min(0.25, b);
            if (clamped > (hookBoostByFloor.get(floor) || 0)) hookBoostByFloor.set(floor, clamped);
        }
    }
    if (!graph || !Array.isArray(wokenEntries) || !wokenEntries.length) return hookBoostByFloor;
    for (const entry of wokenEntries) {
        const hit = entry?.hit || entry;
        const viewerId = entry?.npcId || '';
        const cmt = hit?.commitment || hit;
        const rawFid = cmt?.factId;
        if (!rawFid) continue;
        const fact = graph.facts?.get?.(rawFid) || graph.resolveFactRef?.(rawFid) || null;
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
        const floor = fact.messageId;
        if (!Number.isInteger(floor) || floor < 0) continue;
        if (Number.isFinite(cutoff) && floor > cutoff) continue;
        const isRestrictedFact = Boolean(fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget);
        if (viewerId) {
            if (fact.authorRevoked?.includes?.(viewerId)) continue;
            const edge = graph._evidenceAt?.(viewerId, fact.id, cutoff);
            if (edge && (edge.forgotten || edge.confidence === 0 || edge.conflictRumor || isEdgeLeakQuarantined(edge))) continue;
            if (isRestrictedFact && (!edge || edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED')) continue;
        }
        const rawScore = Number(hit?.score);
        const boost = Number.isFinite(rawScore) && rawScore > 0
            ? Math.min(0.22, Math.max(0.18, Math.round((0.18 + Math.min(1, rawScore / 10) * 0.04) * 1000) / 1000))
            : 0.18;
        if (boost > (hookBoostByFloor.get(floor) || 0)) hookBoostByFloor.set(floor, boost);
    }
    return hookBoostByFloor;
}

async function maybeRerankChronicles(chronicles, chronicleRecall, { queryText, querySegments, activeLabel, signal }) {
    if (
        typeof chronicleRecall?.rerankChronicles !== 'function' ||
        !chronicles ||
        chronicles.belowThreshold ||
        chronicles.meta?.isChitchat ||
        !(chronicles.shortlist?.length > 1) ||
        signal?.aborted
    ) {
        return chronicles;
    }
    let rr;
    try {
        rr = await chronicleRecall.rerankChronicles({
            queryText,
            querySegments,
            activeLabel,
            shortlist: chronicles.shortlist,
            maxSelect: chronicleRecall.maxCount,
            isAuthorized: () => !signal?.aborted
        });
    } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        return {
            ...chronicles,
            rerank: { used: false, fallback: true, reason: err?.message || 'error' }
        };
    }
    if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
    if (rr?.ok && rr.scoresByFloor && !rr.skipped) {
        return applyChronicleRerankSelection(chronicles, rr, {
            maxCount: chronicleRecall.maxCount,
            maxChars: chronicleRecall.maxChars,
            minRerankScore: chronicleRecall.minRerankScore
        });
    }
    if (rr?.fallback) {
        return {
            ...chronicles,
            rerank: { used: false, fallback: true, reason: rr.reason || '' }
        };
    }
    return chronicles;
}

function collectActiveCommitmentFactIds(graph, extraCommitments = []) {
    const ids = new Set();
    if (graph?.commitments instanceof Map) {
        for (const c of graph.commitments.values()) {
            if (!c || !c.factId) continue;
            if (['fulfilled', 'cancelled', 'breached'].includes(c.status)) continue;
            ids.add(c.factId);
        }
    }
    for (const hit of Array.isArray(extraCommitments) ? extraCommitments : []) {
        const fid = hit?.commitment?.factId || hit?.factId;
        if (fid) ids.add(fid);
    }
    return ids;
}

function prepareChronicleDedupContext(graph, recalledChronicles, extraCommitments = []) {
    const selected = Array.isArray(recalledChronicles?.selected) ? recalledChronicles.selected : [];
    if (!selected.length) return null;
    const expandedFloors = recalledChronicles.expandedFloors instanceof Set
        ? recalledChronicles.expandedFloors
        : new Set(selected.map(it => it?.floor).filter(fl => Number.isInteger(fl) && fl >= 0));
    if (!expandedFloors.size) return null;
    // factIdsCovered is a retrieval signal, not proof that the prose contains
    // every ordinary fact on this floor. Compare the actual visible segments.
    const segments = new Map();
    for (const item of selected) {
        const visible = item.visibleSegments || [{text:item.text}];
        segments.set(item.floor, visible.map(seg => ({
            text: comparableFactText(seg.text),
            recipients: seg.visibility === 'private' ? new Set(seg.recipients || []) : null,
            ids: new Set((seg.factIds || []).map(id => graph.resolveFactRef?.(id)?.id || id))
        })));
    }
    return { selected, expandedFloors, segments, commitmentFactIds:collectActiveCommitmentFactIds(graph, extraCommitments) };
}

function comparableFactText(value) {
    return String(value || '').replace(/\s+/gu, '').replace(/[。！.!]+$/u, '');
}

function chronicleContains(dedup, floor, id, text, owners) {
    const body = comparableFactText(text);
    if (!body || !owners.length) return false;
    return dedup?.segments.get(floor)?.some(seg => {
        if (seg.recipients && !owners.every(owner => seg.recipients.has(owner))) return false;
        if (seg.ids.has(id) || seg.text === body) return true;
        // A substring within a negation, question or longer claim isn't
        // enough to replace an independent memory.
        if (body.length < 6) return false;
        const start = seg.text.indexOf(body);
        const end = start + body.length;
        return start >= 0 && (!start || /[，,。！？；;：:]/u.test(seg.text[start - 1])) &&
            (end === seg.text.length || /[，,。！；;]/u.test(seg.text[end]));
    });
}

function shouldSuppressExpandedFloorFact(item, fact, edge, dedup, owners, isCore = false) {
    const floor = fact?.messageId ?? item?.messageId;
    if (!dedup?.expandedFloors.has(floor)) return false;
    if (!fact || !item || isCore || item.isCore || ['milestone', 'high'].includes(fact.importance) ||
        item.isSupersededInNpcMind || item.scoreBreakdown?.focusedPath) return false;
    if (fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length || fact?.inferenceTarget ||
        fact?.narrative || fact?.state || fact?.category === 'relation' || fact?.category === 'state') return false;
    if (!['ACTOR','WITNESS'].includes(item?.sourceType) || edge?.distortedContent || item.effectiveText !== fact?.content ||
        item.conflictRumor || edge?.conflictRumor || item.epistemicNote || item.globallyOutdatedButNpcUnaware ||
        item.drilledDetails?.length || dedup.commitmentFactIds.has(fact.id)) return false;
    // Shared rows never render second-order notes. Only keep a separate
    // row when it adds another perspective the reader would otherwise lose.
    if (item.injectSecondOrder && item.secondOrderAware?.some(a => a.stance || !owners.includes(a.npcId))) return false;
    return chronicleContains(dedup, floor, fact.id, item.effectiveText, owners);
}

function writeChronicleTelemetry(outMeta, selected, chronicleBlock, dedupedCount, rawResult = null) {
    if (!outMeta || typeof outMeta !== 'object') return;
    const rows = Array.isArray(selected) ? selected : [];
    // Never serialize the delivery evidence into logs, score requests or saves.
    if (rows.length && rawResult?.perspective) Object.defineProperty(outMeta, 'delivery', {
        value: { perspective:rawResult.perspective, floors:rows.map(it => it.floor), block:chronicleBlock },
        enumerable:false, configurable:true
    });
    outMeta.chronicleCount = rows.length;
    outMeta.chronicleChars = chronicleBlock.length;
    outMeta.chronicleFloors = rows.map(it => it.floor);
    outMeta.chronicleExpandedDedupedFacts = dedupedCount;
    const totalEligible = Number(rawResult?.totalEligible);
    outMeta.chronicleTotalEligible = Number.isFinite(totalEligible) && totalEligible >= rows.length ? Math.trunc(totalEligible) : rows.length;
    outMeta.chronicleBelowThreshold = Boolean(rawResult?.belowThreshold);
    const bridgeCount = rawResult?.bridgeFloors instanceof Set
        ? rawResult.bridgeFloors.size
        : (Number.isFinite(Number(rawResult?.meta?.bridgeCount))
            ? Math.max(0, Math.trunc(Number(rawResult.meta.bridgeCount)))
            : rows.filter(it => it?.reason === 'recent_bridge').length);
    outMeta.chronicleBridgeCount = bridgeCount;
    outMeta.chronicleRerankUsed = Boolean(rawResult?.rerank?.used);
    outMeta.chronicleRerankCached = Boolean(rawResult?.rerank?.cached);
    outMeta.chronicleRerankFallback = Boolean(rawResult?.rerank?.fallback);
    outMeta.chronicleHookBoostedCount = Math.max(0, Math.trunc(Number(rawResult?.meta?.hookBoostedCount) || 0));
    outMeta.chronicleCoreferenceBoosted = Boolean(rawResult?.meta?.coreferenceBoosted);
    outMeta.chronicleRareCharHits = Math.max(0, Math.trunc(Number(rawResult?.meta?.rareCharHits) || 0));
    outMeta.chronicleItems = rows.slice(0, 30).map(it => {
        const segs = Array.isArray(it.visibleSegments) ? it.visibleSegments : [];
        return {
            floor: it.floor,
            codeIndex: String(it.codeIndex || '').slice(0, 48),
            storyTime: String(it.storyTime || '').slice(0, 80),
            location: String(it.location || '').slice(0, 80),
            overview: String(it.overview || '').slice(0, 140),
            chars: typeof it.text === 'string' ? it.text.length : 0,
            score: Number.isFinite(Number(it.score)) ? Math.round(Number(it.score) * 1000) / 1000 : 0,
            reason: String(it.reason || '').slice(0, 40),
            hasPrivate: segs.some(seg => seg?.visibility === 'private'),
            hiddenPrivateCount: Math.max(0, Math.trunc(Number(it.hiddenPrivateCount) || 0))
        };
    });
}

// Relationship quotations must be revalidated for delivery, but are not
// extra search results and must not inflate recall counts or AI scoring.
function trackRelationQuotes(meta, owner, quotes) {
    if (!meta || !quotes?.length) return;
    if (!meta.relationEvidence) Object.defineProperty(meta, 'relationEvidence', {
        value: [], enumerable: false, configurable: true
    });
    meta.relationEvidence.push([owner, quotes]);
}

// Use only an already verified, outgoing relationship. Never pull in the
// other person's impression or the objective version behind a retelling.
function relationBasis(graph, r, {owner, cutoff, shown, chronicles, quoted}) {
    if (!r.keyFactIds?.length) return '';
    for (const id of r.keyFactIds.slice().reverse()) {
        const f = graph.facts.get(id);
        if (!f || f.isSecret || f.subtle || f.requiresAbilities?.length || f.inferenceTarget ||
            f.authorOriginalContent || f.evidenceIssue || f.messageId > cutoff || f.sourceDeleted ||
            graph.isFactSourceDeleted?.(f) || f.authorRevoked?.includes(owner)) continue;
        const edge = graph._evidenceAt(owner,id,cutoff);
        if (!edge || edge.forgotten || edge.confidence === 0 || isEdgeLeakQuarantined(edge)) continue;
        const text = graph._safeRelationText(edge.distortedContent || f.content);
        if (!text || !text.includes(r.target) || /[<>\r\n]/.test(text)) continue;
        if (shown.has(id) || chronicleContains(chronicles, f.messageId, id, text, [owner])) continue;
        if (text.length > 72 || f.narrative || f.state || f.supersededBy || edge.conflictRumor) continue;
        const label = edge.sourceType === 'INFERRED' ? '本人推测' :
            (['HEARSAY', 'RUMOR_FALSE'].includes(edge.sourceType) || edge.distortedContent) ? '仅听说，未核实' :
            ['ACTOR', 'WITNESS'].includes(edge.sourceType) ? '相关经历' : '';
        if (!label) continue;
        shown.add(id);
        quoted.push({factId: id});
        return label + '：' + text;
    }
    return '';
}

function perspectiveCue(item, fact) {
    if (item.isSupersededInNpcMind) return ' · 本人已知后有变化';
    if (item.globallyOutdatedButNpcUnaware || fact?.state || fact?.category === 'state') return ' · 本人最后所知';
    if (item.sourceType === 'INFERRED' || item.sourceType === 'RUMOR_FALSE') return ' · 不作定论';
    if (item.sourceType === 'HEARSAY') return ' · 仅知所闻版本';
    return '';
}

function formatRelationBrief(graph, r, context) {
    const kind = typeof r?.kind === 'string' ? r.kind.trim() : '';
    const stance = typeof r?.stance === 'string' ? r.stance.trim() : '';
    const trust = typeof r?.trust === 'string' ? r.trust.trim() : '';
    const addressAs = typeof r?.addressAs === 'string' ? r.addressAs.trim() : '';
    const targetName = String(r?.target || '').trim();
    const addressVariants = Array.isArray(r?.addressVariants)
        ? r.addressVariants.map(v => String(v || '').trim()).filter(v => v && v !== addressAs && v !== targetName)
        : [];
    const note = String(r.note || '').trim() || relationBasis(graph, r, context);
    const polLabel = !stance && r?.polarity && r.polarity !== 'neutral' ? relationPolarityLabel(r.polarity) : '';
    const headParts = [];
    if (kind) headParts.push(kind);
    if (stance && stance !== kind) headParts.push(stance);
    else if (polLabel && polLabel !== kind) headParts.push(polLabel);
    const labelHead = headParts.join('·');
    const summaryBase = [labelHead, trust].filter(Boolean).join('/');
    const addrPart = addressAs && addressAs !== targetName ? `称呼${formatAddressWithVariants(addressAs, addressVariants)}` : '';
    const summary = [summaryBase, addrPart].filter(Boolean).join('·') || '关注';
    const refIds = Array.isArray(r?.keyFactIds)
        ? r.keyFactIds
            .map(fid => graph?.facts?.get?.(fid))
            .filter(Boolean)
            .map(f => f.shortId || f.id)
            .slice(0, 3)
        : [];
    const refTag = refIds.length ? ` [关联 ${refIds.join(', ')}]` : '';
    return `${r.target}（${summary}${note ? `：${note}` : ''}）${refTag}`;
}

function hasPresence(pres, id) {
    if (!pres) return false;
    if (typeof pres.has === 'function') return pres.has(id);
    if (Array.isArray(pres)) return pres.includes(id);
    return false;
}

function presenceSize(pres) {
    if (!pres) return 0;
    if (typeof pres.size === 'number') return pres.size;
    if (Array.isArray(pres)) return pres.length;
    return 0;
}

function isSecretUnseenEvent(graph, ev, speakerId, cutoff) {
    if (!ev?.id || !graph?.facts?.size) return false;
    let hasFacts = false;
    let allSecret = true;
    for (const f of graph.facts.values()) {
        if (!f || f.eventId !== ev.id || f.sourceDeleted || graph.isFactSourceDeleted?.(f)) continue;
        hasFacts = true;
        if (!f.isSecret) {
            allSecret = false;
            break;
        }
        const edge = graph._evidenceAt?.(speakerId, f.id, cutoff);
        if (edge && !edge.forgotten && edge.confidence !== 0) {
            allSecret = false;
            break;
        }
    }
    return hasFacts && allSecret;
}

function canSpeakerKnowEvidenceRecord(graph, speakerId, { source, floor, originEvent, evidenceFactId }, cutoff) {
    if (source === 'manual' || source === 'lorebook') return true;
    if (evidenceFactId) {
        const edge = graph._evidenceAt?.(speakerId, evidenceFactId, cutoff);
        if (edge && !edge.forgotten && edge.confidence !== 0) return true;
        if (edge && (edge.forgotten || edge.confidence === 0)) return false;
        const fact = graph.facts?.get?.(evidenceFactId);
        if (fact) {
            if (fact.isSecret || fact.subtle || fact.requiresAbilities?.length) return false;
            if (fact.authorRevoked?.includes?.(speakerId)) return false;
            if (Number.isInteger(fact.messageId) && fact.messageId > cutoff) return false;
            const factEv = fact.eventId ? graph.events?.get?.(fact.eventId) : null;
            if (factEv && Array.isArray(factEv.participants) && factEv.participants.length > 0 && !factEv.participants.includes(speakerId)) {
                return false;
            }
        }
    }
    const ev = originEvent ? graph.events?.get?.(originEvent) : null;
    if (ev && Array.isArray(ev.participants) && ev.participants.length > 0) {
        return ev.participants.includes(speakerId) && !isSecretUnseenEvent(graph, ev, speakerId, cutoff);
    }
    const floorPres = Number.isInteger(floor) ? graph.messagePresence?.get?.(floor) : null;
    if (presenceSize(floorPres) > 0) {
        return hasPresence(floorPres, speakerId);
    }
    return true;
}

function canSpeakerKnowIncomingAddress(graph, speakerId, rawRel, cutoff) {
    if (!rawRel) return false;
    const revs = Array.isArray(rawRel.revisions) ? rawRel.revisions : [];
    let lastAddrRev = null;
    for (const rev of revs) {
        if (rev.floor > cutoff) break;
        if (rev.remove) { lastAddrRev = null; continue; }
        if (rev.next && Object.hasOwn(rev.next, 'addressAs')) {
            lastAddrRev = rev;
        }
    }
    if (!lastAddrRev) return true;
    return canSpeakerKnowEvidenceRecord(graph, speakerId, {
        source: lastAddrRev.source,
        floor: lastAddrRev.floor,
        originEvent: lastAddrRev.originEvent,
        evidenceFactId: lastAddrRev.next?.evidenceFactId
    }, cutoff);
}

// Epistemic-safe incoming address hints: expose how present or known non-archived
// counterparts address the speaker, never leaking absent strangers or private nicknames.
function selectIncomingAddressHints(graph, speakerId, cutoff, {
    presentNpcs = [],
    queryText = '',
    readVoiceSource = null,
    maxCount = 3
} = {}) {
    if (!graph?.npcs?.has(speakerId)) return [];
    const speakerNpc = graph.npcs.get(speakerId);
    const speakerName = String(speakerNpc?.name || speakerId).trim();
    const speakerIsProtag = Boolean(speakerNpc?.isProtagonist || graph.isProtagonistId?.(speakerId));
    const speakerIsMask = isDisguise(speakerId);
    const activeProtagId = Number.isFinite(cutoff)
        ? (graph.personaIdAtFloor?.(cutoff) || graph.activePersonaId || null)
        : (graph.activePersonaId || null);

    const presentSet = new Set();
    for (const raw of Array.isArray(presentNpcs) ? presentNpcs : []) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const rid = graph.npcs.has(raw) ? raw : graph.resolveNpcId?.(raw);
        if (rid && rid !== speakerId && graph.npcs.has(rid)) presentSet.add(rid);
    }

    const knownSet = new Set(presentSet);
    const outRaw = graph.getNpcRelationsAtFloor?.(speakerId, cutoff, true, readVoiceSource) || {};
    for (const targetKey of Object.keys(outRaw)) {
        if (!targetKey || targetKey.startsWith('@user:')) continue;
        if (graph.npcs.has(targetKey)) {
            if (targetKey !== speakerId) knownSet.add(targetKey);
        } else if (/^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(targetKey) && activeProtagId && activeProtagId !== speakerId) {
            knownSet.add(activeProtagId);
        } else {
            const rid = graph.resolveNpcId?.(targetKey);
            if (rid && rid !== speakerId && graph.npcs.has(rid)) knownSet.add(rid);
        }
    }
    for (const ev of graph.events?.values?.() || []) {
        if (!ev || ev.sourceDeleted || graph.isEventSourceDeleted?.(ev)) continue;
        if (Number.isInteger(ev.messageId) && ev.messageId > cutoff) continue;
        if (!Array.isArray(ev.participants) || !ev.participants.includes(speakerId)) continue;
        if (isSecretUnseenEvent(graph, ev, speakerId, cutoff)) continue;
        for (const p of ev.participants) {
            if (p && p !== speakerId && graph.npcs.has(p)) knownSet.add(p);
        }
    }
    for (const [fl, pres] of graph.messagePresence?.entries?.() || []) {
        if (Number.isInteger(fl) && fl > cutoff) continue;
        if (!hasPresence(pres, speakerId)) continue;
        for (const p of pres) {
            if (p && p !== speakerId && graph.npcs.has(p)) knownSet.add(p);
        }
    }

    if (!knownSet.size) return [];

    const qLower = String(queryText || '').toLowerCase();
    const hits = [];
    const maskLeaks = (term, fromId) => {
        if (!speakerIsMask || !term) return false;
        for (const otherId of graph.npcs.keys()) {
            if (otherId !== speakerId && otherId !== fromId && containsLabel(term, otherId)) {
                return true;
            }
        }
        return false;
    };
    for (const fromId of knownSet) {
        if (!fromId || fromId === speakerId || fromId.startsWith('@user:')) continue;
        if (graph.archivedNpcs?.has(fromId) || graph.isNpcArchived?.(fromId)) continue;
        if (graph.excludedNpcs?.has(fromId) || graph.findExcludedNpc?.(fromId)) continue;
        const fromNpc = graph.npcs.get(fromId);
        if (!fromNpc) continue;
        if (fromNpc.isProtagonist && activeProtagId && fromId !== activeProtagId) continue;

        const fromRels = graph.getNpcRelationsAtFloor?.(fromId, cutoff, true, readVoiceSource) || {};
        let targetKey = Object.hasOwn(fromRels, speakerId) ? speakerId : '';
        if (!targetKey && speakerIsProtag && (!activeProtagId || activeProtagId === speakerId) && Object.hasOwn(fromRels, '玩家')) {
            targetKey = '玩家';
        }
        if (!targetKey) continue;
        const rel = fromRels[targetKey];
        const rawStoredRel = fromNpc.relations?.[targetKey];

        let rawAddr = '';
        let rawVariants = [];
        if (Array.isArray(rawStoredRel?.addressLog) && rawStoredRel.addressLog.length) {
            const visibleUsage = computeAddressUsage(rawStoredRel.addressLog, {
                asOfFloor: cutoff,
                fallbackTerm: '',
                filterEntry: e => {
                    if (!e) return false;
                    if (e.clear) return true;
                    if (e.originEvent) {
                        const ev = graph.events?.get?.(e.originEvent);
                        if (!ev || ev.sourceDeleted || graph.isEventSourceDeleted?.(ev)) return false;
                    }
                    return canSpeakerKnowEvidenceRecord(graph, speakerId, e, cutoff);
                }
            });
            rawAddr = visibleUsage.primary ? graph._safeRelationText(visibleUsage.primary) : '';
            rawVariants = (visibleUsage.variants || [])
                .map(v => graph._safeRelationText(v))
                .filter(v => v && v !== rawAddr && v !== speakerName && v !== speakerId && !maskLeaks(v, fromId));
        } else {
            rawAddr = typeof rel?.addressAs === 'string' ? graph._safeRelationText(rel.addressAs) : '';
            if (rawAddr && !canSpeakerKnowIncomingAddress(graph, speakerId, rawStoredRel, cutoff)) {
                rawAddr = '';
            }
        }
        if (!rawAddr || rawAddr === speakerName || rawAddr === speakerId) continue;
        if (maskLeaks(rawAddr, fromId)) continue;

        const fromLabel = String(fromNpc.name || fromId).trim();
        let priority = 0;
        if (presentSet.has(fromId)) priority += 3;
        if (fromLabel.length >= 2 && qLower.includes(fromLabel.toLowerCase())) priority += 2;
        if (activeProtagId && fromId === activeProtagId) priority += 1.5;

        hits.push({
            from: fromId,
            fromLabel,
            addressAs: rawAddr,
            addressVariants: rawVariants,
            updatedAtMsg: Number.isInteger(rel.updatedAtMsg) ? rel.updatedAtMsg : -1,
            priority
        });
    }

    hits.sort((a, b) => (b.priority - a.priority) || (b.updatedAtMsg - a.updatedAtMsg) || a.fromLabel.localeCompare(b.fromLabel, 'zh'));
    return hits.slice(0, maxCount);
}

// An async retrieval may have completed before an edit, swipe or lapse.
// Validate the actual visible account before rendering cached text.
export function _liveRecall(graph, npc, item, floor) {
    const fact = graph.facts.get(item?.factId);
    if (!fact) return !item?.scoreBreakdown; // detached formatting input
    const edge = graph._evidenceAt(npc, fact.id, floor);
    if (!edge || isEdgeLeakQuarantined(edge) || (edge.distortedContent || fact.content) !== item.effectiveText ||
        edge.sourceType !== item.sourceType || (edge.sourceNpc || '') !== (item.sourceNpc || '') ||
        (item.learnedAtMsg != null && item.learnedAtMsg !== edge.learnedAtMsg) ||
        (item.confidence != null && item.confidence !== edge.confidence)) return false;
    const rumor = item.conflictRumor;
    return !rumor || (edge.conflictRumor?.distortedContent === rumor.distortedContent &&
        edge.conflictRumor?.sourceNpc === rumor.sourceNpc && edge.conflictRumor?.learnedAtMsg === rumor.learnedAtMsg);
}

/**
 * 将检索结果格式化为注入模型的双界认知边界 XML 提示词块
 */
export function buildEpistemicPrompt(graph, { npcId, readVoiceSource, skipEmpty=false, activeFacts = [], coreFacts = [], historicalFacts = [], maxPromptChars = 3200, recallOptions = null, customPrompts = null, outEmittedFacts = null, outHistoricalFactIds = null, outEmittedHistorical = null, outCommitmentReminders = null, outFocusLines = null, outReunionAnchors = null, outMeta = null, recalledChronicles = null, wokenCommitments: precomputedWokenCommitments = null, compactRules = false, queryContext = null, presetCalendar = false, visibleFullFloors = null, hiddenFloorCeiling = null, queryText = '' }) {
    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);
    const resolvedNpc = graph.resolveNpcId(npcId);
    if (graph.archivedNpcs.has(resolvedNpc)) return '';
    const enrichForSort = (item) => {
        const fact = graph.facts.get(item.factId);
        const edge = graph._evidenceAt(resolvedNpc, item.factId, queryContext?.currentMsgId ?? Infinity);
        return {
            item,
            fact: fact || {
                id: item.factId,
                messageId: item.messageId,
                orderIndex: item.orderIndex ?? 0,
                timestamp: item.timestamp
            },
            edge: edge || { learnedAtMsg: item.learnedAtMsg }
        };
    };

    const isLiveItem = item => graph._liveRecall(resolvedNpc, item, queryContext?.currentMsgId ?? Infinity);
    const coreById = new Map();
    for (const item of coreFacts) {
        if (item?.factId && isLiveItem(item)) coreById.set(item.factId, item);
    }
    for (const item of activeFacts) {
        if (item?.isCore && item?.factId && !coreById.has(item.factId) && isLiveItem(item)) {
            coreById.set(item.factId, item);
        }
    }
    const coreIdSet = new Set(coreById.keys());
    const sortedCore = [...coreById.values()].map(enrichForSort).sort(compareFactsChronologically);
    const rawSortedActive = activeFacts.filter(item => !coreIdSet.has(item?.factId) && isLiveItem(item)).map(enrichForSort).sort(compareFactsChronologically);
    const sortedHist = historicalFacts.filter(isLiveItem).map(enrichForSort).sort(compareFactsChronologically);

    const formatSource = (f) => {
        if (f.sourceType === 'ACTOR') return '亲身经历';
        if (f.sourceType === 'WITNESS') return '亲眼目击';
        if (f.sourceType === 'INFERRED') return '据本人线索推测，尚待证实';
        if (f.sourceType === 'RUMOR_FALSE') return `未证实的传言(听${f.sourceNpc || '他人'}说，非亲见)`;
        return `听【${f.sourceNpc || '他人'}】转述(可信度${Math.round((f.confidence ?? 0.8) * 100)}%)`;
    };

    const currentStoryTime = graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '';
    const currentFloor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : null;

    const formatLine = ({ item: f, fact, edge }, i, prefix = '') => {
        const hopTag = f.isHopExpanded && !f.isSiblingPulled ? ' [关联记忆]' : '';
        const shortId = f.shortId || fact?.shortId || f.factId;
        const timeLabel = f.sourceType === 'RUMOR_FALSE' ? '未经核实' :
            formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
        const conflictNote = f.conflictRumor
            ? `（注：后续曾听闻来自 ${f.conflictRumor.sourceNpc || '他人'} 的冲突传言：“${f.conflictRumor.distortedContent}”，与本人亲历不符/真伪存疑）`
            : '';
        const tomNote = (rOpts.theoryOfMind && f.injectSecondOrder && Array.isArray(f.secondOrderAware) && f.secondOrderAware.length)
            ? `（${f.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
            : '';
        const evoNote = f.epistemicNote ? `（${f.epistemicNote}）` : '';
        const account = f.sourceType === 'RUMOR_FALSE'
            ? `我只听${f.sourceNpc || '别人'}说过：“${f.effectiveText}”我没有亲眼见过，不能确定。`
            : f.effectiveText;
        return escapeXmlCloseTags(`${prefix}${i + 1}. [${timeLabel} | ${formatSource(f)}${perspectiveCue(f, fact)}${hopTag}${threadHint(f)} | id=${shortId}] ${account}${conflictNote}${evoNote}${tomNote}`);
    };

    const tightBudget = maxPromptChars < 512;
    const timelineHeader = !presetCalendar && graph.timeAnchor?.baseLabel && !tightBudget
        ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(graph.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
        : '';

    const retrievalCutoff = Number.isFinite(queryContext?.currentMsgId) ? queryContext.currentMsgId : Infinity;
    const profInfo = profileForSpeaker(graph, resolvedNpc, retrievalCutoff);
    const rawSupplemental = [];
    const cardLines = [];
    if (profInfo.publicText) cardLines.push(`【当前角色固有档案】：${escapeXmlCloseTags(profInfo.publicText)}`);
    if (profInfo.privateText) cardLines.push(`【当前角色内在底细（仅本人可见）】：${escapeXmlCloseTags(profInfo.privateText)}`);
    rawSupplemental.push(...cardLines);
    const wokenCommitments = Array.isArray(precomputedWokenCommitments)
        ? precomputedWokenCommitments
        : graph.getProactiveCommitmentsForNpc(resolvedNpc, {
            autoCommitments:recallOptions?.autoCommitments, commitmentCooldown:recallOptions?.commitmentCooldown,
            currentMsgId: retrievalCutoff,
            queryText: queryContext?.queryText || '',
            presentNpcs: queryContext?.presentNpcs || [],
            currentLocation: queryContext?.currentLocation || '',
            currentStoryTime: graph.calendarAt(retrievalCutoff,presetCalendar)
        });
    const reminders = wokenCommitments.map(hit=>graph._commitmentHint(resolvedNpc,hit));
    rawSupplemental.unshift(...reminders.map(r=>r.line));

    const chronicleDedupCtx = prepareChronicleDedupContext(graph, recalledChronicles, wokenCommitments);
    const chronicleBlock = chronicleDedupCtx ? formatChronicleInjectionBlock(chronicleDedupCtx.selected) : '';
    let chronicleExpandedDedupedFacts = 0;
    const sortedActive = chronicleDedupCtx
        ? rawSortedActive.filter(entry => {
            if (shouldSuppressExpandedFloorFact(entry.item, entry.fact, entry.edge, chronicleDedupCtx, [resolvedNpc])) {
                chronicleExpandedDedupedFacts++;
                return false;
            }
            return true;
        })
        : rawSortedActive;

    const relsAtCutoff = graph.getPromptRelationsAtFloor(resolvedNpc, retrievalCutoff, readVoiceSource);
    const activeProtag = graph.activePersonaId ? graph.npcs.get(graph.activePersonaId) : null;
    const priorityTargets = activeProtag ? [activeProtag.id, activeProtag.name].filter(Boolean) : [];
    const singleAudience = relationAudience(graph, resolvedNpc, retrievalCutoff, queryContext?.queryText || queryText, queryContext?.presentNpcs || []);
    const pickedRelations = selectSubjectiveRelations(relsAtCutoff, {
        presentNpcs: singleAudience,
        queryText: queryContext?.queryText || '',
        priorityTargets,
        maxCount: 4
    });
    const relationQuotes = [];
    let relationLine = '';
    if (pickedRelations.length) {
        const shown = new Set([...sortedCore, ...sortedActive, ...sortedHist].map(e => e.item.factId));
        const context = {owner: resolvedNpc, cutoff: retrievalCutoff, shown, chronicles: chronicleDedupCtx, quoted: relationQuotes};
        const relText = pickedRelations.map(r => formatRelationBrief(graph, r, context)).join('；');
        relationLine = `【${escapeXmlCloseTags(resolvedNpc)} 的单向主观关系印象（仅本人视角）】：${escapeXmlCloseTags(relText)}`;
        rawSupplemental.push(relationLine);
    }
    const incomingAddresses = selectIncomingAddressHints(graph, resolvedNpc, retrievalCutoff, {
        presentNpcs: singleAudience,
        queryText: queryContext?.queryText || queryText || '',
        readVoiceSource,
        maxCount: 3
    });
    if (incomingAddresses.length) {
        const inAddrText = incomingAddresses
            .map(a => `${a.fromLabel}称你${formatAddressWithVariants(a.addressAs, a.addressVariants)}`)
            .join('；');
        rawSupplemental.push(`【他人称呼】：${escapeXmlCloseTags(inAddrText)}`);
    }
    const npcObjForChap = graph.npcs.get(resolvedNpc);
    const pickedChapters = selectRelevantNpcChapters(npcObjForChap?.chapters, {
        queryText: queryContext?.queryText || '',
        currentMsgId: retrievalCutoff,
        maxChapters: 2,
        graph: graph,
        npcId: resolvedNpc
    });
    if (pickedChapters.length) {
        const chapLines = pickedChapters
            .map(ch => `- [${ch.title}] ${ch.summary}`)
            .join('\n');
        rawSupplemental.push(`【${escapeXmlCloseTags(resolvedNpc)} 的主观阶段记忆结晶（仅本人视角）】：\n${escapeXmlCloseTags(chapLines)}`);
    }
    if (!tightBudget && rOpts.reunionAnchor !== false && Number.isInteger(retrievalCutoff)) {
        const reunion = computeReunionAnchor(graph, resolvedNpc, retrievalCutoff, {
            presentNpcs: queryContext?.presentNpcs || [],
            currentStoryTime: graph.calendarAt?.(retrievalCutoff, presetCalendar) || currentStoryTime,
            presetCalendar
        });
        if (reunion?.line) {
            rawSupplemental.unshift(reunion.line);
            if (Array.isArray(outReunionAnchors)) outReunionAnchors.push(reunion);
        }
    }
    if (!tightBudget && sortedActive.length) {
        const openDoubts = collectOpenEpistemicQuestions(graph, resolvedNpc, sortedActive.map(e => e.item), retrievalCutoff, { maxItems: 2 });
        if (openDoubts.length) {
            rawSupplemental.push(`【${escapeXmlCloseTags(resolvedNpc)} 当前未解疑问与信息差】：${escapeXmlCloseTags(openDoubts.join('；'))}`);
        }
    }

    const guard = !tightBudget && questionGuard(queryContext?.queryText, sortedActive);
    const effectiveCustomPrompts = customPrompts || recallOptions?.customPrompts || null;
    const customSingleRules = resolveCustomPrompt(effectiveCustomPrompts, 'recallSingleRules', '');
    const resolvedNpcEsc = escapeXmlCloseTags(resolvedNpc);
    const singleRulesBody = customSingleRules
        ? interpolatePromptTemplate(customSingleRules, { npcName: resolvedNpcEsc }).replace(/<\/epistemic_long_term_memory\s*>/gi, '')
        : interpolatePromptTemplate(DEFAULT_RECALL_SINGLE_RULES, { npcName: resolvedNpcEsc });
    const footer = (!customSingleRules && (compactRules || tightBudget)
        ? [
            `【知情锚定】：${resolvedNpcEsc} 按最后所知接戏；传闻留出处、离场变化需新证据，自然回应不报编号或规则。`,
            ...(guard ? [guard] : []),
            `</epistemic_long_term_memory>`
        ]
        : [
            singleRulesBody,
            ...(guard ? [guard] : []),
            `</epistemic_long_term_memory>`
        ]).join('\n');

    const factsSectionTitle = `【${escapeXmlCloseTags(resolvedNpc)} 的当前有效认知子图（按事件发生先后从早到晚排列，越靠后越新）】：`;
    const makeHeader = supplements => [
        `[HARO CHARACTER KNOWLEDGE]`,
        `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
        `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
        ...supplements,
        ...(timelineHeader ? [timelineHeader] : []),
        factsSectionTitle
    ].join('\n');
    const baseOverhead = makeHeader([]).length + footer.length + 28;
    if (baseOverhead > maxPromptChars) return '';
    if (outMeta && (recalledChronicles || chronicleDedupCtx)) {
        writeChronicleTelemetry(outMeta, chronicleDedupCtx?.selected || [], chronicleBlock, chronicleExpandedDedupedFacts, recalledChronicles);
    }
    const totalAvail = Math.max(0, maxPromptChars - baseOverhead);
    const coreTitle = '【⭐ 核心记忆（常驻置顶）】：';
    const selection = selectSpeakerBudget({
        sortedActive, sortedCore, totalAvail, maxPromptChars, coreTitle, formatLine,
        rawSupplemental, cardLines, visibleFullFloors, hiddenFloorCeiling
    });
    const { profileLines, picked, budget } = selection;
    let used = selection.used;
    // A quoted basis goes through the same last-moment evidence validation
    // as ordinary facts, only when the whole relationship line survived.
    if (profileLines.includes(relationLine)) trackRelationQuotes(outMeta, resolvedNpc, relationQuotes);
    for (const [i, reminder] of reminders.entries()) {
        if (!profileLines.includes(reminder.line)) continue;
        if (Array.isArray(outCommitmentReminders)) outCommitmentReminders.push(reminder);
        outFocusLines?.push(focusPromise(reminder, wokenCommitments[i].commitment));
    }
    const header = makeHeader(profileLines);
    const selectedCore = [];
    const selectedActive = [];
    const selectedHist = [];
    for (const { entry, line } of selection.core) {
        selectedCore.push(line);
        outFocusLines?.push(focusFact(graph, line, [resolvedNpc], entry.item, threadHint(entry.item)));
        if (Array.isArray(outEmittedFacts)) {
            outEmittedFacts.push({ factId: entry.item.factId, entities: entry.item.entities, rareTerms: entry.item.rareTerms });
        }
    }
    picked.sort(compareFactsChronologically);
    // 事件段标题只用余量，并且至少两条真正入选。
    const epCounts = new Map();
    if (rOpts.episodeHeaders) {
        for (const {item} of picked) {
            if (item.episodeId && item.episodeTitle) {
                epCounts.set(item.episodeId, (epCounts.get(item.episodeId) || 0) + 1);
            }
        }
    }
    let lastEmittedEpId = '';
    let drillBudgetUsed = 0;
    const MAX_DRILL_BUDGET = 320;
    for (const [i, entry] of picked.entries()) {
        const {item} = entry;
        if (epCounts.get(item.episodeId) >= 2 && item.episodeId !== lastEmittedEpId) {
            const heading = escapeXmlCloseTags(`【事件段 · ${item.episodeTitle}】`);
            if (used + heading.length + 1 <= budget) {
                selectedActive.push(heading);
                used += heading.length + 1;
                lastEmittedEpId = item.episodeId;
            }
        }
        const line = formatLine(entry, i);
        selectedActive.push(line);
        outFocusLines?.push(focusFact(graph, line, [resolvedNpc], item, threadHint(item)));
        if (Array.isArray(outEmittedFacts)) {
            outEmittedFacts.push({factId: item.factId, entities: item.entities, rareTerms: item.rareTerms});
        }
        if (Array.isArray(item.drilledDetails) && item.drilledDetails.length > 0) {
            for (const dc of item.drilledDetails) {
                const dShortId = dc.shortId || dc.factId;
                const dLine = escapeXmlCloseTags(`  ↳ [细节补充 · 第${dc.messageId}楼 | id=${dShortId}] ${dc.effectiveText}`);
                if (drillBudgetUsed + dLine.length <= MAX_DRILL_BUDGET && used + dLine.length + 1 <= budget) {
                    selectedActive.push(dLine);
                    used += dLine.length + 1;
                    drillBudgetUsed += dLine.length + 1;
                }
            }
        }
    }

    const histTitle = '\n【该角色已知晓的过往旧状态（按发生先后从早到晚排列，已被新事实取代）】：';
    if (sortedHist.length > 0 && used + histTitle.length < budget) {
        used += histTitle.length;
        for (let i = 0; i < sortedHist.length; i++) {
            const { item, fact, edge } = sortedHist[i];
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
            const line = escapeXmlCloseTags(`${i + 1}. [旧记忆@${timeLabel} | ${formatSource(item)}] ${item.effectiveText}`);
            if (used + line.length + 1 <= budget) {
                selectedHist.push(line);
                if (Array.isArray(outHistoricalFactIds)) outHistoricalFactIds.push(item.factId);
                if (Array.isArray(outEmittedHistorical)) outEmittedHistorical.push({ factId: item.factId, entities: item.entities });
                used += line.length + 1;
            } else {
                break;
            }
        }
    }

    const coreBlock = selectedCore.length ? `${coreTitle}\n${selectedCore.join('\n')}` : '';
    const activeBlock = selectedActive.length
        ? selectedActive.join('\n')
        : (selectedCore.length || chronicleBlock ? '' : '（暂无与当前话题相关的已知事实）');
    const historyBlock = selectedHist.length ? `${histTitle}\n${selectedHist.join('\n')}` : '';
    const narratorQuery = typeof queryText === 'string' && queryText.trim()
        ? queryText
        : (typeof queryContext?.queryText === 'string' ? queryContext.queryText : (typeof queryContext?.turnText === 'string' ? queryContext.turnText : ''));
    const basePrompt = [header, coreBlock, activeBlock, historyBlock, footer].filter(Boolean).join('\n');
    const narratorBlock = narratorQuery
        ? graph.buildNarratorBlock(narratorQuery, queryContext?.currentMsgId ?? Infinity, Math.max(0, maxPromptChars - basePrompt.length - 1), { presetCalendar, visibleFullFloors })
        : '';

    // Decide once after perspective checks and budgeting. Voice-only roles
    // may have context even when the current turn recalls no individual fact.
    if (skipEmpty && !profileLines.length && !selectedCore.length && !selectedActive.length &&
        !selectedHist.length && !narratorBlock && !chronicleBlock) return '';

    let prompt;
    if (chronicleBlock) {
        // Place chronicles right after character profiles/relations and BEFORE commitments/atomic facts/secrets,
        // using their independent recallMaxChars budget (never subtracted from maxPromptChars).
        const reminderLineSet = new Set(reminders.map(r => r.line));
        const preChronicleLines = profileLines.filter(line => !reminderLineSet.has(line));
        const commitmentLines = profileLines.filter(line => reminderLineSet.has(line));
        const hasAtomicSection = Boolean(coreBlock || activeBlock || historyBlock);
        const headerBeforeChronicles = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
            `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
            ...preChronicleLines,
            ...(timelineHeader ? [timelineHeader] : [])
        ].join('\n');
        const postChronicleHeader = [
            ...commitmentLines,
            ...(hasAtomicSection ? [factsSectionTitle] : [])
        ].join('\n');
        prompt = [headerBeforeChronicles, chronicleBlock, postChronicleHeader, coreBlock, activeBlock, historyBlock, narratorBlock, footer].filter(Boolean).join('\n');
    } else {
        prompt = [header, coreBlock, activeBlock, historyBlock, narratorBlock, footer].filter(Boolean).join('\n');
    }

    const path = picked.filter(({item}) => item.scoreBreakdown?.focusedPath)
        .sort((a,b) => a.item.scoreBreakdown.focusedPath - b.item.scoreBreakdown.focusedPath)
        .map(({item, fact}) => item.shortId || fact.shortId || item.factId);
    if (path.length !== 3 || !path.every(id => activeBlock.includes('| id=' + id + ']'))) return prompt;
    const reminderBudget = chronicleBlock ? maxPromptChars + chronicleBlock.length + 1 : maxPromptChars;
    return addMemoryReminder(prompt, '【本轮追溯】相关记录依次为 ' + path.join(' → ') +
        '。请结合三条线索作答，别遗漏末条的发现。', reminderBudget);
}

export async function buildSceneEpistemicPrompt(graph, sceneNpcs = [], currentMsgId, queryText = '', options = {}) {
    const {
        topK = 8,
        maxPromptChars = 3600,
        recallOptions = null,
        outInjectedByNpc = null,
        outRecallDetails = null,
        outSceneMerged = null,
        outReunionAnchors = null,
        outMeta = null,
        recalledChronicles = null,
        chronicleRecall = null,
        presentNpcs = null,
        focusNpcs = null,
        rerankCandidates = null,
        signal = null,
        presetCalendar = false,
        compactRules = false,
        visibleFullFloors = null,
        hiddenFloorCeiling = null,
        fallbackToVisible = true
    } = options;
    const npcs = [...new Set(sceneNpcs.map(n => graph.resolveNpcId(n)).filter(n => n && !graph.findExcludedNpc(n) && !graph.archivedNpcs.has(n)))];
    const safeQueryText = typeof queryText === 'string' ? queryText : '';
    if (!npcs.length) {
        const narratorOnly = graph.buildNarratorBlock(safeQueryText, currentMsgId ?? Infinity, Math.max(0, maxPromptChars - 220), { presetCalendar, visibleFullFloors });
        let fallbackChronicles = recalledChronicles;
        if (!fallbackChronicles && chronicleRecall?.enabled && graph.floorSummaries?.size > 0) {
            const fallbackQuerySegments = chronicleRecall.querySegments ?? options.querySegments ?? null;
            fallbackChronicles = selectFloorChroniclesForRecall(graph, {
                queryText: safeQueryText,
                querySegments: fallbackQuerySegments,
                isSceneMode: true,
                sceneAudience: null,
                excludedFloors: chronicleRecall.excludedFloors,
                visibleFullFloors,
                cutoff: chronicleRecall.cutoff ?? (Number.isFinite(currentMsgId) ? currentMsgId + 1 : Infinity),
                maxCount: chronicleRecall.maxCount,
                maxChars: chronicleRecall.maxChars,
                recentBridgeCount: chronicleRecall.recentBridgeCount,
                locationHint: options.currentLocation || chronicleRecall.locationHint || '',
                hookBoostByFloor: chronicleRecall.hookBoostByFloor ?? null
            });
            fallbackChronicles = await maybeRerankChronicles(fallbackChronicles, chronicleRecall, {
                queryText: safeQueryText,
                querySegments: fallbackQuerySegments,
                activeLabel: '场景视角',
                signal
            });
        }
        const fallbackChronicleBlock = fallbackChronicles?.selected?.length
            ? formatChronicleInjectionBlock(fallbackChronicles.selected)
            : '';
        if (outMeta && (recalledChronicles || chronicleRecall)) {
            writeChronicleTelemetry(outMeta, fallbackChronicles?.selected || [], fallbackChronicleBlock, 0, fallbackChronicles);
        }
        if (!narratorOnly && !fallbackChronicleBlock) return '';
        const nHeader = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory scene_npcs="">`
        ].join('\n');
        const nFooter = `</epistemic_long_term_memory>`;
        return [nHeader, fallbackChronicleBlock, narratorOnly, nFooter].filter(Boolean).join('\n');
    }

    // Codex #3 修复：把“需要渲染记忆的角色列表 (npcs)”与“当前观测到的真实同场人员 (observedPresent)”分离
    const observedPresent = Array.isArray(presentNpcs)
        ? [...new Set(presentNpcs.map(n => graph.resolveNpcId(n)).filter(n => n && !graph.findExcludedNpc(n) && !graph.archivedNpcs.has(n)))]
        : npcs;
    const focusSet = new Set(
        (Array.isArray(focusNpcs) ? focusNpcs : [])
            .map(n => graph.resolveNpcId(n))
            .filter(n => n && npcs.includes(n))
    );

    const queries = new Map(npcs.map(npc => [npc, queryForRecipient(graph, npc, observedPresent, safeQueryText, options)]));
    const rawByNpc = await Promise.all(npcs.map(async (npc) => {
        if (signal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        const { queryText: scopedText, ...scopedContext } = queries.get(npc);
        const isCompanion = npcs.length >= 2 && focusSet.size > 0 && !focusSet.has(npc);
        const npcTopK = isCompanion ? Math.min(topK, Math.max(2, Math.min(5, Math.ceil(topK * 0.45)))) : topK;
        const npcMeta = {};
        const res = await graph.retrieveContextForNpc({
            npcId: npc,
            queryText: scopedText,
            currentMsgId,
            topK: npcTopK,
            queryContext: { ...scopedContext, focusNpcs: [...focusSet].filter(id => scopedContext.presentNpcs.includes(id)) },
            recallOptions,
            rerankCandidates,
            signal,
            outMeta: npcMeta,
            visibleFullFloors,
            hiddenFloorCeiling,
            fallbackToVisible
        });
        if (signal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        const seenResFacts = new Set();
        const mergedActive = [];
        for (const item of [...(Array.isArray(res?.coreFacts) ? res.coreFacts : []), ...(Array.isArray(res?.activeFacts) ? res.activeFacts : [])]) {
            if (!item?.factId || seenResFacts.has(item.factId)) continue;
            seenResFacts.add(item.factId);
            mergedActive.push(item);
        }
        return {
            npc,
            isCompanion,
            activeFacts: mergedActive,
            historicalFacts: Array.isArray(res?.historicalFacts) ? res.historicalFacts : [],
            candidateFloorScores: res?.candidateFloorScores || npcMeta?.candidateFloorScores || null,
            meta: npcMeta
        };
    }));

    const filteredByNpc = filterSceneEvidence({ graph, rawByNpc, queries, currentMsgId, npcs, topK, focusSet });
    const { sharedEntries, privateEntriesByNpc, factHolders } = groupSceneEvidence({
        graph, filteredByNpc, currentMsgId, focusSet, outRecallDetails
    });

    const sceneCutoff = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const sceneStoryTime = graph.calendarAt(sceneCutoff, presetCalendar);
    const wokenCommitmentsByNpc = new Map();
    const allWokenCommitments = [];
    for (const npc of npcs) {
        const { queryText: npcQueryText, presentNpcs: npcPresentNpcs } = queries.get(npc);
        const currentLocation = observedPresent.includes(npc) ? options.currentLocation || '' : '';
        const npcCmts = graph.getProactiveCommitmentsForNpc(npc, {
            autoCommitments: recallOptions?.autoCommitments,
            commitmentCooldown: recallOptions?.commitmentCooldown,
            currentMsgId: sceneCutoff,
            queryText: npcQueryText,
            presentNpcs: npcPresentNpcs,
            currentLocation,
            currentStoryTime: sceneStoryTime
        });
        wokenCommitmentsByNpc.set(npc, npcCmts);
        if (npcCmts.length) allWokenCommitments.push(...npcCmts);
    }

    let resolvedChronicles = recalledChronicles;
    if (!resolvedChronicles && chronicleRecall?.enabled && graph.floorSummaries?.size > 0) {
        const chronicleAudience = Array.isArray(chronicleRecall.sceneAudience) && chronicleRecall.sceneAudience.length
            ? chronicleRecall.sceneAudience
            : [...new Set([...npcs, ...observedPresent])];
        const audienceSet = new Set(chronicleAudience.map(id => graph.resolveNpcId?.(id) || id));
        const audienceSharedEntries = sharedEntries.filter(se => {
            if (!se?.holders) return false;
            for (const h of se.holders) {
                if (audienceSet.has(h)) return true;
            }
            return false;
        });
        const audiencePrivateGroups = [];
        for (const [npc, entries] of privateEntriesByNpc) {
            if (audienceSet.has(npc)) audiencePrivateGroups.push(entries);
        }
        const audienceRawByNpc = rawByNpc.filter(r => audienceSet.has(r.npc));
        const factScoreByFloor = buildFactScoreByFloor(
            graph,
            [
                audienceSharedEntries,
                ...audiencePrivateGroups,
                ...audienceRawByNpc.flatMap(r => [r.activeFacts, r.historicalFacts])
            ],
            audienceRawByNpc.map(r => r.candidateFloorScores || r.meta?.candidateFloorScores)
        );
        const chronicleCutoff = chronicleRecall.cutoff ?? (Number.isFinite(currentMsgId) ? currentMsgId + 1 : Infinity);
        const hookCutoff = Math.min(sceneCutoff, Number.isFinite(chronicleCutoff) ? chronicleCutoff - 1 : Infinity);
        const wokenHookEntries = [];
        for (const [npc, hits] of wokenCommitmentsByNpc) {
            if (!audienceSet.has(npc) || !hits.length) continue;
            for (const hit of hits) wokenHookEntries.push({ npcId: npc, hit });
        }
        const hookBoostByFloor = buildCommitmentHookBoostByFloor(
            graph,
            wokenHookEntries,
            hookCutoff,
            chronicleRecall.hookBoostByFloor
        );
        let chronicleQueryText = safeQueryText;
        let chronicleQuerySegments = chronicleRecall.querySegments ?? options.querySegments ?? null;
        if (Array.isArray(options.queryRows) && options.queryRows.length > 0 && audienceSet.size > 0) {
            const audienceRows = options.queryRows.filter(row => {
                if (!row) return false;
                const cast = graph.messagePresence?.get?.(row.floor);
                if (!cast?.size) return true;
                for (const id of audienceSet) {
                    if (cast.has(id)) return true;
                }
                return false;
            });
            if (audienceRows.length !== options.queryRows.length) {
                const scopedWin = audienceRows.length
                    ? formatRecallWindow(audienceRows)
                    : (typeof turnText === 'string' && turnText.trim()
                        ? formatRecallWindow([{ text: turnText.trim() }])
                        : { queryText: '', querySegments: { currentText: '', recentTexts: [] } });
                chronicleQueryText = scopedWin.queryText;
                chronicleQuerySegments = scopedWin.querySegments;
            }
        }
        resolvedChronicles = selectFloorChroniclesForRecall(graph, {
            queryText: chronicleQueryText,
            querySegments: chronicleQuerySegments,
            activeId: '',
            sceneAudience: chronicleAudience,
            excludedFloors: chronicleRecall.excludedFloors,
            isSceneMode: true,
            visibleFullFloors,
            cutoff: chronicleCutoff,
            factScoreByFloor,
            maxCount: chronicleRecall.maxCount,
            maxChars: chronicleRecall.maxChars,
            recentBridgeCount: chronicleRecall.recentBridgeCount,
            locationHint: options.currentLocation || chronicleRecall.locationHint || '',
            hookBoostByFloor
        });
        resolvedChronicles = await maybeRerankChronicles(resolvedChronicles, chronicleRecall, {
            queryText: chronicleQueryText,
            querySegments: chronicleQuerySegments,
            activeLabel: chronicleAudience.join('、') || '场景视角',
            signal
        });
    }
    const sceneChronicleDedupCtx = prepareChronicleDedupContext(graph, resolvedChronicles, allWokenCommitments);

    const rawPrivateSuppByNpc = new Map();
    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);
    for (const npc of npcs) {
        // The owner may know their profession, injuries and location; an
        // observer must obtain these through their own observations. Even a
        // formerly "public" field must not unmask someone to the entire cast.
        const pInfo = profileForSpeaker(graph, npc, sceneCutoff);
        const suppItems = [];
        if (pInfo.publicText) {
            suppItems.push({ line: escapeXmlCloseTags(`- [本人档案] ${pInfo.publicText}`), priority: 0.82, card:true });
        }
        if (pInfo.privateText) {
            suppItems.push({ line: escapeXmlCloseTags(`- [内在固有底细（仅本人可见）] ${pInfo.privateText}`), priority: 0.86, card:true });
        }
        const { queryText, presentNpcs } = queries.get(npc);
        if (maxPromptChars >= 512 && rOpts.reunionAnchor !== false && Number.isInteger(sceneCutoff)) {
            const reunion = computeReunionAnchor(graph, npc, sceneCutoff, {
                presentNpcs,
                currentStoryTime: sceneStoryTime,
                presetCalendar
            });
            if (reunion?.line) {
                suppItems.push({ line: `- ${reunion.line}`, priority: 0.98 });
                if (Array.isArray(outReunionAnchors)) outReunionAnchors.push(reunion);
            }
        }
        const npcCmts = wokenCommitmentsByNpc.get(npc) || [];
        for (const hit of npcCmts) {
            const reminder = graph._commitmentHint(npc,hit,true);
            suppItems.push({line:reminder.line,reminder,commitment:hit.commitment,priority:1.10+Math.min(hit.score,10)*0.04});
        }
        const activeProtagScene = graph.activePersonaId ? graph.npcs.get(graph.activePersonaId) : null;
        const scenePriorityTargets = activeProtagScene ? [activeProtagScene.id, activeProtagScene.name].filter(Boolean) : [];
        const sceneAudience = relationAudience(graph, npc, sceneCutoff, queryText, presentNpcs);
        const npcRelPicked = selectSubjectiveRelations(graph.getPromptRelationsAtFloor(npc, sceneCutoff, options.readVoiceSource), {
            presentNpcs: sceneAudience,
            queryText,
            priorityTargets: scenePriorityTargets,
            maxCount: 3
        });
        if (npcRelPicked.length) {
            const row = filteredByNpc.find(r => r.rec.npc === npc);
            const shown = new Set(row?.filteredActive.map(it => it.factId));
            const quoted = [];
            const context = {owner: npc, cutoff: sceneCutoff, shown, chronicles: sceneChronicleDedupCtx, quoted};
            const relSummary = npcRelPicked.map(r => formatRelationBrief(graph, r, context)).join('；');
            suppItems.push({ line: escapeXmlCloseTags(`- [单向主观关系印象（仅本人视角）] ${relSummary}`), priority: 0.95, quoted });
        }
        const npcIncomingAddresses = selectIncomingAddressHints(graph, npc, sceneCutoff, {
            presentNpcs: sceneAudience,
            queryText,
            readVoiceSource: options.readVoiceSource,
            maxCount: 2
        });
        if (npcIncomingAddresses.length) {
            const speakerLabel = String(graph.npcs.get(npc)?.name || npc).trim();
            const inAddrSummary = npcIncomingAddresses
                .map(a => `${a.fromLabel}称${speakerLabel}${formatAddressWithVariants(a.addressAs, a.addressVariants)}`)
                .join('；');
            suppItems.push({ line: escapeXmlCloseTags(`- [他人称呼] ${inAddrSummary}`), priority: 0.88 });
        }
        const npcChapters = selectRelevantNpcChapters(graph.npcs.get(npc)?.chapters, {
            queryText,
            currentMsgId: sceneCutoff,
            maxChapters: 1,
            graph: graph,
            npcId: npc
        });
        for (const ch of npcChapters) {
            suppItems.push({ line: escapeXmlCloseTags(`- [主观阶段结晶 · ${ch.title}] ${ch.summary}`), priority: 0.72 });
        }
        if (maxPromptChars >= 512) {
            const npcRow = filteredByNpc.find(r => r.rec?.npc === npc);
            const npcActive = Array.isArray(npcRow?.filteredActive) ? npcRow.filteredActive : [];
            if (npcActive.length) {
                const sharedFactIds = new Set(sharedEntries.filter(se => se.holders?.has?.(npc)).map(se => se.factId));
                const sharedEvo = npcActive.find(item => sharedFactIds.has(item.factId) && item.epistemicNote);
                if (sharedEvo?.epistemicNote) {
                    suppItems.push({ line: escapeXmlCloseTags(`- [个人认知演变（仅本人视角）] ${sharedEvo.epistemicNote}`), priority: 0.78 });
                }
                const doubts = collectOpenEpistemicQuestions(graph, npc, npcActive, sceneCutoff, { maxItems: 1 });
                if (doubts.length) {
                    suppItems.push({ line: escapeXmlCloseTags(`- [未解疑问与信息差] ${doubts[0]}`), priority: 0.76 });
                }
            }
        }
        if (suppItems.length) rawPrivateSuppByNpc.set(npc, suppItems);
    }

    const chronicleBlock = sceneChronicleDedupCtx ? formatChronicleInjectionBlock(sceneChronicleDedupCtx.selected) : '';
    let chronicleExpandedDedupedFacts = 0;
    const activeSharedEntries = sceneChronicleDedupCtx
        ? sharedEntries.filter(se => {
            if (shouldSuppressExpandedFloorFact(se.sample, se.fact, se.edge, sceneChronicleDedupCtx, [...se.holders], se.isCore) && !se.drilledDetails?.length) {
                chronicleExpandedDedupedFacts++;
                return false;
            }
            return true;
        })
        : sharedEntries;
    const activePrivateEntriesByNpc = sceneChronicleDedupCtx
        ? (() => {
            const next = new Map();
            for (const [npc, entries] of privateEntriesByNpc) {
                const kept = [];
                for (const pe of entries) {
                    if (shouldSuppressExpandedFloorFact(pe.item, pe.fact, pe.edge, sceneChronicleDedupCtx, [npc], pe.isCore) && !pe.drilledDetails?.length) {
                        chronicleExpandedDedupedFacts++;
                        continue;
                    }
                    kept.push(pe);
                }
                if (kept.length) next.set(npc, kept);
            }
            return next;
        })()
        : privateEntriesByNpc;
    if (outMeta && (recalledChronicles || chronicleRecall || sceneChronicleDedupCtx)) {
        writeChronicleTelemetry(outMeta, sceneChronicleDedupCtx?.selected || [], chronicleBlock, chronicleExpandedDedupedFacts, resolvedChronicles);
    }

    const hasAnySceneProfile = rawPrivateSuppByNpc.size > 0;
    const hasNarratorCandidates = graph.hasEnabledNarration();
    if (!activeSharedEntries.length && !activePrivateEntriesByNpc.size && !hasAnySceneProfile && !hasNarratorCandidates && !chronicleBlock) return '';

    const currentStoryTime = graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '';
    const currentFloor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : null;

    const isSharedLimited = ({ holders, fact }) => holders.size < npcs.length || observedPresent.some(id => !holders.has(id)) ||
        Boolean(fact?.isSecret || fact?.subtle || fact?.requiresAbilities?.length || fact?.inferenceTarget);
    const formatSharedLine = (se) => {
        const { factId, holders, sample, isCore, fact, edge, threadLabel } = se;
        const shortId = sample.shortId || fact?.shortId || factId;
        const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
        const names = [...holders].join('、');
        const coreMark = isCore ? '⭐ ' : '';
        const line = escapeXmlCloseTags(`- ${coreMark}[${timeLabel} | ${names} 共知${perspectiveCue(sample, fact)}${threadLabel} | id=${shortId}] ${sample.effectiveText}`);
        const limited = isSharedLimited(se);
        return limited ? `<private_memory of="${escapeXmlCloseTags(names)}">\n${line}\n</private_memory>` : line;
    };
    const formatPrivateAttribution = (item, edge) => {
        const source = { HEARSAY: '转述', RUMOR_FALSE: '未经证实的传闻', INFERRED: '推测',
            ACTOR: item.conflictRumor && '亲身经历', WITNESS: item.conflictRumor && '亲眼目击' }[item.sourceType];
        const from = ['HEARSAY', 'RUMOR_FALSE'].includes(item.sourceType) && edge?.sourceNpc;
        return source ? ' | ' + source + (from ? '（来自' + from + '）' : '') : '';
    };
    const formatPrivateLine = ({ factId, item, isCore, fact, edge }) => {
        const shortId = item.shortId || fact?.shortId || factId;
        const timeLabel = item.sourceType === 'RUMOR_FALSE' ? '未经核实' :
            formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
        const tomNote = (rOpts.theoryOfMind && item.injectSecondOrder && Array.isArray(item.secondOrderAware) && item.secondOrderAware.length)
            ? `（${item.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
            : '';
        const evoNote = item.epistemicNote ? `（${item.epistemicNote}）` : '';
        const attribution = formatPrivateAttribution(item, edge);
        const rumor = item.conflictRumor;
        const conflict = rumor?.distortedContent
            ? `（另有来自${rumor.sourceNpc || '他人'}的冲突传言：“${rumor.distortedContent}”，未核实）` : '';
        const coreMark = isCore ? '⭐ ' : '';
        return escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${attribution}${perspectiveCue(item, fact)}${threadHint(item)} | id=${shortId}] ${item.effectiveText}${conflict}${evoNote}${tomNote}`);
    };

    const tightBudget = maxPromptChars < 512;
    const timelineHeader = !presetCalendar && graph.timeAnchor?.baseLabel && !tightBudget
        ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(graph.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
        : '';
    const effectiveCustomPrompts = options.customPrompts || recallOptions?.customPrompts || null;
    const customSceneRules = resolveCustomPrompt(effectiveCustomPrompts, 'recallSceneRules', '');
    const sceneRulesBody = customSceneRules
        ? customSceneRules.replace(/<\/epistemic_long_term_memory\s*>/gi, '')
        : DEFAULT_RECALL_SCENE_RULES;
    const footer = (!customSceneRules && (compactRules || tightBudget)
        ? [
            `【群像知情锚定】：各人按最后所知接戏。共知只限署名者，<private_memory> 仅属本人。听说非亲见，只凭可见线索猜测，不解释规则。`,
            `</epistemic_long_term_memory>`
        ]
        : [
            sceneRulesBody,
            `</epistemic_long_term_memory>`
        ]).join('\n');

    // Only independently verified common facts may leave a private block.
    const header = [
        `[HARO CHARACTER KNOWLEDGE]`,
        `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
        ...(timelineHeader ? [timelineHeader] : [])
    ].join('\n');
    let budget = Math.max(0, maxPromptChars - header.length - footer.length - 16);

    // 群像超预算行合并：仅当原始候选总字符超出 budget 时，将同日同地点且权限完全一致的相邻原子事实紧凑合并
    const SHARED_HEADER = '【同场角色共有事实（按发生先后从早到晚排列）】：';
    const compareSceneEntries = (a, b) => (Number(Boolean(b.isCore)) - Number(Boolean(a.isCore))) || compareFactsChronologically(a, b);
    const estimateRawCost = () => {
        let total = 0;
        const opened = new Set();
        const add = (key, overhead, len) => {
            if (!opened.has(key)) { opened.add(key); total += overhead; }
            total += len + 1;
        };
        for (const se of activeSharedEntries) add('__shared__', SHARED_HEADER.length + 2, formatSharedLine(se).length);
        for (const [npc, entries] of activePrivateEntriesByNpc) {
            const ov = `<private_memory of="${escapeXmlCloseTags(npc)}">`.length + `</private_memory>`.length + 3;
            for (const pe of entries) add(npc, ov, formatPrivateLine(pe).length);
        }
        for (const [npc, suppItems] of rawPrivateSuppByNpc) {
            const ov = `<private_memory of="${escapeXmlCloseTags(npc)}">`.length + `</private_memory>`.length + 3;
            for (const si of suppItems) add(npc, ov, si.line.length);
        }
        return total;
    };
    const sceneLocFor = (fact) => (fact?.eventId && graph.events.get(fact.eventId)?.location || '').trim();
    const clusterDayKey = (fact) => {
        const rawTs = typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '';
        const cur = parseStoryDayKey(currentStoryTime);
        const dk = parseStoryDayKey(rawTs, cur?.kind === 'gregorian' ? cur.year : null);
        if (dk) return dk.kind === 'day' ? `d:${dk.day}` : (dk.epochDays != null ? `e:${dk.epochDays}` : '');
        return rawTs && !/^第\d+楼$/.test(rawTs) ? `t:${rawTs}` : '';
    };
    const formatClusterTime = (members) => {
        const first = members[0];
        const last = members[members.length - 1];
        const minFloor = Number.isInteger(first.fact?.messageId) ? first.fact.messageId : null;
        const maxFloor = Number.isInteger(last.fact?.messageId) ? last.fact.messageId : minFloor;
        let label = first.item?.sourceType === 'RUMOR_FALSE'
            ? '未经核实'
            : formatChronologicalLabel(first.fact, first.edge, currentStoryTime, currentFloor, presetCalendar);
        if (minFloor !== null && maxFloor !== null && maxFloor > minFloor) {
            label = label.replace(`第${minFloor}楼`, `第${minFloor}-${maxFloor}楼`);
        }
        return label;
    };
    const clusterSceneGroup = (entries, mode, maxClusterLineLen) => {
        if (!Array.isArray(entries) || entries.length < 2 || maxClusterLineLen < 80) return entries.map(e => ({ entry: e, line: mode === 'shared' ? formatSharedLine(e) : formatPrivateLine(e) }));
        const sorted = [...entries].sort(compareSceneEntries);
        const clusterMeta = (e) => {
            const fact = e.fact;
            if (!fact || e.isCore || fact.isEpisode || e.drilledDetails?.length ||
                perspectiveCue(e.item || e.sample, fact)) return null;
            const loc = sceneLocFor(fact);
            const placeKey = loc || (fact.eventId ? `ev:${fact.eventId}` : '');
            if (!placeKey) return null;
            const dayKey = clusterDayKey(fact);
            if (mode === 'shared') {
                if (e.threadLabel || fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget) return null;
                return {
                    key: `${dayKey}|${placeKey}|${[...e.holders].sort().join('\x00')}|${isSharedLimited(e) ? 1 : 0}`,
                    dayKey, loc, eventId: fact.eventId || '', floor: Number.isInteger(fact.messageId) ? fact.messageId : null
                };
            }
            const item = e.item;
            if (!item || item.conflictRumor || threadHint(item) ||
                item.epistemicNote ||
                (rOpts.theoryOfMind && item.injectSecondOrder && Array.isArray(item.secondOrderAware) && item.secondOrderAware.length)) return null;
            const learnedAt = e.edge?.learnedAtMsg ?? fact.messageId;
            if (Number.isInteger(learnedAt) && Number.isInteger(fact.messageId) && learnedAt !== fact.messageId) return null;
            return {
                key: `${dayKey}|${placeKey}|${item.sourceType || ''}|${e.edge?.sourceNpc || item.sourceNpc || ''}`,
                dayKey, loc, eventId: fact.eventId || '', floor: Number.isInteger(fact.messageId) ? fact.messageId : null
            };
        };
        const buildClusterLine = (members, loc) => {
            const first = members[0];
            const timeLabel = formatClusterTime(members);
            const locTag = loc ? ` · ${loc}` : '';
            if (mode === 'shared') {
                const names = [...first.holders].join('、');
                const body = members.map(m => `${m.sample.effectiveText}（id=${m.sample.shortId || m.fact?.shortId || m.factId}）`).join('；');
                const line = escapeXmlCloseTags(`- [${timeLabel}${locTag} | ${names} 共知] ${body}`);
                return isSharedLimited(first)
                    ? `<private_memory of="${escapeXmlCloseTags(names)}">\n${line}\n</private_memory>`
                    : line;
            }
            const attribution = formatPrivateAttribution(first.item, first.edge);
            const body = members.map(m => `${m.item.effectiveText}（id=${m.item.shortId || m.fact?.shortId || m.factId}）`).join('；');
            return escapeXmlCloseTags(`- [${timeLabel}${locTag}${attribution}] ${body}`);
        };
        const out = [];
        let i = 0;
        while (i < sorted.length) {
            const first = sorted[i];
            const m0 = clusterMeta(first);
            if (!m0) {
                out.push({ entry: first, line: mode === 'shared' ? formatSharedLine(first) : formatPrivateLine(first) });
                i++;
                continue;
            }
            const members = [first];
            let lastFloor = m0.floor;
            let j = i + 1;
            while (j < sorted.length && members.length < 4) {
                const nxt = sorted[j];
                const mj = clusterMeta(nxt);
                if (!mj || mj.key !== m0.key) break;
                if (!m0.dayKey && (!m0.eventId || mj.eventId !== m0.eventId)) break;
                if (lastFloor !== null && mj.floor !== null && Math.abs(mj.floor - lastFloor) > 8) break;
                const candidateMembers = [...members, nxt];
                if (buildClusterLine(candidateMembers, m0.loc).length > maxClusterLineLen) break;
                members.push(nxt);
                lastFloor = mj.floor ?? lastFloor;
                j++;
            }
            if (members.length >= 2) {
                const clusteredLine = buildClusterLine(members, m0.loc);
                const maxScore = Math.max(...members.map(m => Number(m.score) || 0));
                const hasFocus = members.some(m => m.hasFocus);
                out.push({
                    entry: {
                        ...first,
                        score: maxScore,
                        hasFocus,
                        members
                    },
                    line: clusteredLine
                });
            } else {
                out.push({ entry: first, line: mode === 'shared' ? formatSharedLine(first) : formatPrivateLine(first) });
            }
            i = j;
        }
        return out;
    };

    const shouldCluster = estimateRawCost() > budget && budget >= 180;
    const maxClusterLineLen = Math.min(360, Math.max(120, Math.floor(budget * 0.45)));
    const formattedShared = shouldCluster
        ? clusterSceneGroup(activeSharedEntries, 'shared', maxClusterLineLen)
        : activeSharedEntries.map(se => ({ entry: se, line: formatSharedLine(se) }));

    // 阶段 A：共知事实 + 私有事实 + 私有补充区块（内在底细/约定/关系/结晶）全部在同一 budget 池内按优先级竞争
    const budgetCandidates = [];
    for (const { entry: se, line } of formattedShared) {
        budgetCandidates.push({
            kind: 'shared',
            sectionKey: '__shared__',
            wrapperOverhead: SHARED_HEADER.length + 2,
            line,
            entry: se,
            priority: (se.score || 0) + (se.hasFocus ? 0.16 : 0) + 0.02
        });
    }
    for (const [npc, entries] of activePrivateEntriesByNpc) {
        const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
        const tagClose = `</private_memory>`;
        const wrapperOverhead = tagOpen.length + tagClose.length + 3;
        const formattedPriv = shouldCluster
            ? clusterSceneGroup(entries, 'private', maxClusterLineLen)
            : entries.map(pe => ({ entry: pe, line: formatPrivateLine(pe) }));
        for (const { entry: pe, line } of formattedPriv) {
            budgetCandidates.push({
                kind: 'private',
                sectionKey: npc,
                npc,
                wrapperOverhead,
                line,
                entry: pe,
                priority: (pe.score || 0) + (pe.hasFocus ? 0.16 : 0)
            });
        }
    }
    for (const [npc, suppItems] of rawPrivateSuppByNpc) {
        const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
        const tagClose = `</private_memory>`;
        const wrapperOverhead = tagOpen.length + tagClose.length + 3;
        const focusBonus = focusSet.has(npc) ? 0.14 : 0;
        for (let idx = 0; idx < suppItems.length; idx++) {
            const si = suppItems[idx];
            budgetCandidates.push({
                kind: 'private_supp',
                sectionKey: npc,
                npc,
                wrapperOverhead,
                line: si.line, card:si.card, reminder:si.reminder, commitment:si.commitment,
                orderIdx: idx,
                entry: { score: si.priority, factId: `~supp_${npc}_${idx}` },
                priority: si.priority + focusBonus
            });
        }
    }

    const { pickedCandidates, remaining } = selectSceneBudget(budgetCandidates, budget, visibleFullFloors, hiddenFloorCeiling, maxPromptChars);
    budget = remaining;
    const selectedShared = [];
    const selectedPrivateByNpc = new Map();
    const selectedPrivateSuppByNpc = new Map();
    const selectedSharedSet = new Set();
    const selectedPrivateSet = new Set();
    for (const cand of pickedCandidates) {
        if (cand.kind === 'shared') {
            selectedShared.push({ ...cand.entry, line: cand.line });
            for (const m of (cand.entry.members || [cand.entry])) selectedSharedSet.add(m);
        } else if (cand.kind === 'private_supp') {
            if (cand.reminder) {
                options.outCommitmentReminders?.push(cand.reminder);
                options.outFocusLines?.push(focusPromise(cand.reminder, cand.commitment));
            }
            if (!selectedPrivateSuppByNpc.has(cand.npc)) selectedPrivateSuppByNpc.set(cand.npc, []);
            selectedPrivateSuppByNpc.get(cand.npc).push({ orderIdx: cand.orderIdx, line: cand.line });
        } else {
            if (!selectedPrivateByNpc.has(cand.npc)) selectedPrivateByNpc.set(cand.npc, []);
            selectedPrivateByNpc.get(cand.npc).push({ ...cand.entry, line: cand.line });
            for (const m of (cand.entry.members || [cand.entry])) selectedPrivateSet.add(m);
        }
    }

    // 阶段 B：对最终入选的共知与私有记忆分别按「核心置顶 → 时间从早到晚」排版输出，并按需附加折叠大事件的精准下钻细节
    const bodyParts = [];
    const emittedTracker = outInjectedByNpc instanceof Map ? new Map() : null;
    const recordEmitted = (npcId, item) => {
        if (!emittedTracker || !npcId || !item?.factId) return;
        if (!emittedTracker.has(npcId)) emittedTracker.set(npcId, new Map());
        const m = emittedTracker.get(npcId);
        if (!m.has(item.factId)) {
            m.set(item.factId, { factId: item.factId, entities: item.entities, rareTerms: item.rareTerms });
        }
    };
    const MAX_SCENE_DRILL_BUDGET = 320;
    let sceneDrillUsed = 0;
    const collectDrillLines = (details) => {
        if (!Array.isArray(details) || !details.length) return [];
        const lines = [];
        for (const dc of details) {
            const dShortId = dc.shortId || dc.factId;
            const dLine = escapeXmlCloseTags(`  ↳ [细节补充 · 第${dc.messageId}楼 | id=${dShortId}] ${dc.effectiveText}`);
            if (sceneDrillUsed + dLine.length + 1 <= MAX_SCENE_DRILL_BUDGET && budget >= dLine.length + 1) {
                lines.push(dLine);
                sceneDrillUsed += dLine.length + 1;
                budget -= dLine.length + 1;
            }
        }
        return lines;
    };

    if (selectedShared.length) {
        selectedShared.sort(compareSceneEntries);
        const sharedLines = [];
        for (const se of selectedShared) {
            const dLines = collectDrillLines(se.drilledDetails);
            if (dLines.length) {
                if (se.line.endsWith('\n</private_memory>')) {
                    const idx = se.line.lastIndexOf('\n</private_memory>');
                    sharedLines.push(`${se.line.slice(0, idx)}\n${dLines.join('\n')}${se.line.slice(idx)}`);
                } else {
                    sharedLines.push(`${se.line}\n${dLines.join('\n')}`);
                }
            } else {
                sharedLines.push(se.line);
            }
        }
        bodyParts.push([SHARED_HEADER, ...sharedLines].join('\n'));
        if (options.outFocusLines) for (const se of selectedShared) {
            const innerLine = se.line.startsWith('<private_memory ') ? se.line.slice(se.line.indexOf('\n') + 1, se.line.lastIndexOf('\n')) : se.line;
            for (const m of (se.members || [se])) {
                options.outFocusLines.push(focusFact(graph, se.members ? formatSharedLine(m).replace(/^<private_memory [^>]*>\n|\n<\/private_memory>$/g, '') : innerLine, [...m.holders], m.sample, m.threadLabel));
            }
        }
        if (emittedTracker) {
            for (const se of selectedShared) {
                for (const m of (se.members || [se])) {
                    const holderItems = factHolders.get(m.factId)?.items;
                    for (const h of m.holders) recordEmitted(h, holderItems?.get(h) || m.sample);
                }
            }
        }
    }

    const npcRenderOrder = [
        ...npcs.filter(n => focusSet.has(n)),
        ...npcs.filter(n => !focusSet.has(n))
    ];
    for (const npc of npcRenderOrder) {
        const picked = selectedPrivateByNpc.get(npc) || [];
        const pickedSupp = (selectedPrivateSuppByNpc.get(npc) || []).sort((a, b) => a.orderIdx - b.orderIdx);
        if (!picked.length && !pickedSupp.length) continue;
        picked.sort(compareSceneEntries);
        const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
        const tagClose = `</private_memory>`;
        const lines = [...pickedSupp.map(s => s.line)];
        for (const {orderIdx} of pickedSupp) {
            trackRelationQuotes(outMeta, npc, rawPrivateSuppByNpc.get(npc)[orderIdx].quoted);
        }
        for (const p of picked) {
            lines.push(p.line);
            const dLines = collectDrillLines(p.drilledDetails);
            if (dLines.length) lines.push(...dLines);
        }
        bodyParts.push(`${tagOpen}\n${lines.join('\n')}\n${tagClose}`);
        if (options.outFocusLines) for (const p of picked) {
            for (const m of (p.members || [p])) {
                options.outFocusLines.push(focusFact(graph, p.members ? formatPrivateLine(m) : p.line, [npc], m.item, threadHint(m.item)));
            }
        }
        if (emittedTracker) {
            for (const p of picked) {
                for (const m of (p.members || [p])) recordEmitted(npc, m.item);
            }
        }
    }

    if (emittedTracker) {
        for (const [npcId, mapByFact] of emittedTracker) {
            outInjectedByNpc.set(npcId, Array.from(mapByFact.values()));
        }
    }

    if (Array.isArray(outSceneMerged)) {
        for (const se of sharedEntries) {
            const holderList = [...se.holders];
            outSceneMerged.push({
                ...se.sample,
                npcId: holderList[0] || '',
                sharedNpcs: holderList,
                score: se.score,
                emitted: selectedSharedSet.has(se)
            });
        }
        for (const [npc, entries] of privateEntriesByNpc) {
            for (const pe of entries) {
                outSceneMerged.push({
                    ...pe.item,
                    npcId: npc,
                    sharedNpcs: [],
                    score: pe.score,
                    emitted: selectedPrivateSet.has(pe)
                });
            }
        }
        outSceneMerged.sort((a, b) => (Number(b.emitted) - Number(a.emitted)) || ((b.score || 0) - (a.score || 0)));
    }

    const occupied = [header, ...bodyParts, footer].filter(Boolean).join('\n').length;
    const narratorBlock = graph.buildNarratorBlock(safeQueryText, currentMsgId ?? Infinity, Math.min(budget, maxPromptChars - occupied - 1), { presetCalendar, visibleFullFloors });
    if (narratorBlock) bodyParts.push(narratorBlock);

    if (!bodyParts.length && !chronicleBlock) return '';
    const prompt = [header, chronicleBlock, ...bodyParts, footer].filter(Boolean).join('\n');
    if (!prompt.includes('<private_memory of=')) return prompt;
    const sharedOnly = npcs.filter(id => !selectedPrivateByNpc.get(id)?.length &&
        !selectedPrivateSuppByNpc.get(id)?.length && !selectedShared.some(entry =>
            entry.line.startsWith('<private_memory ') && entry.holders.has(id)));
    if (!sharedOnly.length) return prompt;
    const names = sharedOnly.join('、');
    const reminderBudget = chronicleBlock ? maxPromptChars + chronicleBlock.length + 1 : maxPromptChars;
    return addMemoryReminder(prompt, '【视角提醒】' + names + '只能使用自己的亲历和署名共知，其他人的私有记忆对' +
        names + '不可见。可以根据本人可感知的迹象试探，别猜中未公开的细节。', reminderBudget);
}

// Retain the evidence version of each emitted row across the host's asynchronous
// worldbook and history steps. The copy is ephemeral and never enters a log.
export function captureDeliveryEvidence(graph, injected, floor) {
    const rows=[];
    for (const [npc,items] of injected) for (const {factId} of items) {
        const edge=graph._evidenceAt(npc,factId,floor), fact=graph.facts.get(factId);
        if (!edge || !fact) return {invalid:true};
        rows.push({npc,factId,effectiveText:edge.distortedContent || fact.content,
            sourceNpc:edge.sourceNpc,sourceType:edge.sourceType,learnedAtMsg:edge.learnedAtMsg,
            confidence:edge.confidence,conflictRumor:edge.conflictRumor && {...edge.conflictRumor}});
    }
    return {rows,floor};
}
export function validDeliveryEvidence(graph, evidence) {
    if (!evidence) return true;
    return !evidence.invalid && evidence.rows.every(item=>graph.facts.has(item.factId) &&
        !graph.archivedNpcs.has(item.npc) && _liveRecall(graph,item.npc,item,evidence.floor));
}
