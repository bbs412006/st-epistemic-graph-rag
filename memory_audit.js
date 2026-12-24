import { projectThreads } from './narrative_threads.js';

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
    const threadFacts = [];

    const cmpChrono = typeof graph?._compareStateChronology === 'function'
        ? (a, b) => graph._compareStateChronology(a, b)
        : (a, b) => (a.messageId - b.messageId) || ((a.orderIndex || 0) - (b.orderIndex || 0)) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

    const facts = [...graph.facts.values()].sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex || 0) - (b.orderIndex || 0)) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    const add = (kind, factId, detail) => issues.push({ kind, factId, detail });
    const isSourceDeleted = (fact) => {
        if (!fact) return false;
        const ev = graph.events.get(fact.eventId);
        return Boolean(fact.sourceDeleted || ev?.sourceDeleted || ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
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
    const canonicalStateKey = (state,floor) => {
        if (typeof graph?._normalizeStateKey === 'function') return graph._normalizeStateKey(state,floor);
        const rawEnt = String(state?.entity || '').trim();
        const rawField = String(state?.field || '').trim();
        if (!rawEnt || !rawField) return '';
        const canonEnt = typeof graph?.resolveNpcId === 'function' ? (graph.resolveNpcId(rawEnt) || rawEnt) : rawEnt;
        return `${canonEnt.toLowerCase()}::${rawField.toLowerCase()}`;
    };

    // Older graphs may hold identical copies from several extraction paths.
    // Prefer the direct raw receipt over its summary or single-person copy,
    // otherwise resolving a duplicate re-opens the original floor as a gap.
    const clean = f => String(f.content || '').trim().replace(/\s+/g, ' ');
    const storyTime = (f, event) => {
        const time = String(f.timestamp || event.timestamp || '').trim();
        return /^第\d+楼$/.test(time) ? '' : time;
    };
    const duplicateKey = (f, event, source) => JSON.stringify([f.messageId, clean(f),
        Boolean(f.isSecret), Boolean(f.subtle), f.requiresAbilities || [], source?.refs,
        source?.swipe ?? event.swipe ?? 0, event.floorStamp, event.userStamp, event.userSwipe,
        event.segmentIndex, event.location || '', storyTime(f, event)]);
    const rank = f => {
        const event = graph.events.get(f.eventId);
        return event?.npcRepair ? 2 : event?.backfill?.book ? 1 : 0;
    };
    // The duplicates list has a merge button. Reports with different grants,
    // or only a partial evidence match, belong in the read-only issues list.
    const canSuggestMerge = (a, b) => {
        if (a.manual && b.manual) return true; // Author-created pairs have their own explicit merge workflow.
        if (a.manual || b.manual || [a, b].some(f => f.authorRevoked?.length || f.state || f.narrative ||
            f.supersedesFactId || f.supersededBy || f.inferenceTarget || f.authorOriginalContent)) return false;
        for (const edges of graph.knowledgeEdges.values()) {
            const left = edges.get(a.id), right = edges.get(b.id);
            if (!left && !right) continue;
            if (!left || !right || !['ACTOR', 'WITNESS'].includes(left.sourceType) ||
                left.sourceType !== right.sourceType || left.learnedAtMsg !== right.learnedAtMsg ||
                left.confidence !== right.confidence || left.sourceNpc !== right.sourceNpc ||
                [left, right].some(e => e.forgotten || e.history?.length || e.distortedContent || e.conflictRumor || e.basisFactIds?.length ||
                    e.noticedCue || e.manual || e.confidence === 0)) return false;
        }
        return true;
    };
    // Legacy realtime rows store a floorStamp, while raw extractions and
    // summaries store refs. Compare a stamped original to its containing
    // summary, never two summaries merely sharing an unrelated row.
    const originals = new Map();
    const evidenceKey = (f, floor, stamp) => JSON.stringify([clean(f), floor, stamp]);
    const refsOf = (event, source) => Array.isArray(source?.refs) ? source.refs :
        (event.floorStamp ? [[event.messageId, event.floorStamp]] : []);
    for (const f of facts) {
        const event = graph.events.get(f.eventId);
        if (!event || isSourceDeleted(f) || !clean(f) || !Number.isInteger(f.messageId)) continue;
        const source = event.backfill || event.npcRepair;
        const key = duplicateKey(f, event, source);
        const prior = signatures.get(key);
        if (!prior || rank(f) < rank(prior)) signatures.set(key, f);
    }
    for (const f of signatures.values()) {
        const event = graph.events.get(f.eventId);
        const source = event.backfill || event.npcRepair;
        const refs = refsOf(event, source);
        if (refs.length !== 1 || refs[0]?.[0] !== f.messageId || !refs[0][1] ||
            source?.book || source?.sourceKind === 'summary') continue;
        const proof = evidenceKey(f, f.messageId, refs[0][1]);
        if (!originals.has(proof)) originals.set(proof, f);
    }
    const findOverlap = (fact, event, source) => {
        for (const ref of refsOf(event, source)) {
            if (!Array.isArray(ref) || !ref[1]) continue;
            if (fact.messageId !== event.messageId && ref[0] !== fact.messageId) continue;
            const other = originals.get(evidenceKey(fact, ref[0], ref[1]));
            if (!other || other === fact) continue;
            const origin = graph.events.get(other.eventId);
            // A Continue can repeat the same action in a later scene of one row.
            if (event.segmentIndex !== origin.segmentIndex) continue;
            if (event.location && origin.location && event.location !== origin.location) continue;
            const time = storyTime(fact, event), otherTime = storyTime(other, origin);
            if (time && otherTime && time !== otherTime) continue;
            const swipe = source?.swipe ?? event.swipe;
            const otherSwipe = origin.backfill?.swipe ?? origin.npcRepair?.swipe ?? origin.swipe;
            if (swipe != null && otherSwipe != null && swipe !== otherSwipe) continue;
            if (event.userStamp && origin.userStamp && event.userStamp !== origin.userStamp) continue;
            if (event.userSwipe != null && origin.userSwipe != null && event.userSwipe !== origin.userSwipe) continue;
            return other;
        }
    };
    let sourceDeletedFacts = 0;
    for (const f of facts) {
        const ev = graph.events.get(f.eventId);
        if (isSourceDeleted(f)) {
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
        const cleanContent = clean(f);
        const source = ev?.backfill || ev?.npcRepair;
        const keep = ev && signatures.get(duplicateKey(f, ev, source));
        if (keep && keep !== f && canSuggestMerge(keep, f)) {
            duplicates.push([keep.id, f.id]);
            duplicateDetails.push({
                keepId: keep.id,
                dropId: f.id,
                floor: f.messageId,
                content: cleanContent,
                isSecret: Boolean(f.isSecret)
            });
        } else if (keep) {
            const related = keep !== f ? keep : findOverlap(f, ev, source);
            if (related) add('suspected_duplicate', f.id,
                `第${f.messageId}楼「${cleanContent.slice(0, 60)}」与第${related.messageId}楼的 ${related.shortId || related.id} 正文相同，请核对来源和知情人。`);
        }
        if (f.narrative && ev) threadFacts.push({fact:f});
        if (f.state) {
            const stKey = canonicalStateKey(f.state,f.messageId);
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
    const {heads} = projectThreads(graph, threadFacts);
    const open = [...heads.values()].filter(t => t.status !== 'resolved' &&
        !isEffectivelySuperseded(graph.facts.get(t.factId)));
    return {
        totals: {
            facts: facts.length,
            activeFacts,
            sourceDeletedFacts,
            issues: issues.length,
            duplicates: duplicates.length,
            suspectedDuplicates: issues.filter(issue => issue.kind === 'suspected_duplicate').length,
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
