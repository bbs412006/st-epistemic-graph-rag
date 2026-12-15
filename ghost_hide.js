import { isTransAmFloorHidden } from './transam_bridge.js';

export const GHOST_HIDE_META_KEY = 'epistemic_graph_hidden';

/**
 * 计算按阶梯窗口需要被插件隐藏（显示小幽灵）的已覆盖楼层下标。
 * @param {Array<object>} rawChat
 * @param {{ isCoveredFloor?: (idx: number, msg: object, chat: Array<object>) => boolean }} graph
 * @param {{ recentWindow?: number, steppedWindow?: boolean, stepSize?: number }} [options]
 * @returns {number[]}
 */
export function computeSteppedHideTargets(rawChat, graph, { recentWindow = 16, steppedWindow = true, stepSize = 6 } = {}) {
    if (!Array.isArray(rawChat) || !rawChat.length || !graph || typeof graph.isCoveredFloor !== 'function') {
        return [];
    }

    const visibleIndices = [];
    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (msg && !msg.is_system) {
            visibleIndices.push(i);
        }
    }

    const keepCount = Math.max(4, Number(recentWindow) || 16);
    const rawCutoff = Math.max(0, visibleIndices.length - keepCount);
    const step = Math.max(1, Number(stepSize) || 6);
    const hideCount = steppedWindow ? Math.floor(rawCutoff / step) * step : rawCutoff;
    if (hideCount <= 0) return [];

    const targets = [];
    for (const idx of visibleIndices.slice(0, hideCount)) {
        if (graph.isCoveredFloor(idx, rawChat[idx], rawChat)) {
            targets.push(idx);
        }
    }
    return targets;
}

/**
 * 将指定楼层标记为插件自动隐藏（is_system = true 并写入 extra[GHOST_HIDE_META_KEY] = true）。
 * 跳过已经处于 is_system === true 的消息，绝不污染手动 /hide 或其他插件隐藏的消息。
 * @param {Array<object>} rawChat
 * @param {number[]} floorIndices
 * @param {{ updateDom?: (idx: number, hidden: boolean) => void }} [options]
 * @returns {number[]}
 */
export function applyGhostHideToFloors(rawChat, floorIndices, { updateDom } = {}) {
    if (!Array.isArray(rawChat) || !Array.isArray(floorIndices) || !floorIndices.length) {
        return [];
    }

    const applied = [];
    for (const idx of floorIndices) {
        const msg = rawChat[idx];
        if (!msg || msg.is_system === true) continue;
        msg.is_system = true;
        if (!msg.extra || typeof msg.extra !== 'object') {
            msg.extra = {};
        }
        msg.extra[GHOST_HIDE_META_KEY] = true;
        updateDom?.(idx, true);
        applied.push(idx);
    }
    return applied;
}

/**
 * 恢复由本插件隐藏的楼层（严格仅处理 extra[GHOST_HIDE_META_KEY] === true 的消息）。
 * @param {Array<object>} rawChat
 * @param {{ floorIndices?: number[] | null, updateDom?: (idx: number, hidden: boolean) => void }} [options]
 * @returns {number[]}
 */
export function restoreGhostHiddenFloors(rawChat, { floorIndices = null, updateDom } = {}) {
    if (!Array.isArray(rawChat) || !rawChat.length) {
        return [];
    }

    const filterSet = Array.isArray(floorIndices) ? new Set(floorIndices) : null;
    const restored = [];

    for (let i = 0; i < rawChat.length; i++) {
        if (filterSet && !filterSet.has(i)) continue;
        const msg = rawChat[i];
        if (!msg || msg.extra?.[GHOST_HIDE_META_KEY] !== true) continue;
        // If TRANS-AM subsequently took ownership (legacy flag or v1.4 ta_big_summary_v1.batch), release only our own marker.
        if (!isTransAmFloorHidden(msg)) msg.is_system = false;
        delete msg.extra[GHOST_HIDE_META_KEY];
        updateDom?.(i, Boolean(msg.is_system));
        restored.push(i);
    }
    return restored;
}

// Release only Haro's own recent rows before ST builds coreChat. Never touch
// a hand-hidden row or a row archived by TRANS-AM, even on the active swipe.
export function restoreRecentHaroHiddenFloors(ctx, firstRawFloor, { updateDom } = {}) {
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || !Number.isInteger(firstRawFloor) || firstRawFloor < 0) return [];
    const floorIndices = [];
    for (let i = firstRawFloor; i < chat.length; i++) {
        const msg = chat[i];
        if (msg?.is_system !== true || msg.extra?.[GHOST_HIDE_META_KEY] !== true) continue;
        const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
        if ([msg, msg.extra, swipe, swipe?.extra].some(extra => extra && (
            extra.manual_hidden === true || extra.hidden_by_user === true || extra.manually_hidden === true ||
            isTransAmFloorHidden({ extra })
        ))) continue;
        floorIndices.push(i);
    }
    return floorIndices.length ? restoreGhostHiddenFloors(chat, { floorIndices, updateDom }) : [];
}

/**
 * 统计当前聊天中由本插件隐藏的楼层数与总隐藏楼层数。
 * @param {Array<object>} rawChat
 * @returns {{ pluginHidden: number, totalHidden: number }}
 */
export function countGhostHiddenFloors(rawChat) {
    if (!Array.isArray(rawChat) || !rawChat.length) {
        return { pluginHidden: 0, totalHidden: 0 };
    }

    let pluginHidden = 0;
    let totalHidden = 0;
    for (const msg of rawChat) {
        if (!msg) continue;
        if (msg.is_system === true) totalHidden++;
        if (msg.extra?.[GHOST_HIDE_META_KEY] === true) pluginHidden++;
    }
    return { pluginHidden, totalHidden };
}

/**
 * 找出由哈罗自动隐藏、但尚未被三红大总结接管的楼层（这些楼层会被未打补丁的三红大总结跳过）。
 * @param {Array<object>} rawChat
 * @returns {number[]}
 */
export function findHaroHiddenBlockingTransAm(rawChat) {
    if (!Array.isArray(rawChat) || !rawChat.length) return [];
    const floors = [];
    for (let i = 0; i < rawChat.length; i++) {
        const msg = rawChat[i];
        if (!msg) continue;
        if (msg.is_system === true && msg.extra?.[GHOST_HIDE_META_KEY] === true && !isTransAmFloorHidden(msg)) {
            floors.push(i);
        }
    }
    return floors;
}

/**
 * 获取实时建图时本轮应标记为已覆盖的楼层：包含 aiFloor 本身及其紧邻的前置连续可见用户楼层。
 * @param {Array<object>} rawChat
 * @param {number} aiFloor
 * @param {number} [maxUserLookback=3]
 * @returns {number[]}
 */
export function findRealtimeCoveredFloors(rawChat, aiFloor, maxUserLookback = 3) {
    if (!Array.isArray(rawChat) || !Number.isInteger(aiFloor) || aiFloor < 0 || aiFloor >= rawChat.length) {
        return [];
    }

    const aiMsg = rawChat[aiFloor];
    if (!aiMsg || aiMsg.is_system) {
        return [];
    }

    const floors = new Set([aiFloor]);
    const limit = Math.max(0, Number(maxUserLookback) || 0);
    let userCount = 0;

    for (let i = aiFloor - 1; i >= 0 && userCount < limit; i--) {
        const msg = rawChat[i];
        if (!msg || msg.is_system || !msg.is_user) break;
        floors.add(i);
        userCount++;
    }

    return [...floors].sort((a, b) => a - b);
}
