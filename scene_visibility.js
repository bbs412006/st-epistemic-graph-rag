// Scene membership and original text visibility.
import { floorStamp } from './floor_source.js';
import { getReadIndex } from './graph_read_index.js';
import { splitBalancedSentences } from './graph_primitives.js';
import { DEFAULT_PERSPECTIVE_TEMPLATE, interpolatePromptTemplate, resolveCustomPrompt } from './prompt_registry.js';


export function perspectiveFor(graph, npcId, customPrompts = null) {
    const resolved = graph.resolveNpcId(npcId);
    const abilities = graph.npcs.get(resolved)?.abilities || [];
    const template = resolveCustomPrompt(customPrompts, 'perspectiveGuard', DEFAULT_PERSPECTIVE_TEMPLATE);
    return interpolatePromptTemplate(template, {
        npcName: resolved,
        abilities: abilities.join('、') || '暂无'
    });
}

// History is a shared channel. Intersect grants on the same fact, never on
// the text or on the union of what the individual characters can recall.
export function sceneFloorVisibility(graph, floor, audience, row) {
    const members = [...new Set(audience || [])];
    const present = graph.messagePresence.get(floor);
    const absent = present?.size && members.some(id => !present.has(id));
    const lines = [];
    if (!members.length || !row || !Number.isInteger(floor) || absent) return { restricted: true, lines };
    let restricted = false, stamp;
    for (const id of graph.factsByFloor.get(floor) || []) {
        const fact = graph.facts.get(id);
        if (fact?.isEpisode) continue;
        const event = graph.events.get(fact?.eventId);
        if (!event || fact.messageId !== floor || event.npcRepair || graph.isEventSourceDeleted(event) ||
            fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length ||
            !members.every(npc => {
                const edge = graph._evidenceAt(npc, id);
                return edge && edge.learnedAtMsg <= floor && !edge.distortedContent && !edge.conflictRumor &&
                    ['WITNESS', 'ACTOR'].includes(edge.sourceType);
            })) {
            restricted = true;
            continue;
        }
        // Older imports with no stamp cannot authorize a regenerated summary.
        if (!event.floorStamp || event.floorStamp !== (stamp ??= floorStamp(row))) {
            if (event.floorStamp || event.backfill) restricted = true;
            continue;
        }
        const line = fact.content.replace(/[<>\r\n]/g, ' ').trim();
        if (line) lines.push(line);
    }
    return { restricted, lines: [...new Set(lines)] };
}

/**
 * 查询某楼层对指定角色的受限/可见信息（供出站三红附属块收口与楼层徽标使用，O(本楼事实数)）。
 */
export function getFloorVisibilityForNpc(graph, floor, npcId) {
    const resolved = graph.resolveNpcId(npcId);
    const present = graph.messagePresence.get(floor);
    const isAbsent = Boolean(present?.size && !present.has(resolved));
    const isSoloOwnFloor = Boolean(present && present.size === 1 && present.has(resolved));
    let isRestricted = false;
    const visibleLines = [];
    const floorFactIds = graph.factsByFloor?.get(floor);
    if (floorFactIds && floorFactIds.size) {
        for (const fid of floorFactIds) {
            const fact = graph.facts.get(fid);
            if (!fact || fact.isEpisode || fact.messageId !== floor) continue;
            if (graph.events.get(fact.eventId)?.npcRepair) continue;
            if (graph.isFactSourceDeleted(fact)) continue;
            const edge = graph._evidenceAt(resolved, fact.id);
            const sensitive = Boolean(fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget || edge?.distortedContent);
            if (!edge || edge.learnedAtMsg > floor || edge.distortedContent || !['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                if (sensitive || !edge) isRestricted = true;
            }
            if (edge && edge.learnedAtMsg <= floor) {
                const source = { INFERRED: '推测', HEARSAY: '听说', RUMOR_FALSE: '传闻' }[edge.sourceType] || '当时所见所做';
                visibleLines.push(`${source}：${edge.distortedContent || fact.content}`);
            }
        }
    }
    const npc = graph.npcs.get(resolved);
    const npcNames = npc ? [npc.id, npc.name, ...(npc.aliases || [])].filter(Boolean) : [resolved].filter(Boolean);
    return { resolvedNpc: resolved, npcNames, isAbsent, isRestricted, isSoloOwnFloor, visibleLines };
}

/**
 * 保序单调游标对齐楼层下标（免疫 TRANS-AM is_system 归档偏移与同分钟 send_date 冲突）
 */
export function sourceFloors(graph, chat, original = []) {
    if (!Array.isArray(chat)) return [];
    const chatHasSystem = chat.some(r => r?.is_system);
    const candidates = [];
    for (let idx = 0; idx < original.length; idx++) {
        const orig = original[idx];
        if (!orig) continue;
        if (!chatHasSystem && orig.is_system) continue;
        candidates.push({ orig, origIdx: idx, used: false });
    }

    const dateQueues = new Map();
    for (let k = 0; k < candidates.length; k++) {
        const cand = candidates[k];
        const sd = cand.orig?.send_date;
        if (sd != null) {
            if (!dateQueues.has(sd)) dateQueues.set(sd, []);
            dateQueues.get(sd).push({ cand, candIdx: k });
        }
    }

    let cursor = 0;
    return chat.map((row, i) => {
        if (!row) return undefined;
        if (Number.isInteger(row.mes_id)) {
            const pos = candidates.findIndex((c, k) => k >= cursor && c.origIdx === row.mes_id);
            if (pos >= 0) {
                candidates[pos].used = true;
                cursor = pos + 1;
            }
            return row.mes_id;
        }
        if (!original.length) {
            return Number.isInteger(row.index) ? row.index : i;
        }

        // 1. 直接引用或 .extra 嵌套引用匹配
        for (let k = cursor; k < candidates.length; k++) {
            const cand = candidates[k];
            if (cand.used) continue;
            const refMatch = row === cand.orig;
            const extraMatch = Boolean(row.extra && cand.orig.extra && row.extra === cand.orig.extra &&
                Boolean(row.is_user) === Boolean(cand.orig.is_user));
            if (refMatch || extraMatch) {
                cand.used = true;
                cursor = k + 1;
                return cand.origIdx;
            }
        }

        // 2. 同分钟 send_date 队列匹配
        if (row.send_date != null && dateQueues.has(row.send_date)) {
            const q = dateQueues.get(row.send_date);
            const matchItem = q.find(item =>
                !item.cand.used &&
                item.candIdx >= cursor &&
                Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
            ) || q.find(item =>
                !item.cand.used &&
                Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
            );
            if (matchItem) {
                matchItem.cand.used = true;
                if (matchItem.candIdx >= cursor) cursor = matchItem.candIdx + 1;
                return matchItem.cand.origIdx;
            }
        }

        // 3. 从 cursor 向后找 (is_user, name) + floorStamp 匹配
        for (let k = cursor; k < candidates.length; k++) {
            const cand = candidates[k];
            if (cand.used) continue;
            if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                (!row.name || !cand.orig.name || cand.orig.name === row.name) &&
                floorStamp(row) === floorStamp(cand.orig)) {
                cand.used = true;
                cursor = k + 1;
                return cand.origIdx;
            }
        }
        for (let k = cursor; k < candidates.length; k++) {
            const cand = candidates[k];
            if (cand.used) continue;
            if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                (!row.name || !cand.orig.name || cand.orig.name === row.name)) {
                cand.used = true;
                cursor = k + 1;
                return cand.origIdx;
            }
        }

        // 4. 保序对应位置兜底
        if (cursor < candidates.length) {
            const cand = candidates[cursor++];
            cand.used = true;
            return cand.origIdx;
        }
        return Number.isInteger(row.index) ? row.index : i;
    });
}

export function effectivePresenceForFloor(graph, floorIdx, chat = [], floors = [], chatPos = -1) {
    if (Number.isInteger(floorIdx)) {
        const direct = graph.messagePresence.get(floorIdx);
        if (direct?.size) return direct;
    }
    const idx = chatPos >= 0 ? chatPos : floors.indexOf(floorIdx);
    if (idx >= 0 && chat[idx]?.is_user) {
        if (idx === chat.length - 1) return null;
        for (let j = idx + 1; j < chat.length; j++) {
            if (chat[j]?.is_system || chat[j]?.is_user) continue;
            const nextFloor = floors[j];
            if (!Number.isInteger(nextFloor)) continue;
            for (const ev of getReadIndex(graph).getEventsAtFloor(nextFloor)) {
                if (Array.isArray(ev.userMsgPresent) && ev.userMsgPresent.length) {
                    return new Set(ev.userMsgPresent.map(p => graph.resolveNpcId(p)));
                }
            }
            const nextPres = graph.messagePresence.get(nextFloor);
            if (nextPres?.size) return nextPres;
            break;
        }
        for (let j = idx - 1; j >= 0; j--) {
            if (chat[j]?.is_system || chat[j]?.is_user) continue;
            const prevFloor = floors[j];
            if (!Number.isInteger(prevFloor)) continue;
            const prevPres = graph.messagePresence.get(prevFloor);
            if (prevPres?.size) return prevPres;
            break;
        }
    }
    return null;
}

export function restrictSceneDetails(graph, chat, npcId, optionsOrOriginal = [], floorsArg) {
    let originalChat = [];
    let floors;
    let recentWindowSize = 0;
    let isolationMode = 'strict';
    let steppedWindow = false;
    let windowStartOverride = null;
    if (Array.isArray(optionsOrOriginal)) {
        originalChat = optionsOrOriginal;
        floors = floorsArg ?? graph.sourceFloors(chat, originalChat);
    } else if (optionsOrOriginal && typeof optionsOrOriginal === 'object') {
        originalChat = optionsOrOriginal.originalChat || [];
        recentWindowSize = optionsOrOriginal.recentWindowSize ?? 0;
        isolationMode = optionsOrOriginal.isolationMode || 'strict';
        steppedWindow = Boolean(optionsOrOriginal.steppedWindow);
        if (Number.isInteger(optionsOrOriginal.windowStart) && optionsOrOriginal.windowStart >= 0) {
            windowStartOverride = optionsOrOriginal.windowStart;
        }
        floors = optionsOrOriginal.floors ?? floorsArg ?? graph.sourceFloors(chat, originalChat);
    } else {
        floors = floorsArg ?? graph.sourceFloors(chat, originalChat);
    }

    const resolvedNpc = graph.resolveNpcId(npcId);
    const edges = graph.knowledgeEdges.get(resolvedNpc);
    const restricted = new Set();
    const unauthorizedByFloor = new Map();

    for (const fact of graph.facts.values()) {
        if (fact.isEpisode) continue;
        if (graph.events.get(fact.eventId)?.npcRepair) continue; // personal repair must not change global masking
        if (graph.isFactSourceDeleted(fact)) continue;
        const stored = edges?.get(fact.id);
        const edge = graph._evidenceAt(resolvedNpc, fact.id);
        if (!(stored && !edge) && !fact.authorRevoked?.includes(resolvedNpc) && !fact.isSecret && !fact.subtle && !fact.requiresAbilities?.length && !fact.inferenceTarget && !edge?.distortedContent) continue;
        if (!edge || edge.learnedAtMsg > fact.messageId || edge.distortedContent ||
            !['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
            restricted.add(fact.messageId);
            if (!unauthorizedByFloor.has(fact.messageId)) unauthorizedByFloor.set(fact.messageId, []);
            unauthorizedByFloor.get(fact.messageId).push(fact);
        }
    }
    if (!restricted.size && !graph.coveredFloors.size) return;

    const visible = new Map();
    for (const fact of graph.facts.values()) {
        if (fact.isEpisode) continue;
        if (graph.isFactSourceDeleted(fact)) continue;
        const edge = graph._evidenceAt(resolvedNpc, fact.id);
        if ((!restricted.has(fact.messageId) && !graph.coveredFloors.has(fact.messageId)) ||
            !edge || edge.learnedAtMsg > fact.messageId) continue;
        const lines = visible.get(fact.messageId) || [];
        const source = { INFERRED: '推测', HEARSAY: '听说', RUMOR_FALSE: '传闻' }[edge.sourceType] || '当时所见所做';
        lines.push(source + '：' + (edge.distortedContent || fact.content));
        visible.set(fact.messageId, lines);
    }

    const rawWindowStart = recentWindowSize > 0 ? Math.max(0, chat.length - recentWindowSize) : 0;
    const windowStart = windowStartOverride !== null
        ? windowStartOverride
        : (steppedWindow ? Math.floor(rawWindowStart / 6) * 6 : rawWindowStart);

    for (const [i, m] of chat.entries()) {
        if (!m || m.is_system || m.is_user) continue;
        if (isolationMode === 'cache_friendly' && recentWindowSize > 0 && i >= windowStart) continue;

        const floor = floors[i];
        if (optionsOrOriginal?.recentNarrativeFloors?.has(floor)) continue;
        const covered = graph.isCoveredFloor(floor, m, originalChat);
        const hasRestricted = !m.is_user && restricted.has(floor);

        if (covered && recentWindowSize > 0 && i >= windowStart && !hasRestricted && visible.has(floor)) {
            continue;
        }

        if (covered || hasRestricted) {
            const unauthFacts = unauthorizedByFloor.get(floor) || [];
            if (hasRestricted && !covered && unauthFacts.length && typeof m.mes === 'string') {
                const sentences = splitBalancedSentences(m.mes);
                let anyMatched = false;
                const maskedSentences = sentences.map(sent => {
                    let hit = false;
                    for (const uf of unauthFacts) {
                        if (uf.anchor && sent.includes(uf.anchor)) {
                            hit = true;
                            break;
                        }
                        const terms = [...(uf.entities || []), ...(uf.keywords || [])];
                        for (const t of terms) {
                            if (typeof t === 'string' && t.trim().length >= 2 && t.trim() !== resolvedNpc && sent.includes(t.trim())) {
                                hit = true;
                                break;
                            }
                        }
                        if (hit) break;
                    }
                    if (hit) {
                        anyMatched = true;
                        return '【未察觉细节】';
                    }
                    return sent;
                });

                if (anyMatched) {
                    chat[i] = { ...m, mes: maskedSentences.join('') };
                    continue;
                }
            }
            chat[i] = { ...m, mes: (visible.get(floor) || ['【本角色未注意到该段细节】']).join('\n') };
        }
    }
}

export function sanitizeChatHistoryForNpc(graph, chatArray, activeNpc, recentWindowSize = 16, options = {}) {
    if (!Array.isArray(chatArray)) return [];
    const resolvedNpc = graph.resolveNpcId(activeNpc);
    const {
        originalChat = chatArray,
        steppedWindow = false,
        isolationMode = 'strict'
    } = options;
    const projected = chatArray.slice();
    const floors = graph.sourceFloors(chatArray, originalChat);
    graph.restrictSceneDetails(projected, resolvedNpc, {
        originalChat,
        floors,
        recentWindowSize,
        isolationMode,
        steppedWindow
    });
    const rawCutoff = Math.max(0, projected.length - recentWindowSize);
    const cutoff = steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
    return projected.flatMap((msg, i) => {
        const floor = floors[i];
        if (graph.isCoveredFloor(floor, msg, originalChat) && i < cutoff) return [];
        if (isolationMode === 'cache_friendly' && i >= cutoff) return [msg];
        const present = graph.effectivePresenceForFloor(floor, chatArray, floors, i);
        if (present?.size && !present.has(resolvedNpc) && !(msg.is_user && i === projected.length - 1)) {
            return [{ ...msg, mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` }];
        }
        return [msg];
    });
}
