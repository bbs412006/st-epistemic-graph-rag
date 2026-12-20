// State chronology, supersession and conflict resolution.
import { parseStoryDayKey } from './graph_primitives.js';


export function _indexFactState(graph, fact) {
    if (!fact?.id || !fact.state) return '';
    const key = graph._normalizeStateKey(fact.state,fact.messageId);
    if (!key) return '';
    if (!graph.factsByStateKey) graph.factsByStateKey = new Map();
    if (!graph.factsByStateKey.has(key)) graph.factsByStateKey.set(key, new Set());
    graph.factsByStateKey.get(key).add(fact.id);
    return key;
}

export function _hasSupersessionPath(graph, startId, targetId) {
    if (!startId || !targetId) return false;
    const seen = new Set();
    let curId = startId;
    while (curId && !seen.has(curId)) {
        if (curId === targetId) return true;
        seen.add(curId);
        curId = graph.facts.get(curId)?.supersedesFactId || null;
    }
    return false;
}

export function _compareStoryTimes(graph, a, b) {
    const tsA = typeof a?.timestamp === 'string' ? a.timestamp.trim() : '';
    const tsB = typeof b?.timestamp === 'string' ? b.timestamp.trim() : '';
    if (!tsA || !tsB) return null;
    const ka = parseStoryDayKey(tsA);
    const kb = parseStoryDayKey(tsB, ka?.kind === 'gregorian' ? ka.year : null);
    if (!ka || !kb) return null;
    const kaResolved = (ka.kind === 'monthday' && kb.kind === 'gregorian')
        ? (parseStoryDayKey(tsA, kb.year) || ka)
        : ka;
    let dayDiff = null;
    if (kaResolved.kind === 'day' && kb.kind === 'day') {
        dayDiff = kaResolved.day - kb.day;
    } else if ((kaResolved.kind === 'gregorian' || kaResolved.kind === 'monthday') && (kb.kind === 'gregorian' || kb.kind === 'monthday')) {
        dayDiff = kaResolved.epochDays - kb.epochDays;
    } else {
        return null;
    }
    if (dayDiff !== 0) return dayDiff < 0 ? -1 : 1;
    if (kaResolved.periodRank !== null && kb.periodRank !== null && kaResolved.periodRank !== kb.periodRank) {
        return kaResolved.periodRank < kb.periodRank ? -1 : 1;
    }
    return 0;
}

export function _collectConnectedChain(graph, startFact) {
    const nodes = new Map();
    const queue = [];
    if (startFact && graph.facts.has(startFact.id)) {
        nodes.set(startFact.id, startFact);
        queue.push(startFact);
    }
    while (queue.length) {
        const cur = queue.shift();
        if (cur.supersedesFactId && graph.facts.has(cur.supersedesFactId) && !nodes.has(cur.supersedesFactId)) {
            const prev = graph.facts.get(cur.supersedesFactId);
            nodes.set(prev.id, prev);
            queue.push(prev);
        }
        if (cur.supersededBy && graph.facts.has(cur.supersededBy) && !nodes.has(cur.supersededBy)) {
            const next = graph.facts.get(cur.supersededBy);
            nodes.set(next.id, next);
            queue.push(next);
        }
    }
    return nodes;
}

export function _linkSupersessionSafe(graph, newer, older, { forceOrderPair = false } = {}) {
    if (!newer || !older || newer.id === older.id) return false;
    if (graph._hasSupersessionPath(newer.id, older.id)) return false;
    if (graph._hasSupersessionPath(older.id, newer.id)) return false;

    // 收集两条既有链的全部连通节点；若已属同一连通链则直接拒绝防环
    const chainA = graph._collectConnectedChain(newer);
    if (chainA.has(older.id)) return false;
    const chainB = graph._collectConnectedChain(older);

    // 保留任何指向库外缺失前驱的指针（避免静默抹掉 missing_predecessor 审计记录）
    const externalTailById = new Map();
    const merged = [...chainA.values(), ...chainB.values()];
    for (const f of merged) {
        if (f.supersedesFactId && !graph.facts.has(f.supersedesFactId)) {
            externalTailById.set(f.id, f.supersedesFactId);
        }
    }

    // 若是显式裁决冲突（forceOrderPair），且两者同楼层或无明确时间先后，强制保证 older 排在 newer 之前
    const sameTurnManual = forceOrderPair && (
        (graph._compareStoryTimes(older, newer) === 0 || graph._compareStoryTimes(older, newer) === null) &&
        Number(older.messageId) === Number(newer.messageId)
    );
    merged.sort((a, b) => {
        if (sameTurnManual) {
            if (a.id === older.id && b.id === newer.id) return -1;
            if (a.id === newer.id && b.id === older.id) return 1;
        }
        return graph._compareStateChronology(a, b);
    });

    // 若显式要求 newer 覆盖 older，但合并后时间顺序把 older 排在了 newer 之后，拒绝错误倒置
    if (forceOrderPair) {
        const idxOlder = merged.findIndex(f => f.id === older.id);
        const idxNewer = merged.findIndex(f => f.id === newer.id);
        if (idxOlder > idxNewer) return false;
    }

    // 全链双向互逆重连，彻底杜绝残留单向指针或抛弃中间前驱链
    for (let i = 0; i < merged.length; i++) {
        const cur = merged[i];
        const prev = i > 0 ? merged[i - 1] : null;
        const next = i + 1 < merged.length ? merged[i + 1] : null;
        cur.supersedesFactId = prev ? prev.id : (externalTailById.get(cur.id) || null);
        cur.supersededBy = next ? next.id : null;
    }
    return true;
}

export function _doesVisibleEdgeConveyStateSupersession(graph, prevFact, nextVisible) {
    // 猜想或未经证实的传言可以与旧认知并存，不足以证明状态已改变。
    if (!nextVisible?.edge || ['RUMOR_FALSE', 'INFERRED'].includes(nextVisible.edge.sourceType)) return false;
    const distorted = typeof nextVisible.edge.distortedContent === 'string'
        ? nextVisible.edge.distortedContent.trim()
        : '';
    // Judge the speaker's disclosed version, never whether a guess happens
    // to contain the *hidden* location, owner or other state value.
    const { edge, fact } = nextVisible;
    const hearsay = edge.sourceType === 'HEARSAY';
    const visible = distorted || fact?.content || '';
    if (hearsay || distorted) {
        if ((edge.confidence ?? 1) < 0.6 ||
            /[?？]|是否|是不是|可能|或许|猜|怀疑|未核实|不确定|似乎|也许|大概|说不准|未必|如果|打算|计划|还没|没有|并未|并非|不曾|传说|也不知|听错|不一定|perhaps|maybe|might\b|not sure/iu.test(visible)) return false;
    }
    if (!distorted) return true;
    // A partial account can establish removal without disclosing where
    // the object went. A mention of a new place alone is not confirmation.
    const entity = String(prevFact?.state?.entity || '').trim();
    const subjects = entity ? [entity] : prevFact?.entities || [];
    if (!subjects.some(s => s && visible.toLowerCase().includes(String(s).toLowerCase()))) return false;
    return /(?:取走|拿走|移走|搬走|转移|移到|移至|搬到|带走|改为|改成|换成|交给|离开|不再|已经不在|已不在|不在原处|撤下|撤销|取消|归还|丢失|毁掉|销毁|用完|耗尽|moved|removed|no longer)/iu.test(visible);
}

export function resolveAuditConflict(graph, newerFactId, olderFactId) {
    const newer = graph.resolveFactRef(newerFactId);
    const older = graph.resolveFactRef(olderFactId);
    if (!newer || !older || newer.id === older.id) return false;
    const ok = graph._linkSupersessionSafe(newer, older, { forceOrderPair: true });
    if (!ok) return false;
    graph.invalidateChaptersByFactIds(new Set([newer.id, older.id]));
    graph.rebuildDerivedIndexes();
    return true;
}

export function chainStateEvolution(graph, factIds = []) {
    const ids = Array.isArray(factIds) ? factIds : [];
    if (ids.length < 2) return { changed: false, linkedCount: 0 };
    const unique = new Map();
    let expectedStateKey = '';
    for (const ref of ids) {
        const f = graph.resolveFactRef(ref);
        // 严格重验：所有缓存 ID 必须仍存在、未失效、带有 state 且属于同一个规范 (实体, 属性) 键
        if (!f || graph._isFactSourceDeleted(f) || !f.state) {
            return { changed: false, linkedCount: 0 };
        }
        const stKey = graph._normalizeStateKey(f.state,f.messageId);
        if (!stKey) return { changed: false, linkedCount: 0 };
        if (!expectedStateKey) expectedStateKey = stKey;
        else if (stKey !== expectedStateKey) return { changed: false, linkedCount: 0 };
        unique.set(f.id, f);
    }
    const sorted = [...unique.values()].sort((a, b) => graph._compareStateChronology(a, b));
    if (sorted.length < 2) return { changed: false, linkedCount: 0 };
    // 必须跨至少两个不同楼层（同楼层矛盾走冲突裁决，不走演进串链）
    const distinctFloors = new Set(sorted.map(f => f.messageId));
    if (distinctFloors.size < 2) return { changed: false, linkedCount: 0 };
    let linkedCount = 0;
    const touched = new Set();
    for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const cur = sorted[i];
        if (graph._linkSupersessionSafe(cur, prev)) {
            linkedCount++;
            touched.add(prev.id);
            touched.add(cur.id);
        }
    }
    if (linkedCount > 0) {
        graph.invalidateChaptersByFactIds(touched);
        graph.rebuildDerivedIndexes();
    }
    return { changed: linkedCount > 0, linkedCount };
}

export function chainAllStateEvolutions(graph, groups = []) {
    const list = Array.isArray(groups) ? groups : [];
    let totalLinked = 0;
    const touched = new Set();
    for (const group of list) {
        const factIds = Array.isArray(group) ? group : group?.facts;
        if (!Array.isArray(factIds) || factIds.length < 2) continue;
        const unique = new Map();
        let expectedStateKey = '';
        let validGroup = true;
        for (const ref of factIds) {
            const f = graph.resolveFactRef(ref);
            if (!f || graph._isFactSourceDeleted(f) || !f.state) {
                validGroup = false;
                break;
            }
            const stKey = graph._normalizeStateKey(f.state,f.messageId);
            if (!stKey || (expectedStateKey && stKey !== expectedStateKey)) {
                validGroup = false;
                break;
            }
            expectedStateKey = stKey;
            unique.set(f.id, f);
        }
        if (!validGroup) continue;
        const sorted = [...unique.values()].sort((a, b) => graph._compareStateChronology(a, b));
        if (sorted.length < 2 || new Set(sorted.map(f => f.messageId)).size < 2) continue;
        for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1];
            const cur = sorted[i];
            if (graph._linkSupersessionSafe(cur, prev)) {
                totalLinked++;
                touched.add(prev.id);
                touched.add(cur.id);
            }
        }
    }
    if (totalLinked > 0) {
        graph.invalidateChaptersByFactIds(touched);
        graph.rebuildDerivedIndexes();
    }
    return { changed: totalLinked > 0, linkedCount: totalLinked };
}
