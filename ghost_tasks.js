// Haro runtime · Host visibility for covered messages.
import { getContext } from '../../../extensions.js';
import { currentChatId, getSettings, log, persistSettings, toast } from './runtime_config.js';
import { transamWindowCoordinated } from './writing_context.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { panelState, storeState, uiHooks } from './runtime_state.js';
import { GHOST_HIDE_META_KEY, applyGhostHideToFloors, computeSteppedHideTargets, restoreGhostHiddenFloors } from './ghost_hide.js';
import { graph } from './runtime_session.js';
import { saveSettings } from '../../../../script.js';
import { refreshMemoryPanel } from './memory_panel.js';

export function setDomMessageGhost(floor, hidden) {
    if (typeof jQuery === 'undefined') return;
    const $mes = jQuery(`.mes[mesid="${floor}"]`);
    if ($mes?.length) {
        $mes.attr('is_system', String(Boolean(hidden)));
    }
}

export async function syncGhostHiddenFloors(ctx = getContext(), { save = true } = {}) {
    const s = getSettings();
    if (!s.enabled || !s.autoHideCoveredFloors || transamWindowCoordinated(ctx,s)) return [];
    // Native Per-Floor Chronicles NEVER mutate msg.is_system; chat rows stay 100% visible.
    if (s.nativeChronicle?.enabled !== false && graph?.floorSummaries instanceof Map && graph.floorSummaries.size > 0) return [];
    const presence = detectTransAmPresence(ctx, globalThis);
    if (!presence.live && presence.detected) return [];
    if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId || !Array.isArray(ctx.chat)) return [];
    const targets = computeSteppedHideTargets(ctx.chat, graph, {
        recentWindow: s.recentWindowSize,
        steppedWindow: Boolean(s.steppedWindow),
        stepSize: 6
    });
    const applied = applyGhostHideToFloors(ctx.chat, targets, { updateDom: setDomMessageGhost });
    if (applied.length) {
        if (save && typeof ctx.saveChat === 'function') {
            try { await ctx.saveChat(); } catch (err) { log('保存小幽灵隐藏状态失败:', err); }
        }
        if (panelState.mounted && currentChatId() === ctx.chatId) uiHooks.updateStatus();
    }
    return applied;
}

export async function restoreUncoveredGhostFloors(ctx, candidateFloors = null) {
    if (!Array.isArray(ctx?.chat) || (ctx.chatId && currentChatId() !== ctx.chatId)) return [];
    const toRestore = [];
    if (Array.isArray(candidateFloors)) {
        for (const idx of candidateFloors) {
            const msg = ctx.chat[idx];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(idx, msg, ctx.chat)) {
                toRestore.push(idx);
            }
        }
    } else {
        for (let i = 0; i < ctx.chat.length; i++) {
            const msg = ctx.chat[i];
            if (msg?.extra?.[GHOST_HIDE_META_KEY] === true && !graph.isCoveredFloor(i, msg, ctx.chat)) {
                toRestore.push(i);
            }
        }
    }
    if (!toRestore.length) return [];
    const restored = restoreGhostHiddenFloors(ctx.chat, { floorIndices: toRestore, updateDom: setDomMessageGhost });
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复小幽灵状态失败:', err); }
    }
    return restored;
}

export async function restorePluginHiddenFloors() {
    const ctx = getContext();
    if (!ctx?.chatId || !Array.isArray(ctx.chat)) {
        return { restoredCount: 0, restored: [], autoHideCoveredFloors: Boolean(getSettings().autoHideCoveredFloors), message: '请先打开聊天' };
    }
    const restored = restoreGhostHiddenFloors(ctx.chat, { updateDom: setDomMessageGhost });
    const s = getSettings();
    s.autoHideCoveredFloors = false;
    if (typeof saveSettings === 'function') {
        try { await saveSettings(); } catch { persistSettings(); }
    } else {
        persistSettings();
    }
    if (restored.length && typeof ctx.saveChat === 'function') {
        try { await ctx.saveChat(); } catch (err) { log('保存恢复楼层失败:', err); }
    }
    if (panelState.mounted && currentChatId() === ctx.chatId) uiHooks.updateStatus();
    else refreshMemoryPanel();
    const message = restored.length
        ? `已恢复哈啰隐藏的 ${restored.length} 楼，并已暂停哈啰自动隐藏。`
        : '当前没有由哈啰隐藏的楼层，已暂停哈啰自动隐藏。';
    toast(message, 'info');
    return { restoredCount: restored.length, restored, autoHideCoveredFloors: false, message };
}
