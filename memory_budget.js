// The selector owns priority and character accounting. Layout and emission
// tracking stay with the renderer. The rows and graph are never mutated here.
function diversifyOverview(rows, entryFor) {
    // MMR found a broad recap with independent evidence. Keep its promoted
    // lead, then one competitive account per event before sibling details.
    // Keep supplementary, pinned, explicit path and model-ranked slots intact.
    const item = row => entryFor(row).item || entryFor(row).sample;
    const eligible = row => {
        const value = item(row);
        return value && !value.isCore && !value.scoreBreakdown?.focusedPath &&
            value.scoreBreakdown?.llmScore == null && entryFor(row).fact?.eventId;
    };
    const groups = new Map();
    for (const [index, row] of rows.entries()) {
        if (!eligible(row)) continue;
        const key = row.sectionKey ?? '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(index);
    }
    const result = rows.slice();
    for (const indexes of groups.values()) {
        const candidates = indexes.map(i => rows[i]);
        if (!candidates.some(row => item(row).scoreBreakdown?.overviewLead)) continue;
        const ordered = independentEventsFirst(candidates, item, entryFor);
        indexes.forEach((index, i) => { result[index] = ordered[i]; });
    }
    return result;
}

function independentEventsFirst(rows, item, entryFor) {
    const first = [], later = [], seen = new Set();
    for (const row of rows) {
        if (!item(row).scoreBreakdown?.overviewMatch) {
            later.push(row);
            continue;
        }
        const event = entryFor(row).fact.eventId;
        (seen.has(event) ? later : first).push(row);
        seen.add(event);
    }
    first.sort((a, b) => Number(!!item(b).scoreBreakdown?.overviewLead) - Number(!!item(a).scoreBreakdown?.overviewLead));
    return [...first, ...later];
}

function ancientCutoff(entries, visibleFullFloors, hiddenFloorCeiling) {
    let latest = Number.isInteger(hiddenFloorCeiling) ? hiddenFloorCeiling : -Infinity;
    if (visibleFullFloors instanceof Set && visibleFullFloors.size) {
        latest = -Infinity;
        for (const entry of entries) {
            const floor = entry.fact?.messageId;
            if (Number.isFinite(floor) && !visibleFullFloors.has(floor)) latest = Math.max(latest, floor);
        }
    }
    return latest >= 35 ? latest - 30 : -Infinity;
}

// A soft 45% limit protects the recent story. Recompute the cost on the
// second pass, because a private section may already be open at that point.
function fillBudget(rows, available, cutoff, entryFor, costOf, accept) {
    const deferred = [];
    let ancientLeft = Math.floor(available * 0.45);
    for (const row of rows) {
        const cost = costOf(row);
        if (cost > available) continue;
        const entry = entryFor(row);
        const value = entry.item || entry.sample;
        const old = !entry.isCore && !value?.isCore && !value?.scoreBreakdown?.focusedPath &&
            entry.fact?.messageId < cutoff;
        if (old && cost > ancientLeft) {
            deferred.push(row);
            continue;
        }
        accept(row);
        available -= cost;
        if (old) ancientLeft -= cost;
    }
    for (const row of deferred) {
        const cost = costOf(row);
        if (cost > available) continue;
        accept(row);
        available -= cost;
    }
    return available;
}

export function selectSpeakerBudget({
    sortedActive, sortedCore, totalAvail, maxPromptChars, coreTitle, formatLine,
    rawSupplemental, cardLines = [], visibleFullFloors, hiddenFloorCeiling
}) {
    // 先选证据再按时间呈现。不能让第一条旧长文或人物档案挤掉整段当前线索。
    // 将相近得分归到 0.05 一档，同档优先最近获知的楼层，同楼仍保留动作先后。
    const rank = ({item}) => Math.round((item.score || 0) * 20);
    const learned = ({edge, fact}) => edge?.learnedAtMsg ?? fact.messageId ?? 0;
    const ranked = diversifyOverview([...sortedActive].sort((a, b) =>
        Number(Boolean(b.item.scoreBreakdown?.focusedPath)) - Number(Boolean(a.item.scoreBreakdown?.focusedPath)) ||
        rank(b) - rank(a) || learned(b) - learned(a)), row => row);
    const lineCost = (entry, prefix = '') => formatLine(entry, Math.max(0, ranked.length - 1), prefix).length + 1;
    const bestFit = ranked.find(entry => lineCost(entry) <= totalAvail) ||
        sortedCore.find(entry => lineCost(entry, '⭐ ') <= totalAvail);
    const suppCap = bestFit
        ? Math.min(totalAvail - lineCost(bestFit), Math.floor(totalAvail * 0.45))
        : totalAvail;
    const profileLines = [], deferred = [];
    let suppUsed = 0, cardLeft = Math.floor(maxPromptChars * .15);
    for (const line of rawSupplemental) {
        const cost = line.length + 1;
        // Do not split negations, conditions or the owner of a claim.
        if (suppUsed + cost > suppCap) continue;
        if (cardLines.includes(line)) {
            if (cost > cardLeft) { deferred.push(line); continue; }
            cardLeft -= cost;
        }
        profileLines.push(line);
        suppUsed += cost;
    }

    let budget = Math.max(0, totalAvail - suppUsed);
    const core = [];
    let used = 0;
    if (sortedCore.length > 0) {
        const coreCap = Math.min(600, Math.floor(maxPromptChars * 0.25));
        let coreUsed = coreTitle.length;
        const cappedCore = sortedCore.slice(-4);
        for (let i = 0; i < cappedCore.length; i++) {
            const entry = cappedCore[i];
            const line = formatLine(entry, i, '⭐ ');
            if ((coreUsed + line.length + 1 <= coreCap || core.length === 0) && used + coreUsed + line.length + 1 <= budget) {
                core.push({ entry, line });
                coreUsed += line.length + 1;
            } else {
                break;
            }
        }
        if (core.length > 0) {
            used += coreUsed + 1;
        }
    }

    const picked = [];
    const cutoff = ancientCutoff(sortedActive, visibleFullFloors, hiddenFloorCeiling);
    const remaining = fillBudget(ranked, budget - used, cutoff, row => row, lineCost, row => picked.push(row));
    used = budget - remaining;
    for (const line of deferred) {
        if (used + line.length + 1 > budget) continue;
        profileLines.push(line);
        budget -= line.length + 1;
    }
    return { budget, used, core, picked, profileLines };
}

export function selectSceneBudget(candidates, available, visibleFullFloors, hiddenFloorCeiling, maxPromptChars=available) {
    let budget = available;
    let budgetCandidates = candidates.slice();
    budgetCandidates.sort((a, b) =>
        (b.priority - a.priority) ||
        ((b.entry.score || 0) - (a.entry.score || 0)) ||
        ((b.entry.fact?.messageId ?? 0) - (a.entry.fact?.messageId ?? 0)) ||
        (String(a.entry.factId || '') < String(b.entry.factId || '') ? -1 : String(a.entry.factId || '') > String(b.entry.factId || '') ? 1 : 0)
    );

    budgetCandidates = diversifyOverview(budgetCandidates, row => row.entry);
    // 人物底细和约定分值较高；至少先给本轮最相关且能完整放入的一条证据留位。
    const anchor = budgetCandidates.findIndex(c => c.kind !== 'private_supp' &&
        c.wrapperOverhead + c.line.length + 1 <= budget);
    if (anchor > 0) budgetCandidates.unshift(...budgetCandidates.splice(anchor, 1));

    const openedSections = new Set();
    const pickedCandidates = new Set();
    let remainingReminders = 4;
    // One soft quota for the entire ensemble, not for every attendee.
    let cardLeft = Math.floor(maxPromptChars * .15);
    const costOf = cand => {
        if (pickedCandidates.has(cand) || (cand.reminder && !remainingReminders) ||
            (cand.card && cand.line.length + 1 > cardLeft)) return Infinity;
        return (openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead) + cand.line.length + 1;
    };
    const acceptCandidate = cand => {
        openedSections.add(cand.sectionKey);
        pickedCandidates.add(cand);
        if (cand.reminder) remainingReminders--;
        if (cand.card) cardLeft -= cand.line.length + 1;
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
        const cost = costOf(cand);
        if (cost <= budget && (coreUsedChars + cost <= coreBudgetCap || pickedCandidates.size === 0)) {
            acceptCandidate(cand);
            budget -= cost;
            coreUsedChars += cost;
            coreCountBySection.set(cand.sectionKey, count + 1);
        }
    }

    const cutoff = ancientCutoff(candidates.map(c => c.entry), visibleFullFloors, hiddenFloorCeiling);
    budget = fillBudget(budgetCandidates, budget, cutoff, row => row.entry, costOf, acceptCandidate);
    if (budget > 0) {
        cardLeft = Infinity;
        for (const cand of budgetCandidates) if (cand.card) {
            const cost = costOf(cand);
            if (cost > budget) continue;
            acceptCandidate(cand);
            budget -= cost;
        }
    }
    return { pickedCandidates, remaining: budget };
}
