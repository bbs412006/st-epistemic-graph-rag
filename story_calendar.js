// Time anchor and relative chronology.
import { extractTimeAnchorFromOpeningText, normalizeStoryTime } from './graph_primitives.js';


export function ensureBaselineTimeAnchor(graph, rawChat = [], presetCalendar = false) {
    if (graph.timeAnchor?.baseLabel) return graph.timeAnchor;
    // 等正文建立时间，不从开场的回忆、天气或用户输入推定另一条时间线。
    if (presetCalendar) {
        graph.timeAnchor ??= { baseLabel: '', baseFloor: 0, currentLabel: '', currentFloor: 0, autoCreated: true };
        return graph.timeAnchor;
    }
    if (Array.isArray(rawChat)) {
        for (const idx of [0, 1]) {
            const row = rawChat[idx];
            const text = typeof row?.mes === 'string' ? row.mes : '';
            const extracted = extractTimeAnchorFromOpeningText(text);
            if (extracted) {
                graph.timeAnchor = {
                    baseLabel: extracted,
                    baseFloor: idx,
                    currentLabel: extracted,
                    currentFloor: idx,
                    autoCreated: false
                };
                return graph.timeAnchor;
            }
        }
    }
    const firstFloor = Array.isArray(rawChat) && rawChat.length > 0 && !rawChat[0] && rawChat[1] ? 1 : 0;
    graph.timeAnchor = {
        baseLabel: '第1天·初始',
        baseFloor: firstFloor,
        currentLabel: '第1天·初始',
        currentFloor: firstFloor,
        autoCreated: true
    };
    return graph.timeAnchor;
}

export function calendarAt(graph, floor = Infinity, presetCalendar = true) {
    const anchor = graph.timeAnchor;
    if (!anchor) return '';
    if (anchor.currentFloor <= floor) return normalizeStoryTime(anchor.currentLabel, presetCalendar);
    // 重抽时只用保留下来的上一场景判断约定是否到期。
    let latest = -1, time = '';
    for (const event of graph.events.values()) {
        if (event.messageId < latest || event.messageId > floor || event.npcRepair || graph.isEventSourceDeleted(event)) continue;
        const label = normalizeStoryTime(event.timestamp, presetCalendar);
        if (label) {
            latest = event.messageId;
            time = label;
        }
    }
    return time;
}

export function recomputeCurrentStoryTime(graph) {
    if (!graph.timeAnchor) return null;
    const timedItems = [];
    for (const ev of graph.events.values()) {
        if (ev.npcRepair || graph.isEventSourceDeleted(ev)) continue;
        const label = normalizeStoryTime(ev.timestamp);
        if (label) {
            timedItems.push({
                messageId: Number.isInteger(ev.messageId) ? ev.messageId : 0,
                orderIndex: -1,
                presetCalendar: ev.presetCalendar,
                label
            });
        }
    }
    for (const fact of graph.facts.values()) {
        // 三红事件是现场时钟。单条事实可记录闪回或过往约定，不能倒拨现场时间。
        const event = graph.events.get(fact.eventId);
        if (event?.npcRepair || event?.presetCalendar || graph.isEventSourceDeleted(event)) continue;
        const label = normalizeStoryTime(fact.timestamp);
        if (label) {
            timedItems.push({
                messageId: Number.isInteger(fact.messageId) ? fact.messageId : 0,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                label
            });
        }
    }
    timedItems.sort((a, b) => (a.messageId - b.messageId) || (a.orderIndex - b.orderIndex));

    if (graph.timeAnchor.autoCreated === true || graph.timeAnchor.presetCalendar) {
        const earlyReal = timedItems.find(item => item.presetCalendar || (item.messageId <= 2 && item.label !== '第1天·初始'));
        if (earlyReal) {
            graph.timeAnchor.baseLabel = earlyReal.label;
            graph.timeAnchor.baseFloor = earlyReal.messageId;
            graph.timeAnchor.autoCreated = false;
            if (earlyReal.presetCalendar) graph.timeAnchor.presetCalendar = true;
        } else if (graph.timeAnchor.presetCalendar) {
            // 首个带时间的联动楼被删除或重抽，旧分支的日期不能作为新开场。
            graph.timeAnchor = { baseLabel: '', baseFloor: 0, currentLabel: '', currentFloor: 0, autoCreated: true };
        }
    }

    const latest = timedItems.length ? timedItems[timedItems.length - 1] : null;
    if (latest) {
        graph.timeAnchor.currentLabel = latest.label;
        graph.timeAnchor.currentFloor = latest.messageId;
    } else {
        graph.timeAnchor.currentLabel = graph.timeAnchor.baseLabel;
        graph.timeAnchor.currentFloor = graph.timeAnchor.baseFloor;
    }
    return graph.timeAnchor;
}
