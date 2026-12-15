// Author-only diagnostics; never inject this global view into character context.
export function auditMemory(graph, { maxItems = 100 } = {}) {
    const cap = Number.isFinite(maxItems) && maxItems >= 0 ? Math.floor(maxItems) : Infinity;
    const sliceCap = (arr) => (Number.isFinite(cap) ? arr.slice(0, cap) : arr);
    const tailCap = (arr) => (Number.isFinite(cap) ? arr.slice(-cap) : arr);

    const issues = [], duplicates = [], duplicateDetails = [], conflicts = [], stateEvolutions = [];
    const signatures = new Map();
    const allFloorStates = new Map(); // canonicalKey -> Map<floor, entry[]>
    const activeStateGroups = new Map(); // canonicalKey -> entry[]
    const currentStatesMap = new Map(); // canonicalKey -> latest entry
    const threads = new Map();

    const cmpChrono = typeof graph?._compareStateChronology === 'function'
        ? (a, b) => graph._compareStateChronology(a, b)
        : (a, b) => (a.messageId - b.messageId) || ((a.orderIndex || 0) - (b.orderIndex || 0)) || String(a.id).localeCompare(String(b.id));

    const facts = [...graph.facts.values()].sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex || 0) - (b.orderIndex || 0)) || String(a.id).localeCompare(String(b.id)));
    const add = (kind, factId, detail) => issues.push({ kind, factId, detail });
    const isSourceDeleted = (fact) => {
        if (!fact) return false;
        const ev = graph.events.get(fact.eventId);
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    };
    // P2 #9: 沿 supersededBy 链向后穿透已删来源事实，检查是否存在存活后继（与召回一致）
    const isEffectivelySuperseded = (fact) => {
        if (!fact) return false;
        const seen = new Set([fact.id]);
        let cur = fact;
        while (cur?.supersededBy && !seen.has(cur.supersededBy)) {
            seen.add(cur.supersededBy);
            const next = graph.facts.get(cur.supersededBy);
            if (!next) break;
            if (!isSourceDeleted(next)) return true;
            cur = next;
        }
        return false;
    };
    const hasPath = (startId, targetId) => {
        if (!startId || !targetId) return false;
        const seen = new Set();
        let curId = startId;
        while (curId && !seen.has(curId)) {
            if (curId === targetId) return true;
            seen.add(curId);
            curId = graph.facts.get(curId)?.supersedesFactId || null;
        }
        return false;
    };
    const areLinked = (idA, idB) => hasPath(idA, idB) || hasPath(idB, idA);
    // P3 #12: 与入库共用同一套大小写不敏感的规范状态键，同时保留可读标签用于展示
    const canonicalStateKey = (state) => {
        if (typeof graph?._normalizeStateKey === 'function') return graph._normalizeStateKey(state);
        const rawEnt = String(state?.entity || '').trim();
        const rawField = String(state?.field || '').trim();
        if (!rawEnt || !rawField) return '';
        const canonEnt = typeof graph?.resolveNpcId === 'function' ? (graph.resolveNpcId(rawEnt) || rawEnt) : rawEnt;
        return `${canonEnt.toLowerCase()}::${rawField.toLowerCase()}`;
    };

    // Older graphs may hold identical copies from several extraction paths.
    // Prefer the direct raw receipt over its summary or single-person copy,
    // otherwise resolving a duplicate re-opens the original floor as a gap.
    const duplicateKey = f => {
        const event = graph.events.get(f.eventId);
        const source = event?.backfill || event?.npcRepair;
        return JSON.stringify([f.messageId, String(f.content || '').trim().replace(/\s+/g, ' '),
            Boolean(f.isSecret), Boolean(f.subtle), f.requiresAbilities || [], source?.refs, source?.swipe ?? 0]);
    };
    const rank = f => {
        const event = graph.events.get(f.eventId);
        return event?.npcRepair ? 2 : event?.backfill?.book ? 1 : 0;
    };
    for (const f of facts) {
        if (isSourceDeleted(f)) continue;
        const key = duplicateKey(f);
        const prior = signatures.get(key);
        if (!prior || rank(f) < rank(prior)) signatures.set(key, f);
    }
    let sourceDeletedFacts = 0;
    for (const f of facts) {
        const ev = graph.events.get(f.eventId);
        if (ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted) {
            sourceDeletedFacts++;
            continue;
        }
        if (!ev) add('missing_event', f.id, f.eventId);
        if (f.supersedesFactId && !graph.facts.has(f.supersedesFactId)) add('missing_predecessor', f.id, f.supersedesFactId);
        const seen = new Set([f.id]);
        let prev = f;
        while (prev?.supersedesFactId) {
            if (seen.has(prev.supersedesFactId)) { add('supersession_cycle', f.id, prev.supersedesFactId); break; }
            seen.add(prev.supersedesFactId);
            prev = graph.facts.get(prev.supersedesFactId);
        }
        const cleanContent = String(f.content || '').trim().replace(/\s+/g, ' ');
        const keep = signatures.get(duplicateKey(f));
        if (keep && keep !== f) {
            duplicates.push([keep.id, f.id]);
            duplicateDetails.push({
                keepId: keep.id,
                dropId: f.id,
                floor: f.messageId,
                content: cleanContent,
                isSecret: Boolean(f.isSecret)
            });
        }
        if (f.narrative) threads.set(f.narrative.key, { ...f.narrative, factId: f.id, floor: f.messageId, content: f.content });
        if (f.state) {
            const stKey = canonicalStateKey(f.state);
            if (!stKey) continue;
            const rawEnt = String(f.state.entity || '').trim();
            const canonEnt = typeof graph.resolveNpcId === 'function' ? (graph.resolveNpcId(rawEnt) || rawEnt) : rawEnt;
            const field = String(f.state.field || '').trim();
            const value = String(f.state.value || '').trim();
            const displayKey = JSON.stringify([canonEnt, field]);
            const entry = {
                canonicalKey: stKey,
                key: displayKey,
                entity: canonEnt,
                field,
                value,
                factId: f.id,
                floor: f.messageId,
                content: cleanContent,
                fact: f
            };
            // P2 #8: 先按 (规范状态键, 楼层) 记录全部未删事实，独立检查同楼层未消解矛盾，防止被后楼部分覆盖所遮蔽
            if (!allFloorStates.has(stKey)) allFloorStates.set(stKey, new Map());
            const floorMap = allFloorStates.get(stKey);
            if (!floorMap.has(f.messageId)) floorMap.set(f.messageId, []);
            floorMap.get(f.messageId).push(entry);

            if (!isEffectivelySuperseded(f)) {
                if (!activeStateGroups.has(stKey)) activeStateGroups.set(stKey, []);
                activeStateGroups.get(stKey).push(entry);
            }
        }
    }

    // 1) 独立扫描同楼层未消解冲突（即使其中一条被更晚楼层覆盖，只要同楼层两条互斥值彼此未连链，仍视为未解决冲突）
    const unresolvedSameFloorFactIds = new Set();
    for (const [, floorMap] of allFloorStates) {
        for (const [, list] of floorMap) {
            if (list.length < 2) continue;
            let anchor = list[0];
            for (let i = 1; i < list.length; i++) {
                const cur = list[i];
                if (anchor.value !== cur.value && !areLinked(anchor.factId, cur.factId)) {
                    conflicts.push({
                        key: cur.key,
                        canonicalKey: cur.canonicalKey,
                        entity: cur.entity,
                        field: cur.field,
                        facts: [anchor.factId, cur.factId],
                        floors: [anchor.floor, cur.floor],
                        values: [anchor.value, cur.value],
                        sameFloor: true
                    });
                    unresolvedSameFloorFactIds.add(anchor.factId);
                    unresolvedSameFloorFactIds.add(cur.factId);
                }
                anchor = cur;
            }
        }
    }

    // 2) 统计各规范状态键的当前有效状态与跨楼层未串链演进（按规范键折叠为 1 条轨迹，不逐对刷屏）
    for (const [stKey, group] of activeStateGroups) {
        const sorted = [...group].sort((a, b) => cmpChrono(a.fact, b.fact));
        const latestEntry = sorted[sorted.length - 1];
        currentStatesMap.set(stKey, {
            entity: latestEntry.entity,
            field: latestEntry.field,
            value: latestEntry.value,
            factId: latestEntry.factId,
            floor: latestEntry.floor,
            content: latestEntry.content
        });
        if (sorted.length < 2) continue;
        // 若某条参与了未解决的同楼层冲突，仍需先解决该同楼层冲突；跨楼层轨迹按楼层去重并排除纯同楼层重复
        const byFloor = new Map();
        for (const item of sorted) {
            byFloor.set(item.floor, item);
        }
        const floorSteps = [...byFloor.values()].sort((a, b) => cmpChrono(a.fact, b.fact));
        if (floorSteps.length >= 2) {
            const distinctValues = new Set(floorSteps.map(s => s.value));
            const hasChainHistory = floorSteps.some(s => Boolean(s.fact?.supersedesFactId));
            const hasAnyUnlinked = floorSteps.some((s, idx) => idx > 0 && !areLinked(floorSteps[idx - 1].factId, s.factId));
            // 跨楼层存在不同值，或已有历史覆盖链而后续等值确认未接上时，收拢为 1 条可一键串链的演进组
            if (hasAnyUnlinked && (distinctValues.size >= 2 || hasChainHistory)) {
                const last = floorSteps[floorSteps.length - 1];
                stateEvolutions.push({
                    key: last.key,
                    canonicalKey: stKey,
                    entity: last.entity,
                    field: last.field,
                    facts: floorSteps.map(s => s.factId),
                    floors: floorSteps.map(s => s.floor),
                    values: floorSteps.map(s => s.value),
                    latestFactId: last.factId,
                    latestValue: last.value,
                    latestFloor: last.floor
                });
            }
        }
    }

    for (const [npc, edges] of graph.knowledgeEdges) for (const [fid, edge] of edges) {
        if (!graph.facts.has(fid)) add('dangling_knowledge', fid, npc);
        if (edge.confidence != null && (!Number.isFinite(edge.confidence) || edge.confidence < 0 || edge.confidence > 1)) add('invalid_confidence', fid, npc);
    }

    const activeFacts = Math.max(0, facts.length - sourceDeletedFacts);
    const open = [...threads.values()].filter(t => t.status === 'open');
    return {
        totals: {
            facts: facts.length,
            activeFacts,
            sourceDeletedFacts,
            issues: issues.length,
            duplicates: duplicates.length,
            conflicts: conflicts.length,
            stateEvolutions: stateEvolutions.length,
            openThreads: open.length,
            states: currentStatesMap.size
        },
        issues: sliceCap(issues),
        duplicates: sliceCap(duplicates),
        duplicateDetails: sliceCap(duplicateDetails),
        conflicts: sliceCap(conflicts),
        stateEvolutions: sliceCap(stateEvolutions),
        openThreads: sliceCap(open.sort((a, b) => b.importance - a.importance || a.floor - b.floor)),
        currentStates: tailCap([...currentStatesMap.values()]),
        note: '疑似问题仅供作者核查，未自动删除或改写原始记忆。'
    };
}
