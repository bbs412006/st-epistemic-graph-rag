// Perspective-safe prompt composition for single speakers and ensembles.
import { normalizeRecallV2Options } from './recall_signals.js';
import { addMemoryReminder, compareFactsChronologically, escapeXmlCloseTags, focusFact, focusPromise, formatChronologicalLabel, questionGuard } from './graph_primitives.js';
import { threadHint } from './narrative_threads.js';
import { selectSubjectiveRelations } from './epistemic_feedback.js';
import { selectRelevantNpcChapters } from './chapter_consolidation.js';


// An async retrieval may have completed before an edit, swipe or lapse.
// Validate the actual visible account before rendering cached text.
export function _liveRecall(graph, npc, item, floor) {
    const fact = graph.facts.get(item?.factId);
    if (!fact) return !item?.scoreBreakdown; // detached formatting input
    const edge = graph._evidenceAt(npc, fact.id, floor);
    if (!edge || (edge.distortedContent || fact.content) !== item.effectiveText ||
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
export function buildEpistemicPrompt(graph, { npcId, activeFacts = [], coreFacts = [], historicalFacts = [], maxPromptChars = 3200, recallOptions = null, outEmittedFacts = null, outHistoricalFactIds = null, outEmittedHistorical = null, outCommitmentReminders = null, outFocusLines = null, compactRules = false, queryContext = null, presetCalendar = false, visibleFullFloors = null, hiddenFloorCeiling = null, queryText = '' }) {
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
    const sortedActive = activeFacts.filter(item => !coreIdSet.has(item?.factId) && isLiveItem(item)).map(enrichForSort).sort(compareFactsChronologically);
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
        const account = f.sourceType === 'RUMOR_FALSE'
            ? `我只听${f.sourceNpc || '别人'}说过：“${f.effectiveText}”我没有亲眼见过，不能确定。`
            : f.effectiveText;
        return escapeXmlCloseTags(`${prefix}${i + 1}. [${timeLabel} | ${formatSource(f)}${hopTag}${threadHint(f)} | id=${shortId}] ${account}${conflictNote}${tomNote}`);
    };

    const tightBudget = maxPromptChars < 512;
    const timelineHeader = !presetCalendar && graph.timeAnchor?.baseLabel && !tightBudget
        ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(graph.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
        : '';

    const retrievalCutoff = Number.isFinite(queryContext?.currentMsgId) ? queryContext.currentMsgId : Infinity;
    const profInfo = graph.formatNpcProfileText(resolvedNpc, { includePrivate: true, maxFloor: retrievalCutoff });
    const rawSupplemental = [];
    if (profInfo.publicText) {
        rawSupplemental.push(`【当前角色固有档案（公开表征）】：${escapeXmlCloseTags(profInfo.publicText)}`);
    }
    if (profInfo.privateText) {
        rawSupplemental.push(`【当前角色内在底细（仅本人可见）】：${escapeXmlCloseTags(profInfo.privateText)}`);
    }
    const privateStates = graph.roleStateLines(resolvedNpc, queryContext);
    rawSupplemental.push(...privateStates);
    const wokenCommitments = graph.getProactiveCommitmentsForNpc(resolvedNpc, {
        autoCommitments:recallOptions?.autoCommitments, commitmentCooldown:recallOptions?.commitmentCooldown,
        currentMsgId: retrievalCutoff,
        queryText: queryContext?.queryText || '',
        presentNpcs: queryContext?.presentNpcs || [],
        currentLocation: queryContext?.currentLocation || '',
        currentStoryTime: graph.calendarAt(retrievalCutoff,presetCalendar)
    });
    const reminders = wokenCommitments.map(hit=>graph._commitmentHint(resolvedNpc,hit));
    rawSupplemental.unshift(...reminders.map(r=>r.line));
    const relsAtCutoff = graph.getPromptRelationsAtFloor(resolvedNpc, retrievalCutoff);
    const pickedRelations = selectSubjectiveRelations(relsAtCutoff, {
        presentNpcs: queryContext?.presentNpcs || [],
        queryText: queryContext?.queryText || '',
        maxCount: 4
    });
    if (pickedRelations.length) {
        const relText = pickedRelations
            .map(r => `${r.target}（${[r.stance, r.trust].filter(Boolean).join('/') || '关注'}${r.note ? `：${r.note}` : ''}）`)
            .join('；');
        rawSupplemental.push(`【${escapeXmlCloseTags(resolvedNpc)} 的单向主观关系印象（仅本人视角）】：${escapeXmlCloseTags(relText)}`);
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

    const guard = !tightBudget && questionGuard(queryContext?.queryText, sortedActive);
    const footer = (compactRules || tightBudget
        ? [
            `【知情锚定】：${escapeXmlCloseTags(resolvedNpc)} 从亲历和最后所知接着行动。传闻保留出处，推测只凭本人可见的端倪。离场期间的变化要有新证据。自然回应，不背诵记录、编号或规则。`,
            ...(guard ? [guard] : []),
            `</epistemic_long_term_memory>`
        ]
        : [
            `【双界认知边界铁律】：`,
            `1. 延续刚才的动作、物件去向和未了约定。熟悉的日常细节可以自然带过，无需复述记忆。`,
            `2. 凡未出现在上述认知子图及本人亲历上下文中的他人私密行动、暗格口令或不在场事件，${escapeXmlCloseTags(resolvedNpc)} 一律不知情；严禁凭世界书、全局归档或他人视角脑补泄密；若全局概要与本块冲突，以本块为准。`,
            `3. 重逢时从上次亲历和最后所知接起。传闻保留出处，猜测只凭本人可见的端倪，有新证据再改口。让记忆落在言行中，勿报出楼层、编号或解释规则。`,
            ...(guard ? [guard] : []),
            `</epistemic_long_term_memory>`
        ]).join('\n');

    const makeHeader = supplements => [
        `[HARO CHARACTER KNOWLEDGE]`,
        `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
        `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
        ...supplements,
        ...(timelineHeader ? [timelineHeader] : []),
        `【${escapeXmlCloseTags(resolvedNpc)} 的当前有效认知子图（按事件发生先后从早到晚排列，越靠后越新）】：`
    ].join('\n');
    const baseOverhead = makeHeader([]).length + footer.length + 28;
    if (baseOverhead > maxPromptChars) return '';
    const totalAvail = Math.max(0, maxPromptChars - baseOverhead);
    // 先选证据再按时间呈现。不能让第一条旧长文或人物档案挤掉整段当前线索。
    // 将相近得分归到 0.05 一档，同档优先最近获知的楼层，同楼仍保留动作先后。
    const rank = ({item}) => Math.round((item.score || 0) * 20);
    const learned = ({edge, fact}) => edge?.learnedAtMsg ?? fact.messageId ?? 0;
    const ranked = [...sortedActive].sort((a, b) =>
        Number(Boolean(b.item.scoreBreakdown?.focusedPath)) - Number(Boolean(a.item.scoreBreakdown?.focusedPath)) ||
        rank(b) - rank(a) || learned(b) - learned(a));
    const lineCost = (entry, prefix = '') => formatLine(entry, Math.max(0, ranked.length - 1), prefix).length + 1;
    const bestFit = ranked.find(entry => lineCost(entry) <= totalAvail) ||
        sortedCore.find(entry => lineCost(entry, '⭐ ') <= totalAvail);
    const suppCap = bestFit
        ? Math.min(totalAvail - lineCost(bestFit), Math.floor(totalAvail * 0.45))
        : totalAvail;
    const profileLines = [];
    let suppUsed = 0;
    for (const line of rawSupplemental) {
        if (suppUsed + line.length + 1 <= suppCap) {
            profileLines.push(line);
            suppUsed += line.length + 1;
        } else if (privateStates.includes(line) || reminders.some(r=>r.line===line)) {
            // A partial intention may contradict the complete one.
            continue;
        } else if (suppCap - suppUsed >= 64) {
            const clipped = line.slice(0, Math.max(32, suppCap - suppUsed - 2)) + '…';
            profileLines.push(clipped);
            suppUsed += clipped.length + 1;
            break;
        }
    }

    for (const [i, reminder] of reminders.entries()) {
        if (!profileLines.includes(reminder.line)) continue;
        if (Array.isArray(outCommitmentReminders)) outCommitmentReminders.push(reminder);
        outFocusLines?.push(focusPromise(reminder, wokenCommitments[i].commitment));
    }
    const header = makeHeader(profileLines);
    const selectedCore = [];
    const selectedActive = [];
    const selectedHist = [];
    const budget = Math.max(0, maxPromptChars - header.length - footer.length - 28);
    let used = 0;

    // 核心记忆常驻置顶（最多 4 条，预算上限 <= maxPromptChars 的 25% 且 <= 600 字）
    const coreTitle = '【⭐ 核心记忆（常驻置顶）】：';
    if (sortedCore.length > 0) {
        const coreCap = Math.min(600, Math.floor(maxPromptChars * 0.25));
        let coreUsed = coreTitle.length;
        const cappedCore = sortedCore.slice(-4);
        for (let i = 0; i < cappedCore.length; i++) {
            const entry = cappedCore[i];
            const line = formatLine(entry, i, '⭐ ');
            if ((coreUsed + line.length + 1 <= coreCap || selectedCore.length === 0) && used + coreUsed + line.length + 1 <= budget) {
                selectedCore.push(line);
                coreUsed += line.length + 1;
                outFocusLines?.push(focusFact(graph, line, [resolvedNpc], entry.item, threadHint(entry.item)));
                if (Array.isArray(outEmittedFacts)) {
                    outEmittedFacts.push({ factId: entry.item.factId, entities: entry.item.entities, rareTerms: entry.item.rareTerms });
                }
            } else {
                break;
            }
        }
        if (selectedCore.length > 0) {
            used += coreUsed + 1;
        }
    }

    // 遥远历史两阶段 45% 软上限（Pass-1 优先保留近中期主线，Pass-2 回填剩余预算）
    const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
    let latestHiddenFloor = -Infinity;
    if (hasVisibleFilter) {
        for (const entry of sortedActive) {
            const fl = entry.fact?.messageId;
            if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
        }
    } else if (Number.isInteger(hiddenFloorCeiling)) {
        latestHiddenFloor = hiddenFloorCeiling;
    }
    const useAncientSoftCap = Number.isFinite(latestHiddenFloor) && latestHiddenFloor >= 35;
    const ancientThreshold = latestHiddenFloor - 30;
    const isAncientNonCore = (entry) => useAncientSoftCap && !entry.item.isCore &&
        !entry.item.scoreBreakdown?.focusedPath &&
        Number.isFinite(entry.fact?.messageId) && entry.fact.messageId < ancientThreshold;
    const ancientCap = useAncientSoftCap ? Math.floor(Math.max(0, budget - used) * 0.45) : Infinity;
    let ancientUsed = 0;

    const picked = [];
    const deferredAncient = [];
    for (const entry of ranked) {
        const cost = lineCost(entry);
        if (used + cost > budget) continue;
        if (isAncientNonCore(entry) && ancientUsed + cost > ancientCap) {
            deferredAncient.push(entry);
            continue;
        }
        used += cost;
        if (isAncientNonCore(entry)) ancientUsed += cost;
        picked.push(entry);
    }
    if (deferredAncient.length) {
        for (const entry of deferredAncient) {
            const cost = lineCost(entry);
            if (used + cost > budget) continue;
            used += cost;
            picked.push(entry);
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
    const activeBlock = selectedActive.length ? selectedActive.join('\n') : (selectedCore.length ? '' : '（暂无与当前话题相关的已知事实）');
    const historyBlock = selectedHist.length ? `${histTitle}\n${selectedHist.join('\n')}` : '';
    const narratorQuery = typeof queryText === 'string' && queryText.trim()
        ? queryText
        : (typeof queryContext?.queryText === 'string' ? queryContext.queryText : (typeof queryContext?.turnText === 'string' ? queryContext.turnText : ''));
    const basePrompt = [header, coreBlock, activeBlock, historyBlock, footer].filter(Boolean).join('\n');
    const narratorBlock = narratorQuery
        ? graph.buildNarratorBlock(narratorQuery, queryContext?.currentMsgId ?? Infinity, Math.max(0, maxPromptChars - basePrompt.length - 1), { presetCalendar, visibleFullFloors })
        : '';

    const prompt = [header, coreBlock, activeBlock, historyBlock, narratorBlock, footer].filter(Boolean).join('\n');
    const path = picked.filter(({item}) => item.scoreBreakdown?.focusedPath)
        .sort((a,b) => a.item.scoreBreakdown.focusedPath - b.item.scoreBreakdown.focusedPath)
        .map(({item, fact}) => item.shortId || fact.shortId || item.factId);
    if (path.length !== 3 || !path.every(id => activeBlock.includes('| id=' + id + ']'))) return prompt;
    return addMemoryReminder(prompt, '【本轮追溯】相关记录依次为 ' + path.join(' → ') +
        '。请结合三条线索作答，别遗漏末条的发现。', maxPromptChars);
}

export async function buildSceneEpistemicPrompt(graph, sceneNpcs = [], currentMsgId, queryText = '', options = {}) {
    const {
        topK = 8,
        maxPromptChars = 3600,
        recallOptions = null,
        outInjectedByNpc = null,
        outRecallDetails = null,
        outSceneMerged = null,
        presentNpcs = null,
        focusNpcs = null,
        querySegments = null,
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
        if (!narratorOnly) return '';
        const nHeader = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory scene_npcs="">`
        ].join('\n');
        const nFooter = `</epistemic_long_term_memory>`;
        return [nHeader, narratorOnly, nFooter].join('\n');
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

    const rawByNpc = await Promise.all(npcs.map(async (npc) => {
        if (signal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        const npcPresentContext = observedPresent.includes(npc) ? observedPresent : [npc];
        const isCompanion = npcs.length >= 2 && focusSet.size > 0 && !focusSet.has(npc);
        const npcTopK = isCompanion ? Math.min(topK, Math.max(2, Math.min(5, Math.ceil(topK * 0.45)))) : topK;
        const npcMeta = {};
        const res = await graph.retrieveContextForNpc({
            npcId: npc,
            queryText: !observedPresent.includes(npc) && options.turnText ? options.turnText : queryText,
            currentMsgId,
            topK: npcTopK,
            queryContext: { presentNpcs: npcPresentContext, focusNpcs: [...focusSet], turnText: options.turnText, ...(querySegments ? { querySegments } : {}) },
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
            meta: npcMeta
        };
    }));

    for (const rec of rawByNpc) {
        const live = item => graph._liveRecall(rec.npc, item, currentMsgId ?? Infinity);
        rec.activeFacts = rec.activeFacts.filter(live);
        rec.historicalFacts = rec.historicalFacts.filter(live);
    }

    // 群像相关性噪声过滤：仅作用于真实打分条目（带 scoreBreakdown），绝不干扰单元测试 mock 或指代追问
    let bestSceneScore = 0;
    let bestSceneLexical = 0;
    let anyAnaphora = false;
    let anyUsedVector = false;
    const itemTopicLex = (it) => {
        const b = it?.scoreBreakdown;
        if (!b) return 0;
        return Number.isFinite(Number(b.topicLexical)) ? Number(b.topicLexical) : (Number(b.lexical) || 0);
    };
    for (const rec of rawByNpc) {
        if (rec.meta?.isAnaphora) anyAnaphora = true;
        if (rec.meta?.usedVector) anyUsedVector = true;
        for (const item of rec.activeFacts) {
            const sc = Number(item?.score);
            if (Number.isFinite(sc) && sc > bestSceneScore) bestSceneScore = sc;
            const lex = itemTopicLex(item);
            if (Number.isFinite(lex) && lex > bestSceneLexical) bestSceneLexical = lex;
            if (item?.scoreBreakdown?.isAnaphora) anyAnaphora = true;
        }
    }

    const hasQueryText = typeof queryText === 'string' && queryText.trim().length > 0;
    const filterNpcActiveFacts = (rec) => {
        const list = rec.activeFacts;
        if (!list.length || !hasQueryText || anyAnaphora) return list;
        const hasScored = list.some(it => it && typeof it.scoreBreakdown === 'object' && it.scoreBreakdown !== null);
        if (!hasScored) return list;

        const usedVec = Boolean(rec.meta?.usedVector || anyUsedVector);
        const seedOnlyList = list.filter(x => !x?.isHopExpanded);
        const effectivePoolSize = Number.isFinite(Number(rec.meta?.candidatePoolCount))
            ? Number(rec.meta.candidatePoolCount)
            : (Number(rec.meta?.visibleCount) || seedOnlyList.length);
        const minTopicLex = bestSceneLexical > 0
            ? Math.min(usedVec ? 0.20 : 0.14, bestSceneLexical * (usedVec ? 0.24 : 0.18))
            : 0;
        const smallPoolLimit = usedVec ? 4 : 6;
        const keptSeeds = [];
        const keptSeedEntities = new Set();
        const keptEventIds = new Set();
        const deferredSeeds = [];
        const hopCandidates = [];
        const registerKept = (it) => {
            keptSeeds.push(it);
            const fObj = graph.facts.get(it.factId);
            if (fObj?.eventId) keptEventIds.add(fObj.eventId);
            if (Array.isArray(it.entities)) {
                for (const ent of it.entities) {
                    if (typeof ent === 'string' && ent.trim()) keptSeedEntities.add(ent.trim().toLowerCase());
                }
            }
        };

        for (const it of list) {
            if (!it?.scoreBreakdown || it.isCore || it.isRecentSpine) {
                registerKept(it);
                continue;
            }
            if (it.scoreBreakdown.focusedPath) {
                registerKept(it);
                continue;
            }
            if (it.isHopExpanded && !it.isSiblingPulled) {
                hopCandidates.push(it);
                continue;
            }
            // Codex #8 修复：已由副 API 语义精排显式通过的种子直接保留，避免本地字面阈值反手推翻语义判断
            const passedLlmRerank = Boolean(
                rec.meta?.usedLlmRerank &&
                Number.isFinite(Number(it.llmRerankScore ?? it.scoreBreakdown?.llmScore))
            );
            if (passedLlmRerank) {
                registerKept(it);
                continue;
            }
            const lex = itemTopicLex(it);
            const sc = Number(it.score) || 0;
            const sb = it.scoreBreakdown;
            const hasDirectSignal = (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
                Boolean(sb.learnedTriggerHit) || (sb.episodeBoost || 0) > 0;
            const hasSalientThread = !rec.isCompanion && !usedVec && (sb.threadBoost || 0) > 0 && sc >= bestSceneScore * 0.65;
            let keep = false;
            if (rec.isCompanion) {
                // 非本轮焦点的同场伴随角色：仅保留确实与本轮话题/焦点实体相关的高信噪比记忆，滤除无关早期噪音
                keep = hasDirectSignal || (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.45, bestSceneScore * 0.82));
            } else if (npcs.length >= 2) {
                if (bestSceneLexical > 0) {
                    // 小候选池保留非伴随角色记忆（避免裁掉开局私有秘密），进入多话题长聊后再滤除零相关尾随噪声
                    keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                        (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.38, bestSceneScore * 0.74));
                } else {
                    keep = !usedVec || sc >= bestSceneScore * 0.72;
                }
            } else {
                if (bestSceneLexical > 0) {
                    keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                        (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.36, bestSceneScore * 0.70));
                } else {
                    keep = true;
                }
            }
            if (keep) {
                registerKept(it);
            } else {
                deferredSeeds.push(it);
            }
        }

        // 同事件连贯性保护：若另一条候选与已命中的核心事实属于同一事件（同一场戏的先后动作），一并保留防止断章取义
        if (keptEventIds.size > 0 && deferredSeeds.length > 0) {
            for (const it of deferredSeeds) {
                const fObj = graph.facts.get(it.factId);
                if (fObj?.eventId && keptEventIds.has(fObj.eventId)) {
                    registerKept(it);
                }
            }
        }

        // 对单角色场景或显式焦点角色做平滑保底；无向量时避免仅凭 1 条字面擦边命中就饿死召回量，同时绝不复活伴随角色的无关噪声
        const shouldFloorNpc = npcs.length === 1 || focusSet.has(rec.npc);
        if (shouldFloorNpc) {
            const minKeep = !usedVec
                ? (npcs.length === 1 ? Math.min(4, topK, seedOnlyList.length) : Math.min(3, topK, seedOnlyList.length))
                : (keptSeeds.length === 0
                    ? (npcs.length === 1 ? Math.min(3, seedOnlyList.length) : Math.min(2, seedOnlyList.length))
                    : (npcs.length === 1 && bestSceneLexical === 0 ? Math.min(3, seedOnlyList.length) : 0));
            if (keptSeeds.length < minKeep) {
                const seedIds = new Set(keptSeeds.map(x => x.factId));
                for (const it of seedOnlyList) {
                    if (keptSeeds.length >= minKeep) break;
                    if (!seedIds.has(it.factId)) {
                        registerKept(it);
                        seedIds.add(it.factId);
                    }
                }
            }
        }

        const keptHops = [];
        const maxHops = rec.isCompanion ? 1 : 4;
        for (const hop of hopCandidates) {
            if (keptHops.length >= maxHops) break;
            const via = typeof hop.viaEntity === 'string' ? hop.viaEntity.trim().toLowerCase() : '';
            const lex = itemTopicLex(hop);
            if (hop.fromVisibleBridge || (keptSeeds.length > 0 && (lex > 0 || !via || keptSeedEntities.has(via)))) {
                keptHops.push(hop);
            }
        }
        return [...keptSeeds, ...keptHops];
    };

    const filteredByNpc = rawByNpc.map(rec => ({ rec, filteredActive: filterNpcActiveFacts(rec) }));
    // 若整个多角色场景所有角色均被过滤为空，从全局最高分条目保底取前 2 条避免完全空白
    if (filteredByNpc.every(x => x.filteredActive.length === 0)) {
        const globalTop = rawByNpc
            .flatMap(rec => rec.activeFacts.filter(x => !x?.isHopExpanded).map(it => ({ rec, it })))
            .sort((a, b) => (Number(b.it?.score) || 0) - (Number(a.it?.score) || 0))
            .slice(0, 2);
        for (const { rec, it } of globalTop) {
            const target = filteredByNpc.find(x => x.rec === rec);
            if (target) target.filteredActive.push(it);
        }
    }
    // 共知一致性同步：某条 factId 已在任意在场角色中保留，若同场其他角色本轮也召回了同一事实，一并归入共知，不拆成误导性的单人私有块
    const survivedFactIds = new Set(filteredByNpc.flatMap(x => x.filteredActive.map(it => it.factId)));
    if (survivedFactIds.size > 0 && filteredByNpc.length >= 2) {
        for (const entry of filteredByNpc) {
            const existing = new Set(entry.filteredActive.map(it => it.factId));
            for (const rawItem of entry.rec.activeFacts) {
                if (survivedFactIds.has(rawItem.factId) && !existing.has(rawItem.factId)) {
                    entry.filteredActive.push(rawItem);
                    existing.add(rawItem.factId);
                }
            }
        }
    }

    const factHolders = new Map(); // factId -> { holders: Set<npc>, items: Map<npc, item> }
    for (const { rec, filteredActive } of filteredByNpc) {
        if (Array.isArray(outRecallDetails)) {
            outRecallDetails.push({
                npcId: rec.npc,
                activeFacts: filteredActive,
                historicalFacts: rec.historicalFacts,
                meta: rec.meta
            });
        }
        for (const item of filteredActive) {
            if (!factHolders.has(item.factId)) {
                factHolders.set(item.factId, { holders: new Set(), items: new Map() });
            }
            const entry = factHolders.get(item.factId);
            entry.holders.add(rec.npc);
            entry.items.set(rec.npc, item);
        }
    }

    const sharedEntries = [];
    const privateEntriesByNpc = new Map();
    const pushPrivate = (npc, entry) => {
        if (!privateEntriesByNpc.has(npc)) privateEntriesByNpc.set(npc, []);
        privateEntriesByNpc.get(npc).push(entry);
    };

    for (const [factId, { holders, items }] of factHolders) {
        const fact = graph.facts.get(factId);
        // 仅将「无失真、无冲突传言、非虚假谣言/未证实推测且可见正文完全一致」的多角色合并为共有事实；
        // 只合并亲历。即使转述与原文完全一致，也要保留听说者和消息来源。
        const shareableGroups = new Map();
        const strictlyPrivate = [];
        for (const npc of holders) {
            const item = items.get(npc);
            const edge = graph._evidenceAt(npc, factId, currentMsgId);
            const canShare = !edge?.distortedContent &&
                !item.conflictRumor &&
                // A's guess about B is private even when both saw the event.
                !(item.injectSecondOrder && item.secondOrderAware?.some(a => a.stance)) &&
                ['ACTOR', 'WITNESS'].includes(item.sourceType);
            if (!canShare) {
                strictlyPrivate.push({ npc, item, edge });
                continue;
            }
            const shareKey = JSON.stringify([
                String(item.effectiveText || '').trim(),
                Boolean(item.globallyOutdatedButNpcUnaware)
            ]);
            if (!shareableGroups.has(shareKey)) shareableGroups.set(shareKey, []);
            shareableGroups.get(shareKey).push(npc);
        }

        for (const group of shareableGroups.values()) {
            // 组内按焦点角色优先、得分从高到低排序，取最具代表性的样本
            const sortedGroup = [...group].sort((a, b) =>
                (Number(focusSet.has(b)) - Number(focusSet.has(a))) ||
                ((items.get(b)?.score || 0) - (items.get(a)?.score || 0))
            );
            const sample = items.get(sortedGroup[0]);
            const chronologicalFact = fact || {
                id: factId,
                messageId: sample.messageId,
                orderIndex: sample.orderIndex ?? 0,
                timestamp: sample.timestamp
            };
            if (group.length >= 2) {
                const maxScore = Math.max(...group.map(n => Number(items.get(n)?.score) || 0));
                const hasFocus = group.some(n => focusSet.has(n));
                const isCore = group.some(n => Boolean(items.get(n)?.isCore));
                sharedEntries.push({
                    factId,
                    holders: new Set(group), // 保留 npcs 出现顺序（保证如 甲、丙 共知 顺序稳定）
                    threadLabel: group.every(n => threadHint(items.get(n)) === threadHint(sample)) ? threadHint(sample) : '',
                    sample,
                    fact: chronologicalFact,
                    edge: null,
                    score: maxScore,
                    isCore,
                    hasFocus
                });
            } else {
                const npc = group[0];
                const item = items.get(npc);
                const edge = graph._evidenceAt(npc, factId, currentMsgId) || { learnedAtMsg: item.learnedAtMsg };
                pushPrivate(npc, {
                    factId,
                    item,
                    fact: chronologicalFact,
                    edge,
                    score: Number(item?.score) || 0,
                    isCore: Boolean(item?.isCore),
                    hasFocus: focusSet.has(npc)
                });
            }
        }

        for (const { npc, item, edge } of strictlyPrivate) {
            const chronologicalFact = fact || {
                id: factId,
                messageId: item.messageId,
                orderIndex: item.orderIndex ?? 0,
                timestamp: item.timestamp
            };
            pushPrivate(npc, {
                factId,
                item,
                fact: chronologicalFact,
                edge: edge || { learnedAtMsg: item.learnedAtMsg },
                score: Number(item?.score) || 0,
                isCore: Boolean(item?.isCore),
                hasFocus: focusSet.has(npc)
            });
        }
    }

    const rawPublicProfileLines = [];
    const rawPrivateSuppByNpc = new Map();
    const sceneCutoff = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const sceneStoryTime = graph.calendarAt(sceneCutoff,presetCalendar);
    for (const npc of npcs) {
        const pInfo = graph.formatNpcProfileText(npc, { includePrivate: true, maxFloor: sceneCutoff });
        if (pInfo.publicText) rawPublicProfileLines.push({ npc, line: `- ${escapeXmlCloseTags(npc)}：${escapeXmlCloseTags(pInfo.publicText)}`, hasFocus: focusSet.has(npc) });
        const suppItems = [];
        if (pInfo.privateText) {
            suppItems.push({ line: escapeXmlCloseTags(`- [内在固有底细（仅本人可见）] ${pInfo.privateText}`), priority: 1.05 });
        }
        const states = graph.roleStateLines(npc, {
            currentMsgId: sceneCutoff, queryText, presentNpcs: observedPresent, currentLocation: options.currentLocation
        });
        for (const line of states) suppItems.push({ line: '- ' + line, priority: 0.74 });
        const npcCmts = graph.getProactiveCommitmentsForNpc(npc, {
            autoCommitments:recallOptions?.autoCommitments, commitmentCooldown:recallOptions?.commitmentCooldown,
            currentMsgId: sceneCutoff,
            queryText,
            presentNpcs: observedPresent.includes(npc) ? observedPresent : [npc],
            currentLocation: options.currentLocation || '',
            currentStoryTime: sceneStoryTime
        });
        for (const hit of npcCmts) {
            const reminder = graph._commitmentHint(npc,hit,true);
            suppItems.push({line:reminder.line,reminder,commitment:hit.commitment,priority:1.10+Math.min(hit.score,10)*0.04});
        }
        const npcRelPicked = selectSubjectiveRelations(graph.getPromptRelationsAtFloor(npc, sceneCutoff), {
            presentNpcs: observedPresent,
            queryText,
            maxCount: 3
        });
        if (npcRelPicked.length) {
            const relSummary = npcRelPicked
                .map(r => `${r.target}（${[r.stance, r.trust].filter(Boolean).join('/') || '关注'}${r.note ? `：${r.note}` : ''}）`)
                .join('；');
            suppItems.push({ line: escapeXmlCloseTags(`- [单向主观关系印象（仅本人视角）] ${relSummary}`), priority: 0.95 });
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
        if (suppItems.length) rawPrivateSuppByNpc.set(npc, suppItems);
    }
    const hasAnySceneProfile = rawPublicProfileLines.length > 0 || rawPrivateSuppByNpc.size > 0;
    const hasNarratorCandidates = graph.hasEnabledNarration();
    if (!sharedEntries.length && !privateEntriesByNpc.size && !hasAnySceneProfile && !hasNarratorCandidates) return '';

    const currentStoryTime = graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '';
    const currentFloor = Number.isInteger(graph.timeAnchor?.currentFloor) ? graph.timeAnchor.currentFloor : null;
    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);

    const formatSharedLine = ({ factId, holders, sample, isCore, fact, edge, threadLabel }) => {
        const shortId = sample.shortId || fact?.shortId || factId;
        const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
        const names = [...holders].join('、');
        const coreMark = isCore ? '⭐ ' : '';
        const line = escapeXmlCloseTags(`- ${coreMark}[${timeLabel} | ${names} 共知${threadLabel} | id=${shortId}] ${sample.effectiveText}`);
        const limited = holders.size < npcs.length || observedPresent.some(id => !holders.has(id)) ||
            fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget;
        return limited ? `<private_memory of="${escapeXmlCloseTags(names)}">\n${line}\n</private_memory>` : line;
    };
    const formatPrivateLine = ({ factId, item, isCore, fact, edge }) => {
        const shortId = item.shortId || fact?.shortId || factId;
        const timeLabel = item.sourceType === 'RUMOR_FALSE' ? '未经核实' :
            formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
        const tomNote = (rOpts.theoryOfMind && item.injectSecondOrder && Array.isArray(item.secondOrderAware) && item.secondOrderAware.length)
            ? `（${item.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
            : '';
        const source = { HEARSAY: '转述', RUMOR_FALSE: '未经证实的传闻', INFERRED: '推测',
            ACTOR: item.conflictRumor && '亲身经历', WITNESS: item.conflictRumor && '亲眼目击' }[item.sourceType];
        const from = ['HEARSAY', 'RUMOR_FALSE'].includes(item.sourceType) && edge?.sourceNpc;
        const attribution = source ? ' | ' + source + (from ? '（来自' + from + '）' : '') : '';
        const rumor = item.conflictRumor;
        const conflict = rumor?.distortedContent
            ? `（另有来自${rumor.sourceNpc || '他人'}的冲突传言：“${rumor.distortedContent}”，未核实）` : '';
        const coreMark = isCore ? '⭐ ' : '';
        return escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${attribution}${threadHint(item)} | id=${shortId}] ${item.effectiveText}${conflict}${tomNote}`);
    };

    const tightBudget = maxPromptChars < 512;
    const timelineHeader = !presetCalendar && graph.timeAnchor?.baseLabel && !tightBudget
        ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(graph.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
        : '';
    const footer = (compactRules || tightBudget
        ? [
            `【群像知情锚定】：各人按最后所知接戏。共知只限署名者，<private_memory> 仅属本人。听说非亲见，只凭可见线索猜测，不解释规则。`,
            `</epistemic_long_term_memory>`
        ]
        : [
            `【多角色群像知情边界】：`,
            `1. 仅上方标注的共知事实可由同场知情角色自然呼应；<private_memory> 内事实仅限对应角色本人知晓，其余角色严禁借用。传闻、推测不得说成亲见，缺乏证据时自然保留疑问，勿把楼层或编号当作答案。`,
            `2. 离场者按最后所知接续，回来后只凭自己看到、听到的端倪修正判断。同一件事可以各有说法。让记忆体现在动作与措辞中，不逐条复述或解释规则。`,
            `</epistemic_long_term_memory>`
        ]).join('\n');

    // 预算硬控制（修复 #22）：先按固定头尾扣除框架长度，再在总预算内分配公开档案、共知事实与各角色私有记忆/补充区块
    const baseHeader = [
        `[HARO CHARACTER KNOWLEDGE]`,
        `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
        ...(timelineHeader ? [timelineHeader] : [])
    ].join('\n');
    let budget = Math.max(0, maxPromptChars - baseHeader.length - footer.length - 16);

    const PUBLIC_PROFILE_TITLE = '【在场角色固有公开表征（动态演化）】：';
    const publicProfileLines = [];
    const hasFacts = sharedEntries.length > 0 || privateEntriesByNpc.size > 0;
    if (rawPublicProfileLines.length && budget > PUBLIC_PROFILE_TITLE.length + 20) {
        const pubCap = hasFacts || rawPrivateSuppByNpc.size ? Math.floor(budget * 0.25) : budget;
        const orderedPub = [...rawPublicProfileLines].sort((a, b) => Number(b.hasFocus) - Number(a.hasFocus));
        let pubUsed = PUBLIC_PROFILE_TITLE.length + 1;
        for (const item of orderedPub) {
            if (pubUsed + item.line.length + 1 <= pubCap) {
                publicProfileLines.push(item.line);
                pubUsed += item.line.length + 1;
            }
        }
        if (publicProfileLines.length) {
            budget = Math.max(0, budget - pubUsed);
        }
    }

    const header = [
        `[HARO CHARACTER KNOWLEDGE]`,
        `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
        ...(publicProfileLines.length ? [PUBLIC_PROFILE_TITLE, ...publicProfileLines] : []),
        ...(timelineHeader ? [timelineHeader] : [])
    ].join('\n');

    // 阶段 A：共知事实 + 私有事实 + 私有补充区块（内在底细/约定/关系/结晶）全部在同一 budget 池内按优先级竞争
    const SHARED_HEADER = '【同场角色共有事实（按发生先后从早到晚排列）】：';
    const budgetCandidates = [];
    for (const se of sharedEntries) {
        const line = formatSharedLine(se);
        budgetCandidates.push({
            kind: 'shared',
            sectionKey: '__shared__',
            wrapperOverhead: SHARED_HEADER.length + 2,
            line,
            entry: se,
            priority: (se.score || 0) + (se.hasFocus ? 0.16 : 0) + 0.02
        });
    }
    for (const [npc, entries] of privateEntriesByNpc) {
        const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
        const tagClose = `</private_memory>`;
        const wrapperOverhead = tagOpen.length + tagClose.length + 3;
        for (const pe of entries) {
            const line = formatPrivateLine(pe);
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
                line: si.line, reminder:si.reminder, commitment:si.commitment,
                orderIdx: idx,
                entry: { score: si.priority, factId: `~supp_${npc}_${idx}` },
                priority: si.priority + focusBonus
            });
        }
    }

    budgetCandidates.sort((a, b) =>
        (b.priority - a.priority) ||
        ((b.entry.score || 0) - (a.entry.score || 0)) ||
        ((b.entry.fact?.messageId ?? 0) - (a.entry.fact?.messageId ?? 0)) ||
        String(a.entry.factId || '').localeCompare(String(b.entry.factId || ''))
    );

    // 人物底细和约定分值较高；至少先给本轮最相关且能完整放入的一条证据留位。
    const anchor = budgetCandidates.findIndex(c => c.kind !== 'private_supp' &&
        c.wrapperOverhead + c.line.length + 1 <= budget);
    if (anchor > 0) budgetCandidates.unshift(...budgetCandidates.splice(anchor, 1));

    const openedSections = new Set();
    const selectedShared = [];
    const selectedPrivateByNpc = new Map();
    const selectedPrivateSuppByNpc = new Map();
    const selectedSharedSet = new Set();
    const selectedPrivateSet = new Set();
    const pickedCandidates = new Set();

    let remainingReminders = 4;
    const acceptCandidate = (cand, cost) => {
        budget -= cost;
        openedSections.add(cand.sectionKey);
        pickedCandidates.add(cand);
        if (cand.kind === 'shared') {
            selectedShared.push({ ...cand.entry, line: cand.line });
            selectedSharedSet.add(cand.entry);
        } else if (cand.kind === 'private_supp') {
            if (cand.reminder) {
                remainingReminders--;
                options.outCommitmentReminders?.push(cand.reminder);
                options.outFocusLines?.push(focusPromise(cand.reminder, cand.commitment));
            }
            if (!selectedPrivateSuppByNpc.has(cand.npc)) selectedPrivateSuppByNpc.set(cand.npc, []);
            selectedPrivateSuppByNpc.get(cand.npc).push({ orderIdx: cand.orderIdx, line: cand.line });
        } else {
            if (!selectedPrivateByNpc.has(cand.npc)) selectedPrivateByNpc.set(cand.npc, []);
            selectedPrivateByNpc.get(cand.npc).push({ ...cand.entry, line: cand.line });
            selectedPrivateSet.add(cand.entry);
        }
    };

    // 1. 核心记忆最高优先级预选（占用最多 25% 预算，每区块最新 <= 4 条）
    const coreBudgetCap = Math.floor(budget * 0.25);
    let coreUsedChars = 0;
    const coreCountBySection = new Map();
    const coreCandidates = budgetCandidates
        .filter(c => c.kind !== 'private_supp' && c.entry?.isCore)
        .sort((a, b) =>
            ((b.entry.fact?.messageId ?? 0) - (a.entry.fact?.messageId ?? 0)) ||
            ((b.entry.fact?.orderIndex ?? 0) - (a.entry.fact?.orderIndex ?? 0)) ||
            (b.priority - a.priority)
        );
    for (const cand of coreCandidates) {
        const count = coreCountBySection.get(cand.sectionKey) || 0;
        if (count >= 4) continue;
        const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
        const cost = extraWrap + cand.line.length + 1;
        if (cost <= budget && (coreUsedChars + cost <= coreBudgetCap || pickedCandidates.size === 0)) {
            acceptCandidate(cand, cost);
            coreUsedChars += cost;
            coreCountBySection.set(cand.sectionKey, count + 1);
        }
    }

    // 2. 遥远历史两阶段 45% 软上限判定（Pass-1 优先近中期线索，Pass-2 回填剩余预算）
    const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
    let latestHiddenFloor = -Infinity;
    if (hasVisibleFilter) {
        for (const e of sharedEntries) {
            const fl = e.fact?.messageId;
            if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
        }
        for (const list of privateEntriesByNpc.values()) {
            for (const e of list) {
                const fl = e.fact?.messageId;
                if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
            }
        }
    } else if (Number.isInteger(hiddenFloorCeiling)) {
        latestHiddenFloor = hiddenFloorCeiling;
    }
    const useAncientSoftCap = Number.isFinite(latestHiddenFloor) && latestHiddenFloor >= 35;
    const ancientThreshold = latestHiddenFloor - 30;
    const isAncientNonCore = (cand) => useAncientSoftCap &&
        cand.kind !== 'private_supp' && !cand.entry?.isCore &&
        !cand.entry?.item?.scoreBreakdown?.focusedPath &&
        !cand.entry?.sample?.scoreBreakdown?.focusedPath &&
        Number.isFinite(cand.entry?.fact?.messageId) && cand.entry.fact.messageId < ancientThreshold;
    const ancientCap = useAncientSoftCap ? Math.floor(Math.max(0, budget) * 0.45) : Infinity;
    let ancientUsedChars = 0;
    const deferredAncientCands = [];

    for (const cand of budgetCandidates) {
        if (pickedCandidates.has(cand)) continue;
        if (cand.reminder && !remainingReminders) continue;
        const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
        const cost = extraWrap + cand.line.length + 1;
        if (cost <= budget) {
            if (isAncientNonCore(cand) && ancientUsedChars + cost > ancientCap) {
                deferredAncientCands.push(cand);
                continue;
            }
            acceptCandidate(cand, cost);
            if (isAncientNonCore(cand)) ancientUsedChars += cost;
        }
    }

    // Pass 2: 回填被延迟的远期旧记忆
    if (deferredAncientCands.length) {
        for (const cand of deferredAncientCands) {
            const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
            const cost = extraWrap + cand.line.length + 1;
            if (cost <= budget) acceptCandidate(cand, cost);
        }
    }

    // 阶段 B：对最终入选的共知与私有记忆分别按「核心置顶 → 时间从早到晚」排版输出
    const compareSceneEntries = (a, b) => (Number(Boolean(b.isCore)) - Number(Boolean(a.isCore))) || compareFactsChronologically(a, b);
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

    if (selectedShared.length) {
        selectedShared.sort(compareSceneEntries);
        bodyParts.push([SHARED_HEADER, ...selectedShared.map(s => s.line)].join('\n'));
        if (options.outFocusLines) for (const se of selectedShared) {
            const line = se.line.startsWith('<private_memory ') ? se.line.slice(se.line.indexOf('\n') + 1, se.line.lastIndexOf('\n')) : se.line;
            options.outFocusLines.push(focusFact(graph, line, [...se.holders], se.sample, se.threadLabel));
        }
        if (emittedTracker) {
            for (const se of selectedShared) {
                const holderItems = factHolders.get(se.factId)?.items;
                for (const h of se.holders) recordEmitted(h, holderItems?.get(h) || se.sample);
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
        const lines = [
            ...pickedSupp.map(s => s.line),
            ...picked.map(p => p.line)
        ];
        bodyParts.push(`${tagOpen}\n${lines.join('\n')}\n${tagClose}`);
        if (options.outFocusLines) for (const p of picked) {
            options.outFocusLines.push(focusFact(graph, p.line, [npc], p.item, threadHint(p.item)));
        }
        if (emittedTracker) {
            for (const p of picked) recordEmitted(npc, p.item);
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

    if (!bodyParts.length && !publicProfileLines.length) return '';
    const prompt = [header, ...bodyParts, footer].filter(Boolean).join('\n');
    if (!prompt.includes('<private_memory of=')) return prompt;
    const sharedOnly = npcs.filter(id => !selectedPrivateByNpc.get(id)?.length &&
        !selectedPrivateSuppByNpc.get(id)?.length && !selectedShared.some(entry =>
            entry.line.startsWith('<private_memory ') && entry.holders.has(id)));
    if (!sharedOnly.length) return prompt;
    const names = sharedOnly.join('、');
    return addMemoryReminder(prompt, '【视角提醒】' + names + '只能使用自己的亲历和署名共知，其他人的私有记忆对' +
        names + '不可见。可以根据本人可感知的迹象试探，别猜中未公开的细节。', maxPromptChars);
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
