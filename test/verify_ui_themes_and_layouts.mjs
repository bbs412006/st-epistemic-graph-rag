import { runtimeSource } from './experience/runtime_source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

const ALL_THEMES = [
    'auto', 'transam', 'haro-blue', 'haro-mint', 'sakura-glow',
    'amber-gold', 'violet-nebula', 'cyan-mech', 'slate-minimal', 'paper-light'
];

// 1. 验证 style.css 覆盖所有非 auto 主题，并检查所有样式表已统一布局
{
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    const sheets = [...css.matchAll(/@import url\('\.\/(.*?)'\);/g)].map(match => match[1]);
    for (const part of ['fonts', 'theme', 'choices', 'scroll', 'memories', 'settings', 'sections']) {
        const file = 'ui_' + part + '.css';
        assert.ok(sheets.includes(file) && fs.existsSync(new URL('../' + file, import.meta.url)), file);
    }
    for (const theme of ALL_THEMES) {
        if (theme === 'auto') continue;
        assert.ok(css.includes(`[data-ui-theme="${theme}"]`), `style.css must define theme ${theme}`);
    }
    for (const file of ['style.css', ...sheets]) {
        const sheet = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
        assert.ok(!/data-ui-layout|egm-layout-|egm-tab-classic|egm-compact-only/.test(sheet), file);
    }
    assert.ok(css.includes('.popup:has(#eg-memory-panel) .popup-content') && css.includes('overflow: hidden !important;'), 'outer popup container must suppress secondary scrollbar');
    assert.ok(css.includes('.popup[open]:has(#eg-memory-panel)'), 'dialog flex layout must be scoped to [open] state');
    assert.ok(css.includes('--egm-sticky-bg: var(--SmartThemeBlurTintColor'), 'auto theme sticky column must inherit host theme surface instead of hardcoded dark');
    assert.ok(css.includes('--egm-sticky-text: #eef1f7;') && css.includes('background-color: var(--egm-panel-bg, #151822);'), 'named dark themes must explicitly bind dark surface and light text');
    const themeCss = fs.readFileSync(new URL('../ui_theme.css', import.meta.url), 'utf8');
    assert.match(themeCss, /\.egm-header-right\s*\{[^}]*flex:\s*none/, '页头右侧按钮不应随宽度压缩');
    const panelRaw = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    assert.match(panelRaw, /allowVerticalScrolling:\s*false/, 'Popup must disable outer vertical scrolling so only .egm-body scrolls');
}

// 2. 验证 index.js 默认值与 saveConfig 白名单校验
{
    const indexSrc = runtimeSource();
    assert.doesNotMatch(indexSrc, /uiLayout:\s*['"](?:compact|classic)['"]/);
    assert.match(indexSrc, /uiTheme:\s*'auto'/, 'index.js defaultSettings must include uiTheme: auto');
    assert.match(indexSrc, /const allowed = \[[^\]]*'uiTheme'/);
    for (const theme of ALL_THEMES) {
        assert.ok(indexSrc.includes(`'${theme}'`), `index.js whitelist must accept theme ${theme}`);
    }
}

// Upgrading either old preference must not reset any other user choice.
for (const old of ['classic', 'compact', undefined]) {
    const { wandActions, idxSandbox } = await bootHarness({ legacyLayout: old });
    const settings = idxSandbox.extension_settings['st-epistemic-graph-rag'];
    assert.ok(!Object.hasOwn(settings, 'uiLayout'));
    settings.uiTheme = 'paper-light';
    settings.memorySort = 'oldest';
    if (old) settings.uiLayout = old; // Reproduce a settings reload after panel mount.
    const snapshot = wandActions.getState().settings;
    assert.ok(!Object.hasOwn(snapshot, 'uiLayout'));
    assert.equal(snapshot.uiTheme, 'paper-light');
    assert.equal(snapshot.memorySort, 'oldest');
    const updated = await wandActions.saveConfig({ uiLayout:'classic', uiTheme:'haro-mint' });
    assert.ok(!Object.hasOwn(updated, 'uiLayout') && !Object.hasOwn(settings, 'uiLayout'));
    assert.equal(settings.uiTheme, 'haro-mint');
    assert.equal(settings.memorySort, 'oldest');
}

// 3. 完整沙箱验证 memory_panel.js 主题、矩阵双视图、角色/接口/日志抽屉
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const decodeEntities = s => String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

class MiniEl {
    constructor(tag, attrs = {}) {
        this.tagName = tag.toUpperCase();
        this.attrs = {};
        this.children = [];
        this.parentElement = null;
        this._text = '';
        this.listeners = new Map();
        this.style = {};
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.open = false;
        this.tabIndex = 0;
        this.isConnected = true;
        for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
        this.classList = {
            contains: c => this.className.split(/\s+/).filter(Boolean).includes(c),
            add: (...cs) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.add(c)); this.className = [...s].join(' '); },
            remove: (...cs) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.delete(c)); this.className = [...s].join(' '); },
            toggle: (c, f) => { const has = this.classList.contains(c); const on = f === undefined ? !has : Boolean(f); on ? this.classList.add(c) : this.classList.remove(c); return on; }
        };
        this.dataset = new Proxy({}, {
            get: (_, p) => this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
            set: (_, p, v) => { this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(v); return true; }
        });
    }
    get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = String(v); }
    get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = String(v); }
    get value() { return this._value ?? (this.attrs.value || ''); } set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v ?? ''); }
    set innerHTML(html) { this.children = []; this._text = ''; parseHtml(this, String(html || '')); }
    setAttribute(k, v) {
        this.attrs[k] = String(v ?? '');
        if (k === 'hidden') this.hidden = true;
        if (k === 'open') this.open = true;
        if (k === 'disabled') this.disabled = true;
        if (k === 'checked') this.checked = true;
        if (k === 'value') this._value = String(v ?? '');
    }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    focus() {}
    append(...n) { n.forEach(x => this.appendChild(x)); }
    appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
    remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
    matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchS(this, part)); }
    closest(sel) { let c = this; while (c) { if (c.matches(sel)) return c; c = c.parentElement; } return null; }
    querySelectorAll(sel) { const o = []; const w = n => { for (const c of n.children) if (c.tagName !== '#TEXT') { if (matchC(c, sel)) o.push(c); w(c); } }; w(this); return o; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    async dispatch(t, target = this) { const ev = { type: t, target, preventDefault() {} }; let c = target; while (c) { for (const fn of (c.listeners.get(t) || [])) await fn(ev); c = c.parentElement; } }
}

function matchS(el, p) {
    if (!el || el.tagName === '#TEXT') return false;
    const mT = p.match(/^([a-zA-Z0-9_-]+)/); if (mT && el.tagName !== mT[1].toUpperCase()) return false;
    for (const m of p.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
    for (const m of p.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
    for (const m of p.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
        if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; }
        else if (el.attrs[m[1]] !== m[2]) return false;
    }
    return true;
}

function matchC(el, sel) {
    return sel.split(',').map(s => s.trim()).filter(Boolean).some(ch => {
        const ps = ch.split(/\s+/).filter(Boolean); if (!matchS(el, ps[ps.length - 1])) return false;
        let c = el.parentElement;
        for (let i = ps.length - 2; i >= 0; i--) {
            while (c && !matchS(c, ps[i])) c = c.parentElement;
            if (!c) return false;
            c = c.parentElement;
        }
        return true;
    });
}

function parseHtml(root, html) {
    const st = [root];
    const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        const top = st[st.length - 1];
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) { const ct = m[1].toUpperCase(); for (let i = st.length - 1; i > 0; i--) if (st[i].tagName === ct) { st.length = i; break; } continue; }
        if (m[2]) {
            const tag = m[2].toLowerCase(), attrs = {};
            for (const am of (m[3] || '').matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
                attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
            }
            const el = new MiniEl(tag, attrs);
            top.appendChild(el);
            if (!VOID_TAGS.has(tag) && !m[4]) st.push(el);
        } else if (m[5]) {
            const t = new MiniEl('#TEXT');
            t._text = decodeEntities(m[5]);
            top.appendChild(t);
        }
    }
}

const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

let lastPopup = null;
const body = new MiniEl('body');
body.appendChild(new MiniEl('div', { id: 'extensionsMenu' }));

const sb = {
    HARO_CLOSED_DATA_URL,
    HARO_OPEN_DATA_URL,
    POPUP_TYPE: { DISPLAY: 'display' },
    Popup: class {
        constructor(html, _t, _i, opts = {}) {
            this.dlg = new MiniEl('div', { class: 'popup' });
            this.dlg.innerHTML = html;
            this.opts = opts;
            lastPopup = this;
        }
        show() { this.opts.onOpen?.(); }
        complete() { this.opts.onClose?.(); }
        completeCancelled() { this.opts.onClose?.(); }
    },
    document: {
        activeElement: null,
        body,
        getElementById: id => body.querySelector(`#${id}`),
        querySelector: sel => body.querySelector(sel),
        createElement: tag => new MiniEl(tag)
    },
    askConfirmation: async () => true,
    setTimeout,
    clearTimeout,
    console,
    Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
    globalThis: null
};
sb.globalThis = sb;
vm.runInNewContext(panelSrc, sb, { filename: 'memory_panel.js' });

const savedPatches = [];
const liveSettings = {
    uiLayout: 'classic', // Even a stale state from another host cannot select a second layout.
    uiTheme: 'auto',
    speakerMode: 'follow',
    isolationMode: 'strict',
    recentWindowSize: 16,
    topK: 12,
    maxPromptChars: 4800,
    maskAbsentHistory: true,
    mergeAbsentPlaceholders: true,
    autoHideCoveredFloors: true,
    showHaroFab: true,
    autoHideFabWithTransam: true,
    autoJudgeRecall: false
};

let revision = 1;
const mockActions = {
    getState: () => ({
        hasChat: true,
        chatName: '沈仁县·V14.10',
        running: false,
        settings: { ...liveSettings },
        summaryApi: { mode: 'openai-compatible', apiFormat: 'openai', baseUrl: 'https://api.test/v1', model: 'deepseek-chat', savedApiKey: 'sk-x' },
        vectorApi: { mode: 'disabled' },
        transamSubApi: { apiFormat: 'openai', baseUrl: 'https://sub.test/v1', model: 'ta-sub-model', apiKey: 'sk-sub' },
        profiles: [],
        providerProfiles: [],
        keyStatus: { summary: '已永久保存密钥', vector: '' },
        recallJudge: { running: false, progress: '', modelLabel: 'deepseek-chat', isTavernMain: false },
        inspector: {
            chatId: 'chat_ui_test',
            roleFloor: 108,
            graphVersion: revision,
            activeSpeaker: '阳灿',
            factCount: 2,
            coveredFloorCount: 93,
            pluginHiddenCount: 15,
            npcs: [
                { id: '阳灿', name: '阳灿', aliases: ['阿灿', '小阳'], abilities: ['辨音'] },
                { id: '伦欣桐', name: '伦欣桐', aliases: ['欣桐'], abilities: [] }
            ],
            excludedNpcs: [],
            transam: {
                detected: true, patched: true, presetVersion: '1.5.0.3', activeTier: '4H', coordinated: true, historyFloors: 5,
                kernel: { detected: true, version: '5.0.23.6-ta-core.1.5.0.3', mode: 'yield', active: false, externalVersion: '5.4.5' }
            }
        }
    }),
    async saveConfig(patch) {
        savedPatches.push(patch);
        Object.assign(liveSettings, patch);
    },
    inspectNpc: id => id === '阳灿'
        ? {
            aliases: ['阿灿', '小阳'],
            abilities: ['辨音'],
            aliasMeta: [],
            aliasCandidates: [{ alias: '星灿', count: 1, conflicted: false }],
            items: [{ factId: 'f1', shortId: 'F01', messageId: 89, content: '把红绳钥匙交给你',
                distortedContent: '听说钥匙已丢失', sourceType: 'HEARSAY', isSecret: true }]
        }
        : { aliases: ['欣桐'], abilities: [], aliasMeta: [], aliasCandidates: [], items: [] },
    inspectMatrix: () => ({
        totalFacts: 1,
        npcs: [{ id: '阳灿', name: '阳灿' }, { id: '伦欣桐', name: '伦欣桐' }],
        facts: [{
            factId: 'f1',
            messageId: 89,
            content: '在茶馆交出红绳铜钥匙',
            isSecret: true,
            cells: { '阳灿': { sourceType: 'ACTOR' }, '伦欣桐': null }
        }]
    }),
    getLogs: () => ({
        chatId: 'chat_ui_test',
        summary: { total: 1, recallCount: 1, opCount: 0, ratedCount: 0, unratedRecallCount: 1 },
        entries: [{
            id: 'log_1', kind: 'recall', ts: Date.now(), floor: 93, triggerType: 'normal',
            speaker: '阳灿', queryText: '红绳钥匙', recalledCount: 1, emittedCount: 1, promptChars: 120, elapsedMs: 12,
            items: [{ factId: 'f1', shortId: 'F01', messageId: 89, emitted: true, score: 0.91, effectiveText: '红绳钥匙' }]
        }]
    }),
    getTransAmSummaryApi: () => ({ apiFormat: 'openai', baseUrl: 'https://sub.test/v1', model: 'ta-sub-model', apiKey: 'sk-sub' })
};

assert.equal(sb.mountMemoryWand(mockActions), true);
assert.equal(sb.openMemoryCenter('memories'), true);

const panel = lastPopup.dlg.querySelector('#eg-memory-panel');
for (const file of ['manifest.json', 'package.json']) {
    const {version} = JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
    assert.equal(panel.querySelector('.egm-version').textContent, 'v' + version, file);
}
assert.equal(panel.querySelector('[data-state="headerFloor"]').textContent, '第 108 楼');
assert.equal(panel.querySelectorAll('[role="tab"]').length, 7);
const ovPills = panel.querySelector('[data-state="overviewTaPills"]').textContent;
assert.ok(ovPills.includes('5.0.23.6-ta-core.1.5.0.3') && ovPills.includes('已让权给外置脚本 (5.4.5)'));
assert.ok(ovPills.includes('内核未接管记忆请求'));
assert.equal(panel.querySelector('[data-state="transamPills"]'), null, 'settings must not duplicate Trans-AM pills');
assert.equal(panel.dataset.uiLayout, undefined);
assert.equal(panel.dataset.uiTheme, 'auto', '默认主题应为自动适配');
for (const selector of ['[data-state="quickLayoutBtn"]', '[data-state="sheetLayoutBtn"]',
    '[data-action="toggleUiLayout"]', '[data-action="setUiLayout"]', '[data-ui-layout]']) {
    assert.equal(panel.querySelector(selector), null, selector);
}
assert.deepEqual(panel.querySelectorAll('[role="tab"]').map(t => t.textContent), ['总览','记忆','矩阵','数据','日志','回填','设置']);
assert.equal(panel.querySelectorAll('[data-state="appearanceCard"] .egm-pref-row').length, 3);
for (const key of ['showHaroFab', 'autoHideFabWithTransam']) {
    assert.ok(panel.querySelector(`[data-state="appearanceCard"] [data-config-field="${key}"]`));
}
for (const key of ['includeTags', 'excludeTags', 'includeRegex', 'excludeRegex']) {
    assert.equal(panel.querySelectorAll(`[data-config-field="${key}"]`).length, 1);
    assert.ok(panel.querySelector(`[data-fold="extractRules"] [data-config-field="${key}"]`));
}
assert.equal(panel.querySelector('[data-tab-dot="memories"]').hidden, false, '有疑似候选别名时记忆 Tab 应显示提示点');
assert.equal(panel.querySelector('[data-tab-dot="logs"]').hidden, false, '有未评分召回时日志 Tab 应显示提示点');

// 新增按钮独立于横滑的角色列表，切换角色不会把它挤到屏幕外。
const addPill = panel.querySelector('.egm-npc-add-pill');
assert.equal(addPill.hidden, false);
assert.equal(addPill.closest('[data-wb="npcPills"]'), null);

// 记忆页抽屉默认收起，点击后展开
assert.equal(panel.querySelector('[data-wb="npcManagement"]').dataset.open, 'false');
assert.equal(panel.querySelector('[data-wb="npcManageDrawer"]').dataset.open, 'false');
assert.equal(panel.querySelector('[data-wb="npcCompactName"]').textContent, '阳灿');
assert.ok(panel.querySelector('[data-wb="npcCompactSub"]').textContent.includes('阿灿'));

await panel.dispatch('click', addPill);
assert.equal(panel.querySelector('[data-wb="npcManagement"]').dataset.open, 'true');
await panel.dispatch('click', panel.querySelector('[data-action="toggleNpcManage"]'));
assert.equal(panel.querySelector('[data-wb="npcManageDrawer"]').dataset.open, 'true');

// 回填折叠卡默认收起
assert.equal(panel.querySelector('details[data-fold="extractRules"]').open, false);
assert.equal(panel.querySelector('details[data-fold="floorPreview"]').open, false);

// 多条联动提醒随正文滚动，避免挤掉横屏下的内容区。
const scrollArea = panel.querySelector('.egm-body');
assert.ok(scrollArea.querySelector('[data-state="bridgeBanner"]'));
scrollArea.scrollTop = 540;
sb.refreshMemoryPanel();
assert.equal(scrollArea.scrollTop, 540, '刷新当前页应保留滚动位置');
await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="matrix"]'));
assert.equal(scrollArea.scrollTop, 0, '切换标签后应能看到新页面顶部的操作栏');

// 知情矩阵默认渲染「按事实卡片」视图，并可切换为「矩阵表」
assert.ok(panel.querySelector('.egm-mx-cards'), '矩阵应默认渲染按事实卡片视图');
assert.ok(panel.querySelector('.egm-mx-chip[data-npc-id="阳灿"]'), '卡片视图应展示可点击角色知情胶囊');
await panel.dispatch('click', panel.querySelector('.egm-mx-chip[data-npc-id="阳灿"]'));
assert.equal(panel.querySelector('[data-state="matrixDetail"]').hidden, false, '点击角色知情胶囊应弹出详情');
await panel.dispatch('click', panel.querySelector('[data-action="setMatrixView"][data-matrix-view="table"]'));
assert.ok(panel.querySelector('.egm-matrix-table'), '切换矩阵表后应渲染传统表格');

// 日志「更多 ▾」弹层开关与点击外部关闭
await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="logs"]'));
assert.equal(panel.querySelector('[data-state="logMoreMenu"]').dataset.open, 'false');
await panel.dispatch('click', panel.querySelector('[data-action="toggleLogMore"]'));
assert.equal(panel.querySelector('[data-state="logMoreMenu"]').dataset.open, 'true');
await panel.dispatch('click', panel.querySelector('[data-state="logsSummary"]'));
assert.equal(panel.querySelector('[data-state="logMoreMenu"]').dataset.open, 'false', '点击外部后应自动收起更多菜单');

// 设置页：检查 10 套主题色板、切肤持久化、折叠式 API 卡及导入三红副 API 自动展开
await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="settings"]'));
const settingsPicker = panel.querySelector('[data-state="appearanceCard"] [data-action="toggleQuickTheme"]');
assert.ok(settingsPicker, '外观设置入口打开同一个配色面板');
const settingsSwatches = panel.querySelectorAll('[data-state="quickThemeMenu"] [data-action="setUiTheme"]');
assert.equal(settingsSwatches.length, ALL_THEMES.length, '设置页必须展示全部 10 套主题色板');

await panel.dispatch('click', panel.querySelector('[data-action="toggleQuickTheme"]'));
assert.equal(panel.querySelector('[data-state="quickThemeMenu"]').dataset.open, 'true');
await panel.dispatch('click', panel.querySelector('[data-state="quickThemeMenu"] [data-ui-theme="paper-light"]'));
assert.equal(panel.dataset.uiTheme, 'paper-light');
assert.equal(liveSettings.uiTheme, 'paper-light');
assert.equal(panel.querySelector('[data-state="activeThemePill"]').textContent, '柔光浅纸');
assert.equal(panel.querySelector('[data-state="quickThemeMenu"]').dataset.open, 'false');

await panel.dispatch('click', settingsPicker);
assert.equal(panel.querySelector('[data-state="quickThemeMenu"]').dataset.open, 'true');
await panel.dispatch('click', panel.querySelector('[data-state="quickThemeMenu"] [data-ui-theme="haro-mint"]'));
assert.equal(panel.dataset.uiTheme, 'haro-mint');
assert.equal(panel.querySelector('[data-state="activeThemePill"]').textContent, '哈罗翠绿');

const sumApiSec = panel.querySelector('[data-api="summary"]');
assert.equal(sumApiSec.dataset.expanded, 'false', '总结 API 卡应默认收起为单行摘要');
assert.ok(sumApiSec.querySelector('[data-state="apiBrief"]').textContent.includes('deepseek-chat'));
await panel.dispatch('click', sumApiSec.querySelector('[data-action="toggleApiCard"]'));
assert.equal(sumApiSec.dataset.expanded, 'true', '点击配置后总结 API 卡展开');
await panel.dispatch('click', sumApiSec.querySelector('[data-action="toggleApiCard"]'));
assert.equal(sumApiSec.dataset.expanded, 'false');
await panel.dispatch('click', sumApiSec.querySelector('[data-action="importTransamSubApi"]'));
assert.equal(sumApiSec.dataset.expanded, 'true', '读取三红副 API 后应自动展开总结 API 表单方便保存');

// Changing theme should not reset the user's matrix view or expand unrelated cards.
assert.ok(savedPatches.every(p => !Object.hasOwn(p, 'uiLayout')));
assert.equal(panel.querySelector('details[data-fold="extractRules"]').open, false);
assert.equal(panel.querySelector('details[data-fold="floorPreview"]').open, false);
await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="matrix"]'));
assert.ok(panel.querySelector('.egm-matrix-table'));
await panel.dispatch('click', panel.querySelector('[data-action="setMatrixView"][data-matrix-view="cards"]'));
assert.ok(panel.querySelector('.egm-mx-cards'));

// A modal confirmation can span host updates, including a different graph revision.
await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="memories"]'));
let calls = 0;
mockActions.deleteFact = async () => { calls++; return false; };
let resolvePrompt, preview;
sb.askConfirmation = (_, title, text, label, options) => new Promise(resolve => {
    resolvePrompt = resolve;
    preview = options.quote;
});
const removeFact = () => panel.dispatch('click', panel.querySelector('[data-action="deleteFact"]'));
const waiting = removeFact();
assert.equal(panel.querySelector('.egm-memory-text').textContent, '听说钥匙已丢失');
assert.equal(preview, '客观事实 · 第 89 楼 · F01\n把红绳钥匙交给你');
assert.equal(typeof resolvePrompt, 'function');
revision++;
resolvePrompt(true);
await waiting;
assert.equal(calls, 0);
const notice = panel.querySelector('[data-state="notice"]');
assert.match(notice.textContent, /重新核对/);
await panel.dispatch('click', panel.querySelector('[data-action="dismissNotice"]'));
assert.equal(notice.textContent, '');
sb.askConfirmation = async () => true;
await removeFact();
assert.equal(calls, 1);
assert.match(notice.textContent, /未删除/, '写入被拒绝时不能误报成功');

console.log('[PASS] verify_ui_themes_and_layouts: 10 themes, legacy settings cleanup, drawers, collapsible APIs & matrix dual-view all passed');
