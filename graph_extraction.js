// Haro runtime · Real-time extraction, evidence checks, repair and inline ingestion.
import { characterRules, characterRoster } from './character_contract.js';
import { factRankingRule, backfillTrackingHint } from './extraction_rules.js';
import { applyTurnPatch } from './turn_patch.js';
import { auditWrite, auditReviewGaps, createWriteAudit, grantDecisionLogger } from './write_audit.js';
import { describeAssistantStoryBody, extractQueryFloorText, readTransAmCalendar, visibleGraphMarkup } from './story_filter.js';
import { extractJsonPayload } from './model_json.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';
import { floorStamp, isReadableChatRow, rowData } from './floor_source.js';
import { mergeTurnResponses, splitTurnSources } from './turn_chunks.js';
import { repairTurnReferences, turnContinuityHint, buildDynamicStateAnchors } from './turn_local.js';
import { reviewTurn } from './turn_review.js';
import { reconcileRejectedPairs } from './floor_evidence.js';
import { applyVerifiedAddressForms, applyVerifiedSelfTitle } from './relation_evidence.js';
import { quoteMatches, supportedPersonaGrant } from './backfill_evidence.js';
import { GRAPH_BLOCKS_RE, GRAPH_OPEN_RE, detectTransAmPresence, restoreTransAmLabels } from './transam_bridge.js';
import { activeCardTitleForFilter, bindCurrentPersona, canReadRealtimeReply, inlineSignature, looksLikeCardTitleLabel, pendingSilentTurn, proseSignature, reconcileLiveTurnSource, silentSource, turnEvidence, usesTransAmCalendar } from './turn_source.js';
import { MODULE, bindTurnConfig, buildRoute, changedTurnConfig, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { applyStoryBeliefs } from './perspective_beliefs.js';
import { ingestGraphDelta, joinTurnDeltas, readTurnDeltas } from './graph_ingest.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { embedder, graph } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { resolveLatestObservedPresence, writingPerspective } from './writing_context.js';
import { buildSilentTurnExtractionMessages, collectCharacterLoreEntries, indexedLoreCatalog, parseSilentTurnDeltaResponse } from './lore_profile_sync.js';
import { interpolatePromptTemplate, resolveCustomPrompt } from './prompt_registry.js';
import { DEFAULT_CHRONICLE_PROMPT_RULES, buildCombinedChronicleInstruction, parseChronicleOutput } from './floor_chronicles.js';
import { formatRosterHints, hydrateSentenceAnchors, indexSentences, scanFloorRosterHints } from './sentence_anchor.js';
import { archiveState, buildState, chronicleHooks, guardState, panelState, profileHooks, promptState, recoveryHooks, scoreState, storeState, syncHooks, uiHooks } from './runtime_state.js';
import { checkReplyConsistency, invalidateGuardRecords, storeGuardRecord } from './consistency_guard.js';
import { apiDiagnosticLines, apiFlowFields, beginLiveOp, memoryLogStore, noteTurnTimeout, nowMs, recordMarkupReport, reportCounts, silentFailureReason, traceFlow, turnDiagnostics } from './diagnostics.js';
import { backgroundSuspended, boundedTurnWait, createLinkedAbort, notifyTurnWaiters, queueTurnTask, rubyBusy } from './turn_lifecycle.js';
import { abortSilentJobsForChat, buildConnectionPaused, cachePart, recordSilentFailure, retryLabels } from './task_recovery.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { syncGhostHiddenFloors } from './ghost_tasks.js';

function hasNonTavernChronicleApi(settings) {
    if (!settings || settings.enabled === false) return false;
    const ready = cfg => {
        if (!cfg || !cfg.mode || cfg.mode === 'tavern' || cfg.mode === 'inherit') return false;
        if (cfg.mode === 'profile') return Boolean(String(cfg.profileId || '').trim());
        if (cfg.mode === 'openai-compatible') return Boolean(String(cfg.baseUrl || '').trim() && String(cfg.model || '').trim());
        return false;
    };
    return ready(settings.analysisApi) || ready(settings.summaryApi);
}

function remapChronicleFactIds(chronicle, idMap, targetGraph, floor) {
    if (!chronicle || !Array.isArray(chronicle.segments) || !chronicle.segments.length) return chronicle;
    let changed = false;
    const segments = chronicle.segments.map(seg => {
        if (!seg || !Array.isArray(seg.factIds) || !seg.factIds.length) return seg;
        const mapped = [];
        const seen = new Set();
        for (const raw of seg.factIds) {
            const key = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
            if (!key) continue;
            let next = idMap?.get?.(key) || '';
            if (!next && targetGraph?.facts?.has?.(key)) {
                const f = targetGraph.facts.get(key);
                if (!Number.isInteger(floor) || f?.messageId === floor) next = key;
            }
            if (!next && typeof targetGraph?.resolveFactRef === 'function') {
                const f = targetGraph.resolveFactRef(key);
                if (f && (!Number.isInteger(floor) || f.messageId === floor)) next = f.id;
            }
            const finalId = next || key;
            if (finalId !== key) changed = true;
            if (!seen.has(finalId)) {
                seen.add(finalId);
                mapped.push(finalId);
            } else {
                changed = true;
            }
        }
        return { ...seg, factIds: mapped };
    });
    return changed ? { ...chronicle, segments } : chronicle;
}

// Legacy facts can omit an excerpt. A supplied excerpt must be in this
// exact scene. Retain a rejected row's slot to preserve the partial result
// and never resolve its local ID against an unrelated historical fact.
function validateTurnClaims(input, prose, target, priorIds, original = '', audit, floor) {
    const hydrated = prose ? hydrateSentenceAnchors(input, indexSentences(prose)) : input;
    const payload = repairTurnReferences(hydrated,prose,target,priorIds);
    if (!payload.facts?.length || !Array.isArray(payload.facts)) return payload;
    const raw = original ? original.replace(GRAPH_BLOCKS_RE, '') : '';
    const rejected = new Set();
    const facts = payload.facts.map(f => {
        // A legacy paraphrase can omit its quote. A literal copied exclusively
        // from an excluded panel cannot be rescued by omitting the quote.
        const literal = raw && typeof f?.content === 'string' &&
            extractQueryFloorText({ mes:f.content }).text.trim();
        const fromExcludedOnly = literal && includesQuote(raw, literal) && !includesQuote(prose, literal);
        if (!fromExcludedOnly) {
            if (f?.quote == null || (typeof f.quote === 'string' && !f.quote.trim())) return f;
            const quote = typeof f.quote === 'string' ? f.quote.trim() : '';
            const span = quote && !/[<>]/.test(quote) ? findQuoteSpan(prose, quote) : null;
            if (span) {
                return span.exact ? f : { ...f, quote: span.matched };
            }
            const quoteFromExcludedOnly = raw && quote && includesQuote(raw, quote) && !includesQuote(prose, quote);
            if (quote && !/[<>]/.test(quote) && !quoteFromExcludedOnly && typeof quoteMatches === 'function' && quoteMatches(prose, quote)) {
                return f;
            }
        }
        rejected.add(String(f.id ?? ''));
        const reason=fromExcludedOnly ? '仅在被排除的面板中出现' : '事实引文与本段正文不符';
        const grants=Array.isArray(payload.grants) ? payload.grants.filter(g=>String(g?.factId ?? '')===String(f.id ?? '')) : [];
        for (const g of grants.length ? grants : [{factId:f.id}]) {
            auditWrite(audit,target,floor,g,'事实核验','未入图',reason,true,{local:true});
        }
        return {id:f.id,content:''};
    });
    if (!rejected.size) return payload;
    const checked = {...payload, facts, _rejectedFactCount: (payload._rejectedFactCount || 0) + rejected.size};
    for (const key of ['grants','commitments','beliefs','relations']) {
        if (Array.isArray(checked[key])) checked[key] = checked[key].filter(item =>
            !rejected.has(String(item?.factId ?? item?.evidenceFactId ?? '')) &&
            !(Array.isArray(item?.basisFactIds) && item.basisFactIds.some(id => rejected.has(String(id)))));
    }
    return checked;
}

function inspectRealtimeResult(target, event, raw, report, prose = turnEvidence(raw, event.messageId).prose) {
    const floor = event.messageId;
    const { gaps } = reviewTurn({graph:target,event,floor,raw,prose,report,
        autoCommitments:getSettings().autoCommitments !== false});
    if (!gaps.length) return gaps;
    event.reviewPending = true;
    delete event.noNewFacts;
    for (const f of event.coveredPairFloors || []) target.coveredFloors.delete(f);
    event.coveredPairFloors = [];
    event.coverageComplete = false;
    if (report) {
        auditReviewGaps(report.writeAudit ??= createWriteAudit(),target,floor,gaps,
            event.reviewAttempted ? '补缺后仍缺有效知情依据' : undefined);
        report.noNewFacts = false;
        report.hadDelta = !!event.reviewAttempted;
        report.reviewGaps = gaps.length;
    }
    return gaps;
}

function segmentEvidence(raw, event, floor, target) {
    if (!event.segmentIds?.length) return undefined;
    const scenes = [event, ...event.segmentIds.map(id => target.events.get(id)).filter(Boolean)];
    const parts = readTurnDeltas(visibleGraphMarkup(raw, currentStoryFilter())).parts
        .filter(part => turnEvidence(part.prose, floor).prose);
    const groups = [];
    combineTurnDeltas(parts, groups);
    return parts.map((part,i) => ({
        eventId:scenes.find(e => e.segmentIndex === groups[i]?.sceneIndex)?.id,
        text:turnEvidence(part.prose, floor).prose
    }));
}

async function commitTurnRepair({source,raw,prose,gaps,parsed,report,canCommit,covered}) {
    const floor = source.floor;
    const current = realtimeEventAt(graph, floor);
    if (!current?.reviewPending || !matchesTurn(current,source) || !canCommit()) return false;
    // Copy only after the provider finishes so author edits and revocations
    // made while it was running are part of the transaction.
    const staged = new graph.constructor(graph.embedder);
    const data = graph.serialize({binaryEmbeddings:typeof structuredClone === 'function'});
    staged.deserialize(typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data)));
    const event = staged.events.get(current.id);
    const result = await applyTurnPatch(staged, {
        event,floor,prose,gaps,payload:parsed,canCommit,supportedPersonaGrant,audit:report.writeAudit,
        segmentTexts:segmentEvidence(raw,event,floor,staged), autoCommitments:getSettings().autoCommitments !== false
    });
    if (!result || !canCommit()) return false;
    event.silent = true;
    if (result.addedFacts) {
        delete event.metadataOnly;
        const roster=event.participants || [];
        const explicit=staged.applyStoryProfiles({floor,prose,roster,patches:parsed.profilePatches,
            skip:name=>!roster.includes(staged.resolveNpcId(name,{contextNpcs:roster}))});
        report.profileUpdatedCount=explicit.length+staged.projectProfileChanges(
            [...(staged.factsByFloor.get(floor)||[])].map(id=>staged.facts.get(id)),floor,prose,explicit);
    }
    // Re-evaluate the original detached clue only after a new, literal
    // grant was actually accepted in the pending scope of this same reply.
    if (result.grantedPairs.length && event.rejectedPairs?.length && !event.segmentIds?.length) {
        const delta=readTurnDeltas(visibleGraphMarkup(raw,currentStoryFilter()));
        const original=!delta.partial && delta.parts.length===1 && delta.parts[0].payload;
        const grants=(Array.isArray(parsed.grants) ? parsed.grants : []).filter(g=>g &&
            result.grantedPairs.some(p=>p.npcId===g.npcId && p.factId===g.factId) &&
            event.rejectedPairs.some(p=>p.npcId===g.npcId && p.factId===g.factId));
        if (original?.narrative?.length && grants.length) {
            const rebound=repairTurnReferences({...original, grants},prose,staged);
            for (const row of rebound.facts || []) {
                const fact=staged.facts.get(row?.id);
                if (!row?.narrative || !fact || fact.narrative || fact.eventId!==event.id ||
                    fact.content!==row.content || !grants.some(g=>g.factId===row.id && prose.includes(g.quote)) ||
                    original.facts?.some(f=>f?.id===row.id && f.narrative)) continue;
                fact.narrative=row.narrative;
                delete fact.evidenceIssue;
                result.narrativeUpdatedCount++;
                staged.graphVersion++;
            }
        }
    }
    if (event.rejectedPairs?.length) {
        reconcileRejectedPairs(staged,event,{pairs:result.grantedPairs,prose,floor,pruneDenied:true,clearIncomplete:true});
    }
    if (!result.addedGrants && !result.refusedGrants && Array.isArray(parsed?.grants) && parsed.grants.length === 0) {
        const rejectedSet = new Set((event.rejectedPairs || []).map(p => `${p?.factId}\0${p?.npcId}`));
        for (const gap of Array.isArray(gaps) ? gaps : []) {
            if (gap?.kind !== 'grant' || !gap.factId || !gap.npcId) continue;
            if (!staged.hasFactHolderAtFloor(gap.factId)) continue;
            if (rejectedSet.has(`${gap.factId}\0${gap.npcId}`)) continue;
            if (!Array.isArray(event.reviewedNoGrantPairs)) event.reviewedNoGrantPairs = [];
            if (!event.reviewedNoGrantPairs.some(p => p?.factId === gap.factId && p?.npcId === gap.npcId)) {
                event.reviewedNoGrantPairs.push({ factId: gap.factId, npcId: gap.npcId });
            }
        }
    }
    event.reviewAttempted = true;
    const pending = inspectRealtimeResult(staged,event,raw,report,prose);
    const unheldNewFact = result.refusedGrants > 0 && (result.addedFactIds || []).some(fid => {
        const f = staged.facts.get(fid);
        return f && !staged.hasFactHolderAtFloor(fid) && !f.worldVerified;
    });
    if (!pending.length && !parsed.incompleteExtraction && !unheldNewFact && !event.rejectedPairs?.length) {
        delete event.reviewPending;
        restoreFloorCoverage(staged,event,floor,covered,getContext().chat);
    }
    report.ingestedFacts = result.addedFacts;
    report.addedGrants = result.addedGrants;
    report.commitmentUpdatedCount = result.commitmentUpdatedCount;
    report.refusedGrants = result.refusedGrants;
    report.participants = event.participants;
    report.reviewGaps = pending.length;
    staged.rebuildDerivedIndexes();
    graph.deserialize(staged.serialize({binaryEmbeddings:true}));
    return true;
}

function restoreFloorCoverage(targetGraph, event, floor, covered, chat) {
    const evidence = targetGraph.floorEvidence?.(floor);
    if (!event || event.partialDelta || event.incompleteExtraction || event.refusedGrantCount ||
        event.rejectedPairs?.length || event.metadataOnly || !evidence || evidence.gap || !evidence.held) return false;
    const preserve = targetGraph.needsPersonaProse?.(floor);
    event.coveredPairFloors = preserve ? [] : covered;
    event.coverageComplete = event.coveredPairFloors.includes(floor);
    for (const i of covered) {
        if (preserve) targetGraph.coveredFloors.delete(i);
        else if (chat?.[i]) targetGraph.coveredFloors.set(i, floorStamp(chat[i]));
    }
    return true;
}

export function settlePendingFloor(targetGraph, floor, ctx = getContext(), { allowCoverage = true } = {}) {
    if (!targetGraph || !Number.isInteger(floor) || floor < 0) return false;
    const event = realtimeEventAt(targetGraph, floor);
    if (!event?.reviewPending || event.sourceDeleted || event.partialDelta || event.incompleteExtraction ||
        event.refusedGrantCount || event.rejectedPairs?.length || targetGraph.floorEvidence?.(floor).gap) return false;
    const row = ctx?.chat?.[floor];
    if (!isReadableChatRow(row)) return false;
    if (!matchesTurn(event, silentSource(ctx, floor, true))) return false;
    const raw = rowData(row).text;
    const prose = turnEvidence(raw, floor).prose;
    if (!prose.trim()) return false;
    const { gaps } = reviewTurn({
        graph: targetGraph, event, floor, prose, raw,
        autoCommitments: getSettings().autoCommitments !== false
    });
    if (gaps.length) return false;
    delete event.reviewPending;
    if (allowCoverage) {
        const covered = [floor];
        const prev = ctx.chat?.[floor - 1];
        if (event.userStamp && prev?.is_user && floorStamp(prev) === event.userStamp) covered.unshift(floor - 1);
        restoreFloorCoverage(targetGraph, event, floor, covered, ctx.chat);
    }
    targetGraph.graphVersion++;
    return true;
}

function validSilentFact(fact) {
    if (typeof fact?.content !== 'string' || !fact.content.trim()) return false;
    const required = fact.requiresAbilities;
    return required == null || (Array.isArray(required) && required.every(name => typeof name === 'string'));
}

async function extractTurnParts({floor, assistantText, userText, gaps, raw, settings, ctx, job, active, deadline, roleParts}) {
    const { controller } = job;
    // Reasoning and visible JSON share the output budget on both OpenAI-compatible
    // and Google Gemini / profile providers. Keep one request per part and the same deadline.
    const responseLength = 4096;
    const parts = splitTurnSources({assistantText, userText, gaps,smaller:job.smaller});
    const presetCalendar = usesTransAmCalendar();
    const anchor = graph.ensureBaselineTimeAnchor(ctx.chat || [], presetCalendar);
    const { resolvedNpc, isSceneMode } = writingPerspective(ctx, settings);
    const knownFactIds = new Set();
    const answered = [];
    const spoken = new Set();
    const rawCardName = String(ctx?.name2 || '').trim();
    const cardCharName = rawCardName && !looksLikeCardTitleLabel(rawCardName) ? rawCardName : '';
    let loreCatalog = null;
    if (parts.some(p => p.assistantText) && ctx && typeof collectCharacterLoreEntries === 'function') {
        try {
            const explicitSummaryBook = String(ctx?.chatMetadata?.ta_big_summary_v1?.book || '').trim();
            const entries = await boundedTurnWait(
                collectCharacterLoreEntries(ctx, { excludeBooks: explicitSummaryBook ? [explicitSummaryBook] : [] }),
                1500,
                controller?.signal
            );
            if (Array.isArray(entries) && entries.length) loreCatalog = indexedLoreCatalog(entries);
        } catch { /* best-effort cold-start lore scan */ }
    }
    let lastError;
    for (const part of parts) {
        job.stage = 'prepare';
        if (!active()) return null;
        const left = deadline - Date.now();
        if (left <= 0) throw Error('后台建图超时');
        const targets = gaps.filter(g => part.assistantText.includes(g.text));
        const refs = targets.map(({kind,factId,npcId,sourceType}) => {
            const f = graph.facts.get(factId);
            if (f) {
                knownFactIds.add(f.id);
                if (f.shortId) knownFactIds.add(f.shortId);
            }
            return {kind, factId:f?.id, npcId, ...(sourceType && {sourceType,content:f?.content})};
        });
        const personaName = graph.npcs?.get(graph.personaIdAtFloor?.(floor))?.name || '';
        const knownNpcs = characterRoster(graph,part.assistantText || part.userText,floor,resolveLatestObservedPresence(ctx.chat, floor-1),24);
        const excludedNpcs = [...graph.excludedNpcs.values()].map(n => n.name);
        const sentenceIdx = part.assistantText ? indexSentences(part.assistantText) : null;
        const rosterHints = sentenceIdx
            ? formatRosterHints(scanFloorRosterHints(sentenceIdx, {
                graph, floor, personaName, knownNpcs, excludedNpcs, loreCatalog, cardCharName
            }))
            : '';
        const msgs = buildSilentTurnExtractionMessages({
            floor, userText:part.userText, assistantText:part.assistantText,
            sentenceIndex: sentenceIdx, rosterHints,
            personaName,
            knownNpcs,
            allowBeliefs:settings.recallV2?.theoryOfMind!==false, excludedNpcs,
            storyTimeHint: presetCalendar ? readTransAmCalendar(raw) : anchor?.currentLabel || anchor?.baseLabel || '',
            presetCalendar, cardTitle: activeCardTitleForFilter(ctx),
            storyScopeDesc: '下方正文已按 [S1][S2]... 分句编号，优先通过 quoteIds（如 [1] 或 [1,2]）引用句号，直接以本段为证据。只返回纯 JSON，不要输出标签。',
            customSystemRules: settings?.customPrompts?.silentExtract || ''
        });
        const rules = [msgs[0].content];
        if (floor === 0) rules.push('这是角色卡开场白，没有上一条用户输入。userPresent 填 []，仅提取正文已发生的变化，不补写主角发言。省略空的可选字段，保留事实、授权和原句。');
        if (gaps.length) rules.push('仅补指定缺项。秘密仅可补具名当事人 ACTOR，须有完整原句。已有事实沿用给出的 factId，只补 grants 或 commitments，勿重建。漏掉的事实 content 与 quote 均逐字照录本段简短完整原句。present 列真实在场者，所有授权及约定逐项附原句。无原文依据时留空。');
        if (parts.length > 1) rules.push(`本轮第 ${part.partIndex + 1}/${parts.length} 段，前后可能重叠。仅据当前段提取，每条事实附 quoteIds 或 quote 照录原句，使用段内唯一编号。`);
        if (!part.assistantText) rules.push('本段仅为前置用户输入。不得推断在场和知情，不得生成事实或授权。仍须返回 facts:[] 和 grants:[]，可摘录已公开说出的带引号原句到 spoken 数组，禁止提取旁白、动机或心理活动。');
        const nc = settings?.nativeChronicle || {};
        const wantCombinedChronicle = Boolean(
            nc.enabled &&
            nc.writeMode !== 'relay' &&
            !gaps.length &&
            parts.length === 1 &&
            part.assistantText
        );
        if (wantCombinedChronicle) {
            const chronicleRules = resolveCustomPrompt(settings?.customPrompts, 'floorChronicle', DEFAULT_CHRONICLE_PROMPT_RULES);
            rules.push(buildCombinedChronicleInstruction(chronicleRules, { targetMinChars: nc.targetMinChars || 350 }));
        }
        const systemPrompt = buildBackfillSystemPrompt(rules.join('\n'), {
            mode:settings.summaryApi?.mode || 'tavern',customSystemPrefix:settings.summaryApi?.customSystemPrefix || ''
        });
        const observedPrev = resolveLatestObservedPresence(ctx.chat, floor - 1);
        const hint = part.assistantText && turnContinuityHint(graph, {
            floor,prose:part.assistantText,activeNpc:resolvedNpc,isSceneMode,
            contextNpcs:observedPrev,autoCommitments:settings.autoCommitments !== false
        });
        const stateAnchors = part.assistantText && !gaps.length && typeof buildDynamicStateAnchors === 'function' && buildDynamicStateAnchors(graph, {
            floor, prose: part.assistantText,
            candidateIds: [resolvedNpc, ...observedPrev].filter(Boolean),
            includeItems: true
        });
        if (hint) for (const m of hint.matchAll(/^\["(?:旧事实|已知状态|未结线索)","(f\d+)"/gm)) knownFactIds.add(m[1]);
        const context = part.assistantText && spoken.size && part.assistantStart === 0
            ? '上条输入较早的直接引语，仅供指代对照，不作为事实或知情依据。' + JSON.stringify([...spoken]) : '';
        const prompt = [msgs[1].content, context, refs.length && '待核实的缺项（编号仅供对应）'+JSON.stringify(refs), hint, stateAnchors,
            settings.autoCommitments !== false && graph.commitments?.size && part.assistantText &&
                backfillTrackingHint(graph,[{text:part.assistantText,refs:[[floor]]}])].filter(Boolean).join('\n');
        const timeoutMs = Math.min(90000,left);
        const fragment = parts.length>1 && !gaps.length && part.assistantText ?
            JSON.stringify([job.chatId,job.floor,job.swipe,job.stamp,job.userStamp,job.userSwipe,job.personaStamp,
                job.rule,job.route,part.assistantStart,part.assistantText.length]) : '';
        if (fragment && buildState.fragmentCache.has(fragment)) {
            (job.pieces ??= new Set()).add(fragment);
            answered.push({...part,payload:JSON.parse(buildState.fragmentCache.get(fragment))});
            traceFlow('reused',floor,{segment:part.partIndex+1,parts:parts.length});
            continue;
        }
        job.callCount=(job.callCount||0)+1;
        traceFlow(job.patching?'patch':'extracting',floor,{segment:part.partIndex+1,parts:parts.length,body:part.assistantText.length,attempt:job.attempt,wait:job.queueMs});
        let parsed = null;
        const diagnostics = {};
        const start = nowMs();
        const partAbort = createLinkedAbort(controller?.signal);
        try {
            job.stage = 'request';
            const output = await boundedTurnWait(generateSummary(settings.summaryApi, {
                ...STRUCTURED_EXTRACTION_OPTIONS, singleResult:true,
                systemPrompt,prompt,responseLength,graphBuild:true,requireComplete:true,signal:partAbort.signal,timeoutMs,diagnostics
            },ctx), timeoutMs,controller?.signal,partAbort.abort);
            if (!active()) return null;
            job.stage = 'validate';
            diagnostics.responseChars = typeof output === 'string' ? output.length : 0;
            const storyTimeSeed = presetCalendar ? readTransAmCalendar(raw) : (anchor?.currentLabel || anchor?.baseLabel || '');
            const chronicleParsed = (wantCombinedChronicle || (typeof output === 'string' && /<haro_chronicle\b/i.test(output)))
                ? parseChronicleOutput(output, {
                    floor,
                    storyTime: '',
                    location: '',
                    sourceStamp: job.stamp || '',
                    swipeId: job.swipe ?? 0,
                    source: 'combined'
                })
                : null;
            const graphOutput = chronicleParsed ? chronicleParsed.graphText : output;
            parsed = parseSilentTurnDeltaResponse(graphOutput, { targeted:part.targeted });
            if (!parsed || (parsed.facts !== undefined &&
                (!Array.isArray(parsed.facts) || !parsed.facts.every(validSilentFact)))) {
                diagnostics.result = parsed ? '事实字段不合规，请核对内容和能力列表'
                    : !String(graphOutput).includes('{') ? '未找到 JSON 对象' : 'JSON 不完整或缺少有效建图字段';
                throw Object.assign(Error('无有效增量'), {code:'SILENT_INVALID'});
            }
            if (chronicleParsed && wantCombinedChronicle) {
                if (chronicleParsed.chronicle) {
                    if (!chronicleParsed.chronicle.storyTime) {
                        const turnTime = typeof parsed.storyTime === 'string' ? parsed.storyTime.trim() : '';
                        chronicleParsed.chronicle.storyTime = turnTime || storyTimeSeed || '';
                    }
                    if (!chronicleParsed.chronicle.location && typeof parsed.location === 'string' && parsed.location.trim()) {
                        chronicleParsed.chronicle.location = parsed.location.trim();
                    }
                    if (chronicleParsed.truncated) {
                        chronicleParsed.chronicle.source = 'combined_truncated';
                    }
                }
                job.chronicleResult = chronicleParsed;
            }
            if (sentenceIdx) parsed = hydrateSentenceAnchors(parsed, sentenceIdx);
            if (!part.assistantText) {
                // Only carry literal dialogue, never generated paraphrases of
                // player intent. No input-only part can create an event.
                for (const quote of Array.isArray(parsed.spoken) ? parsed.spoken : []) {
                    if (spoken.size >= 6) break;
                    if (typeof quote === 'string' && quote.length <= 100 &&
                        /^(?:“[^”]+”|「[^」]+」|\x22[^\x22]+\x22)$/.test(quote) &&
                        part.userText.includes(quote)) spoken.add(quote);
                }
            }
            parsed = validateTurnClaims(parsed,part.assistantText,graph,undefined,raw,job.writeAudit,floor);
            if (parsed?._rejectedFactCount) job.rejectedFacts = (job.rejectedFacts || 0) + parsed._rejectedFactCount;
            if (fragment && !parsed.incompleteExtraction && !parsed.partialDelta &&
                parsed.facts?.every(f=>f.content) && Array.isArray(parsed.grants)) {
                (job.pieces ??= new Set()).add(fragment);
                cachePart(fragment,JSON.stringify(parsed));
            }
            const rejected = parsed.facts?.filter(f=>!f.content).length || 0;
            diagnostics.result = '候选事实 '+(parsed.facts?.length || 0)+' · 引文未通过 '+rejected+
                ' · 候选授权 '+(Array.isArray(parsed.grants) ? parsed.grants.length : 0);
        } catch (err) {
            job.received = diagnostics.http >= 200 && diagnostics.http < 300;
            // A transport failure after one valid part only appears in the
            // partial receipt. A whole-turn failure already has its own cause.
            if (answered.some(row=>row.payload && row.assistantText)) {
                diagnostics.result ||= silentFailureReason(err,job.stage);
            }
            diagnostics.retryAfterMs = err?.retryAfterMs;
            job.partError = err;
            if (!active() || err?.name === 'AbortError') throw err;
            // Partial provider outages must not discard already verified pieces.
            // Stop sending after a transport error, continue past malformed JSON.
            if (err?.code !== 'SILENT_INVALID') {
                if (!answered.some(row => row.payload && row.assistantText)) throw err;
                answered.push({...part,payload:null});
                break;
            }
            lastError = err;
            parsed = null;
        } finally {
            partAbort.cleanup();
            diagnostics.elapsed = Math.round(nowMs()-start);
            job.http = diagnostics.http;
            job.retryAfterMs = diagnostics.retryAfterMs;
            job.lastInfo = diagnostics;
            if (parts.length>1 && active()) traceFlow('fragment',floor,{segment:part.partIndex+1,parts:parts.length,
                ...apiFlowFields(diagnostics,parsed ? null:job.partError)},!parsed,job.chatId);
            // Bound the persisted footprint for exceptionally long openings.
            // Always retain the last request, including a failure after good parts.
            if (job.calls.length === 8) job.calls.splice(3, 2, '… 中间分段已省略 …');
            job.calls.push('第 '+(part.partIndex+1)+'/'+parts.length+' 段 · '+
                (part.assistantText ? '正文 '+part.assistantText.length+' 字符' : '仅用户输入')+
                '\n'+apiDiagnosticLines(diagnostics));
        }
        answered.push({...part,payload:parsed});
    }
    if (!answered.some(row => row.payload && row.assistantText)) {
        throw lastError || Object.assign(Error('无有效增量'),{code:'SILENT_INVALID'});
    }
    job.stage = 'validate';
    return mergeTurnResponses(answered,{knownFactIds,graph,roleParts,fullProse:assistantText});
}

async function _gePreloadTurnLore({ chatId, messageIndex, parsed, rawAssistant, assistantProse, sharedLore, signal, active, controller, job }) {
    if (!active() || getContext()?.chat?.[messageIndex]?.is_system ||
        !getSettings().enabled || getSettings().autoSeedProfileFromLore === false ||
        !profileHooks.prepareTurnLoreSeeds) {
        return { preloadedLore: null, aborted: false };
    }
    const activeProtag = graph.activePersonaId;
    const candidates = [...new Set([
        ...(activeProtag && graph.npcs.has(activeProtag) ? [activeProtag] : []),
        ...collectPayloadNpcNames(parsed),
        ...peekInlineCandidateNpcs(rawAssistant, messageIndex, getContext()?.chat)
    ])];
    if (!candidates.length) return { preloadedLore: null, aborted: false };
    const hasQueuedReply = messageIndex === 0 && [...buildState.silentExtractJobs.values()]
        .some(other => other !== job && other.chatId === chatId);
    const priorEvent = realtimeEventAt(graph, messageIndex);
    const pendingRollbackFloor = priorEvent && !priorEvent.partialDelta ? messageIndex : null;
    let preloadedLore = null;
    try {
        preloadedLore = await profileHooks.prepareTurnLoreSeeds(getContext(), chatId, candidates, {
            floorIndex: messageIndex,
            pendingRollbackFloor,
            encounterText: assistantProse,
            shared: sharedLore,
            allowLlm: !hasQueuedReply,
            signal,
            targetGraph: graph,
            canCommit: active,
            cardTitle: activeCardTitleForFilter(getContext())
        });
    } catch (err) {
        if (signal?.aborted) return { preloadedLore: null, aborted: true };
        log('新角色建图前世界书预拉取失败，继续建图:', err?.message || err);
    }
    if (!active()) {
        if (!controller?.signal?.aborted && !signal?.aborted &&
            currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled) {
            traceFlow('rejected', messageIndex);
        }
        return { preloadedLore: null, aborted: true };
    }
    return { preloadedLore, aborted: false };
}

async function _geCommitSilentExtractResult({
    chatId, messageIndex, job, state, rawAssistant, assistantProse, signature, prevUserFloor, prevUserStamp,
    gaps, patching, parsed, roleParts, preloadedLore, active, controller, reconcileActive, noteStaleProse,
    appearingUnseeded, refusedGrantObjects
}) {
    return enqueueGraphWrite(chatId, async () => {
        job.stage = 'write';
        storeState.activeWriteContext.floor=messageIndex;
        const liveCtx = getContext();
        const liveMsg = liveCtx?.chat?.[messageIndex];
        const commitRec = reconcileActive(liveCtx);
        if (!liveMsg || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || !commitRec.ok) {
            if (currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled && !controller?.signal?.aborted) {
                if (!noteStaleProse(liveCtx)) traceFlow('rejected', messageIndex);
            }
            return;
        }
        if (commitRec.rebound) {
            state.expectedStamp = commitRec.live.stamp;
            state.source = { ...state.source, ...commitRec.live };
            job.stamp = state.expectedStamp;
            if (buildState.interruptedTurns.has(messageIndex)) buildState.interruptedTurns.set(messageIndex, state.source);
            traceFlow('rebound', messageIndex);
        }
        // 修复 #9：仅把实际完整送审且指纹未变的楼层记为已覆盖，绝不遮盖被截断或未送入/已编辑的历史楼层
        const livePrevUserOk = prevUserFloor !== null &&
            liveCtx.chat?.[prevUserFloor] &&
            floorStamp(liveCtx.chat[prevUserFloor]) === prevUserStamp;
        if (prevUserFloor !== null && !livePrevUserOk) return;
        const exactCoveredFloors = parsed.incompleteExtraction ? [] : [messageIndex];
        if (!parsed.incompleteExtraction && prevUserFloor !== null && livePrevUserOk) exactCoveredFloors.push(prevUserFloor);
        const report = {writeAudit:job.writeAudit};
        if (job.rejectedFacts) report.rejectedFacts = job.rejectedFacts;
        const previous = realtimeEventAt(graph, messageIndex);
        const supplement = previous?.partialDelta && matchesTurn(previous, state.source);
        const apply = supplement ? parseAndApplyGraphMarkup : applyDeltaPayloadToGraph;
        const seededDone = new Set();
        const appliedSeeds = new Set();
        const applySeed = id => {
            const resolved = graph.npcs.has(id) ? id : graph.resolveNpcId?.(id);
            if (!resolved || appliedSeeds.has(resolved)) return;
            const npc = graph.npcs.get(resolved);
            if (!npc) return;
            const need = profileHooks.evaluateLoreSeedNeed?.(graph, npc, { allowLlm: true, canUseSubApi: true });
            if (need && !need.needsSeed) return;
            appliedSeeds.add(resolved);
            const r = profileHooks.applyLoreSeedToNpc?.(graph, resolved, preloadedLore, {
                floor: messageIndex, recordRevision: true, chatId
            });
            if (r?.applied && !r.hasStages && !r.hasLockedStages && !r.needsLlm && (!r.partial || r.llmAttempted)) {
                seededDone.add(resolved);
            }
        };
        const activeProtag = graph.activePersonaId;
        if (preloadedLore && activeProtag && graph.npcs.has(activeProtag)) {
            applySeed(activeProtag);
        }
        const onSeedNpcs = preloadedLore ? (ids => { for (const id of ids) applySeed(id); }) : null;
        const commitIdMap = new Map();
        const ok = patching ? await commitTurnRepair({
            source: state.source,raw:rawAssistant,prose:assistantProse,gaps,parsed,report,canCommit:active,covered:exactCoveredFloors
        }) : await apply(supplement ? rawAssistant : parsed, messageIndex, graph, {
            supplemental: supplement ? parsed : null,
            roleParts: supplement ? undefined : (roleParts.length ? roleParts : [{payload:parsed,evidence:assistantProse}]),
            stamp: state.expectedStamp, rawChat: liveCtx.chat,
            overrideCoveredFloors: exactCoveredFloors, reviewFilter:signature,
            truncated: Boolean(parsed.incompleteExtraction), silent: true, source: state.source,
            cardTitle: activeCardTitleForFilter(liveCtx), sourceText: rawAssistant, report, canCommit:active,
            onSeedNpcs, idMap: commitIdMap
        });
        if (!ok) return;
        let missing = [];
        if (ok !== 'duplicate' && !patching && !supplement) {
            const event = realtimeEventAt(graph,messageIndex);
            if (event) missing = inspectRealtimeResult(graph,event,rawAssistant,report,assistantProse);
        }
        // Never infer the remainder of an incomplete batch from a
        // second model answer. A raw retry still needs all its parts.
        const followUp = !patching && missing.length && !parsed.incompleteExtraction &&
            (missing.some(g=>g.kind==='grant' && g.sourceType) || parsed.noNewFacts === true || parsed.facts?.some(f =>
                (f?.quote || f?.anchor || f?.content) && includesQuote(assistantProse, f.quote || f.anchor || f.content)));
        if (!followUp) buildState.interruptedTurns.delete(messageIndex);
        if (parsed.incompleteExtraction && job.partError) {
            job.partial=true;
            recordSilentFailure(state.source,'分片提取不完整',turnDiagnostics(job,'分片提取不完整'),job,job.partError);
        }
        if (!parsed.incompleteExtraction && ok !== 'duplicate' && !patching) {
            const committedEv = realtimeEventAt(graph, messageIndex);
            const presentIds = committedEv?.participants?.length
                ? committedEv.participants
                : (report.participants?.length ? report.participants : [...(graph.messagePresence.get(messageIndex) || [])]);
            applyVerifiedAddressForms(graph, assistantProse, messageIndex, presentIds, committedEv?.id || null);
            applyVerifiedSelfTitle(graph, assistantProse, messageIndex, presentIds, committedEv?.id || null, {
                allowDialogue: Boolean(committedEv && !committedEv.metadataOnly && !committedEv.noNewFacts)
            });
            const pendingGuardList = guardState.findingsByChat?.get(chatId);
            const existingGuard = Array.isArray(pendingGuardList)
                ? pendingGuardList.find(r => r && r.floor === messageIndex && !r.consumed && !r.dismissed)
                : null;
            if (existingGuard && assistantProse) {
                const prevUserRow = messageIndex > 0 && liveCtx?.chat?.[messageIndex - 1]?.is_user
                    ? liveCtx.chat[messageIndex - 1]
                    : null;
                const recheck = checkReplyConsistency(graph, {
                    floor: messageIndex,
                    prose: assistantProse,
                    presentNpcs: presentIds,
                    recentPublicText: prevUserRow?.mes || ''
                });
                if (!recheck.findings.length) {
                    invalidateGuardRecords(guardState, chatId, { floor: messageIndex });
                    if (existingGuard.logId && memoryLogStore?.updateOpStats) {
                        memoryLogStore.updateOpStats(chatId, existingGuard.logId, { guardStatus: 'resolved', findings: [] });
                    }
                } else {
                    storeGuardRecord(guardState, chatId, {
                        id: existingGuard.id,
                        floor: messageIndex,
                        stamp: existingGuard.stamp,
                        swipe: existingGuard.swipe,
                        ...(existingGuard.logId ? { logId: existingGuard.logId } : {}),
                        findings: recheck.findings
                    });
                    if (existingGuard.logId && memoryLogStore?.updateOpStats) {
                        memoryLogStore.updateOpStats(chatId, existingGuard.logId, {
                            findings: recheck.findings.map(f => ({
                                id: f.id,
                                kind: f.kind,
                                severity: f.severity,
                                npcId: f.npcId,
                                npcName: f.npcName,
                                summary: f.summary,
                                excerpt: f.excerpt
                            }))
                        });
                    }
                }
            }
        }
        if (!parsed.incompleteExtraction && ok !== 'duplicate' && !patching && messageIndex >= 30 && graph.facts.size >= 60 && typeof graph.compactTransientMemories === 'function') {
            graph.compactTransientMemories({ currentFloor: messageIndex, minAgeFloors: 24, minFactsThreshold: 60, maxCompactPerRun: 8 });
        }
        let chronicleCommitted = false;
        const chronicleResult = !patching ? job.chronicleResult : null;
        if (!patching && ok !== 'duplicate' && chronicleResult?.chronicle && typeof graph.setFloorSummary === 'function') {
            const committedEv = realtimeEventAt(graph, messageIndex);
            const remappedChronicle = remapChronicleFactIds(chronicleResult.chronicle, commitIdMap, graph, messageIndex);
            const savedChronicle = graph.setFloorSummary(messageIndex, {
                ...remappedChronicle,
                floor: messageIndex,
                sourceStamp: state.expectedStamp,
                swipeId: state.source?.swipe ?? (liveMsg.swipe_id ?? 0),
                storyTime: remappedChronicle.storyTime || committedEv?.timestamp || '',
                location: remappedChronicle.location || committedEv?.location || ''
            });
            chronicleCommitted = Boolean(savedChronicle) || graph.getFloorSummary?.(messageIndex)?.manualEdited === true;
            if (savedChronicle) {
                report.chronicleSaved = true;
                report.chronicleChars = savedChronicle.totalChars || 0;
            }
        }
        if (!patching && chronicleResult?.truncated) {
            report.chronicleTruncated = true;
        }
        job.stage = 'save';
        if (!await persistCurrentGraph(chatId)) {
            report.saved=false;
            recordMarkupReport(chatId,messageIndex,report,patching?'本轮局部补缺':'后台静默建图',job._liveOp);
            return;
        }
        if (!parsed.incompleteExtraction) for (const id of job.pieces||[]) buildState.fragmentCache.delete(id);
        if (ok === 'duplicate') return;
        recoveryHooks.scheduleTurnVectors(messageIndex);
        if (!patching && !parsed.incompleteExtraction) {
            const liveSettings = getSettings();
            const nc = liveSettings?.nativeChronicle || {};
            const isRelay = nc.writeMode === 'relay';
            const truncatedCombined = Boolean(chronicleResult?.truncated);
            if (truncatedCombined) {
                traceFlow('chronicleTruncated', messageIndex, report.chronicleChars ? { output: report.chronicleChars } : {}, true);
            } else if (report.chronicleSaved) {
                traceFlow('chronicleSaved', messageIndex, { output: report.chronicleChars || 0 });
                try { syncHooks.syncHaroBridgeState?.(); } catch { /* ignore */ }
            }
            const needChronicleRetry = !chronicleCommitted || truncatedCombined;
            if (nc.enabled &&
                (isRelay || (nc.autoRetryMissing !== false && needChronicleRetry)) && hasNonTavernChronicleApi(liveSettings)) {
                const existingSummary = graph.getFloorSummary?.(messageIndex);
                const manualLocked = existingSummary?.manualEdited === true;
                const alreadyValid = !truncatedCombined && graph.hasValidFloorSummary?.(messageIndex, liveMsg);
                if (!manualLocked && !alreadyValid) {
                    try {
                        chronicleHooks.scheduleFloor?.(chatId, messageIndex, {
                            source: isRelay ? 'relay' : 'retry',
                            retryTruncated: truncatedCombined
                        });
                    } catch { /* non-blocking */ }
                }
            }
        }
        report.partial = Boolean(parsed.incompleteExtraction);
        report.followUp = !!followUp;
        traceFlow(report.partial ? 'partial' : patching ? (report.reviewGaps || report.refusedGrants ? 'preserved' : 'repaired'):'built',messageIndex,
            {...reportCounts(report),...apiFlowFields(job.lastInfo),ms:Math.round(nowMs()-job.start),calls:job.callCount},report.partial);
        report.diagnostics = turnDiagnostics(job,null,report);
        const refusedIds = new Set((report.refusedGrantObjects || []).map(g => graph.resolveNpcId(g?.npcId)).filter(Boolean));
        const touched = [...(report.participants || []), ...(report.trackedNpcs || []), ...(report.createdNpcs || [])];
        appearingUnseeded.push(...profileHooks.collectUnseededParticipants(touched, graph)
            .filter(id => !seededDone.has(id) || refusedIds.has(id)));
        if (Array.isArray(report.refusedGrantObjects)) refusedGrantObjects.push(...report.refusedGrantObjects);
        recordMarkupReport(chatId, messageIndex, report, patching ? '本轮局部补缺' : '后台静默建图', job._liveOp);
        // A display error must not request a second extraction of a saved turn.
        try {
            await syncGhostHiddenFloors(getContext());
            if (panelState.mounted && currentChatId() === chatId) uiHooks.updateStatus();
        } catch (err) { log('建图已保存，界面刷新失败', err?.name); }
        return followUp ? missing : [];
    });
}

async function _geHandleSilentJobError({ err, chatId, messageIndex, key, job, state, controller, reconcileActive, retireChangedConfig }) {
    if (changedTurnConfig(job) && job.stage!=='save' && job.stage!=='write') {
        await retireChangedConfig();
        return;
    }
    const errRec = reconcileActive(getContext());
    if (buildState.silentExtractJobs.get(key) === job && (!controller?.signal?.aborted || err?.code === 'TURN_TIMEOUT') &&
        getSettings().enabled && errRec.ok) {
        if (errRec.rebound) {
            state.source = { ...state.source, ...errRec.live };
            state.expectedStamp = state.source.stamp;
            job.stamp = state.expectedStamp;
        }
        const failure = silentFailureReason(err, job.stage);
        if (failure.endsWith('超时')) noteTurnTimeout(chatId, '建图', messageIndex);
        const reason = (job.patching ? '局部补缺 · ' : '') + failure;
        buildState.interruptedTurns.delete(messageIndex);
        recordSilentFailure(state.source, reason, turnDiagnostics(job,reason),job,err);
        // Clear the interrupted-turn marker without masking the original
        // error or saving a partially written graph after a local exception.
        if (job.stage !== 'write' && job.stage !== 'save') {
            try { await enqueueGraphWrite(chatId, () => persistCurrentGraph(chatId)); }
            catch (saveError) { log('未能清除后台建图中断标记', saveError?.name); }
        }
    }
}

export function enqueueSilentTurnExtraction(chatId, messageIndex, expectedStamp, source = silentSource(getContext(), messageIndex), manualRetry = false) {
    if (!chatId || !Number.isInteger(messageIndex) || messageIndex < 0 ||
        !source || source.chatId !== chatId || source.floor !== messageIndex || source.stamp !== expectedStamp) return;
    const entryCtx = getContext();
    const entryRec = reconcileLiveTurnSource(entryCtx, source, { allowArchived: false });
    if (!entryRec.ok) return;
    if (entryRec.rebound) {
        source = { ...source, ...entryRec.live };
        expectedStamp = source.stamp;
        traceFlow('rebound', messageIndex);
    }
    const key = `${chatId}:${messageIndex}`;
    if (pendingSilentTurn(entryCtx, messageIndex)) return;
    const prior=realtimeEventAt(graph,messageIndex);
    if (!manualRetry && prior?.reviewAttempted && matchesTurn(prior,source)) return;
    source=bindTurnConfig(source);
    buildState.interruptedTurns.set(messageIndex, source);
    buildState.failedSilentJobs.delete(key);
    abortSilentJobsForChat(chatId, messageIndex);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const initialFilter = currentStoryFilter();
    const initialMsg = entryCtx?.chat?.[messageIndex];
    const initialProse = initialMsg ? turnEvidence(rowData(initialMsg).text, messageIndex, initialFilter).prose : null;
    const job = { ...source, controller, stage:'prepare', manualRetry, queuedAt:nowMs(), attempt:source.attempt || 1,
        filter: initialFilter, expectedProse: initialProse };
    traceFlow('queued',messageIndex,{tasks:buildState.silentExtractJobs.size+1,attempt:job.attempt});
    buildState.silentExtractJobs.set(key, job);
    let requeueFresh = null;

    void queueTurnTask(chatId, 'graph', async signal => {
        if (buildState.silentExtractJobs.get(key) !== job || controller?.signal?.aborted) return;
        const s = getSettings();
        const ctx = getContext();
        if (!s.enabled || storeState.activeGraphChatId !== chatId) return;
        const startRec = reconcileLiveTurnSource(ctx, source, { allowArchived: false });
        if (!startRec.ok) {
            traceFlow('rejected', messageIndex);
            return;
        }
        if (startRec.rebound) {
            if (matchesTurn(realtimeEventAt(graph, messageIndex), startRec.live)) return;
            // Host scripts (e.g. TRANS-AM / MVU) may update metadata tags
            // in-place without emitting MESSAGE_EDITED while queued.
            source = bindTurnConfig({ ...source, ...startRec.live });
            expectedStamp = source.stamp;
            Object.assign(job, source);
            buildState.interruptedTurns.set(messageIndex, source);
            traceFlow('rebound', messageIndex);
        }
        // Never submit a previous turn to a newly selected destination without
        // an explicit retry. Keep the same protection on resume and reload.
        const retireChangedConfig=async()=>{
            if (buildState.silentExtractJobs.get(key)!==job || !changedTurnConfig(job) ||
                !reconcileLiveTurnSource(getContext(),source,{allowArchived:false}).ok || !buildState.interruptedTurns.has(messageIndex)) return false;
            buildState.interruptedTurns.delete(messageIndex);
            job.stage='config';
            recordSilentFailure(source,retryLabels.switched,null,job);
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return true;
        };
        if (changedTurnConfig(job)) { await retireChangedConfig(); return; }
        if (s.realtimeBuildMode==='inline' || (s.summaryApi?.mode || 'tavern')==='tavern') return;
        // 修复 #10：遇到回填或三红总结正忙时延迟入队，任务结束后校验指纹自动补跑，绝不永久丢弃
        if (backgroundSuspended() || archiveState.backfillJob || scoreState.recallJudgeJob || rubyBusy(chatId) || detectTransAmPresence(ctx, globalThis).busy) {
            traceFlow('pending',messageIndex);
            buildState.deferredSilentJobs.set(key, { ...source, manualRetry });
            return;
        }
        const msg = ctx.chat?.[messageIndex];

        if (!manualRetry && buildConnectionPaused(s)) {
            const hold=buildState.connectionHold;
            buildState.interruptedTurns.delete(messageIndex);
            recordSilentFailure(source,retryLabels[hold.code],null,job,{status:hold.code==='setup'?401:429,code:hold.code==='quota'?'insufficient_quota':null,retryAfterMs:hold.until-Date.now()});
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return;
        }
        job.queueMs = Math.round(nowMs()-job.queuedAt);
        const rawAssistant = rowData(msg).text;
        const filter = currentStoryFilter(s);
        const {prose:assistantProse,signature} = turnEvidence(rawAssistant,messageIndex,filter);
        if (!assistantProse.trim()) {
            buildState.interruptedTurns.delete(messageIndex);
            job.stage='scope';
            recordSilentFailure(source,retryLabels.missing,null,job);
            await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
            return;
        }
        job.filter = filter;
        job.expectedProse = assistantProse;
        const prevUserFloor = source.userStamp ? messageIndex - 1 : null;
        const prevMsg = prevUserFloor !== null ? ctx.chat[prevUserFloor] : null;
        const prevUserStamp = prevMsg ? floorStamp(prevMsg) : null;
        const userText = prevMsg ? String(rowData(prevMsg).text || '').trim() : '';
        job.mode = s.realtimeBuildMode === 'background' ? '纯后台' : '混合兜底';
        job.bodyChars = assistantProse.length;
        job.userChars = userText.length;
        job.calls = [];
        job.start = nowMs();
        const reconcileActive = (liveCtx) => reconcileLiveTurnSource(liveCtx, source, {
            allowArchived: true, filter, expectedProse: assistantProse
        });
        const noteStaleProse = (liveCtx) => {
            if (requeueFresh || controller?.signal?.aborted || signal?.aborted || (source.reboundCount || 0) >= 1) return false;
            const rec = reconcileActive(liveCtx);
            if (rec.reason === 'prose_changed' && rec.live && canReadRealtimeReply(liveCtx?.chat?.[messageIndex], false)) {
                requeueFresh = { ...rec.live, reboundCount: (source.reboundCount || 0) + 1 };
                return true;
            }
            return false;
        };
        const active = () => getSettings().enabled && getSettings().realtimeBuildMode !== 'inline' &&
            buildState.silentExtractJobs.get(key) === job && !controller?.signal?.aborted && !signal?.aborted &&
            storeState.activeGraphChatId === chatId && reconcileActive(getContext()).ok &&
            job.route===buildRoute() && JSON.stringify(filter) === JSON.stringify(currentStoryFilter());
        // At most one full extraction and one local correction. Both consume
        // the same deadline. Never enqueue another repair from a repair.
        const deadline = Date.now() + 105000;
        let appearingUnseeded = [], refusedGrantObjects = [];
        const sharedLore = {};
        const state = { source, expectedStamp };
        const extract = async (gaps) => {
            const patching = gaps.length > 0;
            job.start = nowMs();
            job.calls = [];
            job.rejectedFacts = 0;
            job.patching = patching;
            job.chronicleResult = null;
            job.writeAudit = createWriteAudit((patching ? '后台补缺' : '后台建图') +
                (job.swipe>0 ? ' 第'+(job.swipe+1)+'个回复' : ''));
            job.received = false;
            job.stage = 'prepare';
            const liveOp = beginLiveOp(chatId, {
                opType: 'ingest',
                floor: messageIndex,
                title: `${patching ? '本轮局部补缺' : '后台静默建图'} · 第 ${messageIndex} 楼`,
                summary: `正在提取第 ${messageIndex} 楼剧情事实与角色知情权…`
            });
            job._liveOp = liveOp;
            try {
                const roleParts = [];
                let parsed;
                try {
                    parsed = await extractTurnParts({floor:messageIndex,assistantText:assistantProse,roleParts,
                        userText,gaps,raw:rawAssistant,settings:s,ctx,job,active,deadline});
                } catch (err) {
                    if (patching && active()) auditReviewGaps(job.writeAudit,graph,messageIndex,gaps,'补缺请求或解析失败，未能核实该角色');
                    throw err;
                }
                if (!parsed || !active()) {
                    if (!active() && !controller?.signal?.aborted && !signal?.aborted &&
                        currentChatId() === chatId && storeState.activeGraphChatId === chatId && getSettings().enabled) {
                        if (!noteStaleProse(getContext())) traceFlow('rejected', messageIndex);
                    }
                    return;
                }
                let preloadedLore = null;
                if (!patching) {
                    const loaded = await _gePreloadTurnLore({
                        chatId, messageIndex, parsed, rawAssistant, assistantProse, sharedLore, signal, active, controller, job
                    });
                    if (loaded.aborted) return;
                    preloadedLore = loaded.preloadedLore;
                }
                const res = await _geCommitSilentExtractResult({
                    chatId, messageIndex, job, state, rawAssistant, assistantProse, signature, prevUserFloor, prevUserStamp,
                    gaps, patching, parsed, roleParts, preloadedLore, active, controller, reconcileActive, noteStaleProse,
                    appearingUnseeded, refusedGrantObjects
                });
                source = state.source;
                expectedStamp = state.expectedStamp;
                return res;
            } finally {
                if (job._liveOp === liveOp) job._liveOp = null;
                if (!liveOp.settled) liveOp.discard();
            }
        };
        try {
            const current = realtimeEventAt(graph,messageIndex);
            if (current?.reviewPending && matchesTurn(current,source) && !current.partialDelta) {
                const {gaps} = reviewTurn({graph,event:current,floor:messageIndex,prose:assistantProse,
                    raw:rawAssistant,autoCommitments:s.autoCommitments !== false});
                if (gaps.length) await extract(gaps);
                else {
                    await enqueueGraphWrite(chatId, async () => {
                        if (!active()) return;
                        const settled = settlePendingFloor(graph, messageIndex, getContext());
                        buildState.interruptedTurns.delete(messageIndex);
                        if (!settled) return;
                        job.stage = 'save';
                        await persistCurrentGraph(chatId);
                        try {
                            await syncGhostHiddenFloors(getContext());
                            if (panelState.mounted && currentChatId() === chatId) uiHooks.updateStatus();
                        } catch (err) { log('建图已保存，界面刷新失败', err?.name); }
                    });
                }
            } else {
                const gaps = await extract([]);
                if (gaps?.length && active()) await extract(gaps);
            }
            if (changedTurnConfig(job)) { await retireChangedConfig(); return; }
            if (active() && !getContext()?.chat?.[messageIndex]?.is_system && appearingUnseeded.length && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false) {
                const options = {expectedStamp, source, expectedProse:assistantProse, filter, refusedGrants:refusedGrantObjects, shared:sharedLore};
                if (messageIndex === 0 && [...buildState.silentExtractJobs.values()].some(other=>other!==job && other.chatId===chatId)) {
                    profileHooks.enqueueNpcLoreProfileSync(chatId,appearingUnseeded,messageIndex,options);
                } else await profileHooks.runTurnProfiles(chatId, appearingUnseeded, messageIndex, options, signal);
            }
        } catch (err) {
            await _geHandleSilentJobError({ err, chatId, messageIndex, key, job, state, controller, reconcileActive, retireChangedConfig });
            source = state.source;
            expectedStamp = state.expectedStamp;
        }
    },0,()=>{
        if (buildState.silentExtractJobs.get(key) === job) buildState.silentExtractJobs.delete(key);
        notifyTurnWaiters();
        if (requeueFresh && getSettings().enabled && storeState.activeGraphChatId === chatId && currentChatId() === chatId) {
            traceFlow('rebound', messageIndex);
            enqueueSilentTurnExtraction(chatId, messageIndex, requeueFresh.stamp, requeueFresh, manualRetry);
        }
    },messageIndex).catch(err => log('后台建图准备失败', err?.name));
}

function combineTurnDeltas(parts,segments) {
    const presence=detectTransAmPresence(getContext(),globalThis);
    return joinTurnDeltas(parts,segments,presence,usesTransAmCalendar(presence));
}

async function applyDeltaPayloadToGraph(payload,messageId,targetGraph=graph,options={}) {
    const ctx=getContext();
    if (targetGraph===graph && ctx?.chatId===storeState.activeGraphChatId) bindCurrentPersona(ctx);
    const taPresence=detectTransAmPresence(ctx,globalThis);
    const activeChatId = currentChatId();
    const promptedFromState = !options.promptedConsolidation && !options.silent && targetGraph === graph &&
        promptState.promptedConsolidation?.chatId === activeChatId ? promptState.promptedConsolidation : null;
    const effectiveOptions = promptedFromState ? { ...options, promptedConsolidation: promptedFromState } : options;
    try {
        return await ingestGraphDelta(payload,messageId,targetGraph,effectiveOptions,{
            taPresence,presetCalendar:usesTransAmCalendar(taPresence),autoCommitments:getSettings().autoCommitments!==false,
            allowBeliefs:getSettings().recallV2?.theoryOfMind !== false,
            currentStoryFilter,turnEvidence,inlineSignature,proseSignature,canReadRealtimeReply,looksLikeCardTitleLabel,
            skipEmbedding:targetGraph===graph && !!options.rawChat && targetGraph.embedder===embedder,log
        });
    } finally {
        if (promptedFromState && promptState.promptedConsolidation === promptedFromState) {
            promptState.promptedConsolidation = null;
        }
    }
}

function collectPayloadNpcNames(payload) {
    if (!payload || typeof payload !== 'object') return [];
    const names = [];
    const push = value => {
        if (typeof value === 'string' && value.trim()) names.push(value.trim());
    };
    for (const list of [payload.present, payload.participants, payload.trackedNpcs]) {
        if (Array.isArray(list)) for (const item of list) push(item);
    }
    for (const list of [payload.grants, payload.epistemicGrants]) {
        if (Array.isArray(list)) for (const g of list) push(g?.npcId);
    }
    const patches = payload.profilePatches;
    if (Array.isArray(patches)) {
        for (const p of patches) push(p?.npc || p?.npcId || p?.name);
    } else if (patches && typeof patches === 'object') {
        for (const key of Object.keys(patches)) push(key);
    }
    return [...new Set(names)];
}

export function peekInlineCandidateNpcs(messageText, messageId = null, rawChat = null) {
    if (!messageText || typeof messageText !== 'string' || (Number.isInteger(messageId) && rawChat?.[messageId]?.is_user)) return [];
    const rejected = rawChat && Number.isInteger(messageId) ? buildState.staleInline.get(messageId) : null;
    if (rejected?.has(inlineSignature(messageText))) return [];
    const accepted = rejected ? messageText.replace(GRAPH_BLOCKS_RE, block =>
        rejected.has(floorStamp({ mes: block })) ? '' : block) : messageText;
    if (!GRAPH_OPEN_RE.test(accepted)) return [];
    const cleanedText = visibleGraphMarkup(accepted, currentStoryFilter());
    const { parts } = readTurnDeltas(cleanedText);
    const names = [];
    for (const part of parts) names.push(...collectPayloadNpcNames(part.payload));
    return [...new Set(names)];
}

export async function parseAndApplyGraphMarkup(messageText, messageId, targetGraph = graph, options = {}) {
    if (!messageText || typeof messageText !== 'string' || options.rawChat?.[messageId]?.is_user) return false;
    const rejected = targetGraph === graph && options.rawChat ? buildState.staleInline.get(messageId) : null;
    if (rejected?.has(inlineSignature(messageText))) return false;
    // Continue may add another valid delta after an obsolete one. Never replay
    // a rejected block just because the combined tag fingerprint has changed.
    const accepted = rejected ? messageText.replace(GRAPH_BLOCKS_RE, block =>
        rejected.has(floorStamp({ mes: block })) ? '' : block) : messageText;
    if (!GRAPH_OPEN_RE.test(accepted) && !options.supplemental?.facts?.length) return false;
    const provider = targetGraph.embedder;
    const vectorSpace = provider?.spaceId, vectorRevision = provider?.revision, rateRevision = provider?.rateRevision;
    let updated = false;
    const cleanedText = visibleGraphMarkup(accepted, currentStoryFilter());
    const { parts: candidates, partial, operations: parsedOperations } = readTurnDeltas(cleanedText);
    if (options.supplemental?.facts?.length) {
        // The background request reviewed the filtered floor, including an
        // edited prefix whose stale delta was removed before a continuation.
        candidates.push({ payload: options.supplemental, end: Infinity, prose: cleanedText });
    }
    // A JSON receipt cannot serve as its own evidence. Filter each continuation
    // separately and keep its TELL operations bound to that same segment.
    const parts = candidates.filter(part => {
        part.evidence = turnEvidence(part.prose, messageId).prose;
        return Boolean(part.evidence);
    });
    if (!parts.length && (candidates.length || !turnEvidence(cleanedText, messageId).prose)) return false;
    const idMap = options.idMap instanceof Map ? options.idMap : new Map();
    const operations = [];
    for (const match of parsedOperations) {
        const segment = candidates.findLast(part => part.end <= match.index);
        if (segment && !segment.evidence) continue;
        operations.push(match);
        if (segment) (segment.operations ??= []).push(match);
    }
    if (parts.length) {
        const priorIds = new Set();
        for (const part of parts) {
            const audit=options.report && (options.report.writeAudit ??= createWriteAudit('实时建图'));
            part.payload = validateTurnClaims(part.payload, part.evidence, targetGraph, priorIds, part.prose,audit,messageId);
            for (const fact of part.payload.facts || []) if (fact?.id != null) priorIds.add(String(fact.id));
        }
        // Bind the dedup stamp to the verified passage, not to the claim
        // alone. Editing a quote invalidates the old observation.
        const beliefProofs = [];
        for (const [i, part] of parts.entries()) {
            if (!part.prose || !Array.isArray(part.payload?.beliefs) || !part.payload.beliefs.length ||
                getSettings().recallV2?.theoryOfMind === false) continue;
            part.beliefBody = part.evidence;
            beliefProofs.push([i, floorStamp({ mes: part.beliefBody }), part.payload.beliefs.slice(0, 6)]);
        }
        const segments = [];
        const payload = combineTurnDeltas(parts, segments);
        const backup = options.rawChat?.[messageId]?.extra?.transam_continue_backup;
        const original = restoreTransAmLabels(backup?.original);
        const originalBody = typeof original === 'string' && original.match(/<((?:ta|tw)_zh)\b[^>]*>[\s\S]*?<\/\1\s*>/i)?.[0];
        const missingPrefix = originalBody && backup.swipe === (options.rawChat[messageId].swipe_id ?? 0) &&
            !/<ta_graph_delta\b/i.test(original) && parts[0].prose.includes(originalBody) &&
            /<(?:ta|tw)_zh\b/i.test(parts[0].prose.slice(parts[0].prose.indexOf(originalBody) + originalBody.length));
        const ok = await applyDeltaPayloadToGraph(payload, messageId, targetGraph, {
            ...options,
            idMap,
            personaParts:parts,
            segments: segments.length ? segments : undefined,
            afterSegment: (i, scene) => {
                for (const match of parts[i].operations || []) applyOperation(match, parts[i], scene);
                applyBeliefs(parts[i], scene);
            },
            partialDelta: Boolean(partial || missingPrefix || accepted !== messageText) && !options.supplemental?.facts?.length,
            sourceText: messageText,
            operations: operations.map(match => match.raw).concat(beliefProofs)
        });
        if (ok === 'duplicate') return true;
        if (ok) updated = true;
    }

    if (options.canCommit && !options.canCommit()) return false;
    if (parts.length === 1 || (!parts.length && !partial)) {
        for (const match of operations) applyOperation(match, parts[0]);
        if (updated && parts[0]) applyBeliefs(parts[0]);
    }
    function applyBeliefs(part, scene) {
        if (!part.beliefBody) return;
        const beliefs=applyStoryBeliefs(targetGraph,part.payload.beliefs,{
            floor:messageId,participants:scene?.participants || [...(targetGraph.messagePresence.get(messageId) || [])],
            prose:part.beliefBody,ids:part.ids,idMap,sceneId:scene?.id ?? realtimeEventAt(targetGraph,messageId)?.id
        });
        if (beliefs && options.report) options.report.beliefChanges=(options.report.beliefChanges||0)+beliefs;
    }
    function applyOperation(match, segment, scene) {
        let outcome;
        try {
            const op = extractJsonPayload(match.json);
            if (op.type === 'TELL') {
                const localId = segment?.ids?.get(String(op.factId)) ?? op.factId;
                const resolvedFactId = idMap.get(localId) || localId;
                outcome={factId:resolvedFactId,npcId:op.to,sourceNpc:op.from,learnedAtMsg:messageId,
                    sourceType:op.isFalseRumor ? 'RUMOR_FALSE':'HEARSAY'};
                const granted = targetGraph.propagateFact({
                    fromNpcId: op.from,
                    toNpcId: op.to,
                    factId: resolvedFactId,
                    learnedAtMsg: messageId,
                    confidence: op.confidence ?? 0.85,
                    partialOrDistortedText: op.text || null,
                    isFalseRumor: Boolean(op.isFalseRumor),
                    requireCoPresence: true,
                    scene,
                    currentMsgId: messageId,
                    remote: Boolean(op.remote)
                },outcome);
                if (!granted) outcome.reason ||= '传递未通过核验';
                if (granted) {
                    targetGraph.recordRecallUsage?.(messageId, op.from, [resolvedFactId]);
                    if (options.report && typeof options.report === 'object') {
                        if (!Array.isArray(options.report.tells)) options.report.tells = [];
                        options.report.tells.push({
                            from: op.from,
                            to: op.to,
                            factId: resolvedFactId,
                            isFalseRumor: Boolean(op.isFalseRumor)
                        });
                    }
                    updated = true;
                    log('事实传播', op.from, '->', op.to, resolvedFactId);
                }
            }
        } catch (err) {
            if (outcome) outcome.reason ||= '传递请求无法核实';
            console.error(MODULE, '解析 <graph_op> 失败:', err);
        } finally {
            if (outcome && options.report) {
                const audit=options.report.writeAudit ??= createWriteAudit('实时建图');
                grantDecisionLogger(audit,targetGraph,messageId,'知情传递')(outcome,outcome.reason,outcome);
            }
        }
    }

    if (updated && !(targetGraph===graph && options.rawChat && provider===embedder) && provider?.enabled && provider === targetGraph.embedder && vectorSpace === provider.spaceId &&
        vectorRevision === provider.revision && rateRevision === provider.rateRevision &&
        typeof targetGraph.ensureDistortedEmbeddings === 'function') {
        await targetGraph.ensureDistortedEmbeddings({signal:options.signal,active:options.canCommit});
    }

    if (updated && targetGraph===graph && options.rawChat) recoveryHooks.scheduleTurnVectors(messageId);
    if (parts.length && updated && options.rawChat) {
        const event = realtimeEventAt(targetGraph, messageId);
        if (event && !event.partialDelta && !event.sourceDeleted && (!event.metadataOnly || event.noNewFacts)) {
            inspectRealtimeResult(targetGraph, event, messageText, options.report);
            const cleanInlineProse = extractQueryFloorText({ mes: messageText }).text || '';
            if (cleanInlineProse) {
                const presentIds = event.participants?.length
                    ? event.participants
                    : [...(targetGraph.messagePresence.get(messageId) || [])];
                applyVerifiedAddressForms(targetGraph, cleanInlineProse, messageId, presentIds, event.id || null);
                applyVerifiedSelfTitle(targetGraph, cleanInlineProse, messageId, presentIds, event.id || null, {
                    allowDialogue: Boolean(!event.metadataOnly && !event.noNewFacts)
                });
            }
            if (!event.reviewPending && messageId >= 30 && targetGraph.facts.size >= 60 && typeof targetGraph.compactTransientMemories === 'function') {
                targetGraph.compactTransientMemories({ currentFloor: messageId, minAgeFloors: 24, minFactsThreshold: 60, maxCompactPerRun: 8 });
            }
        }
        const liveMsg = options.rawChat?.[messageId];
        if (liveMsg && getSettings()?.nativeChronicle?.enabled !== false && /<haro_chronicle\b/i.test(messageText) && typeof targetGraph.setFloorSummary === 'function') {
            const inlineChron = parseChronicleOutput(messageText, {
                floor: messageId,
                storyTime: event?.timestamp || '',
                location: event?.location || '',
                sourceStamp: floorStamp(liveMsg),
                swipeId: liveMsg.swipe_id ?? 0,
                source: 'inline'
            });
            if (inlineChron.chronicle) {
                const lastPartIds = parts.at(-1)?.ids instanceof Map ? parts.at(-1).ids : null;
                const combinedMap = new Map(idMap);
                if (lastPartIds) {
                    for (const [k, v] of lastPartIds) {
                        const final = idMap.get(v) || v;
                        if (!combinedMap.has(k)) combinedMap.set(k, final);
                    }
                }
                const remappedInline = remapChronicleFactIds(inlineChron.chronicle, combinedMap, targetGraph, messageId);
                const savedInlineChron = targetGraph.setFloorSummary(messageId, remappedInline);
                if (savedInlineChron && targetGraph === graph) {
                    try { syncHooks.syncHaroBridgeState?.(); } catch { /* ignore */ }
                }
            }
        }
        if (targetGraph === graph && !options.silent && liveMsg) {
            const liveSettings = getSettings();
            const nc = liveSettings?.nativeChronicle || {};
            if (nc.enabled &&
                (nc.writeMode === 'relay' || nc.autoRetryMissing !== false) && hasNonTavernChronicleApi(liveSettings)) {
                const existingSummary = targetGraph.getFloorSummary?.(messageId);
                if (existingSummary?.manualEdited !== true && !targetGraph.hasValidFloorSummary?.(messageId, liveMsg)) {
                    try {
                        chronicleHooks.scheduleFloor?.(currentChatId(), messageId, {
                            source: nc.writeMode === 'relay' ? 'relay' : 'retry'
                        });
                    } catch { /* non-blocking */ }
                }
            }
        }
    }
    return updated;
}

/* ---------------------------- 建图规则 ---------------------------- */
function graphRulesText(presetCalendar, allowBeliefs = true, { hybridLight = false, protagonistName = '' } = {}) {
    const timeExample = presetCalendar ? '' : '第1天·夜 / 2026年5月3日 21:30';
    const timeRule = presetCalendar
        ? 'storyTime 仅照录正文确立的现场时间并保留原历法，不明留空；回忆/计划不改现场时间。'
        : 'storyTime 须写含明确天数或日期的时间（如 第1天·雨夜 -> 第2天·清晨，勿只写“晚上”或楼层）；开篇未注明时以「第1天·初始」为基准顺序推进（显式倒叙除外）。';
    const protagonistLabel = protagonistName ? `「${protagonistName}」` : '';

    if (hybridLight) {
        return `[EPISTEMIC GRAPH DELTA]
正文后附唯一闭合机器块（自动剥离；本回合已启用后台双轨深度补抽，主模型只输出事件骨架与知情授权，免填档案/关系/约定）：
<ta_graph_delta>
{"present":["结尾在场者"],"earlierPresent":["切场前同场者"],"trackedNpcs":["具名/常驻角色"],"userPresent":["听见上条玩家者"],"storyTime":"${timeExample}","location":"当前场景","facts":[{"id":"fact_<n>","category":"decision|reveal|transfer|state|relation|plot","content":"客观原子事实","entities":[],"keywords":[],"isSecret":false,"core":false,"supersedesFactId":null}],"grants":[{"npcId":"角色真名","factId":"fact_<n>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"含角色名的正文逐字原句"}],"noNewFacts":false}
</ta_graph_delta>
精简规则：
1. 分类白名单：只记影响后续剧情的关键事件，category 取 decision(决策/约定)/reveal(秘密/旧账揭露)/transfer(物品/地点易手)/state(伤势/身份/状态变化)/relation(关系转折)/plot(关键推进)；其余景物/调情/斗嘴/逐帧动作略过，同场合为 1 条，常规 0~2 条；持续公共变化照录原句；幕后可无知情人。${timeRule} isSecret 仅限暗藏/隐瞒，当场公开填 false；core 仅持久转折(0~1条)；location 只记当前物理场景。替旧填 supersedesFactId；无进展设 "noNewFacts":true 配空 facts/grants。
2. 强制授权与红线：facts 非空时严禁把 grants 留空——每条在场事实须为全部在场当事人（主动方、被动方/主角、目击者）各写 grant（勿只写一人）；npcId 用真名（禁拼音）；quote 摘含角色名逐字原句；present 不自动授权。玩家未说出口的心理活动/计划 0% 可见，禁写入或授权。排除否定/假设/离场；切场填 earlierPresent；远程通讯 ACTOR 加 "remote":true。HEARSAY/RUMOR_FALSE 填 sourceNpc 与所闻原话 distortedContent；隐蔽/能力观察(subtle/requiresAbilities)填 noticedCue；INFERRED 填 basisFactIds 与 distortedContent（普通 ACTOR/WITNESS 勿填）。
3. 主角${protagonistLabel}（真名或 "user"）与其他角色同等记录 present/earlierPresent/trackedNpcs/grants；trackedNpcs 不含无名路人。幕后传播可用 <graph_op>{"type":"TELL","from":"","to":"","factId":"f1","text":"","isFalseRumor":false}</graph_op>。`;
    }

    const beliefsField = allowBeliefs
        ? ',\n "beliefs":[{"npcId":"角色真名","factId":"fact_<n>","targetNpcId":"目标真名","stance":"knows|unaware|pretending|unsure","evidence":"具名原句"}]'
        : '';

    return `[EPISTEMIC GRAPH DELTA]
正文后附唯一闭合块（自动剥离；未发生项省略）：
<ta_graph_delta>
{"present":["结尾在场者"],
 "earlierPresent":["切场前同场者"],
 "trackedNpcs":["重要具名/常驻角色"],
 "userPresent":["听见上条玩家者"],
 "storyTime":"${timeExample}",
 "location":"当前场景",
 "facts":[{"id":"fact_<n>","category":"decision|reveal|transfer|state|relation|plot","storyTime":"","content":"原子事实","entities":[],"keywords":[],"isSecret":false,"core":false,"supersedesFactId":null,"importance":"normal","focalEntities":[],"secondaryEntities":[],"narrative":{"key":"线索键或旧短号","status":"open|progress|partial|resolved","importance":1},"state":{"entity":"","field":"condition|owner|relationship|location|other","value":""}}],
 "grants":[{"npcId":"角色真名","factId":"fact_<n>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名逐字原句"}],
 "aliases":{"真名":["通用别名"]},
 "profilePatches":[{"npc":"真名","identity":"","affiliation":"","role":"","selfTitle":"","appearance":"","status":"","publicTraits":"","privateTraits":"","quote":"具名原句"}],
 "relations":[{"from":"真名","to":"目标真名","kind":"关系(可·复合)","stance":"当下态度","polarity":"9类情感倾向","trust":"","addressAs":"特定称呼","note":"一句话心结","evidence":"具名原句","factId":"fact_<n>"}],
 "commitments":[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"","content":"","knowers":[],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","factId":"fact_<n>","quote":"精确原句"}]${beliefsField},
 "noNewFacts":false}
</ta_graph_delta>

规则：
1. 分类与粒度：仅记关键事件，category 取 decision/reveal/transfer/state/relation/plot；景物/调情/斗嘴略过，同场合 1 条（0~2 条，无进展设 "noNewFacts":true 配空 facts/grants）。持续公共变化的 facts[].content 照录正文完整原句；幕后可无知情人。${timeRule} isSecret:true 仅限刻意隐瞒，公开填 false；core 仅关系转折(0~1)；location 仅当前物理场景。替旧填 supersedesFactId。
2. 在场与名册：无新事实仍填准 present、earlierPresent 与 userPresent；单纯离场只更新名单。trackedNpcs 录具名/常驻角色，路人不建档，禁编姓名；aliases 仅填跨场景通用化名/外号/小名，禁填泛称及师兄/大人/主人/老公/笨蛋/阿X等互称（互称填 relations[].addressAs）。
3. 授权红线：facts 非空严禁把 grants 留空——每条在场事实须为全部在场当事人（主动方/被动方/主角/目击者）各写 grant；npcId 用真名（禁拼音）；quote 摘具名原句；present 不自动授权。玩家未说出口的心理活动/计划/回忆 0% 可见，禁写入或授权。排除否定/假设/睡眠/离场，复核至末句。远程 ACTOR 加 "remote":true。HEARSAY/RUMOR_FALSE 填 sourceNpc 与所闻 distortedContent；隐蔽(subtle)/能力(requiresAbilities)填 noticedCue；INFERRED 填 basisFactIds 与 distortedContent。幕后传播用 <graph_op>{"type":"TELL","from":"","to":"","factId":"f1","text":"","isFalseRumor":false}</graph_op>。
4. 检索与动态字段：${factRankingRule} narrative 仅记明确伏笔进展（沿用旧短号作 key）；state 记持久变化（物品易手/消耗、伤势/痊愈、职务任免、跨地去向），替旧填 supersedesFactId。profilePatches 记身份/势力/职衔/特色自称(selfTitle，普通“我”留空)/外貌穿戴/处境/性格（附 quote，禁编能力）。commitments 仅记已成立约定或变动（沿用原号不带 #，提议/重提/到期不算履约，inform 仅转告进展）。
5. 主角同等建图：主角${protagonistLabel}（真名或 "user"）与其他角色同等记录在场/grants/profilePatches/commitments/relations；持久变化附 quote，主动 relations 据正文或玩家表态附 evidence。
6. ${characterRules({allowBeliefs})}`;
}

export function defaultGraphRulesText(presetCalendar, allowBeliefs = true, options = {}) {
    return graphRulesText(presetCalendar, allowBeliefs, options);
}

export function buildGraphRulesText(settings = getSettings(), presetCalendar = usesTransAmCalendar(), options = {}) {
    const promptKey = options?.hybridLight ? 'inlineGraphLight' : 'inlineGraph';
    const custom = resolveCustomPrompt(settings?.customPrompts, promptKey, '');
    const pName = options?.protagonistName || '';
    const rulesBody = custom
        ? interpolatePromptTemplate(custom, { protagonistName: pName }).replace(pName ? /(?!)/ : /「\s*」/g, '')
        : graphRulesText(presetCalendar, settings.recallV2?.theoryOfMind !== false, options);
    return `${rulesBody}\n\n${describeAssistantStoryBody(currentStoryFilter(settings))}`;
}
