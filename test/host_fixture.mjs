import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import fs from 'node:fs';
import * as personaLink from '../persona_link.js';
import * as storyContext from '../story_context.js';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as transamBridge from '../transam_bridge.js';
import * as providerApi from '../provider_api.js';
import * as providerVault from '../provider_vault.js';
import * as providerSave from '../provider_settings_save.js';
import * as graphIo from '../graph_io.js';
import * as memoryAudit from '../memory_audit.js';
import * as recallJudge from '../recall_judge.js';
import { createMemoryLogStore } from '../memory_logs.js';
import { matchesWriteRow } from '../write_audit.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';
import { relationPolarityLabel } from '../relation_history.js';

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
const decodeEntities = str => String(str || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

class MiniElement {
    constructor(tagName, attrs = {}) {
        this.tagName = tagName.toUpperCase();
        this.attrs = {};
        this.children = [];
        this.parentElement = null;
        this.listeners = new Map();
        this._text = '';
        this.isConnected = true;
        this.disabled = false;
        this.checked = false;
        this.hidden = false;
        this.open = false;
        this._value = undefined;
        this.title = '';
        this.style = {};
        this.tabIndex = 0;
        this.scrollCount = 0;
        this.dataset = new Proxy({}, {
            get: (_, prop) => this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
            set: (_, prop, val) => { this.attrs['data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(val); return true; }
        });
        this.classList = {
            _list: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
            add: (...cls) => { const s = new Set(this.classList._list()); cls.forEach(c => s.add(c)); this.attrs.class = [...s].join(' '); },
            remove: (...cls) => { const s = new Set(this.classList._list()); cls.forEach(c => s.delete(c)); this.attrs.class = [...s].join(' '); },
            toggle: (c, f) => { const has = this.classList._list().includes(c); const w = f === undefined ? !has : Boolean(f); if (w) this.classList.add(c); else this.classList.remove(c); return w; },
            contains: c => this.classList._list().includes(c)
        };
        for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = String(v); }
    get className() { return this.attrs.class || ''; }
    set className(v) { this.attrs.class = String(v); }
    get value() { return this._value ?? (this.attrs.value || ''); }
    set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v ?? ''); }
    set innerHTML(html) { this.children = []; this._text = ''; parseHtmlInto(this, String(html || '')); }
    setAttribute(k, v) {
        this.attrs[k] = String(v ?? '');
        if (k === 'hidden') this.hidden = true;
        if (k === 'open') this.open = true;
        if (k === 'disabled') this.disabled = true;
        if (k === 'checked') this.checked = true;
        if (k === 'value') this._value = String(v ?? '');
    }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    appendChild(node) { node.parentElement = this; this.children.push(node); return node; }
    remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    focus() {}
    scrollIntoView() { this.scrollCount++; }
    matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchSimple(this, part)); }
    closest(sel) { let cur = this; while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; } return null; }
    querySelectorAll(sel) {
        const out = [];
        const walk = node => { for (const c of node.children) { if (c.tagName !== '#TEXT') { if (matchesComplex(c, sel)) out.push(c); walk(c); } } };
        walk(this);
        return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    async dispatch(type, target = this, extra = {}) {
        const event = { type, target, preventDefault() {}, ...extra };
        let cur = target;
        while (cur) {
            for (const fn of (cur.listeners.get(type) || [])) await fn(event);
            cur = cur.parentElement;
        }
    }
}
function matchSimple(el, part) {
    if (!el || el.tagName === '#TEXT') return false;
    const mTag = part.match(/^([a-zA-Z0-9_-]+)/);
    if (mTag && el.tagName !== mTag[1].toUpperCase()) return false;
    for (const m of part.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
    for (const m of part.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
    for (const m of part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
        if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; }
        else if (el.attrs[m[1]] !== m[2]) return false;
    }
    return true;
}
function matchesComplex(el, sel) {
    return sel.split(',').map(s => s.trim()).filter(Boolean).some(chain => {
        const parts = chain.split(/\s+/).filter(Boolean);
        if (!matchSimple(el, parts[parts.length - 1])) return false;
        let cur = el.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
            while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
            if (!cur) return false;
            cur = cur.parentElement;
        }
        return true;
    });
}
function parseHtmlInto(rootNode, html) {
    const stack = [rootNode];
    const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        const top = stack[stack.length - 1];
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) {
            const closeTag = m[1].toUpperCase();
            for (let i = stack.length - 1; i > 0; i--) {
                if (stack[i].tagName === closeTag) { stack.length = i; break; }
            }
            continue;
        }
        if (m[2]) {
            const tag = m[2].toLowerCase();
            const attrs = {};
            const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
            let am;
            while ((am = attrRe.exec(m[3] || '')) !== null) {
                attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
            }
            const el = new MiniElement(tag, attrs);
            top.appendChild(el);
            if (!VOID_TAGS.has(tag) && !m[4]) stack.push(el);
        } else if (m[5]) {
            const txt = new MiniElement('#TEXT');
            txt._text = decodeEntities(m[5]);
            top.appendChild(txt);
        }
    }
}

const projectRoot = new URL('../', import.meta.url);
const idxRaw = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const panelRaw = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

export async function bootHarness({ chatId = 'chat-A', bookName = '', bookData = null, withBridge = true, chat = [], legacyLayout, loadWorldInfoImpl = undefined } = {}) {
    let lastPopup = null;
    const docBody = new MiniElement('body');
    const extMenu = new MiniElement('div', { id: 'extensionsMenu' });
    docBody.appendChild(extMenu);
    const mockDocument = {
        activeElement: null,
        body: docBody,
        getElementById: id => docBody.querySelector(`#${id}`),
        querySelector: sel => docBody.querySelector(sel),
        querySelectorAll: sel => docBody.querySelectorAll(sel),
        createElement: tag => new MiniElement(tag)
    };
    const uiSandbox = {
        matchesWriteRow,
        HARO_CLOSED_DATA_URL,
        HARO_OPEN_DATA_URL,
        relationPolarityLabel,
        POPUP_TYPE: { DISPLAY: 'display' },
        Popup: class {
            constructor(html, _t, _i, opts = {}) {
                this.dlg = new MiniElement('div', { class: 'popup' });
                this.dlg.innerHTML = html;
                this.opts = opts;
                docBody.appendChild(this.dlg);
                lastPopup = this;
            }
            show() { this.opts.onOpen?.(); }
            complete() { this.dlg.remove(); this.opts.onClose?.(); }
            completeCancelled() { this.dlg.remove(); this.opts.onClose?.(); }
        },
        document: mockDocument,
        askConfirmation: async () => true,
        setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
        globalThis: null
    };
    uiSandbox.globalThis = uiSandbox;
    vm.runInNewContext(panelRaw, uiSandbox, { filename: 'memory_panel.js' });

    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const handlers = new Map();
    const listeners = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            ...(legacyLayout === undefined ? {} : {uiLayout: legacyLayout}),
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiFormat: 'openai', model: 'gpt-4.1-mini', savedApiKey: 'sk-test' },
            vectorApi: { mode: 'disabled' }
        }
    };
    const ctx = {
        chatId,
        name2: '沈星',
        characters: [{ name: '沈星' }],
        chat,
        chatMetadata: bookName ? { world_info: bookName, ta_big_summary_v1: { book: bookName } } : {},
        loadWorldInfo: loadWorldInfoImpl !== undefined ? loadWorldInfoImpl : (async () => bookData)
    };
    let readyPromise;
    let wandActions = null;
    const taBridgeObj = withBridge ? {
        v: 1,
        presetVersion: '1.4.1.2-haro',
        activeTier: 'T3 深度',
        tierColor: '#ec4899',
        mvuMode: 'managed',
        historyFloors: 5,
        busy: false,
        modules: { haroMemory: true, timeline: true, historyWindow: true, bigSummary: true },
        getSnapshot() { return { ...this }; },
        on() { return () => {}; }
    } : null;

    const idxSandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...transamBridge,
        ...providerApi,
        ...providerVault,
        ...providerSave,
        ...memoryAudit,
        ...runtimeModules, ...recallJudge,
        ...storyContext,
        ...personaLink,
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        buildExportFilename: graphIo.buildExportFilename,
        createMemoryLogStore,
        mountMemoryWand: (a) => { wandActions = a; return uiSandbox.mountMemoryWand(a); },
        refreshMemoryPanel: () => uiSandbox.refreshMemoryPanel(),
        openMemoryCenter: (t) => uiSandbox.openMemoryCenter(t),
        toggleMemoryCenter: (t) => uiSandbox.toggleMemoryCenter(t),
        isMemoryCenterOpen: () => uiSandbox.isOpen(),
        ensureDisplayHideRegex: () => {},
        createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        chooseNpcRepairSources: () => [],
        buildNpcRepairPrompt: () => '',
        decodeNpcRepair: () => [],
        applyNpcRepair: async () => ({ added: 0, reused: 0, duplicates: 0, rejected: 0 }),
        npcRepairRules: '',
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            CHAT_DELETED: 'chat_deleted',
            MESSAGE_SENT: 'message_sent',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_DELETED: 'message_deleted',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: () => {},
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => ctx,
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
        EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
        // Only the runtime session owns the live graph. Previews and staged writes must be detached.
        LongTermEpistemicGraph: class {
            constructor(embedder) {
                if (this.constructor.created) return new LongTermEpistemicGraph(embedder);
                this.constructor.created = true;
                return graphInstance;
            }
        },
        document: mockDocument,
        window: {
            __taBridge__: taBridgeObj,
            addEventListener: (e, fn) => listeners.set(e, fn),
            removeEventListener: () => {},
            dispatchEvent: () => {},
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
        },
        __taBridge__: taBridgeObj,
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    idxSandbox.globalThis = idxSandbox;
    vm.runInNewContext(idxRaw, idxSandbox, { filename: 'index.js' });
    await readyPromise;

    uiSandbox.openMemoryCenter('overview');
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
    return { ctx, graph: graphInstance, wandActions, uiSandbox, idxSandbox, panel, handlers, listeners, taBridgeObj };
}
