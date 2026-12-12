/**
 * v1.0 Phase 3：千楼角色主观阶段结晶（Per-NPC Subjective Chapter Consolidation）
 *
 * 铁律（硬知情边界）：
 * 1. 任何阶段结晶的输入只能取自 `graph.knowledgeEdges.get(resolvedNpc)` 中该角色本人可见的事实边；
 * 2. 若某条认知边带有 `edge.distortedContent`，结晶文本只能使用失真/局部视角文本，绝不读取客观真相；
 * 3. 任何未获知事实、他人秘密、已删除/已失效来源绝不可进入该角色的结晶摘要。
 */

const wordSeg = new Intl.Segmenter('zh', { granularity: 'word' });

function sanitizeChapterText(val, maxLen = 280) {
    if (typeof val !== 'string') return '';
    return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function fnv1aHex(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildChapterId(npcId, startFloor, endFloor, factIds = []) {
    const sortedIds = [...new Set((Array.isArray(factIds) ? factIds : []).map(x => String(x || '').trim()).filter(Boolean))].sort();
    const digest = fnv1aHex(sortedIds.join('\u0000'));
    return `chap_${npcId}_${startFloor}_${endFloor}_${digest}`;
}

function tokenizeSimple(text) {
    const out = new Set();
    const s = String(text || '').toLowerCase();
    if (!s) return out;
    for (const part of wordSeg.segment(s)) {
        if (!part.isWordLike) continue;
        const w = part.segment.trim();
        if (w.length >= 2) out.add(w);
    }
    return out;
}

/**
 * 严格基于单角色可见子图规划待结晶的阶段块。
 * - 自动保留最近 `keepRecentFloors` 楼作为鲜活原子记忆，不参与旧阶段压缩；
 * - 跳过已被现有有效章节覆盖的事实；
 * - 按楼层顺序切分，每章包含 `minFactsPerChapter` ~ `maxFactsPerChapter` 条可见事实。
 */
export function planNpcChapterCandidates(graph, npcId, {
    minFactsPerChapter = 20,
    maxFactsPerChapter = 36,
    keepRecentFloors = 30,
    maxFloorSpan = 180,
    currentFloor = null
} = {}) {
    if (!graph || !npcId) return [];
    const resolved = graph.resolveNpcId ? graph.resolveNpcId(npcId) : npcId;
    const npc = graph.npcs?.get(resolved);
    const edges = graph.knowledgeEdges?.get(resolved);
    if (!npc || !edges || !edges.size) return [];

    // 计算当前已知最大楼层，确定保留鲜活原文边界
    let maxKnownFloor = Number.isInteger(currentFloor) ? currentFloor : 0;
    if (!Number.isInteger(currentFloor)) {
        for (const fact of graph.facts.values()) {
            if (Number.isInteger(fact?.messageId) && fact.messageId > maxKnownFloor) {
                maxKnownFloor = fact.messageId;
            }
        }
    }
    const cutoffFloor = Math.max(-1, maxKnownFloor - Math.max(0, Number(keepRecentFloors) || 0));

    // 收集已被有效章节覆盖的 factId 与楼层区间
    const existingChapters = Array.isArray(npc.chapters) ? npc.chapters : [];
    const coveredFactIds = new Set();
    for (const ch of existingChapters) {
        if (Array.isArray(ch?.factIds)) {
            for (const fid of ch.factIds) coveredFactIds.add(fid);
        }
    }

    const visibleItems = [];
    for (const [factId, edge] of edges) {
        if (coveredFactIds.has(factId)) continue;
        const fact = graph.facts.get(factId);
        if (!fact) continue;
        if (typeof graph.isFactSourceDeleted === 'function' && graph.isFactSourceDeleted(fact)) continue;
        const floor = Number.isInteger(fact.messageId) ? fact.messageId : 0;
        if (floor > cutoffFloor) continue;
        const visibleText = sanitizeChapterText(edge.distortedContent || fact.content, 200);
        if (!visibleText) continue;
        visibleItems.push({
            factId: fact.id,
            shortId: fact.shortId || fact.id,
            floor,
            orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
            learnedAtMsg: Number.isInteger(edge.learnedAtMsg) ? edge.learnedAtMsg : floor,
            storyTime: typeof graph.normalizeStoryTime === 'function'
                ? graph.normalizeStoryTime(fact.timestamp)
                : (typeof fact.timestamp === 'string' ? fact.timestamp : ''),
            sourceType: edge.sourceType || 'WITNESS',
            sourceNpc: edge.sourceNpc || null,
            distorted: Boolean(edge.distortedContent),
            isSecret: Boolean(fact.isSecret),
            visibleText
        });
    }

    visibleItems.sort((a, b) =>
        (a.floor - b.floor) ||
        (a.orderIndex - b.orderIndex) ||
        String(a.factId).localeCompare(String(b.factId))
    );

    const minSize = Math.max(4, Number(minFactsPerChapter) || 20);
    const maxSize = Math.max(minSize, Number(maxFactsPerChapter) || 36);
    if (visibleItems.length < minSize) return [];

    const chunks = [];
    let cur = [];
    for (const item of visibleItems) {
        if (cur.length > 0) {
            const span = item.floor - cur[0].floor;
            if (cur.length >= maxSize || (cur.length >= minSize && span >= maxFloorSpan)) {
                chunks.push(cur);
                cur = [];
            }
        }
        cur.push(item);
    }
    if (cur.length >= minSize) {
        chunks.push(cur);
    }

    return chunks.map((items) => {
        const startFloor = items[0].floor;
        const endFloor = items[items.length - 1].floor;
        const maxLearnedAtMsg = items.reduce((m, it) => Math.max(m, Number.isInteger(it.learnedAtMsg) ? it.learnedAtMsg : it.floor), endFloor);
        const times = items.map(it => it.storyTime).filter(Boolean);
        const factIds = items.map(it => it.factId);
        return {
            id: buildChapterId(resolved, startFloor, endFloor, factIds),
            npcId: resolved,
            floorRange: [startFloor, endFloor],
            maxLearnedAtMsg,
            storyTimeRange: times.length ? [times[0], times[times.length - 1]] : [],
            factIds,
            items
        };
    });
}

/**
 * 零 API 成本本地启发式阶段结晶（严格仅拼接当前角色可见事实文本，绝不引入任何外部信息）。
 */
export function heuristicConsolidateChapter(npcId, candidate) {
    const items = Array.isArray(candidate?.items) ? candidate.items : [];
    const [startFloor = 0, endFloor = 0] = Array.isArray(candidate?.floorRange) ? candidate.floorRange : [0, 0];
    if (!items.length) return null;

    // 优先挑选高价值锚点：最早 1 条 + 秘密/亲历/失真代表 + 最新 1 条
    const scored = items.map((it, idx) => {
        let w = 1;
        if (idx === 0 || idx === items.length - 1) w += 2.2;
        if (it.isSecret) w += 1.6;
        if (it.sourceType === 'ACTOR') w += 1.1;
        if (it.distorted) w += 1.2;
        return { it, idx, w };
    });
    scored.sort((a, b) => (b.w - a.w) || (a.idx - b.idx));

    const picked = [];
    const seenText = new Set();
    let totalLen = 0;
    for (const { it, idx } of scored) {
        const norm = it.visibleText.replace(/[。！!？?；;，,\s]+/g, '');
        if (!norm || seenText.has(norm)) continue;
        const seg = it.visibleText.slice(0, 56);
        if (picked.length >= 6 || (picked.length >= 3 && totalLen + seg.length > 210)) break;
        seenText.add(norm);
        picked.push({ idx, seg });
        totalLen += seg.length + 2;
    }
    picked.sort((a, b) => a.idx - b.idx);

    const timeSpan = Array.isArray(candidate.storyTimeRange) && candidate.storyTimeRange.length
        ? (candidate.storyTimeRange[0] === candidate.storyTimeRange[1]
            ? candidate.storyTimeRange[0]
            : `${candidate.storyTimeRange[0]}~${candidate.storyTimeRange[1]}`)
        : `第${startFloor}-${endFloor}楼`;

    const title = sanitizeChapterText(`${timeSpan}（#${startFloor}-${endFloor}楼）`, 44);
    const summary = sanitizeChapterText(
        `${picked.map(p => p.seg.replace(/[。；;]+$/, '')).join('；')}。（共凝聚 ${items.length} 条主观记忆）`,
        260
    );

    return {
        id: candidate.id,
        floorRange: [startFloor, endFloor],
        maxLearnedAtMsg: Number.isInteger(candidate?.maxLearnedAtMsg) ? candidate.maxLearnedAtMsg : endFloor,
        storyTimeRange: candidate.storyTimeRange || [],
        title,
        summary,
        factIds: items.map(it => it.factId),
        source: 'heuristic'
    };
}

export function buildChapterConsolidationMessages(npcId, candidate) {
    const [startFloor = 0, endFloor = 0] = Array.isArray(candidate?.floorRange) ? candidate.floorRange : [0, 0];
    const items = Array.isArray(candidate?.items) ? candidate.items : [];
    const sys = [
        `你是角色主观记忆结晶器。请仅从「${npcId}」本人的主观认知视角，把下方提供的 #${startFloor}-${endFloor} 楼已知事实压缩为一段精炼的阶段记忆概要。`,
        '硬性铁律：',
        '1. 只能使用下方列出的事实内容，严禁补充、推测或揭露该角色未获知的真相。',
        '2. 若某条事实标注为「失真/传闻」，必须原样保留该角色当时的误解或听闻认知，绝不能用上帝视角纠偏。',
        '3. 输出精炼中文：title 不超过 20 字，summary 不超过 180 字，按事件先后串联关键转折与未决线索。',
        '4. 仅输出一个纯 JSON 对象，不要代码块或额外解释：{"title":"","summary":""}'
    ].join('\n');

    const lines = items.map((it, i) => {
        const tag = it.distorted ? '失真传闻' : (it.sourceType === 'ACTOR' ? '亲历' : (it.sourceType === 'HEARSAY' ? '听闻' : '目击'));
        return `${i + 1}. [#${it.floor}楼${it.storyTime ? ` ${it.storyTime}` : ''} | ${tag}] ${it.visibleText}`;
    }).join('\n');

    return [
        { role: 'system', content: sys },
        { role: 'user', content: `目标角色：${npcId}\n楼层区间：#${startFloor}-${endFloor}楼（共 ${items.length} 条可见记忆）\n\n${lines}` }
    ];
}

export function parseChapterConsolidationResponse(rawText, candidate) {
    const s = String(rawText || '').trim();
    if (!s) return null;
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1].trim() : s;
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    let parsed = null;
    try {
        parsed = JSON.parse(body.slice(start, end + 1));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const summary = sanitizeChapterText(parsed.summary, 260);
    if (!summary || summary.length < 6) return null;
    const [startFloor = 0, endFloor = 0] = Array.isArray(candidate?.floorRange) ? candidate.floorRange : [0, 0];
    const title = sanitizeChapterText(parsed.title, 44) || `第${startFloor}-${endFloor}楼阶段记忆`;
    return {
        id: candidate.id,
        floorRange: [startFloor, endFloor],
        maxLearnedAtMsg: Number.isInteger(candidate?.maxLearnedAtMsg) ? candidate.maxLearnedAtMsg : endFloor,
        storyTimeRange: candidate.storyTimeRange || [],
        title,
        summary,
        factIds: Array.isArray(candidate?.factIds) ? [...candidate.factIds] : [],
        source: 'llm'
    };
}

/**
 * 按当前查询与时间边界，从某角色的 `npc.chapters` 中选出最相关的 1–2 个阶段结晶。
 * 铁律：既校验事件楼层区间 `floorRange[1] <= currentMsgId`，也严格校验 `maxLearnedAtMsg <= currentMsgId`
 * 及（若提供 `graph` 与 `npcId`）每条贡献事实的实时认知边 `edge.learnedAtMsg <= currentMsgId`，防止提前泄露后期才听闻的旧事。
 */
export function selectRelevantNpcChapters(chapters, {
    queryText = '',
    currentMsgId = Infinity,
    maxChapters = 2,
    graph = null,
    npcId = ''
} = {}) {
    if (!Array.isArray(chapters) || !chapters.length) return [];
    const maxMsg = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    const npcEdges = graph && npcId ? graph.knowledgeEdges?.get(npcId) : null;
    const eligible = chapters.filter(ch => {
        if (!ch || typeof ch.summary !== 'string' || !ch.summary.trim()) return false;
        if (!Array.isArray(ch.floorRange) || (Number(ch.floorRange[1]) || 0) > maxMsg) return false;
        const maxLearned = Number.isInteger(ch.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : (Number(ch.floorRange[1]) || 0);
        if (maxLearned > maxMsg) return false;
        if (npcEdges && Array.isArray(ch.factIds) && ch.factIds.length > 0) {
            for (const fid of ch.factIds) {
                const fact = graph.facts?.get(fid);
                if (!fact || (typeof graph.isFactSourceDeleted === 'function' && graph.isFactSourceDeleted(fact))) return false;
                const edge = npcEdges.get(fid);
                if (!edge) return false;
                const learnedAt = Number.isFinite(edge.learnedAtMsg) ? edge.learnedAtMsg : (Number(fact.messageId) || 0);
                if (learnedAt > maxMsg) return false;
            }
        }
        return true;
    });
    if (!eligible.length) return [];

    const qTerms = tokenizeSimple(queryText);
    const scored = eligible.map((ch, idx) => {
        let overlap = 0;
        if (qTerms.size > 0) {
            const cTerms = tokenizeSimple(`${ch.title || ''} ${ch.summary || ''}`);
            for (const t of qTerms) {
                if (cTerms.has(t)) overlap++;
            }
        }
        const recencyTie = (Number(ch.floorRange[1]) || 0) / (maxMsg === Infinity ? 100000 : Math.max(1, maxMsg));
        return { ch, overlap, score: overlap * 2 + recencyTie * 0.25, idx };
    });

    scored.sort((a, b) => (b.score - a.score) || ((b.ch.floorRange[1] || 0) - (a.ch.floorRange[1] || 0)));
    const picked = scored.slice(0, Math.max(1, Number(maxChapters) || 2)).map(x => x.ch);
    // 最终按时间先后升序排列，与原子记忆保持一致
    picked.sort((a, b) => (a.floorRange[0] - b.floorRange[0]) || (a.floorRange[1] - b.floorRange[1]));
    return picked;
}
