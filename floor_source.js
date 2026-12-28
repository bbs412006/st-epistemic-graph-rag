// The selected chat row, hidden/folded metadata and stable legacy fingerprints.
import { TRANSAM_BIG_SUMMARY_KEY as META } from './transam_bridge.js';
import { matchesFold, foldedSummary } from './transam_history_repair.js';

export function sourceHash(text, value = 2166136261) {
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    return value >>> 0;
}
function selectedExtra(m) {
    const swipe = m.swipe_info?.[m.swipe_id ?? 0];
    return { ...m.extra, ...swipe?.extra, ...swipe };
}
const GHOST_HIDE_KEY = 'epistemic_graph_hidden';
export function hasManualHideMark(msg) {
    const swipe = msg?.swipe_info?.[msg.swipe_id ?? 0];
    return [msg, msg?.extra, swipe, swipe?.extra].some(f => f?.manual_hidden || f?.hidden_by_user || f?.manually_hidden);
}
export function isAutoArchivedRow(msg) {
    if (!msg || hasManualHideMark(msg)) return false;
    const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
    const flags = [msg, msg.extra, swipe, swipe?.extra].filter(Boolean);
    return flags.some(f => f[GHOST_HIDE_KEY] === true || f.transam_summary_hidden === true || Boolean(f[META]?.batch));
}
export function isReadableChatRow(msg, { allowArchived = true, allowUser = false } = {}) {
    if (!msg || msg.extra?.type === 'narrator' || hasManualHideMark(msg)) return false;
    if (!allowUser && msg.is_user) return false;
    if (!msg.is_system && !msg.is_hidden) return true;
    return allowArchived && isAutoArchivedRow(msg);
}
export function missingFoldedOriginal(msg) {
    const backup = selectedExtra(msg).transam_history_window;
    const match = matchesFold(msg.mes, backup, msg.swipe_id ?? 0);
    return match ? !backup.original?.trim?.() : foldedSummary(msg.mes) !== null;
}
export function rowData(m) {
    const extra = selectedExtra(m);
    const backup = extra.transam_history_window;
    const text = matchesFold(m.mes, backup, m.swipe_id ?? 0) && typeof backup.original === 'string' ? backup.original : m.mes ?? '';
    const role = m.extra?.type === 'narrator' ? (m.is_user ? 'unknown' : 'system') : (m.is_user ? 'user' : 'assistant');
    return { role, text, mark: extra[META] };
}
// Also used by TRANS-AM. Preserve the exact hash input and encoding across upgrades.
export function floorStamp(m) {
    const { role, text } = rowData(m);
    const value = JSON.stringify([role, m.name, text]);
    return value.length + ':' + sourceHash(value).toString(16);
}
export function summaryBook(ctx) {
    const meta = ctx.chatMetadata?.[META];
    if (meta?.ownerChatId && meta.ownerChatId !== (ctx.getCurrentChatId?.() || ctx.chatId)) return '';
    if (ctx.chatMetadata?.main_chat && !meta?.ownerChatId) return '';
    return (meta?.book || (meta?.ownerChatId ? '' : ctx.chatMetadata?.world_info) || '').trim();
}
