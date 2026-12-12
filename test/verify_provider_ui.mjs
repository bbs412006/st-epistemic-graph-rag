import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

// Minimal HTML parser & DOM for testing memory_panel.js offline without external deps
const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);

function decodeEntities(str) {
    return String(str || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function toCamel(k) {
    return k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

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
        this._value = undefined;
        this.title = '';
        this.placeholder = '';
        this.tabIndex = 0;

        this.dataset = new Proxy({}, {
            get: (_, prop) => {
                const attrName = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                return this.attrs[attrName];
            },
            set: (_, prop, val) => {
                const attrName = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                this.attrs[attrName] = String(val);
                return true;
            }
        });

        this.classList = {
            _list: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
            add: (...cls) => {
                const set = new Set(this.classList._list());
                cls.forEach(c => set.add(c));
                this.attrs.class = [...set].join(' ');
            },
            remove: (...cls) => {
                const set = new Set(this.classList._list());
                cls.forEach(c => set.delete(c));
                this.attrs.class = [...set].join(' ');
            },
            toggle: (c, force) => {
                const has = this.classList._list().includes(c);
                const want = force === undefined ? !has : Boolean(force);
                if (want) this.classList.add(c);
                else this.classList.remove(c);
                return want;
            },
            contains: c => this.classList._list().includes(c)
        };

        for (const [k, v] of Object.entries(attrs)) {
            this.setAttribute(k, v);
        }
    }

    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = String(v); }
    get className() { return this.attrs.class || ''; }
    set className(v) { this.attrs.class = String(v); }

    get value() {
        if (this.tagName === 'SELECT') {
            if (this._value !== undefined) return this._value;
            const opts = this.querySelectorAll('option');
            const sel = opts.find(o => o.attrs.selected !== undefined) || opts[0];
            return sel ? sel.value : '';
        }
        if (this._value !== undefined) return this._value;
        return this.attrs.value ?? '';
    }

    set value(v) {
        this._value = String(v ?? '');
        this.attrs.value = this._value;
    }

    get textContent() {
        if (!this.children.length) return this._text;
        return this.children.map(c => c.textContent).join('');
    }

    set textContent(v) {
        this.children = [];
        this._text = String(v ?? '');
    }

    get innerHTML() {
        return this._rawHtml || this.textContent;
    }

    set innerHTML(html) {
        this._rawHtml = String(html || '');
        this._text = '';
        this.children = [];
        this._value = undefined;
        const parsed = parseHtmlFragment(this._rawHtml);
        for (const child of parsed) this.appendChild(child);
    }

    setAttribute(name, value) {
        const key = name.toLowerCase();
        const val = value === undefined ? '' : String(value);
        this.attrs[key] = val;
        if (key === 'hidden') this.hidden = true;
        if (key === 'disabled') this.disabled = true;
        if (key === 'checked') this.checked = true;
        if (key === 'value') this._value = val;
        if (key === 'placeholder') this.placeholder = val;
        if (key === 'title') this.title = val;
    }

    getAttribute(name) {
        const key = name.toLowerCase();
        return key in this.attrs ? this.attrs[key] : null;
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    append(...nodes) {
        for (const n of nodes) this.appendChild(n);
    }

    remove() {
        this.isConnected = false;
        if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter(c => c !== this);
            this.parentElement = null;
        }
    }

    focus() {}

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    async dispatch(type, target = this, extra = {}) {
        const event = { type, target, preventDefault() {}, ...extra };
        let cur = target;
        const chain = [];
        while (cur) {
            chain.push(cur);
            cur = cur.parentElement;
        }
        for (const node of chain) {
            const fns = node.listeners.get(type) || [];
            for (const fn of fns) {
                await fn(event);
            }
        }
    }

    matches(selector) {
        return selector.split(',').some(part => matchCompound(this, part.trim()));
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (cur.matches(selector)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    querySelectorAll(selector) {
        const results = [];
        const parts = selector.split(',').map(s => s.trim());
        const walk = node => {
            for (const child of node.children) {
                if (parts.some(p => matchSelectorPath(child, p))) results.push(child);
                walk(child);
            }
        };
        walk(this);
        return results;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
}

function matchSimple(el, sel) {
    if (!sel) return false;
    let rest = sel;
    // tag prefix
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
        if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
        rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
        if (rest.startsWith('#')) {
            const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
            if (!m || el.id !== m[1]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
            const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
            if (!m || !el.classList.contains(m[1])) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
            const m = rest.match(/^\[([^=\]]+)(?:="([^"]*)")?\]/);
            if (!m) return false;
            const attrName = m[1].toLowerCase();
            if (!(attrName in el.attrs)) return false;
            if (m[2] !== undefined && el.attrs[attrName] !== m[2]) return false;
            rest = rest.slice(m[0].length);
        } else if (rest.startsWith(':checked')) {
            if (!el.checked) return false;
            rest = rest.slice(':checked'.length);
        } else {
            return false;
        }
    }
    return true;
}

function matchCompound(el, sel) {
    return matchSelectorPath(el, sel);
}

function matchSelectorPath(el, selector) {
    const tokens = selector.trim().split(/\s+/);
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    if (tokens.length === 1) return true;
    let cur = el.parentElement;
    let idx = tokens.length - 2;
    while (cur && idx >= 0) {
        if (matchSimple(cur, tokens[idx])) idx--;
        cur = cur.parentElement;
    }
    return idx < 0;
}

function parseAttributes(attrStr) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
        const name = m[1];
        const val = m[2] ?? m[3] ?? m[4] ?? '';
        attrs[name] = decodeEntities(val);
    }
    return attrs;
}

function parseHtmlFragment(html) {
    const root = new MiniElement('div');
    const stack = [root];
    const tokenRe = /<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
        if (m[1]) {
            const closeTag = m[1].toUpperCase();
            while (stack.length > 1) {
                const top = stack.pop();
                if (top.tagName === closeTag) break;
            }
        } else if (m[2]) {
            const tag = m[2].toLowerCase();
            const selfClosing = m[3].trim().endsWith('/') || VOID_TAGS.has(tag);
            const attrText = m[3].replace(/\/\s*$/, '');
            const el = new MiniElement(tag, parseAttributes(attrText));
            stack[stack.length - 1].appendChild(el);
            if (!selfClosing) stack.push(el);
        } else if (m[4]) {
            const txt = decodeEntities(m[4]);
            if (txt.trim()) {
                stack[stack.length - 1]._text += txt;
            }
        }
    }
    return root.children;
}

// Load memory_panel.js into VM sandbox
const projectRoot = new URL('../', import.meta.url);
let source = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8');
source = source
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

const menu = new MiniElement('div', { id: 'extensionsMenu' });
const fakeDoc = {
    activeElement: null,
    body: new MiniElement('body'),
    getElementById: id => (id === 'extensionsMenu' ? menu : menu.querySelector(`#${id}`)),
    querySelector: sel => (sel === '#extensionsMenu' ? menu : null),
    createElement: tag => new MiniElement(tag)
};

let lastPopup = null;
class MockPopup {
    constructor(html, _type, _input, opts = {}) {
        this.dlg = new MiniElement('div');
        this.dlg.innerHTML = html;
        this.opts = opts;
        lastPopup = this;
    }
    show() {
        this.opts.onOpen?.();
    }
    complete() {
        this.opts.onClose?.();
    }
    completeCancelled() {
        this.opts.onClose?.();
    }
}

const sandbox = {
    Popup: MockPopup,
    POPUP_TYPE: { DISPLAY: 1 },
    HARO_CLOSED_DATA_URL,
    HARO_OPEN_DATA_URL,
    document: fakeDoc,
    console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Blob,
    setTimeout: () => 0,
    clearTimeout: () => {}
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'memory_panel.js' });

// Prepare mock state & actions
const savedState = {
    hasChat: true,
    running: false,
    mode: 'gap',
    progress: '可开始提取',
    profiles: [],
    summaryApi: { mode: 'tavern' },
    vectorApi: { mode: 'disabled' },
    settings: { recentWindowSize: 16, topK: 8, maxPromptChars: 3200 },
    inspector: { chatId: 'ui-test-chat', npcs: [], factCount: 0, coveredFloorCount: 0, pluginHiddenCount: 0 }
};

const fetchCalls = [];
const savedPayloads = [];
let shouldFailFetch = false;

const actions = {
    getState: () => ({ ...savedState, summaryApi: { ...savedState.summaryApi }, vectorApi: { ...savedState.vectorApi } }),
    async fetchModels(kind, draft) {
        fetchCalls.push({ kind, draft });
        if (shouldFailFetch) throw new Error('模型列表拉取失败 (HTTP 403 PERMISSION_DENIED)');
        if (kind === 'summary') {
            return {
                format: 'google',
                models: [
                    { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Gemini 2.5 Flash)' },
                    { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro (Gemini 2.5 Pro)' }
                ],
                ids: ['gemini-2.5-flash', 'gemini-2.5-pro']
            };
        }
        return {
            format: 'openai',
            models: [{ id: 'text-embedding-3-small', label: 'text-embedding-3-small' }],
            ids: ['text-embedding-3-small']
        };
    },
    async saveApis(payload) {
        savedPayloads.push(payload);
        savedState.summaryApi = { ...payload.summary };
        savedState.vectorApi = { ...payload.vector };
    },
    async testApi() { return '连接成功'; },
    async saveConfig() {},
    onPanelStateChange() {}
};

assert.equal(sandbox.mountMemoryWand(actions), true);
assert.equal(sandbox.openMemoryCenter('settings'), true);

const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
assert.ok(panel, 'memory panel root must render');

// 1. Custom mode label updated for both summary & vector, and simplified API key UI verified
const sumSection = panel.querySelector('[data-api="summary"]');
const vecSection = panel.querySelector('[data-api="vector"]');
const sumCustomOpt = sumSection.querySelector('[data-field="mode"] option[value="openai-compatible"]');
const vecCustomOpt = vecSection.querySelector('[data-field="mode"] option[value="openai-compatible"]');
assert.equal(sumCustomOpt.textContent.trim(), '自定义副 API（OpenAI / Google 原生）');
assert.equal(vecCustomOpt.textContent.trim(), '自定义副 API（OpenAI / Google 原生）');
for (const [label, section] of [['summary', sumSection], ['vector', vecSection]]) {
    assert.equal(section.querySelector('[data-field="rememberSession"]'), null, `${label} must not render rememberSession checkbox`);
    assert.equal(section.querySelector('[data-state="plainKeyWarn"]'), null, `${label} must not render plainKeyWarn warning banner`);
    const directCb = section.querySelector('[data-field="rememberDirect"]');
    assert.ok(directCb, `${label} must keep rememberDirect checkbox`);
    assert.equal(directCb.checked, true, `${label} rememberDirect should default checked when no legacy vault`);
    assert.doesNotMatch(section.textContent, /无需密码|未永久保存时|安全提示/, `${label} must omit redundant password/key-save reminders`);
}
assert.ok(panel.querySelector('[role="tab"][data-tab="logs"]'), 'memory panel must render logs tab button');
assert.ok(panel.querySelector('[role="tabpanel"][data-tabpanel="logs"]'), 'memory panel must render logs tabpanel');

// 2. Switch summary to custom + Google Native format, verify placeholder & dirty state
const sumMode = sumSection.querySelector('[data-field="mode"]');
sumMode.value = 'openai-compatible';
await panel.dispatch('change', sumMode);
assert.equal(sumSection.querySelector('[data-config="custom"]').hidden, false);

const sumFormat = sumSection.querySelector('[data-field="apiFormat"]');
assert.deepEqual(
    sumFormat.querySelectorAll('option').map(o => o.value),
    ['auto', 'openai', 'google']
);
sumFormat.value = 'google';
await panel.dispatch('change', sumFormat);
const sumBaseUrl = sumSection.querySelector('[data-field="baseUrl"]');
assert.equal(sumBaseUrl.placeholder, 'https://generativelanguage.googleapis.com/v1beta');

sumBaseUrl.value = 'https://generativelanguage.googleapis.com/v1beta';
await panel.dispatch('input', sumBaseUrl);
const sumKey = sumSection.querySelector('[data-field="apiKey"]');
sumKey.value = 'AIza-ui-test-key';
await panel.dispatch('input', sumKey);

// 3. Click 「拉取模型」 with empty model input
const fetchBtn = sumSection.querySelector('[data-action="fetch-models"]');
const fetchedSelect = sumSection.querySelector('[data-field="fetchedModel"]');
const statusNode = sumSection.querySelector('[data-state="models-status"]');
assert.equal(fetchedSelect.hidden, true, 'fetchedModel select must start hidden');

await panel.dispatch('click', fetchBtn);
assert.equal(fetchCalls.length, 1);
assert.equal(fetchCalls[0].kind, 'summary');
assert.equal(fetchCalls[0].draft.apiFormat, 'google');
assert.equal(fetchCalls[0].draft.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
assert.equal(fetchCalls[0].draft.model, '');
assert.equal(fetchCalls[0].draft.apiKey, 'AIza-ui-test-key');

assert.equal(fetchedSelect.hidden, false, 'fetchedModel select must unhide after models fetched');
assert.deepEqual(
    fetchedSelect.querySelectorAll('option').map(o => o.value),
    ['', 'gemini-2.5-flash', 'gemini-2.5-pro']
);
assert.equal(statusNode.textContent, '✓ 已拉取 2 个模型（Google 原生）');
assert.equal(statusNode.dataset.kind, 'ok');

// 4. Pick model from fetchedModel dropdown -> fills model input & keeps panel dirty
fetchedSelect.value = 'gemini-2.5-flash';
await panel.dispatch('change', fetchedSelect);
const sumModelInput = sumSection.querySelector('[data-field="model"]');
assert.equal(sumModelInput.value, 'gemini-2.5-flash');
assert.equal(panel.querySelector('[data-action="start"]').disabled, true, 'picking fetched model must mark apiDirty until saved');

// 5. Save summary API -> preserves apiFormat='google' & selected model, clears apiKey input
const saveSumBtn = sumSection.querySelector('[data-config="custom"] [data-action="save"]');
await panel.dispatch('click', saveSumBtn);
assert.equal(savedPayloads.length, 1);
assert.equal(savedPayloads[0].summary.apiFormat, 'google');
assert.equal(savedPayloads[0].summary.model, 'gemini-2.5-flash');
assert.equal(savedPayloads[0].summary.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
assert.equal(sumKey.value, '', 'apiKey input must clear after save');
assert.equal(panel.querySelector('[data-action="start"]').disabled, false, 'dirty flag cleared after save');

// 6. Error path on fetch-models updates status cleanly
shouldFailFetch = true;
await panel.dispatch('click', fetchBtn);
assert.equal(statusNode.textContent, '模型列表拉取失败 (HTTP 403 PERMISSION_DENIED)');
assert.equal(statusNode.dataset.kind, 'error');
assert.equal(fetchBtn.disabled, false);

// 7. Vector custom section fetch-models + select + save
shouldFailFetch = false;
const vecMode = vecSection.querySelector('[data-field="mode"]');
vecMode.value = 'openai-compatible';
await panel.dispatch('change', vecMode);
const vecBaseUrl = vecSection.querySelector('[data-field="baseUrl"]');
vecBaseUrl.value = 'https://api.example.com/v1';
await panel.dispatch('input', vecBaseUrl);
const vecFetchBtn = vecSection.querySelector('[data-action="fetch-models"]');
await panel.dispatch('click', vecFetchBtn);
const vecFetchedSelect = vecSection.querySelector('[data-field="fetchedModel"]');
const vecStatusNode = vecSection.querySelector('[data-state="models-status"]');
assert.equal(vecFetchedSelect.hidden, false);
assert.equal(vecStatusNode.textContent, '✓ 已拉取 1 个模型（OpenAI 兼容）');
vecFetchedSelect.value = 'text-embedding-3-small';
await panel.dispatch('change', vecFetchedSelect);
assert.equal(vecSection.querySelector('[data-field="model"]').value, 'text-embedding-3-small');
const saveVecBtn = vecSection.querySelector('[data-config="custom"] [data-action="save"]');
await panel.dispatch('click', saveVecBtn);
assert.equal(savedPayloads.length, 2);
assert.equal(savedPayloads[1].vector.apiFormat, 'auto');
assert.equal(savedPayloads[1].vector.model, 'text-embedding-3-small');

console.log('[PASS] verify_provider_ui: apiFormat selector, fetch-models, model picker, dirty guard & saveApis all passed');
