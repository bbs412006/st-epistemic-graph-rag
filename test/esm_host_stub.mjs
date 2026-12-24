// Native ESM SillyTavern host stub used by test/esm_host_loader.mjs so tests
// can load real ES modules without regex-stripping or VM concatenation.

export const extension_settings = {};
export const event_types = {
    CHAT_CHANGED: 'chat_changed',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    GENERATION_ENDED: 'generation_ended',
    GENERATION_STOPPED: 'generation_stopped',
    SETTINGS_UPDATED: 'settings_updated',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    WORLDINFO_UPDATED: 'worldinfo_updated',
};
export const extension_prompt_types = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
export const eventSource = {
    _handlers: new Map(),
    on(event, fn) {
        if (!this._handlers.has(event)) this._handlers.set(event, new Set());
        this._handlers.get(event).add(fn);
    },
    removeListener(event, fn) { this._handlers.get(event)?.delete(fn); },
    makeLast() {},
    emit(event, ...args) {
        for (const fn of this._handlers.get(event) || []) fn(...args);
    },
};

let _ctx = { chatId: 'esm-test-chat', name1: '林舟', name2: '沈星', chat: [], chatMetadata: {}, characters: [] };
export function __setHostContext(next) { _ctx = next; }
export function getContext() { return _ctx; }
export function getRequestHeaders() { return {}; }
export function saveSettings() { return Promise.resolve(); }
export function saveSettingsDebounced() {}
export function setExtensionPrompt() {}
export const user_avatar = '';
export class Popup {
    constructor(html, type, inputValue, opts) {
        this.html = html;
        this.type = type;
        this.inputValue = inputValue;
        this.opts = opts;
    }
    show() { return Promise.resolve(1); }
    complete() {}
    completeCancelled() {}
}
export async function callGenericPopup() { return 1; }
export const POPUP_TYPE = { CONFIRM: 1, TEXT: 2, DISPLAY: 'display' };
export const POPUP_RESULT = { AFFIRMATIVE: 1 };
