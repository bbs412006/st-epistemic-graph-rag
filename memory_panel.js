import { Popup, POPUP_TYPE } from '../../../popup.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from './haro_assets.js';
import { renderRelationChart, destroyRelationChart } from './relation_chart.js';

import { icon as panelIcon, harbor, syncHostTone } from './ui_art.js';
import { askConfirmation, dismissConfirmation } from './ui_dialogs.js';
import { mountScroll } from './ui_scroll.js';
import { mountChoices } from './ui_choices.js';
import { playPanelMotion } from './ui_motion.js';
import { showSource, storySource } from './ui_profile_source.js';
import { matchesWriteRow } from './write_audit.js';
import { relationPolarityLabel } from './relation_history.js';

const PANEL_VERSION = '4.0.0';
const egIcon = key => typeof panelIcon === 'function' ? panelIcon(key) : '';
let choices = null;
let scrollUI = null;
let mountedPanel = null;

const MENU_ID = 'eg-memory-wand-entry';
const ROOT_ID = 'eg-memory-panel';
const VALID_TABS = new Set(['overview', 'memories', 'matrix', 'data', 'logs', 'backfill', 'settings']);
const UI_THEMES = [
    { id: 'auto', name: '自动适配', swatch: 'linear-gradient(135deg,#e07c9c 50%,#7c9cff 50%)', desc: '三红联调自动玫红，独立自动星蓝' },
    { id: 'transam', name: '三红炽玫', swatch: '#e07c9c', desc: 'TRANS-AM 玫瑰绯红' },
    { id: 'haro-blue', name: '哈罗星蓝', swatch: '#7c9cff', desc: '经典哈罗星穹蓝' },
    { id: 'haro-mint', name: '哈罗翠绿', swatch: '#34d399', desc: '经典高达哈罗绿' },
    { id: 'sakura-glow', name: '樱粉柔雾', swatch: '#f472b6', desc: '柔和樱花粉调' },
    { id: 'amber-gold', name: '琥珀暖金', swatch: '#f59e0b', desc: '深夜护眼暖金' },
    { id: 'violet-nebula', name: '星云紫罗', swatch: '#a78bfa', desc: '静谧紫罗兰星云' },
    { id: 'cyan-mech', name: '赛博青光', swatch: '#22d3ee', desc: '冰青机甲光感' },
    { id: 'slate-minimal', name: '极简冷灰', swatch: '#94a3b8', desc: '低饱和纯净冷灰' },
    { id: 'paper-light', name: '柔光浅纸', swatch: '#f3efe6', desc: '日间柔和浅纸模式' }
];
const VALID_UI_THEMES = new Set(UI_THEMES.map(t => t.id));
let matrixOnlySecret = false;
let matrixViewMode = 'cards';
let matrixDetailChatId = '';
let auditReportChatId = '';
let logFilter = 'all';
let logSearchQuery = '';
const logDetailOpenState = new Map();
const logPromptOpenState = new Map();
let logsRenderedChatId = '';
let fallbackUiTheme = 'auto';
let npcManageOpen = false;
let profileEditOpen = false;
let addNpcOpen = false;
let addFactOpen = false;
let logMoreOpen = false;
let quickThemeOpen = false;
let activeHelpTrigger = null;
let helpPopoverScrollTop = 0;
let imeComposing = false;
const ACTION_HANDLED = Symbol('handled');
const ACTION_NEEDS_REFRESH = Symbol('needsRefresh');
const apiKinds = ['summary', 'analysis', 'vector', 'rerank'];
const apiExpandedState = { summary: false, analysis: false, vector: false, rerank: false };
const apiScopes = {
    summary: '后台建图 · 回填 · 补缺',
    analysis: '补档 · 结晶 · 评分 · 底稿脱敏',
    vector: '向量化 · 语义召回',
    rerank: '专业精排 / 独立 LLM 精排'
};
const apiScopeDetails = {
    summary: '用于后台静默建图、局部补抽、失败重试、老存档回填、三红归档补缺与单人物补缺。',
    analysis: '用于智能补缺时的角色补档、世界书建档与同步、角色阶段结晶、协同共存大总结的精细宏观底稿脱敏拆分、回复后的召回 AI 评分（未单配精排接口时兼任精排）。',
    vector: '用于记忆和查询文本向量化、语义召回、旧记忆补齐向量及向量空间校验。默认关闭，纯本地即可正常运行。',
    rerank: '用于正文生成前的召回候选精排，支持专业精排模型（/v1/rerank，通常 <1 秒）或独立快速 LLM；清空地址与模型并保存后恢复沿用记忆分析接口。'
};
const thinkingLevels = {default:'跟随模型', minimal:'最低', low:'低', medium:'中', high:'高', xhigh:'极高'};

function resolveUiTheme(state) {
    const raw = state?.settings?.uiTheme;
    if (VALID_UI_THEMES.has(raw)) {
        fallbackUiTheme = raw;
        return raw;
    }
    return fallbackUiTheme;
}

function themeLabelById(id) {
    return UI_THEMES.find(t => t.id === id)?.name || '自动适配';
}

function apiBriefText(kind, config = {}, state = {}) {
    const vector = kind === 'vector';
    const rerank = kind === 'rerank';
    const level = thinkingLevels[config.thinkingLevel];
    const mode = config?.mode || (vector ? 'disabled' : kind === 'analysis' ? 'inherit' : rerank ? 'rerank-api' : 'tavern');
    const isRerankApi = mode === 'rerank-api';
    const isLlm = !vector && !isRerankApi;
    const effectiveMode = mode === 'inherit' && kind === 'analysis' ? (state.summaryApi?.mode || 'tavern') : mode;
    const streamLabel = isLlm && config.stream === true && effectiveMode !== 'tavern' ? ' · 流式传输' : '';
    const limit = (isLlm && config.maxOutputTokens ? ` · 上限 ${config.maxOutputTokens}` : '') +
        (!isLlm ? '' : config.disableThinking ? ' · 请求关闭思考' : level ? ' · 思考等级 ' + level : '') +
        streamLabel;
    if (mode === 'inherit' && kind === 'analysis') {
        const {mode:source, model, profileId} = state.summaryApi || {};
        const label = source === 'profile' ? state.profiles?.find(p=>p.id===profileId)?.name || '酒馆连接档'
            : source === 'openai-compatible' ? model : '酒馆主模型';
        return '复用建图连接 · ' + label + limit;
    }
    if (mode === 'disabled') return '';
    if (mode === 'tavern') return '复用酒馆当前主模型' + limit;
    if (mode === 'profile') {
        const profiles = state?.profiles || [];
        const matched = profiles.find(p => p.id === config?.profileId);
        return matched ? `连接档 · ${matched.name}${limit}` : '酒馆连接档（未选择）';
    }
    const baseUrl = String(config?.baseUrl || '').trim();
    const model = String(config?.model || '').trim();
    if (rerank && !baseUrl && !model) return '未配置（沿用记忆分析接口）';
    if (isRerankApi) return model ? `专业精排 · ${model}` : '专业精排（待填模型）';
    const fmt = config?.apiFormat === 'google' ? 'Google 原生' : (config?.apiFormat === 'openai' ? 'OpenAI 兼容' : '自定义副 API');
    return model ? `${fmt} · ${model}${limit}` : `${fmt}（待填模型）`;
}

const promptDrafts = new Map();
const PROMPT_GROUP_META = {
    build: { title: '建图提示词', keys: ['inlineGraph', 'inlineGraphLight', 'silentExtract'] },
    recall: { title: '视角与召回提示词', keys: ['perspectiveGuard', 'recallSingleRules', 'recallSceneRules'] },
    recallAdvanced: { title: '大事件折叠提示词', keys: ['episodeConsolidate'] },
    rerank: { title: '副 API 精排提示词', keys: ['llmRerank'] },
    backfill: { title: '回填与补缺提示词', keys: ['backfillExtract', 'grantReview', 'relationReview', 'profileReview'] },
    loreProfile: { title: '世界书建档提示词', keys: ['loreProfileSync'] },
    chapter: { title: '主观阶段结晶提示词', keys: ['chapterConsolidate'] },
    npcRepair: { title: '单人物智能补缺提示词', keys: ['npcRepair'] },
    judge: { title: '召回 AI 评分提示词', keys: ['recallJudge'] },
    chronicle: { title: '每楼纪要提示词', keys: ['floorChronicle'] }
};

function getPromptEntryMap(state) {
    const list = Array.isArray(state?.prompts) && state.prompts.length
        ? state.prompts
        : (typeof actions?.getPromptCatalog === 'function' ? actions.getPromptCatalog() : []);
    return new Map((Array.isArray(list) ? list : []).filter(item => item && item.key).map(item => [item.key, item]));
}

function promptItemBodyHtml(entry) {
    const isDirty = promptDrafts.has(entry.key);
    const value = isDirty ? promptDrafts.get(entry.key) : String(entry.value ?? '');
    const varsHtml = Array.isArray(entry.placeholders) && entry.placeholders.length
        ? `<div class="egm-prompt-vars">可用变量：${entry.placeholders.map(v => `<code>${escapeHtml(v)}</code>`).join(' ')}</div>`
        : '';
    return `<div class="egm-prompt-body">
      ${entry.description ? `<p class="egm-hint-text egm-prompt-desc">${escapeHtml(entry.description)}</p>` : ''}
      ${varsHtml}
      <textarea class="text_pole egm-prompt-textarea" rows="6" spellcheck="false" data-prompt-editor="${escapeHtml(entry.key)}" aria-label="${escapeHtml(entry.label)}">${escapeHtml(value)}</textarea>
      <div class="egm-prompt-foot">
        <span class="egm-prompt-chars" data-prompt-chars="${escapeHtml(entry.key)}">${value.length} 字</span>
        <div class="egm-actions egm-prompt-actions">
          <button class="menu_button egm-btn-sm" type="button" data-action="copyPrompt" data-prompt-key="${escapeHtml(entry.key)}">复制</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="resetPrompt" data-prompt-key="${escapeHtml(entry.key)}" ${(!entry.isCustom && !isDirty) ? 'disabled' : ''}>恢复默认</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="savePrompt" data-prompt-key="${escapeHtml(entry.key)}">保存提示词</button>
        </div>
      </div>
    </div>`;
}

function promptGroupFoldHtml(group, state, { card = false } = {}) {
    const meta = PROMPT_GROUP_META[group];
    if (!meta) return '';
    const map = getPromptEntryMap(state);
    const entries = meta.keys.map(key => map.get(key)).filter(Boolean);
    if (!entries.length) return '';
    const single = entries.length === 1;
    const customCount = entries.filter(e => e.isCustom).length;
    const dirtyCount = entries.filter(e => promptDrafts.has(e.key)).length;
    const badgeText = single
        ? (dirtyCount ? '未保存' : (customCount ? '已自定义' : '默认'))
        : (dirtyCount ? `${entries.length} 项 · 未保存` : (customCount ? `${entries.length} 项 · ${customCount} 项已改` : `${entries.length} 项 · 默认`));
    const badgeClass = dirtyCount ? 'is-warn' : (customCount ? 'is-accent' : '');

    const content = single
        ? `<div class="egm-prompt-item is-single" data-prompt-item="${escapeHtml(entries[0].key)}">${promptItemBodyHtml(entries[0])}</div>`
        : `<div class="egm-prompt-list">${entries.map(entry => {
            const isDirty = promptDrafts.has(entry.key);
            const stText = isDirty ? '未保存' : (entry.isCustom ? '已自定义' : '默认');
            const stCls = isDirty ? 'is-warn' : (entry.isCustom ? 'is-accent' : '');
            return `<details class="egm-prompt-item" data-prompt-item="${escapeHtml(entry.key)}">
              <summary class="egm-prompt-item-summary">
                <span class="egm-prompt-item-title">${escapeHtml(entry.label)}</span>
                <span class="egm-ta-pill ${stCls}" data-prompt-status="${escapeHtml(entry.key)}">${stText}</span>
              </summary>
              ${promptItemBodyHtml(entry)}
            </details>`;
        }).join('')}</div>`;

    if (card) {
        return `<details class="egm-settings-card egm-fold-card egm-prompt-fold" data-fold="promptGroup_${group}" data-prompt-group="${group}">
          <summary class="egm-fold-summary">
            <span class="egm-section-title">${egIcon('edit')}${escapeHtml(meta.title)}</span>
            <span class="egm-ta-pill ${badgeClass}" data-prompt-group-badge="${group}">${badgeText}</span>
          </summary>
          <div class="egm-fold-body">${content}</div>
        </details>`;
    }
    return `<details class="egm-pref-fold egm-prompt-fold" data-fold="promptGroup_${group}" data-prompt-group="${group}">
      <summary class="egm-prompt-fold-summary">
        <span>${escapeHtml(meta.title)}</span>
        <span class="egm-ta-pill ${badgeClass}" data-prompt-group-badge="${group}" ${single ? `data-prompt-status="${escapeHtml(entries[0].key)}"` : ''}>${badgeText}</span>
      </summary>
      ${content}
    </details>`;
}

function syncPromptEditors(panel, state) {
    if (!panel) return;
    const map = getPromptEntryMap(state);
    if (!map.size) return;
    for (const [key, entry] of map) {
        const isDirty = promptDrafts.has(key);
        const expected = isDirty ? promptDrafts.get(key) : String(entry.value ?? '');
        const textarea = panel.querySelector(`[data-prompt-editor="${key}"]`);
        if (textarea && !isDirty && document.activeElement !== textarea && textarea.value !== expected) {
            textarea.value = expected;
        }
        const liveLen = textarea ? textarea.value.length : expected.length;
        const charsNode = panel.querySelector(`[data-prompt-chars="${key}"]`);
        if (charsNode) charsNode.textContent = `${liveLen} 字`;
        const statusText = isDirty ? '未保存' : (entry.isCustom ? '已自定义' : '默认');
        const statusCls = `egm-ta-pill ${isDirty ? 'is-warn' : (entry.isCustom ? 'is-accent' : '')}`.trim();
        for (const badge of panel.querySelectorAll(`[data-prompt-status="${key}"]`)) {
            badge.textContent = statusText;
            badge.className = statusCls;
        }
        const resetBtn = panel.querySelector(`[data-action="resetPrompt"][data-prompt-key="${key}"]`);
        if (resetBtn) resetBtn.disabled = !entry.isCustom && !isDirty;
    }
    for (const [group, meta] of Object.entries(PROMPT_GROUP_META)) {
        const entries = meta.keys.map(key => map.get(key)).filter(Boolean);
        if (!entries.length) continue;
        const badge = panel.querySelector(`[data-prompt-group-badge="${group}"]`);
        if (!badge) continue;
        const customCount = entries.filter(e => e.isCustom).length;
        const dirtyCount = entries.filter(e => promptDrafts.has(e.key)).length;
        const single = entries.length === 1;
        badge.textContent = single
            ? (dirtyCount ? '未保存' : (customCount ? '已自定义' : '默认'))
            : (dirtyCount ? `${entries.length} 项 · 未保存` : (customCount ? `${entries.length} 项 · ${customCount} 项已改` : `${entries.length} 项 · 默认`));
        badge.className = `egm-ta-pill ${dirtyCount ? 'is-warn' : (customCount ? 'is-accent' : '')}`.trim();
    }
}

let actions = null;
let popup = null;
let apiDirty = { summary: false, analysis: false, vector: false, rerank: false };
let pendingMetaSave = null;
let activeTab = 'memories';
let selectedNpcId = '';
let panelPersonaKey = '';
let relationEdit = null;
let commitmentEdit = null;
let matrixSection = 'knowledge';
let relationFloor = null;
let relationFocusId = '';
let mountedChart = null;
let matrixColumnObserver = null;
let memorySearchQuery = '';
let memoryFilter = 'all';
let noticeTimer = null;
let dataSection = 'all';
let dataSearchQuery = '';
let dataFactFilter = 'all';
let dataPageIdx = 0;
let dataDbInventory = null;
let dataDbLoading = false;
let dataRenderedChatId = '';
const chronicleExpandedFloors = new Set();
let chronicleEditingFloor = null;

const isApiDirty = () => apiKinds.some(kind=>apiDirty[kind]);
const graphApiDirty = () => apiDirty.summary || apiDirty.vector;
const analysisApiDirty = () => apiDirty.analysis || (apiDirty.summary && actions.getState().analysisApi?.mode === 'inherit');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function parseTagList(raw) {
    return String(raw || '')
        .split(/[,，、]/)
        .map(s => s.trim())
        .filter(Boolean);
}

function personLabel(id, persona) {
    if (id && id === persona?.id) return persona.name;
    return /^@user:/i.test(id || '') ? '主角' : id;
}

function sourceTypeLabel(sourceType, sourceId, persona) {
    const sourceNpc = personLabel(sourceId, persona);
    if (sourceType === 'ACTOR') return '亲身经历';
    if (sourceType === 'WITNESS') return '亲眼目击';
    if (sourceType === 'INFERRED') return '线索推测';
    if (sourceType === 'RUMOR_FALSE') return `轻信传言${sourceNpc ? `(${sourceNpc})` : ''}`;
    if (sourceType === 'HEARSAY') return `听闻转述${sourceNpc ? `(${sourceNpc})` : ''}`;
    return sourceType || '已知';
}

function queryBoostLabels(b) {
    const labels = [];
    if (Number.isFinite(b.turnBoost) && b.turnBoost > 0) labels.push('本轮提问+' + b.turnBoost);
    if (Number.isFinite(b.referenceBoost) && b.referenceBoost > 0) labels.push('近期指代+' + b.referenceBoost);
    return labels;
}

function formatProbeStatus(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (value === 'idle') return '未检测';
    if (value === 'probing') return '检测中';
    if (value === 'error' || value.startsWith('error:')) {
        const detail = value.slice(6).trim();
        return detail ? `检测失败（${detail}）` : '检测失败';
    }
    if (value === 'mismatch' || value.startsWith('mismatch:')) {
        const detail = value.slice(9).trim();
        return detail ? `空间不匹配（${detail}）` : '空间不匹配';
    }
    if (value === 'skipped' || value.startsWith('skipped:')) {
        const detail = value.slice(8).trim();
        return detail ? `已跳过（${detail}）` : '已跳过';
    }
    const matchedMatch = value.match(/^matched(?:\s*\((\d+)\))?$/);
    if (matchedMatch) return matchedMatch[1] ? `已匹配（${matchedMatch[1]} 条）` : '已匹配';
    const forcedMatch = value.match(/^forced(?:\s*\((\d+)\))?$/);
    if (forcedMatch) return forcedMatch[1] ? `已强制沿用（${forcedMatch[1]} 条）` : '已强制沿用';
    return value;
}

function root() {
    return popup?.dlg?.querySelector(`#${ROOT_ID}`) || null;
}

function setNotice(text, kind = '', autoClearMs = 3200) {
    const node = root()?.querySelector('[data-state="notice"]');
    if (!node) return;
    if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
    }
    node.textContent = text || '';
    node.title = text || '';
    node.dataset.kind = kind;
    if (text && autoClearMs > 0 && kind === 'ok') {
        noticeTimer = setTimeout(() => {
            if (node.isConnected && node.textContent === text) {
                node.textContent = '';
                node.title = '';
                node.dataset.kind = '';
            }
        }, autoClearMs);
    }
}

// Modal prompts yield to the host. Never carry a pending decision across
// a conversation switch, Persona switch, selection change or revision.
function confirmationScope() {
    const {inspector: s = {}, running} = actions.getState();
    return JSON.stringify([s.chatId, s.persona?.id, s.persona?.name, s.graphVersion, s.roleFloor, running,
        activeTab, selectedNpcId]);
}

async function confirmChange(title, text, label, options) {
    const panel = root();
    if (!panel) return false;
    const scope = confirmationScope();
    const yes = await askConfirmation(panel, title, text, label, options);
    if (!yes || root() !== panel) return false;
    if (confirmationScope() === scope) return true;
    setNotice('聊天、角色或记忆已变化，请重新核对。','warn');
    return false;
}

let liveBarSignature = '';
let liveJumpHighlightTimer = null;
let liveBarMeasureRaf = 0;

function releasePanel() {
    if (mountedPanel && typeof dismissConfirmation === 'function') dismissConfirmation(mountedPanel);
    choices?.destroy();
    scrollUI?.destroy();
    choices = scrollUI = mountedPanel = null;
    imeComposing = false;
    liveBarSignature = '';
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    if (liveJumpHighlightTimer) clearTimeout(liveJumpHighlightTimer);
    liveJumpHighlightTimer = null;
    if (liveBarMeasureRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(liveBarMeasureRaf);
    liveBarMeasureRaf = 0;
}

function buildArchivePolicyDiagram(kind) {
    const svgHead = '<svg class="egm-policy-svg" viewBox="0 0 360 88" role="img" aria-hidden="true" focusable="false">';
    const leftHaro =
        '<rect x="6" y="61" width="102" height="21" rx="5" class="egm-svg-box-accent"/>' +
        '<text x="57" y="75" text-anchor="middle" class="egm-svg-label-accent">哈罗知情图谱</text>';
    if (kind === 'coexist') {
        return svgHead +
            // Left top: TransAm summary with 2 public lines + 1 secret line
            '<rect x="6" y="6" width="102" height="50" rx="6" class="egm-svg-box"/>' +
            '<text x="57" y="18" text-anchor="middle" class="egm-svg-title">三红大总结</text>' +
            '<rect x="13" y="23" width="88" height="8" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="57" y="29.5" text-anchor="middle" class="egm-svg-tiny">宏观脉络 / 背景</text>' +
            '<rect x="13" y="33" width="88" height="8" rx="3" class="egm-svg-bar-danger"/>' +
            '<text x="57" y="39.5" text-anchor="middle" class="egm-svg-tiny-danger">🔒 角色未知秘密</text>' +
            '<rect x="13" y="43" width="88" height="8" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="57" y="49.5" text-anchor="middle" class="egm-svg-tiny">无视角世界大事</text>' +
            leftHaro +
            // Connectors
            '<path d="M108 31 H133 M225 31 H246" class="egm-svg-arrow"/>' +
            '<path d="M242 28 L247 31 L242 34" class="egm-svg-head"/>' +
            '<path d="M108 71 H246" class="egm-svg-arrow-accent"/>' +
            '<path d="M242 68 L247 71 L242 74" class="egm-svg-head-accent"/>' +
            // Middle gate: Plan C one-time analysisApi split + local 0ms safety net
            '<rect x="135" y="8" width="90" height="46" rx="7" class="egm-svg-gate-ok"/>' +
            '<text x="180" y="21" text-anchor="middle" class="egm-svg-gate-title">分析API一次拆分</text>' +
            '<text x="180" y="33" text-anchor="middle" class="egm-svg-sub">归档缓存 · 出站0ms</text>' +
            '<rect x="143" y="39" width="74" height="10" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="180" y="46.5" text-anchor="middle" class="egm-svg-tiny">剥离秘密 + 本地兜底</text>' +
            // Right output: Sent to model
            '<rect x="249" y="6" width="105" height="76" rx="6" class="egm-svg-out"/>' +
            '<text x="301" y="18" text-anchor="middle" class="egm-svg-title">发给模型</text>' +
            '<rect x="256" y="23" width="91" height="12" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="301" y="31.5" text-anchor="middle" class="egm-svg-tiny">纯净宏观底稿（无黑洞）</text>' +
            '<rect x="256" y="38" width="91" height="12" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="301" y="46.5" text-anchor="middle" class="egm-svg-tiny-warn">已知私密按视角拼回</text>' +
            '<rect x="256" y="54" width="91" height="22" rx="4" class="egm-svg-box-accent"/>' +
            '<text x="301" y="68" text-anchor="middle" class="egm-svg-label-accent">角色记忆 · 关系</text>' +
            '</svg>';
    }
    if (kind === 'compatible') {
        return svgHead +
            '<rect x="6" y="6" width="102" height="50" rx="6" class="egm-svg-box"/>' +
            '<text x="57" y="18" text-anchor="middle" class="egm-svg-title">三红大总结</text>' +
            '<rect x="13" y="23" width="88" height="13" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="57" y="32" text-anchor="middle" class="egm-svg-tiny">✓ 哈罗已建图段</text>' +
            '<rect x="13" y="39" width="88" height="12" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="57" y="47.5" text-anchor="middle" class="egm-svg-tiny-warn">△ 未建图缺口段</text>' +
            leftHaro +
            '<path d="M108 31 H133 M225 45 H246" class="egm-svg-arrow"/>' +
            '<path d="M242 42 L247 45 L242 48" class="egm-svg-head"/>' +
            '<path d="M108 71 H246" class="egm-svg-arrow-accent"/>' +
            '<path d="M242 68 L247 71 L242 74" class="egm-svg-head-accent"/>' +
            '<rect x="135" y="8" width="90" height="46" rx="7" class="egm-svg-gate"/>' +
            '<text x="180" y="22" text-anchor="middle" class="egm-svg-gate-title">✂ 智能交接</text>' +
            '<text x="180" y="34" text-anchor="middle" class="egm-svg-sub">✕ 已覆盖自动裁掉</text>' +
            '<text x="180" y="47" text-anchor="middle" class="egm-svg-tiny-warn">仅放行缺口补漏</text>' +
            '<rect x="249" y="6" width="105" height="76" rx="6" class="egm-svg-out"/>' +
            '<text x="301" y="18" text-anchor="middle" class="egm-svg-title">发给模型</text>' +
            '<rect x="256" y="23" width="91" height="13" rx="3" class="egm-svg-bar-ghost"/>' +
            '<text x="301" y="32" text-anchor="middle" class="egm-svg-sub">已覆盖段已省去</text>' +
            '<rect x="256" y="39" width="91" height="13" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="301" y="48" text-anchor="middle" class="egm-svg-tiny-warn">仅留缺口段兜底</text>' +
            '<rect x="256" y="56" width="91" height="20" rx="4" class="egm-svg-box-accent"/>' +
            '<text x="301" y="69" text-anchor="middle" class="egm-svg-label-accent">哈罗精准召回</text>' +
            '</svg>';
    }
    if (kind === 'annotated') {
        return svgHead +
            '<rect x="6" y="6" width="102" height="50" rx="6" class="egm-svg-box"/>' +
            '<text x="57" y="18" text-anchor="middle" class="egm-svg-title">三红大总结</text>' +
            '<rect x="13" y="23" width="88" height="13" rx="3" class="egm-svg-bar-ok"/>' +
            '<text x="57" y="32" text-anchor="middle" class="egm-svg-tiny">✓ 哈罗已建图段</text>' +
            '<rect x="13" y="39" width="88" height="12" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="57" y="47.5" text-anchor="middle" class="egm-svg-tiny-warn">△ 未建图缺口段</text>' +
            leftHaro +
            '<path d="M108 31 H133 M225 41 H246" class="egm-svg-arrow"/>' +
            '<path d="M242 38 L247 41 L242 44" class="egm-svg-head"/>' +
            '<path d="M108 71 H246" class="egm-svg-arrow-accent"/>' +
            '<path d="M242 68 L247 71 L242 74" class="egm-svg-head-accent"/>' +
            '<rect x="135" y="8" width="90" height="46" rx="7" class="egm-svg-gate-warn"/>' +
            '<text x="180" y="22" text-anchor="middle" class="egm-svg-gate-title">✂ 交接 + 🏷 加注</text>' +
            '<text x="180" y="34" text-anchor="middle" class="egm-svg-sub">裁掉已覆盖内容</text>' +
            '<text x="180" y="47" text-anchor="middle" class="egm-svg-tiny-warn">缺口贴防串戏签</text>' +
            '<rect x="249" y="6" width="105" height="76" rx="6" class="egm-svg-out"/>' +
            '<text x="301" y="18" text-anchor="middle" class="egm-svg-title">发给模型</text>' +
            '<rect x="256" y="23" width="91" height="13" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="301" y="32" text-anchor="middle" class="egm-svg-tiny-warn">⚠ 仅作者视角提醒</text>' +
            '<rect x="256" y="39" width="91" height="13" rx="3" class="egm-svg-bar-warn"/>' +
            '<text x="301" y="48" text-anchor="middle" class="egm-svg-tiny-warn">缺口原摘要</text>' +
            '<rect x="256" y="56" width="91" height="20" rx="4" class="egm-svg-box-accent"/>' +
            '<text x="301" y="69" text-anchor="middle" class="egm-svg-label-accent">哈罗精准召回</text>' +
            '</svg>';
    }
    return svgHead +
        '<rect x="6" y="6" width="102" height="50" rx="6" class="egm-svg-box"/>' +
        '<text x="57" y="18" text-anchor="middle" class="egm-svg-title">三红大总结</text>' +
        '<rect x="13" y="24" width="88" height="7" rx="3" class="egm-svg-bar-ghost"/>' +
        '<rect x="13" y="34" width="88" height="7" rx="3" class="egm-svg-bar-ghost"/>' +
        '<rect x="13" y="44" width="88" height="7" rx="3" class="egm-svg-bar-ghost"/>' +
        leftHaro +
        '<path d="M108 31 H133" class="egm-svg-arrow"/>' +
        '<path d="M108 71 H246" class="egm-svg-arrow-accent"/>' +
        '<path d="M242 68 L247 71 L242 74" class="egm-svg-head-accent"/>' +
        '<rect x="135" y="8" width="90" height="46" rx="7" class="egm-svg-gate-danger"/>' +
        '<text x="180" y="24" text-anchor="middle" class="egm-svg-tiny-danger">🛡 严格隔离墙</text>' +
        '<text x="180" y="37" text-anchor="middle" class="egm-svg-sub">全局摘要整段隐藏</text>' +
        '<text x="180" y="49" text-anchor="middle" class="egm-svg-tiny-danger">✕ 绝不送入模型</text>' +
        '<rect x="249" y="6" width="105" height="76" rx="6" class="egm-svg-out"/>' +
        '<text x="301" y="18" text-anchor="middle" class="egm-svg-title">发给模型</text>' +
        '<rect x="256" y="23" width="91" height="20" rx="3" class="egm-svg-bar-ghost"/>' +
        '<text x="301" y="36" text-anchor="middle" class="egm-svg-sub">三红大总结已隐藏</text>' +
        '<rect x="256" y="47" width="91" height="29" rx="4" class="egm-svg-box-accent"/>' +
        '<text x="301" y="60" text-anchor="middle" class="egm-svg-label-accent">100% 哈罗视角</text>' +
        '<text x="301" y="71" text-anchor="middle" class="egm-svg-sub">仅角色亲历与已知</text>' +
        '</svg>';
}

function buildArchivePolicyGuideHtml(panel) {
    const current = panel?.querySelector?.('[data-config-field="transamArchivePolicy"]')?.value || 'compatible';
    const items = [
        {
            id: 'coexist',
            title: '协同共存',
            tag: '不丢宏观 · 分析API精细去密',
            tone: 'ok',
            desc: '保留三红大总结里的世界观、背景与无视角大事；三红归档时由「记忆分析接口」后台一次性拆成纯净宏观底稿与受控私密子句并永久缓存，出站 0ms 按当前角色/群像知情拼装且不留黑洞占位符（本地规则做双保险；未配副接口或关闭精细开关时自动走纯本地 0-API 句级遮蔽）。',
            metrics: ['宏观背景 ★★★★★', '防剧透 ★★★★★', '出站延迟 0ms', '补缺打扰 极低'],
            fit: '长篇群像、世界观复杂、希望三红管大纲 + 哈罗管私密与角色认知。'
        },
        {
            id: 'compatible',
            title: '智能交接',
            tag: '默认 · 最省 Token',
            tone: 'accent',
            desc: '哈罗实时或回填已完整覆盖的楼层，出站自动从三红大总结中裁除，避免同一段剧情重复占上下文；只有尚未覆盖的缺口段保留三红原摘要兜底。',
            metrics: ['宏观背景 ★★★☆☆', '防剧透 ★★★★☆', '省 Token ★★★★★', '补缺提醒 按缺口'],
            fit: '重视上下文长度与费用，希望旧剧情主要由哈罗视角精准召回。'
        },
        {
            id: 'annotated',
            title: '智能交接并加注',
            tag: '缺口防串戏',
            tone: 'warn',
            desc: '与「智能交接」同样裁除已覆盖段落，但在保留的未建图缺口处自动附带「仅作作者背景参考，未证实前角色不知情」的边界提示。',
            metrics: ['宏观背景 ★★★☆☆', '防剧透 ★★★★☆', '省 Token ★★★★☆', '补缺提醒 按缺口'],
            fit: '暂时不想补齐旧缺口，又担心未建图段落让角色提前串戏。'
        },
        {
            id: 'strict',
            title: '严格隔离',
            tag: '极致防剧透',
            tone: 'danger',
            desc: '出站一律屏蔽全部三红大总结正文，模型仅看到近期原文与哈罗按角色知情边界召回的记忆，彻底切断任何全局摘要泄漏途径。',
            metrics: ['宏观背景 ★☆☆☆☆', '防剧透 ★★★★★', '省 Token ★★★★★', '依赖建图 高'],
            fit: '强推理、谍战、狼人杀、身份隐藏等零容忍剧透的剧本。'
        }
    ];
    return `<div class="egm-policy-guide">
      <div class="egm-policy-lead"><strong>核心分工：</strong>三红大总结负责「宏观骨架与世界背景」，哈罗图谱负责「角色私密、关系与知情边界」。</div>
      ${items.map(item => `
        <article class="egm-policy-card is-${item.tone}${current === item.id ? ' is-current' : ''}" data-policy-card="${item.id}">
          <header class="egm-policy-head">
            <span class="egm-policy-title">${escapeHtml(item.title)}</span>
            <span class="egm-policy-badges">
              ${current === item.id ? '<span class="egm-policy-now">当前使用</span>' : ''}
              <span class="egm-policy-tag">${escapeHtml(item.tag)}</span>
            </span>
          </header>
          <div class="egm-policy-diagram">${buildArchivePolicyDiagram(item.id)}</div>
          <p class="egm-policy-desc">${escapeHtml(item.desc)}</p>
          <div class="egm-policy-metrics">${item.metrics.map(m => `<span>${escapeHtml(m)}</span>`).join('')}</div>
          <div class="egm-policy-fit"><b>适合：</b>${escapeHtml(item.fit)}</div>
        </article>`).join('')}
    </div>`;
}

const HELP_RICH_RENDERERS = {
    transamArchivePolicy: buildArchivePolicyGuideHtml
};

function helpDotHtml(text, label = '', extraAttrs = '') {
    const tip = String(text || '').trim();
    if (!tip && !extraAttrs) return '';
    const aria = label ? `查看说明：${label}` : '查看说明';
    const attrs = extraAttrs ? ` ${extraAttrs}` : '';
    return `<button type="button" class="egm-help-dot" data-action="toggleHelpTip" data-help-text="${escapeHtml(tip)}" data-help-label="${escapeHtml(label)}" aria-expanded="false" aria-label="${escapeHtml(aria)}" title="点击查看说明"${attrs}>!</button>`;
}

function closeHelpPopover(panel = root()) {
    if (activeHelpTrigger) {
        try { activeHelpTrigger.setAttribute('aria-expanded', 'false'); } catch { /* ignore */ }
        activeHelpTrigger = null;
    }
    const pop = panel?.querySelector?.('[data-state="helpPopover"]');
    if (pop) {
        pop.hidden = true;
        if (pop.dataset) pop.dataset.open = 'false';
        pop.classList?.remove('is-rich');
        if (pop.style) {
            pop.style.width = '';
            pop.style.maxHeight = '';
        }
    }
}

function toggleHelpPopover(panel, trigger) {
    if (!panel || !trigger) return;
    const pop = panel.querySelector('[data-state="helpPopover"]');
    if (!pop) return;
    if (activeHelpTrigger === trigger && !pop.hidden) {
        closeHelpPopover(panel);
        return;
    }
    closeHelpPopover(panel);
    const tip = String(trigger.dataset?.helpText || '').trim();
    const richKey = String(trigger.dataset?.helpRich || '').trim();
    const richRenderer = richKey && Object.hasOwn(HELP_RICH_RENDERERS, richKey) ? HELP_RICH_RENDERERS[richKey] : null;
    if (!tip && !richRenderer) return;
    const title = String(trigger.dataset?.helpLabel || '').trim() || '参数说明';
    const titleEl = pop.querySelector('[data-state="helpPopoverTitle"]');
    const bodyEl = pop.querySelector('[data-state="helpPopoverBody"]');
    if (titleEl) titleEl.textContent = title;
    if (richRenderer) {
        pop.classList?.add('is-rich');
        if (bodyEl) bodyEl.innerHTML = richRenderer(panel);
    } else {
        pop.classList?.remove('is-rich');
        if (bodyEl) bodyEl.textContent = tip;
    }
    pop.hidden = false;
    if (pop.dataset) pop.dataset.open = 'true';
    activeHelpTrigger = trigger;
    helpPopoverScrollTop = Number(panel.querySelector('.egm-body')?.scrollTop) || 0;
    trigger.setAttribute?.('aria-expanded', 'true');

    // Clamp popover inside panel bounds so 375px mobile & 1280px desktop never overflow.
    if (pop.style && typeof panel.getBoundingClientRect === 'function' && typeof trigger.getBoundingClientRect === 'function') {
        const pr = panel.getBoundingClientRect();
        const tr = trigger.getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0) {
            const maxW = richRenderer
                ? Math.max(220, Math.min(480, pr.width - 16))
                : Math.max(180, Math.min(310, pr.width - 16));
            pop.style.maxWidth = `${Math.floor(maxW)}px`;
            pop.style.width = richRenderer ? `${Math.floor(maxW)}px` : '';
            pop.style.maxHeight = richRenderer ? `${Math.max(220, Math.floor(Math.min(pr.height - 20, 560)))}px` : '';
            const popRect = pop.getBoundingClientRect();
            const popW = popRect.width || maxW;
            const popH = popRect.height || (richRenderer ? Math.min(pr.height - 20, 420) : 96);
            const relLeft = tr.left - pr.left;
            const relTop = tr.top - pr.top;
            const relBottom = tr.bottom - pr.top;
            let left = richRenderer
                ? Math.round((pr.width - popW) / 2)
                : relLeft - Math.round(popW * 0.25);
            left = Math.max(8, Math.min(left, pr.width - popW - 8));
            let top = relBottom + 6;
            if (top + popH > pr.height - 8 && relTop - popH - 6 >= 8) {
                top = relTop - popH - 6;
            } else {
                top = Math.max(8, Math.min(top, Math.max(8, pr.height - popH - 8)));
            }
            pop.style.left = `${Math.round(left)}px`;
            pop.style.top = `${Math.round(top)}px`;
            if (richRenderer) pop.scrollTop = 0;
        }
    }
}

function syncApiAdvancedSummary(section) {
    if (!section) return;
    const badge = section.querySelector('[data-state="apiAdvSummary"]');
    if (!badge) return;
    const parts = [];
    const stream = section.querySelector('[data-field="stream"]');
    if (stream?.checked) parts.push('流式');
    const maxOut = String(section.querySelector('[data-field="maxOutputTokens"]')?.value || '').trim();
    if (maxOut) parts.push(`上限 ${maxOut}`);
    const twin = section.querySelector('[data-field="twinTailMode"]')?.value || 'auto';
    if (twin === 'plugin') parts.push('双马尾接管');
    else if (twin === 'direct') parts.push('双马尾直连');
    const tpSel = section.querySelector('[data-field="thinkingParam"]');
    if (tpSel && !tpSel.closest('[hidden]') && tpSel.value && tpSel.value !== 'auto') {
        parts.push(`参数 ${tpSel.value}`);
    }
    const prefix = String(section.querySelector('[data-field="customSystemPrefix"]')?.value || '').trim();
    if (prefix) parts.push('含前置词');
    const text = parts.length ? parts.join(' · ') : '默认';
    if (badge.textContent !== text) badge.textContent = text;
}

function switchTab(tab, { skipRender = false } = {}) {
    if (activeTab === 'matrix' && tab !== 'matrix') closeMatrixDetail({ keepEditor: true });
    activeTab = VALID_TABS.has(tab) ? tab : 'memories';
    const panel = root();
    if (!panel) return;
    closeHelpPopover(panel);
    // Reset the shared scroller before changing visibility. Setting
    // scrollTop halfway through the writes forces an extra layout pass.
    const sections = panel.querySelectorAll('[role="tabpanel"]');
    for (const section of sections) {
        if (section.dataset.tabpanel === activeTab && section.hidden) {
            section.parentElement.scrollTop = 0;
            break;
        }
    }
    panel.querySelectorAll('[role="tab"]').forEach(btn => {
        const isCurrent = btn.dataset.tab === activeTab;
        btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        btn.tabIndex = isCurrent ? 0 : -1;
        btn.classList.toggle('is-active', isCurrent);
    });
    sections.forEach(section => {
        const isCurrent = section.dataset.tabpanel === activeTab;
        if (section.hidden === isCurrent) section.hidden = !isCurrent;
        section.classList.toggle('is-active', isCurrent);
    });
    if (!skipRender) {
        if (activeTab === 'memories') renderWorkbench(actions?.getState?.());
        if (activeTab === 'matrix') renderMatrixTab();
        if (activeTab === 'data') renderDataTab({ loadInventory: !dataDbInventory });
        if (activeTab === 'logs') renderLogsTab();
    }
}

function baseUrlPlaceholder(apiFormat) {
    if (apiFormat === 'google') return 'https://generativelanguage.googleapis.com/v1beta';
    if (apiFormat === 'openai') return 'https://api.example.com/v1';
    return 'https://api.example.com/v1 或 https://generativelanguage.googleapis.com/v1beta';
}

function setApiCardExpanded(section, expanded) {
    section.dataset.expanded = String(expanded);
    const button = section.querySelector('[data-state="apiToggleBtn"]');
    if (button) {
        button.textContent = expanded ? '收起' : '配置';
        button.setAttribute('aria-expanded', String(expanded));
    }
}

function rememberDirectChecked(config) {
    if (config.rememberDirect === false || config.vault) return false;
    // Older custom configurations without a saved key may have a session key.
    // Reopening such an account must never opt it into plaintext persistence.
    return Boolean(config.savedApiKey || config.rememberDirect === true || config.mode !== 'openai-compatible');
}

function formatSeconds(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '0 秒';
    const sec = n / 1000;
    const rounded = sec >= 10
        ? Math.round(sec * 10) / 10
        : sec >= 0.01
            ? Math.round(sec * 100) / 100
            : Math.max(0.001, Math.round(sec * 1000) / 1000);
    return `${rounded} 秒`;
}
function msToSecondsInput(ms, fallbackMs = 0) {
    const n = Number(ms);
    const effective = Number.isFinite(n) && n > 0 ? n : fallbackMs;
    return String(Math.round((effective / 1000) * 100) / 100);
}

function vectorPolicyNote(s, state) {
    const old = s.vectorPreviousLimit ? `原默认值 ${formatSeconds(s.vectorPreviousLimit)} 已迁移，可重新指定。` : '';
    if (s.vectorWaitMode==='fast') return '只读已有缓存，未命中时立即使用本地检索。'+old;
    const limit=s.vectorTimeoutMs || 3000;
    if (s.vectorWaitMode==='fixed') return `每轮最多等 ${formatSeconds(limit)}，提前返回即继续。多位角色共用这个上限。`+old;
    return `设置上限 ${formatSeconds(limit)}，当前最多等 ${formatSeconds(state.vectorBudget ?? limit)}。前 3 次查询按设置上限等待，之后自动调整。希望每轮都按设置上限等待，可选「固定上限」。`+old;
}
function vectorControls(state) {
    const s=state.settings || {};
    return `<div class="egm-api-grid">
        <label class="egm-field"><span>召回等待方式</span>
          <select class="text_pole" data-config-field="vectorWaitMode" aria-label="召回等待方式">
            ${[['auto','自动调节（推荐）'],['fixed','固定上限'],['fast','极速 · 仅缓存']].map(([v,t])=>
                `<option value="${v}" ${(s.vectorWaitMode || 'auto')===v?'selected':''}>${t}</option>`).join('')}
          </select>
        </label>
        <label class="egm-field"><span>等待上限（秒）</span>
          <input class="text_pole" data-config-field="vectorTimeoutMs" data-unit="sec" inputmode="decimal" type="number" min="0.08" max="10" step="any"
            value="${escapeHtml(msToSecondsInput(s.vectorTimeoutMs, 3000))}" ${s.vectorWaitMode==='fast'?'disabled':''}>
        </label>
      </div>
      <p class="egm-hint-text" data-state="vectorPolicy">${escapeHtml(vectorPolicyNote(s,state))}</p>
      <div class="egm-actions">
        <button class="menu_button egm-btn-sm" type="button" data-action="vectorLoad" data-kind="vector">模拟召回</button>
        ${helpDotHtml('用虚构长文本请求一次接口以评估延迟，不发送聊天内容。', '模拟召回')}
      </div>`;
}

function regexHealthText(info) {
    const labels={ok:'助手消息隐藏规则已启用',old:'检测到旧版标准规则',disabled:'隐藏规则已停用',missing:'尚未注册隐藏规则',
        off:'酒馆正则扩展已关闭，请先在宿主启用',changed:'检测到自定义隐藏规则，已保留',unavailable:'宿主暂未提供正则设置'};
    if (!info) return labels.unavailable;
    return [labels[info.state],info.paused && `已停用的同类副本 ${info.paused} 条`,
        info.active && `重复启用 ${info.active} 条`,info.conflicts && `另有 ${info.conflicts} 条自定义规则涉及图谱标签，建议核对作用范围`].filter(Boolean).join(' · ');
}

function apiFields(kind, title, config = {}, snap = {}) {
    const vector = kind === 'vector';
    const analysis = kind === 'analysis';
    const rerank = kind === 'rerank';
    const mode = config.mode || (vector ? 'disabled' : analysis ? 'inherit' : rerank ? 'rerank-api' : 'tavern');
    const isRerankApi = mode === 'rerank-api';
    const apiFormat = ['auto', 'openai', 'google'].includes(config.apiFormat) ? config.apiFormat : 'auto';
    const profiles = snap.profiles || [];
    const transamSubApi = snap.transamSubApi;
    const savedProfiles = (snap.providerProfiles || []).filter(p=>p.kind===kind);
    const expanded = Boolean(apiExpandedState[kind] || apiDirty[kind]);
    const brief = apiBriefText(kind, config, snap);
    const statusOk = mode !== 'disabled' && (rerank
        ? Boolean(String(config.model || '').trim() && String(config.baseUrl || '').trim())
        : (mode !== 'openai-compatible' || Boolean(config.model || config.baseUrl)));
    const urlPlaceholder = isRerankApi ? 'https://api.siliconflow.cn/v1' : baseUrlPlaceholder(apiFormat);
    const modelPlaceholder = isRerankApi ? '如 BAAI/bge-reranker-v2-m3 或 Qwen/Qwen3-Reranker-8B' : '手动输入或拉取模型名称';
    const keySecurityTip = vector || rerank
        ? '永久保存会将密钥明文写入酒馆设置；另存配置档会保留独立副本，清除当前密钥不会删除副本。自定义接口由浏览器直连，需接口服务端支持 CORS 跨域访问。'
        : '永久保存会将密钥明文写入酒馆设置；另存配置档会保留独立副本，清除当前密钥不会删除副本。自定义接口由浏览器直连，若遇 CORS 跨域限制，可改用酒馆已保存连接档。';
    return `<section class="egm-api" data-api="${kind}" data-expanded="${expanded ? 'true' : 'false'}">
      <div class="egm-api-compact-summary">
        <strong class="egm-api-compact-title">${title}${helpDotHtml(apiScopeDetails[kind], title)}</strong>
        <div class="egm-api-compact-right">
          <span class="egm-ta-pill ${statusOk ? 'is-ok' : ''}" data-state="apiPill">${mode === 'disabled' ? '已关闭' : (statusOk ? '就绪' : '待配')}</span>
          <button class="menu_button egm-btn-sm" type="button" data-action="toggleApiCard" data-kind="${kind}" data-state="apiToggleBtn" aria-expanded="${expanded}">${expanded ? '收起' : '配置'}</button>
        </div>
      </div>
      <span class="egm-api-compact-brief" data-state="apiBrief">${escapeHtml(brief)}</span>
      <div class="egm-api-scope">${apiScopes[kind]}</div>
      <div class="egm-api-body">
        <div class="egm-api-head">
          <div class="egm-actions egm-api-mode-row">
            <select class="text_pole egm-api-mode" data-field="mode" aria-label="${title}">
            ${rerank
                ? `<option value="rerank-api" ${mode === 'rerank-api' ? 'selected' : ''}>专业精排模型（/v1/rerank，推荐）</option><option value="openai-compatible" ${mode === 'openai-compatible' ? 'selected' : ''}>自定义 LLM 精排（OpenAI / Google 原生）</option>`
                : `${analysis ? `<option value="inherit" ${mode === 'inherit' ? 'selected' : ''}>复用建图连接（默认）</option>` : ''}${vector
                    ? `<option value="disabled" ${mode === 'disabled' ? 'selected' : ''}>关闭（默认免配置）</option>`
                    : `<option value="tavern" ${mode === 'tavern' ? 'selected' : ''}>直接用当前酒馆模型（免配置）</option><option value="profile" ${mode === 'profile' ? 'selected' : ''}>使用酒馆已保存连接档</option>`}<option value="openai-compatible" ${mode === 'openai-compatible' ? 'selected' : ''}>自定义副 API（OpenAI / Google 原生）</option>`}
            </select>
            ${!vector ? helpDotHtml('', `${title} · 连接方式`, 'data-state="apiModeHelp"') : ''}
            ${!vector ? `<button class="menu_button egm-btn-sm" type="button" data-action="importTransamSubApi" data-kind="${kind}" data-state="importTransamSubApi" ${transamSubApi && !isRerankApi ? '' : 'hidden'} title="读取三红控制台已保存的大总结副 API 地址、模型与密钥，填入后点击保存即可生效">读取三红副 API</button>` : ''}
          </div>
        </div>

        ${!vector && !rerank ? `<div class="egm-api-profile" data-config="profile">
          <label class="egm-field"><span>选择连接档</span><select class="text_pole" data-field="profileId"><option value="">请选择连接档</option>${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${config.profileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>
        </div>` : ''}

        <div class="egm-api-custom" data-config="custom">
          <div class="egm-api-grid ${isRerankApi ? 'is-single-col' : ''}" data-state="apiGrid">
            <label class="egm-field" data-state="apiFormatWrap" ${isRerankApi ? 'hidden' : ''}>
              <span>接口协议</span>
              <select class="text_pole" data-field="apiFormat">
                <option value="auto" ${apiFormat === 'auto' ? 'selected' : ''}>自动识别（推荐）</option>
                <option value="openai" ${apiFormat === 'openai' ? 'selected' : ''}>OpenAI 兼容 (/v1)</option>
                <option value="google" ${apiFormat === 'google' ? 'selected' : ''}>Google Gemini 原生 (/v1beta)</option>
              </select>
            </label>
            <label class="egm-field"><span>接口地址</span><input class="text_pole" data-field="baseUrl" type="url" value="${escapeHtml(config.baseUrl)}" placeholder="${escapeHtml(urlPlaceholder)}"></label>
          </div>
          <div class="egm-field">
            <span>模型名</span>
            <div class="egm-model-row">
              <input class="text_pole" data-field="model" type="text" value="${escapeHtml(config.model)}" placeholder="${escapeHtml(modelPlaceholder)}">
              <button class="menu_button egm-btn-sm egm-fetch-models-btn" type="button" data-action="fetch-models" data-kind="${kind}">拉取模型</button>
            </div>
            <select class="text_pole egm-fetched-models" data-field="fetchedModel" aria-label="选择已拉取的模型" hidden></select>
            <div class="egm-models-status" data-state="models-status" aria-live="polite"></div>
          </div>
          <label class="egm-field"><span>API Key</span><input class="text_pole" data-field="apiKey" type="password" value="" autocomplete="new-password" placeholder="已保存时留空即可；更换密钥请重新输入"></label>
          <div class="egm-api-checks">
            <label class="egm-pref-row"><span>永久保存 API Key${helpDotHtml(keySecurityTip, '密钥与直连说明')}</span><input type="checkbox" data-field="rememberDirect" ${rememberDirectChecked(config) ? 'checked' : ''}></label>
            <label class="egm-pref-row"><span>清除已保存密钥</span><input type="checkbox" data-field="clearKey"></label>
          </div>
          ${vector ? vectorControls(snap) : ''}
          <div class="egm-actions" data-state="legacyVault" ${config.vault ? '' : 'hidden'}><label class="egm-field"><span>旧加密密钥密码（仅用于迁移）</span><input class="text_pole" data-field="vaultPassphrase" type="password" autocomplete="new-password" value=""></label><button class="menu_button" type="button" data-action="vault-unlock" data-kind="${kind}">解锁旧密钥</button></div>
          <div class="egm-actions"><span class="egm-key-status" data-state="keyStatus">${escapeHtml(snap.keyStatus?.[kind] || '')}</span></div>
          <details class="egm-api-subfold" data-api-fold="profiles">
            <summary><span>连接配置档</span><span class="egm-api-fold-summary" data-state="apiProfileCount">${savedProfiles.length ? `已存 ${savedProfiles.length} 个` : '暂无'}</span></summary>
            <div class="egm-api-subfold-body">
              <div class="egm-field">
                <span>已保存配置档${helpDotHtml('请先保存当前接口，再存为配置档。配置档独立保存密钥副本。', '连接配置档')}</span>
                <select class="text_pole" data-field="savedProvider"><option value="">选择配置档</option>${savedProfiles.map(p=>`<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`).join('')}</select>
                <input class="text_pole" data-field="providerName" placeholder="配置档名称" maxlength="80">
                <div class="egm-actions egm-provider-actions">
                  <button class="menu_button egm-btn-sm" type="button" data-action="provider-save" data-kind="${kind}">存为配置档</button>
                  <button class="menu_button egm-btn-sm" type="button" data-action="provider-load" data-kind="${kind}">加载</button>
                  <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="provider-delete" data-kind="${kind}">删除配置档</button>
                </div>
              </div>
            </div>
          </details>
        </div>

        ${!vector ? `<div class="egm-api-llm-options" data-state="rerankLlmControls" ${isRerankApi ? 'hidden' : ''}>
          <div class="egm-thinking-options">
            <label class="egm-pref-row">
              <span>${analysis ? '分析时关闭思考' : rerank ? '精排时关闭思考' : '建图时关闭思考'}</span>
              <input type="checkbox" data-field="disableThinking" ${config.disableThinking === true ? 'checked' : ''}>
            </label>
            <label class="egm-field" data-state="levelSelector" ${config.disableThinking ? 'hidden' : ''}>
              <span>思考等级</span>
              <select class="text_pole" aria-label="${title}思考等级" data-field="thinkingLevel">
                ${Object.entries(thinkingLevels).map(([value,label])=>`<option value="${value}" ${(config.thinkingLevel || 'default') === value ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
            </label>
            <small class="egm-hint-text" data-state="thinkingHint" hidden></small>
          </div>
          <details class="egm-api-subfold" data-api-fold="advanced">
            <summary><span>高级参数</span><span class="egm-api-fold-summary" data-state="apiAdvSummary">默认</span></summary>
            <div class="egm-api-subfold-body">
              <label class="egm-field" data-state="thinkingSelector" hidden>
                <span>思考参数适配</span>
                <select class="text_pole" aria-label="思考参数" data-field="thinkingParam" data-initial="${escapeHtml(config.thinkingParam || 'auto')}"></select>
              </label>
              <label class="egm-field egm-output-limit">
                <span>单次最大输出（tokens）${helpDotHtml('', '单次最大输出', 'data-state="outputDefaultHelp"')}</span>
                <input class="text_pole" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off"
                    data-field="maxOutputTokens" placeholder="留空使用各任务默认值" value="${escapeHtml(String(config.maxOutputTokens ?? ''))}">
              </label>
              <label class="egm-pref-row egm-api-stream-row" data-state="streamRow">
                <span>流式传输${helpDotHtml('流式接收接口输出，可避免长请求反代超时', '流式传输', 'data-state="streamHelp"')}</span>
                <input type="checkbox" data-field="stream" ${config.stream === true ? 'checked' : ''}>
              </label>
              <label class="egm-field">
                <span>双马尾 · 插件接管</span>
                <select class="text_pole" aria-label="${title}双马尾接管" data-field="twinTailMode">
                  <option value="auto" ${!config.twinTailMode ? 'selected' : ''}>自动兼容（推荐）</option>
                  <option value="plugin" ${config.twinTailMode === 'plugin' ? 'selected' : ''}>允许双马尾接管</option>
                  <option value="direct" ${config.twinTailMode === 'direct' ? 'selected' : ''}>原通道（自定义接口直连）</option>
                </select>
                <small class="egm-hint-text" data-state="twinTailHint"></small>
              </label>
              <label class="egm-field"><span>${analysis ? '记忆分析' : rerank ? 'LLM 精排' : '建图与回填'}前置提示词（可选）</span><textarea class="text_pole" rows="2" data-field="customSystemPrefix" placeholder="留空使用默认提示词">${escapeHtml(config.customSystemPrefix || '')}</textarea></label>
            </div>
          </details>
        </div>` : ''}

        <div class="egm-actions egm-api-actions">
          <button class="menu_button egm-btn-sm" type="button" data-action="test" data-kind="${kind}" ${vector && mode === 'disabled' ? 'disabled' : ''}>测试连接</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="save" data-kind="${kind}">保存接口设置</button>
        </div>
        <div class="egm-result" data-api-result="${kind}" aria-live="polite"></div>
      </div>
    </section>`;
}

function legacyVectorBarHtml(inspector = {}) {
    const count = Number(inspector.legacyVectorCount) || 0;
    const probeLabel = formatProbeStatus(inspector.probeStatus);
    const probeStatus = probeLabel ? `（探针状态：${escapeHtml(probeLabel)}）` : '';
    return `<section class="egm-legacy-bar" data-state="legacyBar" ${count > 0 ? '' : 'hidden'}>
      <div class="egm-legacy-info">
        <strong>旧版未绑定向量：</strong>
        <span data-state="legacyText">共 ${count} 条未绑定空间向量${probeStatus}</span>
      </div>
      <div class="egm-actions">
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyProbe">探针自动认领</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="bindLegacyForce">直接沿用</button>
      </div>
    </section>`;
}

function relationEditorHtml() {
    return `<dialog class="egm-rel-editor" data-state="relationEditor" aria-labelledby="egm-relation-title" hidden>
      <div class="egm-rel-editor-grid">
        <strong class="egm-section-title" id="egm-relation-title" data-rel="title"></strong>
        <label class="egm-meta-field"><span>关系对象</span>
          <select class="text_pole" data-rel-field="target"></select>
        </label>
        <div class="egm-rel-pair">
          <label class="egm-meta-field"><span>关系定位</span>
            <input class="text_pole" type="text" data-rel-field="kind" placeholder="自由填写或由剧情自动概括（可·复合）" maxlength="32">
          </label>
          <label class="egm-meta-field"><span>情感倾向</span>
            <select class="text_pole" data-rel-field="polarity">
              <option value="">自动判断</option>
              <option value="intimate">爱慕亲密</option>
              <option value="positive">信赖友善</option>
              <option value="reverent">敬重感恩</option>
              <option value="neutral">中立平淡</option>
              <option value="ambivalent">爱恨纠葛</option>
              <option value="estranged">冷淡疏离</option>
              <option value="tense">戒备紧张</option>
              <option value="fearful">畏惧受制</option>
              <option value="hostile">敌对仇恨</option>
            </select>
          </label>
        </div>
        <div class="egm-rel-pair">
          <label class="egm-meta-field"><span>态度</span>
            <input class="text_pole" type="text" data-rel-field="stance" placeholder="如，暗中戒备" maxlength="48">
          </label>
          <label class="egm-meta-field"><span>信任程度</span>
            <input class="text_pole" type="text" data-rel-field="trust" placeholder="如，较低" maxlength="48">
          </label>
        </div>
        <label class="egm-meta-field"><span>称呼对方（可选）</span>
          <input class="text_pole" type="text" data-rel-field="addressAs" placeholder="如，阿昭 / 沈公子 / 师父（1~16字）" maxlength="16">
        </label>
        <label class="egm-meta-field"><span>备注</span>
          <textarea class="text_pole" rows="3" data-rel-field="note" maxlength="140" placeholder="写下形成这种看法的依据"></textarea>
        </label>
        <small role="status" data-rel="message"></small>
        <div class="egm-actions">
          <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteNpcRelation">删除此方向</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="cancelRelation">取消</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="saveNpcRelation">保存</button>
        </div>
      </div>
    </dialog>`;
}

function closeRelationEditor() {
    const dlg = relationEdit?.dlg;
    relationEdit = null;
    if (!dlg) return;
    if (dlg.open) dlg.close?.();
    dlg.hidden = true;
    dlg.querySelectorAll('[data-rel-field]').forEach(el => { el.value = ''; });
    dlg.querySelector('[data-rel-field="target"]').innerHTML = '';
    dlg.querySelector('[data-rel="title"]').textContent = '';
}

function fillRelationEditor() {
    if (!relationEdit) return;
    const { dlg, from, data } = relationEdit;
    const target = dlg.querySelector('[data-rel-field="target"]').value;
    const old = data.relations.find(r => r.from === from && r.to === target);
    for (const field of ['kind', 'polarity', 'stance', 'trust', 'addressAs', 'note']) {
        const input = dlg.querySelector(`[data-rel-field="${field}"]`);
        if (input) input.value = old?.[field] || '';
    }
    dlg.querySelector('[data-action="deleteNpcRelation"]').hidden = !old;
    const name = id => data.people.find(n => n.id === id)?.name || id;
    dlg.querySelector('[data-rel="title"]').textContent = name(from) + ' → ' + name(target);
    dlg.querySelector('[data-rel="message"]').textContent = `仅修改此方向，从第 ${data.maxFloor} 楼起生效，后续剧情仍会自动演进。`;
}

function openRelationEditor(from, target = '', data = actions?.inspectRelations?.({asOf: null})) {
    const dlg = root()?.querySelector('[data-state="relationEditor"]');
    if (!dlg || !data || data.asOf != null || data.chatId !== roleChat || relationEdit) return;
    const owner = data.people.find(n => n.id === from);
    if (!owner || owner.kind === 'unresolved') return;
    const known = new Set(data.relations.filter(r => r.from === from).map(r => r.to));
    const choices = data.people.filter(n => n.id !== from &&
        (target ? n.id === target && (n.kind !== 'unresolved' || known.has(target)) :
            n.kind !== 'unresolved' && !known.has(n.id)));
    if (!choices.length) {
        setNotice(target ? '该关系已变化，请重新打开。' : '暂无新对象，可先登记人物或编辑已有关系。', 'warn');
        return;
    }
    const select = dlg.querySelector('[data-rel-field="target"]');
    const option = n => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</option>`;
    const persona = choices.find(n => n.kind === 'persona');
    const others = choices.filter(n => n !== persona);
    // Keep identical names selectable by their own ID, without annotating the names.
    select.innerHTML = persona && others.some(n => n.name === persona.name)
        ? `<optgroup label="主角">${option(persona)}</optgroup><optgroup label="其他角色">${others.map(option).join('')}</optgroup>`
        : choices.map(option).join('');
    select.value = choices[0].id;
    select.disabled = Boolean(target);
    relationEdit = {dlg, from, data};
    fillRelationEditor();
    dlg.hidden = false;
    dlg.showModal?.();
    (target ? dlg.querySelector('[data-rel-field="stance"]') : select).focus?.();
}

async function submitRelation(remove) {
    const editing = relationEdit;
    if (!editing || editing.pending) return;
    const {dlg, from, data} = editing;
    const value = field => String(dlg.querySelector(`[data-rel-field="${field}"]`)?.value || '').trim();
    const target = value('target');
    const message = dlg.querySelector('[data-rel="message"]');
    const current = actions.inspectRelations({asOf: null});
    const edge = view => view.relations.find(r => r.from === from && r.to === target);
    if (!current || current.chatId !== data.chatId || current.centerId !== data.centerId ||
        current.stamp !== data.stamp || current.maxFloor !== data.maxFloor ||
        JSON.stringify(edge(current)) !== JSON.stringify(edge(data))) {
        closeRelationEditor();
        refreshMemoryPanel();
        return setNotice('关系、身份或分支已变化，请重新打开编辑。', 'warn');
    }
    const patch = {
        kind: value('kind'),
        polarity: value('polarity'),
        stance: value('stance'),
        trust: value('trust'),
        addressAs: value('addressAs'),
        note: value('note')
    };
    if (!remove && ![patch.kind, patch.stance, patch.trust, patch.addressAs, patch.note].some(Boolean)) {
        message.textContent = '请至少填写关系定位、态度、信任程度、称呼或备注中的一项。';
        return;
    }
    if (!target || (remove && !edge(data))) return;
    editing.pending = true;
    try {
        const ok = remove ? await actions.deleteNpcRelation(from, target, data.stamp) :
            await actions.saveNpcRelation(from, target, patch, data.stamp);
        if (editing !== relationEdit) return;
        if (!ok) {
            message.textContent = '无法写入，请确认聊天与楼层未变化，并等记忆任务结束。';
            return;
        }
        closeRelationEditor();
        roleDetails.clear();
        refreshMemoryPanel();
        setNotice(remove ? '已删除此方向的关系。' : '已同步关系图与档案。', 'ok');
    } catch (error) {
        message.textContent = error?.message || '关系写入失败，请重试。';
    } finally {
        editing.pending = false;
    }
}

function roleRelationsHtml(inspector, from, relations, locked) {
    const labels = new Map((inspector.npcs || []).map(n => [n.id, n.name || n.id]));
    if (inspector.persona) labels.set(inspector.persona.id, inspector.persona.name);
    const label = id => escapeHtml(labels.get(id) || personLabel(id));
    const noTargets = (inspector.npcs?.length || 0) <= 1;
    const rows = (relations || []).map(r => {
        const keyCount = Array.isArray(r.keyFactIds) ? r.keyFactIds.length : 0;
        const metaParts = [];
        if (r.source === 'lorebook') metaParts.push('世界书');
        if (keyCount) metaParts.push(`关联 ${keyCount} 条事实`);
        if (Number.isInteger(r.updatedAtMsg)) metaParts.push(`第 ${r.updatedAtMsg} 楼`);
        const polText = r.polarity && r.polarity !== 'neutral' && typeof relationPolarityLabel === 'function'
            ? relationPolarityLabel(r.polarity) : '';
        const addrVars = Array.isArray(r.addressVariants) ? r.addressVariants.filter(v => v && v !== r.addressAs) : [];
        return `<div class="egm-rel-row"${r.polarity ? ` data-polarity="${escapeHtml(r.polarity)}"` : ''}>
        <span><strong>${label(from)} → ${r.targetLabel ? escapeHtml(r.targetLabel) : label(r.target)}</strong>${r.addressAs ? ` · <span class="egm-badge egm-rc-addr" title="最近常用称呼">称「${escapeHtml(r.addressAs)}」${addrVars.length ? `<small>（偶用：${escapeHtml(addrVars.join('、'))}）</small>` : ''}</span>` : ''}${r.kind ? ` · <span class="egm-badge">${escapeHtml(r.kind)}</span>` : ''}${polText ? ` · <span class="egm-badge egm-rel-pol">${escapeHtml(polText)}</span>` : ''}${r.stance ? ` · <span class="egm-badge">${escapeHtml(r.stance)}</span>` : ''}
            ${r.trust ? ` · 信任 ${escapeHtml(r.trust)}` : ''}${r.note ? `<span class="egm-rel-note">${escapeHtml(r.note)}</span>` : ''}
            ${metaParts.length ? `<small>${escapeHtml(metaParts.join(' · '))}</small>` : ''}</span>
        <button type="button" class="menu_button egm-btn-sm" data-action="editRelation" data-from="${escapeHtml(from)}" data-target="${escapeHtml(r.target)}" ${locked ? 'disabled' : ''}>编辑</button>
      </div>`;
    }).join('');
    return `<div class="egm-profile-head">
      <strong class="egm-section-title">${egIcon('chain')} 单向关系</strong>
      <div class="egm-actions">
        <button type="button" class="egm-pill-btn" data-action="openRoleChart" data-focus-id="${escapeHtml(from)}">关系图</button>
        <button type="button" class="menu_button egm-btn-sm" data-action="addRelation" data-from="${escapeHtml(from)}" ${locked || noTargets ? 'disabled' : ''}>${egIcon('plus')}添加</button>
      </div>
    </div>${rows || `<div class="egm-hint-text">${noTargets ? `添加其他角色后可记录${label(from)}对他们的看法。` : '尚未记录本人对他人的看法。'}</div>`}`;
}


const commitmentStatuses = {
    open: '待兑现', progress: '进行中', partial: '部分履行',
    fulfilled: '已兑现', cancelled: '已取消', breached: '已失约'
};
const closedCommitment = c => ['fulfilled', 'cancelled', 'breached'].includes(c.status);
const threadStatus = t => t.status === 'resolved' ? '已揭晓' : t.dormant ? '休眠' :
    t.status === 'partial' ? '部分揭晓' : t.status === 'progress' ? '有进展' : '未解';

function commitmentEditorHtml() {
    return `<dialog class="egm-rel-editor" data-state="commitmentEditor" aria-labelledby="egm-commitment-title" hidden>
      <div class="egm-rel-editor-grid">
        <strong class="egm-section-title" id="egm-commitment-title"></strong>
        <label class="egm-meta-field"><span>约定内容</span>
          <textarea class="text_pole" data-cmt-field="content" rows="3" maxlength="180" placeholder="在老茶馆交还铜钥匙"></textarea>
        </label>
        <label class="egm-meta-field" data-cmt-status><span>进度</span>
          <select class="text_pole" data-cmt-field="status">${Object.entries(commitmentStatuses)
            .map(([k, label]) => `<option value="${k}">${label}</option>`).join('')}</select>
        </label>
        <div class="egm-rel-pair">
          <label class="egm-meta-field"><span>时间</span>
            <input class="text_pole" data-cmt-field="triggerTime" maxlength="48" placeholder="明晚八点">
          </label>
          <label class="egm-meta-field"><span>地点</span>
            <input class="text_pole" data-cmt-field="triggerLocation" maxlength="48" placeholder="老茶馆">
          </label>
        </div>
        <label class="egm-meta-field"><span>关联物品 · 用逗号分隔</span>
          <input class="text_pole" data-cmt-field="triggerItems" placeholder="铜钥匙、旧地图">
        </label>
        <label class="egm-meta-field"><span>触发条件（单句）</span>
          <input class="text_pole" data-cmt-field="condition" maxlength="120" placeholder="找到失主">
        </label>
        <label class="egm-meta-field"><span>多步前置条件 · 每行一条（最多 6 条）</span>
          <textarea class="text_pole" data-cmt-field="prerequisites" rows="2" maxlength="480" placeholder="找到失踪前留下的信件&#10;获得北境通行证"></textarea>
        </label>
        <div class="egm-meta-field" data-cmt-deps-wrap hidden>
          <span>前置依赖约定（最多 4 项，完成后解锁）</span>
          <div class="egm-cmt-deps-list" data-cmt-deps></div>
        </div>
        <small role="status" data-cmt-message></small>
        <div class="egm-actions">
          <button type="button" class="menu_button egm-btn-sm" data-action="cancelCommitment">取消</button>
          <button type="button" class="menu_button egm-btn-sm egm-btn-primary" data-action="saveCommitment">保存</button>
        </div>
      </div>
    </dialog>`;
}

function closeCommitmentEditor() {
    const dlg = commitmentEdit?.dlg;
    commitmentEdit = null;
    if (!dlg) return;
    if (dlg.open) dlg.close?.();
    dlg.hidden = true;
    dlg.querySelectorAll('[data-cmt-field]').forEach(el => { el.value = ''; });
    const depsBox = dlg.querySelector('[data-cmt-deps]');
    if (depsBox) depsBox.innerHTML = '';
    const depsWrap = dlg.querySelector('[data-cmt-deps-wrap]');
    if (depsWrap) depsWrap.hidden = true;
    dlg.querySelector('#egm-commitment-title').textContent = '';
    dlg.querySelector('[data-cmt-message]').textContent = '';
}

function commitmentScope(inspector, owner) {
    return JSON.stringify([inspector.chatId, owner, inspector.persona?.id, inspector.roleFloor,
        inspector.graphVersion, actions.commitmentStamp?.()]);
}

function commitmentDependsOnTarget(allList, startId, targetId) {
    if (!startId || !targetId) return false;
    const byId = new Map((allList || []).map(c => [c.id, c]));
    const seen = new Set();
    const stack = [startId];
    while (stack.length) {
        const cur = stack.pop();
        if (!cur || seen.has(cur)) continue;
        seen.add(cur);
        if (cur === targetId) return true;
        const c = byId.get(cur);
        for (const dep of c?.dependsOnIds || []) stack.push(dep);
    }
    return false;
}

function openCommitmentEditor(id) {
    const dlg = root()?.querySelector('[data-state="commitmentEditor"]');
    const { inspector, running } = actions.getState();
    const owner = selectedNpcId;
    if (!owner || running || !dlg || commitmentEdit || inspector.chatId !== roleChat) return;
    const person = readRole(inspector, owner);
    if (!person) return;
    const allCommitments = Array.isArray(person.commitments) ? person.commitments : [];
    const current = id ? allCommitments.find(c => c.id === id) : null;
    if (id && !current) return setNotice('约定已变化，请重新打开。', 'warn');
    const name = inspector.npcs.find(n => n.id === owner)?.name || owner;
    commitmentEdit = {dlg, owner, current, scope:commitmentScope(inspector, owner)};
    dlg.querySelector('#egm-commitment-title').textContent = name + (current ? ' · 编辑约定' : ' · 新增约定');
    dlg.querySelector('[data-cmt-status]').hidden = !current;
    for (const el of dlg.querySelectorAll('[data-cmt-field]')) {
        const key = el.dataset.cmtField;
        el.value = key === 'triggerItems' ? (current?.triggerItems || []).join('、') :
            key === 'prerequisites' ? (current?.prerequisites || []).join('\n') :
            current?.[key] || (key === 'status' ? 'open' : '');
    }
    const depsWrap = dlg.querySelector('[data-cmt-deps-wrap]');
    const depsBox = dlg.querySelector('[data-cmt-deps]');
    if (depsWrap && depsBox) {
        const selectedDeps = new Set(Array.isArray(current?.dependsOnIds) ? current.dependsOnIds : []);
        const candidates = allCommitments.filter(c =>
            c && c.id !== current?.id && !commitmentDependsOnTarget(allCommitments, c.id, current?.id)
        );
        depsWrap.hidden = candidates.length === 0;
        depsBox.innerHTML = candidates.map(c => {
            const checked = selectedDeps.has(c.id) ? 'checked' : '';
            const st = commitmentStatuses[c.status] || '待兑现';
            return `<label class="egm-checkbox-inline egm-cmt-dep-opt"><input type="checkbox" data-cmt-dep="${escapeHtml(c.id)}" ${checked}><span>${escapeHtml(c.content.slice(0, 48))}${c.content.length > 48 ? '…' : ''} <small>（${escapeHtml(st)}）</small></span></label>`;
        }).join('');
    }
    dlg.querySelector('[data-cmt-message]').textContent = '仅更新本人认知。改期请同步修改内容和时间。';
    dlg.hidden = false;
    dlg.showModal?.();
    dlg.querySelector('[data-cmt-field="content"]').focus?.();
}

async function submitCommitment() {
    const editing = commitmentEdit;
    if (!editing || editing.pending) return;
    const {dlg, owner, scope, current} = editing;
    const {inspector, running} = actions.getState();
    if (scope !== commitmentScope(inspector, selectedNpcId)) {
        closeCommitmentEditor();
        refreshMemoryPanel();
        return setNotice('聊天、角色或记忆已变化，请重新打开约定。', 'warn');
    }
    const message = dlg.querySelector('[data-cmt-message]');
    const read = key => dlg.querySelector(`[data-cmt-field="${key}"]`)?.value.trim() || '';
    const warn = text => { message.textContent = text; };
    if (running) return warn('请等待记忆任务结束。');
    if (!read('content')) return warn('请填写约定内容。');
    const items = [...new Set(read('triggerItems').split(/[,，、]/).map(v => v.trim()).filter(Boolean))];
    if (items.length > 6 || items.some(v => v.length > 32)) return warn('最多填写 6 件物品，每件最多 32 字。');
    const prerequisites = [...new Set(read('prerequisites').split(/[\r\n;；]+/).map(v => v.trim()).filter(Boolean))];
    if (prerequisites.length > 6 || prerequisites.some(v => v.length > 80)) return warn('最多填写 6 条前置条件，每条最多 80 字。');
    const dependsOnIds = [...dlg.querySelectorAll('[data-cmt-dep]:checked')].map(el => el.dataset.cmtDep).filter(Boolean);
    if (dependsOnIds.length > 4) return warn('最多选择 4 项前置依赖约定。');
    const patch = {};
    for (const key of ['content', 'triggerTime', 'triggerLocation', 'condition']) {
        if (read(key) !== (current?.[key] || '')) patch[key] = read(key);
    }
    if (JSON.stringify(items) !== JSON.stringify(current?.triggerItems || [])) patch.triggerItems = items;
    if (JSON.stringify(prerequisites) !== JSON.stringify(current?.prerequisites || [])) patch.prerequisites = prerequisites;
    if (JSON.stringify(dependsOnIds) !== JSON.stringify(current?.dependsOnIds || [])) patch.dependsOnIds = dependsOnIds;
    const status = read('status');
    if (current && current.status === status && !Object.keys(patch).length) return closeCommitmentEditor();
    editing.pending = true;
    try {
        const saved = current ? await actions.resolveCommitment(current.id, status, patch, owner) :
            await actions.addCommitment({...patch, knowers: [owner]});
        if (editing !== commitmentEdit) return;
        if (!saved) return warn('约定未保存，请检查聊天和当前楼层。');
        closeCommitmentEditor();
        roleDetails.clear();
        refreshMemoryPanel();
        if (current && status === 'fulfilled') showFulfilledCommitment(current.id, owner);
        setNotice(current ? '已更新约定。' : '已记录约定。', 'ok');
    } catch (error) {
        message.textContent = error?.message || '未能保存约定，请重试。';
    } finally {
        editing.pending = false;
    }
}

// A manual completion should be visible immediately, even when its new
// home is the collapsed history. Do not expand anyone else's archive.
function showFulfilledCommitment(id, owner) {
    const list = root()?.querySelector('[data-wb="npcCommitmentsList"]');
    const archive = list?.querySelector('.egm-follow-closed');
    const button = [...(archive?.querySelectorAll('[data-action="resolveCommitment"]') || [])]
        .find(el => el.dataset.cmtId === id && el.dataset.owner === owner);
    if (!button) return;
    archive.open = true;
    const row = button.closest('.egm-follow-entry');
    row?.scrollIntoView?.({block:'nearest'});
    if (row && typeof playPanelMotion === 'function') playPanelMotion(row, 'stamp');
}

function followHeader(type, label, times, stamped) {
    const symbol = type === '线索' ? 'star' : stamped ? 'ok' : 'clock';
    return `<div class="egm-follow-head">
        <div class="egm-follow-meta">
          <span class="egm-memory-kind">${egIcon(symbol)}${escapeHtml(stamped ? type : label)}</span>
          <small>${times.filter(Boolean).join(' · ')}</small>
        </div>
        ${stamped ? `<span class="egm-follow-stamp">${escapeHtml(label)}</span>` : ''}
    </div>`;
}

function commitmentCausalityHtml(c, owner) {
    const ca = c?.causality;
    const deps = Array.isArray(c?.dependsOnIds) ? c.dependsOnIds : [];
    const metPr = Array.isArray(ca?.metPrerequisites) ? ca.metPrerequisites : [];
    const unmetPr = Array.isArray(ca?.unmetPrerequisites) ? ca.unmetPrerequisites : [];
    const chain = Array.isArray(ca?.progressChain) ? ca.progressChain : [];
    const hasPrereqs = metPr.length > 0 || unmetPr.length > 0;
    if (!hasPrereqs && !deps.length && !chain.length) return '';
    const parts = [];
    if (deps.length) {
        const unlocked = Boolean(ca?.unlockedByCommitment);
        const metCount = Array.isArray(ca?.metDependencies) ? ca.metDependencies.length : 0;
        parts.push(`<div class="egm-cmt-causal-row"><span class="egm-badge ${unlocked ? 'egm-fb-hit' : 'egm-fb-stale'}">${unlocked ? '✓ 前置约定已解锁' : `⏳ 等待前置约定（${metCount}/${deps.length}）`}</span></div>`);
    }
    if (hasPrereqs) {
        const chips = [
            ...metPr.map(m => `<span class="egm-cmt-prereq is-met" title="${escapeHtml(m.text || '')}">✓ ${escapeHtml(m.prerequisite)}<small> #${m.floor}</small></span>`),
            ...unmetPr.map(u => `<span class="egm-cmt-prereq is-unmet">○ ${escapeHtml(u)}</span>`)
        ];
        parts.push(`<div class="egm-cmt-prereq-list">${chips.join('')}</div>`);
    }
    if (chain.length) {
        const items = chain.slice(0, 6).map(step =>
            `<li><span>#${step.floor} ${escapeHtml(step.text)}</span><button type="button" class="egm-pill-btn" data-action="matrixFocusRole" data-npc-id="${escapeHtml(owner)}" data-fact-id="${escapeHtml(step.factId)}" data-short-id="${escapeHtml(step.shortId || step.factId)}">矩阵</button></li>`
        ).join('');
        parts.push(`<details class="egm-cmt-chain"><summary>推进线索（${chain.length}）${ca?.readyByCausality ? ' · 已具备触发条件' : ''}</summary><ol>${items}</ol></details>`);
    }
    return `<div class="egm-cmt-causality">${parts.join('')}</div>`;
}

function commitmentRow(c, owner, inspector, locked) {
    const done = closedCommitment(c);
    const fulfilled = c.status === 'fulfilled';
    const kind = fulfilled ? 'settled' : c.status === 'breached' ? 'breached' : done ? 'other' : 'promise';
    const update = c.updatedAtMsg ?? c.resolvedAtMsg;
    const times = [Number.isInteger(c.createdAtMsg) && `第 ${c.createdAtMsg} 楼`];
    const updated = Number.isInteger(update) && update !== c.createdAtMsg && `第 ${update} 楼更新`;
    const triggers = [c.triggerTime, c.triggerLocation, ...(c.triggerItems || []), c.condition];
    const people = (c.withNpcs || []).filter(id => id !== owner).map(id => personLabel(id, inspector.persona));
    const note = [updated, people.length && '与' + people.join('、'), ...triggers].filter(Boolean).join(' · ');
    const label = commitmentStatuses[c.status] || '待兑现';
    const attrs = `data-cmt-id="${escapeHtml(c.id)}" data-owner="${escapeHtml(owner)}" ${locked ? 'disabled' : ''}`;
    return `<div class="egm-follow-entry" data-memory-kind="${kind}" data-follow-status="${escapeHtml(c.status)}">
      ${followHeader('约定', label, times, fulfilled)}
      <div class="egm-follow-copy">${escapeHtml(c.content)}</div>
      ${done ? '' : commitmentCausalityHtml(c, owner)}
      <div class="egm-follow-foot">
        ${note ? `<small>${escapeHtml(note)}</small>` : ''}
        <div class="egm-actions">
          <button type="button" class="menu_button egm-btn-sm" data-action="editCommitment" ${attrs}>编辑</button>
          <button type="button" class="menu_button egm-btn-sm" data-action="resolveCommitment" ${attrs}
            data-status="${done ? 'open' : 'fulfilled'}">${egIcon(done ? 'back' : 'ok')}${done ? '重开' : '兑现'}</button>
        </div>
      </div>
    </div>`;
}

function threadRow(t, owner, source) {
    const when = [Number.isInteger(t.floor) && `第 ${t.floor} 楼`];
    const learned = Number.isInteger(t.learnedAtMsg) && t.learnedAtMsg !== t.floor;
    const resolved = t.status === 'resolved';
    const kind = resolved ? 'settled' : source ? memoryKind(source) : 'clue';
    return `<div class="egm-follow-entry" data-memory-kind="${kind}" data-follow-status="${escapeHtml(t.status)}">
      ${followHeader('线索', resolved ? threadStatus(t) : '线索 · ' + threadStatus(t), when, resolved)}
      <div class="egm-follow-copy">${escapeHtml(t.content)}</div>
      <div class="egm-follow-foot">
        ${learned ? `<small>第 ${t.learnedAtMsg} 楼获知</small>` : ''}
        <button type="button" class="egm-pill-btn" data-action="matrixFocusRole"
          data-npc-id="${escapeHtml(owner)}" data-fact-id="${escapeHtml(t.factId)}">${egIcon('grid')}矩阵</button>
      </div>
    </div>`;
}

function followupHtml(node, data, inspector, owner, locked) {
    const scope = roleKey(inspector.chatId, owner);
    const expanded = node.dataset.scope === scope && node.querySelector('.egm-follow-closed')?.open;
    node.dataset.scope = scope;
    const active = [], closed = [];
    let fulfilled = 0;
    for (const c of data?.commitments || []) {
        if (c.status === 'fulfilled') fulfilled++;
        (closedCommitment(c) ? closed : active).push(commitmentRow(c, owner, inspector, locked));
    }
    if (data?.threads?.length) {
        const sources = new Map(data.items?.map(item => [item.factId, item]));
        for (const t of data.threads) {
            (t.status === 'resolved' ? closed : active).push(threadRow(t, owner, sources.get(t.factId)));
        }
    }
    return active.join('') + (closed.length ? `<details class="egm-follow-closed" ${expanded ? 'open' : ''}>
        <summary>${egIcon('down')}已结束 · ${closed.length} 条${fulfilled ? `<span data-memory-kind="settled">已兑现 ${fulfilled} 条</span>` : ''}</summary>
        <div class="egm-cmt-list">${closed.join('')}</div>
      </details>` : '') || '<div class="egm-hint-text">暂无已知约定或线索。</div>';
}

const memoryOrders = [
    ['frequent', '召回最多'], ['rare', '召回最少'],
    ['newest', '最新在前'], ['oldest', '最早在前']
];
function memorySortOf(state) {
    const key = state.settings?.memorySort;
    return memoryOrders.some(([value]) => value === key) ? key : 'frequent';
}

function memorySortControl(target, selected = 'frequent') {
    return `<select class="text_pole egm-memory-sort" data-wb="${target}" aria-label="记忆排序" title="记忆排序 · 召回次数相同的条目按时间从新到旧排列">
        ${memoryOrders.map(([value,label]) => `<option value="${value}" ${value===selected ? 'selected' : ''}>${label}</option>`).join('')}
    </select>`;
}

function memoryOrder(order) {
    const countDirection = order === 'frequent' ? -1 : order === 'rare' ? 1 : 0;
    const timeDirection = order === 'oldest' ? 1 : -1;
    return (a,b) => countDirection * ((a.recallCount || 0) - (b.recallCount || 0)) ||
        timeDirection * (a.messageId - b.messageId || (a.orderIndex || 0) - (b.orderIndex || 0)) ||
        (String(a.factId) < String(b.factId) ? -1 : String(a.factId) > String(b.factId) ? 1 : 0);
}

const sourceKinds = { ACTOR:'actor', WITNESS:'witness', HEARSAY:'hearsay', INFERRED:'inferred', RUMOR_FALSE:'rumor' };
const memoryLabels = {
    actor:'亲历', witness:'目击', hearsay:'听传', inferred:'推测',
    rumor:'谣言', conflict:'存疑', secret:'秘密', other:'未知'
};

// Cards, matrix cells and request snapshots use the same precedence. A shared
// line may combine firsthand and witnessed accounts, so never copy the first
// holder's source label to everyone else.
function memoryKind(item, fact = item) {
    if (!item || item.unknown || item.forgotten || fact?.sourceDeleted ||
        ['forgotten','invalid','revoked','unknown'].includes(item.status)) return 'other';
    if (item.sharedNpcs?.length > 1) return fact?.isSecret ? 'secret' : 'other';
    if (item.conflictRumor || item.hasConflict || item.status === 'disputed' || item.kind === '存疑') return 'conflict';
    if (item.sourceType === 'RUMOR_FALSE' || item.status === 'rumor') return 'rumor';
    if (fact?.isSecret) return 'secret';
    return Object.hasOwn(sourceKinds,item.sourceType) ? sourceKinds[item.sourceType] : 'other';
}

function recallKindBadge(item) {
    const kind = memoryKind(item);
    return kind === 'other' ? '' : `<span class="egm-memory-kind">${memoryLabels[kind]}</span>`;
}

const memorySymbols = {
    actor:'seal', witness:'eye', hearsay:'message', inferred:'star',
    rumor:'rumor', conflict:'warning', secret:'lock', other:'minus'
};

function memoryCardHead(item, persona) {
    const kind = memoryKind(item);
    const source = sourceTypeLabel(item.sourceType, item.sourceNpc, persona);
    const description = kind === 'secret' || kind === 'conflict' ? memoryLabels[kind] : '';
    const label = description && source && description !== source ? `${description} · ${source}` : description || source;
    const floor = Number(item.messageId ?? 0);
    const when = `第 ${floor} 楼` + (item.learnedAtMsg > floor ? `发生 · 第 ${item.learnedAtMsg} 楼获知` : '');
    const details = [item.isCore && '核心常驻', item.storyTime, item.isSecret && kind !== 'secret' && '秘密'].filter(Boolean);
    return `<div class="egm-memory-meta egm-memory-foot">
      <div class="egm-memory-origin">
        <span class="egm-memory-kind">${egIcon(memorySymbols[kind])}${escapeHtml(label)}</span>
        <span>${escapeHtml(when)} · ${escapeHtml(item.shortId || item.factId)}</span>
      </div>
      ${recallCountLabel(item)}
    </div>${details.length ? `<div class="egm-source-extra">${escapeHtml(details.join(' · '))}</div>` : ''}`;
}

function recallCountLabel(item) {
    const count = Number.isSafeInteger(item.recallCount) && item.recallCount > 0 ? item.recallCount : 0;
    const hint = '本角色的记忆进入可核验的正式请求并收到正文回复，每轮计一次。旧聊天仅统计仍能核验的记录。';
    return `<span class="egm-recall-count" title="${hint}">${egIcon('history')}召回 <b>${count}</b> 次</span>`;
}

function memoriesTabHtml(state = {}) {
    return `<section class="egm-tabpanel" data-tabpanel="memories" role="tabpanel">
      <div class="egm-settings-card egm-add-npc-card" data-wb="npcManagement" data-open="${addNpcOpen ? 'true' : 'false'}">
        <div class="egm-actions"><input class="text_pole" type="text" maxlength="120" data-wb="newNpcName" placeholder="输入重要角色名（可重新登记已删除角色）"><button type="button" class="menu_button" data-action="addNpc">添加人物</button><button type="button" class="menu_button egm-btn-sm" data-action="toggleAddNpc" title="收起新增人物栏">收起</button></div>
        <div class="egm-hint-text" data-wb="excludedNpcList"></div>
      </div>
      <div class="egm-empty-hero" data-wb="emptyState" hidden>
        <div class="egm-empty-icon" aria-hidden="true">✦</div>
        <p class="egm-empty-title">当前聊天还没有角色记忆</p>
        <p class="egm-empty-desc">新聊天会在对话过程中自动记录角色记忆，无需手动操作。如果这是以前聊过的老存档，可以一键提取旧记录。</p>
        <div class="egm-actions">
          <button class="menu_button egm-btn-primary" type="button" data-action="gotoBackfill">去提取老存档记忆 →</button>
          <button class="menu_button" type="button" data-action="toggleAddNpc">＋ 手动登记人物</button>
        </div>
      </div>
      <div class="egm-memories-workspace" data-wb="activeState">
        <div class="egm-npc-picker">
          <div class="egm-npc-pills" data-wb="npcPills" role="group" aria-label="切换角色">
            <button class="egm-npc-pill" data-action="selectPersona" data-wb="personaPill" type="button" hidden></button>
            <div class="egm-npc-track" data-wb="npcTrack"></div>
          </div>
          <button type="button" class="egm-npc-pill egm-npc-add-pill" data-action="toggleAddNpc" title="手动登记新角色" aria-label="新增角色" hidden>${egIcon('plus')}</button>
        </div>
        <select class="text_pole" data-wb="npcSelect" hidden></select>
        <div class="egm-memories-workspace" data-wb="npcWorkspace">
        <div class="egm-npc-compact-bar" data-wb="npcCompactBar">
          <div class="egm-npc-compact-info">
            <strong class="egm-npc-compact-name" data-wb="npcCompactName"></strong>
            <span class="egm-npc-compact-sub" data-wb="npcCompactSub"></span>
          </div>
          <div class="egm-actions">
            <button class="egm-pill-btn" type="button" data-action="openFollowups" aria-label="查看约定与伏笔">${egIcon('mark')}约定</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="toggleNpcManage" data-wb="npcManageBtn">${egIcon('adjust')}<span data-wb="npcManageLabel">管理</span></button>
          </div>
        </div>
        <div class="egm-alias-insights" data-wb="aliasInsights" hidden></div>

        <div class="egm-npc-manage-drawer" data-wb="npcManageDrawer" data-open="${npcManageOpen ? 'true' : 'false'}">
          <div class="egm-settings-card egm-profile-card" data-wb="npcProfileCard" data-editing="${profileEditOpen ? 'true' : 'false'}">
            <div class="egm-profile-head">
              <div class="egm-profile-title-wrap">
                <strong class="egm-section-title">角色档案</strong>
                <span class="egm-profile-meta" data-wb="npcProfileMeta"></span>
              </div>
              <div class="egm-profile-head-actions">
                <button class="egm-pill-btn" type="button" data-action="seedNpcProfileFromLore" title="通过记忆分析接口读取角色世界书，未配置副模型时在本地处理。保留手动修订和剧情变化">${egIcon('book')}<span>同步世界书</span></button>
                <button class="egm-pill-btn" type="button" data-action="toggleProfileEdit" data-wb="profileEditBtn" aria-expanded="${profileEditOpen ? 'true' : 'false'}">${egIcon('edit')}<span data-wb="profileEditLabel">${profileEditOpen ? '收起编辑' : '编辑'}</span></button>
              </div>
            </div>
            <div class="egm-profile-activity" data-wb="profileActivity" hidden></div>
            <div class="egm-stage-bar" data-wb="profileStageBar" hidden></div>
            <div class="egm-continuity-box" data-wb="profileContinuity" ${profileEditOpen ? 'hidden' : 'hidden'}></div>
            <ul data-wb="profileDetails" class="egm-profile-details" hidden></ul>
            <div class="egm-profile-editor-wrap" data-wb="profileEditorWrap" ${profileEditOpen ? '' : 'hidden'}>
              <div class="egm-edit-group-label">基础设定</div>
              <div class="egm-profile-grid">
                <label class="egm-meta-field">
                  <span>身份</span>
                  <textarea class="text_pole" rows="1" data-profile-field="identity" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="identity"></small>
                </label>
                <label class="egm-meta-field">
                  <span>职业与职务</span>
                  <textarea class="text_pole" rows="1" data-profile-field="role" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="role"></small>
                </label>
                <label class="egm-meta-field">
                  <span>所属势力</span>
                  <textarea class="text_pole" rows="1" data-profile-field="affiliation" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="affiliation"></small>
                </label>
                <label class="egm-meta-field">
                  <span>外貌与穿戴</span>
                  <textarea class="text_pole" rows="1" data-profile-field="appearance" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="appearance"></small>
                </label>
                <label class="egm-meta-field">
                  <span>小名/外号</span>
                  <input class="text_pole" type="text" data-wb="aliases">
                </label>
                <label class="egm-meta-field">
                  <span>角色专长</span>
                  <input class="text_pole" type="text" data-wb="abilities">
                </label>
                <label class="egm-meta-field egm-field-full">
                  <span>自我称谓</span>
                  <input class="text_pole" type="text" data-profile-field="selfTitle" maxlength="16" placeholder="如：本座 / 在下 / 妾身（普通「我」可留空）">
                  <small class="egm-profile-origin" data-profile-origin="selfTitle"></small>
                </label>
                <label class="egm-meta-field egm-field-full">
                  <span>公开印象</span>
                  <textarea class="text_pole" rows="1" data-profile-field="publicTraits" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="publicTraits"></small>
                </label>
              </div>
              <div class="egm-edit-group-label">动态状态</div>
              <div class="egm-profile-grid">
                <label class="egm-meta-field">
                  <span>当前处境</span>
                  <textarea class="text_pole" rows="1" data-profile-field="status" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="status"></small>
                </label>
                <label class="egm-meta-field">
                  <span>伤势与健康</span>
                  <textarea class="text_pole" rows="1" data-profile-field="health" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="health"></small>
                </label>
                <label class="egm-meta-field egm-field-full">
                  <span>持有物品</span>
                  <textarea class="text_pole" rows="1" data-profile-field="items" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="items"></small>
                </label>
              </div>
              <div class="egm-profile-grid">
                <label class="egm-meta-field egm-profile-private">
                  <span>${egIcon('lock')} 内在底细 · 仅本人视角</span>
                  <textarea class="text_pole" rows="1" data-profile-field="privateTraits" maxlength="160"></textarea>
                  <small class="egm-profile-origin" data-profile-origin="privateTraits"></small>
                </label>
              </div>
              <div class="egm-profile-preview" data-wb="profilePreview" aria-live="polite" hidden></div>
              <div class="egm-profile-edit-bar">
                <label class="egm-meta-field egm-profile-scope">
                  <span>生效范围</span>
                  <select class="text_pole" data-wb="profileScope">
                    <option value="current" selected>从本楼起</option>
                    <option value="all">修正全部历史</option>
                  </select>
                  <small data-wb="profileScopeNote"></small>
                </label>
                <div class="egm-profile-edit-actions">
                  <button class="menu_button egm-btn-sm" type="button" data-action="cancelProfileEdit">取消</button>
                  <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="saveNpcProfile">保存档案</button>
                </div>
              </div>
            </div>
            <div class="egm-profile-locks" data-wb="profileLocks"></div>
            <div class="egm-profile-disclosures">
              <details class="egm-profile-history" data-wb="profileHistoryBox" hidden>
                <summary>查看档案变更记录</summary>
                <ol data-wb="profileHistory"></ol>
                <button type="button" class="menu_button egm-btn-sm" data-wb="profileHistoryMore" hidden>再显示 20 条</button>
              </details>
              <details class="egm-profile-more" data-wb="profileMoreBox">
                <summary>角色管理</summary>
                <div class="egm-profile-more-body">
                  <div class="egm-hint-text" data-wb="loreState"></div>
                  <div class="egm-actions egm-profile-manage-actions">
                    <button class="menu_button egm-btn-sm" type="button" data-action="archiveNpc" title="移入背景区：不占活跃列表、不参与召回，保留历史随时可恢复">移入背景</button>
                    <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteNpc" title="删除当前角色及个人记忆，保留其他角色记忆">删除人物</button>
                  </div>
                  <div class="egm-npc-merge-row" data-wb="mergeRow" hidden>
                    <span class="egm-merge-label">将当前角色无损并入：</span>
                    <select class="text_pole egm-merge-select" data-wb="mergeTarget" aria-label="合并目标角色"></select>
                    <button class="menu_button egm-btn-sm" type="button" data-action="mergeNpc" title="把当前角色的事件、事实与认知边无损并入目标角色，非泛称原名自动收为别名">合并角色</button>
                  </div>
                  ${promptGroupFoldHtml('loreProfile', state)}
                </div>
              </details>
            </div>
          </div>

          <div class="egm-settings-card egm-profile-card" data-wb="npcRelationsBox">
            <div class="egm-rel-list" data-wb="npcRelationsList"></div>
          </div>

          <div class="egm-settings-card egm-profile-card" data-wb="npcCommitmentsBox">
            <div class="egm-profile-head">
              <button class="egm-pill-btn" type="button" data-action="backFromFollowups" aria-label="返回角色记忆" hidden>${egIcon('left')}</button>
              <strong class="egm-section-title">约定与伏笔</strong>
              <button class="egm-pill-btn" type="button" data-action="addCommitment">${egIcon('plus')}新增约定</button>
            </div>
            <div class="egm-cmt-list" data-wb="npcCommitmentsList"></div>
          </div>

          <div class="egm-settings-card egm-profile-card" data-wb="npcChaptersBox">
            <div class="egm-profile-head">
              <strong class="egm-section-title">${egIcon('stack')} 主观阶段结晶（千楼压缩）</strong>
              <button class="menu_button egm-btn-sm" type="button" data-action="consolidateNpcChapters" title="通过记忆分析接口整理角色已知的早期记忆，未配置副模型时在本地处理">${egIcon('star')}结晶旧记忆</button>
            </div>
            <div class="egm-cmt-list" data-wb="npcChaptersList"></div>
            ${promptGroupFoldHtml('chapter', state)}
          </div>

          <div class="egm-settings-card egm-tier-card" data-wb="roleTierBar" hidden></div>

          <div class="egm-settings-card" data-wb="npcRepair">
            <div class="egm-actions"><select class="text_pole" data-wb="npcRepairMode" aria-label="人物补缺范围"><option value="smart">智能筛选（原文优先）</option><option value="full">完整扫描（更耗 API）</option></select><button class="menu_button egm-btn-primary" type="button" data-action="repairNpc">当前人物智能补缺</button><button class="menu_button" type="button" data-action="stopNpcRepair" hidden>停止补缺</button></div>
            <p class="egm-hint-text">通过建图与回填接口补充当前人物缺失的记忆，可能消耗 API 额度。已知事实不覆盖，其他人物不补写。</p>
            <div data-wb="npcRepairProgress" aria-live="polite"></div>
            ${promptGroupFoldHtml('npcRepair', state)}
          </div>
        </div>
        <div class="egm-filter-bar">
          <div class="egm-memory-tools">
            <div class="egm-memory-search">
              ${egIcon('search')}<input class="text_pole egm-search-input" type="search" data-wb="search" aria-label="搜索当前角色记忆" value="${escapeHtml(memorySearchQuery)}" placeholder="搜索角色记忆">
              <button type="button" data-action="clearMemorySearch" aria-label="清除搜索">${egIcon('close')}</button>
            </div>
            ${memorySortControl('memorySort')}
          </div>
          <div class="egm-filter-pills" role="group" aria-label="筛选记忆类型">
            <button type="button" class="egm-pill-btn ${memoryFilter === 'all' ? 'is-active' : ''}" data-action="setFilter" data-filter="all">全部</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'core' ? 'is-active' : ''}" data-action="setFilter" data-filter="core" data-memory-kind="core">${egIcon('star')}仅核心</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'secret' ? 'is-active' : ''}" data-action="setFilter" data-filter="secret" data-memory-kind="secret">${egIcon('lock')}仅秘密</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'rumor' ? 'is-active' : ''}" data-action="setFilter" data-filter="rumor" data-memory-kind="conflict">传闻 / 存疑</button>
            <button type="button" class="egm-pill-btn ${memoryFilter === 'compacted' ? 'is-active' : ''}" data-action="setFilter" data-filter="compacted" data-wb="compactedFilterBtn" hidden>已休眠<span data-wb="compactedCount"></span></button>
            <button type="button" class="egm-pill-btn egm-add-fact-toggle" data-action="toggleAddFact" title="为当前角色手动补记一条记忆">${egIcon('plus')}记一条</button>
          </div>
        </div>

        <div class="egm-settings-card egm-add-fact-drawer" data-wb="addFactDrawer" hidden>
          <div class="egm-profile-head">
            <strong class="egm-section-title">手动补记一条记忆</strong>
            <button class="menu_button egm-btn-sm" type="button" data-action="toggleAddFact">收起</button>
          </div>
          <textarea class="text_pole" rows="2" data-add-fact="content" placeholder="填写客观事实正文（将自动登记并授予当前选中角色知情）…"></textarea>
          <div class="egm-settings-grid">
            <label class="egm-meta-field">
              <span>知情来源</span>
              <select class="text_pole" data-add-fact="sourceType">
                <option value="ACTOR">亲身经历</option>
                <option value="WITNESS">亲眼目击</option>
                <option value="HEARSAY">听闻转述</option>
                <option value="INFERRED">线索推测</option>
                <option value="RUMOR_FALSE">轻信谣言</option>
              </select>
            </label>
            <label class="egm-meta-field">
              <span>楼层编号（留空=最新楼）</span>
              <input class="text_pole" type="number" min="0" data-add-fact="floor" placeholder="自动">
            </label>
          </div>
          <label class="egm-meta-field">
            <span>该角色以为的失真/误解版本（可选，留空=与正文一致）</span>
            <input class="text_pole" type="text" data-add-fact="distortedContent" placeholder="如：误以为是张警官拿走了钥匙">
          </label>
          <div class="egm-actions" style="justify-content:space-between;">
            <label class="egm-checkbox-inline"><input type="checkbox" data-add-fact="isSecret"> 标记为秘密</label>
            <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="addManualFact">添加记忆</button>
          </div>
        </div>

        <div class="egm-open-doubts" data-wb="roleOpenDoubts" hidden></div>
        <div class="egm-compacted-bar" data-wb="compactedBar" hidden></div>
        <div class="egm-leak-alerts" data-wb="roleLeakAlerts" hidden></div>
        <div class="egm-memory-paging" data-wb="memoryPaging" hidden></div>
        <div class="egm-memory-list" data-wb="memoryList"></div>
        <div class="egm-memory-paging" data-wb="memoryPaging" hidden></div>
        </div>
      </div>
      <details class="egm-settings-card egm-fold-card" data-wb="archivedNpcSection" hidden>
        <summary class="egm-fold-summary">
          <span class="egm-section-title">${egIcon('hide')}<span data-wb="archivedNpcTitle">背景角色（0）</span></span>
          <span class="egm-fold-sub">路人或退场角色不占活跃列表、不参与召回，保留历史与别名随时可恢复。</span>
        </summary>
        <div class="egm-fold-body egm-cmt-list" data-wb="archivedNpcList"></div>
      </details>
    </section>`;
}

function backfillTabHtml(state = {}) {
    const mode = state.mode === 'book' ? 'book' : 'gap';
    const inspector = state.inspector || {};
    const s = state.settings || {};
    const rawBatchTokens = Number(s.backfillBatchTokens);
    const backfillBatchTokens = Number.isFinite(rawBatchTokens) && rawBatchTokens > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawBatchTokens)))
        : 0;
    const batchBudgetLabel = backfillBatchTokens > 0 ? `手动 ${backfillBatchTokens} tokens` : '自动（大模型最高 100k）';
    const skipRefusedSources = Boolean(s.skipRefusedSources);
    const batchFaultLabel = skipRefusedSources ? '拒答自动跳过' : '遇截断/超时自动二分拆批';
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const skipSummary = state.skipSummary || inspector.skipSummary || '';
    return `<section class="egm-tabpanel" data-tabpanel="backfill" role="tabpanel" hidden>
      <h3 class="egm-tab-title">老存档回填</h3>
      <div class="egm-progress-card">
        <div class="egm-progress-head">
          <span class="egm-progress-label">提取状态</span>
          <strong class="egm-progress-text" data-state="progress">${escapeHtml(state.progress || '可开始提取')}</strong>
        </div>
        <div class="egm-progress-track" data-state="progressTrack">
          <div class="egm-progress-bar"></div>
        </div>
        <div class="egm-coverage-summary" data-state="coverageCounts">历史裁剪标记 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼</div>
        <div class="egm-skip-summary" data-state="skipSummary" style="margin-top:6px;font-size:12px;color:var(--egm-warn, #d98218);${skipSummary ? '' : 'display:none;'}">${escapeHtml(skipSummary ? `跳过提示：${skipSummary}` : '')}</div>
      </div>

      <h3 class="egm-subhead">${egIcon('book')}提取方式</h3>
      <div class="egm-radio-cards" role="radiogroup" aria-label="提取方式">
        <label class="egm-radio-card ${mode === 'gap' ? 'is-selected' : ''}">
          <input type="radio" name="egm-mode" value="gap" ${mode === 'gap' ? 'checked' : ''}>
          <div class="egm-radio-body">
            <strong>智能补缺（推荐）</strong>
            <span>优先用回复原文补缺，包括最近楼层和可核验的折叠楼，原文缺失时再用归档。用户输入不单独回填。待补 0 楼也会自动核对角色档案与世界书，必要时分批调用记忆分析接口。</span>
          </div>
        </label>
        <label class="egm-radio-card ${mode === 'book' ? 'is-selected' : ''}">
          <input type="radio" name="egm-mode" value="book" ${mode === 'book' ? 'checked' : ''}>
          <div class="egm-radio-body">
            <strong>仅提取世界书</strong>
            <span>只从已生成的总结世界书中提取，不扫描聊天楼层</span>
          </div>
        </label>
      </div>

      <div class="egm-backfill-check" data-state="backfillPreview" ${mode === 'book' ? 'hidden' : ''}>
        <div class="egm-history-routing">
          <button class="menu_button" type="button" data-action="previewBackfill" ${!state.hasChat || state.running ? 'disabled' : ''}>${egIcon('eye')}预览补缺楼层</button>
          <span>只读预览，不调用模型，不写入记忆。</span>
        </div>
        <div data-state="backfillPlan" role="status" aria-live="polite" hidden></div>
      </div>
      <div class="egm-job-primary">
        <button class="menu_button egm-btn-primary egm-btn-lg" data-action="start" type="button" ${!state.hasChat || state.running ? 'hidden' : ''}>${egIcon('play')}开始回填记忆</button>
        <button class="menu_button egm-btn-stop egm-btn-lg" data-action="stop" type="button" ${state.running ? '' : 'hidden'}>${egIcon('stop')}停止提取</button>
      </div>

      <details class="egm-settings-card egm-fold-card" data-fold="backfillBatch">
        <summary class="egm-fold-summary">
          <span class="egm-section-title">${egIcon('stack')}批量与容错设置</span>
          <span class="egm-fold-sub" data-state="backfillBatchLabel">${escapeHtml(batchBudgetLabel)} · ${escapeHtml(batchFaultLabel)}</span>
        </summary>
        <div class="egm-fold-body">
          <label class="egm-field">
            <span>单批输入 Token 预算（0 = 自动）${helpDotHtml('填 0 按模型自动分批（主流大模型最高 10 万 tokens），也可手动输入 1500～200000；超时、截断或拒答会自动二分拆小并退避重试。', '单批输入 Token 预算')}</span>
            <input class="text_pole" type="number" min="0" max="200000" step="500" data-config-field="backfillBatchTokens" value="${escapeHtml(backfillBatchTokens)}" placeholder="0 = 自动（主流大模型最高 100000）">
          </label>
          <label class="egm-backfill-toggle-row">
            <span>回填时自动跳过拒答来源${helpDotHtml('遇到模型拒答的楼层时自动跳过并继续后续回填，同时保留跳过项记录供核对。', '自动跳过拒答来源')}</span>
            <input type="checkbox" data-config-field="skipRefusedSources" ${skipRefusedSources ? 'checked' : ''}>
          </label>
        </div>
      </details>

      <details class="egm-settings-card egm-fold-card" data-fold="extractRules">
        <summary class="egm-fold-summary">
          <span class="egm-section-title">${egIcon('adjust')}正文提取规则（可选）</span>
          <span class="egm-fold-sub">助手正文规则同时用于建图、回填、召回和评分。#0 开场白未命中包含规则时，仍按排除规则提取正文。</span>
        </summary>
        <div class="egm-fold-body">
          <div class="egm-settings-grid">
            <label class="egm-field">
              <span>正文提取标签（填标签名自动匹配标签对）</span>
              <input class="text_pole" type="text" data-config-field="includeTags" value="${escapeHtml(s.includeTags || '')}" placeholder="如：ta_zh, story">
            </label>
            <label class="egm-field">
              <span>排除标签</span>
              <input class="text_pole" type="text" data-config-field="excludeTags" value="${escapeHtml(s.excludeTags || '')}" placeholder="如：ta_plan, ta_status">
            </label>
          </div>
          <div class="egm-settings-grid" style="margin-top:8px;">
            <label class="egm-field">
              <span>正文提取正则</span>
              <textarea class="text_pole" rows="2" data-config-field="includeRegex" placeholder="每行一条正则，如 /&lt;story&gt;([\\s\\S]*?)&lt;\\/story&gt;/gi">${escapeHtml(s.includeRegex || '')}</textarea>
            </label>
            <label class="egm-field">
              <span>删除正则</span>
              <textarea class="text_pole" rows="2" data-config-field="excludeRegex" placeholder="每行一条正则，如 /\\[第\\d+楼.*?\\]/g">${escapeHtml(s.excludeRegex || '')}</textarea>
            </label>
          </div>
        </div>
      </details>

      ${promptGroupFoldHtml('backfill', state, { card: true })}

      <details class="egm-settings-card egm-fold-card" data-fold="floorPreview">
        <summary class="egm-fold-summary">
          <span class="egm-section-title">${egIcon('eye')}选楼预览（调试）</span>
          <span class="egm-fold-sub">按实际楼号核对提取结果，开场楼从 #0 开始。用户输入仅预览原文。</span>
        </summary>
        <div class="egm-fold-body">
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap;">
            <label style="display:flex;align-items:center;gap:6px;font-size:13px;">
              <span>楼层编号：</span>
              <input class="text_pole" type="number" min="0" data-preview-field="floor" value="0" style="width:72px;padding:4px 8px;">
            </label>
            <button class="menu_button egm-btn-sm" type="button" data-action="previewFloor">预览此楼</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="recoverPreview" hidden style="display:none">确认候选并补提此楼</button>
            <span class="egm-badge" data-preview="statusBadge" style="display:none;"></span>
          </div>
          <div class="egm-preview-reason" data-preview="reasonBox" style="display:none;margin-bottom:10px;padding:8px 12px;border-radius:4px;font-size:12px;line-height:1.4;"></div>
          <div class="egm-preview-grid">
            <div>
              <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;">原始文本 (raw)</div>
              <textarea class="text_pole" data-preview="raw" rows="5" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="点击「预览此楼」查看该楼原始消息"></textarea>
            </div>
            <div>
              <div style="font-size:12px;font-weight:600;margin-bottom:4px;opacity:.85;" data-preview="textLabel">实际输入 (text)</div>
              <textarea class="text_pole" data-preview="text" rows="5" readonly style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px;resize:vertical;" placeholder="用于建图与查询的正文，用户输入保留原文"></textarea>
            </div>
          </div>
        </div>
      </details>

      ${legacyVectorBarHtml(inspector)}

      <div class="egm-reindex-bar" data-state="reindexBar" ${vectorEnabled ? '' : 'hidden'}>
        <span data-state="reindexHint">可为历史记忆和失真传闻补齐向量</span>
        <button class="menu_button egm-btn-sm" data-action="reindex" type="button" ${!state.hasChat || state.running ? 'disabled' : ''}>为旧记忆补齐向量</button>
      </div>
    </section>`;
}

function formatBackendSyncText(inspector = {}) {
    const status = inspector.backendSyncStatus || 'idle';
    const bytes = Number(inspector.backendSyncBytes) || 0;
    const kb = Math.max(1, Math.round(bytes / 1024));
    if (status === 'synced') return `已自动同步到酒馆后端（${kb} KB）`;
    if (status === 'pending') return '正在同步到酒馆后端…';
    if (status === 'too_large') return `后端快照超限（${kb} KB，仅保留本地 IndexedDB）`;
    if (status === 'error') return `后端同步失败（${inspector.backendSyncError || '仅保留本地 IndexedDB'}）`;
    return '待同步（有新记忆更新时自动同步到酒馆后端）';
}

function overviewTabHtml() {
    return `<section class="egm-tabpanel" data-tabpanel="overview" role="tabpanel" hidden>
      <div data-state="overviewStats"></div>
      <div class="egm-overview-grid">
        <section>
          <h3 class="egm-subhead">${egIcon('stack')}本轮请求预算 · 估算</h3>
          <div data-state="tokenBreakdown" class="egm-token-panel egm-settings-card"></div>
        </section>
        <section>
          <h3 class="egm-subhead">${egIcon('compass')}当前会话</h3>
          <div class="egm-settings-card egm-ov-session">
            <div class="egm-ov-row">
              <span>三红联动</span>
              <span data-state="overviewLink"></span>
            </div>
            <div class="egm-ov-row">
              <span>角色知情边界</span>
              <button class="menu_button egm-btn-sm" type="button" data-action="gotoMatrix">${egIcon('grid')}查看矩阵</button>
            </div>
            <label class="egm-ov-row">
              <span>自动跟进约定</span>
              <input type="checkbox" data-state="overviewAutoCommitments">
            </label>
            <div class="egm-ov-row">
              <span>回填进度</span>
              <button class="menu_button egm-btn-sm" type="button" data-action="gotoBackfill">${egIcon('right')}查看进度</button>
            </div>
            <div data-state="overviewContext"></div>
          </div>
        </section>
      </div>
      <h3 class="egm-subhead">${egIcon('chain')}三红联动与诊断</h3>
      <section class="egm-settings-card egm-ov-diagnostics" data-ov-section="transam">
        <div class="egm-ta-pills" data-state="overviewTaPills"></div>
        <div class="egm-ta-progress-wrap" data-state="overviewTaProgressWrap" hidden>
          <div class="egm-ta-progress-bar" data-state="overviewTaProgressBar"></div>
          <div class="egm-ta-progress-meta" data-state="overviewTaProgressMeta"></div>
          <div class="egm-floor-statuses" data-state="overviewTaProgressFloors"></div>
        </div>
        <div class="egm-hint-text" data-state="overviewTaNote" hidden></div>
        <div class="egm-ta-alert" data-state="transamConflictAlert" hidden></div>
        <div class="egm-actions">
          <button class="menu_button egm-btn-sm" type="button" data-action="inspectTransam">刷新联动诊断</button>
          <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="syncTransam">同步三红大总结</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="acceptTransamGaps" hidden>忽略当前缺口</button>
          <button class="menu_button egm-btn-sm egm-btn-warn" type="button" data-action="releaseBlockingFloors" hidden>一键释放阻塞楼层</button>
          <button class="menu_button egm-btn-sm" type="button" data-action="auditMemory">快速记忆体检</button>
        </div>
        <div class="egm-ta-result-box" data-state="overviewTaLastResult" hidden></div>
        <details class="egm-ta-backdrops" data-state="overviewTaBackdrops" hidden>
          <summary class="egm-ta-backdrops-summary" data-state="overviewTaBackdropsTitle">精细宏观底稿明细</summary>
          <div class="egm-ta-backdrops-toolbar">
            <span class="egm-hint-text" data-state="overviewTaBackdropsHint">已缓存在当前聊天本地图谱中，出站 0ms 自动按视角拼装。</span>
            <button class="menu_button egm-btn-sm" type="button" data-action="forceRefreshBackdrops" hidden>全部重新生成</button>
          </div>
          <div class="egm-ta-backdrops-list" data-state="overviewTaBackdropsList"></div>
        </details>
        <details class="egm-ta-raw-details" data-state="transamRawWrap" hidden>
          <summary>开发者原始诊断 JSON</summary>
          <pre data-state="transamReport" hidden style="white-space:pre-wrap;max-height:260px;overflow:auto;"></pre>
        </details>
      </section>
      <section class="egm-settings-card egm-ov-audit-card" data-state="overviewAuditCard" data-ov-section="audit" hidden>
        <div class="egm-ta-head">
          <h3 class="egm-section-title" style="margin:0;">快速记忆体检结果</h3>
          <button class="menu_button egm-btn-sm" type="button" data-action="closeOverviewAudit">收起</button>
        </div>
        <div class="egm-audit-visual" data-state="auditVisual" hidden></div>
        <details class="egm-ta-raw-details" data-state="auditRawWrap" hidden>
          <summary>开发者原始体检 JSON</summary>
          <pre data-state="auditReport" hidden style="white-space:pre-wrap;max-height:260px;overflow:auto;"></pre>
        </details>
      </section>
      <section class="egm-settings-card">
        <h3 class="egm-section-title">待处理联动提醒</h3>
        <div data-state="overviewTodos" class="egm-ov-todos"></div>
      </section>
    </section>`;
}

const MATRIX_PAGE_SIZE = 40;
const MATRIX_STATUSES = {
    active: '当前有效', historical: '旧认知', disputed: '有冲突', partial: '局部或失真',
    rumor: '谣言', inferred: '推测', revoked: '已撤销', forgotten: '已忘却', invalid: '来源失效', unknown: '未知'
};
const MATRIX_LOG_STATES = {
    sent: '进入最终请求', referenced: '正文引用', budget: '超预算未发', selected: '入选待核对',
    failed: '生成已取消', unverified: '未核实', not_recalled: '已知未召回'
};
const matrixStatusLabel = key => Object.hasOwn(MATRIX_STATUSES, key) ? MATRIX_STATUSES[key] : '';
const matrixLogLabel = key => Object.hasOwn(MATRIX_LOG_STATES, key) ? MATRIX_LOG_STATES[key] : '';
const emptyMatrixFilters = () => ({ offset: 0, query: '', npcIds: [], asOf: null, status: '', sort: 'event' });
let matrixFilters = emptyMatrixFilters();
let matrixChatId = '';
let matrixSearchTimer = null;
let matrixToolsOpen = false;

function matrixTabHtml() {
    return `<section class="egm-tabpanel" data-tabpanel="matrix" role="tabpanel" hidden>${matrixWorkspaceHtml()}</section>`;
}

function dataTabHtml() {
    return `<section class="egm-tabpanel egm-data-panel" data-tabpanel="data" role="tabpanel" hidden>
      <div class="egm-data-carriers" data-state="dataCarriers"></div>
      <section class="egm-settings-card egm-data-toolbar-card">
        <div class="egm-data-toolbar">
          <label class="egm-lookup egm-data-search-wrap">
            ${egIcon('search')}
            <input class="text_pole egm-search-input" type="search" data-data="search" aria-label="搜索全部落地数据" placeholder="搜角色、事实、f编号、H编号、#楼层、纪要、约定、底稿…" value="">
          </label>
          <div class="egm-actions egm-data-actions">
            <button class="menu_button egm-btn-sm" type="button" data-action="refreshDataView">${egIcon('history')}刷新</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="copyDataSummary">${egIcon('copy')}复制摘要</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="exportCompact">导出备份</button>
          </div>
        </div>
        <div class="egm-data-cats" data-state="dataCats" role="group" aria-label="落地数据分类"></div>
      </section>
      <div class="egm-data-body" data-state="dataBody"></div>
    </section>`;
}

function matrixWorkspaceHtml() {
    const options = dict => Object.entries(dict).map(([key, label]) => `<option value="${key}">${label}</option>`).join('');
    return `<div class="egm-mx-sections" role="group" aria-label="矩阵类型" ${actions?.inspectRelations ? '' : 'hidden'}>
        <button type="button" class="egm-pill-btn is-active" data-action="showKnowledge" aria-pressed="true">知情矩阵</button>
        <button type="button" class="egm-pill-btn" data-action="showRelations" aria-pressed="false">关系图</button>
      </div>
      <section data-state="relationGraph" hidden></section>
      <section class="egm-settings-card egm-mx-workspace" data-state="knowledgeWorkspace">
        <div class="egm-matrix-head">
          <div class="egm-mx-view-switch" role="group" aria-label="矩阵视图">
            <button type="button" class="egm-pill-btn" data-action="setMatrixView" data-matrix-view="cards">卡片</button>
            <button type="button" class="egm-pill-btn" data-action="setMatrixView" data-matrix-view="table">矩阵表</button>
          </div>
          <label class="egm-checkbox-inline"><input type="checkbox" data-wb="matrixOnlySecret">仅秘密</label>
          <button type="button" class="egm-pill-btn egm-mx-toggle" data-action="matrixToggleTools"
            aria-expanded="false" aria-controls="egm-matrix-filters">${egIcon('adjust')}筛选</button>
        </div>
        <label class="egm-lookup">
          ${egIcon('search')}
          <input class="text_pole" type="search" data-mx="query" autocomplete="off" aria-label="搜索全部记忆" placeholder="搜索事实、角色版本或编号">
        </label>
        <div class="egm-mx-time">
          <label>回看第 <input type="number" class="text_pole" inputmode="numeric" min="0" step="1" data-mx="asOf" aria-label="回看楼层"> 楼</label>
          <input type="range" min="0" step="1" data-mx="slider" aria-label="选择回看楼层">
          <button class="egm-pill-btn" type="button" data-action="matrixLatest" aria-label="回到最新">最新</button>
        </div>
        <div class="egm-mx-tools" id="egm-matrix-filters" data-state="matrixTools" hidden>
          <div class="egm-mx-query">
            <select class="text_pole" data-mx="status" aria-label="筛选知情状态">
              <option value="">全部状态</option>
              <optgroup label="角色认知">${options(MATRIX_STATUSES)}</optgroup>
              ${typeof actions?.getMatrixLogState === 'function'
                  ? `<optgroup label="最近一次生成" data-state="matrixLogOptions">${options(MATRIX_LOG_STATES)}</optgroup>` : ''}
            </select>
            <select class="text_pole" data-mx="sort" aria-label="排序">
              <option value="event">按发生楼 ↓</option>
              <option value="learned">按获知楼 ↓</option>
            </select>
          </div>
          <details data-state="matrixCompare">
            <summary>${egIcon('profile')}对比人物 <span data-state="matrixNames"></span>${egIcon('down')}</summary>
            <div class="egm-mx-people" data-state="matrixPeople"></div>
          </details>
        </div>
        <div class="egm-mx-line egm-mx-selection" data-state="matrixSelection" hidden>
          <span data-state="matrixTimeHint" role="status"></span>
          <button class="menu_button egm-btn-sm" type="button" data-action="refreshMatrix">刷新</button>
          <button class="egm-pill-btn" type="button" data-action="matrixReset">重置</button>
        </div>
        <div class="egm-mx-line egm-mx-meta">
          <div class="egm-matrix-legend" aria-label="知情来源图例">
            ${Object.entries(memoryLabels).map(([kind, label]) =>
                `<span class="egm-mx-dot${kind === 'other' ? ' is-none' : ''}" data-memory-kind="${kind}">${label}</span>`).join('')}
          </div>
          <div class="egm-mx-line egm-mx-pages">
            <span data-state="matrixCount" role="status"></span>
            <span data-state="matrixPager"></span>
          </div>
        </div>
        <div class="egm-matrix-wrap" data-state="matrixTable"></div>
        <div data-state="matrixPager" class="egm-mx-bottom"></div>
        <div class="egm-matrix-detail" data-state="matrixDetail" role="region" aria-label="知情详情" hidden></div>
      </section>`;
}

function themeSwatchesHtml(activeTheme) {
    return UI_THEMES.map(t => `<button type="button" class="egm-theme-chip ${activeTheme === t.id ? 'is-active' : ''}"
        aria-pressed="${activeTheme === t.id}" data-action="setUiTheme" data-ui-theme="${t.id}" title="${escapeHtml(t.desc)}">
        <span class="egm-theme-dot" style="--swatch:${t.swatch}"></span><span>${escapeHtml(t.name)}</span>${egIcon('ok')}</button>`).join('');
}

function themePickerHtml(theme) {
    return `<dialog class="egm-theme-sheet" data-state="quickThemeMenu" data-open="false" aria-labelledby="egm-theme-heading">
      <div class="egm-sheet-heading"><strong id="egm-theme-heading">主题配色</strong>
        <button type="button" data-action="closeQuickTheme" aria-label="关闭配色面板">${egIcon('close')}</button>
      </div>
      <div class="egm-theme-pop-grid">${themeSwatchesHtml(theme)}</div>
    </dialog>`;
}

function showThemePicker(panel, open) {
    const menu = panel?.querySelector('[data-state="quickThemeMenu"]');
    if (!menu) return;
    quickThemeOpen = open;
    menu.dataset.open = String(open);
    panel.querySelectorAll('[data-action="toggleQuickTheme"]').forEach(el=>el.setAttribute('aria-expanded',String(open)));
    if (!open) {
        if (menu.open) menu.close?.();
        return;
    }
    choices?.close();
    if (!menu.open) menu.showModal?.();
    menu.scrollTop = 0;
    menu.querySelector('[data-action="closeQuickTheme"]')?.focus?.({preventScroll:true});
}

function currentFloorLabel(state) {
    const n = state.inspector?.roleFloor;
    return state.hasChat && Number.isInteger(n) && n >= 0 ? '第 ' + n + ' 楼' : '';
}

// Check bridge presence, history ownership and recent text protection separately.
function historyControls(ta = {}, s = {}) {
    const linked = Boolean(ta.coordinated);
    const paused = s.enabled === false;
    const historical = !ta.live && ta.detected && s.transamWindowOwner !== 'haro';
    const owner = linked ? (ta.patched ? '三红管理' : '等待确认') : (paused ? '哈啰已暂停' : '哈啰管理');
    const n = ta.historyFloors;
    let title, detail, warn = false;
    if (linked) {
        if (!ta.patched || !Number.isInteger(n) || typeof ta.modules?.historyWindow !== 'boolean') {
            title = '未能读取三红的历史设置';
            detail = '检测到三红，哈啰已暂停裁剪和自动隐藏。请检查联动预设和内置脚本。';
            warn = true;
        } else if (!ta.modules.historyWindow || n === 0) {
            title = !ta.modules.historyWindow ? '三红的本轮存档已关闭' : '全文楼数为 0，三红不压缩旧楼';
            detail = '近期正文保护未启用。要让写作模型看到近期完整剧情，请开启本轮存档，并将全文楼数设为正数。';
            warn = true;
        } else if (!ta.scriptReady || (ta.hasRows && !paused && !ta.recentNarrative)) {
            title = '近期正文保护尚未生效';
            detail = '未取得有效的近期楼层范围。请确认三红历史脚本已启用，并使用联动版预设。哈啰仍暂停旧楼裁剪。';
            warn = true;
        } else {
            title = '全文保留设为 ' + n + ' 楼';
            const count = ta.historyStepped ? '旧楼每 5 楼一批处理，实际可多留 0–4 楼。' : '';
            const fold = ta.historyFold == null ? '' : ta.historyFold ? '聊天界面折叠有摘要的旧楼。' : '聊天界面不折叠旧楼。';
            detail = '玩家输入和回复各算一楼。' + count + fold;
        }
    } else if (paused) {
        title = '历史处理已暂停';
        detail = '启用哈啰后恢复已保存的设置。';
    } else {
        title = '保留近期正文';
        detail = historical ? '仅发现三红旧记录。哈啰负责本轮请求，暂不新增隐藏标记。'
            : '哈啰在发给模型前裁剪已入库的旧楼。' + (s.steppedWindow ? '每 6 楼一批处理。' : '');
        if (ta.live && (!ta.historyUi || !ta.scriptReady || !n)) {
            warn = true;
            detail += '当前为手动接管。请核对三红存档开关和联动脚本，确认近期正文保护。';
        }
    }
    const protectedText = !paused && ta.recentNarrative && (!linked || !warn);
    const scope = paused ? '哈啰已暂停，记忆过滤未启用。'
        : protectedText ? (linked ? '三红管理正文窗口，哈啰已暂停裁剪和自动隐藏。' : '') + '近期正文供写作模型接续。哈啰单独标明各角色的知情范围。'
            : (linked && !ta.hasRows && !warn) ? '打开聊天后核对近期正文范围。'
            : '角色知情过滤可能影响近期正文。隐私和群像共同知情规则仍生效。';
    return { owner, title, detail, scope, warn, linked, protectedText,
        local: !linked && !paused,
        ghosts: !linked && !paused && !historical,
        canOpen: linked && ta.canOpenHistory,
        canSelectOwner: !paused && ta.live && ((ta.historyUi && ta.scriptReady && n > 0) || s.transamWindowOwner === 'haro') };
}

function syncHistoryControls(panel, ta, s) {
    const ui = historyControls(ta || {}, s);
    const find = key => panel.querySelector(`[data-state="${key}"]`);
    const put = (key, text) => { const node = find(key); if (node) node.textContent = text; };
    const toggle = (key, on) => {
        const block = find(key);
        if (!block) return;
        block.hidden = !on;
        block.querySelectorAll('input, select, button').forEach(el => { el.disabled = !on; });
    };
    put('historyOwner', ui.owner);
    put('historyTitle', ui.title);
    put('historyDetail', ui.detail);
    put('historyScope', ui.scope);
    const card = find('historyControls');
    if (card) card.dataset.warning = String(ui.warn);
    toggle('localWindow', ui.local);
    // Local history already has an editable window row. Managed windows
    // show the effective count in the history title instead.
    const title = find('historyTitle');
    if (title) title.hidden = ui.local && !ui.warn;
    toggle('autoHideRow', ui.ghosts);
    toggle('windowCoordHint', ui.linked);
    toggle('historyOwnerOptions', ui.canSelectOwner);
    const go = panel.querySelector('[data-action="openTransamHistory"]');
    if (go) { go.hidden = !ui.canOpen; go.disabled = !ui.canOpen; }
    put('historyFilterTitle', ui.protectedText ? '旧记录与摘要的知情过滤' : '历史记录的知情过滤');
}

// Steppers keep editable numeric inputs so pasted values and the keyboard
// use exactly the same bounds and save path as the increment buttons.
function configStepper(key, name, value, min, max, step = 1, locked = false) {
    const adjust = (amount, label, icon, atLimit) =>
        `<button type="button" data-action="stepConfig" data-field="${key}" data-step="${amount}" aria-label="${label}${name}" ${locked || atLimit ? 'disabled' : ''}>${egIcon(icon)}</button>`;
    return `<div class="egm-stepper" role="group" aria-label="${name}">
        ${adjust(-1, '减少', 'minus', value <= min)}
        <input class="text_pole" type="number" inputmode="numeric" min="${min}" max="${max}" step="${step}" data-config-field="${key}"
          aria-label="${name}" value="${escapeHtml(value)}" ${locked ? 'disabled' : ''}>
        ${adjust(1, '增加', 'plus', value >= max)}
    </div>`;
}

function settingsHeading(title, icon, aside = '') {
    return `<div class="egm-pref-heading"><h3>${egIcon(icon)}${title}</h3>${aside}</div>`;
}

function syncConfigStepper(stepper) {
    const input = stepper.querySelector('input');
    const value = Number(input.value);
    stepper.querySelectorAll('button').forEach(btn => {
        btn.disabled = input.disabled || (btn.dataset.step === '-1'
            ? value <= Number(input.getAttribute('min')) : value >= Number(input.getAttribute('max')));
    });
}

function renderSnapshotReview(panel,state) {
    const info=state.snapshotReview;
    const history=state.recoveryHistory;
    const banner=panel.querySelector('[data-state="conflictBanner"]');
    if (banner) banner.hidden=!info;
    const card=panel.querySelector('[data-state="snapshotReview"]');
    const backups=panel.querySelector('[data-state="recoveryPairs"]');
    for (const action of ['exportCompact','importFile','clearChat']) {
        const btn=panel.querySelector(`[data-action="${action}"]`);
        if (btn) btn.disabled=!!state.storageBlocked;
    }
    const sides=[['local','本机'],['backend','酒馆']];
    function exportsFor(token,revision) {
        return sides.map(([side,label])=>`<button type="button" class="menu_button egm-btn-sm"
            data-action="exportSnapshot" data-token="${escapeHtml(token)}" data-side="${side}"
            ${revision==null?'':'data-revision="'+Number(revision)+'"'}>导出${label}副本</button>`).join('');
    }
    if (card && card.dataset.token!==(info?.token || '')) {
        card.hidden=!info;
        card.dataset.token=info?.token || '';
        card.innerHTML=info ? `<h3 class="egm-section-title">存档冲突 · 修订 ${Number(info.revision)}</h3>
          <p class="egm-hint-text">两份记录均已保留，当前聊天的记忆读写已暂停。</p>
          <strong>差异涉及${escapeHtml(info.fields.join('、'))}</strong>
          ${sides.map(([side,label])=>`<div class="egm-pair-row"><b>${label}</b><span>${escapeHtml(info[side])}</span></div>`).join('')}
          <button type="button" class="menu_button egm-btn-sm" data-action="compareSnapshots" data-token="${escapeHtml(info.token)}">查看差异 · 含私密信息</button>
          <div data-state="snapshotSamples" hidden></div>
          <div class="egm-actions">${exportsFor(info.token)}</div>
          ${info.canChoose ? `<p class="egm-hint-text">确认后会先保留两份原件，再将所选图谱同步到本机和酒馆。两份记忆不会混合。</p>
          <div class="egm-actions">${sides.map(([side,label])=>`<button type="button" class="menu_button egm-btn-sm"
            data-action="restoreSnapshot" data-side="${side}" data-token="${escapeHtml(info.token)}">采用${label}版</button>`).join('')}</div>` :
          '<p class="egm-hint-text">存档归属或持久存储未通过核验。请先导出副本，确认当前聊天与分支。</p>'}` : '';
    }
    if (backups && backups.dataset.token!==(history?.token || '')) {
        backups.hidden=!history;
        backups.dataset.token=history?.token || '';
        backups.innerHTML=history ? `<summary>修复前的双份备份 · ${history.revisions.length} 组</summary>
          <p class="egm-hint-text">仅保存在此设备。导出的 JSON 可用于常规导入，不含向量。</p>
          ${history.revisions.map(r=>`<div class="egm-actions"><span>修订 ${Number(r)}</span>${exportsFor(history.token,r)}</div>`).join('')}` : '';
    }
}

function settingsTabHtml(state = {}) {
    const s = state.settings || {};
    const uiTheme = resolveUiTheme(state);
    const speakerMode = s.speakerMode || 'follow';
    const activeSpeaker = String(s.activeSpeaker || '');
    const isolationMode = s.isolationMode || 'strict';
    const recentWindowSize = Number(s.recentWindowSize) || 16;
    const topK = Number(s.topK) || 8;
    const maxPromptChars = Number(s.maxPromptChars) || 3200;
    const maskAbsentHistory = s.maskAbsentHistory !== false;
    const hideUnresolvedLedger = Boolean(s.hideUnresolvedLedger);
    const autoHideCoveredFloors = s.autoHideCoveredFloors !== false;
    const showHaroFab = s.showHaroFab !== false;
    const mergeAbsentPlaceholders = s.mergeAbsentPlaceholders !== false;
    const autoHideFabWithTransam = s.autoHideFabWithTransam !== false;
    const pluginHiddenCount = Number(state.inspector?.pluginHiddenCount) || 0;
    const ncRaw = s.nativeChronicle && typeof s.nativeChronicle === 'object' ? s.nativeChronicle : {};
    const ncEnabled = ncRaw.enabled !== false;
    const ncWriteMode = ncRaw.writeMode === 'relay' ? 'relay' : 'combined';
    const ncKeepRecentRawFloors = Number.isFinite(Number(ncRaw.keepRecentRawFloors)) ? Math.min(50, Math.max(2, Math.round(Number(ncRaw.keepRecentRawFloors)))) : 5;
    const ncRecallMaxCount = Number.isFinite(Number(ncRaw.recallMaxCount)) ? Math.min(20, Math.max(1, Math.round(Number(ncRaw.recallMaxCount)))) : 6;
    const ncRecallMaxChars = Number.isFinite(Number(ncRaw.recallMaxChars)) ? Math.min(40000, Math.max(1500, Math.round(Number(ncRaw.recallMaxChars)))) : 16000;
    const ncTargetMinChars = Number.isFinite(Number(ncRaw.targetMinChars)) ? Math.min(1500, Math.max(200, Math.round(Number(ncRaw.targetMinChars)))) : 500;
    const ncAutoRetryMissing = ncRaw.autoRetryMissing !== false;

    return `<section class="egm-tabpanel" data-tabpanel="settings" role="tabpanel" hidden>
      <section class="egm-settings-card egm-pair-card" data-state="snapshotReview" hidden></section>
      ${settingsHeading('角色与建图', 'profile', `<button type="button" class="menu_button egm-btn-sm egm-pref-save" data-action="savePreferences" title="普通设置更改后自动保存，模型接口单独保存">${egIcon('ok')}保存设置</button>`)}
      <section class="egm-settings-card egm-pref-list">
        <div class="egm-pref-row">
          <span>视角模式${helpDotHtml('自动跟随会识别当前发言角色或群像；群像同台同时召回多位在场角色记忆；手动锁定则固定单一角色视角。', '视角模式')}</span>
          <select class="text_pole" data-config-field="speakerMode" aria-label="视角模式">
            <option value="follow" ${speakerMode === 'follow' ? 'selected' : ''} data-description="根据当前对话识别发言角色和群像。" data-icon="compass">自动跟随</option>
            <option value="scene" ${speakerMode === 'scene' ? 'selected' : ''} data-description="同时召回多位在场角色的记忆。" data-icon="globe">群像同台</option>
            <option value="manual" ${speakerMode === 'manual' ? 'selected' : ''} data-description="只使用指定角色的视角。" data-icon="profile">手动锁定</option>
          </select>
        </div>
        <label class="egm-pref-row" data-config="activeSpeaker" ${speakerMode === 'manual' ? '' : 'hidden'}>
          <span>锁定角色名</span>
          <input class="text_pole" type="text" data-config-field="activeSpeaker" value="${escapeHtml(activeSpeaker)}" placeholder="输入角色名">
        </label>
        <div class="egm-pref-row">
          <span>实时建图${helpDotHtml('混合兜底：先核对主模型内联结果，漏项由副接口补齐；纯后台静默：完全由副接口分段提取（未配副接口时自动回退内联）；主模型内联：只使用主模型随回复建图，不发后台请求。', '实时建图')}</span>
          <select class="text_pole" data-config-field="realtimeBuildMode" aria-label="实时建图">
            <option value="hybrid" ${(!s.realtimeBuildMode || s.realtimeBuildMode === 'hybrid') ? 'selected' : ''} data-description="先核对本轮事实和知情人。漏项由副模型按原句补齐，整轮无记录时才提取全文。" data-icon="stack">混合兜底</option>
            <option value="background" ${s.realtimeBuildMode === 'background' ? 'selected' : ''} data-description="副模型按顺序分段提取长回复，合并后核对漏项。未配置副模型时使用内联。" data-icon="moon">纯后台静默</option>
            <option value="inline" ${s.realtimeBuildMode === 'inline' ? 'selected' : ''} data-description="主模型随回复建图，哈罗本地校验。漏项保留供智能补缺，不发起后台建图请求。" data-icon="edit">主模型内联</option>
          </select>
        </div>
        <label class="egm-pref-row">
          <span>自动跟进约定${helpDotHtml('根据各角色已知的剧情进展自动推进或提醒约定与伏笔。', '自动跟进约定')}</span>
          <input type="checkbox" data-config-field="autoCommitments" ${s.autoCommitments !== false ? 'checked' : ''}>
        </label>
        <div class="egm-pref-row" data-state="commitmentDelay" ${s.autoCommitments === false ? 'hidden' : ''}>
          <span>提醒间隔${helpDotHtml('同一约定两次提醒之间至少间隔的楼数，0 表示不限；当进展有新变化时可提前触发。', '提醒间隔')}</span>
          ${configStepper('commitmentCooldown', '提醒间隔', s.commitmentCooldown ?? 5, 0, 100)}
        </div>
        <label class="egm-pref-row">
          <span>本地一致性守卫${helpDotHtml('纯本地零成本扫描每条新回复，检测固有发色/瞳色冲突、已失物品凭空使用、已故角色现身发言与未授权秘密台词；发现异常时静默记入日志并在下一轮一次性微调，绝不弹窗或复述秘密。', '本地一致性守卫')}</span>
          <input type="checkbox" data-config-field="consistencyGuard" ${s.consistencyGuard !== false ? 'checked' : ''}>
        </label>
        ${promptGroupFoldHtml('build', state)}
      </section>

      ${settingsHeading('召回与预算', 'stack')}
      <section class="egm-settings-card egm-pref-list">
        <div class="egm-pref-budget">
          <label class="egm-pref-row">
            <span>每人普通记忆上限${helpDotHtml('单角色每轮常规召回条数上限（含关联与同楼补充）。另可置顶最多 4 条核心记忆，同样受下方注入字数上限约束。', '每人普通记忆上限')}</span>
            <span class="egm-limit">
              <input class="text_pole" type="number" inputmode="numeric" min="1" max="24" step="1" data-config-field="topK" value="${escapeHtml(topK)}">条
            </span>
          </label>
          <input type="range" min="1" max="24" step="1" data-state="topKRange" value="${escapeHtml(topK)}" aria-label="每人普通记忆上限" aria-valuetext="${escapeHtml(topK)} 条">
        </div>
        <div class="egm-pref-row">
          <span>注入字数上限${helpDotHtml('每轮发给模型的记忆文本总字数上限（400–32000 字），超出后按优先级自动裁剪。', '注入字数上限')}</span>
          ${configStepper('maxPromptChars', '注入字数上限', maxPromptChars, 400, 32000, 100)}
        </div>
        ${promptGroupFoldHtml('recall', state)}
        <details class="egm-pref-fold" data-fold="precision">
          <summary>长篇精准召回<small>检索与精排</small></summary>
          <div class="egm-settings-toggles">
            <h4 class="egm-pref-caption">本地检索</h4>
            <label class="egm-pref-row">
              <span>场景查询扩展${helpDotHtml('追问或指代模糊时，自动补全当前角色可见的工作记忆与在场同伴线索。', '场景查询扩展')}</span>
              <input type="checkbox" data-config-field="recallV2.queryExpansion" ${s.recallV2?.queryExpansion !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>MMR 多样性去重${helpDotHtml('在召回排序中抑制重复或高度相似的同事件记录，避免占满名额。', 'MMR 多样性去重')}</span>
              <input type="checkbox" data-config-field="recallV2.mmr" ${s.recallV2?.mmr !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>角色记忆强度${helpDotHtml('被正文反复提及或讲述的旧事衰减更慢，更容易被长期记住。', '角色记忆强度')}</span>
              <input type="checkbox" data-config-field="recallV2.strength" ${s.recallV2?.strength !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>按角色判断重要度${helpDotHtml('优先召回亲历事件、秘密或直接涉及该角色本人的高重要度事实。', '按角色判断重要度')}</span>
              <input type="checkbox" data-config-field="recallV2.salience" ${s.recallV2?.salience !== false ? 'checked' : ''}>
            </label>
            <h4 class="egm-pref-caption">事件与视角</h4>
            <label class="egm-pref-row">
              <span>按角色视角分层召回事件段${helpDotHtml('当角色可见事实超过 400 条时，先按事件段粗筛再展开明细，保持长篇召回速度与质量。', '按角色视角分层召回事件段')}</span>
              <input type="checkbox" data-config-field="recallV2.episodes" ${s.recallV2?.episodes !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>显示事件段标题${helpDotHtml('向模型注入记忆时按事件段分组并附简要标题，方便模型理清前因后果。', '显示事件段标题')}</span>
              <input type="checkbox" data-config-field="recallV2.episodeHeaders" ${s.recallV2?.episodeHeaders !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>二阶认知标注${helpDotHtml('仅对当前在场角色标注“你告诉过、对方告诉过、共同亲历”等信息差关系。', '二阶认知标注')}</span>
              <input type="checkbox" data-config-field="recallV2.theoryOfMind" ${s.recallV2?.theoryOfMind !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>久别重逢缺席锚定${helpDotHtml('NPC 缺席 ≥12 楼或剧中时间 ≥3 天后再次登场时，仅在重逢首轮静默注入缺席时长与公开可见的伤势/穿戴变化线索，绝不泄露缺席期间秘密。', '久别重逢缺席锚定')}</span>
              <input type="checkbox" data-config-field="recallV2.reunionAnchor" ${s.recallV2?.reunionAnchor !== false ? 'checked' : ''}>
            </label>
            ${promptGroupFoldHtml('recallAdvanced', state)}
            <h4 class="egm-pref-caption">向量与模型</h4>
            <label class="egm-pref-row">
              <span>RRF 排名融合（可选）${helpDotHtml('按倒数排名合并向量与词法检索结果，默认关闭。', 'RRF 排名融合')}</span>
              <input type="checkbox" data-config-field="recallV2.rrfFusion" ${s.recallV2?.rrfFusion === true ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>精准模式 · 副 API 精排${helpDotHtml('默认关闭。优先使用下方「召回精排接口」（未配置时沿用记忆分析接口），按每个在场角色的可见候选评分（LLM 模式超过 24 条分两次请求，最多两人并行）。超时自动回退本地排序。', '副 API 精排')}</span>
              <input type="checkbox" data-config-field="llmRerank" ${s.llmRerank === true ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row" data-config="llmRerankSmart" ${s.llmRerank === true ? '' : 'hidden'}>
              <span>按需精排${helpDotHtml('当候选条数和预计字数均未超过上限时自动跳过精排，节省延迟与费用。', '按需精排')}</span>
              <input type="checkbox" data-config-field="llmRerankSmart" ${s.llmRerankSmart !== false ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row" data-config="llmRerankTimeoutMs" ${s.llmRerank === true ? '' : 'hidden'}>
              <span>精排等待上限（秒）${helpDotHtml('0.2–120 秒，默认 5 秒。所有在场角色共享此上限；专业精排通常 <1 秒，思考型 LLM 可按需调大或关闭思考。', '精排等待上限')}</span>
              <input class="text_pole" type="number" min="0.2" max="120" step="any" inputmode="decimal" data-unit="sec" data-config-field="llmRerankTimeoutMs" value="${escapeHtml(msToSecondsInput(s.llmRerankTimeoutMs, 5000))}" style="max-width:86px;">
            </label>
            <label class="egm-pref-row" data-config="llmRerankMinScore" ${s.llmRerank === true ? '' : 'hidden'}>
              <span>精排入选阈值（0.1–3.0）${helpDotHtml('默认 1.5；专业精排 0–1 分按 ×3 映射到此阈值（如 0.5 ≈ 1.5），修改阈值可复用已缓存评分。', '精排入选阈值')}</span>
              <input class="text_pole" type="number" min="0.1" max="3" step="0.1" data-config-field="llmRerankMinScore" value="${escapeHtml(String(Number(s.llmRerankMinScore) || 1.5))}" style="max-width:86px;">
            </label>
            ${promptGroupFoldHtml('rerank', state)}
          </div>
        </details>
      </section>

      ${settingsHeading('每楼原生纪要（4.0）', 'book', helpDotHtml('为每楼生成带公开/私密分段的详尽剧情纪要，远期对话按需精准召回且绝不隐藏原聊天楼层；复用现有建图/分析接口，无需新增 API。', '每楼原生纪要（4.0）'))}
      <section class="egm-settings-card egm-pref-list egm-chronicle-settings-card" data-state="nativeChronicleCard">
        <label class="egm-pref-row">
          <span>启用每楼原生纪要${helpDotHtml('开启后为每楼沉淀原生纪要，并将超过保留窗口的旧楼按需召回注入，零剧透且不隐藏原聊天楼层。', '启用每楼原生纪要')}</span>
          <input type="checkbox" data-config-field="ncEnabled" ${ncEnabled ? 'checked' : ''}>
        </label>
        <div class="egm-pref-row" data-config="ncWriteMode" ${ncEnabled ? '' : 'hidden'}>
          <span>写入模式${helpDotHtml('合体单次：建图同轮顺带输出纪要块，零额外请求；建图后接力：建图落库后再独立接力生成纪要，更稳妥且适合较弱模型。', '写入模式')}</span>
          <select class="text_pole" data-config-field="ncWriteMode" aria-label="每楼纪要写入模式">
            <option value="combined" ${ncWriteMode !== 'relay' ? 'selected' : ''} data-icon="stack" data-description="建图同轮附带输出每楼纪要，零额外 API 请求（截断时自动保底图谱）。">合体单次</option>
            <option value="relay" ${ncWriteMode === 'relay' ? 'selected' : ''} data-icon="forward" data-description="建图落库后独立接力生成每楼纪要，复用现有副接口，容错更高。">建图后接力</option>
          </select>
        </div>
        <div class="egm-pref-row" data-config="ncKeepRecentRawFloors" ${ncEnabled ? '' : 'hidden'}>
          <span>保留最近原文楼数${helpDotHtml('发送给主模型时完整保留的最近原文楼数（2–50，默认 5）；更早楼层仅在已有有效纪要时才折叠为按需召回，绝不隐藏聊天界面。', '保留最近原文楼数')}</span>
          ${configStepper('ncKeepRecentRawFloors', '保留最近原文楼数', ncKeepRecentRawFloors, 2, 50, 1)}
        </div>
        <div class="egm-pref-row" data-config="ncRecallMaxCount" ${ncEnabled ? '' : 'hidden'}>
          <span>远期纪要召回条数${helpDotHtml('每轮最多召回的历史每楼纪要条数（1–20，默认 6），始终按时间顺序注入；符合条件条数不超过上限时直接直通。', '远期纪要召回条数')}</span>
          ${configStepper('ncRecallMaxCount', '远期纪要召回条数', ncRecallMaxCount, 1, 20, 1)}
        </div>
        <div class="egm-pref-row" data-config="ncRecallMaxChars" ${ncEnabled ? '' : 'hidden'}>
          <span>纪要独立字数上限${helpDotHtml('每楼纪要专属注入字数预算（1500–40000，默认 16000），独立于「注入字数上限」，绝不挤占角色档案、关系或秘密记忆。', '纪要独立字数上限')}</span>
          ${configStepper('ncRecallMaxChars', '纪要独立字数上限', ncRecallMaxChars, 1500, 40000, 500)}
        </div>
        <div class="egm-pref-row" data-config="ncTargetMinChars" ${ncEnabled ? '' : 'hidden'}>
          <span>单楼目标字数${helpDotHtml('常规长楼纪要的详尽度目标下限（200–1500，默认 500）；若本楼原文较短则按实记录、绝不脑补凑字。', '单楼目标字数')}</span>
          ${configStepper('ncTargetMinChars', '单楼目标字数', ncTargetMinChars, 200, 1500, 50)}
        </div>
        <label class="egm-pref-row" data-config="ncAutoRetryMissing" ${ncEnabled ? '' : 'hidden'}>
          <span>缺纪要自动静默补齐${helpDotHtml('当合体输出遗漏/截断纪要块，或内联建图完成后，自动用已配置的副接口后台静默补齐该楼纪要，不重复建图。', '缺纪要自动静默补齐')}</span>
          <input type="checkbox" data-config-field="ncAutoRetryMissing" ${ncAutoRetryMissing ? 'checked' : ''}>
        </label>
        ${promptGroupFoldHtml('chronicle', state)}
      </section>

      ${settingsHeading('模型接口设置', 'adjust', helpDotHtml('酒馆主模型负责正文和内联建图；下方 4 项按需展开配置、各自独立保存，点击「测试连接」会真实发起一次检测请求。', '模型接口设置'))}
      <div class="egm-api-group">
        <div class="egm-apis">
          ${apiFields('summary', '建图与回填接口', state.summaryApi, state)}
          ${apiFields('analysis', '记忆分析接口', state.analysisApi, state)}
          ${apiFields('vector', '向量增强（可选）', state.vectorApi, state)}
          ${apiFields('rerank', '召回精排接口（可选）', state.rerankApi, state)}
        </div>
      </div>

      ${settingsHeading('历史与角色知情', 'seal', '<span class="egm-ta-pill is-accent" data-state="historyOwner"></span>')}
      <section class="egm-settings-card egm-pref-list egm-history-card" data-state="historyControls">
        <div class="egm-pref-row" data-state="localWindow" hidden>
          <span>最近正文楼数</span>
          ${configStepper('recentWindowSize', '最近正文楼数', recentWindowSize, 2, 64, 1, true)}
        </div>
        <div aria-live="polite" class="egm-history-summary">
          <strong data-state="historyTitle"></strong>
          <div data-state="historyDetail"></div>
        </div>
        <div class="egm-history-routing" data-state="windowCoordHint" hidden>
          <span>三红 → 前端与模块 → 本轮存档</span>
          <button type="button" class="menu_button egm-btn-primary" data-action="openTransamHistory" hidden>去三红调整</button>
        </div>
        <div data-state="autoHideRow" hidden>
          <label class="egm-pref-row">
            <span>自动隐藏已入库的旧楼${helpDotHtml('自动为已完整入库的旧楼打上小幽灵隐藏标记，关闭后保留原有隐藏标记。', '自动隐藏已入库的旧楼')}</span>
            <input type="checkbox" data-config-field="autoHideCoveredFloors" ${autoHideCoveredFloors ? 'checked' : ''} disabled>
          </label>
        </div>
        <details class="egm-pref-fold">
          <summary data-state="historyFilterTitle">历史记录的知情过滤</summary>
          <div class="egm-history-filters">
            <div class="egm-history-scope" data-state="historyScope"></div>
            <label class="egm-field">
              <span>单角色视角的过滤方式${helpDotHtml('这些规则只改变发送给模型的内容，不隐藏聊天界面楼层。关闭缺席过滤后，私密事实仍受保护，群像仍按共同知情范围处理。', '历史知情过滤')}</span>
              <select class="text_pole" data-config-field="isolationMode">
                <option value="strict" ${isolationMode === 'strict' ? 'selected' : ''}>严格过滤（推荐）</option>
                <option value="cache_friendly" ${isolationMode === 'cache_friendly' ? 'selected' : ''}>缓存优先</option>
              </select>
            </label>
            <label class="egm-pref-row">
              <span>过滤该角色不在场的记录</span>
              <input type="checkbox" data-config-field="maskAbsentHistory" ${maskAbsentHistory ? 'checked' : ''}>
            </label>
            <label class="egm-pref-row">
              <span>合并连续的缺席提示</span>
              <input type="checkbox" data-config-field="mergeAbsentPlaceholders" ${mergeAbsentPlaceholders ? 'checked' : ''}>
            </label>
          </div>
        </details>
        <label class="egm-field" data-state="historyOwnerOptions" hidden>
          <span>更换历史管理方</span>
          <select class="text_pole" data-config-field="transamWindowOwner" disabled>
            <option value="auto" ${s.transamWindowOwner !== 'haro' ? 'selected' : ''}>自动跟随三红（推荐）</option>
            <option value="haro" ${s.transamWindowOwner === 'haro' ? 'selected' : ''}>手动交给哈啰</option>
          </select>
        </label>
      </section>

      ${settingsHeading('三红与分析插件', 'chain', `<span class="egm-ta-tier-pill" data-state="transamTierBadge" hidden></span>${helpDotHtml('近期正文供写作接续，旧摘要与记忆按角色知情筛选；三红联动状态、归档进度与同步已统一归口至「总览」页。', '三红与分析插件说明')}`)}
      <section class="egm-settings-card egm-ta-card egm-pref-list">
        <button class="egm-pref-row egm-pref-link" type="button" data-action="gotoOverview" data-focus="transam">
          <span>三红联动状态、归档进度与同步</span>
          <span>去总览查看 ${egIcon('forward')}</span>
        </button>
        <div class="egm-settings-grid">
          <label class="egm-field">
            <span>RUBY 等分析插件的读取权限${helpDotHtml('全局权限。选择角色或导演视角时，分析插件可能会把对应资料发给其配置的模型，请仅授权可信插件。', '分析插件读取权限')}</span>
            <select class="text_pole" data-config-field="analysisAccess">
              <option value="off" ${s.analysisAccess === 'off' ? 'selected' : ''}>禁止读取</option>
              <option value="public" ${(s.analysisAccess || 'public') === 'public' ? 'selected' : ''}>仅共同记忆（默认）</option>
              <option value="npc" ${s.analysisAccess === 'npc' ? 'selected' : ''}>共同记忆和当前发言角色的认知</option>
              <option value="director" ${s.analysisAccess === 'director' ? 'selected' : ''}>共同记忆和全知导演（含秘密）</option>
            </select>
          </label>
          <label class="egm-field">
            <span>总结注入策略${helpDotHtml('协同共存：保留三红大总结宏观脉络，支持记忆分析接口一次性后台精细去密缓存 + 出站 0ms 本地双保险；智能交接：自动滤除哈罗已覆盖的归档内容，仅用归档补缺；智能交接并加注：在缺口处附作者视角提醒；严格隔离：隐藏全局归档正文，仅用哈罗召回。', '总结注入策略（四方案图解）', 'data-help-rich="transamArchivePolicy"')}</span>
            <select class="text_pole" data-config-field="transamArchivePolicy">
              <option value="coexist" ${s.transamArchivePolicy === 'coexist' ? 'selected' : ''} data-icon="stack" data-description="保留三红大总结宏观脉络与背景；归档时由记忆分析接口一次精细去密并缓存，出站 0ms 拼装且本地兜底，已建图楼层不反复提醒补缺。">协同共存（保留大总结 + 防剧透脱敏）</option>
              <option value="compatible" ${(!s.transamArchivePolicy || s.transamArchivePolicy === 'compatible') ? 'selected' : ''} data-icon="chain" data-description="实时建图或回填已覆盖的内容自动滤除，只用归档补缺。">智能交接（默认）</option>
              <option value="annotated" ${s.transamArchivePolicy === 'annotated' ? 'selected' : ''} data-icon="edit" data-description="自动滤除已覆盖的内容，并在缺口处加注作者视角提醒。">智能交接并加注</option>
              <option value="strict" ${s.transamArchivePolicy === 'strict' ? 'selected' : ''} data-icon="seal" data-description="一律隐藏全局归档正文，只使用哈罗召回。">严格隔离</option>
            </select>
          </label>
        </div>
        <label class="egm-pref-row" data-state="coexistRefineOption" ${s.transamArchivePolicy === 'coexist' ? '' : 'hidden'}>
          <span>协同共存 · 记忆分析接口精细去密底稿${helpDotHtml('调用「记忆分析接口」（未单配时自动复用建图接口），在三红生成或更新大总结时后台一次性拆分为「纯净宏观底稿 + 受控私密子句」并缓存，出站 0ms 零延迟拼装且不留黑洞占位符，并由本地规则做第二道安全兜底；未配置副接口或关闭此项时自动回退纯本地 0-API 句级遮蔽。', '记忆分析接口精细去密底稿')}</span>
          <input type="checkbox" data-config-field="coexistApiRefine" ${s.coexistApiRefine !== false ? 'checked' : ''}>
        </label>
        <small data-state="followupOwner" hidden></small>
        <label class="egm-pref-row" data-state="legacyLedgerOption">
          <span>隐藏旧版三红未决事项${helpDotHtml('仅用于尚未接入联动协议的旧版三红历史归档。', '隐藏旧版三红未决事项')}</span>
          <input type="checkbox" data-config-field="hideUnresolvedLedger" ${hideUnresolvedLedger ? 'checked' : ''}>
        </label>
      </section>

      ${settingsHeading('界面与显示', 'palette')}
      <section class="egm-settings-card egm-pref-list egm-appearance-card" data-state="appearanceCard">
        <div class="egm-pref-row">
          <span>主题配色</span>
          <button type="button" class="egm-pref-theme" data-action="toggleQuickTheme" aria-haspopup="dialog" aria-expanded="false" title="切换主题配色">
            <i aria-hidden="true"></i><span data-state="activeThemePill">${escapeHtml(themeLabelById(uiTheme))}</span>${egIcon('down')}
          </button>
        </div>
        <label class="egm-pref-row">
          <span>显示哈罗悬浮球${helpDotHtml('在页面边缘显示快捷悬浮球，拖动后可自动吸附到屏幕边缘。', '显示哈罗悬浮球')}</span>
          <input type="checkbox" data-config-field="showHaroFab" ${showHaroFab ? 'checked' : ''}>
        </label>
        <label class="egm-pref-row">
          <span>三红在线时收起悬浮球${helpDotHtml('检测到三红控制台在线时自动收起悬浮球，仍可从控制台或魔杖菜单打开哈罗。', '三红在线时收起悬浮球')}</span>
          <input type="checkbox" data-config-field="autoHideFabWithTransam" ${autoHideFabWithTransam ? 'checked' : ''}>
        </label>
        <div class="egm-regex-row">
          <div>图谱标签隐藏
            <p class="egm-hint-text" data-state="regexHealth">${escapeHtml(regexHealthText(state.displayRegex))}</p>
          </div>
          <div class="egm-actions">
            <button type="button" class="menu_button egm-btn-sm" data-action="checkRegex">重新检查</button>
            <button type="button" class="menu_button egm-btn-sm" data-action="repairRegex" ${['missing','disabled','old'].includes(state.displayRegex?.state)||state.displayRegex?.active?'':'hidden'}>启用并整理副本</button>
          </div>
        </div>
      </section>

      ${settingsHeading('数据备份与重置', 'history', helpDotHtml('换设备或清理浏览器数据前，请先确认后端同步成功并导出 JSON 备份。快速记忆体检已统一归口至「总览」页。', '数据备份与重置'))}
      <section class="egm-settings-card egm-backup-card">
        <div class="egm-hint-text" data-state="backendSync">
          酒馆后端同步状态：${escapeHtml(formatBackendSyncText(state.inspector))}
        </div>
        <details class="egm-pair-history" data-state="recoveryPairs" hidden></details>
        <div class="egm-backup-bar">
          <div class="egm-actions">
            <button class="menu_button egm-btn-sm" type="button" data-action="gotoData">查看全部落地数据 →</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="gotoOverview" data-focus="audit">去总览记忆体检 →</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="exportUpgradeCopy" hidden>导出升级前副本</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="exportCompact">导出备份</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="importFile">导入备份</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="unhidePluginFloors" title="只恢复哈罗隐藏的楼层" ${!state.hasChat || pluginHiddenCount === 0 ? 'disabled' : ''}>恢复隐藏楼层</button>
            <input type="file" accept=".json" data-wb="importFileInput" hidden>
          </div>
          <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="clearChat">清空本聊记忆</button>
        </div>
      </section>
    </section>`;
}

function judgeModelLabel(judge) {
    const model = judge.modelLabel || '召回评分';
    return judge.isTavernMain ? `${model} · 仅手动评分` : `记忆分析 · ${model}`;
}

function logsTabHtml(state = {}) {
    const s = state.settings || {};
    const judge = state.recallJudge || {};
    return `<section class="egm-tabpanel" role="tabpanel" data-tabpanel="logs" hidden>
      <section class="egm-logs-toolbar-card" aria-label="日志筛选与工具">
        <div class="egm-filter-bar egm-logs-controls">
          <div class="egm-filter-pills" role="group" aria-label="日志筛选">
            <button class="egm-pill-btn is-active" type="button" data-action="setLogFilter" data-log-filter="all">全部<span class="egm-filter-count" data-log-count="total"></span></button>
            <button class="egm-pill-btn" type="button" data-action="setLogFilter" data-log-filter="recall">生成日志<span class="egm-filter-count" data-log-count="recallCount"></span></button>
            <button class="egm-pill-btn" type="button" data-action="setLogFilter" data-log-filter="op">操作记录<span class="egm-filter-count" data-log-count="opCount"></span></button>
          </div>
          <div class="egm-logs-search-row">
            <label class="egm-lookup">
              ${egIcon('search')}
              <input class="text_pole egm-search-input egm-logs-search" type="search" data-logs="search" aria-label="搜索日志" placeholder="搜角色、#楼号、f编号或原因" value="">
            </label>
            <div class="egm-logs-more-wrap">
              <button class="menu_button egm-btn-sm" type="button" data-action="toggleLogMore" aria-label="更多日志操作" aria-expanded="${logMoreOpen}">更多${egIcon('down')}</button>
              <div class="egm-logs-more-menu" data-state="logMoreMenu" data-open="${logMoreOpen ? 'true' : 'false'}">
                <button class="menu_button egm-btn-sm" type="button" data-action="refreshLogs">刷新</button>
                <p class="egm-log-note">导出可能包含剧情和角色隐私。</p>
                <button class="menu_button egm-btn-sm" type="button" data-action="exportRatedLogs" title="仅导出已 AI 评分的召回记录（可直接喂给 verify_recall_quality.mjs --replay-queries）">导出已评分 (.json)</button>
                <button class="menu_button egm-btn-sm" type="button" data-action="exportAllLogs">导出全部 (.json)</button>
                <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="clearLogs">清空日志</button>
              </div>
            </div>
          </div>
        </div>
        <div class="egm-log-tools">
          <details class="egm-flow" data-fold="flow" name="egm-log-tool">
            <summary>${egIcon('history')}处理时间线</summary>
            <div class="egm-fold-body">
              <span class="egm-flow-label" data-state="flowLabel"></span>
              <div class="egm-actions">
                <button type="button" class="menu_button egm-btn-sm" data-action="filterFlow" aria-pressed="false">只看异常</button>
                <button type="button" class="menu_button egm-btn-sm" data-action="copyFlow">复制排障信息</button>
                <button type="button" class="menu_button egm-btn-sm" data-action="retryFilteredFloor" hidden>重试本楼</button>
                <button type="button" class="menu_button egm-btn-sm" data-action="toggleBackground">暂停后台</button>
              </div>
              <div class="egm-hint-text">保留最近 180 步。复制时不含剧情、角色名和连接信息。</div>
              <ol data-state="flowSteps" class="egm-flow-steps"></ol>
            </div>
          </details>
          <details class="egm-logs-grading" name="egm-log-tool">
            <summary title="评分与筛选">${egIcon('star')}<span data-state="logFilterLabel">AI 评分</span></summary>
            <div class="egm-fold-body">
              <div class="egm-judge-controls">
                <span class="egm-ta-pill is-info" data-state="judgeModelBadge">${escapeHtml(judgeModelLabel(judge))}</span>
                <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="judgePendingLogs" ${judge.running ? 'hidden' : ''}>批量评分</button>
              </div>
              <div class="egm-logs-judge-bar">
                <label class="egm-judge-option">
                  <span>回复后自动 AI 评分</span>
                  <input type="checkbox" data-config-field="autoJudgeRecall" ${s.autoJudgeRecall ? 'checked' : ''}>
                </label>
                <label class="egm-judge-option">
                  <span>自动评分策略<small>智能按需仅在冷启动、精排回退、深层漏召回或抽检时调用</small></span>
                  <select class="text_pole egm-select-sm" data-config-field="autoJudgeMode" aria-label="自动评分策略">
                    <option value="always" ${s.autoJudgeMode !== 'smart' ? 'selected' : ''}>每轮都评</option>
                    <option value="smart" ${s.autoJudgeMode === 'smart' ? 'selected' : ''}>智能按需（省流）</option>
                  </select>
                </label>
                <label class="egm-judge-option">
                  <span>自动应用评分反馈<small>命中强化、漏召回学词、冗余/过时降权、越界告警与代称学习</small></span>
                  <input type="checkbox" data-config-field="autoApplyJudgeFeedback" ${s.autoApplyJudgeFeedback !== false ? 'checked' : ''}>
                </label>
              </div>
              <div class="egm-ta-pills egm-logs-summary" data-state="logsSummary"></div>
              <div class="egm-tuning-tips" data-state="logsTuningTips" hidden></div>
              <div class="egm-learned-aliases" data-state="logsLearnedAliases" hidden></div>
              <div class="egm-filter-pills" role="group" aria-label="评分筛选">
                <button class="egm-pill-btn" type="button" data-action="setLogFilter" data-log-filter="rated">已评分</button>
                <button class="egm-pill-btn" type="button" data-action="setLogFilter" data-log-filter="unrated">未评分</button>
                <button class="egm-pill-btn" type="button" data-action="setLogFilter" data-log-filter="low">低分待改进</button>
              </div>
              ${promptGroupFoldHtml('judge', state)}
            </div>
          </details>
          <details class="egm-playground-card" data-fold="recallPlayground" name="egm-log-tool">
            <summary title="召回实时沙盒">${egIcon('compass')}召回沙盒</summary>
            <div class="egm-fold-body">
              <p class="egm-hint-text">仅预演召回和预算，按设置可能请求向量接口。跳过正文和精排模型，不计召回次数。</p>
              <div class="egm-pg-controls">
                <select class="text_pole" data-pg="mode" aria-label="测试模式">
                  <option value="single">单角色视角</option>
                  <option value="scene">群像同台</option>
                </select>
                <select class="text_pole" data-pg="speaker" aria-label="测试角色"></select>
                <input class="text_pole" type="text" data-pg="location" aria-label="模拟地点" placeholder="地点（可选）">
              </div>
              <div class="egm-pg-query-row">
                <input class="text_pole" type="text" data-pg="query" aria-label="测试台词或话题" placeholder="输入台词或话题">
                <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="runPlayground">${egIcon('play')}模拟召回</button>
              </div>
              <div class="egm-pg-query-row egm-pg-explain-row">
                <input class="text_pole" type="text" data-pg="explainTarget" aria-label="排查某条记忆为何未召回" placeholder="查为何未召回：输入关键词、编号(f12)或 #楼号">
                <button class="menu_button egm-btn-sm" type="button" data-action="explainRecallMiss">${egIcon('search')}排查未召回</button>
              </div>
              <div class="egm-pg-explain-result" data-pg="explainResult" hidden></div>
              <div class="egm-pg-result" data-pg="result" hidden></div>
            </div>
          </details>
        </div>
        <div class="egm-judge-progress">
          <span class="egm-hint-text" data-state="judgeProgress" ${(judge.progress || judge.note) ? '' : 'hidden'}>${escapeHtml(judge.progress || judge.note || '')}</span>
          <button class="menu_button egm-btn-sm egm-btn-stop" type="button" data-action="stopJudgeLogs" ${judge.running ? '' : 'hidden'}>停止评分</button>
        </div>
        <p class="egm-ta-pill is-warn" data-state="logsStorageWarning" hidden>本地空间受限，部分完整日志仅在本次会话保留。</p>
        <p class="egm-log-note egm-log-privacy">${egIcon('lock')}日志可能含隐私。最终请求仅代表本地核验。</p>
      </section>
      <div class="egm-logs-list" data-state="logsList">
        <div class="egm-empty">暂无日志记录。发送对话或执行记忆操作后会在此自动记录。</div>
      </div>
    </section>`;
}

function panelHtml(state = {}) {
    const inspector = state.inspector || {};
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const timelineLabel = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${escapeHtml(inspector.timeAnchor.currentLabel)}` : '';
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    // 第二轮#12 + 第三轮#9: 构造新面板 HTML 时尚未挂载 DOM，仅重置已过期的内存会话 ID，避免访问未定义的 panel
    if (matrixDetailChatId && inspector.chatId !== matrixDetailChatId) {
        matrixDetailChatId = '';
    }
    if (auditReportChatId && inspector.chatId !== auditReportChatId) {
        auditReportChatId = '';
    }
    const ta = inspector.transam || {};
    const taOn = Boolean(ta.detected);
    const uiTheme = resolveUiTheme(state);
    return `<div id="${ROOT_ID}" class="eg-memory-panel" data-transam="${taOn ? 'on' : 'off'}" data-ui-theme="${uiTheme}">
      <header class="egm-header">
        <div class="egm-harbor" aria-hidden="true">${typeof harbor === 'string' ? harbor : ''}</div>
        <div class="egm-header-left">
          <div class="egm-head-haro" aria-hidden="true">
            <img class="eg-haro-closed" alt="" src="${HARO_CLOSED_DATA_URL}">
            <img class="eg-haro-open" alt="" src="${HARO_OPEN_DATA_URL}">
          </div>
          <div class="egm-title-group">
            <div class="egm-title-line">
              <strong class="egm-title">哈罗记忆库</strong>
              <button type="button" class="egm-version" data-action="extensionUpdate" aria-label="哈罗 v${PANEL_VERSION}，检查更新" title="检查哈罗更新">v${PANEL_VERSION}<span aria-hidden="true"></span></button>
              <span class="egm-ta-tier-pill" data-state="headerTaBadge" ${taOn ? '' : 'hidden'}>${taOn ? escapeHtml(`TRANS-AM ${ta.activeTier || ta.presetVersion || ''}`.trim()) : ''}</span>
            </div>
            <div class="egm-subtitle">
              <i class="egm-live-dot" aria-hidden="true"></i>
              <span data-state="chat" title="${escapeHtml(chatLabel)}">${escapeHtml(chatLabel)}</span>
              <span class="egm-dot" aria-hidden="true">·</span>
              <span data-state="headerFloor">${currentFloorLabel(state)}</span>
              <span class="egm-count-pill" data-state="counts">${npcCount} 位角色 · ${factCount} 条记忆 · 历史裁剪标记 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼${timelineLabel}</span>
            </div>
          </div>
        </div>
        <div class="egm-header-right">
          <div class="egm-quick-tools">
            <button class="egm-icon-btn" type="button" data-action="toggleQuickTheme" aria-haspopup="dialog" aria-expanded="false" title="切换主题配色" aria-label="切换主题">${egIcon('palette')}</button>
            <button class="egm-close" type="button" aria-label="关闭">${egIcon('close')}</button>
          </div>
        </div>
      </header>
      <button type="button" class="egm-live-bar" data-state="liveBar" data-action="jumpLiveLog" data-log-id="" data-log-kind="" hidden aria-live="polite" title="点击跳转到日志查看对应条目">
        <span class="egm-live-bar-badge"><i class="egm-live-pulse" aria-hidden="true"></i><span>进行中</span></span>
        <span class="egm-live-bar-viewport" data-state="liveBarViewport">
          <span class="egm-live-bar-track" data-state="liveBarTrack"></span>
        </span>
        <span class="egm-live-bar-extra" data-state="liveBarExtra" hidden></span>
        <span class="egm-live-bar-go" aria-hidden="true">看日志${egIcon('right')}</span>
      </button>
      <nav class="egm-tabs" role="tablist" aria-label="记忆中心分栏">
        <button class="egm-tab" type="button" role="tab" data-tab="overview" aria-selected="false">总览<span class="egm-tab-badge" data-tab-dot="overview" hidden></span></button>
        <button class="egm-tab" type="button" role="tab" data-tab="memories" aria-selected="true">记忆<span class="egm-tab-badge" data-tab-dot="memories" hidden></span></button>
        <button class="egm-tab" type="button" role="tab" data-tab="matrix" aria-selected="false">矩阵</button>
        <button class="egm-tab" type="button" role="tab" data-tab="data" aria-selected="false">数据</button>
        <button class="egm-tab" type="button" role="tab" data-tab="logs" aria-selected="false">日志<span class="egm-tab-badge is-info" data-tab-dot="logs" hidden></span></button>
        <button class="egm-tab" type="button" role="tab" data-tab="backfill" aria-selected="false">回填</button>
        <button class="egm-tab" type="button" role="tab" data-tab="settings" aria-selected="false">设置</button>
      </nav>
      <div class="egm-body">
        <button type="button" class="menu_button egm-pair-banner" data-state="conflictBanner" data-action="reviewSnapshots" hidden>存档冲突 · 核对两份记忆</button>
        <div class="egm-bridge-banner" data-state="bridgeBanner" hidden></div>
        ${overviewTabHtml()}
        ${memoriesTabHtml(state)}
        ${matrixTabHtml()}
        ${dataTabHtml()}
        ${logsTabHtml(state)}
        ${backfillTabHtml(state)}
        ${settingsTabHtml(state)}
      </div>
      <div class="egm-status-line">
        <span class="egm-notice" data-state="notice" role="status" aria-live="polite"></span>
        <button type="button" data-action="dismissNotice" aria-label="关闭提示">${egIcon('close')}</button>
      </div>
      ${themePickerHtml(uiTheme)}
      <div class="egm-help-popover" data-state="helpPopover" role="tooltip" hidden>
        <div class="egm-help-popover-head">
          <strong data-state="helpPopoverTitle"></strong>
          <button type="button" class="egm-help-popover-close" data-action="closeHelpTip" aria-label="关闭说明">${egIcon('close')}</button>
        </div>
        <div class="egm-help-popover-body" data-state="helpPopoverBody"></div>
      </div>
      ${relationEditorHtml()}
      ${commitmentEditorHtml()}
    </div>`;
}

// Never forward an imported key to an edited destination. Track the binding
// only, so clearing the password input also drops the sole draft copy.
const importedApiBindings = new WeakMap();
function draft(kind) {
    const section = root()?.querySelector(`[data-api="${kind}"]`);
    const value = field => section?.querySelector(`[data-field="${field}"]`)?.value || '';
    const config = { mode: value('mode') };
    const isDirect = config.mode === 'openai-compatible' || config.mode === 'rerank-api';
    const isLlm = kind !== 'vector' && config.mode !== 'rerank-api';
    if (isLlm) {
        if (kind !== 'rerank') config.profileId = value('profileId');
        if (['plugin','direct'].includes(value('twinTailMode'))) config.twinTailMode = value('twinTailMode');
        if (section.querySelector('[data-field="disableThinking"]')?.checked) {
            config.disableThinking = true;
        } else if (value('thinkingLevel') && value('thinkingLevel') !== 'default') {
            config.thinkingLevel = value('thinkingLevel');
        }
        if ((config.disableThinking || config.thinkingLevel) &&
            (config.mode === 'openai-compatible' || config.mode === 'inherit')) {
            config.thinkingParam = value('thinkingParam') || 'auto';
        }
        const limit = value('maxOutputTokens').trim();
        if (limit) config.maxOutputTokens = limit;
        const prefix = value('customSystemPrefix').trim();
        if (prefix) config.customSystemPrefix = prefix;
        if (section.querySelector('[data-field="stream"]')?.checked) config.stream = true;
    }
    if (isDirect) {
        if (config.mode === 'openai-compatible') config.apiFormat = value('apiFormat') || 'auto';
        config.baseUrl = value('baseUrl').trim();
        config.model = value('model').trim();
        const binding = importedApiBindings.get(section);
        if (binding && (binding.baseUrl !== config.baseUrl || (config.mode === 'openai-compatible' && binding.apiFormat !== config.apiFormat))) {
            section.querySelector('[data-field="apiKey"]').value = '';
            section.querySelector('[data-field="clearKey"]').checked = true;
            importedApiBindings.delete(section);
            throw Error('接口地址或协议已更改，已移除导入的密钥。请核对后重新填写。');
        }
        const key = value('apiKey');
        config.apiKey = section.querySelector('[data-field="clearKey"]')?.checked ? null : (key || undefined);
        config.rememberDirect = Boolean(section.querySelector('[data-field="rememberDirect"]')?.checked);
    }
    return config;
}

function updateThinkingOptions(section, preferred) {
    const field = name => section.querySelector(`[data-field="${name}"]`);
    const toggle = field('disableThinking');
    if (!toggle) return;
    const selector = section.querySelector('[data-state="thinkingSelector"]');
    const hint = section.querySelector('[data-state="thinkingHint"]');
    if (field('mode')?.value === 'rerank-api') {
        if (selector) selector.hidden = true;
        if (hint) hint.hidden = true;
        return;
    }
    const select = field('thinkingParam');
    const levelField = field('thinkingLevel');
    const level = !toggle.checked && levelField.value && levelField.value !== 'default' ? levelField.value : null;
    section.querySelector('[data-state="levelSelector"]').hidden = toggle.checked;
    const connection = field('mode').value === 'inherit' ? actions.graphConnection?.() || {mode:'tavern'} : {
        mode:field('mode').value, apiFormat:field('apiFormat').value, baseUrl:field('baseUrl').value, model:field('model').value
    };
    const custom = connection.mode === 'openai-compatible';
    const active = Boolean(toggle.checked || level);
    selector.hidden = !active || !custom;
    hint.hidden = !active;
    if (!active) return;
    if (!custom) {
        hint.textContent = '由酒馆转接本次思考设置，支持程度取决于宿主和模型。自定义副 API 可手动选择参数。';
        return;
    }
    const limit = field('maxOutputTokens').value.trim();
    const plan = actions.graphThinkingPlan({
        ...connection, disableThinking:toggle.checked, thinkingLevel:level, maxOutputTokens:limit,
        thinkingParam:preferred ?? (select.value || select.dataset.initial)
    });
    const format = (plan.native ? 'google' : 'openai') + (level ? '-level' : '-off');
    const changed = select.dataset.format !== format;
    if (changed) {
        select.innerHTML = '<option value="auto">自动适配（推荐）</option>' +
            plan.options.map(o => `<option value="${o.value}" data-description="${escapeHtml(o.parameter)}">${escapeHtml(o.name)}</option>`).join('');
        select.dataset.format = format;
    }
    if (changed || select.value !== plan.selected) {
        select.value = plan.selected;
        choices?.refresh();
    }
    const dynamic = level && !limit && (plan.params.thinkingBudget ?? plan.params.thinking_budget);
    const text = dynamic ? (plan.params.thinkingBudget ? 'thinkingBudget' : 'thinking_budget') + ' 按任务输出上限换算，实际数值见接口诊断。'
        : (level ? '请求思考等级' : plan.minimum ? '仅降低思考强度' : '请求关闭思考') + ' · ' + plan.field +
            '。' + (plan.notice ? plan.notice + '。' : plan.minimum ? '仍会消耗思考额度。' : '实际效果取决于服务商。');
    if (hint.textContent !== text) hint.textContent = text;
}

function updateApiVisibility(section, preferred) {
    if (!section) return;
    updateThinkingOptions(section, preferred);
    const kind = section.dataset.api;
    const analysis = kind === 'analysis';
    const rerank = kind === 'rerank';
    const mode = section.querySelector('[data-field="mode"]')?.value;
    const isRerankApi = mode === 'rerank-api';
    const custom = section.querySelector('[data-config="custom"]');
    const profile = section.querySelector('[data-config="profile"]');
    const shared = section.querySelector('[data-config="shared"]');
    const modeHelp = section.querySelector('[data-state="apiModeHelp"]');
    if (custom) custom.hidden = mode !== 'openai-compatible' && mode !== 'rerank-api';
    if (profile) profile.hidden = mode !== 'profile';
    if (shared) shared.hidden = mode !== 'tavern' && mode !== 'inherit';
    const llmControls = section.querySelector('[data-state="rerankLlmControls"]');
    if (llmControls) llmControls.hidden = isRerankApi;
    const apiFormatWrap = section.querySelector('[data-state="apiFormatWrap"]');
    if (apiFormatWrap) apiFormatWrap.hidden = isRerankApi;
    const apiGrid = section.querySelector('[data-state="apiGrid"]');
    if (apiGrid) apiGrid.classList.toggle('is-single-col', isRerankApi);
    const importBtn = section.querySelector('[data-state="importTransamSubApi"]');
    if (importBtn && rerank) {
        const hasTransam = Boolean(actions?.getState?.()?.transamSubApi);
        importBtn.hidden = isRerankApi || !hasTransam;
    }
    const twinHint = section.querySelector('[data-state="twinTailHint"]');
    if (twinHint) {
        const route = section.querySelector('[data-field="twinTailMode"]')?.value;
        const inherit = mode === 'inherit' && route === 'auto';
        const isCustom = (mode === 'inherit' ? actions.graphConnection?.()?.mode : mode) === 'openai-compatible';
        const note = rerank
            ? (route === 'plugin'
                ? '已允许双马尾接管前台 LLM 精排请求；请在白名单确认「哈罗记忆库」状态。'
                : '前台精排默认跳过双马尾插件注入，直连精排接口以避免额外延迟或超时。')
            : inherit ? '跟随建图的双马尾设置，也可在此单独选择。'
            : route === 'direct' ? (isCustom ? '自定义副 API 使用原直连通道。' : '保留酒馆原通道，其他脚本仍可处理宿主请求。')
            : (isCustom && route === 'auto' ? '接口明确拒绝工具参数时，直连重试一次。' : '') +
              '在双马尾开启「对正文外插件生效」。实际回填或分析后，在白名单将「哈罗记忆库」设为「接管」。' +
              (isCustom ? '仅使用可信脚本，插件可读取请求和密钥。' : '');
        if (twinHint.textContent !== note) twinHint.textContent = note;
    }
    const isTavernMain = mode === 'inherit' ? actions.graphConnection?.()?.mode === 'tavern' : mode === 'tavern';
    if (modeHelp) {
        const note = rerank
            ? (isRerankApi
                ? '使用标准 /v1/rerank 专业精排协议（如硅基流动 bge-reranker-v2-m3、Qwen3-Reranker、Jina、Cohere、NewAPI 等），单次直接打分，耗时通常在 1 秒内。清空地址与模型并保存可恢复沿用记忆分析接口。'
                : '使用独立 LLM 进行 0–3 分精排（支持 OpenAI 兼容或 Google 原生协议）。建议关闭思考或选用轻量快速模型。清空地址与模型并保存可恢复沿用记忆分析接口。')
            : analysis ? (mode === 'inherit' ? '沿用已保存的建图连接和模型。思考、输出上限、流式传输与提示词独立设置。' : '') +
            (isTavernMain ? '当前使用酒馆主模型，建档与结晶由本地处理，评分仅限手动。' : '自动评分需在日志页开启。')
            : (isTavernMain ? '酒馆主模型可用于手动回填和单人物补缺。后台建图需要副接口。' : '后台建图用于混合兜底和纯后台静默模式。');
        modeHelp.dataset.helpText = note;
    }
    const streamHelp = section.querySelector('[data-state="streamHelp"]');
    if (streamHelp) {
        streamHelp.dataset.helpText = isTavernMain
            ? '酒馆主模型接口不支持流式覆盖，切至自定义副 API 或酒馆连接档后生效。'
            : '流式接收接口输出，可避免长请求反代超时。';
    }
    const apiFormat = section.querySelector('[data-field="apiFormat"]')?.value || 'auto';
    const outputHelp = section.querySelector('[data-state="outputDefaultHelp"]');
    if (outputHelp) {
        outputHelp.dataset.helpText = rerank
            ? '默认精排上限为 1024–3072（按候选数自动分配）。思考可能占用输出额度。'
            : analysis
            ? '默认世界书建档和阶段结晶为 1536、召回评分为 3072、精排为 1024–3072。思考可能占用输出额度。'
            : mode === 'tavern'
            ? '留空时回填与单人物补缺沿用酒馆预设。'
            : '默认后台建图上限为 4096，回填沿用接口默认值。';
    }
    const baseUrlInput = section.querySelector('[data-field="baseUrl"]');
    if (baseUrlInput) baseUrlInput.placeholder = isRerankApi ? 'https://api.siliconflow.cn/v1' : baseUrlPlaceholder(apiFormat);
    const modelInput = section.querySelector('[data-field="model"]');
    if (modelInput) modelInput.placeholder = isRerankApi ? '如 BAAI/bge-reranker-v2-m3 或 Qwen/Qwen3-Reranker-8B' : '手动输入或拉取模型名称';
    if (kind === 'vector') {
        const test = section.querySelector('[data-action="test"]');
        if (test) test.disabled = mode === 'disabled';
    }
    syncApiAdvancedSummary(section);
}

// Author-only UI. Keep the full history out of every NPC pill and model prompt.
const profileLabels = {
    identity: '身份', role: '职业与职务', affiliation: '所属势力', appearance: '外貌与穿戴',
    selfTitle: '自我称谓',
    status: '当前处境', health: '伤势与健康', items: '持有物品', publicTraits: '公开印象', privateTraits: '内在底细'
};
const profileMetaLabels = { aliases: '小名/外号', abilities: '角色专长' };
const splitProfileTags = raw => [...new Set(String(raw || '').split(/[,，、]/).map(s => s.trim()).filter(Boolean))];
const profileEditors = new WeakMap();
const revealedLockedStages = new Set();

function stageRevealKey(chatId, npcId, stageId) {
    return `${chatId || ''}\0${npcId || ''}\0${stageId || ''}`;
}

function getNpcLoreStages(editor) {
    const raw = Array.isArray(editor?.profile?.loreStages) && editor.profile.loreStages.length
        ? editor.profile.loreStages
        : (Array.isArray(editor?.original?.loreStages) ? editor.original.loreStages : []);
    return raw.filter(s => s && s.id).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
}

function hasMultiStageProfile(stages) {
    return Array.isArray(stages) && (stages.length >= 2 || stages.some(s => (s.order || 0) >= 2));
}

function resolveActiveLoreStage(stages, activeId) {
    if (!Array.isArray(stages) || !stages.length) return null;
    return stages.find(s => s.id === activeId && s.unlocked)
        || stages.findLast(s => s.unlocked)
        || stages[0];
}

function renderProfileStageBar(card, editor) {
    const bar = card?.querySelector('[data-wb="profileStageBar"]');
    if (!bar) return false;
    const stages = getNpcLoreStages(editor);
    if (!hasMultiStageProfile(stages)) {
        bar.hidden = true;
        bar.innerHTML = '';
        return false;
    }
    const activeId = editor?.profile?.activeLoreStageId || editor?.original?.activeLoreStageId || '';
    const active = resolveActiveLoreStage(stages, activeId);
    const unlockedCount = stages.filter(s => s.unlocked).length;
    const dotsHtml = stages.map(st => {
        const revealed = st.unlocked || revealedLockedStages.has(stageRevealKey(roleChat, editor?.npcId, st.id));
        const dotTitle = st.unlocked
            ? `第 ${st.order} 阶段 · ${st.label}`
            : (revealed ? `第 ${st.order} 阶段 · ${st.label}（未解锁）` : `第 ${st.order} 阶段 · 未解锁`);
        const cls = st.id === active?.id ? 'is-active' : (st.unlocked ? 'is-unlocked' : 'is-locked');
        return `<span class="egm-stage-dot ${cls}" title="${escapeHtml(dotTitle)}"></span>`;
    }).join('');
    const optionsHtml = stages.map(st => {
        const revealed = st.unlocked || revealedLockedStages.has(stageRevealKey(roleChat, editor?.npcId, st.id));
        const text = st.unlocked
            ? `阶段 ${st.order} · ${st.label}${st.id === active?.id ? '（当前）' : ''}`
            : (revealed ? `🔓 第 ${st.order} 阶段 · ${st.label}（未解锁）` : `🔒 第 ${st.order} 阶段 · 未解锁`);
        return `<option value="${escapeHtml(st.id)}"${st.id === active?.id ? ' selected' : ''}>${escapeHtml(text)}</option>`;
    }).join('');
    const helpBtn = typeof helpDotHtml === 'function'
        ? helpDotHtml('世界书阶段设定：首次登场仅提取不变的基础设定与初始阶段；后续阶段默认严格隐藏且不注入正文，随剧情推进自动解锁，也可在此一键手动切换或退回。', '角色阶段设定')
        : '';
    bar.hidden = false;
    bar.innerHTML = `<div class="egm-stage-bar-left">
        <span class="egm-stage-pill">当前阶段 · <strong>${escapeHtml(active?.label || '初始阶段')}</strong></span>
        <span class="egm-stage-dots" aria-label="阶段进度 ${unlockedCount}/${stages.length}">${dotsHtml}</span>
        ${helpBtn}
      </div>
      <div class="egm-stage-bar-right">
        <select class="text_pole egm-select-sm egm-stage-select" data-wb="loreStageSelect" aria-label="切换角色设定阶段">${optionsHtml}</select>
      </div>`;
    return true;
}

function renderStageTimelineHtml(editor, lockSvg) {
    const stages = getNpcLoreStages(editor);
    if (!hasMultiStageProfile(stages)) return '';
    const activeId = editor?.profile?.activeLoreStageId || editor?.original?.activeLoreStageId || '';
    const active = resolveActiveLoreStage(stages, activeId);
    const unlockedCount = stages.filter(s => s.unlocked).length;
    const rows = stages.map(st => {
        if (st.unlocked) {
            const isActive = st.id === active?.id;
            const canRetractHere = Boolean(active && st.order < active.order);
            const statusText = (st.isInitial || st.order <= 1)
                ? '初始'
                : (st.unlockedBy === 'manual'
                    ? '手动解锁'
                    : (Number.isInteger(st.unlockedFloor) ? `已解锁 · #${st.unlockedFloor}楼` : '已解锁'));
            const fieldEntries = st.fields && typeof st.fields === 'object'
                ? Object.entries(st.fields).filter(([, v]) => typeof v === 'string' && v.trim())
                : [];
            const fieldsHtml = fieldEntries.length
                ? `<div class="egm-stage-fields">${fieldEntries.map(([k, v]) =>
                    `<span class="egm-stage-field-chip"><b>${escapeHtml(profileLabels[k] || k)}</b><span>${escapeHtml(v)}</span></span>`
                  ).join('')}</div>`
                : ((st.isInitial || st.order <= 1)
                    ? `<div class="egm-stage-note">基础不变设定与初始状态已合并展示于上方档案</div>`
                    : '');
            const reasonHtml = st.reason && !st.isInitial
                ? `<div class="egm-stage-reason">触发：${escapeHtml(st.reason)}</div>`
                : '';
            const retractBtn = canRetractHere
                ? `<button type="button" class="egm-stage-mini-btn" data-action="setNpcLoreStage" data-stage-id="${escapeHtml(st.id)}">退回此阶段</button>`
                : '';
            return `<div class="egm-stage-item${isActive ? ' is-active' : ''}" data-stage-id="${escapeHtml(st.id)}" data-stage-locked="false">
                <div class="egm-stage-item-head">
                  <div class="egm-stage-item-title">
                    <span class="egm-stage-order">阶段 ${st.order}</span>
                    <strong>${escapeHtml(st.label)}</strong>
                    <span class="egm-stage-status">${escapeHtml(statusText)}</span>
                  </div>
                  ${retractBtn ? `<div class="egm-stage-item-actions">${retractBtn}</div>` : ''}
                </div>
                ${reasonHtml}
                ${fieldsHtml}
              </div>`;
        }
        const revealed = revealedLockedStages.has(stageRevealKey(roleChat, editor?.npcId, st.id));
        if (!revealed) {
            return `<div class="egm-stage-item is-locked" data-stage-id="${escapeHtml(st.id)}" data-stage-locked="true">
                <div class="egm-stage-item-head">
                  <span class="egm-stage-lock-label">${lockSvg} 第 ${st.order} 阶段 · 未解锁</span>
                  <div class="egm-stage-item-actions">
                    <button type="button" class="egm-stage-mini-btn" data-action="toggleRevealLoreStage" data-stage-id="${escapeHtml(st.id)}">揭开</button>
                    <button type="button" class="egm-stage-mini-btn is-accent" data-action="setNpcLoreStage" data-stage-id="${escapeHtml(st.id)}">解锁此阶段</button>
                  </div>
                </div>
              </div>`;
        }
        return `<div class="egm-stage-item is-locked is-revealed" data-stage-id="${escapeHtml(st.id)}" data-stage-locked="true">
            <div class="egm-stage-item-head">
              <div class="egm-stage-item-title">
                <span class="egm-stage-order">阶段 ${st.order}</span>
                <strong>${escapeHtml(st.label)}</strong>
                <span class="egm-stage-status">未解锁 · 仅预览，不注入正文</span>
              </div>
              <div class="egm-stage-item-actions">
                <button type="button" class="egm-stage-mini-btn" data-action="toggleRevealLoreStage" data-stage-id="${escapeHtml(st.id)}">收起</button>
                <button type="button" class="egm-stage-mini-btn is-accent" data-action="setNpcLoreStage" data-stage-id="${escapeHtml(st.id)}">解锁此阶段</button>
              </div>
            </div>
            ${st.trigger ? `<div class="egm-stage-reason">触发条件：${escapeHtml(st.trigger)}</div>` : ''}
          </div>`;
    }).join('');
    return `<div class="egm-stage-timeline" data-wb="profileStageTimeline">
        <div class="egm-stage-timeline-head">
          <span>设定阶段演进</span>
          <small>已解锁 ${unlockedCount} / ${stages.length}</small>
        </div>
        <div class="egm-stage-list">${rows}</div>
      </div>`;
}

// Older Android WebViews lack field-sizing:content. Only measure visible
// controls, batching reads so switching profiles doesn't reflow per field.
function fitProfileFields(fields) {
    const visible = fields.filter(field => field?.tagName === 'TEXTAREA' && field.clientWidth > 0);
    for (const field of visible) field.style.height = 'auto';
    const heights = visible.map(field => field.scrollHeight + field.offsetHeight - field.clientHeight);
    visible.forEach((field,i) => { field.style.height = heights[i] + 'px'; });
}

function bindProfileSizing(card, editor) {
    if (globalThis.CSS?.supports?.('field-sizing', 'content')) return;
    const fields = Object.values(editor.inputs);
    editor.fit = field => fitProfileFields(field ? [field] : fields);
    if (typeof ResizeObserver === 'undefined') return;
    // Observe the public column as well as drawer visibility. A layout
    // change can switch the grid from one to two columns at the same width.
    let width;
    editor.observer = new ResizeObserver(([entry]) => {
        if (entry.contentRect.width === width) return;
        width = entry.contentRect.width;
        if (width) editor.fit();
    });
    editor.observer.observe(editor.inputs.role || card);
}

function profileOrigin(change) {
    if (!change) return '';
    if (change.source === 'lorebook' && change.stageLabel) {
        return Number.isInteger(change.floor)
            ? `第 ${change.floor} 楼 · 阶段设定（${change.stageLabel}）`
            : `阶段设定（${change.stageLabel}）`;
    }
    const label = ({ story: '剧情', lorebook: '角色设定', manual: '手动' })[change.source] || '来源未记录';
    return Number.isInteger(change.floor) ? `第 ${change.floor} 楼 · ${label}` : `初始档案 · ${label}`;
}

function profileDiffRow(key, previous, value, origin = '', change = null) {
    const evidence = change?.source === 'story' && typeof storySource === 'function' ? storySource(change) : '';
    if (evidence && Number.isInteger(change.floor)) origin = '剧情';
    return `<li><strong>${escapeHtml(profileLabels[key] || profileMetaLabels[key] || key)}</strong>
      <small>${escapeHtml(origin)}</small>
      <div>${escapeHtml(previous || '（空）')} → ${escapeHtml(value || '（清空）')}</div>
      ${evidence}</li>`;
}

function renderProfileChanges(card, editor) {
    const history = card.querySelector('[data-wb="profileHistory"]');
    if (!history) return;
    const changes = editor.timeline?.changes || [];
    history.innerHTML = changes.slice(0, editor.limit).map(item =>
        profileDiffRow(item.key, item.previous, item.value, profileOrigin(item), item)
    ).join('');
    const more = card.querySelector('[data-wb="profileHistoryMore"]');
    if (more) more.hidden = editor.limit >= changes.length;
}

function readProfileEdits(card, editor) {
    const patch = {};
    const metaPatch = {};
    const metaDraft = {};
    const preview = [];
    for (const [key, input] of Object.entries(editor.inputs)) {
        const value = input.value.replace(/\s+/g, ' ').trim();
        const previous = editor.profile[key] || '';
        if (value === previous) continue;
        patch[key] = value;
        preview.push(profileDiffRow(key, previous, value));
    }
    if (editor.meta) {
        for (const [key, input] of Object.entries(editor.metaInputs || {})) {
            if (!input) continue;
            const list = splitProfileTags(input.value);
            const prevList = editor.meta[key] || [];
            if (list.join('\u0001') === prevList.join('\u0001')) continue;
            metaPatch[key] = list;
            metaDraft[key] = input.value;
            preview.push(profileDiffRow(key, prevList.join('、'), list.join('、')));
        }
    }
    editor.metaPatch = metaPatch;
    const all = editor.scope.value === 'all';
    const floor = editor.timeline?.floor;
    const label = Number.isInteger(floor) ? `从第 ${floor} 楼起` : '从本楼起';
    const note = card.querySelector('[data-wb="profileScopeNote"]');
    if (note) note.textContent = all
        ? '修改项会覆盖全部楼层和其他回复中的旧值，其他字段不变。'
        : label + '生效。保留较早楼层的档案。';
    const view = card.querySelector('[data-wb="profilePreview"]');
    if (view) {
        view.hidden = preview.length === 0;
        view.innerHTML = preview.length ? '<strong>保存前对照</strong><ul>' + preview.join('') + '</ul>' : '';
    }
    if (preview.length) editor.drafts.set(editor.key, { patch, meta: metaDraft, scope: editor.scope.value });
    else editor.drafts.delete(editor.key);
    return patch;
}

// Fetch structured profile details on demand when the management drawer is open.
// Verified source quotes feed directly into the unified dual-column showcase.
function renderProfileDetails(card,editor) {
    const box=card?.querySelector('[data-wb="profileDetails"]');
    if (!box || !editor || !actions?.inspectNpcDetails || !npcManageOpen) return;
    const stamp=JSON.stringify([editor.key,editor.timeline?.revision,editor.timeline?.floor]);
    if (editor.detailsStamp===stamp) return editor.details;
    editor.details=actions.inspectNpcDetails(editor.npcId);
    editor.detailsStamp=stamp;
    box.hidden=true;
    box.innerHTML='';
    return editor.details;
}

function syncProfileEditUi(card, hasShowcase = null) {
    if (!card) return;
    const open = typeof profileEditOpen !== 'undefined' && Boolean(profileEditOpen);
    if (card.dataset) card.dataset.editing = open ? 'true' : 'false';
    const wrap = card.querySelector('[data-wb="profileEditorWrap"]');
    if (wrap) wrap.hidden = !open;
    const showcase = card.querySelector('[data-wb="profileContinuity"]');
    if (showcase) {
        const empty = hasShowcase === null ? !String(showcase.innerHTML || '').trim() : !hasShowcase;
        showcase.hidden = open || empty;
    }
    const btn = card.querySelector('[data-wb="profileEditBtn"]');
    const label = card.querySelector('[data-wb="profileEditLabel"]');
    if (btn) {
        btn.setAttribute?.('aria-expanded', String(open));
        btn.classList?.toggle('is-active', open);
    }
    if (label) label.textContent = open ? '收起编辑' : '编辑';
}

function renderProfileShowcase(card, editor) {
    const node = card?.querySelector('[data-wb="profileContinuity"]');
    if (!node || !editor) return false;
    const cont = editor.details?.continuity || editor.continuity || null;
    const prof = editor.profile || {};
    const meta = editor.meta || { aliases: [], abilities: [] };
    const detailRows = Array.isArray(editor.details?.details) ? editor.details.details : [];
    const timelineFields = editor.timeline?.fields || {};
    const lockSvg = typeof egIcon === 'function' ? egIcon('lock') : '';

    const findDetail = (fields, value) => {
        const list = Array.isArray(fields) ? fields : [fields];
        return detailRows.find(r => list.includes(r.field) && r.value === value)
            || detailRows.find(r => list.includes(r.field));
    };

    const originBadge = (slot, originKey, detailFields, val) => {
        const matched = findDetail(detailFields, val);
        const saved = originKey ? timelineFields[originKey] : null;
        const preferSaved = (originKey === 'publicTraits' || originKey === 'privateTraits') && saved;
        const src = preferSaved ? saved.source : (slot?.source || saved?.source || '');
        const floor = preferSaved && Number.isInteger(saved.floor) ? saved.floor
            : (Number.isInteger(slot?.floor) ? slot.floor
                : (Number.isInteger(matched?.floor) ? matched.floor
                    : (Number.isInteger(saved?.floor) ? saved.floor : null)));
        if (src === 'manual') {
            return `<span class="egm-sheet-tag is-manual" title="手工校正基准，后续剧情仍会自动演进">手改${Number.isInteger(floor) ? ` · #${floor}` : ''}</span>`;
        }
        const isLore = src === 'lorebook' || matched?.setting;
        if (isLore) {
            const stageLabel = saved?.stageLabel || '';
            if (stageLabel) {
                return `<span class="egm-sheet-tag is-lore is-stage">${escapeHtml(stageLabel)}${Number.isInteger(floor) ? ` · #${floor}` : ''}</span>`;
            }
            return `<span class="egm-sheet-tag is-lore">基础设定${Number.isInteger(floor) ? ` · #${floor}` : ''}</span>`;
        }
        if (Number.isInteger(floor) && floor >= 0 && typeof storySource === 'function') {
            return storySource({
                floor,
                quote: slot?.quote || matched?.quote || '',
                value: val,
                setting: false
            });
        }
        return '';
    };

    const fmtRow = (label, slot, originKey, detailFields, extraCls = '') => {
        const val = typeof slot === 'string' ? slot.trim() : String(slot?.value || '').trim();
        if (!val) return '';
        const badge = originBadge(typeof slot === 'object' ? slot : null, originKey, detailFields, val);
        return `<li class="egm-sheet-row${extraCls ? ` ${extraCls}` : ''}">
          <span class="egm-sheet-key">${escapeHtml(label)}</span>
          <span class="egm-story-value">${escapeHtml(val)}</span>
          ${badge}
        </li>`;
    };

    const fmtChipRow = (label, items, extraCls = '') => {
        const list = (Array.isArray(items) ? items : []).map(it => {
            if (typeof it === 'string') return { text: it.trim(), title: '' };
            const name = String(it?.name || it?.value || '').trim();
            if (!name) return null;
            const loc = it?.location ? `(${it.location})` : '';
            const fl = Number.isInteger(it?.floor) ? `#${it.floor}` : '';
            return { text: `${name}${loc}`, title: fl ? `更新于 ${fl}` : '' };
        }).filter(x => x && x.text);
        if (!list.length) return '';
        return `<div class="egm-sheet-chip-row${extraCls ? ` ${extraCls}` : ''}">
          <span class="egm-sheet-key">${escapeHtml(label)}</span>
          <div class="egm-sheet-chips">${list.map(it =>
            `<span class="egm-sheet-chip"${it.title ? ` title="${escapeHtml(it.title)}"` : ''}>${escapeHtml(it.text)}</span>`
          ).join('')}</div>
        </div>`;
    };

    const slotOrFallback = (slot, fallbackVal) => {
        if (slot && (typeof slot === 'string' ? slot.trim() : String(slot.value || '').trim())) return slot;
        const fb = String(fallbackVal || '').trim();
        return fb ? { value: fb } : null;
    };

    const stableRows = [
        fmtRow('身份', slotOrFallback(cont?.stable?.identity, prof.identity), 'identity', 'identity'),
        fmtRow('职业', slotOrFallback(cont?.stable?.role, !cont?.dynamic?.office ? prof.role : ''), 'role', 'role'),
        fmtRow('势力', slotOrFallback(cont?.stable?.affiliation, prof.affiliation), 'affiliation', 'affiliation'),
        fmtRow('外貌', slotOrFallback(cont?.stable?.appearance, !cont?.dynamic?.outfit ? prof.appearance : ''), 'appearance', 'appearance'),
        fmtRow('印象', slotOrFallback(cont?.stable?.publicTraits, prof.publicTraits), 'publicTraits', 'publicTraits')
    ].filter(Boolean);

    const stableChips = [
        fmtChipRow('别名', meta.aliases),
        fmtChipRow('专长', meta.abilities)
    ].filter(Boolean);

    const hasCont = Boolean(cont && cont.dynamic);
    const locSlot = cont?.dynamic?.location || null;
    const outfitSlot = cont?.dynamic?.outfit || null;
    const officeSlot = cont?.dynamic?.office || null;
    const moodSlot = cont?.dynamic?.mood || null;
    const rawStatusSlot = hasCont
        ? (cont.dynamic.status || null)
        : slotOrFallback(null, !moodSlot ? prof.status : '');
    const statusVal = String(rawStatusSlot?.value || '').trim();
    const dedupStatusSlot = statusVal && statusVal !== String(moodSlot?.value || '').trim() && statusVal !== String(locSlot?.value || '').trim()
        ? rawStatusSlot : null;
    const healthSlot = hasCont
        ? (cont.dynamic.health || null)
        : slotOrFallback(null, prof.health);

    const dynamicRows = [
        fmtRow('所在', locSlot, null, 'whereabouts'),
        fmtRow('穿戴', outfitSlot, 'appearance', 'outfit'),
        fmtRow('职务', officeSlot, 'role', 'office'),
        fmtRow('情绪', moodSlot, 'status', 'mood'),
        fmtRow('处境', dedupStatusSlot, 'status', 'status'),
        fmtRow('伤势', healthSlot, 'health', 'health', 'is-health')
    ].filter(Boolean);

    const heldItems = Array.isArray(cont?.dynamic?.heldItems) && cont.dynamic.heldItems.length
        ? cont.dynamic.heldItems
        : (prof.items ? String(prof.items).split(/[；;、,，]/u).map(s => s.trim()).filter(Boolean) : []);
    const abilityChanges = Array.isArray(cont?.dynamic?.abilityChanges) ? cont.dynamic.abilityChanges : [];

    const dynamicChips = [
        fmtChipRow('物品', heldItems, 'is-item'),
        fmtChipRow('能力', abilityChanges)
    ].filter(Boolean);

    const selfTitleSlot = slotOrFallback(cont?.stable?.selfTitle, prof.selfTitle || editor.addressForms?.selfTitle);
    const selfTitleVal = String(selfTitleSlot?.value || '').trim();
    const selfTitleBadge = selfTitleVal ? originBadge(selfTitleSlot, 'selfTitle', 'selfTitle', selfTitleVal) : '';
    const addrForms = editor.addressForms || null;
    const rawSelfVariants = Array.isArray(addrForms?.selfTitleVariants)
        ? addrForms.selfTitleVariants
        : (Array.isArray(selfTitleSlot?.variants) ? selfTitleSlot.variants : (Array.isArray(prof.selfTitleVariants) ? prof.selfTitleVariants : []));
    const selfTitleVariants = rawSelfVariants.map(v => String(v || '').trim()).filter(v => v && v !== selfTitleVal);
    const selfTitleCount = Number(addrForms?.selfTitleUsage?.primaryCount || selfTitleSlot?.usage?.primaryCount || 0);
    const outgoingAddrs = Array.isArray(addrForms?.outgoing)
        ? addrForms.outgoing.filter(r => r?.target && String(r?.addressAs || '').trim())
        : [];
    const incomingAddrs = Array.isArray(addrForms?.incoming)
        ? addrForms.incoming.filter(r => r?.from && String(r?.addressAs || '').trim())
        : [];
    const hasAddress = Boolean(selfTitleVal) || outgoingAddrs.length > 0 || incomingAddrs.length > 0;

    const privSlot = slotOrFallback(cont?.stable?.privateTraits, prof.privateTraits);
    const privVal = String(privSlot?.value || '').trim();
    const privBadge = privVal ? originBadge(privSlot, 'privateTraits', 'privateTraits', privVal) : '';
    const stageTimelineHtml = renderStageTimelineHtml(editor, lockSvg);

    const hasStable = stableRows.length > 0 || stableChips.length > 0;
    const hasDynamic = dynamicRows.length > 0 || dynamicChips.length > 0;
    const hasPrivate = Boolean(privVal);
    const hasAny = hasStable || hasDynamic || hasAddress || hasPrivate || Boolean(stageTimelineHtml);

    if (!hasAny) {
        node.innerHTML = '';
        syncProfileEditUi(card, false);
        return false;
    }

    const cols = [];
    if (hasStable) {
        cols.push(`<div class="egm-sheet-col is-stable">
          <div class="egm-sheet-col-head"><span>稳定设定</span></div>
          ${stableRows.length ? `<ul class="egm-sheet-list">${stableRows.join('')}</ul>` : ''}
          ${stableChips.join('')}
        </div>`);
    }
    if (hasDynamic) {
        cols.push(`<div class="egm-sheet-col is-dynamic">
          <div class="egm-sheet-col-head"><span>动态状态</span><small>与正文一致</small></div>
          ${dynamicRows.length ? `<ul class="egm-sheet-list">${dynamicRows.join('')}</ul>` : ''}
          ${dynamicChips.join('')}
        </div>`);
    }

    const lockedAttr = editor.relationsLocked ? ' disabled' : '';
    const focusNpcId = editor.npcId || '';
    const renderVariantPills = (variants, attrs, labelPrefix) => (Array.isArray(variants) ? variants : [])
        .map(v => String(v || '').trim())
        .filter(Boolean)
        .map(v => `<span class="egm-address-variant-pill">
            <button type="button" class="egm-address-variant-promote" data-action="promoteAddressVariant" ${attrs} data-term="${escapeHtml(v)}" title="将「${escapeHtml(v)}」设为最近常用${escapeHtml(labelPrefix)}"${lockedAttr}>偶用「${escapeHtml(v)}」</button>
            <button type="button" class="egm-address-variant-del" data-action="removeAddressVariant" ${attrs} data-term="${escapeHtml(v)}" aria-label="移除偶用「${escapeHtml(v)}」" title="移除偶用「${escapeHtml(v)}」"${lockedAttr}>×</button>
          </span>`)
        .join('');
    const addressRows = [];
    if (selfTitleVal) {
        const selfFreq = selfTitleCount >= 2 ? `<span class="egm-address-freq" title="近期使用次数">常用·${selfTitleCount}次</span>` : (selfTitleVariants.length ? '<span class="egm-address-freq" title="按近期频次自动判定">最近常用</span>' : '');
        const selfVarHtml = renderVariantPills(selfTitleVariants, `data-kind="selfTitle" data-npc-id="${escapeHtml(focusNpcId)}"`, '自称');
        addressRows.push(`<div class="egm-address-row is-self">
          <span class="egm-sheet-key">自称</span>
          <div class="egm-address-chips">
            <span class="egm-address-self-badge" title="最近常用自我称谓">自称「${escapeHtml(selfTitleVal)}」${selfFreq}</span>
            ${selfVarHtml}
            ${selfTitleBadge}
          </div>
        </div>`);
    }
    if (incomingAddrs.length) {
        addressRows.push(`<div class="egm-address-row is-incoming">
          <span class="egm-sheet-key">他人称呼</span>
          <div class="egm-address-chips">${incomingAddrs.map(r => {
            const fromLabel = String(r.fromLabel || r.from || '').trim();
            const addr = String(r.addressAs || '').trim();
            const vars = Array.isArray(r.addressVariants) ? r.addressVariants.filter(v => v && v !== addr) : [];
            const cnt = Number(r.addressUsage?.primaryCount || 0);
            const tip = `点击编辑「${fromLabel}」对当前角色的称呼与单向关系${cnt >= 2 ? `（最近常用 · ${cnt}次）` : ''}`;
            const varHtml = renderVariantPills(vars, `data-kind="relation" data-from="${escapeHtml(r.from)}" data-target="${escapeHtml(focusNpcId)}"`, '称呼');
            const chip = `<button type="button" class="egm-address-chip is-incoming" data-action="editRelation" data-from="${escapeHtml(r.from)}" data-target="${escapeHtml(focusNpcId)}" title="${escapeHtml(tip)}"${lockedAttr}>${escapeHtml(fromLabel)} 称「${escapeHtml(addr)}」</button>`;
            return varHtml ? `<span class="egm-address-pair">${chip}${varHtml}</span>` : chip;
        }).join('')}</div>
        </div>`);
    }
    if (outgoingAddrs.length) {
        addressRows.push(`<div class="egm-address-row is-outgoing">
          <span class="egm-sheet-key">称呼他人</span>
          <div class="egm-address-chips">${outgoingAddrs.map(r => {
            const targetLabel = String(r.targetLabel || r.target || '').trim();
            const addr = String(r.addressAs || '').trim();
            const vars = Array.isArray(r.addressVariants) ? r.addressVariants.filter(v => v && v !== addr) : [];
            const cnt = Number(r.addressUsage?.primaryCount || 0);
            const tip = `点击编辑当前角色对「${targetLabel}」的称呼与单向关系${cnt >= 2 ? `（最近常用 · ${cnt}次）` : ''}`;
            const varHtml = renderVariantPills(vars, `data-kind="relation" data-from="${escapeHtml(focusNpcId)}" data-target="${escapeHtml(r.target)}"`, '称呼');
            const chip = `<button type="button" class="egm-address-chip is-outgoing" data-action="editRelation" data-from="${escapeHtml(focusNpcId)}" data-target="${escapeHtml(r.target)}" title="${escapeHtml(tip)}"${lockedAttr}>称 ${escapeHtml(targetLabel)}「${escapeHtml(addr)}」</button>`;
            return varHtml ? `<span class="egm-address-pair">${chip}${varHtml}</span>` : chip;
        }).join('')}</div>
        </div>`);
    }
    const addressHtml = hasAddress ? `<div class="egm-address-box" data-wb="profileAddressBox">
      <div class="egm-address-head">
        <span class="egm-address-title">称呼设定</span>
        <button type="button" class="egm-pill-btn egm-address-chart-btn" data-action="openRoleChart" data-focus-id="${escapeHtml(focusNpcId)}" title="在关系图中查看完整互称与关系网络">关系图</button>
      </div>
      <div class="egm-address-body">${addressRows.join('')}</div>
    </div>` : '';

    const privateHtml = hasPrivate ? `<ul class="egm-sheet-private-list"><li class="egm-sheet-private">
      <div class="egm-sheet-private-head">
        <span>${lockSvg} 内在底细 · 仅本人视角</span>
        ${privBadge}
      </div>
      <span class="egm-story-value">${escapeHtml(privVal)}</span>
    </li></ul>` : '';

    const gridHtml = cols.length ? `<div class="egm-sheet-grid${cols.length === 1 ? ' is-single' : ''}">${cols.join('')}</div>` : '';
    node.innerHTML = `${gridHtml}${addressHtml}${privateHtml}${stageTimelineHtml}`;
    syncProfileEditUi(card, true);
    return true;
}

function renderProfileEditor(panel, profile, chatId, npcId, meta = null, continuity = undefined, addressForms = undefined, relationsLocked = undefined) {
    const card = panel.querySelector('[data-wb="npcProfileCard"]');
    if (!card) return;
    let editor = profileEditors.get(card);
    if (!editor) {
        editor = {
            drafts: new Map(),
            inputs: {},
            metaInputs: {
                aliases: card.querySelector('[data-wb="aliases"]'),
                abilities: card.querySelector('[data-wb="abilities"]')
            },
            scope: card.querySelector('[data-wb="profileScope"]')
        };
        if (!editor.scope) return;
        for (const key of Object.keys(profileLabels)) {
            const input = card.querySelector(`[data-profile-field="${key}"]`);
            if (input) editor.inputs[key] = input;
        }
        profileEditors.set(card, editor);
        card.addEventListener('input', event => {
            if (event?.target?.dataset?.profileField) editor.fit?.(event.target);
            readProfileEdits(card, editor);
        });
        card.addEventListener('change', event => {
            const wb = event?.target?.dataset?.wb;
            if (wb === 'mergeTarget' || wb === 'loreStageSelect') return;
            readProfileEdits(card, editor);
        });
        bindProfileSizing(card, editor);
        card.querySelector('[data-wb="profileHistoryMore"]')?.addEventListener('click', () => {
            editor.limit += 20;
            renderProfileChanges(card, editor);
        });
    }
    const key = JSON.stringify([chatId, npcId]);
    const switched = key !== editor.key;
    const draft = editor.drafts.get(key);
    editor.timeline = actions?.inspectNpcProfileHistory?.(npcId);
    editor.key = key;
    editor.original = profile;
    editor.npcId=npcId;
    if (continuity !== undefined) editor.continuity = continuity;
    else if (switched) editor.continuity = null;
    if (addressForms !== undefined) editor.addressForms = addressForms;
    else if (switched) editor.addressForms = null;
    if (relationsLocked !== undefined) editor.relationsLocked = Boolean(relationsLocked);
    const details=renderProfileDetails(card,editor);
    editor.structured=Boolean(details);
    editor.profile = {...profile,...details?.fields};
    const normList = list => [...new Set((Array.isArray(list) ? list : []).map(s => String(s || '').trim()).filter(Boolean))];
    if (meta !== null) editor.meta = { aliases: normList(meta.aliases), abilities: normList(meta.abilities) };
    if (switched) {
        editor.limit = 20;
        profileEditOpen = Boolean(draft);
    }
    editor.scope.value = draft?.scope || 'current';
    let changed = switched;
    const origins=[];
    for (const [field, input] of Object.entries(editor.inputs)) {
        const value = draft?.patch?.[field] ?? editor.profile[field] ?? '';
        if (input.value !== value) {
            input.value = value;
            changed = true;
        }
        const source = card.querySelector(`[data-profile-origin="${field}"]`);
        if (source) {
            const saved=editor.timeline?.fields?.[field];
            const origin=saved?.source==='manual' ? saved : details?.origins?.[field] || saved;
            source.textContent=value || saved?.source==='manual' ? profileOrigin(origin) : '';
            if (value) origins.push(source);
        }
    }
    if (editor.meta) {
        for (const [field, input] of Object.entries(editor.metaInputs || {})) {
            if (!input) continue;
            const value = draft?.meta?.[field] ?? editor.meta[field].join(', ');
            if ((switched || document.activeElement !== input) && input.value !== value) {
                input.value = value;
            }
        }
    }
    renderProfileStageBar(card, editor);
    renderProfileShowcase(card, editor);
    if (changed && profileEditOpen) editor.fit?.();
    const count = editor.timeline?.changes?.length || 0;
    const metaNode = card.querySelector('[data-wb="npcProfileMeta"]');
    const filled = Object.keys(profileLabels).filter(k => editor.profile[k]).length
        + (editor.meta?.aliases?.length ? 1 : 0)
        + (editor.meta?.abilities?.length ? 1 : 0);
    const common=origins.length>1 && origins[0].textContent && origins.every(node=>node.textContent===origins[0].textContent)
        ? origins[0].textContent : '';
    if (common) for(const node of origins) node.textContent='';
    if (metaNode) metaNode.textContent = filled ? '已记录 '+filled+' 项'+(common?' · '+common:'') : '';
    const activity=card.querySelector('[data-wb="profileActivity"]');
    const recent=editor.timeline?.activity?.[0];
    if (activity) {
        activity.hidden=!recent;
        activity.innerHTML=recent ? '<strong>'+escapeHtml(recent.label)+' · #'+recent.floor+
            '</strong><span>'+escapeHtml(recent.value)+'</span>' : '';
    }
    const history = card.querySelector('[data-wb="profileHistoryBox"]');
    if (history) {
        if (switched) history.open = false;
        history.hidden = !count;
        renderProfileChanges(card, editor);
    }
    readProfileEdits(card, editor);
}

// Keep drafts in memory only while the popup is open. Two people can have
// different accounts of the same fact, including on different swipe branches.
const MEMORY_PAGE_SIZE = 24;
const roleDrafts = new Map();
const roleDetails = new Map();
let detailVersion = null;
let shownRole = null;
let visibleEditor = null;
let lastList = null;
let roleChat = '';
let memoryPage = 0;
let jumpFactId = '';
let followupView = null;

function syncManageControl(panel, open) {
    const btn = panel.querySelector('[data-wb="npcManageBtn"]');
    const text = panel.querySelector('[data-wb="npcManageLabel"]');
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (text) text.textContent = open ? '收起' : '管理';
}

// Keep unchanged DOM nodes (including the Android keyboard's editing target)
// when a background mutation adds or updates another card in the same page.
const cardMarkup = new WeakMap();
function updateMemoryCards(list, items, html) {
    if (!list.insertBefore) { list.innerHTML = html.join(''); return; }
    const available = new Map([...list.children].map(node => [node.dataset.factCard, node]));
    // A new page or character typically replaces all 24 cards. Parse and
    // attach that batch once. Keep the incremental path for live edits.
    if (!items.some(({factId}, i) => cardMarkup.get(available.get(factId)) === html[i])) {
        list.innerHTML = html.join('');
        for (let i = 0; i < items.length; i++) cardMarkup.set(list.children[i], html[i]);
        return;
    }
    const template = document.createElement('template');
    const nodes = items.map(({factId}, i) => {
        const old = available.get(factId);
        if (old && cardMarkup.get(old) === html[i]) return old;
        template.innerHTML = html[i];
        const card = template.content.firstElementChild;
        cardMarkup.set(card, html[i]);
        return card;
    });
    const keep = new Set(nodes);
    for (const child of [...list.children]) if (!keep.has(child)) child.remove();
    nodes.forEach((node, i) => {
        if (node !== list.children[i]) list.insertBefore(node, list.children[i] || null);
    });
}

function roleKey(chatId, npc) {
    return JSON.stringify([chatId, npc]);
}

function editKey(item) {
    return JSON.stringify([item.factId, item.messageId, item.sourceStamp, item.swipe,
        item.learnedAtMsg, item.sourceType, item.sourceNpc, item.status,
        item.content, item.distortedContent, item.isSecret, Boolean(item.isCore),
        item.manualTier || '', item.entities || [], item.keywords || []]);
}

function rememberEditor() {
    if (!visibleEditor) return;
    const { role, key, box } = visibleEditor;
    role.edits.set(key, {
        content: box.querySelector('[data-edit-field="content"]').value,
        distortedContent: box.querySelector('[data-edit-field="distortedContent"]').value,
        entities: box.querySelector('[data-edit-field="entities"]')?.value ?? '',
        keywords: box.querySelector('[data-edit-field="keywords"]')?.value ?? '',
        memoryTier: box.querySelector('[data-edit-field="memoryTier"]')?.value ?? 'auto',
        isSecret: box.querySelector('[data-edit-field="isSecret"]').checked
    });
}

function endEdit() {
    shownRole?.edits.delete(shownRole.edit);
    if (shownRole) shownRole.edit = '';
    visibleEditor = null;
}

function hideFactEditor(panel, discard) {
    if (!visibleEditor || visibleEditor.role !== shownRole) return;
    const id = shownRole.editId;
    if (discard) endEdit();
    else shownRole.edit = ''; // renderWorkbench keeps the draft under its revision-specific key.
    renderWorkbench(actions.getState(), { listOnly: true });
    const edit = [...panel.querySelectorAll('[data-action="editFact"]')].find(btn => btn.dataset.factId === id);
    edit?.focus?.({preventScroll:true});
}

// Scope fields that live outside the list as well. The profile editor has
// its own revision-aware draft handler. Alias input saves on change.
function changeRoleDraft(panel, chatId, npcId) {
    const key = roleKey(chatId, npcId);
    if (shownRole?.key === key) return false;
    rememberEditor();
    visibleEditor = null;
    lastList = null;
    const prev = shownRole;
    if (prev) prev.addOpen = addFactOpen;
    if (npcId && !roleDrafts.has(key)) roleDrafts.set(key, { key, chatId, npcId, fields: new Map(), edits: new Map() });
    shownRole = npcId ? roleDrafts.get(key) : null;
    addFactOpen = Boolean(shownRole?.addOpen);
    panel.querySelectorAll('[data-add-fact], [data-rel-field]').forEach(el => {
        const attr = ['addFact', 'relField'].find(k => el.dataset[k]);
        if (!attr) return;
        const id = attr + '/' + el.dataset[attr];
        const checked = id === 'addFact/isSecret';
        const field = checked ? 'checked' : 'value';
        prev?.fields.set(id, el[field]);
        el[field] = shownRole?.fields.get(id) ??
            (checked ? false : id === 'addFact/sourceType' ? 'ACTOR' : '');
    });
    memoryPage = 0;
    return true;
}

function syncRoleChat(panel, inspector) {
    const chatId = inspector.chatId || '';
    if (roleChat === chatId) return;
    closeRelationEditor();
    closeCommitmentEditor();
    changeRoleDraft(panel, '', '');
    selectPanelRole('');
    updatePersonaPill(panel, null);
    memorySearchQuery = '';
    memoryFilter = 'all';
    roleChat = chatId;
    roleDetails.clear();
    for (const id of ['newNpcName', 'search', 'mergeTarget']) {
        const el = panel.querySelector('[data-wb="' + id + '"]');
        if (el) el.value = '';
    }
    const list = panel.querySelector('[data-wb="memoryList"]');
    if (list) list.innerHTML = '';
}

function clearRoleWorkbench() {
    followupView = null;
    panelPersonaKey = '';
    roleDrafts.clear();
    roleDetails.clear();
    detailVersion = shownRole = visibleEditor = lastList = null;
    roleChat = memorySearchQuery = jumpFactId = '';
    memoryFilter = 'all';
    memoryPage = 0;
}

// Legacy integrations may not expose graphVersion. Only cache across
// renders with a reliable revision, including candidate and roster changes.
function readRole(inspector, id) {
    const version = Number.isInteger(inspector.graphVersion)
        ? JSON.stringify([inspector.chatId, inspector.graphVersion, inspector.roleFloor, inspector.persona?.id, inspector.npcs]) : null;
    if (!version || version !== detailVersion) {
        roleDetails.clear();
        detailVersion = version;
    }
    if (!roleDetails.has(id)) {
        if (roleDetails.size >= 4) roleDetails.delete(roleDetails.keys().next().value);
        roleDetails.set(id, actions?.inspectNpc?.(id, { forMemoryList: true }));
    }
    return roleDetails.get(id);
}

function updatePersonaPill(panel, persona, count = 0) {
    const pill = panel.querySelector('[data-wb="personaPill"]');
    if (!pill) return;
    const active = Boolean(persona && selectedNpcId === persona.id);
    pill.hidden = !persona;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-pressed', String(active));
    pill.dataset.npcId = persona?.id || '';
    const title = persona?.name || '';
    const nextKey = persona ? `${persona.id}\0${title}\0${count}` : '';
    if (pill.dataset.pillKey === nextKey) return;
    pill.dataset.pillKey = nextKey;
    pill.title = title;
    pill.innerHTML = persona
        ? `${egIcon('mark')}<span class="egm-persona-label">${escapeHtml(title)}</span> <span class="egm-pill-count">${count}</span>`
        : '';
}

function selectPanelRole(id) {
    followupView = null;
    selectedNpcId = id || '';
}


function openMemoryFact(npcId, factId) {
    selectPanelRole(npcId);
    memorySearchQuery = '';
    memoryFilter = 'all';
    const input = root()?.querySelector('[data-wb="search"]');
    if (input) input.value = '';
    jumpFactId = factId;
    switchTab('memories');
    const scope = root()?.querySelector('[data-wb="memoryList"]');
    const card = [...(scope?.querySelectorAll('[data-fact-card]') || [])].find(el => el.dataset.factCard === factId);
    if (card) {
        card.scrollIntoView?.({ block: 'center' });
        card.querySelector('[data-action="editFact"]')?.focus?.({ preventScroll: true });
    } else setNotice('当前角色的记忆列表中没有这条记录', 'warn');
    jumpFactId = '';
}

// Reuse the live buttons, including keyboard focus and horizontal scroll,
// while switching between members of an unchanged roster.
const rosters = new WeakMap();
function syncRoster(select, track, npcs, countFor, pinnedId = '') {
    const trackNpcs = pinnedId ? npcs.filter(n => n.id !== pinnedId) : npcs;
    const key = JSON.stringify([roleChat, pinnedId, npcs.map(n => [n.id, n.name, countFor(n)])]);
    const prev = rosters.get(select);
    const changed = prev?.key !== key;
    if (changed) {
        select.innerHTML = npcs.map(n =>
            `<option value="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</option>`).join('');
        if (track) {
            track.innerHTML = trackNpcs.map(n => {
                const name = escapeHtml(n.name || n.id);
                const active = n.id === selectedNpcId;
                return `<button type="button" class="egm-npc-pill ${active ? 'is-active' : ''}" data-action="selectNpc" data-npc-id="${escapeHtml(n.id)}" aria-pressed="${active}" title="${name}"><span class="egm-npc-label">${name}</span> <span class="egm-pill-count">${countFor(n)}</span></button>`;
            }).join('');
        }
    } else if (track && prev.active !== selectedNpcId) {
        for (const pill of track.children || []) {
            const id = pill.dataset.npcId;
            if (id !== prev.active && id !== selectedNpcId) continue;
            pill.classList.toggle('is-active', id === selectedNpcId);
            pill.setAttribute('aria-pressed', String(id === selectedNpcId));
        }
    }
    if (select.value !== selectedNpcId) select.value = selectedNpcId;
    if (changed || prev.active !== selectedNpcId) {
        rosters.set(select, { key, active:selectedNpcId });
        if (track && selectedNpcId && selectedNpcId !== pinnedId) track.ownerDocument?.defaultView?.requestAnimationFrame?.(() => {
            if (!track.isConnected) return;
            const active = track.querySelector('.is-active');
            if (!active || !track.clientWidth) return;
            const x = active.offsetLeft;
            if (x < track.scrollLeft) track.scrollLeft = x;
            else if (x + active.offsetWidth > track.scrollLeft + track.clientWidth)
                track.scrollLeft = x + active.offsetWidth - track.clientWidth;
        });
    }
    return changed;
}

function renderBackgroundSections(panel, state = {}) {
    const inspector = state.inspector || {};
    const archived = Array.isArray(inspector.archivedNpcs) ? inspector.archivedNpcs : [];
    const archSection = panel?.querySelector?.('[data-wb="archivedNpcSection"]');
    if (archSection) {
        archSection.hidden = !state.hasChat || archived.length === 0;
        const titleEl = archSection.querySelector('[data-wb="archivedNpcTitle"]');
        if (titleEl) titleEl.textContent = `背景角色（${archived.length}）`;
        const listEl = archSection.querySelector('[data-wb="archivedNpcList"]');
        if (listEl) {
            listEl.innerHTML = archived.map(n => {
                const sub = [
                    `${Number(n.memoryCount) || 0} 条记忆`,
                    Array.isArray(n.aliases) && n.aliases.length ? `别名：${n.aliases.join('、')}` : ''
                ].filter(Boolean).join(' · ');
                return `<div class="egm-cmt-row" style="min-width:0;">
                  <div style="flex:1 1 160px;min-width:0;overflow-wrap:anywhere;">
                    <strong>${escapeHtml(n.name || n.id)}</strong>
                    <div class="egm-hint-text" style="margin:2px 0 0;">${escapeHtml(sub)}</div>
                  </div>
                  <button type="button" class="menu_button egm-btn-sm" data-action="restoreNpc" data-npc-id="${escapeHtml(n.id)}" ${state.running ? 'disabled' : ''}>恢复活跃</button>
                </div>`;
            }).join('');
        }
    }
}

function renderWorkbench(state = {}, { listOnly = false } = {}) {
    const panel = root();
    if (!panel) return;
    const emptyState = panel.querySelector('[data-wb="emptyState"]');
    const activeState = panel.querySelector('[data-wb="activeState"]');
    const pillsNode = panel.querySelector('[data-wb="npcTrack"]');
    const npcSelect = panel.querySelector('[data-wb="npcSelect"]');
    const aliasesInput = panel.querySelector('[data-wb="aliases"]');
    const abilitiesInput = panel.querySelector('[data-wb="abilities"]');
    const listNode = panel.querySelector('[data-wb="memoryList"]');
    if (!npcSelect || !listNode) return;

    const inspector = state.inspector || {};
    syncRoleChat(panel, inspector);
    const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
    const rawPersona = state.hasChat ? inspector.persona : null;
    const persona = rawPersona && npcs.some(n => n.id === rawPersona.id) ? rawPersona : null;
    const npcBox = panel.querySelector('[data-wb="npcWorkspace"]');
    if (npcBox) npcBox.hidden = false;
    if (!npcs.length) {
        rosters.delete(npcSelect);
        changeRoleDraft(panel, '', '');
    }
    const totalFacts = Number(inspector.factCount ?? state.factCount) || 0;
    const excludedList = panel.querySelector('[data-wb="excludedNpcList"]');
    if(excludedList) {
        const names=(inspector.excludedNpcs||[]).map(n=>n.name||n.id);
        excludedList.textContent=names.length?'已排除自动登记：'+names.join('、')+'。手动添加同名角色可重新登记（旧个人记忆不恢复）。':'删除人物后不会自动重新登记；不会删除其他角色的记忆。';
    }
    const addPill = panel.querySelector('.egm-npc-add-pill');
    if (addPill) addPill.hidden = !state.hasChat;
    const management=panel.querySelector('[data-wb="npcManagement"]');
    if(management) {
        management.hidden=!state.hasChat;
        management.dataset.open = addNpcOpen ? 'true' : 'false';
    }
    const manageDrawer = panel.querySelector('[data-wb="npcManageDrawer"]');
    const drawerOpenNow = Boolean(npcManageOpen || state.npcRepairTarget);
    if (manageDrawer) manageDrawer.dataset.open = drawerOpenNow ? 'true' : 'false';
    syncManageControl(panel, drawerOpenNow);
    const archiveBtn = panel.querySelector('[data-action="archiveNpc"]');
    if (archiveBtn) archiveBtn.disabled = !npcs.length || !state.hasChat || Boolean(state.running);
    const deleteBtn=panel.querySelector('[data-action="deleteNpc"]');
    if(deleteBtn) deleteBtn.disabled=!npcs.length||!state.hasChat||Boolean(state.running);
    if (!listOnly) renderBackgroundSections(panel, state);
    const repairBtn=panel.querySelector('[data-action="repairNpc"]');
    if(repairBtn) repairBtn.disabled=!npcs.length||!state.hasChat||Boolean(state.running)||graphApiDirty();
    const stopRepair=panel.querySelector('[data-action="stopNpcRepair"]');
    if(stopRepair) stopRepair.hidden=!state.npcRepairTarget;
    const repairProgress=panel.querySelector('[data-wb="npcRepairProgress"]');
    if(repairProgress) repairProgress.textContent=(state.npcRepairTarget||String(state.progress||'').includes('补缺'))?state.progress||'':'';

    if (totalFacts === 0 && !npcs.length) {
        selectedNpcId = '';
        updatePersonaPill(panel, null);
        if (emptyState) emptyState.hidden = false;
        if (activeState) activeState.hidden = true;
        if (pillsNode) pillsNode.innerHTML = '';
        return;
    }

    if (emptyState) emptyState.hidden = true;
    if (activeState) activeState.hidden = false;

    if (!npcs.length) {
        selectedNpcId = '';
        updatePersonaPill(panel, null);
        if (pillsNode) pillsNode.innerHTML = '';
        npcSelect.innerHTML = '<option value="">暂无已登记角色</option>';
        if (aliasesInput) aliasesInput.value = '';
        if (abilitiesInput) abilitiesInput.value = '';
        listNode.innerHTML = '<div class="egm-empty">当前图谱暂无已登记角色。</div>';
        return;
    }

    // Current hosts supply counts with the roster. Keep the old host fallback
    // local to this render so it cannot be reused across chats.
    const legacyCounts = new Map();
    const countFor = n => {
        if (Number.isInteger(n.memoryCount)) return n.memoryCount;
        if (!legacyCounts.has(n.id)) legacyCounts.set(n.id, actions?.inspectNpc?.(n.id)?.items?.length || 0);
        return legacyCounts.get(n.id);
    };

    if (!selectedNpcId || !npcs.some(n => n.id === selectedNpcId)) {
        const active = String(inspector.activeSpeaker || '').trim();
        const activeLower = active.toLowerCase();
        const matchedActive = active ? npcs.find(n =>
            n.id === active ||
            n.name === active ||
            (Array.isArray(n.aliases) && n.aliases.includes(active)) ||
            n.id.toLowerCase() === activeLower ||
            String(n.name || '').toLowerCase() === activeLower ||
            (Array.isArray(n.aliases) && n.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === activeLower))
        ) : null;
        if (matchedActive) {
            selectedNpcId = matchedActive.id;
        } else {
            let bestId = npcs[0].id;
            let bestCount = -1;
            for (const n of npcs) {
                const count = countFor(n);
                if (count > bestCount) {
                    bestCount = count;
                    bestId = n.id;
                }
            }
            selectedNpcId = bestId;
        }
    }

    const pinnedEntry = persona ? npcs.find(n => n.id === persona.id) || persona : null;
    updatePersonaPill(panel, pinnedEntry, pinnedEntry ? countFor(pinnedEntry) : 0);

    // The focused view and management drawer use the same live ledger. This
    // keeps editor scope, private outcomes and unsaved fields in one place.
    if (followupView && (followupView.role !== selectedNpcId || state.npcRepairTarget)) followupView = null;
    if (npcBox) npcBox.dataset.followups = String(Boolean(followupView));
    const back = panel.querySelector('[data-action="backFromFollowups"]');
    if (back) back.hidden = !followupView;
    const changedRole = changeRoleDraft(panel, roleChat, selectedNpcId);
    if (changedRole) listOnly = false;
    const inspected = readRole(inspector, selectedNpcId);

    if (!listOnly) {
        const rosterChanged = syncRoster(npcSelect, pillsNode, npcs, countFor, pinnedEntry?.id || '');

        const currentNpc = npcs.find(n => n.id === selectedNpcId) || {};
        const aliases = inspected?.aliases ?? currentNpc.aliases ?? [];
        const abilities = inspected?.abilities ?? currentNpc.abilities ?? [];
        const profile = inspected?.profile || {};
        const compactName = panel.querySelector('[data-wb="npcCompactName"]');
        if (compactName) compactName.textContent = currentNpc.name || selectedNpcId || '';
        const compactSub = panel.querySelector('[data-wb="npcCompactSub"]');
        if (compactSub) {
            const pieces = [];
            if (profile.identity && profile.identity!==profile.role) pieces.push(profile.identity);
            if (profile.role) pieces.push(profile.role);
            if (profile.affiliation) pieces.push(profile.affiliation);
            if (profile.selfTitle) pieces.push(`自称「${profile.selfTitle}」`);
            if (profile.status) pieces.push(profile.status);
            if (!pieces.length && profile.health) pieces.push(profile.health);
            if (!pieces.length && profile.appearance) pieces.push(profile.appearance);
            if (!pieces.length && profile.publicTraits) pieces.push(profile.publicTraits);
            if (!pieces.length && profile.privateTraits) pieces.push('已记录私密信息');
            if (aliases.length) pieces.push('别名 ' + aliases.join('、'));
            if (abilities.length) pieces.push('专长 ' + abilities.join('、'));
            compactSub.textContent = pieces.join(' · ');
        }
        renderProfileEditor(panel, profile, inspector.chatId || '', selectedNpcId, { aliases, abilities }, inspected?.continuity || null, inspected?.addressForms || null, Boolean(state.running));
        const loreState=panel.querySelector('[data-wb="loreState"]');
        if (loreState) loreState.textContent='世界书 · '+(({ready:'已核对',waiting:'待加载或复核',missing:'未匹配，下次登场复查',local:'本地核对',partial:'已补部分，待复核'})[profile.loreStatus]||'待核对');
        const locks=panel.querySelector('[data-wb="profileLocks"]');
        if (locks) {
            locks.hidden=true;
            locks.innerHTML='';
        }
        const seedLoreBtn = panel.querySelector('[data-action="seedNpcProfileFromLore"]');
        if (seedLoreBtn) seedLoreBtn.disabled = !state.hasChat || Boolean(state.running) || !selectedNpcId;

        const relListNode = panel.querySelector('[data-wb="npcRelationsList"]');
        if (relListNode) {
            relListNode.innerHTML = roleRelationsHtml(inspector, selectedNpcId, inspected?.relations, state.running);
        }
        const blocked = !state.hasChat || state.running || !selectedNpcId;
        const cmtListNode = panel.querySelector('[data-wb="npcCommitmentsList"]');
        const addPromise = panel.querySelector('[data-action="addCommitment"]');
        if (addPromise) addPromise.disabled = Boolean(blocked);
        if (cmtListNode) cmtListNode.innerHTML = followupHtml(cmtListNode, inspected, inspector, selectedNpcId, blocked);
        const chapListNode = panel.querySelector('[data-wb="npcChaptersList"]');
        if (chapListNode) {
            const chaps = Array.isArray(inspected?.chapters) ? inspected.chapters : [];
            chapListNode.innerHTML = chaps.length
                ? chaps.map(ch => {
                    const srcBadge = ch.source === 'llm'
                        ? (typeof ch.evidenceDigest === 'string' && ch.evidenceDigest.includes(':') ? 'AI 选摘' : '旧摘要 · 待重新凝聚')
                        : '本地凝聚';
                    const rng = Array.isArray(ch.floorRange) ? `#${ch.floorRange[0]}-${ch.floorRange[1]}楼` : '';
                    return `<div class="egm-cmt-row">
                      <div class="egm-cmt-main" style="flex-direction:column;align-items:flex-start;gap:3px;">
                        <div><span class="egm-ta-pill is-accent">${escapeHtml(rng)}</span> <span class="egm-badge">${srcBadge}</span> <strong>${escapeHtml(ch.title || '')}</strong></div>
                        <div style="opacity:.86;">${escapeHtml(ch.summary || '')}</div>
                      </div>
                      <button type="button" class="menu_button egm-btn-sm" data-action="deleteNpcChapter" data-chapter-id="${escapeHtml(ch.id)}" title="删除该阶段结晶（不影响底层原子事实）">×</button>
                    </div>`;
                }).join('')
                : '<div class="egm-hint-text" style="margin:0;">尚无阶段结晶。角色早期可见记忆超过 20 条后，可一键凝聚为个人主观章节。</div>';
        }
        const chapBtn = panel.querySelector('[data-action="consolidateNpcChapters"]');
        if (chapBtn) chapBtn.disabled = !state.hasChat || Boolean(state.running) || !selectedNpcId;

        const addFactDrawer = panel.querySelector('[data-wb="addFactDrawer"]');
        if (addFactDrawer) addFactDrawer.hidden = !addFactOpen || !state.hasChat;

        const insightsNode = panel.querySelector('[data-wb="aliasInsights"]');
        if (insightsNode) {
            const aliasMeta = Array.isArray(inspected?.aliasMeta) ? inspected.aliasMeta : [];
            const contextualMeta = aliasMeta.filter(m => m?.isContextual);
            const aliasCands = Array.isArray(inspected?.aliasCandidates) ? inspected.aliasCandidates : [];
            const parts = [];
            if (contextualMeta.length) {
                const pills = contextualMeta.map(m => {
                    const reason = m.isShared
                        ? `与 ${m.sharedWith.join('、')} 共用，仅同场消歧`
                        : '通用称谓，仅同场消歧，不跨场景捞人';
                    return `<span class="egm-ta-pill is-warn" title="${escapeHtml(reason)}">⚠️ ${escapeHtml(m.alias)}（语境称呼）</span>`;
                }).join('');
                parts.push(`<div class="egm-alias-insight-row">${pills}</div>`);
            }
            if (aliasCands.length) {
                const candChips = aliasCands.map(c => {
                    const conflictNote = c.conflicted ? ' · 有重名冲突' : '';
                    return `<span class="egm-alias-cand-chip"><span>${escapeHtml(c.alias)}（出现 ${c.count} 次${conflictNote}）</span><button type="button" class="egm-pill-btn is-hit" data-action="acceptAliasCandidate" data-alias="${escapeHtml(c.alias)}" ${state.running ? 'disabled' : ''}>✓ 采纳</button><button type="button" class="egm-pill-btn" data-action="rejectAliasCandidate" data-alias="${escapeHtml(c.alias)}" ${state.running ? 'disabled' : ''}>✕ 忽略</button></span>`;
                }).join('');
                parts.push(`<div class="egm-alias-insight-row"><span class="egm-alias-cand-label">实体别名候选（跨场景通用的化名/小名；单向互称请走称呼与关系）：</span>${candChips}</div>`);
            }
            insightsNode.hidden = parts.length === 0;
            insightsNode.innerHTML = parts.join('');
        }

        const mergeRow = panel.querySelector('[data-wb="mergeRow"]');
        const mergeTarget = panel.querySelector('[data-wb="mergeTarget"]');
        const mergeBtn = panel.querySelector('[data-action="mergeNpc"]');
        const otherNpcs = npcs.filter(n => n.id !== selectedNpcId);
        if (mergeRow && mergeTarget) {
            mergeRow.hidden = !state.hasChat || otherNpcs.length === 0;
            if (mergeRow.hidden) {
                mergeTarget.innerHTML = '';
            } else if (rosterChanged || changedRole) {
                const prevTarget = changedRole ? '' : mergeTarget.value;
                mergeTarget.innerHTML = '<option value="">选择目标角色…</option>' +
                    otherNpcs.map(n => `<option value="${escapeHtml(n.id)}" ${n.id === prevTarget ? 'selected' : ''}>${escapeHtml(n.name || n.id)}</option>`).join('');
            }
        }
        if (mergeBtn) mergeBtn.disabled = !state.hasChat || Boolean(state.running) || otherNpcs.length === 0;
    }

    const tierBar = panel.querySelector('[data-wb="roleTierBar"]');
    const tierSum = inspected?.tierSummary || { core: 0, long_term: 0, episodic: 0, transient: 0, compacted: 0 };
    const compactedCount = Number(inspected?.compactedCount ?? tierSum.compacted) || 0;
    if (tierBar && !listOnly) {
        const totalTiered = tierSum.core + tierSum.long_term + tierSum.episodic + tierSum.transient;
        tierBar.hidden = totalTiered === 0;
        if (!tierBar.hidden) {
            const canCompact = totalFacts >= 60 && !state.running;
            tierBar.innerHTML = `<div class="egm-tier-summary">
              <span>层级分布：核心 <b>${tierSum.core}</b> · 长期 <b>${tierSum.long_term}</b> · 阶段 <b>${tierSum.episodic}</b> · 临时 <b>${tierSum.transient}</b>${compactedCount ? ` · 休眠 <b>${compactedCount}</b>` : ''}</span>
              <div class="egm-actions">
                <button type="button" class="menu_button egm-btn-sm" data-action="compactTransient" ${canCompact ? '' : 'disabled'} title="仅将 24 楼以前的老化低价值临时记忆移入可逆休眠（全聊事实满 60 条后可用）">精简旧临时记忆</button>
                ${compactedCount > 0 ? `<button type="button" class="menu_button egm-btn-sm" data-action="restoreAllCompacted" ${state.running ? 'disabled' : ''}>全部恢复 (${compactedCount})</button>` : ''}
              </div>
            </div>`;
        }
    }

    const compactedBtn = panel.querySelector('[data-wb="compactedFilterBtn"]');
    if (compactedBtn) {
        compactedBtn.hidden = compactedCount === 0 && memoryFilter !== 'compacted';
        const cntEl = compactedBtn.querySelector('[data-wb="compactedCount"]');
        if (cntEl) cntEl.textContent = compactedCount > 0 ? ` (${compactedCount})` : '';
    }
    const compactedBar = panel.querySelector('[data-wb="compactedBar"]');
    if (compactedBar) {
        compactedBar.hidden = !(memoryFilter === 'compacted' && compactedCount > 0);
        compactedBar.innerHTML = compactedBar.hidden ? '' : `<div class="egm-compacted-banner">
          <span>当前共有 <b>${compactedCount}</b> 条已精简休眠记忆（原记录完整保留，未参与常规召回）</span>
          <button type="button" class="menu_button egm-btn-sm" data-action="restoreAllCompacted" ${state.running ? 'disabled' : ''}>一键全部恢复</button>
        </div>`;
    }

    const doubtsBox = panel.querySelector('[data-wb="roleOpenDoubts"]');
    const openQuestions = Array.isArray(inspected?.openQuestions) ? inspected.openQuestions : [];
    if (doubtsBox) {
        doubtsBox.hidden = openQuestions.length === 0;
        doubtsBox.innerHTML = doubtsBox.hidden ? '' : `<details class="egm-doubts-fold">
          <summary>${egIcon('search')}当前未解疑问（${openQuestions.length}）</summary>
          <ul class="egm-doubts-list">${openQuestions.map(oq =>
              `<li><span>${escapeHtml(oq.text)}</span><button type="button" class="egm-pill-btn" data-action="matrixFocusRole" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(oq.factId)}" data-short-id="${escapeHtml(oq.shortId || oq.factId)}">#${oq.messageId ?? '?'} 矩阵</button></li>`
          ).join('')}</ul>
        </details>`;
    }

    panel.querySelectorAll('[data-action="setFilter"]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.filter === memoryFilter);
        btn.setAttribute('aria-pressed', String(btn.dataset.filter === memoryFilter));
    });

    const order = memorySortOf(state);
    const sortControl = panel.querySelector('[data-wb="memorySort"]');
    if (sortControl && sortControl.value !== order) sortControl.value = order;
    const leakBox = panel.querySelector('[data-wb="roleLeakAlerts"]');
    const leakAlerts = Array.isArray(inspected?.leakAlerts) ? inspected.leakAlerts : [];
    const autoLeaks = Array.isArray(inspected?.autoLeakCorrections) ? inspected.autoLeakCorrections : [];
    if (leakBox) {
        leakBox.hidden = !leakAlerts.length && !autoLeaks.length;
        const blocks = [];
        if (leakAlerts.length) {
            blocks.push(
                `<div class="egm-leak-alert-head">${egIcon('warning')}<strong>检测到 ${leakAlerts.length} 条疑似越界记忆</strong><span class="egm-hint-text" style="margin:0;">已自动隔离退出召回，请确认是否撤回该角色知情权：</span></div>` +
                leakAlerts.map(a => `<div class="egm-leak-alert-item">
                  <div class="egm-leak-alert-text"><span class="egm-badge egm-fb-leak">第${escapeHtml(String(a.messageId))}楼 · ${escapeHtml(a.shortId)} · 已隔离</span> ${escapeHtml(a.content)}<small>${escapeHtml(a.reason || '')}${a.reviewReason ? `（复核：${escapeHtml(a.reviewReason)}）` : ''}</small></div>
                  <div class="egm-actions">
                    <button type="button" class="menu_button egm-btn-sm egm-btn-danger" data-action="revokeFact" data-fact-id="${escapeHtml(a.factId)}">一键撤回知情权</button>
                    <button type="button" class="menu_button egm-btn-sm" data-action="dismissLeakFlag" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(a.factId)}">误报，恢复召回</button>
                  </div>
                </div>`).join('')
            );
        }
        if (autoLeaks.length) {
            const allLeak = autoLeaks.every(r => !r.kind || r.kind === 'leak');
            const headTitle = allLeak
                ? `已自动纠正 ${autoLeaks.length} 条确认越界授权`
                : `已自动自愈 ${autoLeaks.length} 条记忆问题`;
            const kindLabel = k => (k === 'stale_link' ? '过时替代' : k === 'noise_merge' ? '冗余合并' : '越界撤销');
            blocks.push(
                `<div class="egm-leak-auto-section">
                  <div class="egm-leak-auto-head">${egIcon('info')}<strong>${headTitle}</strong><span class="egm-hint-text" style="margin:0;">如属误判可随时一键还原（不影响人工修改）：</span></div>` +
                  autoLeaks.map(r => `<div class="egm-leak-auto-item">
                    <div class="egm-leak-alert-text"><span class="egm-badge egm-fb-auto-revoked">${escapeHtml(kindLabel(r.kind))} · 第${escapeHtml(String(r.factFloor))}楼 · ${escapeHtml(r.shortId)}${r.cascadedCount > 0 ? ` · 联动 ${r.cascadedCount} 条` : ''}</span> ${escapeHtml(r.content)}<small>${escapeHtml(r.reviewReason || r.reason || '')}</small></div>
                    <div class="egm-actions">
                      <button type="button" class="menu_button egm-btn-sm" data-action="undoAutoLeak" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(r.factId)}">撤销自动纠正</button>
                      <button type="button" class="menu_button egm-btn-sm" data-action="confirmAutoLeak" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(r.factId)}">确认保留</button>
                    </div>
                  </div>`).join('') +
                `</div>`
            );
        }
        leakBox.innerHTML = blocks.join('');
    }
    const rawItems = Array.isArray(inspected?.items) ? inspected.items : [];
    const q = memorySearchQuery.trim().toLowerCase();
    const filterKey = JSON.stringify([q, memoryFilter, order, persona?.id, persona?.name]);
    const sameList = lastList && lastList.items === rawItems && lastList.filterKey === filterKey;
    if (lastList?.filterKey !== filterKey) memoryPage = 0;
    if (!jumpFactId && sameList &&
        lastList.page === memoryPage && lastList.edit === shownRole.edit) return;
    rememberEditor();
    visibleEditor = null;
    if (shownRole.edit && !rawItems.some(item => item.factId === shownRole.editId && editKey(item) === shownRole.edit)) {
        shownRole.edit = '';
        setNotice('这条记忆或所在分支已改变，旧草稿不会写入当前版本。', 'warn');
    }
    const items = sameList ? lastList.sorted : rawItems.filter(item => {
        if (memoryFilter === 'core' && !item.isCore) return false;
        if (memoryFilter === 'secret' && !item.isSecret) return false;
        if (memoryFilter === 'rumor' && !item.distortedContent && !item.conflictRumor && item.sourceType !== 'HEARSAY' && item.sourceType !== 'RUMOR_FALSE') return false;
        if (memoryFilter === 'compacted' && !item.compacted) return false;
        if (!q) return true;
        const haystack = [
            item.content,
            item.distortedContent,
            item.conflictRumor?.distortedContent,
            item.shortId,
            item.factId,
            item.storyTime,
            ...(Array.isArray(item.entities) ? item.entities : []),
            ...(Array.isArray(item.keywords) ? item.keywords : []),
            ...(Array.isArray(item.learnedTriggers) ? item.learnedTriggers : []),
            ...(Array.isArray(item.negativeTriggers) ? item.negativeTriggers : []),
            sourceTypeLabel(item.sourceType, item.sourceNpc, inspector.persona)
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
    }).sort(memoryOrder(order));

    const pages = Math.max(1, Math.ceil(items.length / MEMORY_PAGE_SIZE));
    if (jumpFactId) memoryPage = Math.floor(items.findIndex(item => item.factId === jumpFactId) / MEMORY_PAGE_SIZE);
    memoryPage = Math.max(0, Math.min(memoryPage, pages - 1));
    lastList = { items: rawItems, sorted: items, filterKey, page: memoryPage, edit: shownRole.edit };
    panel.querySelectorAll('[data-wb="memoryPaging"]').forEach(bar => {
        bar.hidden = pages === 1;
        bar.innerHTML = pages === 1 ? '' : `
          <button type="button" class="menu_button egm-btn-sm" data-action="memoryPage" data-step="-1" ${memoryPage === 0 ? 'disabled' : ''}>上一页</button>
          <span aria-live="polite">第 ${memoryPage + 1} / ${pages} 页 · ${items.length} 条</span>
          <button type="button" class="menu_button egm-btn-sm" data-action="memoryPage" data-step="1" ${memoryPage + 1 === pages ? 'disabled' : ''}>下一页</button>`;
    });
    if (!rawItems.length) {
        listNode.innerHTML = '<div class="egm-empty">'+escapeHtml(inspected?.emptyReason || '暂无已核实的角色记忆。')+'</div>';
        return;
    }
    if (!items.length) {
        listNode.innerHTML = '<div class="egm-empty">没有符合当前搜索或筛选条件的记忆。</div>';
        return;
    }

    const start = memoryPage * MEMORY_PAGE_SIZE;
    const pageItems = items.slice(start, start + MEMORY_PAGE_SIZE);
    const tierLabels = { core: '核心', long_term: '长期', episodic: '阶段', transient: '临时' };
    let editItem;
    const markup = pageItems.map(item => {
        const shortId = item.shortId || item.factId;
        const repair=item.repairSource;
        const range=repair?.floorRange;
        const repairLabel=repair?(repair.approximate&&Array.isArray(range)?'总结补缺 · 来源第 '+range[0]+'–'+range[1]+' 楼（获知时间为保守估计）':repair.sourceKind==='summary'?'总结补缺':'原文补缺'):'';
        const isDistorted = Boolean(item.distortedContent);
        const displayText = item.status==='forgotten' ? '此条已忘却，可在矩阵回看此前版本。' : item.distortedContent || item.content || '';
        const conflict = item.conflictRumor;
        // The source chip and the local/conflicting account are already labelled.
        const showState = ['historical','revoked','invalid','forgotten'].includes(item.status) ||
            (item.status === 'partial' && !isDistorted) || (item.status === 'disputed' && !conflict);
        const tierBadgeHtml = (item.manualTier || item.memoryTier === 'long_term') && !item.isCore
            ? `<span class="egm-badge egm-tier-badge" data-tier="${escapeHtml(item.memoryTier || 'episodic')}">${item.manualTier ? '层级·' : ''}${escapeHtml(tierLabels[item.memoryTier] || '阶段')}</span>`
            : '';
        const arc = item.epistemicArc;
        const evoHtml = arc && (arc.priorMisconceptions?.length || arc.basisClues?.length)
            ? `<details class="egm-evo-chain"><summary>${escapeHtml(arc.promptNote || ('认知演变 · ' + (arc.shiftReason || '多阶段变化')))}</summary>
                ${Array.isArray(arc.stages) && arc.stages.length ? `<ol class="egm-evo-stages">${arc.stages.map(st => `<li><b>#${st.floor}</b> [${escapeHtml(sourceTypeLabel(st.sourceType, st.sourceNpc, inspector.persona))}] ${escapeHtml(st.text || '')}</li>`).join('')}</ol>` : ''}
                ${arc.shiftReason ? `<div class="egm-source-extra">${escapeHtml(arc.shiftReason)}</div>` : ''}
              </details>`
            : '';
        const fbBadges = [];
        if (item.hitCount > 0) fbBadges.push(`<span class="egm-badge egm-fb-hit" title="AI 裁判正向命中强化">命中 ×${item.hitCount}</span>`);
        if (item.noiseCount > 0) fbBadges.push(`<span class="egm-badge egm-fb-noise" title="AI 裁判冗余降权计数">噪声 ×${item.noiseCount}</span>`);
        if (item.staleCount > 0) fbBadges.push(`<span class="egm-badge egm-fb-stale" title="AI 裁判判定过时降沉">过时 ×${item.staleCount}</span>`);
        if (item.leakFlag && (!item.leakFlag.status || item.leakFlag.status === 'quarantined')) {
            const tip = `${item.leakFlag.reason || '裁判标记越界知识'}${item.leakFlag.reviewReason ? `（${item.leakFlag.reviewReason}）` : ''}`;
            fbBadges.push(`<span class="egm-badge egm-fb-leak" title="${escapeHtml(tip)}">越界已隔离</span>`);
        }
        if (Array.isArray(item.learnedTriggers) && item.learnedTriggers.length) {
            fbBadges.push(`<span class="egm-badge egm-fb-trigger" title="AI 裁判学习的精准触发词">触发词：${escapeHtml(item.learnedTriggers.slice(0, 4).join('、'))}${item.learnedTriggers.length > 4 ? '…' : ''}</span>`);
        }
        if (Array.isArray(item.negativeTriggers) && item.negativeTriggers.length) {
            fbBadges.push(`<span class="egm-badge egm-fb-avoid" title="命中这些语境词时温和降权">避雷：${escapeHtml(item.negativeTriggers.slice(0, 3).join('、'))}${item.negativeTriggers.length > 3 ? '…' : ''}</span>`);
        }
        const feedbackRowHtml = fbBadges.length
            ? `<div class="egm-feedback-row">${fbBadges.join('')}<button type="button" class="egm-pill-btn egm-fb-reset" data-action="clearEdgeFeedback" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(item.factId)}" title="清空此记忆的 AI 裁判反馈权重与学习词">重置反馈</button></div>`
            : '';
        const isEditing = shownRole.editId === item.factId && shownRole.edit === editKey(item);
        if (isEditing) editItem = item;
        return `<article class="egm-memory-card ${isEditing ? 'is-editing' : ''}${item.isCore ? ' is-core' : ''}" data-memory-kind="${memoryKind(item)}" data-fact-card="${escapeHtml(item.factId)}">
          <div class="egm-memory-main">
            ${isEditing ? `<div class="egm-inline-edit-box" role="group" tabindex="-1" aria-label="编辑记忆">
              <div class="egm-profile-head">
                <strong class="egm-section-title">编辑记忆</strong>
                <span class="egm-source-extra">第 ${escapeHtml(item.messageId)} 楼 · ${escapeHtml(shortId)}</span>
                <button type="button" class="egm-pill-btn" data-action="collapseEditFact" title="收起并保留本次草稿" aria-label="收起并保留本次草稿">${egIcon('close')}</button>
              </div>
              <label class="egm-meta-field">
                <span>客观事实正文（修改会影响所有知情角色）</span>
                <textarea class="text_pole" rows="2" data-edit-field="content">${escapeHtml(item.content || '')}</textarea>
              </label>
              <label class="egm-meta-field">
                <span>${escapeHtml(selectedNpcId)} 的局部或失真版本（留空同上）</span>
                <textarea rows="2" class="text_pole" data-edit-field="distortedContent" placeholder="留空表示无失真">${escapeHtml(item.distortedContent || '')}</textarea>
              </label>
              <label class="egm-meta-field">
                <span>多跳实体词（逗号分隔，用于图谱关联跳转）</span>
                <input type="text" class="text_pole" data-edit-field="entities" value="${escapeHtml((item.entities || []).join('，'))}" placeholder="如：码头，青铜钥匙">
              </label>
              <label class="egm-meta-field">
                <span>检索关键词（逗号分隔，提升召回命中）</span>
                <input type="text" class="text_pole" data-edit-field="keywords" value="${escapeHtml((item.keywords || []).join('，'))}" placeholder="如：暗格，约定">
              </label>
              <label class="egm-meta-field">
                <span>记忆层级（长期可防自动精简，且不占 4 条置顶核心名额）</span>
                <select class="text_pole" data-edit-field="memoryTier">
                  <option value="auto">自动分层（当前：${escapeHtml(tierLabels[item.memoryTier] || '阶段')}）</option>
                  <option value="core">核心记忆（常驻置顶）</option>
                  <option value="long_term">长期记忆（重要经历，防精简）</option>
                  <option value="episodic">阶段记忆（常规召回）</option>
                  <option value="transient">临时记忆（老化后可自动休眠）</option>
                </select>
              </label>
              <div class="egm-actions" style="justify-content:space-between;">
                <label class="egm-checkbox-inline"><input type="checkbox" data-edit-field="isSecret" ${item.isSecret ? 'checked' : ''}> 秘密</label>
                <div class="egm-actions">
                  <button class="menu_button egm-btn-sm" type="button" data-action="cancelEditFact">取消</button>
                  <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="saveEditFact" data-fact-id="${escapeHtml(item.factId)}" data-source-type="${escapeHtml(item.sourceType || 'ACTOR')}">保存修改</button>
                </div>
              </div>
            </div>` : `
            ${memoryCardHead(item, inspector.persona)}
            ${repairLabel ? `<div class="egm-source-extra">${escapeHtml(repairLabel)}</div>` : ''}
            ${item.compacted ? `<div class="egm-feedback-row"><span class="egm-badge egm-fb-stale" title="${escapeHtml(item.compacted.reason || '已退出常规召回')}">已精简休眠 · 退出常规召回</span><button type="button" class="egm-pill-btn" data-action="restoreCompactedFact" data-fact-id="${escapeHtml(item.factId)}" title="恢复此记忆回到常规召回">恢复常规召回</button></div>` : ''}
            ${tierBadgeHtml}${showState ? `<span class="egm-badge egm-memory-state">${escapeHtml(matrixStatusLabel(item.status))}${['invalid','forgotten'].includes(item.status)?' · 不再召回':''}</span>` : ''}
            <div class="egm-memory-text">${escapeHtml(displayText)}</div>
            ${evoHtml}
            ${feedbackRowHtml}
            ${isDistorted ? `<div class="egm-rumor-box"><span class="egm-badge egm-badge-distorted">失真传闻</span> 该角色记住的是局部或失真版本</div>` : ''}
            ${conflict ? `<div class="egm-rumor-box egm-conflict-rumor"><span class="egm-badge egm-badge-conflict">冲突传言存疑</span> 来自 ${escapeHtml(personLabel(conflict.sourceNpc, inspector.persona) || '他人')}：${escapeHtml(conflict.distortedContent || '')}</div>` : ''}`}
          </div>
          ${isEditing ? '' : `<div class="egm-memory-actions">
            <button class="menu_button egm-btn-sm egm-btn-core${item.isCore ? ' is-active' : ''}" type="button" data-action="toggleFactCore" data-fact-id="${escapeHtml(item.factId)}" data-is-core="${item.isCore ? '1' : '0'}" aria-pressed="${item.isCore ? 'true' : 'false'}" title="标为核心记忆：相关角色在场时常驻提示词顶部">${egIcon('star')}${item.isCore ? '核心' : '置顶'}</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="matrixFocusRole" data-npc-id="${escapeHtml(selectedNpcId)}" data-fact-id="${escapeHtml(item.factId)}" data-short-id="${escapeHtml(shortId)}">${egIcon('grid')}矩阵</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="editFact" data-fact-id="${escapeHtml(item.factId)}">${egIcon('edit')}编辑</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="revokeFact" data-fact-id="${escapeHtml(item.factId)}" aria-label="撤销知情" title="撤销该角色的知情">${egIcon('hide')}撤知情</button>
            <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteFact" data-fact-id="${escapeHtml(item.factId)}">${egIcon('trash')}删除</button>
          </div>`}
        </article>`;
    });
    updateMemoryCards(listNode, pageItems, markup);
    if (editItem) {
        const box = listNode.querySelector('.egm-inline-edit-box');
        const values = shownRole.edits.get(shownRole.edit) || editItem;
        box.querySelector('[data-edit-field="content"]').value = values.content || '';
        box.querySelector('[data-edit-field="distortedContent"]').value = values.distortedContent || '';
        const entEl = box.querySelector('[data-edit-field="entities"]');
        if (entEl) entEl.value = Array.isArray(values.entities) ? values.entities.join('，') : (values.entities || '');
        const kwEl = box.querySelector('[data-edit-field="keywords"]');
        if (kwEl) kwEl.value = Array.isArray(values.keywords) ? values.keywords.join('，') : (values.keywords || '');
        const tierEl = box.querySelector('[data-edit-field="memoryTier"]');
        if (tierEl) tierEl.value = values.memoryTier || values.manualTier || 'auto';
        box.querySelector('[data-edit-field="isSecret"]').checked = Boolean(values.isSecret);
        visibleEditor = { role: shownRole, key: shownRole.edit, box };
    }
}

function triggerJsonDownload(filename, jsonText) {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename || 'epistemic-graph-backup.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function saveNpcMetaFromPanel({ silent = false } = {}) {
    if (!selectedNpcId) return false;
    if (!actions?.saveNpcMeta) throw new Error('当前版本暂不支持保存角色信息');
    const panel = root();
    const aliases = [...new Set(parseTagList(panel?.querySelector('[data-wb="aliases"]')?.value))];
    const abilities = [...new Set(parseTagList(panel?.querySelector('[data-wb="abilities"]')?.value))];
    const key = `${roleChat}|${selectedNpcId}|${aliases.join('\u0001')}|${abilities.join('\u0001')}`;
    if (pendingMetaSave?.key === key) {
        const res = await pendingMetaSave.promise;
        return res !== false;
    }
    const inspected = actions?.inspectNpc?.(selectedNpcId);
    const prevKey = `${roleChat}|${selectedNpcId}|${(inspected?.aliases || []).join('\u0001')}|${(inspected?.abilities || []).join('\u0001')}`;
    if (inspected && prevKey === key) {
        if (!silent) setNotice('✓ 已保存角色信息', 'ok');
        return true;
    }
    const promise = actions.saveNpcMeta(selectedNpcId, { aliases, abilities });
    pendingMetaSave = { key, promise };
    try {
        const res = await promise;
        const ok = res !== false;
        if (ok) {
            const card = panel?.querySelector('[data-wb="npcProfileCard"]');
            const editor = card && profileEditors.get(card);
            const draft = editor?.drafts?.get(editor.key);
            if (draft?.meta) {
                delete draft.meta;
                if (!Object.keys(draft.patch || {}).length) editor.drafts.delete(editor.key);
            }
            if (!silent) setNotice('✓ 已保存角色信息', 'ok');
        } else if (!silent) {
            setNotice('角色信息未保存，请检查当前楼层和记忆任务。', 'warn');
        }
        return ok;
    } finally {
        if (pendingMetaSave?.promise === promise) pendingMetaSave = null;
    }
}

async function saveSettingsFromPanel(sourceEl = null) {
    const panel = root();
    if (!panel || !actions?.saveConfig || sourceEl?.disabled) return;
    const field=sourceEl?.dataset?.configField;
    if (field==='vectorTimeoutMs' || field==='vectorWaitMode') {
        if (field==='vectorWaitMode') {
            await actions.saveConfig({ vectorWaitMode: sourceEl.value });
        } else {
            const sec = Number(sourceEl.value);
            const value = Math.max(80, Math.min(10000, Math.round((Number.isFinite(sec) && sec > 0 ? sec : 3) * 1000)));
            sourceEl.value = msToSecondsInput(value, 3000);
            await actions.saveConfig({ vectorTimeoutMs: value });
        }
        setNotice('✓ 已保存召回等待设置','ok');
        return;
    }
    const speakerMode = panel.querySelector('[data-config-field="speakerMode"]')?.value || 'follow';
    const activeSpeaker = String(panel.querySelector('[data-config-field="activeSpeaker"]')?.value || '').trim();
    const isolationMode = panel.querySelector('[data-config-field="isolationMode"]')?.value || 'strict';
    const recentWindowInput = panel.querySelector('[data-config-field="recentWindowSize"]');
    const topKInput = panel.querySelector('[data-config-field="topK"]');
    const maxPromptCharsInput = panel.querySelector('[data-config-field="maxPromptChars"]');
    const recentWindowSize = Math.min(64, Math.max(2, Math.round(Number(recentWindowInput?.value) || 16)));
    const topK = Math.min(24, Math.max(1, Math.round(Number(topKInput?.value) || 8)));
    const maxPromptChars = Math.min(32000, Math.max(400, Math.round(Number(maxPromptCharsInput?.value) || 3200)));
    if (recentWindowInput) recentWindowInput.value = String(recentWindowSize);
    if (topKInput) topKInput.value = String(topK);
    if (maxPromptCharsInput) maxPromptCharsInput.value = String(maxPromptChars);
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    const maskAbsentHistory = Boolean(panel.querySelector('[data-config-field="maskAbsentHistory"]')?.checked);
    const mergeAbsentPlaceholders = Boolean(panel.querySelector('[data-config-field="mergeAbsentPlaceholders"]')?.checked);
    const hideUnresolvedLedger = Boolean(panel.querySelector('[data-config-field="hideUnresolvedLedger"]')?.checked);
    const autoHideCoveredFloors = Boolean(panel.querySelector('[data-config-field="autoHideCoveredFloors"]')?.checked);
    const showHaroFab = Boolean(panel.querySelector('[data-config-field="showHaroFab"]')?.checked);
    const autoHideFabWithTransam = Boolean(panel.querySelector('[data-config-field="autoHideFabWithTransam"]')?.checked);
    const skipRefusedSources = Boolean(panel.querySelector('[data-config-field="skipRefusedSources"]')?.checked);
    const autoJudgeRecallEl = panel.querySelector('[data-config-field="autoJudgeRecall"]');
    const autoJudgeModeEl = panel.querySelector('[data-config-field="autoJudgeMode"]');
    const autoApplyJudgeFeedbackEl = panel.querySelector('[data-config-field="autoApplyJudgeFeedback"]');
    const realtimeBuildModeEl = panel.querySelector('[data-config-field="realtimeBuildMode"]');

    const patch = {
        speakerMode,
        activeSpeaker,
        isolationMode,
        recentWindowSize,
        topK,
        maxPromptChars,
        maskAbsentHistory,
        mergeAbsentPlaceholders,
        hideUnresolvedLedger,
        transamWindowOwner: panel.querySelector('[data-config-field="transamWindowOwner"]')?.value || 'auto',
        analysisAccess: panel.querySelector('[data-config-field="analysisAccess"]')?.value || 'public',
        transamArchivePolicy: panel.querySelector('[data-config-field="transamArchivePolicy"]')?.value || 'compatible',
        ...(panel.querySelector('[data-config-field="coexistApiRefine"]')
            ? { coexistApiRefine: Boolean(panel.querySelector('[data-config-field="coexistApiRefine"]').checked) }
            : {}),
        autoHideCoveredFloors,
        showHaroFab,
        autoHideFabWithTransam,
        skipRefusedSources,
        ...(autoJudgeRecallEl ? { autoJudgeRecall: Boolean(autoJudgeRecallEl.checked) } : {}),
        ...(autoJudgeModeEl ? { autoJudgeMode: autoJudgeModeEl.value === 'smart' ? 'smart' : 'always' } : {}),
        ...(autoApplyJudgeFeedbackEl ? { autoApplyJudgeFeedback: Boolean(autoApplyJudgeFeedbackEl.checked) } : {}),
        ...(realtimeBuildModeEl ? { realtimeBuildMode: realtimeBuildModeEl.value || 'hybrid' } : {})
    };
    const backfillBatchEl = panel.querySelector('[data-config-field="backfillBatchTokens"]');
    if (backfillBatchEl) {
        const rawBatch = Number(backfillBatchEl.value);
        const steppingDownFromMin = sourceEl === backfillBatchEl && Number.isFinite(rawBatch) && rawBatch > 0 && rawBatch < 1500 &&
            Number(actions.getState?.()?.settings?.backfillBatchTokens) === 1500;
        const backfillBatchTokens = !steppingDownFromMin && Number.isFinite(rawBatch) && rawBatch > 0
            ? Math.min(200000, Math.max(1500, Math.round(rawBatch)))
            : 0;
        backfillBatchEl.value = String(backfillBatchTokens);
        patch.backfillBatchTokens = backfillBatchTokens;
    }
    const includeTagsEl = (sourceEl && typeof sourceEl.matches === 'function' && sourceEl.matches('[data-config-field="includeTags"]'))
        ? sourceEl
        : panel.querySelector('[data-config-field="includeTags"]');
    if (includeTagsEl) patch.includeTags = String(includeTagsEl.value || '');
    const includeRegexEl = panel.querySelector('[data-config-field="includeRegex"]');
    if (includeRegexEl) patch.includeRegex = String(includeRegexEl.value || '');
    const excludeTagsEl = (sourceEl && typeof sourceEl.matches === 'function' && sourceEl.matches('[data-config-field="excludeTags"]'))
        ? sourceEl
        : panel.querySelector('[data-config-field="excludeTags"]');
    if (excludeTagsEl) patch.excludeTags = String(excludeTagsEl.value || '');
    const excludeRegexEl = panel.querySelector('[data-config-field="excludeRegex"]');
    if (excludeRegexEl) patch.excludeRegex = String(excludeRegexEl.value || '');
    const rv2Keys = ['queryExpansion', 'mmr', 'strength', 'salience', 'episodes', 'episodeHeaders', 'theoryOfMind', 'reunionAnchor', 'rrfFusion'];
    const rv2Patch = {};
    let hasRv2El = false;
    for (const k of rv2Keys) {
        const el = panel.querySelector(`[data-config-field="recallV2.${k}"]`);
        if (el) { rv2Patch[k] = Boolean(el.checked); hasRv2El = true; }
    }
    if (hasRv2El) patch.recallV2 = rv2Patch;
    const ncEnabledEl = panel.querySelector('[data-config-field="ncEnabled"]');
    const ncWriteModeEl = panel.querySelector('[data-config-field="ncWriteMode"]');
    const ncKeepEl = panel.querySelector('[data-config-field="ncKeepRecentRawFloors"]');
    const ncMaxCountEl = panel.querySelector('[data-config-field="ncRecallMaxCount"]');
    const ncMaxCharsEl = panel.querySelector('[data-config-field="ncRecallMaxChars"]');
    const ncTargetMinEl = panel.querySelector('[data-config-field="ncTargetMinChars"]');
    const ncAutoRetryEl = panel.querySelector('[data-config-field="ncAutoRetryMissing"]');
    if (ncEnabledEl || ncWriteModeEl || ncKeepEl || ncMaxCountEl || ncMaxCharsEl || ncTargetMinEl || ncAutoRetryEl) {
        const clampNcInt = (el, min, max, fallback) => {
            const raw = String(el?.value ?? '').trim();
            const n = raw === '' ? NaN : Number(raw);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
        };
        const ncEnabled = ncEnabledEl ? Boolean(ncEnabledEl.checked) : true;
        const ncWriteMode = ncWriteModeEl?.value === 'relay' ? 'relay' : 'combined';
        const ncKeepRecentRawFloors = clampNcInt(ncKeepEl, 2, 50, 5);
        const ncRecallMaxCount = clampNcInt(ncMaxCountEl, 1, 20, 6);
        const ncRecallMaxChars = clampNcInt(ncMaxCharsEl, 1500, 40000, 16000);
        const ncTargetMinChars = clampNcInt(ncTargetMinEl, 200, 1500, 500);
        const ncAutoRetryMissing = ncAutoRetryEl ? Boolean(ncAutoRetryEl.checked) : true;
        if (ncKeepEl) ncKeepEl.value = String(ncKeepRecentRawFloors);
        if (ncMaxCountEl) ncMaxCountEl.value = String(ncRecallMaxCount);
        if (ncMaxCharsEl) ncMaxCharsEl.value = String(ncRecallMaxChars);
        if (ncTargetMinEl) ncTargetMinEl.value = String(ncTargetMinChars);
        for (const key of ['ncWriteMode', 'ncKeepRecentRawFloors', 'ncRecallMaxCount', 'ncRecallMaxChars', 'ncTargetMinChars', 'ncAutoRetryMissing']) {
            const row = panel.querySelector(`[data-config="${key}"]`);
            if (row) row.hidden = !ncEnabled;
        }
        patch.nativeChronicle = {
            enabled: ncEnabled,
            writeMode: ncWriteMode,
            keepRecentRawFloors: ncKeepRecentRawFloors,
            recallMaxCount: ncRecallMaxCount,
            recallMaxChars: ncRecallMaxChars,
            targetMinChars: ncTargetMinChars,
            autoRetryMissing: ncAutoRetryMissing
        };
    }
    const llmRerankEl = panel.querySelector('[data-config-field="llmRerank"]');
    if (llmRerankEl) {
        patch.llmRerank = Boolean(llmRerankEl.checked);
        for (const key of ['llmRerankSmart', 'llmRerankTimeoutMs', 'llmRerankMinScore']) {
            const row = panel.querySelector(`[data-config="${key}"]`);
            if (row) row.hidden = !llmRerankEl.checked;
        }
    }
    const smart = panel.querySelector('[data-config-field="llmRerankSmart"]');
    if (smart) patch.llmRerankSmart = smart.checked;
    const timeout = panel.querySelector('[data-config-field="llmRerankTimeoutMs"]');
    if (timeout) {
        const rawVal = String(timeout.value ?? '').trim();
        const sec = rawVal === '' ? NaN : Number(rawVal);
        const ms = Number.isFinite(sec) && sec > 0 ? Math.max(200, Math.min(120000, Math.round(sec * 1000))) : 5000;
        timeout.value = msToSecondsInput(ms, 5000);
        patch.llmRerankTimeoutMs = ms;
    }
    const llmMinScoreEl = panel.querySelector('[data-config-field="llmRerankMinScore"]');
    if (llmMinScoreEl) {
        const rawMin = String(llmMinScoreEl.value ?? '').trim();
        const minNum = rawMin === '' ? NaN : Number(rawMin);
        const normalizedMin = Number.isFinite(minNum) && minNum > 0
            ? Math.min(3, Math.max(0.1, Math.round(minNum * 10) / 10))
            : 1.5;
        llmMinScoreEl.value = String(normalizedMin);
        patch.llmRerankMinScore = normalizedMin;
    }
    const autoCommit = panel.querySelector('[data-config-field="autoCommitments"]');
    if (!sourceEl && autoCommit) patch.autoCommitments = autoCommit.checked;
    if (sourceEl?.dataset?.configField === 'autoCommitments') patch.autoCommitments = Boolean(sourceEl.checked);
    const guardBox = panel.querySelector('[data-config-field="consistencyGuard"]');
    if (!sourceEl && guardBox) patch.consistencyGuard = guardBox.checked;
    if (sourceEl?.dataset?.configField === 'consistencyGuard') patch.consistencyGuard = Boolean(sourceEl.checked);
    const delayInput = panel.querySelector('[data-config-field="commitmentCooldown"]');
    if (delayInput && (sourceEl === delayInput || (!sourceEl && autoCommit?.checked))) {
        const value = delayInput.value.trim();
        patch.commitmentCooldown = /^\d+$/.test(value) ? Math.min(100, Number(value)) : 5;
        delayInput.value = String(patch.commitmentCooldown);
    }

    // Do not save a hidden, stale fallback when the user edits another field.
    for (const key of ['transamWindowOwner', 'recentWindowSize', 'autoHideCoveredFloors']) {
        const el = panel.querySelector(`[data-config-field="${key}"]`);
        if (sourceEl ? sourceEl.dataset?.configField !== key : !(el && !el.disabled)) delete patch[key];
    }
    await actions.saveConfig(patch);
    setNotice(sourceEl ? '✓ 已自动保存' : '已保存常用设置', 'ok');
}

// A preview belongs to one dialog, chat, graph revision and set of extraction rules.
// Replacing the entry also invalidates outstanding reads, even after switching back.
const backfillPreviews = new WeakMap();

function backfillPreviewKey(state) {
    const s = state.settings || {};
    const i = state.inspector || {};
    return JSON.stringify([
        i.chatId, state.chatName, state.backfillRevision, i.coveredFloorCount, i.eventCount,
        i.pluginHiddenCount, i.totalHiddenCount, i.transam?.book, state.mode,
        s.includeTags, s.excludeTags, s.includeRegex, s.excludeRegex, s.skipRefusedSources, s.transamArchivePolicy
    ]);
}

function syncBackfillPreview(panel, state, clear = false) {
    const wrap = panel.querySelector('[data-state="backfillPreview"]');
    const button = panel.querySelector('[data-action="previewBackfill"]');
    const plan = panel.querySelector('[data-state="backfillPlan"]');
    if (!wrap || !button || !plan) return;
    const mode = panel.querySelector('[name="egm-mode"]:checked')?.value || state.mode;
    wrap.hidden = mode === 'book';
    const unavailable = wrap.hidden || !state.hasChat || state.running || state.inspector?.transam?.busy || !actions?.previewBackfill;
    const request = backfillPreviews.get(panel);
    if (request && (clear || unavailable || request.key !== backfillPreviewKey(state))) {
        backfillPreviews.delete(panel);
        plan.textContent = '';
        plan.hidden = true;
    }
    button.disabled = Boolean(unavailable || backfillPreviews.get(panel)?.busy);
}

const replyFloorStatuses = [
    ['completedFloors', '已完整处理', 'ok'], ['noFactsFloors', '无新增事实', 'muted'],
    ['partialFloors', '提取不完整', 'warn'], ['unbuiltFloors', '未建图', 'danger']
];

function hasReplyFloorStatuses(data) {
    return replyFloorStatuses.every(([key]) => Array.isArray(data?.[key]));
}

function floorStatusHtml(label, count, tone) {
    return `<span class="egm-floor-status is-${count ? tone : 'muted'}">${label} ${count} 楼</span>`;
}

function formatBackfillPlan(plan, html = false) {
    const text = html ? escapeHtml : String;
    const lines = [
        text(`共 ${plan.totalFloors} 楼 · 待补 ${plan.plannedFloors.length} 楼 · 已核验 ${plan.coveredFloors.length} 楼`),
        text(`归档补缺 ${plan.archiveUnits} 条` + (plan.staleFloors?.length ? ` · 将清理失效记录 ${plan.staleFloors.length} 楼` : ''))
    ];
    const addFloors = (floors, label, tone) => {
        const ids = [...new Set(floors || [])].sort((a, b) => a - b);
        const ranges = [];
        for (let i = 0; i < ids.length; i++) {
            const first = ids[i];
            while (ids[i + 1] === ids[i] + 1) i++;
            ranges.push(first === ids[i] ? `#${first}` : `#${first}–#${ids[i]}`);
        }
        const title = html && tone ? floorStatusHtml(label, ids.length, tone) : `${label} ${ids.length} 楼`;
        lines.push(title + (ranges.length ? ' · ' + text(ranges.join('、')) : ''));
    };
    if (hasReplyFloorStatuses(plan)) {
        for (const [key, label, tone] of replyFloorStatuses) addFloors(plan[key], label, tone);
        if (plan.profileOnlyFloors?.length) addFloors(plan.profileOnlyFloors, '档案事实已核对 · 保留原文', 'muted');
        if (plan.worldOnlyFloors?.length) addFloors(plan.worldOnlyFloors, '仅公共状态', 'muted');
        // Legacy coverage also includes user messages verified together with their replies.
        const verifiedReplies = new Set([...plan.completedFloors, ...plan.noFactsFloors, ...(plan.worldOnlyFloors || []), ...(plan.profileOnlyFloors || [])]);
        const paired = plan.coveredFloors.filter(floor => !verifiedReplies.has(floor));
        if (paired.length) addFloors(paired, '随回复核验的用户输入');
    } else {
        addFloors(plan.plannedFloors, '计划补缺');
        if (plan.coveredFloors.length) addFloors(plan.coveredFloors, '已覆盖，跳过');
    }
    for (const [key, label] of [
        ['userFloors', '用户输入，不单独回填'],
        ['pendingFloors', '实时提取中或排队中'], ['hiddenFloors', '隐藏且无法核验'],
        ['unclosedPlanFloors', '计划未闭合 · 请选楼预览'], ['confirmedBodyFloors', '候选正文已补提 · 保留原楼'],
        ['emptyFloors', '无有效正文'], ['staleFloors', '来源失效，回填时将清理旧记录']
    ]) {
        if (plan[key]?.length) addFloors(plan[key], label);
    }
    return lines.join('\n');
}

async function previewBackfill(panel) {
    const state = actions.getState();
    syncBackfillPreview(panel, state);
    if (panel.querySelector('[data-action="previewBackfill"]').disabled) return;
    const request = { key: backfillPreviewKey(state), busy: true };
    backfillPreviews.set(panel, request);
    syncBackfillPreview(panel, state);
    const plan = panel.querySelector('[data-state="backfillPlan"]');
    plan.hidden = false;
    plan.scrollTop = 0;
    plan.textContent = '正在核对楼层…';
    let text, html = false;
    try {
        const result = await actions.previewBackfill();
        html = hasReplyFloorStatuses(result) && 'innerHTML' in plan;
        text = formatBackfillPlan(result, html);
    } catch (error) {
        html = false;
        text = '预览失败，' + (error?.message || String(error));
    }
    if (root() !== panel || backfillPreviews.get(panel) !== request) return;
    request.busy = false;
    syncBackfillPreview(panel, actions.getState());
    if (backfillPreviews.get(panel) !== request) return;
    if (html) plan.innerHTML = text;
    else plan.textContent = text;
}

const confirmedPreviewActions=new WeakMap();
function updateFloorPreviewDom(panel, res = {}) {
    if (!panel) return;
    const rawEl = panel.querySelector('[data-preview="raw"]');
    const textEl = panel.querySelector('[data-preview="text"]');
    const reasonEl = panel.querySelector('[data-preview="reasonBox"]');
    const badgeEl = panel.querySelector('[data-preview="statusBadge"]');
    const failed = !res.ok || ['invalid_rule', 'missing_floor'].includes(res.status);
    const skipped = ['unclosed_plan','include_miss', 'excluded_empty', 'include_empty', 'empty_after_default_strip', 'compact_only'].includes(res.status);

    if (rawEl) rawEl.value = res.raw ?? '';
    const recover=panel.querySelector('[data-action="recoverPreview"]');
    if (recover) {
        recover.hidden=!res.recover;
        recover.style.display=res.recover?'':'none';
        if (res.recover) confirmedPreviewActions.set(recover,{...res, floor:panel.querySelector('[data-preview-field="floor"]')?.value});
        else confirmedPreviewActions.delete(recover);
    }
    const label = panel.querySelector('[data-preview="textLabel"]');
    if (label) label.textContent = res.confirmed ? '已补提的正文' : res.candidate ? '候选正文（待确认）' : '实际输入 (text)';
    if (textEl) textEl.value = res.candidate || res.text || '';

    if (badgeEl) {
        badgeEl.style.display = '';
        if (failed) {
            badgeEl.className = 'egm-badge egm-badge-distorted';
            badgeEl.textContent = res.status === 'missing_floor' ? '楼层不存在' : '规则错误';
        } else if (res.confirmed) {
            badgeEl.className='egm-badge egm-badge-matched';
            badgeEl.textContent='候选正文已补提';
        } else if (skipped) {
            badgeEl.className = 'egm-badge egm-badge-conflict';
            badgeEl.textContent = res.candidate ? '候选正文 · 尚未使用' : res.status === 'compact_only' ? '原文缺失' : '本楼将跳过';
        } else if (res.status === 'matched' || res.status === 'opening') {
            badgeEl.className = 'egm-badge egm-badge-matched';
            badgeEl.textContent = res.status === 'opening' ? '开场白 · 已提取' : '已匹配提取';
        } else if (res.status === 'user_preserved') {
            badgeEl.className = 'egm-badge';
            badgeEl.textContent = '用户输入 · 不单独回填';
        } else {
            badgeEl.className = 'egm-badge';
            badgeEl.textContent = '系统/默认保留';
        }
    }

    if (reasonEl) {
        reasonEl.style.display = '';
        const reasonText = res.reason || (res.ok ? '处理成功' : '处理失败');
        const errorSuffix = Array.isArray(res.errors) && res.errors.length ? `\n${res.errors.join('\n')}` : '';
        reasonEl.textContent = reasonText + errorSuffix + (res.candidate && !res.confirmed?' 下方为候选正文，核对无误后可单独补提。':'');

        reasonEl.style.color = failed ? 'var(--egm-danger)' : skipped ? 'var(--egm-warn)' : 'var(--egm-ok)';
    }
}

async function saveApisFromPanel(noticeText = '✓ 接口设置已保存', onlyKind = null) {
    const kinds = onlyKind ? [onlyKind] : apiKinds;
    const payload = Object.fromEntries(kinds.map(kind => [kind, draft(kind)]));
    await actions.saveApis({ ...payload, onlyKind });
    if (onlyKind) {
        apiDirty[onlyKind] = false;
        const section = root()?.querySelector(`[data-api="${onlyKind}"]`);
        importedApiBindings.delete(section);
        section?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        section?.querySelectorAll('[data-field="vaultPassphrase"]').forEach(input => { input.value = ''; });
        section?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    } else {
        for (const kind of apiKinds) apiDirty[kind] = false;
        root()?.querySelectorAll('[data-api]').forEach(section => importedApiBindings.delete(section));
        root()?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
        root()?.querySelectorAll('[data-field="vaultPassphrase"]').forEach(input => { input.value = ''; });
        root()?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
    }
    setNotice(noticeText, 'ok');
}

const beliefLabels = {knows:'认为对方知道',unaware:'以为对方不知道',pretending:'怀疑对方装作不知',unsure:'拿不准',clear:'清除此判断'};

function beliefPanel(npcId,factId,asOf,state,keys,item) {
    const targets = state.inspector.npcs.filter(n=>n.id!==npcId);
    if (!targets.length || !actions.beliefsFor) return '';
    const beliefs = actions.beliefsFor(npcId,factId,asOf ?? Infinity);
    const previous = beliefs.map(r=>`<li>第 ${r.observedAtMsg} 楼 · 对${escapeHtml(r.targetNpcId)} · ${escapeHtml(beliefLabels[r.stance])}<br>${escapeHtml(r.evidence)}</li>`).join('');
    const list = previous ? `<ul>${previous}</ul>` : '';
    if (asOf !== null) return list && '<b>当时对他人知情的判断</b>'+list;
    const on = state.settings?.recallV2?.theoryOfMind !== false;
    return `<details class="egm-mx-belief">
      <summary>他人是否知情 · 本人判断（${beliefs.length}）</summary>
      <small>只记录${escapeHtml(npcId)}的判断，不改变对方的知情权。${on?'依据仅供作者核查。':'二阶认知注入已关闭。'}</small>
      ${list}
      <div class="egm-settings-grid">
        <label class="egm-meta-field">对方<select class="text_pole" data-belief-field="targetNpcId">${targets.map(n=>`<option value="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</option>`).join('')}</select></label>
        <label class="egm-meta-field">判断<select class="text_pole" data-belief-field="stance">${Object.entries(beliefLabels).map(([id,text])=>`<option value="${id}">${text}</option>`).join('')}</select></label>
        <label class="egm-meta-field">判断形成楼层<input class="text_pole" data-belief-field="observedAtMsg" type="number" min="${item.cell.learnedAtMsg}" max="${item.maxFloor}" value="${item.maxFloor}"></label>
      </div>
      <label class="egm-meta-field">判断依据<textarea class="text_pole" data-belief-field="evidence" maxlength="160" rows="2" placeholder="例如，对方刻意岔开了关于信封的话题"></textarea></label>
      <button type="button" class="menu_button egm-btn-sm egm-btn-primary" data-action="saveMatrixBelief" ${keys}>记录判断</button>
    </details>`;
}

function knowledgeStamp(item) {
    // Keep the edited identity in memory. A different swipe can reuse both IDs.
    if (!item) return '';
    const {fact,cell} = item;
    return JSON.stringify([fact.factId,fact.messageId,fact.content,fact.swipe,fact.sourceStamp,
        fact.sourceDeleted,cell?.sourceType,cell?.sourceNpc,cell?.learnedAtMsg,cell?.distortedContent,
        cell?.confidence,cell?.status]);
}
const matrixEdits = new WeakMap();

function closeMatrixDetail({ keepEditor = false, detail = root()?.querySelector('[data-state="matrixDetail"]') } = {}) {
    if (!detail) return;
    // Don't bring an old read-only sheet back over results after a log jump.
    // An open grant or belief editor can still be resumed in the same chat.
    if (keepEditor && (detail.querySelector?.('.egm-mx-grant-box') || detail.querySelector?.('.egm-mx-belief')?.open)) return;
    detail.hidden = true;
    detail.innerHTML = '';
    matrixEdits.delete(detail);
    matrixDetailChatId = '';
}

function matrixDetailBar(title) {
    return `<div class="egm-mx-detail-bar"><div>${title}</div>
        <button class="egm-pill-btn" type="button" data-action="closeMatrixDetail">关闭</button></div>`;
}

function matrixFactInfo(detail,state,item) {
    const f=item.fact, esc=escapeHtml;
    const chatId=state.inspector.chatId;
    const live=matrixFilters.asOf===null && !f.sourceDeleted;
    const key='data-chat-id="'+esc(chatId)+'" data-fact-id="'+esc(f.factId)+'"';
    const publicRow=live && actions.listNarratorCandidates?.(chatId)?.find(row=>row.id===f.factId);
    const evidence=publicRow?.enabled ? (publicRow.automatic?'持续公共状态 · 仅旁白':'手动启用 · 仅旁白') :
        publicRow?.reason || '';
    const loc=[f.sourceKind,'第 '+f.messageId+' 楼',f.storyTime,f.location].filter(Boolean).join(' · ');
    const owners=item.owners || [];
    const ownerButtons=owners.map(n=>'<button type="button" class="egm-pill-btn" data-action="matrixCell" '+key+
        ' data-npc-id="'+esc(n.id)+'">'+esc(n.name||n.id)+'</button>').join('');
    const grant=live && state.inspector.npcs?.length ?
        '<button class="menu_button egm-btn-sm" type="button" data-action="openMatrixGrant" '+key+'>授知情</button>' : '';
    const background=publicRow && (publicRow.enabled || publicRow.manualOff || publicRow.kind==='world' || publicRow.isSecret) ?
        '<button class="menu_button egm-btn-sm" type="button" data-action="toggleNarratorBackground" '+key+
        ' data-enabled="'+publicRow.enabled+'" data-secret="'+publicRow.isSecret+'">'+(publicRow.enabled?'停用旁白':'设为旁白')+'</button>' : '';
    detail.innerHTML='<div class="egm-mx-detail-inner">'+matrixDetailBar('<strong>事实详情</strong> · '+esc(f.shortId))+
        '<div class="egm-mx-proof"><small>'+esc(loc)+'</small><p>'+esc(f.content)+'</p>'+
        (f.anchor && f.anchor!==f.content ? '<p>原句 · '+esc(f.anchor)+'</p>':'')+
        (evidence ? '<small>'+esc(evidence)+'</small>':'')+
        (ownerButtons ? '<div class="egm-actions">知情角色 '+ownerButtons+'</div>':'')+
        '</div><div class="egm-actions">'+grant+background+'</div></div>';
    matrixEdits.set(detail,{factId:f.factId,stamp:knowledgeStamp(item)});
    matrixDetailChatId=chatId;
    detail.hidden=false;
    detail.scrollTop=0;
    detail.scrollIntoView?.({block:'nearest'});
}

function matrixGrantForm(detail, state, factId, requested, fallback) {
    const npcs = state?.inspector?.npcs || [];
    const selected = requested || npcs[0]?.id;
    if (!selected) return;
    const item = actions.inspectKnowledge?.(selected, factId);
    if (actions.inspectKnowledge && !item) {
        setNotice('该记录已变更，请刷新矩阵。', 'warn');
        return;
    }
    const f = item?.fact || fallback;
    if (f.sourceDeleted) {
        setNotice('来源已失效，需先核对原楼或重新补缺。', 'warn');
        return;
    }
    const prev = item?.cell;
    const prior = prev?.sourceType && !prev.forgotten ? prev : null;
    const speakerOptions = (preselectNpc, skip) => npcs.filter(n => n.id !== skip).map(n =>
        `<option value="${escapeHtml(n.id)}" ${n.id === preselectNpc ? 'selected' : ''}>${escapeHtml(n.name || n.id)}</option>`).join('');
    matrixDetailChatId = state.inspector.chatId || '';
    const floor = f.messageId;
    const current = Math.max(floor, item?.maxFloor ?? floor);
    const types = ['WITNESS','ACTOR','HEARSAY','INFERRED','RUMOR_FALSE'];
    const type = prior?.sourceType || (current > floor ? 'HEARSAY' : 'WITNESS');
    detail.hidden = false;
    detail.scrollTop = 0;
    detail.innerHTML = `<div class="egm-mx-detail-inner egm-mx-grant-box">
        ${matrixDetailBar(`<strong>${prior ? '更新知情记录' : '授予角色知情'}</strong> · 第 ${escapeHtml(String(floor))} 楼`)}
        <p>${escapeHtml(f.content)}</p>
        <div class="egm-settings-grid">
          <label class="egm-meta-field">目标角色<select class="text_pole" data-grant-field="npcId">${speakerOptions(selected)}</select></label>
          <label class="egm-meta-field">知情来源<select class="text_pole" data-grant-field="sourceType">${types.map(t =>
            `<option value="${t}" ${type === t ? 'selected' : ''}>${escapeHtml(sourceTypeLabel(t))}</option>`).join('')}</select></label>
          <label class="egm-meta-field">消息来自<select class="text_pole" data-grant-field="sourceNpc"><option value="">未指定</option>${speakerOptions(prior?.sourceNpc,selected)}</select></label>
          <label class="egm-meta-field">可信度（0–1）<input type="number" class="text_pole" min="0" max="1" step="any" data-grant-field="confidence" value="${prior?.confidence ?? ''}" placeholder="按来源默认"></label>
          <label class="egm-meta-field">获知楼层<input type="number" class="text_pole" min="${floor}" max="${current}" step="1" data-grant-field="learnedAtMsg" value="${prior?.learnedAtMsg ?? current}"></label>
          ${prior ? '<label class="egm-meta-field">修改方式<select class="text_pole" data-grant-field="mode"><option value="replace">更正原有证词</option><option value="append">追加一次获知</option></select></label>' : ''}
        </div>
        <label class="egm-meta-field">本人获知的内容（留空会获得完整事实）<textarea class="text_pole" data-grant-field="distortedContent" rows="2">${escapeHtml(prior?.distortedContent || '')}</textarea></label>
        <small>${prior ? '追加获知会保留原证词。' : '默认从当前楼起知情。'}手动授权会覆盖撤销标记。</small>
        <div class="egm-actions"><button type="button" class="menu_button egm-btn-sm egm-btn-primary" data-action="matrixGrant" data-chat-id="${escapeHtml(matrixDetailChatId)}" data-fact-id="${escapeHtml(factId)}">${prior?'保存修改':'确认授予知情'}</button></div></div>`;
    matrixEdits.set(detail,{selected, factId, floor, current, fallback, stamp:knowledgeStamp(item)});
    detail.scrollIntoView?.({block:'nearest'});
}

function correctionWarning(npcId,factId) {
    const deps = actions.knowledgeImpact?.(npcId,factId)?.dependents || [];
    const affected = deps.slice(0,5).map(d => d.npcId+' · '+d.shortId+'（'+(d.kind==='inference'?'推断':'转述')+(d.retained?'，独立版本保留':'')+'）');
    return '更正为「'+npcId+'」从未获知此条？' +
        (deps.length ? '\n将复核受影响的 '+deps.length+' 条记录。\n'+affected.join('\n') : '');
}

function setLogMoreOpen(panel, open) {
    logMoreOpen = open;
    const menu = panel?.querySelector('[data-state="logMoreMenu"]');
    if (menu) menu.dataset.open = String(open);
    panel?.querySelector('[data-action="toggleLogMore"]')?.setAttribute('aria-expanded', String(open));
}

const updateLabels = {
    checking: ['检查中', '正在检查哈罗更新'],
    current: ['✓', '当前分支已是最新，点击重新检查'],
    available: ['有更新', '有更新，点击安装并自动刷新页面'],
    installing: ['更新中', '正在更新哈罗，完成后将刷新页面'],
    ready: ['刷新', '哈罗已更新，点击刷新页面使其生效'],
    unmanaged: ['手动', '酒馆未记录此安装的仓库来源。请手动更新，或通过扩展管理从 Git 仓库安装。'],
    error: ['!', '检查失败，点击重试'],
};

function renderUpdateBadge(panel, {status, message}) {
    const button = panel?.querySelector('.egm-version');
    if (!button) return;
    const [label, hint] = updateLabels[status];
    button.dataset.update = status;
    button.querySelector('span').textContent = label;
    button.title = message || hint;
    button.setAttribute('aria-label', '哈罗 v' + PANEL_VERSION + '，' + button.title);
    button.disabled = status === 'checking' || status === 'installing';
    button.setAttribute('aria-busy', String(button.disabled));
}

function updateBlockReason(panel) {
    if (isApiDirty() || pendingMetaSave) return '请先保存接口设置。';
    if (document.querySelector('#send_textarea')?.value?.trim() || document.querySelector('.mes .edit_textarea, .mes .reasoning_edit_textarea')) {
        return '聊天中还有未发送或正在编辑的内容，请先处理。';
    }
    if (panel) {
        const drafts = profileEditors.get(panel.querySelector('[data-wb="npcProfileCard"]'))?.drafts;
        const fields = ['addFact/content', 'addFact/distortedContent'];
        if (drafts?.size || relationEdit || commitmentEdit || visibleEditor ||
            [...roleDrafts.values()].some(role => role.edits.size ||
                (role !== shownRole && fields.some(key => role.fields.get(key)?.trim()))) ||
            [...panel.querySelectorAll('[data-wb="newNpcName"],textarea[data-add-fact],[data-add-fact="distortedContent"]')]
                .some(field => field.value.trim())) return '请先保存或取消正在编辑的人物和记忆。';
    }
    return actions.updateBlockReason();
}

// Run only on mount or intentional interaction, never inside a graph repaint.
async function updateVersion(panel, manual = false) {
    const updater = actions?.extensionUpdater?.();
    if (!updater) {
        if (manual) setNotice('当前环境无法检查更新，请使用酒馆的扩展管理。', 'warn');
        return;
    }
    const { status } = updater.state;
    if (manual && (status === 'checking' || status === 'installing')) return;
    const install = manual && status === 'available';
    const refresh = manual && status === 'ready';
    if (install || refresh) {
        const reason = updateBlockReason(panel);
        if (reason) return setNotice(reason, 'warn');
        if (refresh) return window.location.reload();
        setNotice(updateLabels.installing[1], 'muted');
    }
    const pending = install ? updater.install() : updater.check(manual);
    renderUpdateBadge(panel, updater.state);
    const result = await pending;
    if (panel === root()) renderUpdateBadge(panel, updater.state);
    if (!manual) return;
    if (install && result.status === 'ready') {
        // Generation or an edit can start while the host is downloading.
        const reason = updateBlockReason(root());
        if (!reason) return window.location.reload();
        return setNotice('哈罗已更新。' + reason + '处理后点击版本号刷新。', 'warn');
    }
    if (panel !== root()) return;
    const warn = result.status === 'unmanaged' || result.status === 'error';
    setNotice(result.message || updateLabels[result.status][1], warn ? 'warn' : 'ok');
}

async function handleSystemAndBackupAction({ action, button, panel, memoryState, event }) {
    if (action === 'toggleHelpTip') {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        toggleHelpPopover(panel, button);
        return ACTION_HANDLED;
    }
    if (action === 'closeHelpTip') {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        closeHelpPopover(panel);
        return ACTION_HANDLED;
    }
    if (action === 'storySource') {
        const inspector=memoryState?.inspector;
        const card=button.closest('[data-wb="npcProfileCard"]');
        const editor=card && profileEditors.get(card);
        if (!inspector || (card && (editor?.npcId!==selectedNpcId ||
            editor?.timeline?.revision!==inspector.graphVersion))) {
            refreshMemoryPanel();
            setNotice('当前人物或楼层已变化，请重新查看。','warn');
        } else showSource(button,actions);
        return ACTION_HANDLED;
    }
    if (action === 'extensionUpdate') {
        await updateVersion(panel, true);
        return ACTION_HANDLED;
    }
    if (action==='reviewSnapshots') {
        switchTab('settings');
        panel.querySelector('[data-state="snapshotReview"]')?.scrollIntoView?.({block:'start'});
        return ACTION_HANDLED;
    }
    if (action==='compareSnapshots') {
        const samples=panel.querySelector('[data-state="snapshotSamples"]');
        if (!samples) return ACTION_HANDLED;
        const open=samples.hidden;
        samples.innerHTML=open ? actions.snapshotExamples(button.dataset.token).map(row=>
            `<div><b>${escapeHtml(row.path)}</b><p>本机 · ${escapeHtml(row.local)}</p><p>酒馆 · ${escapeHtml(row.backend)}</p></div>`
        ).join('')+'<small>此处只预览前 6 处差异，每项最多 160 字。完整记录请分别导出。</small>' : '';
        samples.hidden=!open;
        button.textContent=open?'收起差异':'查看差异 · 含私密信息';
        return ACTION_HANDLED;
    }
    if (action==='exportSnapshot') {
        const {side,token,revision}=button.dataset;
        const file=await actions.exportSnapshotSide(side,token,revision==null?null:Number(revision));
        triggerJsonDownload(file.filename,file.json);
        setNotice('已请求导出'+(side==='local'?'本机':'酒馆')+'副本，请妥善保管。','ok');
        return ACTION_HANDLED;
    }
    if (action==='restoreSnapshot') {
        const {side,token}=button.dataset;
        const label=side==='local'?'本机':'酒馆';
        if (!await confirmChange('采用'+label+'版记忆？','将保留两份修复前副本，再用'+label+'版更新当前聊天的记忆。另一份中的独有改动不会合并。','确认采用'+label+'版')) return ACTION_HANDLED;
        button.disabled=true;
        try {
            await actions.restoreSnapshotSide(side,token);
            setNotice('已采用'+label+'版，原件可在「数据备份与重置」导出。','ok');
        } finally {
            if (button.isConnected) button.disabled=false;
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'stepConfig') {
        const stepper = button.closest('.egm-stepper');
        const input = stepper?.querySelector('input');
        if (!input || button.disabled || input.disabled) return ACTION_HANDLED;
        const delta = Number(button.dataset.step) * Number(input.getAttribute('step'));
        const next = Math.round(Number(input.value)) + delta;
        input.value = String(Math.max(Number(input.getAttribute('min')), Math.min(Number(input.getAttribute('max')), next)));
        syncConfigStepper(stepper);
        await saveSettingsFromPanel(input);
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'savePreferences') {
        await saveSettingsFromPanel();
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'openTransamHistory') {
        if (isApiDirty()) {
            setNotice('请先保存接口设置，再前往三红。', 'warn');
            return ACTION_HANDLED;
        }
        const opened = await actions.openTransamHistory?.();
        if (opened) popup?.complete(0);
        else {
            refreshMemoryPanel();
            setNotice('未能打开三红。请在三红控制台的「前端与模块」中找到「本轮存档」。', 'warn');
        }
        return ACTION_HANDLED;
    }
    if (action === 'toggleQuickTheme' || action === 'closeQuickTheme') {
        showThemePicker(panel,action === 'toggleQuickTheme' && !quickThemeOpen);
        return ACTION_HANDLED;
    }
    if (action === 'setUiTheme') {
        const nextTheme = button.dataset.uiTheme || 'auto';
        if (!VALID_UI_THEMES.has(nextTheme)) return ACTION_HANDLED;
        fallbackUiTheme = nextTheme;
        showThemePicker(panel,false);
        if (panel) panel.dataset.uiTheme = nextTheme;
        await actions?.saveConfig?.({ uiTheme: nextTheme });
        setNotice(`✓ 已切换主题：${themeLabelById(nextTheme)}`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'toggleBackground') {
        const paused=actions.toggleBackground();
        setNotice(paused?'暂停新后台请求，继续保存本地内联结果':'后台已恢复，正在核对待办','info');
        return ACTION_HANDLED;
    }
    if (action==='checkRegex' || action==='repairRegex') {
        if (action==='repairRegex') {
            if (!await confirmChange('启用图谱隐藏？','只启用哈啰的显示规则并停用相同标准副本，保留自定义规则和三红预设。','启用',{danger:false})) return ACTION_HANDLED;
            actions.repairDisplayRegex();
        }
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'exportUpgradeCopy') {
        const res=await actions.exportUpgradeCopy();
        triggerJsonDownload(res.filename,res.json);
        setNotice('已导出升级前图谱，不含向量。','ok');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'exportCompact') {
        if (!actions?.exportGraphFile) throw new Error('当前版本暂不支持导出备份');
        const res = await actions.exportGraphFile({ includeEmbeddings: false });
        if (!res?.json) throw new Error('导出结果为空');
        triggerJsonDownload(res.filename, res.json);
        setNotice(`✓ 已导出：${res.filename || 'epistemic-graph-backup.json'}`, 'ok');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'importFile') {
        root()?.querySelector('[data-wb="importFileInput"]')?.click();
        return ACTION_HANDLED;
    }
    if (action === 'unhidePluginFloors') {
        if (!actions?.unhidePluginFloors) throw new Error('当前版本暂不支持恢复插件隐藏楼层');
        const res = await actions.unhidePluginFloors();
        setNotice(res?.message || '✓ 已恢复插件隐藏的楼层', 'ok');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'clearChat') {
        if (!await confirmChange('清空本聊记忆？','将移除当前聊天的记忆图谱、本机升级副本和修复前双份备份。建议先导出备份。','清空记忆')) return ACTION_HANDLED;
        if (!actions?.clearGraph) throw new Error('当前版本暂不支持清空记忆');
        await actions.clearGraph();
        clearAuditOutputs(root());
        auditReportChatId = '';
        setNotice('✓ 已清空本聊记忆', 'ok');
        return ACTION_NEEDS_REFRESH;
    }
    return null;
}

async function handleNpcProfileAndRoleAction({ action, button, panel, memoryState }) {
    if (action === 'toggleAddNpc') {
        addNpcOpen = !addNpcOpen;
        const mgmt = panel?.querySelector('[data-wb="npcManagement"]');
        if (mgmt) mgmt.dataset.open = addNpcOpen ? 'true' : 'false';
        if (addNpcOpen) panel?.querySelector('[data-wb="newNpcName"]')?.focus?.();
        return ACTION_HANDLED;
    }
    if (action === 'toggleAddFact') {
        addFactOpen = !addFactOpen;
        const drawer = panel?.querySelector('[data-wb="addFactDrawer"]');
        if (drawer) drawer.hidden = !addFactOpen;
        if (addFactOpen) drawer?.querySelector('[data-add-fact="content"]')?.focus?.();
        return ACTION_HANDLED;
    }
    if (action === 'toggleProfileEdit') {
        const card = panel?.querySelector('[data-wb="npcProfileCard"]');
        const editor = profileEditors.get(card);
        profileEditOpen = !profileEditOpen;
        syncProfileEditUi(card);
        if (profileEditOpen) {
            editor?.fit?.();
            card?.querySelector('[data-profile-field="identity"]')?.focus?.();
        }
        return ACTION_HANDLED;
    }
    if (action === 'cancelProfileEdit') {
        const card = panel?.querySelector('[data-wb="npcProfileCard"]');
        const editor = profileEditors.get(card);
        if (editor?.key) editor.drafts.delete(editor.key);
        profileEditOpen = false;
        if (editor) renderProfileEditor(panel, editor.original, roleChat, selectedNpcId);
        else syncProfileEditUi(card);
        return ACTION_HANDLED;
    }
    if (action === 'saveNpcProfile') {
        if (!selectedNpcId || typeof actions?.saveNpcProfile !== 'function') return ACTION_HANDLED;
        const targetNpc = selectedNpcId;
        const card = panel.querySelector('[data-wb="npcProfileCard"]');
        const editor = profileEditors.get(card);
        if (!editor) return ACTION_HANDLED;
        const key = editor.key;
        const patch = readProfileEdits(card, editor);
        const fields = Object.keys(patch);
        const metaFields = Object.keys(editor.metaPatch || {});
        if (!fields.length && !metaFields.length) {
            setNotice('档案没有变化', 'muted');
            return ACTION_HANDLED;
        }
        const all = editor.scope.value === 'all';
        if (fields.length && all && !await confirmChange('修正全部历史？', `将「${targetNpc}」的${fields.map(f => profileLabels[f]).join('、')}修正到全部历史？这些字段原来的分楼记录将被移除。`, '修正历史')) return ACTION_HANDLED;
        const draft = editor.drafts.get(key);
        if (fields.length) {
            const model = editor.timeline;
            if (model) patch.__profileEdit = {
                chatId: model.chatId, npcId: targetNpc, floor: model.floor, stamp: model.stamp, swipe: model.swipe,
                scope: all ? 'all' : 'current', structured:editor.structured,
                before: Object.fromEntries(fields.map(f => [f, editor.profile[f] || '']))
            };
            const ok = await actions.saveNpcProfile(targetNpc, patch);
            if (!ok) {
                setNotice('档案、聊天或楼层已变化，或记忆任务正在运行。草稿已保留，请核对后再保存。', 'warn');
                return ACTION_HANDLED;
            }
            if (editor.drafts.get(key) === draft && draft?.patch) {
                draft.patch = {};
                if (!metaFields.length) editor.drafts.delete(key);
            }
        }
        if (metaFields.length) {
            const metaOk = typeof actions?.saveNpcMeta === 'function' ? await saveNpcMetaFromPanel({ silent: true }) : false;
            if (!metaOk) {
                setNotice(fields.length
                    ? '档案字段已保存，但小名/外号或角色专长未能保存。草稿已保留，请核对后再保存。'
                    : '档案、聊天或楼层已变化，或记忆任务正在运行。草稿已保留，请核对后再保存。', 'warn');
                if (fields.length) refreshMemoryPanel();
                return ACTION_HANDLED;
            }
            if (editor.drafts.get(key) === draft) editor.drafts.delete(key);
        }
        profileEditOpen = false;
        setNotice(fields.length
            ? `✓ 已保存「${targetNpc}」的档案 · ${all ? '已修正全部历史' : '从本楼起生效'}`
            : `✓ 已保存「${targetNpc}」的档案`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'unlockField') {
        if (await actions.allowProfileUpdate?.(selectedNpcId,button.dataset.field)) {
            setNotice('已恢复该字段的自动更新，当前值保留','ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'seedNpcProfileFromLore') {
        if (!selectedNpcId || typeof actions?.seedNpcProfileFromLore !== 'function') return ACTION_HANDLED;
        const targetNpc = selectedNpcId;
        button.disabled = true;
        const labelSpan = button.querySelector('span');
        const prevText = labelSpan ? labelSpan.textContent : button.textContent;
        if (labelSpan) labelSpan.textContent = '对齐中…';
        else button.textContent = '对齐中…';
        try {
            const res = await actions.seedNpcProfileFromLore(targetNpc);
            if (!res?.ok) {
                setNotice(res?.reason === 'no_lore_match' ? `未在角色附带世界书中找到「${targetNpc}」的对应条目` : '未能对齐世界书档案', 'warn');
            } else if (res.preservedFields?.length) {
                const fields = res.preservedFields.map(key => profileLabels[key]).join('、');
                setNotice(`「${targetNpc}」已核对世界书，保留了档案中的${fields}`, 'ok');
            } else if (res.changed) {
                setNotice(`✓ 已从 ${res.matchedCount || 1} 条世界书同步「${targetNpc}」的档案`, 'ok');
            } else {
                setNotice(`「${targetNpc}」的固有档案已是最新`, 'muted');
            }
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                if (labelSpan) labelSpan.textContent = prevText;
                else button.textContent = prevText;
            }
        }
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'toggleRevealLoreStage') {
        const stageId = button.dataset.stageId || '';
        if (!selectedNpcId || !stageId) return ACTION_HANDLED;
        const key = stageRevealKey(roleChat, selectedNpcId, stageId);
        if (revealedLockedStages.has(key)) revealedLockedStages.delete(key);
        else revealedLockedStages.add(key);
        const card = panel?.querySelector('[data-wb="npcProfileCard"]');
        const editor = card ? profileEditors.get(card) : null;
        if (editor) {
            renderProfileStageBar(card, editor);
            renderProfileShowcase(card, editor);
        } else {
            refreshMemoryPanel('memories');
        }
        return ACTION_HANDLED;
    }
    if (action === 'setNpcLoreStage') {
        const stageId = button.dataset.stageId || '';
        if (!selectedNpcId || !stageId) return ACTION_HANDLED;
        await applyNpcLoreStageChange(selectedNpcId, stageId, button);
        return ACTION_HANDLED;
    }
    if (action==='selectPersona') {
        const state=memoryState || actions.getState();
        const id=state?.inspector?.persona?.id;
        if (!id) return ACTION_HANDLED;
        const changed=id!==selectedNpcId;
        selectPanelRole(id);
        renderWorkbench(state);
        if (changed && typeof playPanelMotion==='function') playPanelMotion(panel,'role');
        return ACTION_HANDLED;
    }
    if (action === 'editRelation' || action === 'addRelation') {
        const from = button.dataset.from;
        const target = button.dataset.target || '';
        if (from && (from === selectedNpcId || (action === 'editRelation' && target && target === selectedNpcId))) {
            openRelationEditor(from, target);
        }
        return ACTION_HANDLED;
    }
    if (action === 'promoteAddressVariant' || action === 'removeAddressVariant') {
        const { kind, npcId, from, target, term } = button.dataset;
        if (!term || button.disabled) return ACTION_HANDLED;
        const chatId = roleChat;
        const fn = action === 'promoteAddressVariant' ? actions.promoteAddressVariant : actions.removeAddressVariant;
        if (typeof fn !== 'function') return ACTION_HANDLED;
        button.disabled = true;
        try {
            const saved = await fn({ kind, npcId, from, target, term });
            if (chatId !== roleChat) return ACTION_HANDLED;
            if (!saved) {
                setNotice(action === 'promoteAddressVariant' ? '未能切换为常用称呼，请稍后重试。' : '未能移除该偶用变体。', 'warn');
                return ACTION_HANDLED;
            }
            roleDetails.clear();
            const nextState = actions.getState();
            renderWorkbench(nextState);
            setNotice(action === 'promoteAddressVariant' ? `已将「${term}」设为最近常用。` : `已移除偶用变体「${term}」。`, 'ok');
        } catch (err) {
            setNotice(`操作失败: ${err?.message || err}`, 'error');
        } finally {
            button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action === 'saveNpcRelation' || action === 'deleteNpcRelation') {
        await submitRelation(action === 'deleteNpcRelation');
        return ACTION_HANDLED;
    }
    if (action === 'cancelRelation') {
        closeRelationEditor();
        return ACTION_HANDLED;
    }
    if (action === 'addCommitment' || action === 'editCommitment') {
        if (action === 'addCommitment' || button.dataset.owner === selectedNpcId) {
            openCommitmentEditor(button.dataset.cmtId);
        }
        return ACTION_HANDLED;
    }
    if (action === 'cancelCommitment') {
        closeCommitmentEditor();
        return ACTION_HANDLED;
    }
    if (action === 'saveCommitment') {
        await submitCommitment();
        return ACTION_HANDLED;
    }
    if (action === 'resolveCommitment') {
        const {cmtId, status, owner} = button.dataset;
        if (!cmtId || button.disabled || owner !== selectedNpcId) return ACTION_HANDLED;
        const chatId = roleChat;
        button.disabled = true;
        try {
            const saved = await actions.resolveCommitment(cmtId, status, {}, owner);
            if (chatId !== roleChat || owner !== selectedNpcId) return ACTION_HANDLED;
            if (!saved) { setNotice('约定未更新，请检查聊天和当前楼层。', 'warn'); return ACTION_HANDLED; }
            roleDetails.clear();
            refreshMemoryPanel();
            if (status === 'fulfilled') showFulfilledCommitment(cmtId, owner);
            setNotice(status === 'fulfilled' ? '已标记兑现。' : '已重新打开约定。', 'ok');
        } finally {
            button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action === 'consolidateNpcChapters') {
        if (!selectedNpcId || typeof actions?.consolidateNpcChapters !== 'function') return ACTION_HANDLED;
        button.disabled = true;
        const prevText = button.textContent;
        button.textContent = '结晶中…';
        try {
            const res = await actions.consolidateNpcChapters(selectedNpcId);
            if (res?.createdCount > 0) {
                setNotice(`✓ 已为「${selectedNpcId}」凝聚 ${res.createdCount} 个主观阶段章节`, 'ok');
            } else {
                setNotice(res?.message || `「${selectedNpcId}」暂无需结晶的早期记忆`, 'muted');
            }
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = prevText;
            }
        }
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'deleteNpcChapter') {
        const chapterId = button.dataset.chapterId || '';
        if (!selectedNpcId || !chapterId || typeof actions?.deleteNpcChapter !== 'function') return ACTION_HANDLED;
        const owner = selectedNpcId;
        const quote = button.closest('.egm-cmt-row')?.querySelector('.egm-cmt-main')?.textContent?.trim();
        if (!await confirmChange('删除阶段结晶？', `删除「${owner}」的这条阶段结晶？原始记忆和其他角色的章节都会保留。`, '删除结晶', {quote})) return ACTION_HANDLED;
        const deleted = await actions.deleteNpcChapter(owner, chapterId);
        setNotice(deleted ? '已删除该阶段结晶' : '未删除，请核对当前聊天和章节。', deleted ? 'muted' : 'warn');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'addManualFact') {
        if (!selectedNpcId || typeof actions?.addManualFact !== 'function') return ACTION_HANDLED;
        const drawer = panel?.querySelector('[data-wb="addFactDrawer"]');
        const contentEl = drawer?.querySelector('[data-add-fact="content"]');
        const floorEl = drawer?.querySelector('[data-add-fact="floor"]');
        const srcEl = drawer?.querySelector('[data-add-fact="sourceType"]');
        const secretEl = drawer?.querySelector('[data-add-fact="isSecret"]');
        const distEl = drawer?.querySelector('[data-add-fact="distortedContent"]');
        const content = String(contentEl?.value || '').trim();
        if (!content) {
            setNotice('请先填写记忆内容', 'warn');
            return ACTION_HANDLED;
        }
        const floorRaw = String(floorEl?.value || '').trim();
        const owner = shownRole;
        const values = [contentEl, distEl, floorEl, srcEl].map(el => el?.value);
        const marked = Boolean(secretEl?.checked);
        await actions.addManualFact({
            content,
            ...(floorRaw !== '' && Number.isInteger(Number(floorRaw)) ? { messageId: Number(floorRaw) } : {}),
            npcIds: [selectedNpcId],
            sourceType: srcEl?.value || 'ACTOR',
            isSecret: Boolean(secretEl?.checked),
            distortedContent: String(distEl?.value || '').trim() || null
        });
        if (owner !== shownRole || [contentEl, distEl, floorEl, srcEl].some((el, i) => el?.value !== values[i]) ||
            marked !== Boolean(secretEl?.checked)) return ACTION_HANDLED;
        if (contentEl) contentEl.value = '';
        if (distEl) distEl.value = '';
        if (secretEl) secretEl.checked = false;
        addFactOpen = false;
        setNotice(`✓ 已为「${selectedNpcId}」补记一条记忆`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'memoryPage') {
        memoryPage += Number(button.dataset.step) || 0;
        renderWorkbench(actions?.getState?.(), { listOnly: true });
        panel.querySelector('[data-wb="memoryPaging"]')?.scrollIntoView?.({ block: 'start' });
        return ACTION_HANDLED;
    }
    if (action === 'editFact') {
        const id = button.dataset.factId;
        const item = lastList?.items.find(it => it.factId === id);
        if (!item || !shownRole) return ACTION_HANDLED;
        shownRole.editId = id;
        shownRole.edit = editKey(item);
        renderWorkbench(actions?.getState?.(), { listOnly: true });
        visibleEditor?.box?.focus?.({preventScroll:true});
        return ACTION_HANDLED;
    }
    if (action === 'cancelEditFact' || action === 'collapseEditFact') {
        hideFactEditor(panel, action === 'cancelEditFact');
        return ACTION_HANDLED;
    }
    if (action === 'saveEditFact') {
        const factId = button.dataset.factId || '';
        const card = button.closest('[data-fact-card]');
        if (!factId || !card) return ACTION_HANDLED;
        const editNpcId = selectedNpcId;
        const editor = visibleEditor;
        const liveChat = actions?.getState?.()?.inspector?.chatId || '';
        const live = actions?.inspectNpc?.(editNpcId)?.items?.find(it => it.factId === factId);
        if (!editor || editor.role !== shownRole || editor.role.chatId !== liveChat ||
            editor.role.npcId !== editNpcId || !live || editKey(live) !== editor.key) {
            roleDetails.clear();
            refreshMemoryPanel();
            setNotice('聊天、分支或记忆版本已变更，未覆盖当前记忆。', 'warn');
            return ACTION_HANDLED;
        }
        const content = String(card.querySelector('[data-edit-field="content"]')?.value || '').trim();
        const isSecret = Boolean(card.querySelector('[data-edit-field="isSecret"]')?.checked);
        const distorted = String(card.querySelector('[data-edit-field="distortedContent"]')?.value || '').trim();
        const entInput = card.querySelector('[data-edit-field="entities"]');
        const kwInput = card.querySelector('[data-edit-field="keywords"]');
        const tierInput = card.querySelector('[data-edit-field="memoryTier"]');
        const entities = entInput ? parseTagList(entInput.value) : undefined;
        const keywords = kwInput ? parseTagList(kwInput.value) : undefined;
        const memoryTier = tierInput ? String(tierInput.value || 'auto') : undefined;
        if (!content) {
            setNotice('记忆正文不能为空', 'warn');
            return ACTION_HANDLED;
        }
        let savedOk = false;
        if (typeof actions?.editFactAndNpcEdge === 'function') {
            const res = await actions.editFactAndNpcEdge(factId, editNpcId, {
                content,
                isSecret,
                distortedContent: distorted || null,
                ...(entities !== undefined ? { entities } : {}),
                ...(keywords !== undefined ? { keywords } : {}),
                ...(memoryTier !== undefined && memoryTier !== (live.manualTier || 'auto') ? { memoryTier } : {})
            });
            savedOk = Boolean(res?.ok);
        } else if (typeof actions?.updateFact === 'function') {
            savedOk = Boolean(await actions.updateFact(factId, {
                content,
                isSecret,
                ...(entities !== undefined ? { entities } : {}),
                ...(keywords !== undefined ? { keywords } : {})
            }));
        }
        if (!savedOk) {
            setNotice('未能保存记忆修改：记忆任务运行中或聊天已切换', 'warn');
            return ACTION_HANDLED;
        }
        if (shownRole === editor.role && editor.key === shownRole.edit) endEdit();
        else editor.role.edits.delete(editor.key);
        setNotice('✓ 已保存记忆修改', 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'openFollowups' || action === 'backFromFollowups') {
        setFollowupView(panel, action === 'openFollowups');
        return ACTION_HANDLED;
    }
    if (action === 'toggleNpcManage') {
        npcManageOpen = !npcManageOpen;
        const drawer = panel?.querySelector('[data-wb="npcManageDrawer"]');
        if (drawer) drawer.dataset.open = npcManageOpen ? 'true' : 'false';
        const card = panel?.querySelector('[data-wb="npcProfileCard"]');
        const editor = profileEditors.get(card);
        if (npcManageOpen) {
            if (editor) {
                if (editor.drafts.has(editor.key)) profileEditOpen = true;
                renderProfileEditor(panel, editor.original, roleChat, selectedNpcId);
            }
            if (profileEditOpen) editor?.fit?.();
        } else if (!editor?.drafts?.has(editor?.key)) {
            profileEditOpen = false;
            syncProfileEditUi(card);
        }
        syncManageControl(panel, npcManageOpen);
        return ACTION_HANDLED;
    }
    if (action === 'addNpc') {
        const input=root()?.querySelector('[data-wb="newNpcName"]');
        const id=await actions.addNpc(input?.value||'');
        if(!id) throw Error('添加失败，聊天可能已经切换');
        selectPanelRole(id);
        addNpcOpen=false;
        if(input) input.value='';
        setNotice('✓ 已登记人物「'+id+'」','ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'archiveNpc') {
        const id=selectedNpcId;
        if(!id || typeof actions?.archiveNpc !== 'function') return ACTION_HANDLED;
        const res = await actions.archiveNpc(id);
        if(!res?.ok) throw Error('归档失败，聊天可能已经切换');
        selectedNpcId='';
        setNotice('✓ 已将「'+(res.npcId || id)+'」移入背景角色（保留历史，随时可在底部恢复）','ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'restoreNpc') {
        const id=button.dataset.npcId||'';
        if(!id || typeof actions?.restoreNpc !== 'function') return ACTION_HANDLED;
        const res = await actions.restoreNpc(id);
        if(!res?.ok) throw Error('恢复失败，聊天可能已经切换');
        selectPanelRole(res.npcId || id);
        setNotice('✓ 已将「'+(res.npcId || id)+'」恢复为活跃角色','ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'deleteNpc') {
        const id=selectedNpcId;
        if(!id) return ACTION_HANDLED;
        if(!await confirmChange('删除人物？', '删除人物「'+id+'」及其个人记忆？其他角色记忆和剧情事实保留，后续不会自动重新登记。此操作不会恢复旧个人记忆。', '删除人物')) return ACTION_HANDLED;
        if(!await actions.deleteNpc(id)) throw Error('删除失败，聊天可能已经切换');
        roleDrafts.delete(roleKey(roleChat, id));
        selectedNpcId='';
        setNotice('✓ 已删除人物「'+id+'」并阻止自动重新登记','ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'selectNpc') {
        const changed = button.dataset.npcId !== selectedNpcId;
        selectPanelRole(button.dataset.npcId || '');
        renderWorkbench(memoryState || actions?.getState?.());
        if (changed && typeof playPanelMotion === 'function') playPanelMotion(panel, 'role');
        return ACTION_HANDLED;
    }
    if (action === 'acceptAliasCandidate') {
        const alias = button.dataset.alias || '';
        if (!selectedNpcId || !alias || typeof actions?.acceptAliasCandidate !== 'function') return ACTION_HANDLED;
        const ok = await actions.acceptAliasCandidate(selectedNpcId, alias);
        if (ok) setNotice(`✓ 已将「${alias}」采纳为「${selectedNpcId}」的正式别名`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'rejectAliasCandidate') {
        const alias = button.dataset.alias || '';
        if (!selectedNpcId || !alias || typeof actions?.rejectAliasCandidate !== 'function') return ACTION_HANDLED;
        const ok = await actions.rejectAliasCandidate(selectedNpcId, alias);
        if (ok) setNotice(`已忽略候选别名「${alias}」`, 'muted');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'mergeNpc') {
        const srcId = selectedNpcId;
        const targetId = root()?.querySelector('[data-wb="mergeTarget"]')?.value || '';
        if (!srcId || !targetId) {
            setNotice('请先在下拉框中选择要并入的目标角色', 'warn');
            return ACTION_HANDLED;
        }
        if (srcId === targetId) {
            setNotice('源角色与目标角色不能相同', 'warn');
            return ACTION_HANDLED;
        }
        const plan = actions.mergeImpact?.(srcId,targetId);
        const conflicts = plan?.conflicts || [];
        const warning = conflicts.length ? '\n有 '+conflicts.length+' 条知情与作者撤销记录冲突，保留撤销决定。\n'+
            conflicts.slice(0,5).map(c=>c.shortId+' '+c.content.slice(0,45)).join('\n') : '';
        if (!await confirmChange('合并角色？', `将「${srcId}」并入「${targetId}」？非泛称原名将作为别名保留。${warning}`, '合并角色')) return ACTION_HANDLED;
        const res = await actions.mergeNpcs(srcId, targetId, { keepSourceAsAlias: true });
        roleDrafts.delete(roleKey(roleChat, srcId));
        selectedNpcId = res?.mergedInto || targetId;
        setNotice(`✓ 已将「${srcId}」合并至「${selectedNpcId}」${res?.addedAlias ? `（已收编别名「${res.addedAlias}」）` : ''}`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'clearMemorySearch') {
        const input = panel.querySelector('[data-wb="search"]');
        input.value = memorySearchQuery = '';
        renderWorkbench(actions.getState(), {listOnly:true});
        input.focus();
        return ACTION_HANDLED;
    }
    if (action === 'setFilter') {
        memoryFilter = button.dataset.filter || 'all';
        renderWorkbench(actions?.getState?.(), { listOnly: true });
        return ACTION_HANDLED;
    }
    if (action === 'toggleFactCore') {
        const factId = button.dataset.factId;
        const cur = button.dataset.isCore === '1';
        if (!factId || !actions?.toggleFactCore) return ACTION_HANDLED;
        const res = await actions.toggleFactCore(factId, !cur);
        if (res?.ok) {
            roleDetails.clear();
            refreshMemoryPanel();
            setNotice(res.isCore ? '⭐ 已标为核心记忆（常驻提示词顶部）' : '已取消核心记忆标记', 'ok');
        } else {
            setNotice('未能切换核心标记：记忆任务运行中或聊天已切换', 'warn');
        }
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'revokeFact') {
        const factId = button.dataset.factId;
        if (!selectedNpcId || !factId || !actions?.revokeNpcFact) return ACTION_HANDLED;
        if (!await confirmChange('撤销知情？', correctionWarning(selectedNpcId,factId), '撤销知情')) return ACTION_HANDLED;
        if (!await actions.revokeNpcFact(selectedNpcId, factId)) { setNotice('撤销失败，记录已变化。', 'warn'); return ACTION_HANDLED; }
        setNotice(`✓ 已更正「${selectedNpcId}」的知情记录`, 'ok');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'clearEdgeFeedback') {
        const npcId = button.dataset.npcId || selectedNpcId;
        const factId = button.dataset.factId;
        if (!npcId || !factId || typeof actions?.clearEdgeFeedback !== 'function') return ACTION_HANDLED;
        const ok = await actions.clearEdgeFeedback(npcId, factId);
        if (ok) {
            roleDetails.clear();
            setNotice('✓ 已清空此记忆的 AI 裁判反馈权重与学习词', 'ok');
            return ACTION_NEEDS_REFRESH;
        }
        setNotice('反馈重置未生效，记录可能已变化', 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'dismissLeakFlag') {
        const npcId = button.dataset.npcId || selectedNpcId;
        const factId = button.dataset.factId;
        if (!npcId || !factId || typeof actions?.dismissEdgeLeakFlag !== 'function') return ACTION_HANDLED;
        const ok = await actions.dismissEdgeLeakFlag(npcId, factId);
        if (ok) {
            roleDetails.clear();
            setNotice('✓ 已解除越界隔离并恢复正常召回', 'ok');
            return ACTION_NEEDS_REFRESH;
        }
        setNotice('解除隔离未生效，记录可能已变化', 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'undoAutoLeak') {
        const npcId = button.dataset.npcId || selectedNpcId;
        const factId = button.dataset.factId;
        if (!npcId || !factId || typeof actions?.undoAutoLeakCorrection !== 'function') return ACTION_HANDLED;
        const res = await actions.undoAutoLeakCorrection(npcId, factId);
        if (res?.ok) {
            roleDetails.clear();
            setNotice(`✓ 已撤销自动越界纠正，还原 ${res.restoredCount || 1} 条授权`, 'ok');
            return ACTION_NEEDS_REFRESH;
        }
        setNotice('撤销未生效，记录可能已变化', 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'confirmAutoLeak') {
        const npcId = button.dataset.npcId || selectedNpcId;
        const factId = button.dataset.factId;
        if (!npcId || !factId || typeof actions?.confirmAutoLeakCorrection !== 'function') return ACTION_HANDLED;
        const ok = await actions.confirmAutoLeakCorrection(npcId, factId);
        if (ok) {
            roleDetails.clear();
            setNotice('✓ 已确认保留本次自动越界撤销', 'ok');
            return ACTION_NEEDS_REFRESH;
        }
        return ACTION_HANDLED;
    }
    if (action === 'deleteFact') {
        const factId = button.dataset.factId;
        if (!selectedNpcId || !factId || !actions?.deleteFact) return ACTION_HANDLED;
        // A card can show hearsay or a forgotten placeholder. Deletion
        // removes the shared fact, so confirm the actual current record.
        const shown = lastList?.items.find(item => item.factId === factId);
        const live = actions.inspectNpc(selectedNpcId)?.items?.find(item => item.factId === factId);
        if (!shown || !live || editKey(live) !== editKey(shown)) {
            roleDetails.clear();
            refreshMemoryPanel();
            setNotice('记录已变更，请核对后再删除。', 'warn');
            return ACTION_HANDLED;
        }
        const quote = `客观事实 · 第 ${live.messageId} 楼 · ${live.shortId || factId}\n${live.content}`;
        if (!await confirmChange('删除这条事实？','所有知情角色都会失去这条记录。仅想更正一个角色时，请使用「撤知情」。','删除事实',{quote})) return ACTION_HANDLED;
        if (!await actions.deleteFact(factId)) { setNotice('记录已变更或正在回填，未删除事实。', 'warn'); return ACTION_HANDLED; }
        setNotice('✓ 已删除该条记忆', 'ok');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'repairNpc') {
        const id=selectedNpcId;
        if(!id) throw Error('请选择要补缺的人物');
        const mode=root()?.querySelector('[data-wb="npcRepairMode"]')?.value||'smart';
        if(!await confirmChange('为角色补缺？', '为「'+id+'」进行'+(mode==='full'?'完整扫描':'智能筛选')+'补缺？将调用建图与回填接口，可能产生 API 费用。已保存记忆不会覆盖。','开始补缺',{danger:false})) return ACTION_HANDLED;
        await actions.repairNpc(id,mode);
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'restoreCompactedFact') {
        const factId = button.dataset.factId || '';
        if (!factId || typeof actions?.restoreCompactedFact !== 'function') return ACTION_HANDLED;
        const ok = await actions.restoreCompactedFact(factId);
        if (ok) {
            setNotice('✓ 已恢复该记忆重新参与常规召回', 'ok');
            return ACTION_NEEDS_REFRESH;
        }
        return ACTION_HANDLED;
    }
    if (action === 'restoreAllCompacted') {
        if (typeof actions?.restoreAllCompactedFacts !== 'function') return ACTION_HANDLED;
        const count = await actions.restoreAllCompactedFacts();
        setNotice(count > 0 ? `✓ 已恢复全部 ${count} 条休眠记忆重新参与常规召回` : '当前没有休眠记忆需要恢复', count > 0 ? 'ok' : 'muted');
        return count > 0 ? ACTION_NEEDS_REFRESH : ACTION_HANDLED;
    }
    if (action === 'compactTransient') {
        if (typeof actions?.compactLowValueMemories !== 'function') return ACTION_HANDLED;
        const res = await actions.compactLowValueMemories({ minAgeFloors: 24, minFactsThreshold: 60, maxCompactPerRun: 24 });
        setNotice(res?.compacted > 0
            ? `✓ 已将 ${res.compacted} 条老化临时记忆移入休眠（原记录完整保留，随时可恢复）`
            : '当前没有符合条件的老化临时记忆需要精简', res?.compacted > 0 ? 'ok' : 'info');
        return res?.changed ? ACTION_NEEDS_REFRESH : ACTION_HANDLED;
    }
    if (action === 'stopNpcRepair') {
        await actions.stop();
        return ACTION_NEEDS_REFRESH;
    }
    return null;
}

async function handleMatrixPanelAction({ action, button, panel }) {
    if (action === 'openRoleChart' || action === 'showRelations' || action === 'showKnowledge') {
        matrixSection = action === 'showKnowledge' ? 'knowledge' : 'relations';
        closeMatrixDetail({keepEditor: true});
        if (action === 'openRoleChart') {
            relationFocusId = button.dataset.focusId || actions.getState().inspector?.persona?.id || '';
            relationFloor = null;
            switchTab('matrix');
        } else {
            renderMatrixTab();
        }
        return ACTION_HANDLED;
    }
    if (action === 'gotoMatrix') {
        matrixSection = 'knowledge';
        switchTab('matrix');
        renderMatrixTab();
        return ACTION_HANDLED;
    }
    if (action === 'refreshMatrix') {
        renderMatrixTab();
        setNotice('✓ 知情矩阵已刷新', 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'setMatrixView') {
        const nextView = button.dataset.matrixView === 'table' ? 'table' : 'cards';
        closeMatrixDetail({ keepEditor: true });
        matrixViewMode = nextView;
        renderMatrixTab();
        return ACTION_HANDLED;
    }
    if (action === 'closeMatrixDetail') {
        closeMatrixDetail();
        return ACTION_HANDLED;
    }
    if (action === 'toggleNarratorBackground') {
        const chatId = button.dataset.chatId || '';
        const factId = button.dataset.factId || '';
        const enable = button.dataset.enabled !== 'true';
        const isSecret = button.dataset.secret === 'true';
        if (!factId || typeof actions?.setNarratorBackground !== 'function') return ACTION_HANDLED;
        let secretConfirmed = false;
        if (enable && isSecret) {
            secretConfirmed = await confirmChange(
                '启用秘密旁白背景？',
                '将这条秘密事实设为旁白背景后，相关场景的旁白可能会在 <narrator_memory> 中引用它（角色本身仍须独立获知）。确认启用？',
                '确认启用'
            );
            if (!secretConfirmed) return ACTION_HANDLED;
        }
        button.disabled = true;
        try {
            const detail=panel.querySelector('[data-state="matrixDetail"]');
            const edit=matrixEdits.get(detail);
            const current=actions.inspectKnowledge?.('',factId);
            if (matrixFilters.asOf!==null || edit?.factId!==factId || current?.chatId!==chatId ||
                edit.stamp!==knowledgeStamp(current)) throw Error('记录或分支已变化，请重新打开详情。');
            await actions.setNarratorBackground(chatId, factId, enable, secretConfirmed, current.fact);
            closeMatrixDetail();
            renderMatrixTab();
            setNotice(enable ? '✓ 已设为旁白背景（仅限旁白按需召回）' : '已撤销旁白背景标记', 'ok');
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action?.startsWith('matrix') && matrixAction(action, button)) return ACTION_HANDLED;
    if (['matrixFactInfo','matrixCell','openMatrixGrant','matrixGrant','matrixRevoke','matrixForget','saveMatrixBelief'].includes(action)) {
        const factId = button.dataset.factId;
        const curState = actions.getState();
        const liveChatId = curState?.inspector?.chatId || '';
        const targetChatId = button.dataset.chatId;
        const detail = panel?.querySelector('[data-state="matrixDetail"]');
        if (!factId || !detail) return ACTION_HANDLED;
        if (targetChatId && liveChatId !== targetChatId) {
            closeMatrixDetail({ detail });
            setNotice('聊天已切换，请重新选择。', 'warn');
            renderMatrixTab();
            return ACTION_HANDLED;
        }
        const npcId = button.dataset.npcId || '';
        const fallback = {messageId:Number(button.dataset.floor || 0), content:button.dataset.factText || ''};
        const historical = matrixFilters.asOf !== null;
        const readOnly = historical;
        if (action==='matrixFactInfo') {
            const item=actions.inspectKnowledge?.('',factId,matrixFilters.asOf);
            if (item?.fact && item.chatId===liveChatId) matrixFactInfo(detail,curState,item);
            return ACTION_HANDLED;
        }
        if (readOnly && action !== 'matrixCell') return ACTION_HANDLED;
        const item = actions.inspectKnowledge?.(npcId, factId, matrixFilters.asOf);
        if (action === 'matrixCell') {
            if (!npcId || (actions.inspectKnowledge && !item?.cell)) return ACTION_HANDLED;
            const f = item?.fact ?? fallback, c = item?.cell;
            matrixDetailChatId = liveChatId;
            detail.hidden = false;
            detail.scrollTop = 0;
            const evidence = matrixEvidenceHtml(f,npcId,c || {sourceType:button.dataset.sourceLabel,learnedAtMsg:f.messageId},item || {});
            const known = c && !['revoked','forgotten','invalid','unknown'].includes(c.status);
            const keys = `data-chat-id="${escapeHtml(liveChatId)}" data-npc-id="${escapeHtml(npcId)}" data-fact-id="${escapeHtml(factId)}"`;
            detail.innerHTML = `<div class="egm-mx-detail-inner">
                ${evidence}
                ${known && item ? beliefPanel(npcId,factId,matrixFilters.asOf,curState,keys,item) : ''}
                <div class="egm-actions">
                ${!readOnly && !f.sourceDeleted ? `<button class="menu_button egm-btn-sm" type="button" data-action="openMatrixGrant" ${keys}>${known?'编辑知情':'重新授权'}</button>` : ''}
                ${!readOnly && !f.sourceDeleted && known ? `<button class="menu_button egm-btn-sm" type="button" data-action="matrixForget" ${keys}>从当前楼忘记</button>
                <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="matrixRevoke" ${keys}>更正为从未知晓</button>` : ''}
                </div></div>`;
            matrixEdits.set(detail,{stamp:knowledgeStamp(item),selected:npcId,factId});
            detail.scrollIntoView?.({block:'nearest'});
            return ACTION_HANDLED;
        }
        if (curState?.running) { setNotice('记忆任务进行中，暂时无法修改。','warn'); return ACTION_HANDLED; }
        if (action === 'openMatrixGrant') { matrixGrantForm(detail,curState,factId,npcId,fallback); return ACTION_HANDLED; }
        const edit = matrixEdits.get(detail);
        const stale = () => { setNotice('该记录或分支已经发生变化，请重新打开详情。','warn'); return ACTION_HANDLED; };
        if (!edit || edit.factId !== factId) return stale();
        if (action === 'saveMatrixBelief') {
            if (!npcId || edit.selected !== npcId || knowledgeStamp(item)!==edit.stamp) return stale();
            const field = k => String(detail.querySelector('[data-belief-field="'+k+'"]')?.value ?? '').trim();
            const targetNpcId=field('targetNpcId'), stance=field('stance'), evidence=field('evidence');
            const observedAtMsg=Number(field('observedAtMsg'));
            if (!targetNpcId || !Object.hasOwn(beliefLabels,stance) || (stance!=='clear' && !evidence))
                { setNotice('请选择对方并填写判断依据。','warn'); return ACTION_HANDLED; }
            if (!field('observedAtMsg') || !Number.isInteger(observedAtMsg) || observedAtMsg < item.cell.learnedAtMsg || observedAtMsg>item.maxFloor)
                { setNotice('判断形成时间应在本人获知与当前楼之间。','warn'); return ACTION_HANDLED; }
            const ok = await actions.setBelief(npcId,factId,{targetNpcId,stance,evidence,observedAtMsg});
            if (!ok) { setNotice('记录未写入，请核对分支和依据。','warn'); return ACTION_HANDLED; }
            setNotice(stance==='clear'?'已清除此判断。':'已保存主观判断，对方知情权不变。','ok');
        } else if (action === 'matrixGrant') {
            const value = key => String(detail.querySelector('[data-grant-field="'+key+'"]')?.value || '').trim();
            const dest = value('npcId');
            if (!dest) { setNotice('请选择目标角色。','warn'); return ACTION_HANDLED; }
            const now = actions.inspectKnowledge?.(dest,factId);
            if (actions.inspectKnowledge && (edit.selected !== dest || !now || knowledgeStamp(now) !== edit.stamp)) return stale();
            const learnedAtMsg = Number(value('learnedAtMsg'));
            const sourceType = value('sourceType') || 'WITNESS';
            const byWord = ['HEARSAY','RUMOR_FALSE'].includes(sourceType);
            const confidence = value('confidence') ? Number(value('confidence')) : null;
            if (value('learnedAtMsg') && (!Number.isInteger(learnedAtMsg) || learnedAtMsg < edit.floor || learnedAtMsg > edit.current))
                { setNotice('获知时间应在事实发生楼与当前楼之间。','warn'); return ACTION_HANDLED; }
            if (confidence !== null && !(confidence>=0 && confidence<=1)) { setNotice('可信度应在 0 到 1 之间。','warn'); return ACTION_HANDLED; }
            const opts = {sourceType, replace: value('mode')!=='append', distortedContent:value('distortedContent') || null,
                sourceNpc:byWord ? value('sourceNpc') || null : null,
                learnedAtMsg:value('learnedAtMsg') ? learnedAtMsg : edit.current,confidence};
            const ok = await actions.grantManualKnowledge?.(dest,factId,opts);
            if (!ok) { setNotice('未能授权，请核对角色、来源和获知楼层。','warn'); return ACTION_HANDLED; }
            setNotice(`✓ 已授予「${dest}」知情权`, 'ok');
        } else {
            if (!npcId || edit.selected !== npcId || knowledgeStamp(item) !== edit.stamp) return stale();
            if (action === 'matrixForget') {
                if (!await confirmChange('从当前楼忘记？',`从第 ${item.maxFloor} 楼起让「${npcId}」忘记此事？之前的认知和已传出的消息仍保留。`, '确认忘记')) return ACTION_HANDLED;
                const ok = await actions.revokeNpcFact?.(npcId, factId, {mode:'forget'});
                if (!ok) { setNotice('未能写入遗忘记录。','warn'); return ACTION_HANDLED; }
                setNotice('已从当前楼起忘记。', 'ok');
            } else {
                if (!await confirmChange('撤销知情？', correctionWarning(npcId,factId), '撤销知情')) return ACTION_HANDLED;
                const revoked = await actions.revokeNpcFact?.(npcId, factId);
                if (!revoked) { setNotice('未能撤销，记录可能已经变化。','warn'); return ACTION_HANDLED; }
                setNotice(`✓ 已更正「${npcId}」的知情记录`, 'ok');
            }
        }
        closeMatrixDetail({ detail });
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    return null;
}

async function handleLogsAndJudgeAction({ action, button, panel }) {
    if (action === 'applyLogFeedback') {
        const logId = button.dataset.logId || '';
        if (!logId || typeof actions?.applyJudgeFeedbackForLog !== 'function') return ACTION_HANDLED;
        const res = await actions.applyJudgeFeedbackForLog(logId);
        if (res?.changed) {
            const bits = [];
            if (res.hitsBoosted) bits.push(`命中强化 ${res.hitsBoosted}`);
            if (res.triggersAdded) bits.push(`学词 +${res.triggersAdded}`);
            if (res.avoidAdded) bits.push(`避雷 +${res.avoidAdded}`);
            if (res.noiseUpdated) bits.push(`降噪 ${res.noiseUpdated}`);
            if (res.staleUpdated) bits.push(`过时 ${res.staleUpdated}`);
            if (res.leaksFlagged) bits.push(`越界告警 ${res.leaksFlagged}`);
            if (res.aliasesAdded) bits.push(`代称 +${res.aliasesAdded}`);
            if (res.hitsReset) bits.push(`恢复 ${res.hitsReset}`);
            setNotice(`✓ 闭环反哺完成（${bits.join(' · ') || '已更新权重'}）`, 'ok');
        } else {
            setNotice('本条日志无可写回的新增触发词或反馈权重', 'muted');
        }
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'compareLogRecall') {
        const logId = button.dataset.logId || '';
        if (!logId || typeof actions?.compareRecallLog !== 'function') return ACTION_HANDLED;
        const res = await actions.compareRecallLog(logId);
        const box = panel?.querySelector(`[data-log-compare="${CSS?.escape ? CSS.escape(logId) : logId}"]`);
        if (box && res) {
            const promoted = Array.isArray(res.promoted) ? res.promoted : [];
            const demoted = Array.isArray(res.demoted) ? res.demoted : [];
            const head = `<div><strong>反哺后本地重演对比</strong>（原选入 ${res.beforeCount} 条 → 现选入 ${res.afterCount} 条 · 保留 ${res.keptCount} 条）</div>`;
            const upHtml = promoted.length
                ? promoted.map(it => `<div class="egm-compare-row is-up"><span>+ 新进前排</span><span>#${escapeHtml(String(it.messageId))} [${escapeHtml(it.shortId || it.factId)}] (${(Number(it.score) || 0).toFixed(3)}) ${escapeHtml(it.effectiveText || '')}</span></div>`).join('')
                : '';
            const downHtml = demoted.length
                ? demoted.map(it => `<div class="egm-compare-row is-down"><span>− 降出前排</span><span>#${escapeHtml(String(it.messageId))} [${escapeHtml(it.shortId || it.factId)}] ${escapeHtml(it.effectiveText || '')}</span></div>`).join('')
                : '';
            const sameHtml = (!promoted.length && !demoted.length)
                ? '<div class="egm-hint-text" style="margin:0;">当前权重下选入集合未变化（得分已按最新反馈重算）。</div>'
                : '';
            box.innerHTML = `${head}${upHtml}${downHtml}${sameHtml}`;
            box.hidden = false;
        }
        setNotice(`✓ 重演对比完成（新进 ${res?.promoted?.length || 0} · 降出 ${res?.demoted?.length || 0}）`, 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'applyTuningTip') {
        const rawPatch = button.dataset.tipPatch || '';
        if (!rawPatch || typeof actions?.saveConfig !== 'function') return ACTION_HANDLED;
        let patch = null;
        try { patch = JSON.parse(rawPatch); } catch { patch = null; }
        if (!patch || typeof patch !== 'object') return ACTION_HANDLED;
        await actions.saveConfig(patch);
        setNotice(`✓ 已应用调优建议：${button.textContent.trim()}`, 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'removeLearnedAlias') {
        const term = button.dataset.aliasTerm || '';
        const npcId = button.dataset.aliasNpc || '';
        if (!term || typeof actions?.removeLearnedAlias !== 'function') return ACTION_HANDLED;
        const ok = await actions.removeLearnedAlias(term, npcId);
        if (ok) {
            setNotice(`✓ 已移除${npcId ? `「${npcId}」的` : ''}学习代称「${term}」`, 'ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'runPlayground') {
        if (typeof actions?.runRecallPlayground !== 'function') return ACTION_HANDLED;
        const pgMode = panel?.querySelector('[data-pg="mode"]')?.value || 'single';
        const pgSpeaker = panel?.querySelector('[data-pg="speaker"]')?.value || '';
        const pgLocation = String(panel?.querySelector('[data-pg="location"]')?.value || '').trim();
        const pgQuery = String(panel?.querySelector('[data-pg="query"]')?.value || '').trim();
        const resBox = panel?.querySelector('[data-pg="result"]');
        if (!resBox) return ACTION_HANDLED;
        const res = await actions.runRecallPlayground({
            isSceneMode: pgMode === 'scene',
            speaker: pgSpeaker,
            currentLocation: pgLocation,
            queryText: pgQuery
        });
        const items = Array.isArray(res?.items) ? res.items : [];
        const woken = Array.isArray(res?.wokenCommitments) ? res.wokenCommitments : [];
        const reunions = Array.isArray(res?.reunionAnchors) ? res.reunionAnchors : [];
        const summaryHtml = `<div class="egm-ta-pills" style="margin-bottom:6px;">
          <span class="egm-ta-pill is-accent">${res.isSceneMode ? `群像：${escapeHtml((res.sceneNpcs || []).join('、') || '空')}` : `单角色：${escapeHtml(res.speaker || '')}`}</span>
          <span class="egm-ta-pill is-ok">命中 ${items.length} 条 · 预算选入 ${items.filter(it => it.emitted).length} 条</span>
          ${woken.length ? `<span class="egm-ta-pill is-warn">${egIcon('mark')}唤醒约定 ${woken.length} 条</span>` : ''}
          ${reunions.length ? `<span class="egm-ta-pill is-info">${egIcon('clock')}重逢锚定 ${reunions.map(r => `${escapeHtml(r.npcId)} 缺席${r.gapFloors}楼`).join('、')}</span>` : ''}
          <span class="egm-ta-pill">${formatSeconds(res.elapsedMs ?? 0)}</span>
        </div>`;
        const wokenHtml = woken.length
            ? `<div class="egm-pg-woken" data-memory-kind="promise">${woken.map(w => `<div>${egIcon('mark')}[${escapeHtml(w.npcId)}] ${escapeHtml(w.content)} <span style="opacity:.75;">（${escapeHtml((w.reasons || []).join(' / '))}）</span></div>`).join('')}</div>`
            : '';
        const listHtml = items.length
            ? items.slice(0, 10).map((it, i) => {
                const b = it.scoreBreakdown || {};
                const extra = queryBoostLabels(b);
                if (b.learnedTriggerHit) extra.push('学词+0.12');
                if (b.noisePenalty > 0) extra.push(`降噪-${b.noisePenalty}`);
                return `<div class="egm-pg-item" data-memory-kind="${memoryKind(it)}">${recallKindBadge(it)} <span>#${i + 1} [第${it.messageId}楼 · 分${(Number(it.score) || 0).toFixed(3)}${extra.length ? ` · ${extra.join('/')}` : ''}] ${escapeHtml(it.effectiveText || '')}</span></div>`;
            }).join('')
            : '<div class="egm-hint-text" style="margin:4px 0;">未召回相关活跃事实。</div>';
        resBox.hidden = false;
        resBox.innerHTML = `${summaryHtml}${wokenHtml}<div class="egm-pg-items">${listHtml}</div><details class="egm-log-prompt-details" style="margin-top:6px;"><summary>查看实际生成的注入提示词（${(res.prompt || '').length} 字）</summary><pre class="egm-pg-pre">${escapeHtml(res.prompt || '（空，不注入）')}</pre></details>`;
        setNotice(`✓ 沙盒模拟完成（${formatSeconds(res.elapsedMs ?? 0)}）`, 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'prefillExplainLog') {
        const logId = button.dataset.logId || '';
        const data = actions?.getLogs?.();
        const entry = Array.isArray(data?.entries) ? data.entries.find(e => e?.id === logId) : null;
        const pgDetails = panel?.querySelector('[data-fold="recallPlayground"]');
        if (pgDetails) pgDetails.open = true;
        if (entry) {
            const spSel = panel?.querySelector('[data-pg="speaker"]');
            const qInput = panel?.querySelector('[data-pg="query"]');
            const tInput = panel?.querySelector('[data-pg="explainTarget"]');
            const speaker = entry.isSceneMode ? (entry.sceneNpcs?.[0] || '') : (entry.speaker || '');
            if (spSel && speaker) {
                if ([...spSel.options].some(o => o.value === speaker)) spSel.value = speaker;
            }
            if (qInput) qInput.value = String(entry.queryText || '').slice(0, 240);
            if (pgDetails) pgDetails.dataset.explainLogId = logId;
            pgDetails?.scrollIntoView?.({ block: 'nearest' });
            tInput?.focus?.();
            setNotice('已填入该轮角色与提问，请输入要排查的关键词、编号或 #楼号', 'info');
        }
        return ACTION_HANDLED;
    }
    if (action === 'explainRecallMiss' || action === 'restoreExplainedFact') {
        if (action === 'restoreExplainedFact') {
            const factId = button.dataset.factId || '';
            if (factId && typeof actions?.restoreCompactedFact === 'function') {
                await actions.restoreCompactedFact(factId);
                roleDetails.clear();
                setNotice('✓ 已恢复常规召回，正在重新排查…', 'ok');
            }
        }
        if (typeof actions?.explainRecallMiss !== 'function') return ACTION_HANDLED;
        const pgDetails = panel?.querySelector('[data-fold="recallPlayground"]');
        const pgSpeaker = panel?.querySelector('[data-pg="speaker"]')?.value || '';
        const pgQuery = String(panel?.querySelector('[data-pg="query"]')?.value || '').trim();
        const target = String(panel?.querySelector('[data-pg="explainTarget"]')?.value || '').trim();
        const logId = pgDetails?.dataset?.explainLogId || '';
        const outBox = panel?.querySelector('[data-pg="explainResult"]');
        if (!outBox) return ACTION_HANDLED;
        const res = actions.explainRecallMiss({
            speaker: pgSpeaker,
            queryText: pgQuery,
            target,
            ...(logId ? { logId } : {})
        });
        outBox.hidden = false;
        if (!res?.ok) {
            outBox.innerHTML = `<div class="egm-hint-text">${escapeHtml(res?.error || '排查失败')}</div>`;
            return ACTION_HANDLED;
        }
        const badgeCls = code => code === 'selected' ? 'is-ok'
            : ['not_known_by_npc', 'in_recent_window', 'superseded', 'merged_noise'].includes(code) ? 'is-info'
            : 'is-warn';
        outBox.innerHTML = `<div class="egm-pg-explain-head"><strong>排查角色：${escapeHtml(res.npcId || '')}</strong> · 目标「${escapeHtml(res.target || '')}」</div>` +
            (res.results || []).map(item => `<div class="egm-pg-explain-item">
              <div class="egm-pg-explain-top">
                <span class="egm-ta-pill ${badgeCls(item.code)}">${escapeHtml(item.label || item.code)}</span>
                ${item.shortId ? `<span class="egm-badge">${escapeHtml(item.shortId)}${Number.isInteger(item.messageId) ? ` · #${item.messageId}楼` : ''}</span>` : ''}
                ${item.canRestore && item.factId ? `<button type="button" class="egm-pill-btn" data-action="restoreExplainedFact" data-fact-id="${escapeHtml(item.factId)}">一键恢复召回</button>` : ''}
                ${item.factId && res.npcId ? `<button type="button" class="egm-pill-btn" data-action="matrixFocusRole" data-npc-id="${escapeHtml(res.npcId)}" data-fact-id="${escapeHtml(item.factId)}" data-short-id="${escapeHtml(item.shortId || item.factId)}">看矩阵</button>` : ''}
              </div>
              ${item.content ? `<div class="egm-pg-explain-text">${escapeHtml(item.content)}</div>` : ''}
              <div class="egm-pg-explain-detail">${escapeHtml(item.detail || '')}</div>
              ${item.hint ? `<div class="egm-pg-explain-hint">${escapeHtml(item.hint)}</div>` : ''}
            </div>`).join('');
        return ACTION_HANDLED;
    }
    if (action === 'dismissGuardFinding') {
        if (typeof actions?.dismissGuardFinding === 'function') {
            const floor = Number(button.dataset.floor);
            const recordId = button.dataset.recordId || '';
            const logId = button.dataset.logId || '';
            actions.dismissGuardFinding({ floor: Number.isFinite(floor) ? floor : null, recordId, logId });
            setNotice('已忽略本次守卫告警并取消自动校准', 'info');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'armGuardRegenerate') {
        if (typeof actions?.armGuardRegenerate === 'function') {
            const floor = Number(button.dataset.floor);
            const recordId = button.dataset.recordId || '';
            const logId = button.dataset.logId || '';
            const res = actions.armGuardRegenerate({ floor: Number.isFinite(floor) ? floor : null, recordId, logId });
            setNotice(res?.ok ? (res.message || '纠偏校准已就绪') : (res?.error || '无法启用纠偏重生成'), res?.ok ? 'ok' : 'warn');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'toggleLogMore') {
        setLogMoreOpen(panel, !logMoreOpen);
        return ACTION_HANDLED;
    }
    if (action === 'jumpLiveLog') {
        const logId = button.dataset.logId || '';
        const logKind = button.dataset.logKind || '';
        showLogEntry(logId, { kind: logKind });
        return ACTION_HANDLED;
    }
    if (action === 'showFlow') {
        switchTab('logs');
        const section=root()?.querySelector('[data-fold="flow"]');
        if (section) {
            section.open = true;
            section.querySelector('summary')?.scrollIntoView?.({ block: 'nearest' });
        }
        return ACTION_HANDLED;
    }
    if (action === 'retrySilentFailures' || action === 'retryFilteredFloor') {
        if (graphApiDirty()) return ACTION_HANDLED;
        const one=action==='retryFilteredFloor';
        const q=logSearchQuery.trim();
        if (one && !/^#\d+$/.test(q)) return ACTION_HANDLED;
        const count = actions.retrySilentFailures(one ? Number(q.slice(1)) : null);
        setNotice(count ? `已安排重试 ${count} 楼` : '没有可重试的原始楼层', count ? 'info' : 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'filterFlow') {
        button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed')!=='true'));
        renderLogsTab();
        return ACTION_HANDLED;
    }
    if (action === 'copyFlow') {
        const info=actions.getLogs();
        const rows=flowRows(root(),info);
        if (!rows.length) {setNotice('没有符合条件的处理记录','muted');return ACTION_HANDLED;}
        const status=actions.getState()?.inspector?.workflow;
        const header='哈罗 v'+PANEL_VERSION+' · 处理时间线 · '+(status?.paused?'已暂停':'运行中')+
            ' · 待处理 '+(status?.pending||0)+' · 版本 '+(status?.revision||0);
        const report=[header,...rows.slice().reverse().map(r=>[r.when,r.source,r.label,r.detail].filter(Boolean).join(' · '))].join('\n');
        try {
            await navigator.clipboard.writeText(report);
            setNotice('已复制 '+rows.length+' 步脱敏诊断','ok');
        } catch {setNotice('剪贴板不可用，可直接长按时间线复制','warn');}
        return ACTION_HANDLED;
    }
    if (action === 'copyApiDiagnostic') {
        const text = button.closest('[data-stage="diagnostic"]')?.querySelector('pre')?.textContent;
        if (!text) return ACTION_HANDLED;
        try {
            await navigator.clipboard.writeText(text);
            setNotice('已复制诊断', 'ok');
        } catch {
            setNotice('剪贴板不可用，请长按诊断内容复制。', 'warn');
        }
        return ACTION_HANDLED;
    }
    if (action === 'copyWriteAudit') {
        const list=button.closest('[data-state="logsList"]');
        const data=actions.getLogs();
        const entry=data.chatId===logMarkup.get(list)?.chatId &&
            data.entries.find(r=>r.id===button.dataset.logId);
        if (!entry?.stats?.writeAudit) {setNotice('该条日志已失效，请重新打开日志','warn');return ACTION_HANDLED;}
        const anonymous=button.dataset.anonymous==='true';
        try {
            await navigator.clipboard.writeText(writeLogText(entry,anonymous));
            setNotice(anonymous ? '已复制匿名诊断，已移除姓名和事实摘要' : '已复制明细，分享前请检查角色名和剧情','ok');
        } catch {setNotice('剪贴板不可用，可以长按明细选择文字','warn');}
        return ACTION_HANDLED;
    }
    if (action === 'logPage') {
        syncExpandedLogDetailsFromDom();
        logPage = Number(button.dataset.page) || 0;
        renderLogsTab();
        root()?.querySelector('[data-state="logsList"]')?.scrollIntoView?.({block:'start'});
        return ACTION_HANDLED;
    }
    if (action === 'setLogFilter') {
        logPage = 0;
        logFilter = button.dataset.logFilter || 'all';
        renderLogsTab();
        return ACTION_HANDLED;
    }
    if (action === 'judgeLog') {
        const logId = button.dataset.logId || '';
        if (!logId || typeof actions?.judgeRecallLog !== 'function') return ACTION_HANDLED;
        syncExpandedLogDetailsFromDom();
        button.disabled = true;
        try {
            const res = await actions.judgeRecallLog(logId);
            renderLogsTab();
            if (res?.aiEval?.status === 'done') {
                setNotice('✓ AI 召回评分完成', 'ok');
            } else {
                setNotice('AI 召回评分已取消', 'warn');
            }
        } catch (err) {
            renderLogsTab();
            setNotice('AI 评分失败：' + (err?.message || String(err)), 'error', 0);
        }
        return ACTION_HANDLED;
    }
    if (action === 'judgePendingLogs') {
        if (typeof actions?.judgePendingRecalls !== 'function') return ACTION_HANDLED;
        syncExpandedLogDetailsFromDom();
        try {
            const res = await actions.judgePendingRecalls({ limit: 10 });
            renderLogsTab();
            if (!res?.total) {
                setNotice('当前没有待评分的召回记录', 'muted');
            } else if (res.aborted) {
                setNotice(`已停止批量评分（成功 ${res.succeeded}/${res.total}）`, 'warn');
            } else {
                setNotice(`✓ 批量 AI 评分完成：成功 ${res.succeeded}/${res.total}${res.failed ? `，失败 ${res.failed}` : ''}`, res.failed ? 'warn' : 'ok');
            }
        } catch (err) {
            renderLogsTab();
            setNotice('批量 AI 评分失败：' + (err?.message || String(err)), 'error', 0);
        }
        return ACTION_HANDLED;
    }
    if (action === 'stopJudgeLogs') {
        actions?.stopRecallJudge?.();
        setNotice('正在停止批量 AI 评分…', 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'refreshLogs') {
        setLogMoreOpen(panel, false);
        renderLogsTab();
        setNotice('✓ 日志已刷新', 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'clearLogs') {
        setLogMoreOpen(panel, false);
        if (!await confirmChange('清空日志？','将清空当前聊天的记忆操作与召回评分日志。已记录的记忆和召回次数会保留。','清空日志')) return ACTION_HANDLED;
        actions?.clearLogs?.();
        logDetailOpenState.clear();
        logPromptOpenState.clear();
        renderLogsTab();
        setNotice('✓ 已清空当前聊天日志', 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'exportRatedLogs' || action === 'exportAllLogs') {
        setLogMoreOpen(panel, false);
        const onlyRated = action === 'exportRatedLogs';
        if (!actions?.exportRecallLogs) throw new Error('当前版本暂不支持导出日志');
        const exported = actions.exportRecallLogs({ onlyRated });
        const qCount = Array.isArray(exported?.payload?.queries) ? exported.payload.queries.length : 0;
        if (onlyRated && qCount === 0) {
            setNotice('当前还没有已 AI 评分的召回记录', 'warn');
            return ACTION_HANDLED;
        }
        triggerJsonDownload(exported.filename, exported.json);
        setNotice(onlyRated ? `✓ 已导出 ${qCount} 条评分召回用例` : `✓ 已导出日志（含 ${qCount} 条召回记录）`, 'ok');
        return ACTION_HANDLED;
    }
    return null;
}

async function handleTransamAndAuditAction({ action, button }) {
    if (action === 'inspectTransam' || action === 'syncTransam') {
        const curState = actions.getState?.() || {};
        const curSettings = curState.settings || {};
        const curRep = curState.inspector?.transam?.report;
        const isCoexistBefore = curSettings.transamArchivePolicy === 'coexist';
        const curCoexistReady = Boolean(isCoexistBefore && curRep && Number(curRep.units) > 0 && transamCoexistReady(curRep));
        const curPendingBackdrops = isCoexistBefore && curSettings.coexistApiRefine !== false && hasUsableCoexistAnalysisApi(curSettings)
            ? (Number(curRep?.coexistBackdrops?.pending) || 0)
            : 0;
        const isBackdropOnly = Boolean(curCoexistReady && curPendingBackdrops > 0);
        if (action === 'syncTransam') {
            if (isBackdropOnly ? analysisApiDirty() : graphApiDirty()) {
                setNotice(isBackdropOnly ? '请先保存记忆分析所用的接口设置' : '请先保存自定义接口设置再运行', 'warn');
                return ACTION_HANDLED;
            }
            const confirmTitle = isBackdropOnly ? `生成 ${curPendingBackdrops} 条精细宏观底稿？` : '同步三红归档？';
            const confirmBody = isBackdropOnly
                ? '使用记忆分析副 API 对待处理的三红大总结做一次性“公开宏观底稿 / 受控私密子句”拆分，并缓存进当前聊天图谱。后续出站 0ms 复用，不会重复回填旧楼层。'
                : '检查三红归档，补齐提取不完整或未建图的回复。已完整处理或无新增事实的回复将自动跳过。';
            const confirmBtn = isBackdropOnly ? '开始生成' : '开始同步';
            if (!await confirmChange(confirmTitle, confirmBody, confirmBtn, { danger: false })) return ACTION_HANDLED;
        }
        const report = await (action === 'inspectTransam' ? actions.inspectTransam() : actions.syncTransam());
        const curPanel = root();
        curPanel?.querySelectorAll('[data-state="transamReport"]').forEach(el => {
            el.hidden = false;
            el.textContent = JSON.stringify(report, null, 2);
        });
        curPanel?.querySelectorAll('[data-state="transamRawWrap"]').forEach(el => {
            el.hidden = false;
        });
        const afterState = actions.getState?.() || curState;
        const afterSettings = afterState.settings || curSettings;
        const afterCoexist = afterSettings.transamArchivePolicy === 'coexist';
        const afterCoexistReady = Boolean(afterCoexist && report && Number(report.units) > 0 && transamCoexistReady(report));
        const bdRes = report?.coexistBackdropResult || null;
        if (report?.syncOutcome === 'input_only' || (action === 'inspectTransam' && !report?.units && report?.inputOnlyUnits && !report?.stale)) {
            setNotice('归档仅含用户输入，无需单独回填', 'muted');
        } else if (report?.syncOutcome === 'backdrop_failed') {
            const errMsg = bdRes?.lastError || '请检查记忆分析接口配置或模型返回格式';
            setNotice(`精细宏观底稿生成失败：${errMsg}（当前继续使用本地 0-API 规则安全兜底）`, 'warn', 0);
        } else if (action === 'syncTransam' && afterCoexist && bdRes?.processed > 0) {
            const failNote = bdRes.failed > 0
                ? `；另有 ${bdRes.failed} 条失败（${bdRes.lastError || '请检查记忆分析接口'}）`
                : '（已缓存进图谱，出站 0ms 复用）';
            setNotice(`✓ 已生成 ${bdRes.processed} 条精细宏观底稿${failNote}`, bdRes.failed > 0 ? 'warn' : 'ok', bdRes.failed > 0 ? 0 : undefined);
        } else if (report?.syncOutcome === 'no_new_facts' || (action === 'inspectTransam' && report?.noFactsUnits && transamFullyCovered(report))) {
            setNotice(`✓ ${transamArchiveSummary(report)}${transamRetainedSummary(report)}，无需重复提取`, 'ok');
        } else if (action === 'inspectTransam') {
            if (report?.noBook) {
                setNotice('✓ 基础联动诊断完成（当前聊天尚未绑定三红总结书）', 'ok');
            } else if (!Number(report?.units)) {
                setNotice('✓ 联动诊断完成：当前总结书中尚无有效归档单元（0 条）', 'muted');
            } else if (afterCoexistReady) {
                const pend = afterSettings.coexistApiRefine !== false && hasUsableCoexistAnalysisApi(afterSettings)
                    ? (Number(report?.coexistBackdrops?.pending) || 0)
                    : 0;
                setNotice(pend > 0
                    ? `✓ 协同共存就绪（保留 ${report.units} 单元）· 另有 ${pend} 条宏观底稿可生成`
                    : `✓ 协同共存就绪（保留 ${report.units} 单元，出站自动防剧透）`, 'ok');
            } else if (afterCoexist) {
                const unbuilt = transamUnbuiltActionable(report);
                const detail = [];
                if (report.stale > 0) detail.push(`过期 ${report.stale} 条`);
                if (unbuilt.length > 0) detail.push(`未建图 ${unbuilt.length} 楼`);
                setNotice(`协同共存待补：${detail.join(' · ') || transamOutstanding(report)}`, 'warn');
            } else if (!transamFullyCovered(report)) {
                setNotice(`${transamArchiveSummary(report)} · ${transamOutstanding(report)}${transamGapBreakdown(report)}`, 'warn');
            } else {
                setNotice(`✓ 联动诊断完成：归档已全覆盖（${report.converted || 0}/${report.units}）`, 'ok');
            }
        } else if (afterCoexistReady && report?.syncOutcome === 'already_covered') {
            setNotice('✓ 协同共存已就绪，无需重复处理', 'ok');
        } else if (!afterCoexistReady && report?.gapFloors?.length && !['busy', 'aborted'].includes(report.syncOutcome)) {
            const gaps = afterCoexist ? transamUnbuiltActionable(report) : report.gapFloors;
            if (gaps.length) {
                setNotice(`仍有 ${gaps.length} 条回复待补（#${gaps.slice(0,6).join('、#')}${gaps.length > 6 ? '…' : ''}）${afterCoexist ? '' : transamGapBreakdown(report)}`, 'warn');
            } else {
                setNotice('✓ 协同共存已就绪', 'ok');
            }
        } else if (report?.syncOutcome === 'already_covered') {
            setNotice('✓ 实时图谱已全覆盖，无需重复抽取', 'ok');
        } else if (report?.syncOutcome === 'synced') {
            setNotice(report.noFactsUnits
                ? `✓ 三红缺口已补齐${transamRetainedSummary(report)}`
                : '✓ 三红缺口已补齐并完成交接', 'ok');
        } else if (report?.syncOutcome === 'unverified') {
            setNotice(report.units ? '归档尚未全部核验，请检查待补或过期的来源' : '总结书暂无可核验的归档，未完成交接', 'warn');
        } else if (report?.syncOutcome === 'busy') {
            setNotice('三红大总结正在运行，本次未同步', 'warn');
        } else if (report?.syncOutcome === 'aborted') {
            setNotice('三红大总结同步已停止', 'warn');
        } else {
            setNotice('三红大总结未执行同步', 'warn');
        }
        refreshMemoryPanel();
        if (action === 'syncTransam' && afterCoexist && (bdRes?.processed > 0 || bdRes?.failed > 0)) {
            const bdWrap = root()?.querySelector('[data-state="overviewTaBackdrops"]');
            if (bdWrap && !bdWrap.hidden) bdWrap.open = true;
        }
        return ACTION_HANDLED;
    }
    if (action === 'forceRefreshBackdrops') {
        if (analysisApiDirty()) {
            setNotice('请先保存记忆分析所用的接口设置', 'warn');
            return ACTION_HANDLED;
        }
        if (!await confirmChange(
            '全部重新生成精细宏观底稿？',
            '将使用当前记忆分析接口重新拆分本聊天的所有三红归档宏观底稿并覆盖旧缓存。',
            '开始重新生成',
            { danger: false }
        )) return ACTION_HANDLED;
        const res = await actions.refreshCoexistBackdrops?.({ force: true });
        const bdRes = res?.coexistBackdropResult || {};
        if (bdRes.processed > 0) {
            const failNote = bdRes.failed > 0 ? `；另有 ${bdRes.failed} 条失败（${bdRes.lastError || '请检查记忆分析接口'}）` : '';
            setNotice(`✓ 已重新生成 ${bdRes.processed} 条精细宏观底稿${failNote}`, bdRes.failed > 0 ? 'warn' : 'ok', bdRes.failed > 0 ? 0 : undefined);
        } else if (bdRes.failed > 0 || bdRes.ok === false) {
            setNotice(`精细宏观底稿重新生成失败：${bdRes.lastError || '请检查记忆分析接口配置'}`, 'warn', 0);
        } else {
            setNotice('当前没有需要重新拆分的归档条目', 'muted');
        }
        refreshMemoryPanel();
        const bdWrap = root()?.querySelector('[data-state="overviewTaBackdrops"]');
        if (bdWrap && !bdWrap.hidden) bdWrap.open = true;
        return ACTION_HANDLED;
    }
    if (action === 'dismissLastTransamResult') {
        actions.dismissLastTransamResult?.();
        return ACTION_HANDLED;
    }
    if (action === 'acceptTransamGaps') {
        const rep = actions.getState?.()?.inspector?.transam?.report;
        const filteredSet = new Set(Array.isArray(rep?.filteredFloors) ? rep.filteredFloors : []);
        const gaps = (Array.isArray(rep?.gapFloors) ? rep.gapFloors : []).filter(fl => !filteredSet.has(fl));
        const targetDesc = gaps.length
            ? `这 ${gaps.length} 个缺口楼层（#${gaps.slice(0, 6).join('、#')}${gaps.length > 6 ? '…' : ''}）`
            : '当前残留的部分覆盖三红归档';
        if (!await confirmChange(
            '确认保留现有记忆并清除缺口提醒？',
            `将直接按当前已提取的记忆收口${targetDesc}并消除提醒与红点。不会调用任何 API、不会向未核实角色补授记忆，也不会自动隐藏原文；若之后编辑或重摇楼层，仍会重新检测。`,
            '确认忽略缺口',
            { danger: false }
        )) return ACTION_HANDLED;
        const res = await actions.acceptTransamGaps?.();
        const curPanel = root();
        curPanel?.querySelectorAll('[data-state="transamReport"]').forEach(el => {
            el.hidden = false;
            el.textContent = JSON.stringify(res, null, 2);
        });
        setNotice(
            res?.acceptedFloors?.length || res?.acceptedUnits
                ? `✓ 已保留现有记忆并清除 ${res.acceptedFloors?.length || 0} 个旧缺口楼层提醒（零 API 消耗）`
                : '✓ 当前已无需要忽略的残留缺口',
            'ok'
        );
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'releaseBlockingFloors') {
        if (!await confirmChange('释放隐藏楼层？', '释放由哈罗隐藏但阻塞三红大总结的楼层？不会影响已被三红归档隐藏的楼层。', '释放楼层', {danger:false})) return ACTION_HANDLED;
        const res = await actions.releaseBlockingHaroHiddenFloors?.();
        setNotice(res?.message || '✓ 已释放阻塞楼层', 'ok');
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'dismissPendingSync') {
        actions.dismissPendingSync?.();
        return ACTION_HANDLED;
    }
    if (action === 'dismissInvalidated') {
        actions.dismissInvalidatedBatches?.();
        return ACTION_HANDLED;
    }
    if (action === 'gotoOverview') {
        switchTab('overview');
        const focus = button.dataset.focus || '';
        const curPanel = root();
        const targetEl = focus === 'audit'
            ? (curPanel?.querySelector('[data-tabpanel="overview"] [data-action="auditMemory"]') || curPanel?.querySelector('[data-ov-section="transam"]'))
            : curPanel?.querySelector('[data-ov-section="transam"]');
        try {
            targetEl?.scrollIntoView?.({ block: 'nearest' });
            if (focus === 'audit') targetEl?.focus?.({ preventScroll: true });
        } catch { /* ignore */ }
        return ACTION_HANDLED;
    }
    if (action === 'auditMemory') {
        const report = actions.auditMemory();
        const curPanel = root();
        auditReportChatId = actions?.getState?.()?.inspector?.chatId || '';
        syncAuditOutputs(curPanel, report);
        const conflicts = Array.isArray(report?.conflicts) ? report.conflicts.length : 0;
        const evolutions = Array.isArray(report?.stateEvolutions) ? report.stateEvolutions.length : 0;
        const dupes = Array.isArray(report?.duplicates) ? report.duplicates.length : 0;
        const { suspected, structural } = auditIssueCounts(report);
        const noticeParts = [`冲突 ${conflicts} 项`, `重复 ${dupes} 项`];
        if (suspected > 0) noticeParts.push(`疑似重复 ${suspected} 项`);
        if (evolutions > 0) noticeParts.push(`演进未串链 ${evolutions} 项`);
        if (structural > 0) noticeParts.push(`结构异常 ${structural} 项`);
        const hasWarn = Boolean(conflicts || dupes || evolutions || structural || suspected);
        const ovCard = curPanel?.querySelector('[data-state="overviewAuditCard"]');
        if (ovCard) {
            if (activeTab !== 'overview') switchTab('overview');
            ovCard.hidden = false;
            setNotice(`✓ 体检完成：${noticeParts.join(' · ')}`, hasWarn ? 'warn' : 'ok');
            try { ovCard.scrollIntoView?.({ block: 'nearest' }); } catch { /* ignore */ }
            return ACTION_HANDLED;
        }
        setNotice(`✓ 体检完成：${noticeParts.join(' · ')}`, hasWarn ? 'warn' : 'ok');
        const scrollTarget = curPanel?.querySelector('[data-state="auditVisual"]')
            || curPanel?.querySelector('[data-state="auditReport"]');
        try { scrollTarget?.scrollIntoView?.({ block: 'nearest' }); } catch { /* ignore */ }
        return ACTION_HANDLED;
    }
    if (action === 'closeOverviewAudit') {
        const ovCard = root()?.querySelector('[data-state="overviewAuditCard"]');
        if (ovCard) ovCard.hidden = true;
        return ACTION_HANDLED;
    }
    if (action === 'resolveAuditDup') {
        const keepId = button.dataset.keepId || '';
        const dropId = button.dataset.dropId || '';
        if (keepId && dropId && typeof actions?.resolveAuditDuplicate === 'function') {
            const ok = await actions.resolveAuditDuplicate(keepId, dropId);
            if (!ok) {
                setNotice('未能执行去重：记忆任务运行中、聊天已切换或该条目已处理', 'warn');
                return ACTION_HANDLED;
            }
            const curPanel = root();
            const report = actions.auditMemory?.();
            if (report) syncAuditOutputs(curPanel, report);
            setNotice('✓ 已去重合并重复记忆', 'ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'resolveAuditConflict') {
        const newerId = button.dataset.newerId || '';
        const olderId = button.dataset.olderId || '';
        if (newerId && olderId && typeof actions?.resolveAuditConflict === 'function') {
            const ok = await actions.resolveAuditConflict(newerId, olderId);
            if (!ok) {
                setNotice('未能消解冲突：记忆任务运行中、聊天已切换或已存在覆盖关系', 'warn');
                return ACTION_HANDLED;
            }
            const curPanel = root();
            const report = actions.auditMemory?.();
            if (report) syncAuditOutputs(curPanel, report);
            setNotice('✓ 已消解状态冲突（保留较新状态覆盖旧状态）', 'ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'chainAuditEvolution') {
        let factIds = [];
        try { factIds = JSON.parse(button.dataset.factIds || '[]'); } catch { factIds = []; }
        if (factIds.length >= 2 && typeof actions?.chainStateEvolution === 'function') {
            const res = await actions.chainStateEvolution(factIds);
            if (!res?.ok) {
                setNotice('未能串链：记忆任务运行中、聊天已切换或该组状态已串链', 'warn');
                return ACTION_HANDLED;
            }
            const curPanel = root();
            const report = actions.auditMemory?.();
            if (report) syncAuditOutputs(curPanel, report);
            setNotice(`✓ 已按时间顺序串链 ${res.linkedCount} 处历史状态（各角色知情时间差保留）`, 'ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    if (action === 'chainAllAuditEvolutions') {
        if (typeof actions?.chainAllStateEvolutions === 'function') {
            const res = await actions.chainAllStateEvolutions();
            if (!res?.ok) {
                setNotice('未能串链：记忆任务运行中、聊天已切换或当前无待串链演进', 'warn');
                return ACTION_HANDLED;
            }
            const curPanel = root();
            const report = actions.auditMemory?.();
            if (report) syncAuditOutputs(curPanel, report);
            setNotice(`✓ 已一键串链 ${res.groupCount || 0} 组共 ${res.linkedCount} 处历史状态演进`, 'ok');
            refreshMemoryPanel();
        }
        return ACTION_HANDLED;
    }
    return null;
}

async function handleApiAndBackfillAction({ action, button, panel }) {
    if (action === 'toggleApiCard') {
        const kind = button.dataset.kind;
        if (apiKinds.includes(kind)) {
            const nextOpen = !apiExpandedState[kind];
            if (nextOpen) {
                for (const other of apiKinds) {
                    if (other !== kind && !apiDirty[other] && apiExpandedState[other]) {
                        apiExpandedState[other] = false;
                        const otherSec = panel?.querySelector(`[data-api="${other}"]`);
                        if (otherSec) setApiCardExpanded(otherSec, false);
                    }
                }
            }
            apiExpandedState[kind] = nextOpen;
            const sec = panel?.querySelector(`[data-api="${kind}"]`);
            if (sec) setApiCardExpanded(sec, apiExpandedState[kind]);
        }
        return ACTION_HANDLED;
    }
    if (action === 'vault-unlock' || action.startsWith('provider-')) {
        const kind=button.dataset.kind, section=root()?.querySelector(`[data-api="${kind}"]`);
        if(!section) return ACTION_HANDLED;
        const field=k=>section.querySelector(`[data-field="${k}"]`);
        if(apiDirty[kind]) throw Error('请先保存当前接口设置');
        button.disabled=true;
        try {
            if(action==='vault-unlock') {
                await actions.unlockProviderKey(kind,field('vaultPassphrase')?.value || '');
                setNotice('✓ 密钥已解锁','ok');
            } else {
                const op=action.slice('provider-'.length);
                const name=op==='save' ? (field('providerName')?.value || '') : (field('savedProvider')?.value || '');
                if (op === 'delete' && name) {
                    const label = kind === 'vector' ? '向量' : kind === 'analysis' ? '记忆分析' : kind === 'rerank' ? '召回精排' : '建图与回填';
                    if (!await confirmChange('删除配置档？', `将删除${label}配置档「${name}」及其密钥副本。当前使用的接口和其他配置档会保留。`, '删除配置档')) return ACTION_HANDLED;
                    if (field('savedProvider')?.value !== name || apiDirty[kind]) throw Error('接口选择已变化，请重新核对。');
                }
                const state=await actions.manageProviderProfile(kind,op,name);
                const kindProfiles = state.providerProfiles.filter(p=>p.kind===kind);
                const select=field('savedProvider');
                if(select) select.innerHTML='<option value="">选择配置档</option>'+kindProfiles.map(p=>`<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`).join('');
                const cntNode = section.querySelector('[data-state="apiProfileCount"]');
                if (cntNode) cntNode.textContent = kindProfiles.length ? `已存 ${kindProfiles.length} 个` : '暂无';
                if(op==='load') {
                    const cfg=state[kind+'Api'];
                    for(const key of ['mode','baseUrl','model','apiFormat','customSystemPrefix','maxOutputTokens']) if(field(key)) field(key).value=cfg[key] || (key==='apiFormat'?'auto':'');
                    if (field('disableThinking')) {
                        field('twinTailMode').value = cfg.twinTailMode || 'auto';
                        field('disableThinking').checked = cfg.disableThinking === true;
                        field('thinkingLevel').value = cfg.thinkingLevel || 'default';
                    }
                    if (field('stream')) field('stream').checked = cfg.stream === true;
                    for(const [key,val] of [['rememberDirect', rememberDirectChecked(cfg)],['clearKey',false]]) if(field(key)) field(key).checked=Boolean(val);
                    if(field('apiKey')) field('apiKey').value='';
                    updateApiVisibility(section, cfg.thinkingParam || 'auto');
                }
                setNotice('✓ 配置档操作成功','ok');
            }
        } finally { if(field('vaultPassphrase')) field('vaultPassphrase').value=''; button.disabled=false; }
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'importTransamSubApi') {
        const cfg = actions?.getTransAmSummaryApi?.() || actions?.getState?.()?.transamSubApi || null;
        if (!cfg) {
            setNotice('未检测到三红大总结副 API 配置', 'warn');
            return ACTION_HANDLED;
        }
        const kind = button.dataset.kind;
        const section = button.closest('.egm-api');
        if (!section) return ACTION_HANDLED;
        const field = k => section.querySelector(`[data-field="${k}"]`);
        if (field('mode')) field('mode').value = 'openai-compatible';
        if (field('apiFormat')) field('apiFormat').value = cfg.apiFormat || 'auto';
        if (field('baseUrl')) field('baseUrl').value = cfg.baseUrl || '';
        if (field('model')) field('model').value = cfg.model || '';
        // An imported endpoint may use a different provider dialect.
        updateThinkingOptions(section, 'auto');
        // 无论导入配置是否带 Key，都必须覆写表单输入框，避免残留上一服务商草稿凭证
        if (field('apiKey')) field('apiKey').value = cfg.apiKey || '';
        // Respect the user's persistence choice. A keyless import must
        // not inherit the current or older session key for the same URL.
        if (field('clearKey')) field('clearKey').checked = !cfg.apiKey;
        if (cfg.apiKey) importedApiBindings.set(section, {baseUrl:cfg.baseUrl, apiFormat:cfg.apiFormat || 'auto'});
        else importedApiBindings.delete(section);
        updateApiVisibility(section);
        apiExpandedState[kind] = true;
        setApiCardExpanded(section, true);
        apiDirty[kind] = true;
        const keyHint = !cfg.apiKey ? '未提供密钥，已勾选清除当前密钥' :
            (field('rememberDirect')?.checked ? '密钥将以明文永久保存' : '密钥仅在当前会话使用');
        setNotice(`✓ 已读取三红副 API。${keyHint}，请核对后点击「保存接口设置」。`, 'ok', 5000);
        refreshMemoryPanel();
        return ACTION_HANDLED;
    }
    if (action === 'gotoBackfill') {
        switchTab('backfill');
        return ACTION_HANDLED;
    }
    if (action === 'previewBackfill') {
        await previewBackfill(panel);
        return ACTION_HANDLED;
    }
    if (action === 'start') {
        syncBackfillPreview(panel, actions.getState(), true);
        await actions.start(root().querySelector('[name="egm-mode"]:checked')?.value || 'gap');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'stop') {
        await actions.stop();
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'reindex') {
        await actions.reindex();
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'save') {
        button.disabled = true;
        const prevLabel = button.textContent;
        button.textContent = '保存中…';
        try {
            await saveApisFromPanel('✓ 接口设置已保存', button.dataset.kind || null);
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = prevLabel;
            }
        }
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'fetch-models') {
        const kind = button.dataset.kind;
        const section = root()?.querySelector(`[data-api="${kind}"]`);
        const statusNode = section?.querySelector('[data-state="models-status"]');
        const selectNode = section?.querySelector('[data-field="fetchedModel"]');
        const modelInput = section?.querySelector('[data-field="model"]');
        if (!actions?.fetchModels) throw new Error('当前版本暂不支持拉取模型列表');
        button.disabled = true;
        const prevLabel = button.textContent;
        button.textContent = '拉取中…';
        if (statusNode) {
            statusNode.textContent = '正在拉取模型列表…';
            statusNode.dataset.kind = 'muted';
        }
        try {
            const res = await actions.fetchModels(kind, draft(kind));
            const models = Array.isArray(res?.models)
                ? res.models
                : (Array.isArray(res?.ids) ? res.ids.map(id => ({ id, label: id })) : []);
            const fmtLabel = res?.format === 'google' ? 'Google 原生' : 'OpenAI 兼容';
            if (selectNode?.isConnected) {
                if (models.length) {
                    const currentVal = String(modelInput?.value || '').trim();
                    const placeholderOpt = `<option value="">选择已拉取的模型（共 ${models.length} 个）…</option>`;
                    const opts = models.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === currentVal ? 'selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('');
                    selectNode.innerHTML = placeholderOpt + opts;
                    selectNode.hidden = false;
                } else {
                    selectNode.innerHTML = '';
                    selectNode.hidden = true;
                }
            }
            if (statusNode?.isConnected) {
                statusNode.textContent = models.length
                    ? `✓ 已拉取 ${models.length} 个模型（${fmtLabel}）`
                    : `未返回可用模型（${fmtLabel}），请手动填写模型名`;
                statusNode.dataset.kind = models.length ? 'ok' : 'warn';
            }
        } catch (error) {
            if (statusNode?.isConnected) {
                statusNode.textContent = error?.message || String(error);
                statusNode.dataset.kind = 'error';
            }
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = prevLabel;
            }
        }
        return ACTION_HANDLED;
    }
    if (action === 'savePrompt' || action === 'resetPrompt' || action === 'copyPrompt') {
        const key = button.dataset.promptKey;
        if (!key) return ACTION_HANDLED;
        const textarea = root()?.querySelector(`[data-prompt-editor="${key}"]`);
        if (action === 'copyPrompt') {
            const text = textarea ? textarea.value : '';
            if (!text) { setNotice('提示词为空', 'warn'); return ACTION_HANDLED; }
            try {
                if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
                else throw Error('当前环境不支持剪贴板 API');
                setNotice('✓ 提示词已复制', 'ok');
            } catch (err) {
                setNotice(err?.message || '复制失败，请手动全选复制', 'warn');
            }
            return ACTION_HANDLED;
        }
        if (!actions?.savePrompt) { setNotice('当前版本不支持保存自定义提示词', 'warn'); return ACTION_HANDLED; }
        button.disabled = true;
        try {
            if (action === 'resetPrompt') {
                await actions.resetPrompt(key);
                promptDrafts.delete(key);
                setNotice('✓ 已恢复默认提示词', 'ok');
            } else {
                const value = textarea ? textarea.value : '';
                const res = await actions.savePrompt(key, value);
                promptDrafts.delete(key);
                setNotice(res?.isCustom ? '✓ 自定义提示词已保存并生效' : '✓ 内容与默认一致，已切回默认提示词', 'ok');
            }
            refreshMemoryPanel();
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action === 'test' || action==='vectorLoad') {
        const kind = button.dataset.kind;
        const resultNode = root()?.querySelector(`[data-api-result="${kind}"]`);
        button.disabled = true;
        button.textContent = '测试中…';
        if (resultNode) resultNode.textContent = '';
        try {
            const result = await actions.testApi(kind, draft(kind), action==='vectorLoad');
            if (resultNode?.isConnected) resultNode.textContent = typeof result === 'string' ? result : (result?.message || '连接成功');
        } catch (error) {
            if (resultNode?.isConnected) resultNode.textContent = error?.message || String(error);
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = action==='vectorLoad'?'模拟召回':'测试连接';
                updateApiVisibility(button.closest('.egm-api'));
            }
        }
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'bindLegacyProbe' || action === 'bindLegacyForce') {
        if (!actions?.bindLegacyVectors) throw new Error('当前版本暂不支持旧向量认领');
        const force = action === 'bindLegacyForce';
        if (apiDirty.vector) { setNotice('请先保存向量接口设置。','warn'); return ACTION_HANDLED; }
        const state = actions.getState();
        if (force && !await confirmChange('直接沿用旧向量？',
            `将为当前聊天中维度匹配的旧向量绑定「${state.vectorApi?.model || '当前模型'}」。维度未知时会发送固定测试文本。跳过相似度校验可能导致召回错位，请仅在确认原模型相同时沿用。`,
            '确认沿用',{danger:true})) return ACTION_HANDLED;
        button.disabled = true;
        try {
            const res = await actions.bindLegacyVectors({force,confirmed:force,revision:state.vectorRevision});
            const kind = res?.noticeKind || (res?.ok ? 'ok' : (res?.status === 'mismatch' ? 'warn' : (res?.status === 'error' ? 'error' : 'muted')));
            setNotice(res?.message || (force ? '已直接沿用当前向量空间。' : '已完成旧向量探针校验。'), kind);
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'recoverPreview') {
        const preview=confirmedPreviewActions.get(button);
        if (!preview?.recover || preview.floor!==root()?.querySelector('[data-preview-field="floor"]')?.value) return ACTION_HANDLED;
        if (!await confirmChange('仅补提这段候选正文？','确认候选不含计划或私密内容后，将通过建图接口补提本楼。原聊天不变。','补提此楼',{quote:preview.candidate,danger:false})) return ACTION_HANDLED;
        if (!button.isConnected || confirmedPreviewActions.get(button)!==preview) return ACTION_HANDLED;
        const result=await preview.recover();
        if (button.isConnected && confirmedPreviewActions.get(button)===preview && result?.succeeded) {
            updateFloorPreviewDom(root(),await actions.previewFloor(Number(preview.floor)));
        }
        if (result?.succeeded) setNotice(result.completed?'本楼已补提，请核对知情记录':'没有新增可核实记录','info');
        else setNotice('未完成补提，请查看回填进度','warn');
        return ACTION_NEEDS_REFRESH;
    }
    if (action === 'previewFloor') {
        const panelNode = root();
        const floorInput = panelNode?.querySelector('[data-preview-field="floor"]');
        const floorNum = Number(floorInput?.value) || 0;
        const currentFilter = {
            includeTags: (panelNode?.querySelector('[data-tabpanel="backfill"] [data-config-field="includeTags"]') || panelNode?.querySelector('[data-config-field="includeTags"]'))?.value || '',
            includeRegex: panelNode?.querySelector('[data-config-field="includeRegex"]')?.value || '',
            excludeTags: (panelNode?.querySelector('[data-tabpanel="backfill"] [data-config-field="excludeTags"]') || panelNode?.querySelector('[data-config-field="excludeTags"]'))?.value || '',
            excludeRegex: panelNode?.querySelector('[data-config-field="excludeRegex"]')?.value || '',
        };
        if (actions?.previewFloor) {
            button.disabled = true;
            const prevLabel = button.textContent;
            button.textContent = '预览中…';
            try {
                const res = await actions.previewFloor(floorNum, currentFilter);
                updateFloorPreviewDom(panelNode, res);
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = prevLabel;
                }
            }
        }
        return ACTION_NEEDS_REFRESH;
    }
    return null;
}

async function handleDataExplorerAction({ action, button }) {
    if (action === 'gotoData') {
        switchTab('data');
        return ACTION_HANDLED;
    }
    if (action === 'setDataSection') {
        const next = button.dataset.dataSection || 'all';
        dataSection = next;
        dataPageIdx = 0;
        renderDataTab();
        return ACTION_HANDLED;
    }
    if (action === 'setDataFactFilter') {
        dataFactFilter = button.dataset.dataFactFilter || 'all';
        dataPageIdx = 0;
        renderDataTab();
        return ACTION_HANDLED;
    }
    if (action === 'dataPage') {
        const delta = Number(button.dataset.pageDelta) || 0;
        dataPageIdx = Math.max(0, dataPageIdx + delta);
        renderDataTab();
        return ACTION_HANDLED;
    }
    if (action === 'refreshDataView') {
        dataDbInventory = null;
        await renderDataTab({ loadInventory: true });
        setNotice('✓ 已刷新全部落地数据视图', 'ok');
        return ACTION_HANDLED;
    }
    if (action === 'dataOpenNpc') {
        const npcId = button.dataset.npcId || '';
        if (npcId) {
            selectedNpcId = npcId;
            switchTab('memories');
        }
        return ACTION_HANDLED;
    }
    if (action === 'copyDataSummary') {
        const snap = actions?.getPersistedData?.(dataDbInventory);
        if (!snap) return ACTION_HANDLED;
        const text = formatPersistedDataTextSummary(snap);
        const copied = await copyPlainText(text);
        setNotice(copied ? '✓ 已复制落地数据摘要（已脱敏，不含密钥）' : '复制失败，请手动导出备份', copied ? 'ok' : 'warn');
        return ACTION_HANDLED;
    }
    if (action === 'toggleChronicleEdit') {
        const floor = Number(button.dataset.floor);
        if (!Number.isInteger(floor) || floor < 0) return ACTION_HANDLED;
        chronicleEditingFloor = chronicleEditingFloor === floor ? null : floor;
        chronicleExpandedFloors.add(floor);
        await renderDataTab();
        return ACTION_HANDLED;
    }
    if (action === 'saveFloorChronicle') {
        const floor = Number(button.dataset.floor);
        if (!Number.isInteger(floor) || floor < 0) return ACTION_HANDLED;
        if (!actions?.saveFloorChronicle) {
            setNotice('当前版本暂不支持保存每楼纪要', 'warn');
            return ACTION_HANDLED;
        }
        const editor = button.closest('[data-chronicle-editor]') || root()?.querySelector(`[data-chronicle-editor="${floor}"]`);
        if (!editor) return ACTION_HANDLED;
        const overview = String(editor.querySelector('[data-chronicle-edit="overview"]')?.value || '').trim();
        const storyTime = String(editor.querySelector('[data-chronicle-edit="storyTime"]')?.value || '').trim();
        const location = String(editor.querySelector('[data-chronicle-edit="location"]')?.value || '').trim();
        const segments = [];
        editor.querySelectorAll('[data-chronicle-seg-idx]').forEach((segEl, idx) => {
            const text = String(segEl.querySelector('[data-chronicle-edit="text"]')?.value || '').trim();
            if (!text) return;
            const visibility = segEl.dataset.chronicleSegVis === 'private' ? 'private' : 'public';
            const id = String(segEl.dataset.chronicleSegId || `seg_${idx + 1}`).trim();
            const participantsRaw = segEl.querySelector('[data-chronicle-edit="participants"]')?.value || '';
            const factIdsRaw = segEl.querySelector('[data-chronicle-edit="factIds"]')?.value || '';
            segments.push({
                id,
                visibility,
                participants: visibility === 'private'
                    ? String(participantsRaw).split(/[,，、;；]+/u).map(s => s.trim()).filter(Boolean)
                    : [],
                factIds: String(factIdsRaw).split(/[,，、;；\s]+/u).map(s => s.trim()).filter(Boolean),
                text
            });
        });
        if (!segments.length) {
            setNotice('纪要正文不能为空', 'warn');
            return ACTION_HANDLED;
        }
        button.disabled = true;
        try {
            await actions.saveFloorChronicle(floor, { overview, storyTime, location, segments });
            chronicleEditingFloor = null;
            chronicleExpandedFloors.add(floor);
            setNotice(`✓ 已保存 #${floor} 楼纪要（已标记人工编辑）`, 'ok');
            await renderDataTab();
        } catch (err) {
            setNotice(err?.message || String(err), 'error', 0);
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action === 'deleteFloorChronicle') {
        const floor = Number(button.dataset.floor);
        if (!Number.isInteger(floor) || floor < 0) return ACTION_HANDLED;
        if (!actions?.deleteFloorChronicle) {
            setNotice('当前版本暂不支持删除每楼纪要', 'warn');
            return ACTION_HANDLED;
        }
        button.disabled = true;
        try {
            const ok = await actions.deleteFloorChronicle(floor);
            chronicleExpandedFloors.delete(floor);
            if (chronicleEditingFloor === floor) chronicleEditingFloor = null;
            setNotice(ok ? `✓ 已删除 #${floor} 楼纪要` : `未找到 #${floor} 楼纪要`, ok ? 'ok' : 'warn');
            await renderDataTab();
        } catch (err) {
            setNotice(err?.message || String(err), 'error', 0);
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    if (action === 'regenerateFloorChronicle') {
        const floor = Number(button.dataset.floor);
        if (!Number.isInteger(floor) || floor < 0) return ACTION_HANDLED;
        if (!actions?.regenerateFloorChronicle) {
            setNotice('当前版本暂不支持重跑每楼纪要', 'warn');
            return ACTION_HANDLED;
        }
        button.disabled = true;
        const prevText = button.textContent;
        button.textContent = '重跑中…';
        try {
            const res = await actions.regenerateFloorChronicle(floor);
            if (chronicleEditingFloor === floor) chronicleEditingFloor = null;
            chronicleExpandedFloors.add(floor);
            const ok = Boolean(res && res.ok !== false && !res.error);
            setNotice(res?.message || res?.error || (ok ? `✓ 已重跑 #${floor} 楼纪要` : `#${floor} 楼纪要未更新`), ok ? 'ok' : 'warn');
            await renderDataTab();
        } catch (err) {
            setNotice(err?.message || String(err), 'error', 0);
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = prevText;
            }
        }
        return ACTION_HANDLED;
    }
    if (action === 'backfillMissingChronicles') {
        if (!actions?.backfillMissingChronicles) {
            setNotice('当前版本暂不支持补齐缺失纪要', 'warn');
            return ACTION_HANDLED;
        }
        button.disabled = true;
        const prevText = button.textContent;
        button.textContent = '补齐中…';
        try {
            const res = await actions.backfillMissingChronicles();
            const completed = Number(res?.completed ?? res?.processed ?? 0);
            const failed = Number(res?.failed ?? 0);
            const firstErr = res?.error || (Array.isArray(res?.errors) && res.errors[0]
                ? (typeof res.errors[0] === 'string' ? res.errors[0] : (res.errors[0].error || res.errors[0].message || ''))
                : '');
            const blocked = res?.ok === false || res?.aborted === true;
            const msg = res?.message
                || (blocked && !completed && !failed ? (firstErr || (res?.aborted ? '已中止缺失纪要补齐' : '未能补齐缺失纪要，请检查接口配置')) : '')
                || (completed > 0
                    ? `✓ 已补齐 ${completed} 楼纪要${failed > 0 ? `（失败 ${failed} 楼${firstErr ? `：${firstErr}` : ''}）` : ''}`
                    : (failed > 0
                        ? `补齐未完成：失败 ${failed} 楼${firstErr ? `（${firstErr}）` : ''}`
                        : '当前没有待补齐的缺失纪要'));
            setNotice(msg, (blocked || failed > 0) ? 'warn' : 'ok');
            await renderDataTab();
        } catch (err) {
            setNotice(err?.message || String(err), 'error', 0);
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.textContent = prevText;
            }
        }
        return ACTION_HANDLED;
    }
    if (action === 'exportChroniclesWorldbook') {
        if (!actions?.exportChroniclesWorldbook) {
            setNotice('当前版本暂不支持导出世界书', 'warn');
            return ACTION_HANDLED;
        }
        button.disabled = true;
        try {
            const res = await actions.exportChroniclesWorldbook();
            if (res?.ok) {
                setNotice(`✓ ${res.message || `已导出 ${res.count || 0} 条纯净每楼纪要到世界书`}`, 'ok');
            } else if (res?.fallbackDownload && res.json) {
                let exported = false;
                try {
                    triggerJsonDownload(res.filename, res.json);
                    exported = true;
                } catch {
                    exported = await copyPlainText(res.json);
                }
                setNotice(exported
                    ? `✓ 已导出纯净版世界书 JSON（${res.count || 0} 条公开纪要，已剔除私密段）`
                    : (res.message || '导出失败，请重试'), exported ? 'ok' : 'warn');
            } else {
                setNotice(res?.message || '当前没有可导出的公开每楼纪要', 'warn');
            }
        } catch (err) {
            setNotice(err?.message || String(err), 'error', 0);
        } finally {
            if (button.isConnected) button.disabled = false;
        }
        return ACTION_HANDLED;
    }
    return null;
}

async function applyNpcLoreStageChange(targetNpc, stageId, controlEl = null) {
    if (!targetNpc || !stageId || typeof actions?.setNpcLoreStage !== 'function') return false;
    const isBtn = controlEl && controlEl.tagName === 'BUTTON';
    const prevText = isBtn ? controlEl.textContent : '';
    if (controlEl) controlEl.disabled = true;
    if (isBtn) controlEl.textContent = '切换中…';
    try {
        const res = await actions.setNpcLoreStage(targetNpc, stageId);
        if (!res?.ok) {
            setNotice(res?.error || `未能切换「${targetNpc}」的设定阶段`, 'warn');
        } else if (res.direction === 'retract') {
            setNotice(`✓ 已将「${targetNpc}」退回至 ${res.label || '指定阶段'}`, 'ok');
        } else {
            revealedLockedStages.delete(stageRevealKey(roleChat, targetNpc, stageId));
            setNotice(`✓ 已将「${targetNpc}」切换至 ${res.label || '新阶段'}`, 'ok');
        }
        return Boolean(res?.ok);
    } catch (err) {
        setNotice(err?.message || String(err), 'error', 0);
        return false;
    } finally {
        if (controlEl?.isConnected) {
            controlEl.disabled = false;
            if (isBtn) controlEl.textContent = prevText;
        }
        refreshMemoryPanel();
    }
}

const PANEL_ACTION_GROUPS = [
    ['system', handleSystemAndBackupAction, [
        'toggleHelpTip', 'closeHelpTip',
        'storySource', 'extensionUpdate', 'reviewSnapshots', 'compareSnapshots', 'exportSnapshot',
        'restoreSnapshot', 'stepConfig', 'savePreferences', 'openTransamHistory', 'toggleQuickTheme',
        'closeQuickTheme', 'setUiTheme', 'toggleBackground', 'checkRegex', 'repairRegex',
        'exportUpgradeCopy', 'exportCompact', 'importFile', 'unhidePluginFloors', 'clearChat'
    ]],
    ['memories', handleNpcProfileAndRoleAction, [
        'toggleAddNpc', 'toggleAddFact', 'toggleProfileEdit', 'cancelProfileEdit', 'saveNpcProfile', 'unlockField', 'seedNpcProfileFromLore',
        'toggleRevealLoreStage', 'setNpcLoreStage',
        'selectPersona', 'editRelation', 'addRelation', 'saveNpcRelation', 'deleteNpcRelation',
        'promoteAddressVariant', 'removeAddressVariant',
        'cancelRelation', 'addCommitment', 'editCommitment', 'cancelCommitment', 'saveCommitment',
        'resolveCommitment', 'consolidateNpcChapters', 'deleteNpcChapter', 'addManualFact',
        'memoryPage', 'editFact', 'cancelEditFact', 'collapseEditFact', 'saveEditFact',
        'openFollowups', 'backFromFollowups', 'toggleNpcManage', 'addNpc', 'archiveNpc', 'restoreNpc',
        'deleteNpc', 'selectNpc', 'acceptAliasCandidate', 'rejectAliasCandidate', 'mergeNpc',
        'clearMemorySearch', 'setFilter', 'toggleFactCore', 'revokeFact', 'clearEdgeFeedback', 'dismissLeakFlag',
        'undoAutoLeak', 'confirmAutoLeak', 'restoreCompactedFact', 'restoreAllCompacted', 'compactTransient',
        'deleteFact', 'repairNpc', 'stopNpcRepair'
    ]],
    ['matrix', handleMatrixPanelAction, [
        'openRoleChart', 'showRelations', 'showKnowledge', 'gotoMatrix', 'refreshMatrix',
        'setMatrixView', 'closeMatrixDetail', 'toggleNarratorBackground', 'matrixFactInfo',
        'matrixCell', 'openMatrixGrant', 'matrixGrant', 'matrixRevoke', 'matrixForget',
        'saveMatrixBelief'
    ]],
    ['dataExplorer', handleDataExplorerAction, [
        'gotoData', 'setDataSection', 'setDataFactFilter', 'dataPage', 'refreshDataView',
        'dataOpenNpc', 'copyDataSummary',
        'backfillMissingChronicles', 'exportChroniclesWorldbook',
        'toggleChronicleEdit', 'saveFloorChronicle', 'regenerateFloorChronicle', 'deleteFloorChronicle'
    ]],
    ['logs', handleLogsAndJudgeAction, [
        'applyLogFeedback', 'compareLogRecall', 'applyTuningTip', 'removeLearnedAlias',
        'runPlayground', 'explainRecallMiss', 'prefillExplainLog', 'restoreExplainedFact',
        'dismissGuardFinding', 'armGuardRegenerate',
        'toggleLogMore', 'jumpLiveLog', 'showFlow', 'retrySilentFailures',
        'retryFilteredFloor', 'filterFlow', 'copyFlow', 'copyApiDiagnostic', 'copyWriteAudit',
        'logPage', 'setLogFilter', 'judgeLog', 'judgePendingLogs', 'stopJudgeLogs', 'refreshLogs',
        'clearLogs', 'exportRatedLogs', 'exportAllLogs'
    ]],
    ['transamAudit', handleTransamAndAuditAction, [
        'gotoOverview', 'inspectTransam', 'syncTransam', 'forceRefreshBackdrops', 'dismissLastTransamResult',
        'acceptTransamGaps', 'releaseBlockingFloors',
        'dismissPendingSync', 'dismissInvalidated', 'auditMemory', 'closeOverviewAudit',
        'resolveAuditDup', 'resolveAuditConflict', 'chainAuditEvolution', 'chainAllAuditEvolutions'
    ]],
    ['apiBackfill', handleApiAndBackfillAction, [
        'toggleApiCard', 'vault-unlock', 'importTransamSubApi', 'gotoBackfill',
        'previewBackfill', 'start', 'stop', 'reindex', 'save', 'fetch-models', 'savePrompt',
        'resetPrompt', 'copyPrompt', 'test', 'vectorLoad', 'bindLegacyProbe', 'bindLegacyForce',
        'recoverPreview', 'previewFloor'
    ]],
];

const PANEL_ACTION_REGISTRY = new Map();
for (const [, handler, names] of PANEL_ACTION_GROUPS) {
    for (const name of names) PANEL_ACTION_REGISTRY.set(name, handler);
}

function resolvePanelActionHandler(action) {
    if (!action) return null;
    if (PANEL_ACTION_REGISTRY.has(action)) return PANEL_ACTION_REGISTRY.get(action);
    if (action.startsWith('matrix')) return handleMatrixPanelAction;
    if (action.startsWith('provider-')) return handleApiAndBackfillAction;
    return null;
}

async function handleClick(event) {
    const panel = root();
    if (panel) {
        if (quickThemeOpen && !event.target.closest('[data-state="quickThemeMenu"], [data-action="toggleQuickTheme"]')) {
            showThemePicker(panel,false);
        }
        if (logMoreOpen && !event.target.closest('.egm-logs-more-wrap')) {
            setLogMoreOpen(panel, false);
        }
        if (activeHelpTrigger && !event.target.closest('[data-state="helpPopover"], [data-action="toggleHelpTip"]')) {
            closeHelpPopover(panel);
        }
    }
    const tabBtn = event.target.closest('[role="tab"]');
    if (tabBtn) {
        switchTab(tabBtn.dataset.tab);
        return;
    }
    const button = event.target.closest('[data-action], .egm-close');
    if (!button) return;
    if (button.matches('.egm-close')) {
        popup?.complete(0);
        return;
    }
    const action = button.dataset.action;
    if (action === 'dismissNotice') return setNotice('');
    // Reuse this snapshot only for synchronous selection. Edits that yield
    // to the host must still revalidate against current state before writing.
    const memoryState = button.closest?.('[data-tabpanel="memories"]') ? actions?.getState?.() : null;
    if (memoryState && (memoryState.inspector?.chatId || '') !== roleChat) {
        refreshMemoryPanel();
        setNotice('聊天已切换，请在当前角色页重新操作。', 'warn');
        return;
    }
    try {
        if (['seedNpcProfileFromLore','setNpcLoreStage','consolidateNpcChapters','judgeLog','judgePendingLogs'].includes(action) && analysisApiDirty()) {
            setNotice('请先保存记忆分析所用的接口设置', 'warn');
            return;
        }
        if (action==='start' && root().querySelector('[name="egm-mode"]:checked')?.value!=='book' &&
            actions.getState().settings?.autoSeedProfileFromLore!==false && analysisApiDirty()) {
            setNotice('请先保存记忆分析所用的接口设置','warn');
            return;
        }
        if ((action === 'start' || action === 'reindex' || action==='repairNpc') && graphApiDirty()) {
            setNotice('请先保存自定义接口设置再运行', 'error', 0);
            return;
        }
        const handler = resolvePanelActionHandler(action);
        const outcome = handler ? await handler({ action, button, panel, memoryState, event }) : null;
        if (outcome === ACTION_HANDLED) return;
    } catch (error) {
        const msg = error?.message || String(error);
        setNotice(action === 'start' ? `记忆提取失败：${msg}` : msg, 'error', 0);
    }
    refreshMemoryPanel();
}

function bindPanel() {
    const panel = root();
    if (!panel) return;
    if (mountedPanel === panel) return;
    if (mountedPanel) releasePanel();
    mountedPanel = panel;
    void updateVersion(panel);
    // Android back can send a dialog cancel without a keyboard event. Only
    // consume it for the visible editor, leaving nested dialogs to handle it.
    const host = popup.dlg;
    host.addEventListener?.('cancel', event => {
        if (event.target !== host || mountedPanel !== panel || activeTab !== 'memories' ||
            !visibleEditor?.box?.getClientRects().length) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        hideFactEditor(panel, false);
    }, true);
    const themeSheet = panel.querySelector('[data-state="quickThemeMenu"]');
    themeSheet?.addEventListener('cancel', event => {
        event.preventDefault();
        event.stopPropagation();
        showThemePicker(panel,false);
    });
    themeSheet?.addEventListener('click', event => {
        if (event.target !== themeSheet) return;
        const r = themeSheet.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)
            showThemePicker(panel,false);
    });
    if (typeof mountChoices === 'function') choices = mountChoices(panel);
    if (typeof mountScroll === 'function') scrollUI = mountScroll(panel);
    panel.addEventListener('compositionstart', () => { imeComposing = true; }, true);
    panel.addEventListener('compositionend', () => { imeComposing = false; }, true);
    panel.addEventListener('click', handleClick);
    panel.addEventListener('toggle', openLogDetails, true);
    const bodyScroller = panel.querySelector('.egm-body');
    bodyScroller?.addEventListener?.('scroll', () => {
        if (!activeHelpTrigger) return;
        const delta = Math.abs((Number(bodyScroller.scrollTop) || 0) - helpPopoverScrollTop);
        if (delta >= 12) closeHelpPopover(panel);
    }, { passive: true });
    panel.querySelector('[data-state="relationEditor"]')?.addEventListener?.('cancel', event => {
        event.preventDefault();
        closeRelationEditor();
    });

    panel.querySelector('[data-state="commitmentEditor"]')?.addEventListener?.('cancel', event => {
        event.preventDefault();
        closeCommitmentEditor();
    });

    panel.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing && activeHelpTrigger) {
            event.preventDefault();
            event.stopPropagation();
            closeHelpPopover(panel);
            return;
        }
        if (event.key === 'Escape' && !event.isComposing && visibleEditor?.box?.contains?.(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            hideFactEditor(panel, false);
            return;
        }
        const tabBtn = event.target.closest('[role="tab"]');
        if (tabBtn && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            const tabs = [...panel.querySelectorAll('[role="tab"]')];
            const idx = tabs.indexOf(tabBtn);
            if (idx < 0) return;
            const nextIdx = event.key === 'ArrowRight'
                ? (idx + 1) % tabs.length
                : (idx - 1 + tabs.length) % tabs.length;
            switchTab(tabs[nextIdx].dataset.tab);
            tabs[nextIdx].focus();
            return;
        }
        if (event.key === 'Enter' && event.target.matches('[data-wb="aliases"], [data-wb="abilities"]')) {
            event.preventDefault();
            saveNpcMetaFromPanel()
                .then(() => refreshMemoryPanel())
                .catch(err => setNotice(err?.message || String(err), 'error', 0));
            return;
        }
    });

    panel.addEventListener('change', async event => {
        const target = event.target;
        if (target.matches('[data-rel-field="target"]')) {
            fillRelationEditor();
            return;
        }
        if (target.matches('[data-grant-field="mode"]')) {
            const detail = panel.querySelector('[data-state="matrixDetail"]');
            const edit = matrixEdits.get(detail);
            if (edit) {
                const c = actions.inspectKnowledge?.(edit.selected,edit.factId)?.cell;
                detail.querySelector('[data-grant-field="learnedAtMsg"]').value = target.value==='append' ? edit.current : c?.learnedAtMsg ?? edit.current;
            }
            return;
        }
        if (target.matches('[data-grant-field="npcId"]')) {
            const detail = panel.querySelector('[data-state="matrixDetail"]');
            const edit = matrixEdits.get(detail);
            if (edit) matrixGrantForm(detail, actions.getState(), edit.factId, target.value, edit.fallback);
            return;
        }
        if (target.matches('[data-wb="memorySort"]')) {
            const memorySort = target.value;
            if (!memoryOrders.some(([key])=>key===memorySort)) return;
            memoryPage = 0;
            const state = actions.getState();
            // Reorder locally, preserving the search, filters and any unsaved edit.
            renderWorkbench({...state,settings:{...state.settings,memorySort}}, {listOnly: true});
            try {
                await actions.saveConfig({memorySort});
            } catch (err) {
                renderWorkbench(actions.getState());
                setNotice(err?.message || '记忆排序保存失败', 'error');
            }
            return;
        }
        if (target.matches('[data-wb="npcSelect"]')) {
            selectPanelRole(target.value);
            renderWorkbench(actions?.getState?.());
            return;
        }
        if (target.matches('[data-wb="loreStageSelect"]')) {
            const stageId = target.value;
            if (!selectedNpcId || !stageId) return;
            if (analysisApiDirty()) {
                setNotice('请先保存记忆分析所用的接口设置', 'warn');
                refreshMemoryPanel();
                return;
            }
            await applyNpcLoreStageChange(selectedNpcId, stageId, target);
            return;
        }
        if (target.matches('[data-wb="importFileInput"]')) {
            const file = target.files?.[0];
            target.value = '';
            if (!file) return;
            try {
                if (!actions?.importGraphFile) throw new Error('当前版本暂不支持导入备份');
                const text = await file.text();
                const res = await actions.importGraphFile(text);
                clearAuditOutputs(root());
                auditReportChatId = '';
                setNotice(`✓ 已导入 ${res.npcs} 位角色 / ${res.facts} 条记忆`, 'ok');
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[name="egm-mode"]')) {
            panel.querySelectorAll('.egm-radio-card').forEach(card => {
                const radio = card.querySelector('input[type="radio"]');
                card.classList.toggle('is-selected', Boolean(radio?.checked));
            });
            syncBackfillPreview(panel, actions.getState(), true);
            return;
        }
        if (target.matches('[data-preview-field="floor"]')) {
            const recover=panel.querySelector('[data-action="recoverPreview"]');
            if (recover) { recover.hidden=true; recover.style.display='none'; confirmedPreviewActions.delete(recover); }
            const previewBtn = panel.querySelector('[data-action="previewFloor"]');
            if (previewBtn) previewBtn.click();
            return;
        }
        const limitChanged = target.matches('[data-state="topKRange"]');
        if (limitChanged || target.matches('[data-config-field]')) {
            if (backfillPreviews.has(panel)) syncBackfillPreview(panel, actions.getState(), true);
            if (target.matches('[data-config-field="speakerMode"]')) {
                const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
                if (activeSpeakerField) activeSpeakerField.hidden = target.value !== 'manual';
            }
            try {
                const source = limitChanged ? panel.querySelector('[data-config-field="topK"]') : target;
                if (limitChanged) source.value = target.value;
                await saveSettingsFromPanel(source);
                refreshMemoryPanel();
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            return;
        }
        if (target.matches('[data-state="overviewAutoCommitments"]')) {
            try {
                await actions.saveConfig({ autoCommitments: Boolean(target.checked) });
            } catch (err) {
                setNotice(err?.message || String(err), 'error', 0);
            }
            refreshMemoryPanel();
            return;
        }
        if (target.matches('[data-wb="matrixOnlySecret"]')) {
            matrixOnlySecret = Boolean(target.checked);
            changeMatrixFilters({});
            return;
        }
        if (target.matches('[data-mx]')) {
            matrixInput(target);
            return;
        }
        if(target.matches('[data-field="savedProvider"], [data-field="providerName"], [data-field="vaultPassphrase"]')) return;
        const api = target.closest('.egm-api');
        if (api) {
            const kind = api.dataset.api;
            if (target.matches('[data-field="fetchedModel"]')) {
                const selectedModel = String(target.value || '').trim();
                if (selectedModel) {
                    const modelInput = api.querySelector('[data-field="model"]');
                    if (modelInput) modelInput.value = selectedModel;
                    updateThinkingOptions(api);
                    if (apiKinds.includes(kind)) apiDirty[kind] = true;
                    const resNode = api.querySelector('[data-api-result]');
                    if (resNode) resNode.textContent = '';
                    refreshMemoryPanel();
                }
                return;
            }
            updateApiVisibility(api);
            const resNode = api.querySelector('[data-api-result]');
            if (resNode) resNode.textContent = '';
            const mode = api.querySelector('[data-field="mode"]')?.value;
            const profileId = kind !== 'vector' ? (api.querySelector('[data-field="profileId"]')?.value || '') : '';
            const autoSaveMode = (kind === 'summary' && (mode === 'tavern' || (mode === 'profile' && Boolean(profileId))))
                || (kind === 'vector' && mode === 'disabled');
            if (autoSaveMode) {
                try {
                    await saveApisFromPanel('✓ 已自动保存', kind);
                    refreshMemoryPanel();
                } catch (err) {
                    if (apiKinds.includes(kind)) apiDirty[kind] = true;
                    setNotice(err?.message || String(err), 'error', 0);
                }
                return;
            }
            if (apiKinds.includes(kind)) apiDirty[kind] = true;
            if (kind !== 'vector' && mode === 'profile' && !profileId) {
                setNotice('请选择一个连接档后保存', 'warn', 0);
            }
        }
    });

    panel.addEventListener('input', event => {
        const target = event.target;
        if (target.matches('[data-prompt-editor]')) {
            const key = target.dataset.promptEditor;
            if (key) {
                const nextVal = target.value || '';
                const map = getPromptEntryMap(actions?.getState?.());
                const savedVal = String(map.get(key)?.value ?? '');
                if (nextVal === savedVal) promptDrafts.delete(key);
                else promptDrafts.set(key, nextVal);
                syncPromptEditors(panel, { prompts: [...map.values()] });
            }
            return;
        }
        if (target.matches('[data-state="topKRange"]')) {
            panel.querySelector('[data-config-field="topK"]').value = target.value;
            target.setAttribute('aria-valuetext', target.value + ' 条');
            return;
        }
        if (target.matches('.egm-stepper input')) syncConfigStepper(target.closest('.egm-stepper'));
        if (target.matches('[data-config-field="topK"]') && target.value) {
            const range = panel.querySelector('[data-state="topKRange"]');
            range.value = target.value;
            range.setAttribute('aria-valuetext', range.value + ' 条');
            scrollUI?.refresh();
        }
        if (backfillPreviews.has(panel) && target.matches('[data-config-field]')) {
            syncBackfillPreview(panel, actions.getState(), true);
        }
        if (target.matches('[data-wb="search"]')) {
            memorySearchQuery = target.value || '';
            renderWorkbench(actions?.getState?.(), { listOnly: true });
            return;
        }
        if (target.matches('[data-logs="search"]')) {
            logPage = 0;
            logSearchQuery = target.value || '';
            renderLogsTab();
            return;
        }
        if (target.matches('[data-data="search"]')) {
            dataPageIdx = 0;
            dataSearchQuery = target.value || '';
            renderDataTab();
            return;
        }
        if (target.dataset?.mx === 'slider') {
            panel.querySelector('[data-mx="asOf"]').value = target.value;
            return;
        }
        if (target.dataset?.mx === 'query' && !event.isComposing) {
            if (matrixSearchTimer) clearTimeout(matrixSearchTimer);
            matrixSearchTimer = setTimeout(() => {
                matrixSearchTimer = null;
                if (root() === panel && activeTab === 'matrix') matrixInput(target);
            }, 180);
            return;
        }
        if(target.matches('[data-config-field], [data-field="savedProvider"], [data-field="providerName"], [data-field="vaultPassphrase"], [data-field="fetchedModel"]')) return;
        const api = target.closest('.egm-api');
        if (!api) return;
        if (target.matches('[data-field="apiKey"]')) {
            importedApiBindings.delete(api);
            if (target.value.trim()) api.querySelector('[data-field="clearKey"]').checked = false;
        }
        const kind = api.dataset.api;
        if (target.matches('[data-field="model"], [data-field="baseUrl"], [data-field="maxOutputTokens"]')) updateThinkingOptions(api);
        if (target.matches('[data-field="maxOutputTokens"], [data-field="customSystemPrefix"]')) syncApiAdvancedSummary(api);
        if (apiKinds.includes(kind)) apiDirty[kind] = true;
        const pill = api.querySelector('[data-state="apiPill"]');
        if (pill) {
            pill.textContent = '未保存';
            pill.className = 'egm-ta-pill is-warn';
        }
        const resNode = api.querySelector('[data-api-result]');
        if (resNode) resNode.textContent = '';
    });

    panel.querySelectorAll('.egm-api').forEach(section => updateApiVisibility(section));
    switchTab(activeTab, { skipRender: true });
}

// An explicit no-facts result finishes verification without converting an archive into evidence.
function transamVerifiedCount(report) {
    return (Number(report.converted) || 0) + (Number(report.noFactsUnits) || 0);
}

function transamArchiveSummary(report) {
    return report.noFactsUnits
        ? `归档已核验 ${transamVerifiedCount(report)}/${report.units}`
        : `归档交接：${report.converted || 0}/${report.units}`;
}

function transamRetainedSummary(report) {
    return report.noFactsUnits ? ` · 已交接 ${report.converted || 0} 条 · 含无新增，保留 ${report.noFactsUnits} 条` : '';
}

function transamGapBreakdown(report) {
    if (!report.gapFloors?.length) return '';
    const parts = [];
    if (report.partialFloors?.length) parts.push(`提取不完整 ${report.partialFloors.length} 楼`);
    if (report.unbuiltFloors?.length) parts.push(`未建图 ${report.unbuiltFloors.length} 楼`);
    if (report.filteredFloors?.length) parts.push(`规则跳过 ${report.filteredFloors.length} 楼`);
    return parts.length ? ' · ' + parts.join(' · ') : '';
}

// A summary may be fully converted while individual source floors still need evidence.
function transamFullyCovered(report) {
    return Boolean(report?.units > 0 && transamVerifiedCount(report) === report.units &&
        report.pending === 0 && report.stale === 0 && !report.partial && !report.gapFloors?.length);
}

function transamUnbuiltActionable(report) {
    const filteredSet = new Set(Array.isArray(report?.filteredFloors) ? report.filteredFloors : []);
    return (Array.isArray(report?.unbuiltFloors) ? report.unbuiltFloors : []).filter(fl => !filteredSet.has(fl));
}

function transamCoexistReady(report) {
    return Boolean(report && report.stale === 0 && transamUnbuiltActionable(report).length === 0);
}

function hasUsableCoexistAnalysisApi(settings) {
    const analysis = settings?.analysisApi;
    const cfg = analysis?.mode && analysis.mode !== 'inherit'
        ? analysis
        : (settings?.summaryApi || { mode: 'tavern' });
    if (!cfg || cfg.mode === 'tavern') return false;
    if (cfg.mode === 'profile') return Boolean(String(cfg.profileId || '').trim());
    if (cfg.mode === 'openai-compatible') return Boolean(String(cfg.baseUrl || '').trim() && String(cfg.model || '').trim());
    return false;
}

function transamOutstanding(report) {
    const parts = [];
    if (report.pending > 0) parts.push(`${report.pending} 个待补三红归档单元`);
    if (report.partial > 0) parts.push(`部分覆盖 ${report.partial} 条`);
    if (report.stale > 0) parts.push(`过期 ${report.stale} 条`);
    if (report.gapFloors?.length) parts.push(`原文缺口 ${report.gapFloors.length} 楼`);
    return parts.join(' · ') || '仍需核验';
}

function renderTransamProgress(panel, name, report) {
    const find = suffix => panel.querySelector(`[data-state="${name}${suffix}"]`);
    const wrap = find('Wrap');
    if (!wrap) return;
    wrap.hidden = !Number(report?.units);
    if (wrap.hidden) return;
    const bar = find('Bar'), meta = find('Meta');
    const percent = Math.round((transamVerifiedCount(report) / report.units) * 100);
    if (bar) bar.innerHTML = `<span class="egm-ta-prog-fill" style="width:${percent}%"></span>`;
    if (meta) {
        const gaps = report.gapFloors || [];
        const missing = gaps.length ? ` · 原文缺口 ${gaps.length} 楼（#${gaps.slice(0, 6).join('、#')}${gaps.length > 6 ? '…' : ''}）` : '';
        const summaryBacked = report.summaryBackedFloors?.length ? ` · 大总结兜底 ${report.summaryBackedFloors.length} 楼` : '';
        meta.textContent = `${transamArchiveSummary(report)} (${percent}%)${transamRetainedSummary(report)} · 实时接管 ${report.realtimeCovered || 0} · 回填 ${report.backfillConverted || 0}${summaryBacked}${missing}`;
    }
    const floors = find('Floors');
    if (floors) floors.innerHTML = hasReplyFloorStatuses(report)
        ? replyFloorStatuses.map(([key, label, tone]) => floorStatusHtml(label, report[key].length, tone)).join('') +
            (report.summaryBackedFloors?.length ? floorStatusHtml('大总结兜底', report.summaryBackedFloors.length, 'muted') : '') +
            (report.profileOnlyFloors?.length ? floorStatusHtml('档案事实已核对',report.profileOnlyFloors.length,'muted') : '') +
            (report.worldOnlyFloors?.length ? floorStatusHtml('仅公共状态', report.worldOnlyFloors.length, 'muted') : '') : '';
}

function renderTransamPillsHtml(ta, settings = null) {
    if (!ta) return '<span class="egm-ta-pill">未打开聊天</span>';
    const pills = [];
    const historical = ta.live === false && ta.detected;
    pills.push(`<span class="egm-ta-pill ${ta.detected && !historical ? 'is-ok' : ''}">核心：${historical ? '仅历史记录' : ta.detected ? (ta.patched ? '已联调 v1' : '已检测') : '未检测'}</span>`);
    if (ta.activeTier) {
        const style = ta.tierColor ? ` style="border-color:${escapeHtml(ta.tierColor)};color:${escapeHtml(ta.tierColor)};"` : '';
        pills.push(`<span class="egm-ta-pill is-accent"${style}>档位：${escapeHtml(ta.activeTier)}${ta.presetVersion ? ` (${escapeHtml(ta.presetVersion)})` : ''}</span>`);
    }
    const kernel = ta.kernel;
    if (kernel?.detected) {
        const modes = {
            standalone: '三红独立运行',
            coexist_disabled: '三红接管，外置已关闭',
            coexist_story_only: '三红管正文，外置管插件',
            yield: '已让权给外置脚本',
            bypass_warn: '旧版外置脚本冲突',
            legacy: '旧版内核'
        };
        const mode = Object.hasOwn(modes, kernel.mode) ? modes[kernel.mode] : '接管状态未知';
        const external = kernel.externalVersion ? ` (${escapeHtml(kernel.externalVersion)})` : '';
        pills.push(`<span class="egm-ta-pill">内核：${escapeHtml(kernel.version || '版本未知')}</span>`);
        pills.push(`<span class="egm-ta-pill ${kernel.mode === 'bypass_warn' ? 'is-warn' : 'is-info'}">通信：${mode}${external}</span>`);
        const route = kernel.active ? '内核识别记忆请求'
            : kernel.enabled === false ? '内核已关闭' : '内核未接管记忆请求';
        pills.push(`<span class="egm-ta-pill ${kernel.active ? 'is-ok' : ''}">${route}</span>`);
    } else if (ta.patched && kernel) {
        pills.push('<span class="egm-ta-pill is-warn">通信内核未加载</span>');
    }
    pills.push(`<span class="egm-ta-pill ${ta.book ? 'is-ok' : ''}">总结书：${escapeHtml(ta.book || '未绑定')}</span>`);
    const isCoexist = settings?.transamArchivePolicy === 'coexist';
    const coexistHasSubApi = hasUsableCoexistAnalysisApi(settings);
    if (isCoexist) {
        pills.push('<span class="egm-ta-pill is-info">策略：协同共存</span>');
        if (settings?.coexistApiRefine === false) {
            pills.push('<span class="egm-ta-pill">底稿：纯本地 0-API 脱敏</span>');
        } else if (!coexistHasSubApi) {
            pills.push('<span class="egm-ta-pill">底稿：本地脱敏（配分析副API可开启精细去密）</span>');
        } else if (ta.coexistRunning) {
            pills.push('<span class="egm-ta-pill is-info">精细宏观底稿：生成中…</span>');
        } else if (ta.report?.coexistBackdrops?.total > 0) {
            const bd = ta.report.coexistBackdrops;
            pills.push(`<span class="egm-ta-pill ${bd.pending === 0 ? 'is-ok' : (ta.coexistLastError ? 'is-warn' : 'is-info')}">精细宏观底稿：${bd.ready}/${bd.total}${bd.pending > 0 ? (ta.coexistLastError ? '（上次失败，可重试）' : '（后台/同步可补）') : ''}</span>`);
        }
        if (ta.coexistLastError) {
            pills.push(`<span class="egm-ta-pill is-warn" title="${escapeHtml(ta.coexistLastError)}">底稿异常：${escapeHtml(ta.coexistLastError.slice(0, 36))}${ta.coexistLastError.length > 36 ? '…' : ''}</span>`);
        }
    }
    if (ta.report && Number(ta.report.units) > 0) {
        const rep = ta.report;
        if (isCoexist) {
            const unbuilt = transamUnbuiltActionable(rep);
            const clean = transamCoexistReady(rep);
            const detail = [];
            if (rep.stale > 0) detail.push(`过期 ${rep.stale} 条`);
            if (unbuilt.length > 0) detail.push(`未建图 ${unbuilt.length} 楼`);
            pills.push(`<span class="egm-ta-pill ${clean ? 'is-ok' : 'is-warn'}">${clean ? `协同就绪 · 保留 ${rep.units} 单元并防剧透` : `协同待补 · ${escapeHtml(detail.join(' · '))}`}</span>`);
        } else {
            const clean = transamFullyCovered(rep);
            pills.push(`<span class="egm-ta-pill ${clean ? 'is-ok' : 'is-warn'}">${escapeHtml(transamArchiveSummary(rep))}${clean ? '' : ' · ' + escapeHtml(transamOutstanding(rep))}</span>`);
        }
    }
    if (settings?.enabled === false) {
        pills.push('<span class="egm-ta-pill">建图：已暂停</span>');
    } else if (settings?.realtimeBuildMode === 'background' && (settings?.summaryApi?.mode || 'tavern') === 'tavern') {
        pills.push('<span class="egm-ta-pill is-warn">未配置副接口，当前使用主模型内联建图</span>');
    } else if (ta.modules?.haroMemory && settings?.realtimeBuildMode === 'background') {
        pills.push('<span class="egm-ta-pill is-warn">后台建图已开启，固定规则仍在注入</span>');
    } else if (ta.modules?.haroMemory) {
        pills.push(`<span class="egm-ta-pill is-ok">规则拆分：已启用</span>`);
    } else if (settings?.realtimeBuildMode === 'background') {
        pills.push(`<span class="egm-ta-pill is-info">建图：纯后台副API静默</span>`);
    } else if (ta.patched && ta.modules?.haroMemory === false) {
        pills.push('<span class="egm-ta-pill">固定规则已关闭，使用完整动态规则</span>');
    }
    if (ta.modules?.cotBrief) pills.push(`<span class="egm-ta-pill is-info">预写：思维链</span>`);
    if (ta.mvuMode === 'external') pills.push(`<span class="egm-ta-pill is-info">MVU：外部二次更新</span>`);
    else if (ta.mvuMode === 'managed') pills.push(`<span class="egm-ta-pill is-info">MVU：内置托管</span>`);
    if (ta.busy) pills.push(`<span class="egm-ta-pill is-warn">三红大总结运行中</span>`);
    return pills.join('');
}

function formatShortClock(ts) {
    if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '';
    try { return new Date(Number(ts)).toTimeString().slice(0, 8); } catch { return ''; }
}

function renderTransamLastResultHtml(result) {
    if (!result || typeof result !== 'object') return '';
    const isWarn = ['backdrop_failed', 'partial_failed', 'unverified', 'busy', 'aborted'].includes(result.outcome) || Number(result.failed) > 0;
    const isOk = !isWarn && ['synced', 'already_covered', 'no_new_facts'].includes(result.outcome);
    const badge = isWarn ? '存在未完成项' : isOk ? '已完成' : '状态记录';
    const badgeCls = isWarn ? 'is-warn' : isOk ? 'is-ok' : 'is-info';
    const clock = formatShortClock(result.at);
    const metaParts = [result.model ? `模型：${result.model}` : '', clock].filter(Boolean);
    const rows = Array.isArray(result.items) ? result.items : [];
    const itemsHtml = rows.length
        ? `<ul class="egm-ta-result-items">${rows.slice(0, 20).map(item => {
            const batchTag = Array.isArray(item.batches) && item.batches.length ? ` · 批次 ${item.batches[0]}` : '';
            if (item.status === 'failed') {
                return `<li class="egm-ta-result-item is-warn"><span class="egm-ta-pill is-warn">失败</span><strong>${escapeHtml(item.label || '归档单元')}${escapeHtml(batchTag)}</strong><span>${escapeHtml(item.error || '未知错误')}</span></li>`;
            }
            const desc = item.status === 'clean'
                ? '原文即纯净宏观（无需删改）'
                : `已拆出纯净宏观底稿（剥离 ${Number(item.gatedCount) || 0} 条受控私密子句）`;
            return `<li class="egm-ta-result-item"><span class="egm-ta-pill is-ok">${item.status === 'clean' ? '纯净' : '已脱敏'}</span><strong>${escapeHtml(item.label || '归档单元')}${escapeHtml(batchTag)}</strong><span>${escapeHtml(desc)}</span></li>`;
        }).join('')}</ul>`
        : '';
    const errLine = result.lastError && !rows.some(it => it.status === 'failed')
        ? `<p class="egm-ta-result-summary">原因：${escapeHtml(result.lastError)}</p>`
        : '';
    return `<div class="egm-ta-result-head">
        <span class="egm-ta-result-title"><span class="egm-ta-pill ${badgeCls}">${badge}</span>${escapeHtml(result.title || '最近同步结果')}</span>
        <span class="egm-ta-result-meta">${metaParts.length ? `<span>${escapeHtml(metaParts.join(' · '))}</span>` : ''}<button class="menu_button egm-btn-sm" type="button" data-action="dismissLastTransamResult" aria-label="收起本次结果">收起</button></span>
      </div>
      <p class="egm-ta-result-summary">${escapeHtml(result.summary || '')}</p>
      ${errLine}
      ${itemsHtml}`;
}

function renderCoexistBackdropItemsHtml(items, settings = null) {
    if (!Array.isArray(items) || !items.length) return '';
    const canApi = settings?.coexistApiRefine !== false && hasUsableCoexistAnalysisApi(settings);
    return items.map((item, idx) => {
        const statusMeta = ({
            ready: ['✓ 精细去密', 'is-ok'],
            clean: ['✓ 原文纯净', 'is-ok'],
            stale: ['↻ 事实已变待刷新', 'is-warn'],
            pending: [canApi ? '⏳ 待生成' : '本地 0-API 兜底', canApi ? 'is-info' : '']
        })[item.status] || ['未知', ''];
        const batchTag = Array.isArray(item.batches) && item.batches.length ? ` · 批次 ${item.batches.join(', ')}` : '';
        const metaParts = [item.model ? `模型：${item.model}` : '', formatShortClock(item.updatedAt)].filter(Boolean);
        const isGenerated = item.status === 'ready' || item.status === 'clean' || item.status === 'stale';
        const backdropSection = isGenerated
            ? `<div class="egm-ta-bd-sec">
                <div class="egm-ta-bd-label">纯净宏观底稿（未知角色可见）</div>
                ${item.publicBackdrop
                    ? `<div class="egm-ta-bd-text">${escapeHtml(item.publicBackdrop)}</div>`
                    : '<div class="egm-ta-bd-empty">整段均为私密内容，对未知角色留空（不留黑洞占位符）</div>'}
              </div>`
            : `<div class="egm-ta-bd-sec"><div class="egm-ta-bd-empty">${canApi ? '尚未生成精细底稿（点击上方「生成精细宏观底稿」即可拆分；生成前出站由本地规则自动遮蔽）' : '当前使用本地 0-API 句级遮蔽；配置独立副 API 后可开启精细拆分。'}</div></div>`;
        const gated = Array.isArray(item.gatedDetails) ? item.gatedDetails : [];
        const gatedSection = gated.length
            ? `<div class="egm-ta-bd-sec">
                <div class="egm-ta-bd-label">剥离的受控子句（仅知情人出站 0ms 拼回 · ${gated.length} 条）</div>
                <ul class="egm-ta-bd-gated">${gated.map(d => {
                    const fids = Array.isArray(d.factIds) && d.factIds.length
                        ? d.factIds.map(id => `<span class="egm-ta-pill">${escapeHtml(id)}</span>`).join('')
                        : '<span class="egm-ta-pill">仅旁白/未绑事实</span>';
                    const kindPill = `<span class="egm-ta-pill ${d.secret !== false ? 'is-warn' : 'is-info'}">${d.secret !== false ? '秘密' : '局部'}</span>`;
                    return `<li>${kindPill}${fids} <span>${escapeHtml(d.text || '')}</span></li>`;
                }).join('')}</ul>
              </div>`
            : (isGenerated && item.status === 'clean'
                ? '<div class="egm-ta-bd-sec"><div class="egm-ta-bd-empty">未含需遮蔽秘密或私下独白，保留原文宏观脉络。</div></div>'
                : '');
        const origSection = item.originalText
            ? `<details class="egm-ta-bd-orig"><summary>查看三红原总结对照（${item.originalText.length} 字）</summary><div class="egm-ta-bd-text">${escapeHtml(item.originalText)}</div></details>`
            : '';
        return `<article class="egm-ta-bd-card" data-backdrop-idx="${idx}">
          <div class="egm-ta-bd-head">
            <span class="egm-ta-bd-title"><span class="egm-ta-pill ${statusMeta[1]}">${statusMeta[0]}</span><span>${escapeHtml(item.label || `条目 ${idx + 1}`)}${escapeHtml(batchTag)}</span></span>
            ${metaParts.length ? `<span class="egm-ta-bd-meta">${escapeHtml(metaParts.join(' · '))}</span>` : ''}
          </div>
          ${backdropSection}
          ${gatedSection}
          ${origSection}
        </article>`;
    }).join('');
}

function syncLiveBar(panel, inspector) {
    const bar = panel?.querySelector('[data-state="liveBar"]');
    if (!bar) return;
    const activities = Array.isArray(inspector?.workflow?.liveActivities) ? inspector.workflow.liveActivities : [];
    if (!activities.length) {
        bar.hidden = true;
        bar.classList.remove('is-scrolling');
        bar.dataset.logId = '';
        bar.dataset.logKind = '';
        liveBarSignature = '';
        if (liveBarMeasureRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(liveBarMeasureRaf);
            liveBarMeasureRaf = 0;
        }
        return;
    }
    const lead = activities[0];
    const title = String(lead.title || '').trim();
    const summary = String(lead.summary || '').trim();
    const text = summary && summary !== title ? `${title}：${summary}` : (title || summary || '记忆任务进行中…');
    const extraCount = activities.length > 1 ? activities.length - 1 : 0;
    const sig = JSON.stringify([lead.id || '', lead.kind || '', text, extraCount]);

    bar.hidden = false;
    bar.dataset.logId = lead.id || '';
    bar.dataset.logKind = lead.kind || 'flow';
    bar.title = `${text}（点击跳转到日志查看对应条目）`;

    const extraNode = bar.querySelector('[data-state="liveBarExtra"]');
    if (extraNode) {
        extraNode.hidden = !extraCount;
        extraNode.textContent = extraCount ? `+${extraCount}` : '';
    }

    const viewportNode = bar.querySelector('[data-state="liveBarViewport"]');
    const trackNode = bar.querySelector('[data-state="liveBarTrack"]');
    if (!trackNode || sig === liveBarSignature) return;
    liveBarSignature = sig;
    bar.classList.remove('is-scrolling');
    if (trackNode.style?.removeProperty) trackNode.style.removeProperty('--egm-marquee-dur');
    trackNode.innerHTML = `<span class="egm-live-bar-text">${escapeHtml(text)}</span>`;

    const measure = () => {
        liveBarMeasureRaf = 0;
        if (!bar.isConnected || bar.hidden || liveBarSignature !== sig) return;
        const textEl = trackNode.querySelector('.egm-live-bar-text');
        const viewW = Number(viewportNode?.clientWidth) || 0;
        const textW = Number(textEl?.scrollWidth) || 0;
        if (viewW > 0 && textW > viewW + 6) {
            const escaped = escapeHtml(text);
            trackNode.innerHTML = `<span class="egm-live-bar-text">${escaped}</span><span class="egm-live-bar-gap" aria-hidden="true"></span><span class="egm-live-bar-text" aria-hidden="true">${escaped}</span>`;
            const dur = Math.max(7, Math.min(30, Math.round((textW + 48) / 42)));
            if (trackNode.style?.setProperty) trackNode.style.setProperty('--egm-marquee-dur', `${dur}s`);
            bar.classList.add('is-scrolling');
        } else {
            bar.classList.remove('is-scrolling');
        }
    };
    if (typeof requestAnimationFrame === 'function') {
        if (liveBarMeasureRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(liveBarMeasureRaf);
        liveBarMeasureRaf = requestAnimationFrame(measure);
    } else {
        measure();
    }
}

function renderBridgeBanner(panel, inspector) {
    const banner = panel.querySelector('[data-state="bridgeBanner"]');
    if (!banner) return;
    const ta = inspector?.transam || {};
    const rows = [];
    const flow=inspector?.workflow;
    if (flow) {
        const saved=({failed:'本地保存未确认',session:'仅本次会话',synced:'已同步',error:'后端同步异常',too_large:'备份超限',pending:'待同步'})[flow.saved] || (flow.revision?'已存本机':'');
        const tasks=flow.tasks || [];
        const active=tasks.find(t=>t.status==='running' && !['ingest','write'].includes(t.phase));
        const names={profiles:'角色建档',graph:'建图',judge:'召回评分',vector:'向量补齐',chapter:'阶段结晶',repair:'人物补缺',backfill:'回填',reindex:'向量索引'};
        const phase=names[active?.phase || flow.phase];
        const waiting=tasks.filter(t=>t.status==='queued').length;
        const status=[flow.paused?'自动后台已暂停':phase?phase+'中'+(active?.floor>=0?' #'+active.floor:''):'',waiting?'排队 '+waiting+' 项':flow.pending?'待处理 '+flow.pending+' 楼':'',saved].filter(Boolean);
        const warnState = Boolean(flow.paused || ['failed', 'error', 'too_large'].includes(flow.saved));
        const tone = warnState ? 'warn'
            : (phase || flow.pending || flow.saved === 'pending') ? 'busy'
            : (flow.saved === 'synced' || flow.revision) ? 'ok' : 'muted';
        const rowClass = warnState ? 'egm-banner-row is-flow is-warn' : 'egm-banner-row is-flow';
        if (status.length) rows.push(`<div class="${rowClass}" data-flow-tone="${tone}"><span class="egm-banner-status"><i class="egm-banner-dot" aria-hidden="true"></i><span>${escapeHtml(status.join(' · '))}</span></span>`+
            `<button type="button" class="menu_button egm-btn-sm egm-banner-link" data-action="showFlow">查看流程${egIcon('right')}</button></div>`);
    }
    if (inspector?.silentFailures?.length) {
        const failed = inspector.silentFailures;
        const details = failed.slice(0, 4).map(f => {
            const due=f.due>0?' · '+new Date(f.due).toTimeString().slice(0,8)+' 后重试':'';
            return '第 '+f.floor+' 楼（'+f.reason+due+'）';
        }).join('、');
        const count = failed.length > 1 ? `（共 ${failed.length} 条）` : '';
        rows.push(`<div class="egm-banner-row is-warn"><span>后台建图失败${count} · ${escapeHtml(details)}</span>
          <button class="menu_button egm-btn-sm" type="button" data-action="retrySilentFailures">重试失败楼层</button></div>`);
    }
    if (ta.pendingSync) {
        const gapCount = Array.isArray(ta.pendingSync.gapFloors) ? ta.pendingSync.gapFloors.length : 0;
        const msgText = gapCount > 0
            ? `📦 三红归档中有 ${gapCount} 条回复待补（#${escapeHtml(ta.pendingSync.gapFloors.slice(0,6).join('、#'))}${gapCount > 6 ? '…' : ''}）${escapeHtml(transamGapBreakdown(ta.pendingSync))}`
            : `📦 三红刚完成大总结归档（共 ${escapeHtml(String(ta.pendingSync.count || 0))} 条消息），是否检查并补齐哈罗记忆库？`;
        rows.push(`<div class="egm-banner-row is-info">
          <span>${msgText}</span>
          <div class="egm-actions">
            <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="syncTransam">${gapCount > 0 ? '一键补缺' : '检查并同步'}</button>
            <button class="menu_button egm-btn-sm" type="button" data-action="dismissPendingSync">稍后</button>
          </div>
        </div>`);
    }
    if (ta.detected && Array.isArray(ta.blockingHiddenFloors) && ta.blockingHiddenFloors.length > 0) {
        if (ta.patched) {
            rows.push(`<div class="egm-banner-row is-info">
          <span>ℹ️ 检测到 ${ta.blockingHiddenFloors.length} 个历史哈罗小幽灵楼层：补丁版三红大总结会自动纳入并接管隐藏归属，也可手动提前释放。</span>
          <div class="egm-actions">
            <button class="menu_button egm-btn-sm" type="button" data-action="releaseBlockingFloors">提前释放</button>
          </div>
        </div>`);
        } else {
            rows.push(`<div class="egm-banner-row is-warn">
          <span>⚠️ 检测到 ${ta.blockingHiddenFloors.length} 个哈罗小幽灵楼层，可能被原版三红大总结跳过，建议释放给三红统一归档。</span>
          <div class="egm-actions">
            <button class="menu_button egm-btn-sm egm-btn-warn" type="button" data-action="releaseBlockingFloors">一键释放</button>
          </div>
        </div>`);
        }
    }
    if (Array.isArray(ta.invalidatedBatches) && ta.invalidatedBatches.length > 0) {
        const latest = ta.invalidatedBatches[ta.invalidatedBatches.length - 1];
        rows.push(`<div class="egm-banner-row is-warn">
          <span>⚠️ 三红批次「${escapeHtml(latest.batch || '?')}」因来源变化失效，已恢复 ${Array.isArray(latest.restoredFloors) ? latest.restoredFloors.length : 0} 楼原文；哈罗对应记忆已保留并标为来源失效。</span>
          <div class="egm-actions">
            <button class="menu_button egm-btn-sm" type="button" data-action="dismissInvalidated">知道了</button>
          </div>
        </div>`);
    }
    banner.hidden = rows.length === 0;
    banner.innerHTML = rows.join('');
}

function renderOverviewTab(panel, state) {
    const inspector = state.inspector || {};
    const ta = inspector.transam || {};
    const statsNode = panel.querySelector('[data-state="overviewStats"]');
    if (statsNode) {
        const chat = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
        const floor = Number.isInteger(inspector.roleFloor) && inspector.roleFloor >= 0 ? inspector.roleFloor : '—';
        const sync = inspector.backendSyncStatus;
        const synced = sync === 'synced';
        const error = sync === 'too_large' || sync === 'error';
        const syncLabel = synced ? '已同步' : error ? '仅本地' : sync === 'pending' ? '同步中' : '待同步';
        statsNode.innerHTML = `
          <div class="egm-ov-head">
            <h3 class="egm-tab-title">${escapeHtml(chat)}</h3>
            <span class="egm-ta-pill ${synced ? 'is-ok' : error ? 'is-warn' : 'is-info'}" title="${escapeHtml(formatBackendSyncText(inspector))}">
              ${egIcon(synced ? 'ok' : error ? 'warning' : 'clock')}${syncLabel}
            </span>
          </div>
          <div class="egm-ov-stats egm-settings-card">
            <div><strong>${floor}</strong>当前楼层</div>
            <div><strong>${Array.isArray(inspector.npcs) ? inspector.npcs.length : 0}</strong>已登记角色</div>
            <div><strong>${Number(inspector.factCount) || 0}</strong>事实条目</div>
          </div>`;
    }
    const context = panel.querySelector('[data-state="overviewContext"]');
    if (context) {
        context.innerHTML = [
            ['当前发言角色', inspector.activeSpeaker || '群像 / 未锁定'],
            ['时钟', inspector.timeAnchor?.currentLabel || '未建立'],
            ['历史裁剪标记', (Number(inspector.coveredFloorCount) || 0) + ' 楼'],
            ['小幽灵隐藏', (Number(inspector.pluginHiddenCount) || 0) + ' 楼']
        ].map(([key, value]) => `<div class="egm-ov-row"><span>${key}</span><span>${escapeHtml(value)}</span></div>`).join('');
    }
    const link = panel.querySelector('[data-state="overviewLink"]');
    if (link) {
        if (!ta.detected) link.innerHTML = '<span class="egm-ta-pill">未检测到</span>';
        else if (ta.live === false) link.innerHTML = '<span class="egm-ta-pill">仅历史记录</span>';
        else link.innerHTML = `<span class="egm-ta-pill is-ok">${egIcon('ok')}${ta.patched ? '已联调' : '已检测'}</span>`;
    }
    const autoCommitments = panel.querySelector('[data-state="overviewAutoCommitments"]');
    if (autoCommitments) autoCommitments.checked = state.settings?.autoCommitments !== false;
    const taPillsNode = panel.querySelector('[data-state="overviewTaPills"]');
    if (taPillsNode) taPillsNode.innerHTML = renderTransamPillsHtml(ta, state.settings);
    renderTransamProgress(panel, 'overviewTaProgress', ta?.report);
    const ovTaNote = panel.querySelector('[data-state="overviewTaNote"]');
    if (ovTaNote) {
        const showNoBookNote = Boolean(ta?.report?.noBook);
        const showZeroUnitsNote = Boolean(ta?.report && !ta.report.noBook && !Number(ta.report.units));
        ovTaNote.hidden = !(showNoBookNote || showZeroUnitsNote);
        if (showNoBookNote) {
            const blk = Array.isArray(ta.report.blockingHiddenFloors) ? ta.report.blockingHiddenFloors.length : 0;
            ovTaNote.textContent = `${ta.report.note || '当前聊天尚未绑定三红总结书，基础联动状态已刷新。'}${blk ? `（检测到 ${blk} 个待处理小幽灵楼层）` : ''}`;
        } else if (showZeroUnitsNote) {
            ovTaNote.textContent = `总结书「${ta.report.book || '未命名'}」中尚无通过来源校验的有效归档单元（0 条）。`;
        }
    }
    const lastResNode = panel.querySelector('[data-state="overviewTaLastResult"]');
    if (lastResNode) {
        const res = ta?.lastSyncResult;
        lastResNode.hidden = !res;
        if (res) {
            const isWarn = ['backdrop_failed', 'partial_failed', 'unverified', 'busy', 'aborted'].includes(res.outcome) || Number(res.failed) > 0;
            const isOk = !isWarn && ['synced', 'already_covered', 'no_new_facts'].includes(res.outcome);
            lastResNode.className = `egm-ta-result-box${isWarn ? ' is-warn' : isOk ? ' is-ok' : ''}`;
            const html = renderTransamLastResultHtml(res);
            if (lastResNode.dataset.rendered !== html) {
                lastResNode.innerHTML = html;
                lastResNode.dataset.rendered = html;
            }
        } else {
            lastResNode.innerHTML = '';
            delete lastResNode.dataset.rendered;
        }
    }
    const bdWrap = panel.querySelector('[data-state="overviewTaBackdrops"]');
    if (bdWrap) {
        const isCoexist = state.settings?.transamArchivePolicy === 'coexist';
        const bdItems = Array.isArray(ta?.report?.coexistBackdropItems) ? ta.report.coexistBackdropItems : [];
        const cachedCount = Number(ta?.cachedBackdropCount) || 0;
        const showBd = Boolean(isCoexist && (bdItems.length > 0 || cachedCount > 0));
        bdWrap.hidden = !showBd;
        if (showBd) {
            const titleNode = bdWrap.querySelector('[data-state="overviewTaBackdropsTitle"]');
            const hintNode = bdWrap.querySelector('[data-state="overviewTaBackdropsHint"]');
            const listNode = bdWrap.querySelector('[data-state="overviewTaBackdropsList"]');
            const regenBtn = bdWrap.querySelector('[data-action="forceRefreshBackdrops"]');
            const bdStat = ta?.report?.coexistBackdrops;
            if (titleNode) {
                titleNode.textContent = bdItems.length > 0 && bdStat
                    ? `查看精细宏观底稿明细（已就绪 ${bdStat.ready}/${bdStat.total}${bdStat.pending > 0 ? ` · 待生成 ${bdStat.pending}` : ''}）`
                    : `查看精细宏观底稿明细（图谱已缓存 ${cachedCount} 条）`;
            }
            if (hintNode) {
                hintNode.textContent = bdItems.length > 0
                    ? '已缓存在当前聊天本地图谱中，出站 0ms 自动按视角拼装（可展开每条对照三红原文）。'
                    : '点击上方「刷新联动诊断」后可展开查看每条底稿与三红原文对照。';
            }
            if (regenBtn) {
                const canRegen = Boolean(
                    bdItems.length > 0 &&
                    state.settings?.coexistApiRefine !== false &&
                    hasUsableCoexistAnalysisApi(state.settings) &&
                    state.hasChat &&
                    ta?.book
                );
                regenBtn.hidden = !canRegen;
                regenBtn.disabled = Boolean(state.running || ta?.busy || ta?.coexistRunning || analysisApiDirty());
            }
            if (listNode) {
                const html = bdItems.length > 0
                    ? renderCoexistBackdropItemsHtml(bdItems, state.settings)
                    : '<div class="egm-empty">点击上方「刷新联动诊断」加载每条宏观底稿与受控私密子句明细。</div>';
                if (listNode.dataset.rendered !== html) {
                    listNode.innerHTML = html;
                    listNode.dataset.rendered = html;
                }
            }
        }
    }

    const tokenNode = panel.querySelector('[data-state="tokenBreakdown"]');
    if (tokenNode) {
        const tb = inspector.tokenBreakdown;
        if (!tb) {
            tokenNode.innerHTML = '<div class="egm-empty">尚未捕获本轮生成出站请求；发送一轮消息后将显示三红归档、哈罗记忆、建图规则与遮蔽节省的 Token 估算。</div>';
        } else {
            const parts = [
                ['hist', '对话历史', Number(tb.historyTokens) || 0],
                ['ta', '三红归档', Number(tb.transamArchiveTokens) || 0],
                ['mem', '哈罗记忆', Number(tb.haroMemoryTokens) || 0],
                ['rule', '建图规则', Number(tb.haroBuildRulesTokens) || 0]
            ];
            const total = parts.reduce((sum, [, , value]) => sum + value, 0);
            const count = n => (Number(n) || 0).toLocaleString('zh-CN');
            tokenNode.innerHTML = `
              <div class="egm-ov-row egm-token-total">
                <strong>${count(total)} Token</strong>
                <span>${escapeHtml(tb.activeNpc || '')}</span>
              </div>
              <div class="egm-token-bar" aria-hidden="true">
                ${parts.map(([k, , n]) => `<span class="egm-tk-seg is-${k}" style="width:${total ? n * 100 / total : 0}%"></span>`).join('')}
              </div>
              <div class="egm-token-grid">
                ${parts.map(([k, label, n]) => `<span><i class="egm-tk-dot is-${k}"></i>${label}<strong>${count(n)}</strong></span>`).join('')}
                ${(tb.episodeHeaderTokens || tb.tomAnnotationTokens) ? `<span>段标题 / 二阶标注<strong>${count(tb.episodeHeaderTokens)} / ${count(tb.tomAnnotationTokens)}</strong></span>` : ''}
                <span class="egm-tk-saved">${egIcon('seal')}本轮遮蔽节省约<strong>${count(tb.maskedSavedTokens)} Token</strong></span>
              </div>`;
        }
    }

    const todosNode = panel.querySelector('[data-state="overviewTodos"]');
    if (todosNode) {
        const todos = [];
        const isCoexist = state.settings?.transamArchivePolicy === 'coexist';
        if (ta.pendingSync) todos.push(`<li>${egIcon('stack')} 三红大总结新增 ${ta.pendingSync.count || 0} 楼，等待手动增量同步。</li>`);
        if (isCoexist) {
            const unbuilt = transamUnbuiltActionable(ta.report);
            if (unbuilt.length > 0) {
                const unbuiltText = `（#${escapeHtml(unbuilt.slice(0, 6).join(', #'))}${unbuilt.length > 6 ? '…' : ''}）`;
                todos.push(`<li>${egIcon('book')} 协同共存：有 ${unbuilt.length} 楼尚未建图${unbuiltText}，可按需补齐以增强秘密防剧透。</li>`);
            }
            if (ta.coexistLastError) {
                todos.push(`<li>${egIcon('warning')} 精细宏观底稿上次生成失败：${escapeHtml(ta.coexistLastError)}（当前继续使用本地 0-API 规则安全兜底）。</li>`);
            }
        } else {
            if (ta.report && (ta.report.pending > 0 || (Array.isArray(ta.report.gapFloors) && ta.report.gapFloors.length > 0))) {
                const gaps = Array.isArray(ta.report.gapFloors) ? ta.report.gapFloors : [];
                const filtered = Array.isArray(ta.report.filteredFloors) ? ta.report.filteredFloors : [];
                const filteredSet = new Set(filtered);
                const actionable = gaps.filter(fl => !filteredSet.has(fl));
                if (gaps.length > 0 && actionable.length === 0 && filtered.length > 0 && !ta.report.stale && !ta.report.partial) {
                    const skipText = `（#${escapeHtml(filtered.slice(0, 6).join(', #'))}${filtered.length > 6 ? '…' : ''}）`;
                    todos.push(`<li>${egIcon('book')} 有 ${filtered.length} 楼未命中正文筛选规则${skipText}，已按规则跳过；如需纳入记忆请检查正文提取规则。</li>`);
                } else {
                    const gapText = gaps.length
                        ? `（#${escapeHtml(gaps.slice(0, 6).join(', #'))}${gaps.length > 6 ? '…' : ''}）`
                        : '';
                    todos.push(`<li>${egIcon('book')} ${escapeHtml(transamOutstanding(ta.report))}${gapText}，可同步三红大总结补缺。</li>`);
                }
            }
            if (ta.report?.partial > 0) todos.push(`<li>${egIcon('grid')} 有 ${ta.report.partial} 个三红归档单元仅部分覆盖，建议同步补齐。</li>`);
        }
        if (ta.detected && !ta.patched && ta.blockingHiddenFloors?.length) todos.push(`<li>${egIcon('warning')} 有 ${ta.blockingHiddenFloors.length} 个哈罗小幽灵楼可能阻塞原版三红大总结，可在设置或横幅一键释放。</li>`);
        if (ta.report?.stale > 0) todos.push(`<li>${egIcon('history')} 有 ${ta.report.stale} 条已转换三红总结已过期，建议同步更新。</li>`);
        if (ta.report?.stalePersonalRepair > 0) todos.push(`<li>${egIcon('profile')} 有 ${ta.report.stalePersonalRepair} 条单人物总结补缺已过期，建议核对。</li>`);
        const { structural, suspected } = auditIssueCounts(ta.report?.graphAudit);
        if (structural > 0) todos.push(`<li>${egIcon('warning')} 图谱体检检测到 ${structural} 项结构异常，建议点击「快速记忆体检」核查。</li>`);
        if (suspected > 0) todos.push(`<li>有 ${suspected} 项疑似重复，可在「快速记忆体检」中核对来源和知情人。</li>`);
        if (ta.invalidatedBatches?.length) todos.push(`<li>${egIcon('trash')} 有 ${ta.invalidatedBatches.length} 个三红批次因来源变化失效，相关记忆已标为来源已删。</li>`);
        if (Number(inspector.legacyVectorCount) > 0) todos.push(`<li>${egIcon('chain')} 有 ${inspector.legacyVectorCount} 条旧版未绑定向量等待认领。</li>`);
        todosNode.innerHTML = todos.length
            ? `<ul class="egm-todo-list">${todos.join('')}</ul>`
            : '<div class="egm-empty">当前一切协调正常，没有待处理的联动异常。</div>';
    }
}

function formatDataBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDataTimestamp(ts) {
    const n = Number(ts) || 0;
    if (!n) return '暂无记录';
    try {
        const d = new Date(n);
        const pad = v => String(v).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch { return '暂无记录'; }
}

async function copyPlainText(text) {
    try {
        if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(String(text || ''));
            return true;
        }
    } catch { /* fall through */ }
    return false;
}

function formatPersistedDataTextSummary(snap) {
    const c = snap.carriers || {};
    const lines = [
        `哈罗记忆库 v${PANEL_VERSION} · 落地数据摘要（已脱敏）`,
        `聊天：${snap.chatId || '未打开聊天'} · 修订号 rev #${c.indexedDb?.revision || 0} · 图谱版本 v${snap.graphVersion || 0}`,
        `本机 IndexedDB：${c.indexedDb?.mode === 'session' ? '仅内存会话' : '已就绪'} · 估算 ${formatDataBytes(c.indexedDb?.estimatedBytes)} · 已向量化 ${c.indexedDb?.vectorizedFacts || 0} 条${c.indexedDb?.savedChatsCount != null ? ` · 共存 ${c.indexedDb.savedChatsCount} 个聊天` : ''}`,
        `酒馆后端备份：${c.backendBackup?.status || 'idle'} · ${formatDataBytes(c.backendBackup?.bytes)} / ${formatDataBytes(c.backendBackup?.maxBytes)}`,
        `本地日志（localStorage）：${c.localStorage?.totalLogs || 0} 条（召回 ${c.localStorage?.recallLogs || 0} / 操作 ${c.localStorage?.opLogs || 0}）· ${formatDataBytes(c.localStorage?.bytes)}`,
        `角色：活跃 ${snap.actors?.activeNpcCount || 0} · 归档 ${snap.actors?.archivedNpcCount || 0} · 主角身份 ${snap.actors?.personaCount || 0} · 排除 ${snap.actors?.excludedCount || 0}`,
        `事实与事件：有效事实 ${snap.factsAndEvents?.activeFacts || 0}（总 ${snap.factsAndEvents?.totalFacts || 0}，秘密 ${snap.factsAndEvents?.secretCount || 0}）· 事件 ${snap.factsAndEvents?.totalEvents || 0} · 实体 ${snap.factsAndEvents?.totalEntities || 0}`,
        `知情与认知：有效知情边 ${snap.epistemic?.activeEdgeCount || 0} · 遗忘/撤权 ${snap.epistemic?.forgottenEdgeCount || 0} · 二阶认知 ${snap.epistemic?.beliefCount || 0} · 越界纠错 ${snap.epistemic?.leakCorrectionCount || 0}`,
        `约定与底稿：约定 ${snap.commitments?.total || 0}（进行中 ${snap.commitments?.activeCount || 0}）· 协同宏观底稿 ${snap.backdrops?.total || 0}`,
        `每楼纪要：已沉淀 ${snap.chronicles?.totalChronicles || 0} 楼（共 ${snap.chronicles?.totalChars || 0} 字 · 人工编辑 ${snap.chronicles?.manualEditedCount || 0} · 待补 ${snap.chronicles?.missingAssistantFloors || 0} 楼）`,
        `自学习与召回：习得代称 ${snap.learning?.aliasCount || 0} · 评分反馈 ${snap.learning?.feedbackCount || 0} · 核实召回 ${snap.learning?.verifiedRecallCount || 0}`,
        `楼层与分支：覆盖 ${snap.floors?.coveredCount || 0} 楼 · 在场记录 ${snap.floors?.presenceFloorCount || 0} 楼 · 重摇分支 ${snap.floors?.swipeBranchCount || 0}`
    ];
    return lines.join('\n');
}

function dataMatchQuery(query, ...fields) {
    if (!query) return true;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    for (const f of fields) {
        if (f == null) continue;
        if (Array.isArray(f)) {
            if (f.some(item => String(item ?? '').toLowerCase().includes(q))) return true;
        } else if (String(f).toLowerCase().includes(q)) {
            return true;
        }
    }
    return false;
}

function dataPagerHtml(total, pageSize) {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (pages <= 1) return '';
    const page = Math.min(dataPageIdx, pages - 1);
    return `<div class="egm-data-pager">
      <button class="menu_button egm-btn-sm" type="button" data-action="dataPage" data-page-delta="-1" ${page <= 0 ? 'disabled' : ''}>上一页</button>
      <span>第 ${page + 1} / ${pages} 页（共 ${total} 条）</span>
      <button class="menu_button egm-btn-sm" type="button" data-action="dataPage" data-page-delta="1" ${page >= pages - 1 ? 'disabled' : ''}>下一页</button>
    </div>`;
}

function renderDataCarriersHtml(snap) {
    const c = snap.carriers || {};
    const idb = c.indexedDb || {};
    const bk = c.backendBackup || {};
    const ls = c.localStorage || {};
    const st = c.extensionSettings || {};

    const bkStatusMap = {
        synced: ['已同步', 'is-ok'],
        pending: ['同步中', 'is-info'],
        too_large: ['超限（仅本机）', 'is-warn'],
        error: ['同步异常', 'is-warn'],
        idle: ['待写入', '']
    };
    const [bkLabel, bkCls] = bkStatusMap[bk.status] || ['待写入', ''];
    const idbOk = idb.mode !== 'session' && !idb.hasConflict;
    const idbLabel = idb.hasConflict ? '存在存档冲突' : (idb.mode === 'session' ? '仅本次会话' : 'IndexedDB 就绪');
    const idbCls = idb.hasConflict ? 'is-warn' : (idb.mode === 'session' ? 'is-warn' : 'is-ok');

    return `
      <article class="egm-data-carrier">
        <div class="egm-data-carrier-head">
          <span class="egm-data-carrier-name">${egIcon('stack')}本机图谱库</span>
          <span class="egm-ta-pill ${idbCls}">${idbLabel}</span>
        </div>
        <div class="egm-data-carrier-val">${escapeHtml(formatDataBytes(idb.estimatedBytes))}</div>
        <div class="egm-data-carrier-meta">
          <span>修订 rev #${idb.revision || 0}</span>
          <span>向量 ${idb.vectorizedFacts || 0} 条</span>
          ${idb.savedChatsCount != null ? `<span>共 ${idb.savedChatsCount} 聊</span>` : ''}
        </div>
        <div class="egm-data-carrier-sub">ST_EpistemicGraphRAG_DB · ${escapeHtml(formatDataTimestamp(idb.updatedAt))}</div>
      </article>
      <article class="egm-data-carrier">
        <div class="egm-data-carrier-head">
          <span class="egm-data-carrier-name">${egIcon('globe')}酒馆后端备份</span>
          <span class="egm-ta-pill ${bkCls}">${bkLabel}</span>
        </div>
        <div class="egm-data-carrier-val">${escapeHtml(formatDataBytes(bk.bytes))} <small>/ ${escapeHtml(formatDataBytes(bk.maxBytes))}</small></div>
        <div class="egm-data-bar" aria-hidden="true"><span style="width:${Math.min(100, Number(bk.ratio) || 0)}%"></span></div>
        <div class="egm-data-carrier-sub">${idb.uid ? `UID ${escapeHtml(idb.uid.slice(0, 12))}…` : 'chatMetadata 跨设备随聊保存'}${bk.error ? ` · ${escapeHtml(bk.error.slice(0, 28))}` : ''}</div>
      </article>
      <article class="egm-data-carrier">
        <div class="egm-data-carrier-head">
          <span class="egm-data-carrier-name">${egIcon('book')}本地日志缓存</span>
          <span class="egm-ta-pill ${ls.sessionOnly ? 'is-warn' : 'is-info'}">${ls.sessionOnly ? '内存暂存' : 'localStorage'}</span>
        </div>
        <div class="egm-data-carrier-val">${ls.totalLogs || 0} 条 <small>${escapeHtml(formatDataBytes(ls.bytes))}</small></div>
        <div class="egm-data-carrier-meta">
          <span>召回 ${ls.recallLogs || 0}</span>
          <span>操作 ${ls.opLogs || 0}</span>
          <span>已评分 ${ls.ratedLogs || 0}</span>
        </div>
        <div class="egm-data-carrier-sub">开场回执 ${ls.openingReceiptCount || 0} 条 · 悬浮球位${ls.hasFabPos ? '已记住' : '默认'}</div>
      </article>
      <article class="egm-data-carrier">
        <div class="egm-data-carrier-head">
          <span class="egm-data-carrier-name">${egIcon('adjust')}全局扩展设置</span>
          <span class="egm-ta-pill is-ok">接口 ${st.configuredApis || 0}/${st.totalApis || 4}</span>
        </div>
        <div class="egm-data-carrier-val">${escapeHtml((st.policyLabel || '').split('（')[0] || '默认')}</div>
        <div class="egm-data-carrier-meta">
          <span>配置档 ${st.providerProfilesCount || 0}</span>
          <span>改写提示词 ${st.customPromptsCount || 0}</span>
        </div>
        <div class="egm-data-carrier-sub">extension_settings · 全部密钥脱敏保护</div>
      </article>`;
}

function renderDataAllSection(snap, q) {
    const buckets = [
        ['actors', 'profile', '角色与主角档案', `${snap.actors.activeNpcCount} 活跃 / ${snap.actors.archivedNpcCount} 归档 · ${snap.actors.personaCount} 主角`, '人物稳定设定、动态状态、单向关系、阶段结晶与排除名单'],
        ['facts', 'book', '事实与事件库', `${snap.factsAndEvents.activeFacts} 事实 · ${snap.factsAndEvents.totalEvents} 事件 · ${snap.factsAndEvents.totalEntities} 实体`, '所有落地事实、重要度层级、秘密标记、向量状态与实体索引'],
        ['epistemic', 'seal', '知情权与认知演变', `${snap.epistemic.activeEdgeCount} 知情边 · ${snap.epistemic.beliefCount} 二阶认知 · ${snap.epistemic.leakCorrectionCount} 纠错`, '谁通过何种途径在几楼获知、传闻失真与自动越界纠错台账'],
        ['commitments', 'pin', '约定与伏笔账本', `${snap.commitments.total} 条约定（${snap.commitments.activeCount} 进行中）`, '承诺内容、知情者、地点/时间/物品/前置事实触发条件'],
        ['chronicles', 'book', '每楼原生纪要（4.0）', `${snap.chronicles?.totalChronicles || 0} 楼纪要 · ${snap.chronicles?.totalChars || 0} 字${snap.chronicles?.missingAssistantFloors ? ` · 待补 ${snap.chronicles.missingAssistantFloors} 楼` : ''}`, '逐楼详尽剧情纪要、公开/私密视角分段、在线编辑、单楼重跑与纯净世界书导出'],
        ['backdrops', 'stack', '协同共存宏观底稿', `${snap.backdrops.total} 条缓存（${snap.backdrops.splitCount} 脱敏 / ${snap.backdrops.cleanCount} 纯净）`, '三红大总结拆分后的纯净宏观底稿与受控私密子句缓存'],
        ['learning', 'star', '自学习与召回沉淀', `${snap.learning.aliasCount} 代称 · ${snap.learning.feedbackCount} 反馈 · ${snap.learning.verifiedRecallCount} 核实`, 'AI 评分习得代称词典、分支绑定权重反馈与召回提及回执'],
        ['floors', 'clock', '楼层、时间轴与分支', `${snap.floors.coveredCount} 覆盖楼 · ${snap.floors.swipeBranchCount} 分支快照`, '剧情时间锚点、各楼在场角色表、重摇回退分支与冷却键']
    ];
    const bucketHtml = `<section class="egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('grid')}当前聊天落地数据分类（点击任意卡片查看明细）</h4>
      </div>
      <div class="egm-data-bucket-grid">
        ${buckets.map(([id, ico, title, stat, desc]) => `
          <button type="button" class="egm-data-bucket-card" data-action="setDataSection" data-data-section="${id}">
            <div class="egm-data-bucket-top">
              <span class="egm-data-bucket-title">${egIcon(ico)}${escapeHtml(title)}</span>
              ${egIcon('right')}
            </div>
            <div class="egm-data-bucket-stat">${escapeHtml(stat)}</div>
            <div class="egm-data-bucket-desc">${escapeHtml(desc)}</div>
          </button>`).join('')}
      </div>
    </section>`;

    const tc = snap.factsAndEvents.tierCounts || {};
    const tierTotal = Math.max(1, (tc.core || 0) + (tc.long || 0) + (tc.stage || 0) + (tc.temp || 0));
    const tierParts = [
        ['core', '核心记忆', tc.core || 0],
        ['long', '长期记忆', tc.long || 0],
        ['stage', '阶段记忆', tc.stage || 0],
        ['temp', '临时细节', tc.temp || 0]
    ];
    const distHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('constellation')}记忆质量分布与健康指标</h4>
        <span class="egm-hint-text">当前有效事实 ${snap.factsAndEvents.activeFacts} 条</span>
      </div>
      <div class="egm-data-tier-bar" aria-hidden="true">
        ${tierParts.map(([k, , n]) => `<span class="is-${k}" style="width:${snap.factsAndEvents.activeFacts ? (n * 100 / tierTotal) : 0}%"></span>`).join('')}
      </div>
      <div class="egm-data-pill-row">
        ${tierParts.map(([k, label, n]) => `<span class="egm-ta-pill egm-tier-pill is-${k}">${label}：${n}</span>`).join('')}
        <span class="egm-ta-pill">秘密：${snap.factsAndEvents.secretCount}</span>
        <span class="egm-ta-pill is-info">已向量化：${snap.factsAndEvents.vectorizedCount}</span>
        <span class="egm-ta-pill">已替代：${snap.factsAndEvents.supersededCount}</span>
        <span class="egm-ta-pill">已精简：${snap.factsAndEvents.compactedCount}</span>
        ${snap.factsAndEvents.deletedCount > 0 ? `<span class="egm-ta-pill is-warn">来源失效：${snap.factsAndEvents.deletedCount}</span>` : ''}
      </div>
    </section>`;

    const inv = snap.dbInventory;
    const invRows = Array.isArray(inv?.chats)
        ? inv.chats.filter(row => dataMatchQuery(q, row.chatId, row.uid))
        : [];
    const invHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('stack')}本机 IndexedDB 全部聊天存档</h4>
        <span class="egm-hint-text">${inv ? `共 ${inv.chatCount} 个聊天 · 增量帧 ${inv.deltaCount} · 冲突对 ${inv.pairCount} · 升级副本 ${inv.upgradeCopyCount}` : (dataDbLoading ? '正在扫描本机数据库…' : '点击「刷新」加载全量清单')}</span>
      </div>
      ${inv && invRows.length ? `<div class="egm-data-chat-list">${invRows.slice(0, 20).map(row => {
          const isCur = row.chatId === snap.chatId;
          return `<div class="egm-data-chat-row${isCur ? ' is-current' : ''}">
            <div class="egm-data-chat-main">
              <strong>${escapeHtml(row.chatId)}</strong>
              ${isCur ? '<span class="egm-ta-pill is-ok">当前聊天</span>' : ''}
              ${row.revision ? `<span class="egm-ta-pill">rev #${row.revision}</span>` : ''}
            </div>
            <div class="egm-data-chat-stats">
              <span>${row.npcCount} 角色</span>
              <span>${row.factCount} 事实</span>
              <span>${row.eventCount} 事件</span>
              ${row.backdropCount ? `<span>${row.backdropCount} 底稿</span>` : ''}
              ${row.commitmentCount ? `<span>${row.commitmentCount} 约定</span>` : ''}
              <span class="egm-data-muted">${escapeHtml(formatDataTimestamp(row.updatedAt))}</span>
            </div>
          </div>`;
      }).join('')}</div>` : `<div class="egm-empty">${inv ? '暂无匹配的本机存档记录。' : '本机存档清单加载中…'}</div>`}
    </section>`;

    const st = snap.settingsSnapshot || {};
    const apiNames = { summary: '建图与回填接口', analysis: '记忆分析接口', vector: '向量增强接口', rerank: '召回精排接口' };
    const settingsHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('adjust')}全局配置与接口落盘快照（已脱敏）</h4>
        <span class="egm-hint-text">最近窗口 ${st.recentWindowSize || 16} 楼 · TopK ${st.topK || 8} · 注入上限 ${st.maxPromptChars || 3200} 字</span>
      </div>
      <div class="egm-data-pill-row" style="margin-bottom:8px;">
        <span class="egm-ta-pill ${st.enabled ? 'is-ok' : 'is-warn'}">总开关：${st.enabled ? '已启用' : '已关闭'}</span>
        <span class="egm-ta-pill is-info">归档策略：${escapeHtml(st.transamArchiveLabel || '')}</span>
        <span class="egm-ta-pill">建图模式：${escapeHtml(st.realtimeBuildLabel || '')}</span>
        <span class="egm-ta-pill">自动约定：${st.autoCommitments ? '开' : '关'}</span>
        <span class="egm-ta-pill">一致性守卫：${st.consistencyGuard ? '开' : '关'}</span>
        <span class="egm-ta-pill">AI 召回评分：${st.autoJudgeRecall ? '开' : '关'}</span>
        <span class="egm-ta-pill">LLM 精排：${st.llmRerank ? '开' : '关'}</span>
        <span class="egm-ta-pill ${st.nativeChronicle?.enabled !== false ? 'is-ok' : ''}">每楼纪要：${st.nativeChronicle?.enabled !== false ? `${st.nativeChronicle?.writeMode === 'relay' ? '接力' : '合体'} · 留${st.nativeChronicle?.keepRecentRawFloors || 5}楼` : '关'}</span>
      </div>
      <div class="egm-data-api-grid">
        ${(st.apis || []).map(a => `
          <div class="egm-data-api-card">
            <div class="egm-data-api-head">
              <strong>${escapeHtml(apiNames[a.kind] || a.kind)}</strong>
              <span class="egm-ta-pill ${a.configured ? 'is-ok' : ''}">${escapeHtml(a.modeLabel)}</span>
            </div>
            <div class="egm-data-api-line">${a.model ? `模型：<code>${escapeHtml(a.model)}</code>` : '模型：默认 / 沿用'}${a.endpoint ? ` · 端点：<code>${escapeHtml(a.endpoint)}</code>` : ''}</div>
            <div class="egm-data-api-line">密钥：${escapeHtml(a.keyMasked)}${a.stream ? ' · 流式' : ''}${a.disableThinking ? ' · 关思考' : (a.thinkingLevel && a.thinkingLevel !== 'default' ? ` · 思考:${escapeHtml(a.thinkingLevel)}` : '')}${a.maxOutputTokens ? ` · 上限 ${a.maxOutputTokens}` : ''}</div>
          </div>`).join('')}
      </div>
    </section>`;

    return bucketHtml + distHtml + invHtml + settingsHtml;
}

function renderDataActorsSection(snap, q) {
    const a = snap.actors || {};
    const selfTitleOf = n => String(n?.selfTitle || n?.profilePairs?.find(p => p.key === 'selfTitle')?.value || '').trim();
    const npcs = (a.npcs || []).filter(n => dataMatchQuery(q, n.name, n.id, selfTitleOf(n), n.selfTitleVariants, n.aliases, n.abilities, n.profilePairs.map(p => p.value), n.relations.map(r => `${r.targetName} ${r.kind} ${r.addressAs} ${(r.addressVariants || []).join(' ')}`)));
    const personaHtml = a.personas?.length ? `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('star')}主角身份记录（${a.personas.length}）</h4>
        <span class="egm-hint-text">支持中途切换人设并按楼层回溯</span>
      </div>
      <div class="egm-data-pill-row">
        ${a.personas.map(p => `<span class="egm-ta-pill ${p.active ? 'is-ok' : ''}">${p.active ? '当前主角：' : '历史身份：'}${escapeHtml(p.name)}（记忆 ${p.knowledgeCount} · 关系 ${p.relationCount}）</span>`).join('')}
      </div>
      ${a.personaFloors?.length ? `<div class="egm-hint-text" style="margin-top:6px;">身份楼层绑定：${a.personaFloors.slice(-10).map(pf => `#${pf.floor} ${escapeHtml(pf.name)}`).join(' · ')}</div>` : ''}
    </section>` : '';

    const npcCards = npcs.length ? `<div class="egm-data-card-grid">${npcs.map(n => {
        const selfTitle = selfTitleOf(n);
        const selfVars = Array.isArray(n.selfTitleVariants) ? n.selfTitleVariants.filter(v => v && v !== selfTitle) : [];
        const visiblePairs = (n.profilePairs || []).filter(p => p.key !== 'selfTitle');
        return `
      <article class="egm-data-item-card">
        <div class="egm-data-item-head">
          <div class="egm-data-item-title">
            <strong>${escapeHtml(n.name)}</strong>
            ${selfTitle ? `<span class="egm-ta-pill egm-data-self-title">自称「${escapeHtml(selfTitle)}」${selfVars.length ? `（偶用「${escapeHtml(selfVars.join('」「'))}」）` : ''}</span>` : ''}
            ${n.isProtagonist ? '<span class="egm-ta-pill is-accent">主角</span>' : ''}
            ${n.archived ? '<span class="egm-ta-pill">已归档</span>' : '<span class="egm-ta-pill is-ok">活跃</span>'}
          </div>
          <button class="menu_button egm-btn-sm" type="button" data-action="dataOpenNpc" data-npc-id="${escapeHtml(n.id)}">去记忆页 →</button>
        </div>
        <div class="egm-data-pill-row">
          <span class="egm-ta-pill is-info">持记忆 ${n.heldCount}</span>
          ${n.rumorCount ? `<span class="egm-ta-pill is-warn">传闻/失真 ${n.rumorCount}</span>` : ''}
          ${n.forgottenCount ? `<span class="egm-ta-pill">遗忘/撤权 ${n.forgottenCount}</span>` : ''}
          <span class="egm-ta-pill">关系 ${n.relations.length}</span>
          <span class="egm-ta-pill">结晶 ${n.chapters.length}</span>
        </div>
        ${n.aliases.length ? `<div class="egm-data-kv"><span>别名</span><div>${escapeHtml(n.aliases.join('、'))}</div></div>` : ''}
        ${n.abilities.length ? `<div class="egm-data-kv"><span>能力</span><div>${escapeHtml(n.abilities.join('、'))}</div></div>` : ''}
        ${visiblePairs.length ? `<div class="egm-data-kv-grid">${visiblePairs.slice(0, 8).map(p => `<div class="egm-data-kv-chip"><span>${escapeHtml(p.label)}</span><strong>${escapeHtml(p.value)}</strong></div>`).join('')}</div>` : ''}
        ${n.relations.length ? `<div class="egm-data-rel-list">${n.relations.slice(0, 6).map(r => {
            const rv = Array.isArray(r.addressVariants) ? r.addressVariants.filter(v => v && v !== r.addressAs) : [];
            return `<span class="egm-ta-pill">${escapeHtml(`→ ${r.targetName}`)}${r.addressAs ? ` 称「${escapeHtml(r.addressAs)}」${rv.length ? `（偶用「${escapeHtml(rv.join('」「'))}」）` : ''}` : ''}${r.kind ? ` · ${escapeHtml(r.kind)}` : ''}${r.stance ? `(${escapeHtml(r.stance)})` : ''}</span>`;
        }).join('')}</div>` : ''}
      </article>`;
    }).join('')}</div>` : '<div class="egm-empty">暂无匹配的角色档案记录。</div>';

    const exclHtml = a.excluded?.length ? `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head"><h4>${egIcon('hide')}作者排除角色（${a.excluded.length}）</h4></div>
      <div class="egm-data-pill-row">${a.excluded.map(e => `<span class="egm-ta-pill">${escapeHtml(e.name)}${e.aliases?.length ? `（${escapeHtml(e.aliases.join('、'))}）` : ''}</span>`).join('')}</div>
    </section>` : '';

    return personaHtml + `<section class="egm-data-section"><div class="egm-data-sec-head"><h4>${egIcon('profile')}已落盘角色档案（${npcs.length}/${a.totalNpcCount || 0}）</h4></div>${npcCards}</section>` + exclHtml;
}

function renderDataFactsSection(snap, q) {
    const fe = snap.factsAndEvents || {};
    const subTabs = [
        ['all', `全部事实 (${fe.totalFacts || 0})`],
        ['secret', `仅秘密 (${fe.secretCount || 0})`],
        ['core', `核心记忆 (${fe.tierCounts?.core || 0})`],
        ['vector', `已向量化 (${fe.vectorizedCount || 0})`],
        ['superseded', `已替代 (${fe.supersededCount || 0})`],
        ['events', `事件记录 (${fe.totalEvents || 0})`],
        ['entities', `实体词典 (${fe.totalEntities || 0})`]
    ];
    const subBar = `<div class="egm-data-subpills">${subTabs.map(([id, label]) => `<button type="button" class="egm-pill-btn${dataFactFilter === id ? ' is-active' : ''}" data-action="setDataFactFilter" data-data-fact-filter="${id}">${escapeHtml(label)}</button>`).join('')}</div>`;
    const PAGE = 24;

    if (dataFactFilter === 'entities') {
        const list = (fe.entities || []).filter(e => dataMatchQuery(q, e.name));
        return subBar + (list.length
            ? `<section class="egm-settings-card egm-data-section"><div class="egm-data-sec-head"><h4>${egIcon('constellation')}实体倒排索引（${list.length} 项）</h4></div><div class="egm-data-pill-row">${list.slice(0, 160).map(e => `<span class="egm-ta-pill">${escapeHtml(e.name)} <strong>${e.count}</strong></span>`).join('')}</div></section>`
            : '<div class="egm-empty">暂无匹配的实体索引。</div>');
    }

    if (dataFactFilter === 'events') {
        const list = (fe.events || []).filter(ev => dataMatchQuery(q, ev.id, `#${ev.floor}`, ev.timestamp, ev.location, ev.summary, ev.participants, ev.sourceKind));
        const page = Math.min(dataPageIdx, Math.max(0, Math.ceil(list.length / PAGE) - 1));
        const slice = list.slice(page * PAGE, (page + 1) * PAGE);
        return subBar + (slice.length ? `<div class="egm-data-list">${slice.map(ev => `
          <article class="egm-data-row-card">
            <div class="egm-data-item-head">
              <div class="egm-data-item-title">
                <span class="egm-ta-pill is-info">#${ev.floor >= 0 ? ev.floor : '?'}</span>
                <span class="egm-ta-pill">${escapeHtml(ev.sourceKind)}</span>
                <span class="egm-ta-pill ${ev.coverageComplete ? 'is-ok' : 'is-warn'}">${ev.coverageComplete ? '覆盖完整' : '待补核'}</span>
                ${ev.sourceDeleted ? '<span class="egm-ta-pill is-warn">来源失效</span>' : ''}
              </div>
              <span class="egm-data-muted">事实 ${ev.factCount} 条${ev.timestamp ? ` · ${escapeHtml(ev.timestamp)}` : ''}${ev.location ? ` · ${escapeHtml(ev.location)}` : ''}</span>
            </div>
            ${ev.summary ? `<div class="egm-data-row-text">${escapeHtml(ev.summary)}</div>` : ''}
            ${ev.participants.length ? `<div class="egm-data-pill-row"><span class="egm-data-muted">在场：</span>${ev.participants.map(p => `<span class="egm-ta-pill">${escapeHtml(p)}</span>`).join('')}</div>` : ''}
          </article>`).join('')}</div>${dataPagerHtml(list.length, PAGE)}` : '<div class="egm-empty">暂无匹配的事件记录。</div>');
    }

    let list = fe.facts || [];
    if (dataFactFilter === 'secret') list = list.filter(f => f.isSecret && !f.sourceDeleted);
    else if (dataFactFilter === 'core') list = list.filter(f => f.tier === 'core' && !f.sourceDeleted);
    else if (dataFactFilter === 'vector') list = list.filter(f => f.hasEmbedding && !f.sourceDeleted);
    else if (dataFactFilter === 'superseded') list = list.filter(f => f.supersededBy);
    list = list.filter(f => dataMatchQuery(q, f.id, f.shortId, `#${f.floor}`, f.content, f.timestamp, f.location, f.entities, f.keywords, f.holders.map(h => h.name)));

    const page = Math.min(dataPageIdx, Math.max(0, Math.ceil(list.length / PAGE) - 1));
    const slice = list.slice(page * PAGE, (page + 1) * PAGE);
    return subBar + (slice.length ? `<div class="egm-data-list">${slice.map(f => `
      <article class="egm-data-row-card${f.sourceDeleted ? ' is-dim' : ''}">
        <div class="egm-data-item-head">
          <div class="egm-data-item-title">
            <span class="egm-ta-pill is-accent">${escapeHtml(f.shortId)}</span>
            <span class="egm-ta-pill">#${f.floor >= 0 ? f.floor : '?'}</span>
            <span class="egm-ta-pill egm-tier-pill is-${f.tier}">${escapeHtml(f.tierLabel)}</span>
            ${f.isSecret ? '<span class="egm-ta-pill is-warn">秘密</span>' : ''}
            ${f.worldVerified ? '<span class="egm-ta-pill is-info">宏观背景</span>' : ''}
            ${f.hasEmbedding ? '<span class="egm-ta-pill is-ok">已向量</span>' : ''}
            ${f.supersededBy ? `<span class="egm-ta-pill">被 ${escapeHtml(f.supersededBy)} 替代</span>` : ''}
            ${f.compacted ? '<span class="egm-ta-pill">已精简</span>' : ''}
            ${f.sourceDeleted ? '<span class="egm-ta-pill is-warn">来源失效</span>' : ''}
          </div>
          <span class="egm-data-muted">${[f.timestamp, f.location].filter(Boolean).map(escapeHtml).join(' · ')}</span>
        </div>
        <div class="egm-data-row-text">${escapeHtml(f.content)}</div>
        <div class="egm-data-pill-row">
          ${f.holders.length
              ? `<span class="egm-data-muted">知情：</span>${f.holders.map(h => `<span class="egm-ta-pill">${escapeHtml(h.name)}·${escapeHtml(h.sourceLabel)}</span>`).join('')}`
              : '<span class="egm-data-muted">无角色知情授权</span>'}
        </div>
      </article>`).join('')}</div>${dataPagerHtml(list.length, PAGE)}` : '<div class="egm-empty">暂无匹配的事实记录。</div>');
}

function renderDataEpistemicSection(snap, q) {
    const ep = snap.epistemic || {};
    const PAGE = 24;
    const summaryHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('seal')}知情途径分布（有效 ${ep.activeEdgeCount || 0} 条 · 失真/传闻 ${ep.distortedEdgeCount || 0} · 遗忘/撤权 ${ep.forgottenEdgeCount || 0}）</h4>
      </div>
      <div class="egm-data-pill-row">
        ${(ep.sourceCounts || []).map(sc => `<span class="egm-ta-pill is-info">${escapeHtml(sc.label)}：${sc.count}</span>`).join('') || '<span class="egm-data-muted">暂无知情边</span>'}
      </div>
    </section>`;

    const beliefs = (ep.beliefs || []).filter(b => dataMatchQuery(q, b.owner, b.target, b.factId, b.factContent, b.basis, `#${b.floor}`));
    const beliefsHtml = beliefs.length ? `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head"><h4>${egIcon('eye')}二阶认知观测（${beliefs.length} 条 · 谁以为谁知情）</h4></div>
      <div class="egm-data-list">${beliefs.slice(0, 20).map(b => `
        <article class="egm-data-row-card">
          <div class="egm-data-item-head">
            <div class="egm-data-item-title">
              <span class="egm-ta-pill">#${b.floor >= 0 ? b.floor : '?'}</span>
              <strong>${escapeHtml(b.owner)}</strong> 认为 <strong>${escapeHtml(b.target)}</strong>
              <span class="egm-ta-pill is-info">${escapeHtml(b.state || '认知观测')}</span>
            </div>
            <span class="egm-data-muted">${escapeHtml(b.factId)}</span>
          </div>
          <div class="egm-data-row-text">${escapeHtml(b.factContent)}</div>
          ${b.basis ? `<div class="egm-hint-text">依据：${escapeHtml(b.basis)}</div>` : ''}
        </article>`).join('')}</div>
    </section>` : '';

    const leaks = (ep.leakCorrections || []).filter(l => dataMatchQuery(q, l.npcName, l.factId, l.factContent, l.reason, `#${l.floor}`));
    const leaksHtml = leaks.length ? `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head"><h4>${egIcon('warning')}自动越界纠错台账（${leaks.length} 条）</h4></div>
      <div class="egm-data-list">${leaks.slice(0, 20).map(l => `
        <article class="egm-data-row-card">
          <div class="egm-data-item-head">
            <div class="egm-data-item-title">
              <span class="egm-ta-pill is-warn">${escapeHtml(l.status)}</span>
              <strong>${escapeHtml(l.npcName)}</strong> · <span class="egm-ta-pill">${escapeHtml(l.factId)}</span>
              ${l.floor >= 0 ? `<span class="egm-ta-pill">#${l.floor}</span>` : ''}
            </div>
            <span class="egm-data-muted">${escapeHtml(formatDataTimestamp(l.at))}</span>
          </div>
          ${l.factContent ? `<div class="egm-data-row-text">${escapeHtml(l.factContent)}</div>` : ''}
          ${l.reason ? `<div class="egm-hint-text">处理说明：${escapeHtml(l.reason)}</div>` : ''}
        </article>`).join('')}</div>
    </section>` : '';

    const edges = (ep.edges || []).filter(e => dataMatchQuery(q, e.npcName, e.shortId, e.factId, e.factContent, e.distortedContent, e.sourceLabel, e.sourceNpc, `#${e.learnedAtMsg}`));
    const page = Math.min(dataPageIdx, Math.max(0, Math.ceil(edges.length / PAGE) - 1));
    const slice = edges.slice(page * PAGE, (page + 1) * PAGE);
    const edgesHtml = `<section class="egm-data-section">
      <div class="egm-data-sec-head"><h4>${egIcon('chain')}角色知情边明细（${edges.length} 条）</h4></div>
      ${slice.length ? `<div class="egm-data-list">${slice.map(e => `
        <article class="egm-data-row-card${e.forgotten ? ' is-dim' : ''}">
          <div class="egm-data-item-head">
            <div class="egm-data-item-title">
              <strong>${escapeHtml(e.npcName)}</strong>
              <span class="egm-ta-pill is-accent">${escapeHtml(e.shortId)}</span>
              <span class="egm-ta-pill is-info">${escapeHtml(e.sourceLabel)}${e.sourceNpc ? ` · 来自 ${escapeHtml(e.sourceNpc)}` : ''}</span>
              ${e.learnedAtMsg >= 0 ? `<span class="egm-ta-pill">获知 #${e.learnedAtMsg}</span>` : ''}
              ${e.forgotten ? '<span class="egm-ta-pill is-warn">已遗忘/撤权</span>' : ''}
              ${e.historyCount > 1 ? `<span class="egm-ta-pill">演变 ${e.historyCount} 次</span>` : ''}
            </div>
            <span class="egm-data-muted">置信度 ${Math.round((Number(e.confidence) || 0) * 100)}%</span>
          </div>
          <div class="egm-data-row-text">${escapeHtml(e.factContent)}</div>
          ${e.distortedContent ? `<div class="egm-data-distorted">${egIcon('rumor')}主观认知偏差：${escapeHtml(e.distortedContent)}</div>` : ''}
        </article>`).join('')}</div>${dataPagerHtml(edges.length, PAGE)}` : '<div class="egm-empty">暂无匹配的知情边记录。</div>'}
    </section>`;

    return summaryHtml + beliefsHtml + leaksHtml + edgesHtml;
}

function renderDataCommitmentsSection(snap, q) {
    const cm = snap.commitments || {};
    const statusMap = {
        active: ['进行中', 'is-info'],
        pending: ['进行中', 'is-info'],
        fulfilled: ['已兑现', 'is-ok'],
        resolved: ['已兑现', 'is-ok'],
        broken: ['已违背', 'is-warn'],
        abandoned: ['已放弃', '']
    };
    const items = (cm.items || []).filter(c => dataMatchQuery(q, c.id, c.content, c.status, c.knowers, c.withNpcs, c.triggerLocation, c.triggerTime, c.triggerItems));
    if (!items.length) return '<div class="egm-empty">当前聊天暂无落盘的约定或伏笔记录。</div>';
    return `<div class="egm-data-list">${items.map(c => {
        const [stLabel, stCls] = statusMap[c.status] || [c.status || '未知', ''];
        const triggers = [
            c.triggerTime ? `时间：${c.triggerTime}` : '',
            c.triggerLocation ? `地点：${c.triggerLocation}` : '',
            c.triggerItems?.length ? `物品：${c.triggerItems.join('、')}` : '',
            c.prerequisiteFacts?.length ? `前置事实：${c.prerequisiteFacts.join('、')}` : ''
        ].filter(Boolean);
        return `<article class="egm-data-row-card">
          <div class="egm-data-item-head">
            <div class="egm-data-item-title">
              <span class="egm-ta-pill ${stCls}">${escapeHtml(stLabel)}</span>
              ${c.createdAtMsg >= 0 ? `<span class="egm-ta-pill">立约 #${c.createdAtMsg}</span>` : ''}
              ${c.resolvedAtMsg != null ? `<span class="egm-ta-pill is-ok">结清 #${c.resolvedAtMsg}</span>` : ''}
              ${c.factId ? `<span class="egm-ta-pill">${escapeHtml(c.factId)}</span>` : ''}
            </div>
            <span class="egm-data-muted">${escapeHtml(c.id)}</span>
          </div>
          <div class="egm-data-row-text">${escapeHtml(c.content)}</div>
          <div class="egm-data-pill-row">
            ${c.knowers.length ? `<span class="egm-data-muted">知情：</span>${c.knowers.map(k => `<span class="egm-ta-pill">${escapeHtml(k)}</span>`).join('')}` : ''}
            ${c.withNpcs.length ? `<span class="egm-data-muted">对象：</span>${c.withNpcs.map(k => `<span class="egm-ta-pill is-accent">${escapeHtml(k)}</span>`).join('')}` : ''}
          </div>
          ${triggers.length ? `<div class="egm-hint-text">触发条件：${escapeHtml(triggers.join(' · '))}</div>` : ''}
        </article>`;
    }).join('')}</div>`;
}

function renderDataBackdropsSection(snap, q) {
    const bd = snap.backdrops || {};
    const items = (bd.items || []).filter(item => dataMatchQuery(q, item.sourceLabel, item.floorLabel, item.batch, item.publicBackdrop, item.model, item.gatedDetails.map(d => d.text)));
    if (!items.length) {
        return `<div class="egm-empty">当前图谱尚未缓存协同共存宏观底稿。切换到「协同共存」策略并生成底稿后，每条纯净底稿与剥离的私密子句都会落盘保存在此。</div>`;
    }
    return `<div class="egm-data-list">${items.map(item => `
      <article class="egm-ta-bd-card">
        <div class="egm-ta-bd-head">
          <span class="egm-ta-bd-title">
            <span class="egm-ta-pill is-ok">${item.clean ? '✓ 原文纯净' : '✓ 精细去密'}</span>
            <span>${escapeHtml(item.sourceLabel)}${item.floorLabel ? ` · ${escapeHtml(item.floorLabel)}` : ''}</span>
          </span>
          <span class="egm-ta-bd-meta">${[item.model ? `模型：${item.model}` : '', formatDataTimestamp(item.updatedAt)].filter(Boolean).map(escapeHtml).join(' · ')}</span>
        </div>
        <div class="egm-ta-bd-sec">
          <div class="egm-ta-bd-label">纯净宏观底稿（未知角色可见）</div>
          ${item.publicBackdrop
              ? `<div class="egm-ta-bd-text">${escapeHtml(item.publicBackdrop)}</div>`
              : '<div class="egm-ta-bd-empty">整段均为私密内容，对未知角色留空</div>'}
        </div>
        ${item.gatedDetails.length ? `<div class="egm-ta-bd-sec">
          <div class="egm-ta-bd-label">受控私密子句（仅知情人出站 0ms 拼回 · ${item.gatedDetails.length} 条）</div>
          <ul class="egm-ta-bd-gated">${item.gatedDetails.map(d => `
            <li>
              <span class="egm-ta-pill ${d.secret ? 'is-warn' : 'is-info'}">${d.secret ? '秘密' : '局部'}</span>
              ${d.factIds.length ? d.factIds.map(fid => `<span class="egm-ta-pill">${escapeHtml(fid)}</span>`).join('') : '<span class="egm-ta-pill">仅旁白</span>'}
              <span>${escapeHtml(d.text)}</span>
            </li>`).join('')}</ul>
        </div>` : ''}
        <details class="egm-ta-bd-orig">
          <summary>缓存校验指纹</summary>
          <div class="egm-data-kv-line">sourceStamp: <code>${escapeHtml(item.sourceStamp || '-')}</code> · factsDigest: <code>${escapeHtml(item.factsDigest || '-')}</code></div>
        </details>
      </article>`).join('')}</div>`;
}

function renderDataLearningSection(snap, q) {
    const ln = snap.learning || {};
    const aliases = (ln.aliases || []).filter(a => dataMatchQuery(q, a.npcName, a.term, a.canonical));
    const aliasHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('star')}自学习代称词典（${aliases.length} 条 · 按角色与习得楼层隔离）</h4>
      </div>
      ${aliases.length ? `<div class="egm-data-list">${aliases.map(a => `
        <div class="egm-data-alias-row">
          <div class="egm-data-item-title">
            <span class="egm-ta-pill is-accent">${escapeHtml(a.npcName)}</span>
            <strong>「${escapeHtml(a.term)}」</strong> → <strong>「${escapeHtml(a.canonical)}」</strong>
            <span class="egm-ta-pill">命中 ${a.count} 次</span>
            ${a.floor != null ? `<span class="egm-ta-pill">习得 #${a.floor}</span>` : ''}
          </div>
          <button class="menu_button egm-btn-sm" type="button" data-action="removeLearnedAlias" data-alias-npc="${escapeHtml(a.npcId || '')}" data-alias-term="${escapeHtml(a.term)}">移除</button>
        </div>`).join('')}</div>` : '<div class="egm-empty">暂无习得代称记录。</div>'}
    </section>`;

    const feedback = (ln.feedback || []).filter(f => dataMatchQuery(q, f.key, f.floor != null ? `#${f.floor}` : ''));
    const fbHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('adjust')}AI 评分反馈权重（${feedback.length} 条分支绑定记录）</h4>
      </div>
      ${feedback.length ? `<div class="egm-data-pill-row">${feedback.slice(0, 30).map(f => `
        <span class="egm-ta-pill">${f.floor != null ? `#${f.floor} · ` : ''}命中 ${f.hitCount} / 冗余 ${f.noiseCount} / 过期 ${f.staleCount} / 越界 ${f.leakCount}${f.missedCount ? ` / 漏召回 ${f.missedCount}` : ''}</span>`).join('')}</div>` : '<div class="egm-empty">暂无落盘的评分反馈权重。</div>'}
    </section>`;

    const recHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('ok')}已核实召回回执（${ln.verifiedRecallCount || 0} 轮）与提及记录（${ln.recallLogMentions || 0} 次）</h4>
      </div>
      ${ln.recallLogFloors?.length ? `<div class="egm-data-pill-row">${ln.recallLogFloors.slice(0, 24).map(r => `<span class="egm-ta-pill">#${r.floor} · ${escapeHtml(r.npcs.join('、'))}</span>`).join('')}</div>` : '<div class="egm-empty">暂无楼层记忆提及回执。</div>'}
    </section>`;

    return aliasHtml + fbHtml + recHtml;
}

function renderDataFloorsSection(snap, q) {
    const fl = snap.floors || {};
    const ta = fl.timeAnchor;
    const anchorHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head"><h4>${egIcon('clock')}剧情时间轴锚点</h4></div>
      ${ta ? `<div class="egm-data-pill-row">
        <span class="egm-ta-pill is-info">基准：${escapeHtml(ta.baseLabel || '未知')}（#${ta.baseFloor ?? '?'}）</span>
        <span class="egm-ta-pill is-ok">当前：${escapeHtml(ta.currentLabel || '未知')}（#${ta.currentFloor ?? '?'}）</span>
        <span class="egm-ta-pill">${ta.autoCreated ? '自动识别' : '手动锚定'}</span>
      </div>` : '<div class="egm-empty">尚未建立剧情时间轴锚点。</div>'}
    </section>`;

    const PAGE = 30;
    const floorRows = (fl.floors || []).filter(r => dataMatchQuery(q, `#${r.floor}`, r.present));
    const page = Math.min(dataPageIdx, Math.max(0, Math.ceil(floorRows.length / PAGE) - 1));
    const slice = floorRows.slice(page * PAGE, (page + 1) * PAGE);
    const floorsHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('map')}楼层覆盖与在场账本（已覆盖 ${fl.coveredCount || 0} 楼 · 记录在场 ${fl.presenceFloorCount || 0} 楼）</h4>
      </div>
      ${slice.length ? `<div class="egm-data-floor-grid">${slice.map(r => `
        <div class="egm-data-floor-chip">
          <div class="egm-data-floor-top">
            <strong>#${r.floor}</strong>
            <span class="egm-ta-pill ${r.covered ? 'is-ok' : ''}">${r.covered ? '已覆盖' : '未标记'}</span>
            <span class="egm-data-muted">${r.factCount} 事实</span>
          </div>
          <div class="egm-data-floor-who">${r.present.length ? escapeHtml(r.present.join('、')) : '无在场记录'}</div>
        </div>`).join('')}</div>${dataPagerHtml(floorRows.length, PAGE)}` : '<div class="egm-empty">暂无楼层覆盖或在场记录。</div>'}
    </section>`;

    const branches = (fl.swipeBranches || []).filter(b => dataMatchQuery(q, `#${b.floor}`, `第${b.swipeId + 1}个回复`));
    const branchHtml = `<section class="egm-settings-card egm-data-section">
      <div class="egm-data-sec-head">
        <h4>${egIcon('back')}重摇分支快照（${branches.length} 条 · 用于切回复无损恢复）</h4>
      </div>
      ${branches.length ? `<div class="egm-data-pill-row">${branches.map(b => `<span class="egm-ta-pill">#${b.floor} · 回复 ${b.swipeId + 1}（事件 ${b.eventCount} / 事实 ${b.factCount} / 边 ${b.edgeCount}）</span>`).join('')}</div>` : '<div class="egm-empty">暂无缓存的重摇分支快照。</div>'}
      ${fl.followupImport ? `<div class="egm-hint-text" style="margin-top:8px;">旧未决事项迁移回执：导入 ${fl.followupImport.applied}/${fl.followupImport.total}（重复跳过 ${fl.followupImport.duplicates}）</div>` : ''}
      ${fl.consolidationCooldownCount > 0 ? `<div class="egm-hint-text" style="margin-top:4px;">大事件合并冷却键：${fl.consolidationCooldownCount} 项</div>` : ''}
    </section>`;

    return anchorHtml + floorsHtml + branchHtml;
}

function chronicleSourceLabel(source) {
    const map = {
        combined: '合体单次',
        combined_truncated: '合体截断恢复',
        relay: '建图后接力',
        retry: '自动补齐',
        inline: '内联生成',
        standalone: '独立补齐',
        backfill: '批量补齐',
        regenerate: '手动重跑',
        manual_regen: '手动重跑',
        manual: '人工编辑'
    };
    return map[source] || source || '合体单次';
}

function syncExpandedChronicleDetailsFromDom(panel) {
    if (!panel || dataSection !== 'chronicles') return;
    const nodes = panel.querySelectorAll('[data-chronicle-details]');
    if (!nodes.length) return;
    for (const el of nodes) {
        const fl = Number(el.dataset.chronicleDetails);
        if (!Number.isInteger(fl) || fl < 0) continue;
        if (el.open) chronicleExpandedFloors.add(fl);
        else if (chronicleEditingFloor !== fl) chronicleExpandedFloors.delete(fl);
    }
}

function renderDataChroniclesSection(snap, q) {
    const ch = snap.chronicles || {};
    const allItems = Array.isArray(ch.items) ? ch.items : [];
    const missingCount = Number(ch.missingAssistantFloors) || 0;

    const actionBar = `<section class="egm-settings-card egm-chronicle-toolbar">
      <div class="egm-chronicle-toolbar-stats">
        <span class="egm-ta-pill is-info">已沉淀 ${ch.totalChronicles || 0} 楼</span>
        <span class="egm-ta-pill">共 ${ch.totalChars || 0} 字</span>
        ${missingCount > 0
            ? `<span class="egm-ta-pill is-warn">待补 ${missingCount} 楼</span>`
            : (ch.totalChronicles > 0 ? '<span class="egm-ta-pill is-ok">当前已全覆盖</span>' : '')}
        ${ch.manualEditedCount > 0 ? `<span class="egm-ta-pill is-accent">人工编辑 ${ch.manualEditedCount}</span>` : ''}
      </div>
      <div class="egm-actions egm-chronicle-toolbar-actions">
        <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="backfillMissingChronicles" ${!snap.hasChat ? 'disabled' : ''}>${egIcon('play')}补齐缺失纪要${missingCount > 0 ? ` (${missingCount})` : ''}</button>
        <button class="menu_button egm-btn-sm" type="button" data-action="exportChroniclesWorldbook" ${!(ch.totalChronicles > 0) ? 'disabled' : ''} title="仅导出公开纪要段（自动剔除私密段与秘密词条），绝不修改当前图谱">${egIcon('book')}导出纯净版到世界书</button>
      </div>
    </section>`;

    const items = allItems.filter(item => dataMatchQuery(
        q,
        item.codeIndex,
        `#${item.floor}`,
        String(item.floor),
        item.overview,
        item.storyTime,
        item.location,
        (item.segments || []).map(s => s.text),
        (item.segments || []).flatMap(s => s.participants || []),
        (item.segments || []).flatMap(s => s.factIds || [])
    ));

    if (!items.length) {
        const emptyText = allItems.length
            ? '暂无匹配的每楼纪要（可搜 H编号、#楼号、概览、地点、人物或正文关键词）。'
            : (missingCount > 0
                ? `当前聊天共有 ${missingCount} 个助手楼层尚未生成每楼纪要，可点击上方「补齐缺失纪要」一键补齐（直接锚定已有图谱，不重复建图）。`
                : '当前聊天尚未生成每楼原生纪要。开启设置中的「每楼原生纪要（4.0）」后，后续建图会自动沉淀每楼详尽纪要。');
        return actionBar + `<div class="egm-empty">${escapeHtml(emptyText)}</div>`;
    }

    const PAGE = 20;
    const page = Math.min(dataPageIdx, Math.max(0, Math.ceil(items.length / PAGE) - 1));
    const slice = items.slice(page * PAGE, (page + 1) * PAGE);

    const cardsHtml = slice.map(item => {
        const isEditing = chronicleEditingFloor === item.floor;
        const isOpen = isEditing || chronicleExpandedFloors.has(item.floor);
        const segs = Array.isArray(item.segments) && item.segments.length
            ? item.segments
            : [{ id: 'seg_1', visibility: 'public', participants: [], factIds: [], text: '' }];

        const bodyContent = isEditing
            ? `<div class="egm-chronicle-editor" data-chronicle-editor="${item.floor}">
                <label class="egm-field">
                  <span>一句话概览（≤30字，勿剧透私密段）</span>
                  <input class="text_pole" type="text" data-chronicle-edit="overview" maxlength="80" value="${escapeHtml(item.overview || '')}" placeholder="本楼公开主线概览">
                </label>
                <div class="egm-chronicle-meta-grid">
                  <label class="egm-field">
                    <span>故事时间</span>
                    <input class="text_pole" type="text" data-chronicle-edit="storyTime" maxlength="120" value="${escapeHtml(item.storyTime || '')}" placeholder="如：10月14日 14:00—14:20">
                  </label>
                  <label class="egm-field">
                    <span>地点</span>
                    <input class="text_pole" type="text" data-chronicle-edit="location" maxlength="120" value="${escapeHtml(item.location || '')}" placeholder="如：城南书局">
                  </label>
                </div>
                <div class="egm-chronicle-edit-segs">
                  ${segs.map((seg, idx) => {
                      const isPriv = seg.visibility === 'private';
                      return `<div class="egm-chronicle-edit-seg ${isPriv ? 'is-private' : 'is-public'}" data-chronicle-seg-idx="${idx}" data-chronicle-seg-vis="${isPriv ? 'private' : 'public'}" data-chronicle-seg-id="${escapeHtml(seg.id || `seg_${idx + 1}`)}">
                        <div class="egm-chronicle-seg-head">
                          <span class="egm-ta-pill ${isPriv ? 'is-warn' : 'is-ok'}">${isPriv ? `${egIcon('lock')}私密段` : '公开纪要'}</span>
                          ${isPriv ? `<input class="text_pole egm-chronicle-inline-input" type="text" data-chronicle-edit="participants" value="${escapeHtml((seg.participants || []).join(', '))}" placeholder="知情角色（逗号分隔）" aria-label="私密段知情者">` : ''}
                          <input class="text_pole egm-chronicle-inline-input" type="text" data-chronicle-edit="factIds" value="${escapeHtml((seg.factIds || []).join(', '))}" placeholder="关联事实（如 f12, f13）" aria-label="关联事实编号">
                        </div>
                        <textarea class="text_pole egm-chronicle-textarea" rows="6" data-chronicle-edit="text" aria-label="${isPriv ? '私密段正文' : '公开纪要正文'}">${escapeHtml(seg.text || '')}</textarea>
                      </div>`;
                  }).join('')}
                </div>
                <div class="egm-actions egm-chronicle-edit-actions">
                  <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="saveFloorChronicle" data-floor="${item.floor}">${egIcon('ok')}保存</button>
                  <button class="menu_button egm-btn-sm" type="button" data-action="toggleChronicleEdit" data-floor="${item.floor}">取消</button>
                </div>
              </div>`
            : `<div class="egm-chronicle-segments">
                ${segs.map(seg => {
                    const isPriv = seg.visibility === 'private';
                    const headerMeta = [];
                    if (isPriv) {
                        headerMeta.push(seg.participants?.length
                            ? `知情: ${seg.participants.join(', ')}`
                            : '知情: 未标注');
                    }
                    if (seg.factIds?.length) {
                        headerMeta.push(`关联 ${seg.factIds.join(', ')}`);
                    }
                    return `<div class="egm-chronicle-seg ${isPriv ? 'is-private' : 'is-public'}">
                      <div class="egm-chronicle-seg-head">
                        <span class="egm-ta-pill ${isPriv ? 'is-warn' : 'is-ok'}">${isPriv ? `${egIcon('lock')}私密段` : '公开纪要'}</span>
                        ${headerMeta.length ? `<span class="egm-chronicle-seg-meta">${escapeHtml(headerMeta.join(' · '))}</span>` : ''}
                      </div>
                      <div class="egm-chronicle-seg-text">${escapeHtml(seg.text || '')}</div>
                    </div>`;
                }).join('')}
              </div>
              <div class="egm-chronicle-foot">
                <span class="egm-data-muted">来源：${escapeHtml(chronicleSourceLabel(item.source))} · ${escapeHtml(formatDataTimestamp(item.updatedAt))}</span>
                <div class="egm-actions egm-chronicle-card-actions">
                  <button class="menu_button egm-btn-sm" type="button" data-action="toggleChronicleEdit" data-floor="${item.floor}">${egIcon('edit')}编辑</button>
                  <button class="menu_button egm-btn-sm" type="button" data-action="regenerateFloorChronicle" data-floor="${item.floor}">${egIcon('history')}重跑</button>
                  <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteFloorChronicle" data-floor="${item.floor}">${egIcon('trash')}删除</button>
                </div>
              </div>`;

        return `<article class="egm-chronicle-card${isEditing ? ' is-editing' : ''}" data-chronicle-floor="${item.floor}">
          <details class="egm-chronicle-details" data-chronicle-details="${item.floor}" ${isOpen ? 'open' : ''}>
            <summary class="egm-chronicle-head">
              <div class="egm-chronicle-head-main">
                <span class="egm-ta-pill is-info">#${item.floor}</span>
                <span class="egm-ta-pill is-accent egm-chronicle-code">${escapeHtml(item.codeIndex)}</span>
                <strong class="egm-chronicle-overview">${escapeHtml(item.overview || '（无概览）')}</strong>
              </div>
              <div class="egm-chronicle-head-meta">
                ${item.storyTime ? `<span class="egm-data-muted">${escapeHtml(item.storyTime)}</span>` : ''}
                ${item.location ? `<span class="egm-data-muted">${escapeHtml(item.location)}</span>` : ''}
                <span class="egm-ta-pill">${item.totalChars}字</span>
                ${item.manualEdited ? '<span class="egm-ta-pill is-ok">已人工编辑</span>' : ''}
                ${item.privateCount > 0 ? `<span class="egm-ta-pill is-warn">含私密段</span>` : ''}
              </div>
            </summary>
            <div class="egm-chronicle-body">${bodyContent}</div>
          </details>
        </article>`;
    }).join('');

    return actionBar + `<div class="egm-data-list egm-chronicle-list">${cardsHtml}</div>` + dataPagerHtml(items.length, PAGE);
}

async function renderDataTab({ loadInventory = false } = {}) {
    const panel = root();
    if (!panel) return;
    const carriersNode = panel.querySelector('[data-state="dataCarriers"]');
    const catsNode = panel.querySelector('[data-state="dataCats"]');
    const bodyNode = panel.querySelector('[data-state="dataBody"]');
    if (!carriersNode || !catsNode || !bodyNode) return;

    const snap = actions?.getPersistedData?.(dataDbInventory);
    if (!snap) {
        carriersNode.innerHTML = '';
        catsNode.innerHTML = '';
        bodyNode.innerHTML = '<div class="egm-empty">当前环境暂未提供落地数据读取接口。</div>';
        return;
    }

    if (dataRenderedChatId && dataRenderedChatId !== snap.chatId) {
        dataSection = 'all';
        dataSearchQuery = '';
        dataFactFilter = 'all';
        dataPageIdx = 0;
        chronicleExpandedFloors.clear();
        chronicleEditingFloor = null;
        const searchInput = panel.querySelector('[data-data="search"]');
        if (searchInput) searchInput.value = '';
    } else {
        syncExpandedChronicleDetailsFromDom(panel);
    }
    dataRenderedChatId = snap.chatId || '';

    carriersNode.innerHTML = renderDataCarriersHtml(snap);

    const catDefs = [
        ['all', '总览清单', null],
        ['actors', '角色与主角', snap.actors?.totalNpcCount || 0],
        ['facts', '事实与事件', snap.factsAndEvents?.activeFacts || 0],
        ['epistemic', '知情与认知', snap.epistemic?.activeEdgeCount || 0],
        ['commitments', '约定与伏笔', snap.commitments?.total || 0],
        ['chronicles', '每楼纪要', snap.chronicles?.totalChronicles || 0],
        ['backdrops', '宏观底稿', snap.backdrops?.total || 0],
        ['learning', '自学习', (snap.learning?.aliasCount || 0) + (snap.learning?.feedbackCount || 0)],
        ['floors', '楼层与分支', snap.floors?.coveredCount || 0]
    ];
    catsNode.innerHTML = catDefs.map(([id, label, count]) => `
      <button type="button" class="egm-pill-btn${dataSection === id ? ' is-active' : ''}" data-action="setDataSection" data-data-section="${id}">
        ${escapeHtml(label)}${count != null ? `<span class="egm-filter-count">${count}</span>` : ''}
      </button>`).join('');

    const q = dataSearchQuery;
    let bodyHtml = '';
    if (dataSection === 'all') bodyHtml = renderDataAllSection(snap, q);
    else if (dataSection === 'actors') bodyHtml = renderDataActorsSection(snap, q);
    else if (dataSection === 'facts') bodyHtml = renderDataFactsSection(snap, q);
    else if (dataSection === 'epistemic') bodyHtml = renderDataEpistemicSection(snap, q);
    else if (dataSection === 'commitments') bodyHtml = renderDataCommitmentsSection(snap, q);
    else if (dataSection === 'chronicles') bodyHtml = renderDataChroniclesSection(snap, q);
    else if (dataSection === 'backdrops') bodyHtml = renderDataBackdropsSection(snap, q);
    else if (dataSection === 'learning') bodyHtml = renderDataLearningSection(snap, q);
    else if (dataSection === 'floors') bodyHtml = renderDataFloorsSection(snap, q);
    bodyNode.innerHTML = bodyHtml;

    if (loadInventory && !dataDbLoading && typeof actions?.inspectStorageInventory === 'function') {
        dataDbLoading = true;
        try {
            const inv = await actions.inspectStorageInventory();
            dataDbInventory = inv;
        } finally {
            dataDbLoading = false;
        }
        if (root() === panel && activeTab === 'data') {
            renderDataTab({ loadInventory: false });
        }
    }
}

function resetMatrixSession(chatId) {
    matrixColumnObserver?.disconnect();
    matrixColumnObserver = null;
    if (mountedChart) destroyRelationChart(mountedChart);
    mountedChart = null;
    matrixSection = 'knowledge';
    relationFloor = null;
    relationFocusId = '';
    if (matrixSearchTimer) clearTimeout(matrixSearchTimer);
    matrixSearchTimer = null;
    matrixChatId = chatId || '';
    matrixFilters = emptyMatrixFilters();
    matrixOnlySecret = false;
    matrixToolsOpen = false;
}

function changeMatrixFilters(patch, { scroll = false } = {}) {
    if (matrixSearchTimer) clearTimeout(matrixSearchTimer);
    matrixSearchTimer = null;
    Object.assign(matrixFilters, { offset: 0 }, patch);
    if (matrixFilters.asOf !== null && matrixLogLabel(matrixFilters.status)) matrixFilters.status = '';
    closeMatrixDetail();
    renderMatrixTab();
    const wrap = root()?.querySelector('[data-state="matrixTable"]');
    if (wrap) wrap.scrollTop = 0;
    if (scroll) root()?.querySelector('[data-state="matrixCount"]')?.scrollIntoView?.({block: 'start'});
}

function matrixAction(action, button) {
    const { npcId, factId, logId } = button.dataset;
    if (action === 'matrixToggleTools') {
        closeMatrixDetail({ keepEditor: true });
        matrixToolsOpen = !matrixToolsOpen;
        syncMatrixTools(root());
    } else if (action === 'matrixFocusRole' || action === 'matrixFromLog') {
        const match = action === 'matrixFromLog' ? actions?.resolveLogMatrixCell?.(logId, npcId, factId) : button.dataset;
        if (!match) {
            setNotice('日志与当前分支或角色认知已不匹配，无法定位。', 'warn');
            return true;
        }
        matrixSection = 'knowledge';
        matrixFilters = { ...emptyMatrixFilters(), npcIds: [npcId], query: match.shortId || factId || '' };
        matrixOnlySecret = false;
        matrixToolsOpen = false;
        switchTab('matrix', { skipRender: true });
        changeMatrixFilters({});
    } else if (action === 'matrixOpenRole') {
        if (typeof openMemoryFact === 'function') openMemoryFact(npcId, factId);
        else {
            selectedNpcId = npcId;
            switchTab('memories');
            refreshMemoryPanel();
        }
    } else if (action === 'matrixJumpLog') {
        if (typeof showRecallLog === 'function') showRecallLog(logId);
    } else if (action === 'matrixNext' || action === 'matrixPrev') {
        const offset = matrixFilters.offset + (action === 'matrixNext' ? MATRIX_PAGE_SIZE : -MATRIX_PAGE_SIZE);
        changeMatrixFilters({ offset: Math.max(0, offset) }, { scroll: true });
    } else if (action === 'matrixToggleNpc') {
        const { npcIds } = matrixFilters;
        changeMatrixFilters({ npcIds: !npcId ? [] : npcIds.includes(npcId)
            ? npcIds.filter(id => id !== npcId) : [...npcIds, npcId] });
    } else if (action === 'matrixLatest') {
        changeMatrixFilters({ asOf: null });
    } else if (action === 'matrixReset') {
        matrixOnlySecret = false;
        root().querySelector('[data-state="matrixCompare"]').open = false;
        changeMatrixFilters(emptyMatrixFilters());
    } else return false;
    return true;
}

function matrixInput(target) {
    const key = target.dataset?.mx;
    if (key === 'slider' || key === 'asOf') {
        const n = Number(target.value);
        const cap = Number(target.max);
        const asOf = target.value.trim() && Number.isSafeInteger(n) && n >= 0 && n <= cap ? n : null;
        if (target.value.trim() && asOf === null) {
            setNotice(`请输入 0 至 ${cap} 之间的整数楼层`, 'warn');
            target.value = String(matrixFilters.asOf ?? cap);
            return;
        }
        changeMatrixFilters({ asOf });
    } else if (key === 'sort' || key === 'status') {
        changeMatrixFilters({ [key]: target.value });
    } else if (key === 'query' && target.value !== matrixFilters.query) {
        changeMatrixFilters({ query: target.value });
    }
}

function matrixSourceText(c) {
    if (!c || c.status === 'unknown') return '未知';
    if (c.forgotten) return '已忘却';
    if (['historical','disputed','revoked','forgotten','invalid'].includes(c.status)) return matrixStatusLabel(c.status);
    if (c.sourceType === 'RUMOR_FALSE') return '谣言';
    if (c.sourceType === 'INFERRED') return '推测';
    if (c.distortedContent || c.status === 'partial') return '局部';
    if (c.sourceType === 'ACTOR') return '亲历';
    if (c.sourceType === 'WITNESS') return '目击';
    return '听闻';
}

// Keep the original one-character key. The full source, date and delivery
// status stay available in the accessible name and the touch detail.
function matrixSourceMark(c, card) {
    if (!c || c.status === 'unknown') return card ? '未知' : '·';
    const state = {historical:'旧', disputed:'冲', revoked:'撤', forgotten:'忘', invalid:'失效'}[c.status];
    if (state) return card ? matrixStatusLabel(c.status) : state;
    if (c.sourceType === 'RUMOR_FALSE') return '谣';
    if (c.sourceType === 'INFERRED') return '推';
    if (c.sourceType === 'ACTOR') return '亲';
    if (c.sourceType === 'WITNESS') return '目';
    return c.distortedContent || c.distorted ? '传*' : '传';
}

// Render the selected branch only. No extra graph walk for cells outside the open detail.
function matrixEvidenceHtml(f, npcId, c, { history = [], chain = [], epistemicArc = null } = {}) {
    const esc = escapeHtml;
    const available = c && !c.forgotten && !['revoked', 'invalid', 'forgotten', 'unknown'].includes(c.status) && !f.sourceDeleted;
    const confidence = edge => Number.isFinite(edge?.confidence) ? ` · 可信度 ${Math.round(edge.confidence * 100)}%` : '';
    const floor = n => Number.isInteger(n) ? `第 ${n} 楼` : '楼层不详';
    const display = id => chain.find(person => person.npcId === id)?.name || personLabel(id);
    const source = edge => edge.forgotten ? '已忘却' : sourceTypeLabel(edge.sourceType, display(edge.sourceNpc));
    const status = f.sourceDeleted ? '来源已失效' : matrixStatusLabel(c?.status) || '已知';
    const version = edge => edge.forgotten ? '' : edge.distortedContent || f.content || '';
    const note = [f.storyTime, f.location, f.sourceKind, f.shortId].filter(Boolean).join(' · ');
    const log = matrixFilters.asOf === null && matrixLogLabel(c?.logStatus);
    const kind = memoryKind(c, f);
    const title = `<strong>${esc(display(npcId) || npcId)}</strong> · ${floor(f.messageId)}
        <span class="egm-mx-dot${available ? '' : ' is-none'}" data-memory-kind="${kind}">${esc(available ? source(c) : status)}</span>`;
    const different = available && version(c) !== f.content;
    const evoStages = Array.isArray(epistemicArc?.stages) ? epistemicArc.stages : [];
    const evoHtml = available && epistemicArc && (epistemicArc.priorMisconceptions?.length || epistemicArc.basisClues?.length)
        ? `<details class="egm-evo-chain"><summary>认知演变${epistemicArc.shiftReason ? ' · ' + esc(epistemicArc.shiftReason) : ''}</summary>
            ${evoStages.length ? `<ol class="egm-evo-stages">${evoStages.map(st => `<li><b>#${st.floor}</b> [${esc(sourceTypeLabel(st.sourceType, st.sourceNpc))}] ${esc(st.text || '')}</li>`).join('')}</ol>` : ''}
            ${epistemicArc.basisClues?.length ? `<div class="egm-mx-hint">线索依据：${epistemicArc.basisClues.map(b => `#${b.floor} ${esc(b.text)}`).join('；')}</div>` : ''}
          </details>`
        : '';
    return `${matrixDetailBar(title)}<div class="egm-mx-proof">
      <div class="egm-mx-subjective" data-memory-kind="${kind}">
        ${available ? `<p>${different ? '<b>本人所知</b>　' : ''}${esc(version(c))}</p>
          <div class="egm-mx-hint">${floor(c.learnedAtMsg)}获知${confidence(c)}${c.manual ? ' · 手动授予' : ''}${c.status && c.status !== 'active' ? ' · '+esc(status) : ''}</div>`
          : '<p>当前没有可用于该角色召回的版本。</p>'}
        ${!available || different ? `<p><b>客观记录</b>　${esc(f.content)}</p>` : ''}
        ${available && c.conflictRumor ? `<p>冲突说法 · ${floor(c.conflictRumor.learnedAtMsg)}来自${esc(display(c.conflictRumor.sourceNpc) || '他人')}<br>${esc(c.conflictRumor.distortedContent || '未记录内容')}</p>` : ''}
        ${available && c.noticedCue ? `<p>察觉线索 · ${esc(c.noticedCue)}</p>` : ''}
        ${available && c.basisFactIds?.length ? `<p>推断依据 · ${esc(c.basisFactIds.join('、'))}</p>` : ''}
        ${evoHtml}
      </div>
      <details class="egm-mx-records">
        <summary>知情经过${chain.length > 1 ? '与传播路径' : ''}${history.length ? '（'+history.length+' 条）' : ''}</summary>
        <div class="egm-mx-hint">发生于${floor(f.messageId)}${note ? ' · ' + esc(note) : ''}</div>
        ${f.anchor ? `<p><b>原文依据</b>　${esc(f.anchor)}</p>` : ''}
        ${chain.length > 1 ? `<b>传播路径</b>
        <ol class="egm-mx-path">${chain.map(person =>
            `<li data-memory-kind="${memoryKind(person, f)}"><b>${esc(display(person.npcId) || '来源不详')}</b> · ${person.unknown ? '无可核实的来源记录' :
                esc(source(person)) + ' · ' + floor(person.learnedAtMsg)}${person.distortedContent && !person.unknown ? '<p>' + esc(person.distortedContent) + '</p>' : ''}</li>`
        ).join('')}</ol>` : ''}
        ${history.length ? `<b>历次记录</b>
        <ol class="egm-mx-path">${history.map(edge =>
            `<li data-memory-kind="${memoryKind(edge, f)}"><b>${floor(edge.learnedAtMsg)}</b> · ${esc(source(edge))}${edge.forgotten ? '' : confidence(edge)}
              ${edge.manual ? ' · 人工' : ''}${edge.forgotten ? '' : '<p>' + esc(version(edge)) + '</p>'}</li>`
        ).join('')}</ol>` : ''}
      </details>
      ${matrixFilters.asOf === null && available ? `<div class="egm-mx-log">
        ${log ? `<span>最近一轮 · ${esc(log)}${Number.isInteger(c.lastUsedFloor) ? ' · 上次使用于' + floor(c.lastUsedFloor) : ''}</span>
        ${c.logId && typeof showRecallLog === 'function' ? `<button type="button" class="egm-pill-btn" data-action="matrixJumpLog" data-log-id="${esc(c.logId)}">查看日志</button>` : ''}` : ''}
        <button class="egm-pill-btn" type="button" data-action="matrixOpenRole" data-npc-id="${esc(npcId)}" data-fact-id="${esc(f.factId)}">角色记忆</button>
      </div>` : ''}
    </div>`;
}

function syncMatrixTools(panel) {
    const toggle = panel.querySelector('[data-action="matrixToggleTools"]');
    const state = name => panel.querySelector(`[data-state="${name}"]`);
    const { query, npcIds, asOf, sort, status } = matrixFilters;
    const filtered = Boolean(query || npcIds.length || status || sort !== 'event');
    const historical = asOf !== null;
    state('matrixTools').hidden = !matrixToolsOpen;
    toggle.setAttribute('aria-expanded', String(matrixToolsOpen));
    toggle.classList.toggle('is-active', matrixToolsOpen || historical || filtered);
    state('matrixSelection').hidden = !matrixToolsOpen && !historical && !filtered;
    panel.querySelector('[data-action="matrixLatest"]').disabled = !historical;
    panel.querySelector('[data-action="matrixReset"]').hidden = !filtered && !matrixToolsOpen;
    const hint = state('matrixTimeHint');
    const parts = [
        historical ? `第 ${asOf} 楼 · 只读` : (matrixToolsOpen ? `最新第 ${panel.querySelector('[data-mx="asOf"]').max} 楼` : ''),
        !matrixToolsOpen && query && '“' + query + '”',
        !matrixToolsOpen && npcIds.length > 0 && state('matrixNames').textContent,
        !matrixToolsOpen && (matrixStatusLabel(status) || matrixLogLabel(status)),
        !matrixToolsOpen && sort === 'learned' && '按获知楼'
    ].filter(Boolean);
    hint.textContent = hint.title = parts.join(' · ');
}

function syncMatrixControls(panel, data) {
    const state = name => panel.querySelector(`[data-state="${name}"]`);
    const input = name => panel.querySelector(`[data-mx="${name}"]`);
    const { sort, status, asOf, query, npcIds, offset } = matrixFilters;
    const max = Math.max(0, Number(data.maxFloor) || 0);
    const live = asOf === null;
    const active = live ? max : Math.min(max, asOf);
    const roster = data.allNpcs || data.npcs || [];
    const selected = roster.filter(n => npcIds.includes(n.id));
    const search = input('query');
    if (!matrixSearchTimer && search.value !== query) search.value = query;
    input('sort').value = sort;
    input('status').value = status;
    const logOptions = state('matrixLogOptions');
    if (logOptions) logOptions.disabled = !live;
    panel.querySelector('[data-wb="matrixOnlySecret"]').checked = matrixOnlySecret;
    for (const control of [input('asOf'), input('slider')]) {
        control.max = String(max);
        if (control !== document.activeElement || control.type === 'range') control.value = String(active);
    }
    if (!matrixToolsOpen && !selected.length) state('matrixCompare').open = false;
    state('matrixNames').textContent = selected.length ? selected.map(n => n.name || n.id).join('、') : `全部 ${roster.length} 人`;
    syncMatrixTools(panel);
    const people = state('matrixPeople');
    const choices = [{ id: '', name: '全部' }, ...roster];
    const chips = choices.map(n => {
        const picked = n.id ? npcIds.includes(n.id) : !selected.length;
        return `<button type="button" data-action="matrixToggleNpc" class="egm-pill-btn ${picked ? 'is-active' : ''}" aria-pressed="${picked}" data-npc-id="${escapeHtml(n.id)}">${escapeHtml(n.name || n.id)}</button>`;
    }).join('');
    if (people.innerHTML !== chips) people.innerHTML = chips;
    const count = data.filteredFacts ?? data.totalFacts ?? data.facts.length;
    const last = Math.min(offset + data.facts.length, count);
    state('matrixCount').textContent = count ? `${offset + 1}–${last} / ${count} 条` : '0 条';
    panel.querySelectorAll('[data-state="matrixPager"]').forEach(node => {
        node.innerHTML = count <= MATRIX_PAGE_SIZE ? '' : `
            <button type="button" class="egm-pill-btn" data-action="matrixPrev" ${offset ? '' : 'disabled'}>上一页</button>
            <button type="button" class="egm-pill-btn" data-action="matrixNext" ${last < count ? '' : 'disabled'}>下一页</button>`;
    });
}

function renderMatrixSection(panel) {
    const chart = panel.querySelector('[data-state="relationGraph"]');
    if (!chart || typeof actions?.inspectRelations !== 'function') return false;
    const graphOpen = matrixSection === 'relations';
    chart.hidden = !graphOpen;
    panel.querySelector('[data-state="knowledgeWorkspace"]').hidden = graphOpen;
    for (const btn of panel.querySelectorAll('.egm-mx-sections button')) {
        const active = (btn.dataset.action === 'showRelations') === graphOpen;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
    }
    if (!graphOpen) return false;
    const data = actions.inspectRelations({asOf: relationFloor});
    if (!data || data.chatId !== matrixChatId) {
        if (mountedChart) destroyRelationChart(mountedChart);
        mountedChart = null;
        chart.textContent = '请先打开聊天，等待记忆库就绪。';
        return true;
    }
    relationFloor = data.asOf ?? null;
    const current = () => matrixChatId === data.chatId && mountedChart === chart &&
        root() === panel && matrixSection === 'relations' && activeTab === 'matrix';
    mountedChart = chart;
    renderRelationChart(chart, {...data, focusId: relationFocusId}, {
        onFloor(asOf) {
            if (!current()) return;
            relationFloor = asOf;
            renderMatrixTab();
        },
        onEdit(from, to) {
            if (current() && data.asOf == null) openRelationEditor(from, to, data);
        },
        onProfile(id) {
            if (!current() || data.asOf != null) return;
            const inspector = actions.getState()?.inspector;
            if (inspector?.chatId !== data.chatId) return;
            if (!inspector.npcs?.some(n => n.id === id)) return;
            selectPanelRole(id);
            npcManageOpen = true;
            switchTab('memories');
            panel.querySelector('[data-wb="npcRelationsBox"]')?.scrollIntoView?.({block:'nearest'});
        },
        onInspectPair(a, b, asOf) {
            if (!current() || typeof actions?.inspectRelationPair !== 'function') return null;
            return actions.inspectRelationPair(a, b, { asOf });
        },
        onFilterMatrix(a, b, asOf) {
            if (!current()) return;
            const ids = [...new Set([a, b].filter(Boolean))];
            matrixSection = 'knowledge';
            matrixFilters = { ...emptyMatrixFilters(), npcIds: ids, asOf: asOf ?? null };
            renderMatrixTab();
        }
    });
    relationFocusId = '';
    return true;
}


function renderMatrixTab() {
    const panel = root();
    if (!panel || typeof actions?.inspectMatrix !== 'function') return;
    matrixColumnObserver?.disconnect();
    matrixColumnObserver = null;
    if (renderMatrixSection(panel)) return;
    const wrap = panel.querySelector('[data-state="matrixTable"]');
    if (!wrap) return;
    panel.querySelectorAll('[data-action="setMatrixView"]').forEach(btn => {
        const selected = btn.dataset.matrixView === matrixViewMode;
        btn.classList.toggle('is-active', selected);
        btn.setAttribute('aria-pressed', String(selected));
    });
    const inspect = () => actions.inspectMatrix(MATRIX_PAGE_SIZE, { ...matrixFilters, onlySecret: matrixOnlySecret });
    let data = inspect();
    if (!data) { wrap.innerHTML = ''; return; }
    if (data.chatId && matrixChatId !== data.chatId) {
        resetMatrixSession(data.chatId);
        data = inspect();
    }
    const roster = data.allNpcs || data.npcs || [];
    const ids = new Set(roster.map(n => n.id));
    const selected = matrixFilters.npcIds.filter(id => ids.has(id));
    if (selected.length !== matrixFilters.npcIds.length) {
        matrixFilters.npcIds = selected;
        matrixFilters.offset = 0;
        data = inspect();
    }
    if (matrixFilters.asOf !== null && matrixFilters.asOf > data.maxFloor) matrixFilters.asOf = data.maxFloor;
    if (Number.isInteger(data.offset)) matrixFilters.offset = data.offset;
    if (matrixFilters.offset && !data.facts?.length) {
        matrixFilters.offset = 0;
        data = inspect();
    }
    syncMatrixControls(panel, data);
    const npcs = data.npcs || [];
    const facts = data.facts || [];
    if (!facts.length) {
        wrap.innerHTML = `<div class="egm-empty">${!roster.length ? '当前图谱暂无已登记角色。' : '没有符合条件的记录。可尝试重置筛选或回到最新。'}</div>`;
        return;
    }
    const esc = escapeHtml;
    const live = matrixFilters.asOf === null;
    const isProtagonist = n => Boolean(n?.isProtagonist);
    const attrs = (f, n, c) => {
        // Newer handlers fetch the text when the detail opens. Older hosts need the fallback.
        const fallback = typeof actions.inspectKnowledge === 'function' ? '' :
            ` data-fact-text="${esc(c?.distortedContent || f.content)}"`;
        return `data-npc-id="${esc(n?.id || '')}" data-fact-id="${esc(f.factId)}" data-floor="${esc(f.messageId)}" data-as-of="${matrixFilters.asOf ?? ''}" data-status="${esc(c?.status || 'unknown')}" data-chat-id="${esc(data.chatId)}" data-source-label="${esc(c ? sourceTypeLabel(c.sourceType, c.sourceNpc) : '未知')}"${fallback}`;
    };
    const cell = (f, n, card) => {
        const c = f.cells[n.id];
        const unknown = !c || c.status === 'unknown';
        const action = unknown ? 'openMatrixGrant' : 'matrixCell';
        const label = matrixSourceText(c);
        const kind = memoryKind(c, f);
        const prefix = card ? esc(n.name || n.id) + ' · ' : '';
        const log = live && matrixLogLabel(c?.logStatus);
        const when = Number.isInteger(c?.learnedAtMsg) ? `第 ${c.learnedAtMsg} 楼获知` : '';
        const title = [n.name || n.id, label, when, log, unknown && live && !f.sourceDeleted && '点击授知情'].filter(Boolean).join(' · ');
        const cls = card ? 'egm-mx-chip' : 'egm-mx-cell';
        const mark = prefix + esc(matrixSourceMark(c, card));
        if (unknown && (!live || f.sourceDeleted)) return `<span class="${cls} is-none" data-memory-kind="other" title="${esc(title)}">${mark}</span>`;
        return `<button type="button" class="${cls}${kind === 'other' ? ' is-none' : ''}${unknown ? ' egm-mx-grant-cell' : ''}" data-memory-kind="${kind}" data-action="${action}" ${attrs(f,n,c)} title="${esc(title)}" aria-label="${esc(title)}">${mark}</button>`;
    };
    const detailsButton=f=>typeof actions.inspectKnowledge==='function'
        ? '<button type="button" class="egm-pill-btn egm-mx-info" data-action="matrixFactInfo" '+attrs(f)+' aria-label="查看第 '+esc(f.messageId)+' 楼事实详情">详情</button>' : '';
    const caption = (f,card) => `<span class="egm-mx-floor" title="${esc(f.shortId || f.factId)}">第 ${esc(f.messageId)} 楼</span>` +
        (f.isSecret ? (card ? `<span class="egm-badge egm-badge-secret">${egIcon('lock')}秘密</span>` : `<span aria-label="秘密">${egIcon('lock')}</span> `) : '') +
        (f.sourceDeleted ? '<span class="egm-badge egm-badge-conflict">已失效</span> ' : '');
    const body = (f,card) => {
        const text = esc(f.content);
        const heading = card ? '' : caption(f,false);
        if (f.content.length <= (card ? 100 : 64)) return heading + text;
        // One local disclosure per long entry. The complete original remains
        // in the DOM and is still searched and used for grants.
        return `<details class="egm-mx-long"><summary>${heading}<span class="egm-mx-preview">${esc(Array.from(f.content).slice(0,card?66:32).join(''))}… </span><span class="egm-mx-expand">展开</span><span class="egm-mx-collapse">收起</span></summary>${text}</details>`;
    };
    if (matrixViewMode === 'cards' || !npcs.length) {
        wrap.innerHTML = '<div class="egm-mx-cards">' + facts.map(f => {
            const showUnknown = matrixFilters.npcIds.length || matrixFilters.status === 'unknown';
            const known = npcs.filter(n => f.cells[n.id] && f.cells[n.id].status !== 'unknown');
            const visible = showUnknown ? npcs : known;
            const unknownCount = npcs.length - visible.length;
            // A fact can have different sources for each person. Only tint
            // the whole card when the visible accounts agree on one type.
            const kinds = new Set(known.map(n => memoryKind(f.cells[n.id],f)));
            kinds.delete('other');
            const kind = kinds.size === 1 ? [...kinds][0] : f.isSecret && !f.sourceDeleted ? 'secret' : '';
            return `<article class="egm-mx-card"${kind ? ` data-memory-kind="${kind}"` : ''}>
              <div class="egm-mx-card-head">${caption(f,true)}${detailsButton(f)}</div>
              <div class="egm-mx-card-text">${body(f,true)}</div>
              <div class="egm-mx-card-chips">
                ${visible.map(n => cell(f, n, true)).join('')}
                ${unknownCount > 0 ? `<span class="egm-mx-chip is-none">${unknownCount} 位未知</span>` : ''}
                ${live && !f.sourceDeleted && npcs.length > 0 ? `<button type="button" class="egm-mx-chip egm-mx-grant-chip" data-action="openMatrixGrant" ${attrs(f)} >${egIcon('plus')}授知情</button>` : ''}
              </div>
            </article>`;
        }).join('') + '</div>';
        return;
    }
    const personaColumn = n => isProtagonist(n) ? ' class="egm-mx-persona"' : '';
    const head = npcs.map(n => `<th scope="col"${personaColumn(n)}><span>${esc(n.name || n.id)}</span></th>`).join('');
    const rows = facts.map(f => `<tr><td class="egm-mx-fact">${body(f,false)}${detailsButton(f)}</td>${
        npcs.map(n => `<td${personaColumn(n)}>${cell(f,n,false)}</td>`).join('')}</tr>`).join('');
    wrap.innerHTML = `<table class="egm-matrix-table"><thead><tr><th scope="col" title="按${matrixFilters.sort === 'learned' ? '获知' : '发生'}楼倒序">事实记录</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
    anchorPersonaColumn(wrap, isProtagonist(npcs[0]));
}

// The fact column is responsive. Only pin the next column if there is
// enough room left to read at least one other actor while scrolling.
function anchorPersonaColumn(wrap, present) {
    if (!present || typeof ResizeObserver === 'undefined') return;
    const fact = wrap.querySelector('thead th:first-child');
    const persona = wrap.querySelector('thead .egm-mx-persona');
    if (!fact || !persona) return;
    const pin = () => {
        const left = fact.offsetWidth;
        const fits = wrap.clientWidth - left - persona.offsetWidth >= 54;
        wrap.style.setProperty('--egm-fact-width', fits ? left + 'px' : 'auto');
    };
    matrixColumnObserver = new ResizeObserver(pin);
    for (const el of [wrap, fact, persona]) matrixColumnObserver.observe(el);
    pin();
}

function formatAuditStateLabel(item) {
    if (item?.entity && item?.field) return `${item.entity} · ${item.field}`;
    const raw = String(item?.key || '');
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length >= 2) return `${parsed[0]} · ${parsed[1]}`;
    } catch { /* ignore */ }
    return raw || '未知状态';
}

function auditIssueCounts(report) {
    const issues = Array.isArray(report?.issues) ? report.issues : [];
    const suspected = report?.totals?.suspectedDuplicates ?? issues.filter(item => item.kind === 'suspected_duplicate').length;
    return { suspected, structural: Math.max(0, (report?.totals?.issues ?? issues.length) - suspected) };
}

function auditIssueKindLabel(kind) {
    return ({
        missing_event: '缺失所属事件',
        suspected_duplicate: '疑似重复，需核对',
        missing_predecessor: '缺失前驱记忆',
        supersession_cycle: '覆盖链死循环',
        dangling_knowledge: '悬空知情边',
        invalid_confidence: '非法置信度'
    })[kind] || kind || '结构异常';
}

function clearAuditOutputs(panel) {
    if (!panel) return;
    panel.querySelectorAll('[data-state="auditVisual"]').forEach(el => {
        el.hidden = true;
        el.innerHTML = '';
    });
    const ovCard = panel.querySelector('[data-state="overviewAuditCard"]');
    if (ovCard) ovCard.hidden = true;
    panel.querySelectorAll('[data-state="auditReport"], [data-state="overviewAuditReport"]').forEach(el => {
        el.hidden = true;
        el.textContent = '';
    });
    panel.querySelectorAll('[data-state="auditRawWrap"], [data-state="overviewAuditRawWrap"]').forEach(el => {
        el.hidden = true;
    });
}

function syncAuditOutputs(panel, report) {
    if (!panel) return;
    renderAuditVisual(panel, report);
    const jsonText = report && typeof report === 'object' ? JSON.stringify(report, null, 2) : '';
    const reportNodes = typeof panel.querySelectorAll === 'function'
        ? panel.querySelectorAll('[data-state="auditReport"], [data-state="overviewAuditReport"]')
        : [];
    if (reportNodes.length) {
        reportNodes.forEach(el => {
            el.hidden = !jsonText;
            el.textContent = jsonText;
        });
    } else {
        const singleOut = panel.querySelector('[data-state="auditReport"]');
        if (singleOut) {
            singleOut.hidden = !jsonText;
            singleOut.textContent = jsonText;
        }
    }
    const rawWraps = typeof panel.querySelectorAll === 'function'
        ? panel.querySelectorAll('[data-state="auditRawWrap"], [data-state="overviewAuditRawWrap"]')
        : [];
    if (rawWraps.length) {
        rawWraps.forEach(el => { el.hidden = !jsonText; });
    } else {
        const singleWrap = panel.querySelector('[data-state="auditRawWrap"]');
        if (singleWrap) singleWrap.hidden = !jsonText;
    }
}

function renderAuditVisual(panel, report) {
    const boxes = typeof panel?.querySelectorAll === 'function'
        ? [...panel.querySelectorAll('[data-state="auditVisual"]')]
        : [panel?.querySelector('[data-state="auditVisual"]')].filter(Boolean);
    if (!boxes.length) return;
    if (!report || typeof report !== 'object') {
        boxes.forEach(box => { box.hidden = true; box.innerHTML = ''; });
        return;
    }
    const t = report.totals || {};
    const openThreads = Array.isArray(report.openThreads) ? report.openThreads : [];
    const currentStates = Array.isArray(report.currentStates) ? report.currentStates : [];
    const duplicates = Array.isArray(report.duplicates) ? report.duplicates : [];
    const dupDetails = Array.isArray(report.duplicateDetails) ? report.duplicateDetails : [];
    const conflicts = Array.isArray(report.conflicts) ? report.conflicts : [];
    const stateEvolutions = Array.isArray(report.stateEvolutions) ? report.stateEvolutions : [];
    const { suspected, structural } = auditIssueCounts(report);
    const issues = Array.isArray(report.issues) ? report.issues : [];
    const sourceDeletedFacts = Number(t.sourceDeletedFacts) || 0;

    const summaryPills = [
        `<span class="egm-ta-pill">总事实：${t.facts || 0}</span>`,
        ...(sourceDeletedFacts > 0 ? [`<span class="egm-ta-pill">来源已删：${sourceDeletedFacts}</span>`] : []),
        `<span class="egm-ta-pill ${openThreads.length ? 'is-accent' : ''}">未收伏笔：${openThreads.length}</span>`,
        `<span class="egm-ta-pill is-info">当前状态：${currentStates.length}</span>`,
        `<span class="egm-ta-pill ${duplicates.length ? 'is-warn' : 'is-ok'}">重复：${duplicates.length}</span>`,
        ...(suspected ? [`<span class="egm-ta-pill is-warn">疑似重复：${suspected}</span>`] : []),
        `<span class="egm-ta-pill ${conflicts.length ? 'is-warn' : 'is-ok'}">冲突：${conflicts.length}</span>`,
        ...(stateEvolutions.length ? [`<span class="egm-ta-pill is-warn">演进未串链：${stateEvolutions.length}</span>`] : []),
        `<span class="egm-ta-pill ${structural ? 'is-warn' : 'is-ok'}">结构异常：${structural}</span>`
    ].join('');

    const sections = [`<div class="egm-ta-pills">${summaryPills}</div>`];
    for (const [title, rows] of [
        [`${egIcon('warning')}图谱结构异常`, issues.filter(item => item.kind !== 'suspected_duplicate')],
        ['疑似重复，保留原记录', issues.filter(item => item.kind === 'suspected_duplicate')]
    ]) {
        if (!rows.length) continue;
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-title">${title}（${rows.length}）</div>${rows.slice(0, 10).map(is => {
            const label = auditIssueKindLabel(is.kind);
            return `<div class="egm-audit-row"><span><span class="egm-badge egm-badge-conflict">${escapeHtml(label)}</span> <span class="font-mono">${escapeHtml(String(is.factId || ''))}</span>${is.detail ? `（${escapeHtml(String(is.detail))}）` : ''}</span></div>`;
        }).join('')}</div>`);
    }
    if (conflicts.length) {
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-title">${egIcon('warning')}同楼层状态冲突（${conflicts.length}）</div>${conflicts.slice(0, 8).map(c => {
            const oldId = c.facts?.[0] || '';
            const newId = c.facts?.[1] || '';
            const label = formatAuditStateLabel(c);
            const floorPrefix = Array.isArray(c.floors) && c.floors.length >= 2 && Number.isInteger(c.floors[0])
                ? `#${c.floors[0]}楼 `
                : '';
            return `<div class="egm-audit-row"><span>${escapeHtml(floorPrefix)}<strong>${escapeHtml(label)}</strong>：${escapeHtml((c.values || []).join(' ↔ '))}</span><button type="button" class="menu_button egm-btn-sm" data-action="resolveAuditConflict" data-newer-id="${escapeHtml(newId)}" data-older-id="${escapeHtml(oldId)}">保留较新</button></div>`;
        }).join('')}</div>`);
    }
    if (stateEvolutions.length) {
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-head"><div class="egm-audit-sec-title">${egIcon('chain')}跨楼层状态演进未串链（${stateEvolutions.length} 组）</div><button type="button" class="menu_button egm-btn-sm egm-btn-primary" data-action="chainAllAuditEvolutions">一键串链全部</button></div>${stateEvolutions.slice(0, 10).map(ev => {
            const label = formatAuditStateLabel(ev);
            const floors = Array.isArray(ev.floors) ? ev.floors : [];
            const vals = Array.isArray(ev.values) ? ev.values : [];
            const hops = vals.map((v, i) => `${Number.isInteger(floors[i]) ? `#${floors[i]}` : ''}${v}`);
            const trajectory = hops.length > 5
                ? `${hops[0]} → ${hops[1]} → …(共 ${hops.length} 处) → ${hops[hops.length - 1]}`
                : hops.join(' → ');
            return `<div class="egm-audit-row"><span><strong>${escapeHtml(label)}</strong>：${escapeHtml(trajectory)}</span><button type="button" class="menu_button egm-btn-sm" data-action="chainAuditEvolution" data-fact-ids="${escapeHtml(JSON.stringify(ev.facts || []))}">按时间串链</button></div>`;
        }).join('')}</div>`);
    }
    if (duplicates.length) {
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-title">${egIcon('warning')}重复记忆（${duplicates.length}）</div>${duplicates.slice(0, 8).map((pair, idx) => {
            const det = dupDetails[idx] || null;
            const keepId = det?.keepId || pair?.[0] || '';
            const dropId = det?.dropId || pair?.[1] || '';
            const preview = det?.content
                ? `#${det.floor}楼 · ${det.content.length > 56 ? `${det.content.slice(0, 55)}…` : det.content}`
                : `${keepId} ≈ ${dropId}`;
            return `<div class="egm-audit-row"><span title="${escapeHtml(`${keepId} ≈ ${dropId}`)}">${escapeHtml(preview)}</span><button type="button" class="menu_button egm-btn-sm" data-action="resolveAuditDup" data-keep-id="${escapeHtml(keepId)}" data-drop-id="${escapeHtml(dropId)}">去重合并</button></div>`;
        }).join('')}</div>`);
    }
    if (openThreads.length) {
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-title">${egIcon('pin')}未回收伏笔与线索（${openThreads.length}）</div>${openThreads.slice(0, 10).map(th => `<div class="egm-audit-row"><span>#${escapeHtml(String(th.floor ?? 0))}楼 · ${escapeHtml(th.content || th.key || '')}</span></div>`).join('')}</div>`);
    }
    if (currentStates.length) {
        sections.push(`<div class="egm-audit-section"><div class="egm-audit-sec-title">${egIcon('compass')}实体当前有效状态（展示最新 ${Math.min(10, currentStates.length)}/${currentStates.length}）</div><div class="egm-audit-state-grid">${currentStates.slice(-10).map(st => `<span class="egm-ta-pill">${escapeHtml(st.entity || '')} · ${escapeHtml(st.field || '')} = <strong>${escapeHtml(st.value || '')}</strong></span>`).join('')}</div></div>`);
    }
    const html = sections.join('');
    boxes.forEach(box => {
        box.hidden = false;
        box.innerHTML = html;
    });
}

function formatLogTime(ts) {
    if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '';
    try {
        const d = new Date(Number(ts));
        const pad = n => String(n).padStart(2, '0');
        const now = new Date();
        const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
        return sameDay
            ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
            : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
        return '';
    }
}

function opTypeMeta(opType) {
    const map = {
        ingest: { icon: 'edit', label: '实时建图', cls: 'is-ok' },
        ingest_failed: { icon: 'warning', label: '后台任务', cls: 'is-warn' },
        generation_stop: { icon: 'warning', label: '生成中止', cls: 'is-warn' },
        api_failed: { icon: 'warning', label: '接口异常', cls: 'is-warn' },
        api_request: { icon: 'chain', label: '接口请求', cls: 'is-info' },
        tell: { icon: 'message', label: '知情传递', cls: 'is-info' },
        recall_usage: { icon: 'star', label: '记忆强化', cls: 'is-info' },
        consistency_guard: { icon: 'warning', label: '一致性守卫', cls: 'is-warn' },
        delete_floor: { icon: 'trash', label: '删楼联动', cls: 'is-warn' },
        swipe: { icon: 'sort', label: '换页切换', cls: 'is-info' },
        edit_floor: { icon: 'edit', label: '编辑楼层', cls: 'is-info' },
        transam_batch: { icon: 'stack', label: '三红归档', cls: 'is-accent' },
        transam_invalidated: { icon: 'warning', label: '归档失效', cls: 'is-warn' },
        backfill: { icon: 'clock', label: '老存档回填', cls: 'is-ok' },
        npc_repair: { icon: 'profile', label: '单人物补缺', cls: 'is-ok' },
        reindex: { icon: 'chain', label: '补齐向量', cls: 'is-info' },
        fact_delete: { icon: 'trash', label: '删除事实', cls: 'is-warn' },
        fact_edit: { icon: 'edit', label: '精修记忆', cls: 'is-info' },
        fact_core: { icon: 'star', label: '核心记忆', cls: 'is-accent' },
        fact_add: { icon: 'plus', label: '手动补记', cls: 'is-ok' },
        fact_revoke: { icon: 'edit', label: '更正知情', cls: 'is-warn' },
        fact_forget: { icon: 'hide', label: '角色忘却', cls: 'is-warn' },
        belief: { icon: 'message', label: '主观判断', cls: 'is-info' },
        npc_add: { icon: 'plus', label: '新增角色', cls: 'is-ok' },
        npc_delete: { icon: 'trash', label: '删除角色', cls: 'is-warn' },
        npc_archive: { icon: 'hide', label: '背景角色', cls: 'is-info' },
        npc_restore: { icon: 'profile', label: '恢复角色', cls: 'is-ok' },
        narrator_bg: { icon: 'book', label: '旁白背景', cls: 'is-accent' },
        followup_review: { icon: 'mark', label: '归档查漏', cls: 'is-info' },
        npc_alias: { icon: 'mark', label: '别名更新', cls: 'is-info' },
        npc_profile: { icon: 'profile', label: '角色档案', cls: 'is-accent' },
        relation: { icon: 'chain', label: '主观关系', cls: 'is-accent' },
        commitment: { icon: 'pin', label: '约定伏笔', cls: 'is-info' },
        chapter: { icon: 'star', label: '阶段结晶', cls: 'is-accent' },
        judge_feedback: { icon: 'star', label: '闭环自进化', cls: 'is-ok' },
        npc_merge: { icon: 'chain', label: '合并角色', cls: 'is-accent' },
        import: { icon: 'down', label: '导入图谱', cls: 'is-ok' },
        clear: { icon: 'trash', label: '清空图谱', cls: 'is-warn' },
        release_ghost: { icon: 'eye', label: '释放隐藏楼', cls: 'is-info' }
    };
    return map[opType] || { icon: 'adjust', label: opType || '记忆操作', cls: '' };
}

function triggerTypeLabel(triggerType) {
    return ({
        normal: '正常生成',
        continue: '续写',
        regenerate: '重新生成',
        swipe: '换页生成',
        preview: '手动预览'
    })[triggerType] || triggerType || '召回';
}

function effectiveLogScore(entry) {
    if (!entry || entry.kind !== 'recall') return 0;
    if (entry.aiEval?.status === 'done' && entry.aiEval.overallScore >= 1 && entry.aiEval.overallScore <= 5) {
        return entry.aiEval.overallScore;
    }
    return 0;
}

function effectiveLogVerdict(entry) {
    if (!entry || entry.kind !== 'recall') return '';
    if (entry.aiEval?.status === 'done' && entry.aiEval.verdict) return entry.aiEval.verdict;
    return '';
}

function effectiveLogItemMarks(entry) {
    if (entry?.aiEval?.status === 'done' && entry.aiEval.itemMarks) {
        return { ...entry.aiEval.itemMarks };
    }
    return {};
}

function isLogRated(entry) {
    return Boolean(entry && entry.kind === 'recall' && entry.aiEval?.status === 'done');
}

function isLogLowRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    const score = effectiveLogScore(entry);
    if (score >= 1 && score <= 3) return true;
    if (effectiveLogVerdict(entry) === 'bad') return true;
    const marks = effectiveLogItemMarks(entry);
    if (Object.values(marks).some(v => v === 'noise' || v === 'leak' || v === 'stale')) return true;
    if (entry.aiEval?.status === 'done' && Array.isArray(entry.aiEval.missedCandidates) && entry.aiEval.missedCandidates.length > 0) return true;
    return false;
}

function syncExpandedLogDetailsFromDom() {
    const panel = root();
    if (!panel) return;
    panel.querySelectorAll('details[data-log-details]').forEach(el => {
        const id = el.getAttribute('data-log-details');
        if (!id) return;
        logDetailOpenState.set(id, Boolean(el.open));
    });
    panel.querySelectorAll('details[data-log-prompt]').forEach(el => {
        const id = el.getAttribute('data-log-prompt');
        if (!id) return;
        logPromptOpenState.set(id, Boolean(el.open));
    });
}

const LOG_PAGE_SIZE = 12;
let logPage = 0;

function showLogEntry(id, { kind = '' } = {}) {
    const panel = root();
    if (!panel) return;
    const data = actions?.getLogs?.();
    const entries = data?.entries || [];
    const at = id ? entries.findIndex(entry => entry.id === id) : -1;
    if (at < 0) {
        switchTab('logs');
        const section = panel.querySelector('[data-fold="flow"]');
        if (section) {
            section.open = true;
            section.querySelector('summary')?.scrollIntoView?.({ block: 'nearest' });
        }
        return;
    }
    const targetEntry = entries[at];
    if (logsRenderedChatId !== data.chatId) {
        logDetailOpenState.clear();
        logPromptOpenState.clear();
        logsRenderedChatId = data.chatId;
    }
    logFilter = 'all';
    logSearchQuery = '';
    const searchInput = panel.querySelector('[data-logs="search"]');
    if (searchInput) searchInput.value = '';
    logPage = Math.floor(at / LOG_PAGE_SIZE);
    if (targetEntry.kind === 'recall') {
        logDetailOpenState.set(id, true);
    }
    logMarkup.delete(panel.querySelector('[data-state="logsList"]'));
    switchTab('logs');
    const card = [...panel.querySelectorAll('[data-log-card]')].find(node => node.dataset.logCard === id);
    if (card) {
        card.scrollIntoView?.({ block: 'center' });
        card.classList?.remove?.('is-jump-highlight');
        card.classList?.add?.('is-jump-highlight');
        if (liveJumpHighlightTimer) clearTimeout(liveJumpHighlightTimer);
        liveJumpHighlightTimer = setTimeout(() => {
            card.classList?.remove?.('is-jump-highlight');
            liveJumpHighlightTimer = null;
        }, 2200);
    }
}

function showRecallLog(id) {
    const data = actions?.getLogs?.();
    const entries = data?.entries || [];
    const at = entries.findIndex(entry => entry.id === id && entry.kind === 'recall');
    if (at < 0) {
        setNotice('本轮日志已过期或已清除', 'warn');
        return;
    }
    if (logsRenderedChatId !== data.chatId) {
        logDetailOpenState.clear();
        logPromptOpenState.clear();
        logsRenderedChatId = data.chatId;
    }
    logFilter = 'all';
    logSearchQuery = '';
    logPage = Math.floor(at / LOG_PAGE_SIZE);
    logDetailOpenState.set(id, true);
    logPromptOpenState.set(id + '-final', true);
    // A user may have closed this exact record since the last render.
    logMarkup.delete(root()?.querySelector('[data-state="logsList"]'));
    switchTab('logs');
    const card = [...root().querySelectorAll('[data-log-card]')].find(node => node.dataset.logCard === id);
    card?.scrollIntoView?.({block: 'start'});
}

function deliveryBadge(status) {
    const label = {
        sent: '进入最终请求', referenced: '正文引用', budget: '预算未选入',
        selected: '等待核对', failed: '生成中止', unverified: '未能核对',
        preview: '手动预览', legacy: '旧版预览'
    }[status] || '未能核对';
    const active = status === 'sent' || status === 'referenced';
    return `<span class="egm-badge ${active ? 'egm-badge-emitted' : 'egm-badge-dropped'}" data-delivery="${escapeHtml(status)}">${active ? egIcon('ok') : ''}${escapeHtml(label)}</span>`;
}

function logStage(entry, stage, text, title) {
    const key = entry.id + '-' + stage;
    return `<details class="egm-log-prompt-details" data-stage="${stage}" data-log-prompt="${escapeHtml(key)}" ${logPromptOpenState.get(key) ? 'open' : ''}>
        <summary>${escapeHtml(title)}</summary><pre class="egm-log-prompt-pre">${escapeHtml(text)}</pre>
        ${stage === 'diagnostic' ? '<button type="button" class="menu_button egm-btn-sm" data-action="copyApiDiagnostic">复制诊断</button>' : ''}
    </details>`;
}

function renderLogStages(entry) {
    const sections = [];
    const full = entry.traceVersion === 2 && !entry.traceReduced;
    const title = full ? '预算选入的记忆' : '预算选入的记忆预览';
    const budget = entry.promptPreview || '';
    // Compare complete strings only. A matching excerpt or character count
    // cannot establish equality. Keep the final anchor for matrix deep links.
    const identical = full && entry.deliveryStatus === 'sent' && budget &&
        budget.length === entry.promptChars && budget.length === entry.finalChars && budget === entry.finalMemory;
    if (budget && !identical) {
        const length = budget.length < entry.promptChars ? `${budget.length} / ${entry.promptChars}` : budget.length;
        sections.push(logStage(entry, 'budget', budget, `${title}（${length} 字）`));
    }
    if (entry.deliveryStatus === 'sent' && entry.finalMemory) {
        const length = full ? entry.finalMemory.length : `${entry.finalMemory.length} / ${entry.finalChars}`;
        const refs = (entry.items || []).filter(it => it.status === 'referenced').length;
        const refLabel = refs ? ` · ${refs} 条正文引用` : '';
        sections.push(logStage(entry, 'final', entry.finalMemory,
            `${identical ? '预算与最终请求一致' : '最终请求中的哈罗记忆'}${full ? '' : '预览'}（${length} 字${refLabel}）`));
    } else if (entry.deliveryStatus === 'failed') {
        sections.push('<p class="egm-log-note">生成中止，本轮不计入已使用记忆。</p>');
    } else if (entry.deliveryStatus === 'unverified') {
        sections.push('<p class="egm-log-note">无法唯一核对本轮记忆块，未保存最终请求内容。</p>');
    }
    if (entry.deliveryStatus === 'sent' && entry.judgeEvidence) {
        const {reminders, inHistory, excerpts} = entry.judgeEvidence;
        const count = (Array.isArray(inHistory) ? inHistory.length : 0) + (Array.isArray(excerpts) ? excerpts.length : 0);
        const evidence = [Array.isArray(reminders) && reminders.length && `约定与伏笔 ${reminders.length} 条`,
            count && `近期正文 ${count} 条`].filter(Boolean);
        if (evidence.length) sections.push(`<p class="egm-log-note">评分依据 · ${evidence.join(' · ')}</p>`);
    }
    if (entry.replyFull) {
        sections.push(logStage(entry, 'reply', entry.replyFull, `查看本轮正文回复（${entry.replyFull.length} 字）`));
    } else if (entry.replyExcerpt) {
        const label = full && !entry.replyExcerpt.includes('…[中段省略')
            ? `查看本轮正文回复（${entry.replyExcerpt.length} 字）`
            : `本轮正文回复节选（${entry.replyExcerpt.length} 字）`;
        sections.push(logStage(entry, 'reply', entry.replyExcerpt, label));
    }
    return sections.join('');
}

// Keep all decisions about one fact together, including an initial
// rejection followed by a successful grant in the same smart backfill.
function writeLogGroups(entry) {
    const groups=new Map();
    const q=logSearchQuery.trim().toLowerCase();
    for (const row of entry.stats.writeAudit.rows) {
        const key=JSON.stringify([row.floor,row.shortId || row.factId,row.shortId ? '' : row.origin]);
        if (!groups.has(key)) groups.set(key,{head:row,rows:[],match:false,issue:false});
        const group=groups.get(key);
        group.rows.push(row);
        group.issue ||= row.issue;
        group.match ||= matchesWriteRow(row,q);
    }
    const all=[...groups.values()].sort((a,b)=>Number(b.issue)-Number(a.issue));
    const matches=all.filter(g=>g.match);
    return matches.length ? matches : all;
}

function writeLogText(entry,anonymous) {
    const names=new Map(), ids=new Map();
    const audit=entry.stats.writeAudit;
    const lines=['哈罗 v'+PANEL_VERSION+' · '+(anonymous?'匿名诊断':'记忆写入明细')+' · '+formatLogTime(entry.ts)];
    for (const {head,rows} of writeLogGroups(entry)) {
        const id=head.shortId || head.factId;
        if (id && !ids.has(id)) ids.set(id,'候选 '+(ids.size+1));
        const label=anonymous && !/^f\d+$/i.test(id) ? ids.get(id) : id;
        lines.push(['#'+head.floor,label,!anonymous && head.excerpt].filter(Boolean).join(' · '));
        for (const row of rows) {
            const who=[row.via,row.character].filter(Boolean).map(name=>{
                if (!names.has(name)) names.set(name,'角色 '+(names.size+1));
                return anonymous ? names.get(name) : name;
            }).join(' → ');
            const type=Object.hasOwn(sourceKinds,row.sourceType) && sourceTypeLabel(row.sourceType);
            lines.push([row.origin!==row.stage && row.origin,row.stage,who,type,row.result,row.reason].filter(Boolean).join(' · '));
        }
    }
    if (audit.omitted) lines.push('日志容量限制，另有 '+audit.omitted+' 项未保留');
    return lines.join('\n');
}

function writeLogBody(entry,groups) {
    const audit=entry.stats.writeAudit;
    const id=escapeHtml(entry.id);
    const cards=groups.map(({head,rows})=>{
        const ref=[Number.isInteger(head.floor) && '#'+head.floor,head.shortId || head.factId].filter(Boolean).join(' · ');
        const lines=rows.map(r=>{
            const source=[r.origin!==r.stage && r.origin,r.stage].filter(Boolean).join(' · ');
            const who=[[r.via,r.character].filter(Boolean).join(' → '),r.sourceType && sourceTypeLabel(r.sourceType)].filter(Boolean).join(' · ');
            return `<div class="egm-write-line${r.issue?' is-warn':''}">
              <span>${escapeHtml(source)}</span>
              <div><b>${escapeHtml(r.result)}</b> ${escapeHtml(who)}</div>
              ${r.reason && r.reason!=='通过知情核验' ? '<div>'+escapeHtml(r.reason)+'</div>' : ''}
            </div>`;
        }).join('');
        return `<section class="egm-write-item"><div><strong>${escapeHtml(ref)}</strong> ${escapeHtml(head.excerpt || '')}</div>${lines}</section>`;
    }).join('');
    return `<div class="egm-write-tools">
        <button type="button" class="menu_button egm-btn-sm" data-action="copyWriteAudit" data-log-id="${id}" data-anonymous="true">复制匿名诊断</button>
        <button type="button" class="menu_button egm-btn-sm" data-action="copyWriteAudit" data-log-id="${id}">复制明细（含剧情）</button>
        </div><div class="egm-write-help">每条事实按处理顺序展示，获知以最后一次核验为准。</div>
        ${audit.omitted ? '<div class="egm-write-help">日志容量限制，优先保留问题记录，另有 '+audit.omitted+' 项未保留。</div>' : ''}
        <div class="egm-write-list">${cards}</div>`;
}

function writeLogDetails(entry,deferred) {
    const audit=entry.stats?.writeAudit;
    if (!audit?.rows?.length) return '';
    const key=entry.id+'-writes';
    const groups=writeLogGroups(entry);
    const count=groups.reduce((n,g)=>n+g.rows.length,0);
    const issues=groups.reduce((n,g)=>n+g.rows.filter(r=>r.issue).length,0);
    const open=logPromptOpenState.get(key);
    const lazy=!open && count>8;
    if (lazy) deferred.set(key,entry);
    return `<details class="egm-log-prompt-details egm-write-details" data-stage="writes" data-log-prompt="${escapeHtml(key)}" ${open?'open':''}>
      <summary>记忆写入明细 · ${count<audit.rows.length?'匹配 ':''}${count} 项${issues?' · 受阻 '+issues+' 次':''}${audit.omitted?'（节选）':''}</summary>
      ${lazy?'':writeLogBody(entry,groups)}</details>`;
}

// A list retains at most one page of folded traces. Replace the backing
// entries even when the visible summaries are unchanged.
const logMarkup = new WeakMap();
function showLogList(node, chatId, html, deferred = null, judgeBusy = false) {
    const previous = logMarkup.get(node);
    logMarkup.set(node, { chatId, html, deferred, judgeBusy });
    if (previous?.chatId !== chatId || previous.html !== html) node.innerHTML = html;
}

function openLogDetails(event) {
    const details = event.target;
    const writes=details.dataset?.stage==='writes';
    const id = writes ? details.dataset.logPrompt : details.dataset?.logDetails;
    if (!id || !details.open) return;
    const list = details.closest('[data-state="logsList"]');
    const page = logMarkup.get(list);
    const entry = page?.deferred?.get(id);
    if (!entry) return;
    details.insertAdjacentHTML('beforeend', writes ? writeLogBody(entry,writeLogGroups(entry)) : renderLogBody(entry, page.judgeBusy));
    page.deferred.delete(id);
    // Content has been added to the cached skeleton.
    page.html = null;
}

function renderLogBody(entry, judgeBusy) {
    const aiEval = entry.aiEval || null;
    const effMarks = effectiveLogItemMarks(entry);
    const items = Array.isArray(entry.items) ? entry.items : [];
    const runnerUpsCount = Array.isArray(entry.runnerUpCandidates) ? entry.runnerUpCandidates.length : 0;
    const legacy = entry.traceVersion !== 2;
    const matrixLinks = it => {
        if (!entry.branch || legacy || entry.traceReduced || !actions?.resolveLogMatrixCell) return '';
        const ids = it.sharedNpcs?.length ? it.sharedNpcs : [it.npcId || entry.speaker];
        return ids.filter(Boolean).map(id => `<button class="egm-pill-btn" type="button" data-action="matrixFromLog"
            data-log-id="${escapeHtml(entry.id)}" data-npc-id="${escapeHtml(id)}" data-fact-id="${escapeHtml(it.factId)}">${egIcon('grid')}${ids.length > 1 ? escapeHtml(id) + ' · ' : ''}查看矩阵</button>`).join(' ');
    };
    const history = Array.isArray(entry.historicalItems) ? entry.historicalItems : [];
    const historicalHtml = history.map(it => `<div class="egm-log-fact" data-memory-kind="${memoryKind(it)}">
        ${recallKindBadge(it)}
        <span class="egm-log-rank">旧状态 · 第 ${escapeHtml(String(it.messageId))} 楼 · ${escapeHtml(it.npcId || '')}</span>
        ${entry.isSceneMode ? '<span class="egm-badge">群像未选入</span>' : deliveryBadge(it.status || 'unverified')}
        <div class="egm-log-fact-text">${escapeHtml(it.effectiveText)}</div>
        ${matrixLinks(it)}
    </div>`).join('');

    let aiBoxHtml = '';
    if (aiEval?.status === 'pending') {
        aiBoxHtml = `<div class="egm-ai-eval-box is-pending">
          <span>${egIcon('clock')}正在调用 <strong>${escapeHtml(aiEval.model || '裁判模型')}</strong> 评估本次召回质量…</span>
        </div>`;
    } else if (aiEval?.status === 'error') {
        aiBoxHtml = `<div class="egm-ai-eval-box is-error">
          <div class="egm-ai-eval-head">
            <span>${egIcon('warning')}AI 评分失败：${escapeHtml(aiEval.error || '请求异常')}</span>
            <button class="menu_button egm-btn-sm" type="button" data-action="judgeLog" data-log-id="${escapeHtml(entry.id)}" ${judgeBusy ? 'disabled' : ''}>重试 AI 评分</button>
          </div>
        </div>`;
    } else if (aiEval?.status === 'done') {
        const d = aiEval.dimensions || {};
        const missed = Array.isArray(aiEval.missedCandidates) ? aiEval.missedCandidates : [];
        const verdictText = aiEval.verdict === 'good' ? '准确' : (aiEval.verdict === 'bad' ? '偏题/漏记' : '一般');
        const verdictCls = aiEval.verdict === 'good' ? 'is-ok' : (aiEval.verdict === 'bad' ? 'is-warn' : 'is-info');
        aiBoxHtml = `<div class="egm-ai-eval-box is-done" data-ai-eval="${escapeHtml(entry.id)}">
          <div class="egm-ai-eval-head">
            <div class="egm-ta-pills" style="margin:0;">
              <span class="egm-ta-pill ${aiEval.overallScore >= 4 ? 'is-ok' : (aiEval.overallScore <= 2 ? 'is-warn' : 'is-info')}">AI 总评 ★ ${aiEval.overallScore}/5</span>
              <span class="egm-ta-pill ${verdictCls}">${verdictText}</span>
              <span class="egm-ta-pill">相关性 ${d.relevance ?? '-'}</span>
              <span class="egm-ta-pill">完整性 ${d.completeness ?? '-'}</span>
              <span class="egm-ta-pill">精炼度 ${d.conciseness ?? '-'}</span>
              <span class="egm-ta-pill">边界 ${d.boundary ?? '-'}</span>
              ${aiEval.model ? `<span class="egm-ta-pill">${escapeHtml(aiEval.model)}</span>` : ''}
            </div>
            <div class="egm-actions">
              ${entry.deliveryStatus==='sent' && !entry.traceReduced && entry.branch && entry.replyStamp
                  ? `<button class="menu_button egm-btn-sm" type="button" data-action="applyLogFeedback" data-log-id="${escapeHtml(entry.id)}" title="把本条裁判的命中强化、漏召回学习词、冗余/过时降权、越界告警与代称映射写回图谱">${egIcon('history')}写回闭环</button>`
                  : '<span class="egm-hint-text">仅评检索 · 请求或来源未完整核验，不调整记忆权重</span>'}
              ${!entry.traceReduced ? `<button class="menu_button egm-btn-sm" type="button" data-action="compareLogRecall" data-log-id="${escapeHtml(entry.id)}" title="用当前最新反馈权重本地重演本轮召回并对比前排变化">反哺对比</button>` : ''}
              <button class="menu_button egm-btn-sm" type="button" data-action="prefillExplainLog" data-log-id="${escapeHtml(entry.id)}" title="零费用本地排查某条记忆为何未在本轮召回">查漏召回</button>
              <button class="menu_button egm-btn-sm" type="button" data-action="judgeLog" data-log-id="${escapeHtml(entry.id)}" ${judgeBusy ? 'disabled' : ''}>重新评分</button>
            </div>
          </div>
          ${aiEval.diagnosis ? `<div class="egm-ai-eval-line"><strong>诊断：</strong>${escapeHtml(aiEval.diagnosis)}</div>` : ''}
          ${aiEval.suggestion ? `<div class="egm-ai-eval-line"><strong>改进建议：</strong>${escapeHtml(aiEval.suggestion)}</div>` : ''}
          ${Array.isArray(aiEval.aliasHints) && aiEval.aliasHints.length ? `<div class="egm-ai-eval-line"><strong>识别代称：</strong>${aiEval.aliasHints.map(a => `<span class="egm-badge egm-fb-trigger">${escapeHtml(a.term)} → ${escapeHtml(a.canonical)}</span>`).join(' ')}</div>` : ''}
          ${missed.length ? `<div class="egm-ai-missed-box">
            <div class="egm-ai-missed-title">${egIcon('warning')}疑似漏召回（来自同角色落选候选池，共 ${missed.length} 条）：</div>
            ${missed.map(m => {
                const dispId = String(m.shortId || m.factId || '');
                const shortDisp = dispId.length > 36 ? dispId.slice(0, 35) + '…' : dispId;
                const npcPrefix = entry.isSceneMode && m.npcId ? `[${escapeHtml(m.npcId)}] ` : '';
                const retroTag = m.retroProbed ? '<span class="egm-badge egm-fb-trigger">深层回扫</span> ' : '';
                const trigTag = Array.isArray(m.triggers) && m.triggers.length ? ` <span class="egm-badge egm-fb-trigger">学词：${escapeHtml(m.triggers.join('、'))}</span>` : '';
                return `<div class="egm-ai-missed-item"><span>${retroTag}#${m.messageId} ${npcPrefix}<span title="${escapeHtml(m.factId || dispId)}">[${escapeHtml(shortDisp)}]</span> ${escapeHtml(m.effectiveText)}</span>${m.reason ? `<span class="egm-ai-missed-reason"> — ${escapeHtml(m.reason)}</span>` : ''}${trigTag}</div>`;
            }).join('')}
          </div>` : ''}
          <div class="egm-log-compare-box" data-log-compare="${escapeHtml(entry.id)}" hidden></div>
        </div>`;
    } else if (!entry.recallSkipped) {
        aiBoxHtml = `<div class="egm-ai-eval-box is-idle">
          <div class="egm-ai-eval-head">
            <span class="egm-hint-text" style="margin:0;">${entry.autoJudgeNote ? escapeHtml(entry.autoJudgeNote) : '尚未 AI 评分'}${runnerUpsCount ? `（已快照 ${runnerUpsCount} 条落选候选供漏检分析）` : ''}${entry.replyExcerpt ? ' · 已附正文回复' : ''}</span>
            <div class="egm-actions">
              <button class="menu_button egm-btn-sm" type="button" data-action="prefillExplainLog" data-log-id="${escapeHtml(entry.id)}" title="零费用本地排查某条记忆为何未在本轮召回">查漏召回</button>
              <button class="menu_button egm-btn-sm egm-btn-primary" type="button" data-action="judgeLog" data-log-id="${escapeHtml(entry.id)}" ${judgeBusy ? 'disabled' : ''}>AI 评分</button>
            </div>
          </div>
        </div>`;
    }

    const allSent = !legacy && entry.deliveryStatus === 'sent' && items.length > 0 &&
        items.every(item => item.status === 'sent');
    const stopped = entry.deliveryStatus === 'failed';
    const itemsHtml = items.length === 0
        ? (entry.recallSkipped
            ? '<div class="egm-log-empty-items">开场白尚未建图，本轮只保留请求核对和生成诊断。</div>'
            : '<div class="egm-log-empty-items">本轮未召回活跃事实。' + (stopped ? '' : '可用「AI 评分」结合落选候选池检查是否漏召回。') + '</div>')
        : items.map((it, idx) => {
            const markKey = entry.isSceneMode && it.npcId ? `${it.npcId}::${it.factId}` : it.factId;
            const currentMark = effMarks[markKey] || effMarks[it.factId] || '';
            const aiItemVerdict = aiEval?.status === 'done'
                ? (aiEval.itemVerdicts?.[markKey] || aiEval.itemVerdicts?.[it.factId] || null)
                : null;
            const b = it.scoreBreakdown || {};
            const breakdownChips = [];
            if (b.vector != null) breakdownChips.push(`向量 ${b.vector}`);
            if (b.lexical != null) breakdownChips.push(`词法 ${b.lexical}`);
            if (b.rrf != null && b.rrf > 0) breakdownChips.push(`RRF${b.rrf}`);
            if (b.overviewLead) breakdownChips.push('独立线索');
            if (b.llmRank) breakdownChips.push(`本地${b.localRank || '榜外'} → 精排${b.llmRank}`);
            if (b.llmScore != null) breakdownChips.push(`精排${b.llmScore}`);
            if (b.concept != null && b.concept > 0) breakdownChips.push(`概念${b.concept}`);
            if (b.coordBonus != null && b.coordBonus > 0) breakdownChips.push(`协同+${b.coordBonus}`);
            if (b.prfBoost != null && b.prfBoost > 0) breakdownChips.push(`PRF+${b.prfBoost}`);
            if (b.isTemporal) breakdownChips.push('回溯');
            if (b.recency != null) breakdownChips.push(`时效 ${b.recency}`);
            if (b.salience != null && b.salience > 0) breakdownChips.push(`重要度 ${b.salience}`);
            if (b.strength != null && b.strength > 0) breakdownChips.push(`强度 ${b.strength}`);
            if (b.fromEpisode && b.episodeBoost > 0) breakdownChips.push(`事件段 +${b.episodeBoost}`);
            breakdownChips.push(...queryBoostLabels(b));
            if (b.anchorBoost > 0) breakdownChips.push('线索+' + b.anchorBoost);
            if (b.pathBoost > 0) {
                const via = {episode:'相邻事件', entity:'共享实体', chain:'多跳关联'}[b.pathKind];
                if (via) breakdownChips.push(via + '+' + b.pathBoost);
            }
            if (b.learnedTriggerHit) breakdownChips.push('学词+0.12');
            if (b.hitBoost > 0) breakdownChips.push(`命中+${b.hitBoost}`);
            if (b.noisePenalty > 0) breakdownChips.push(`降噪-${b.noisePenalty}`);
            if (b.avoidPenalty > 0) breakdownChips.push(`避雷-${b.avoidPenalty}`);
            if (b.staleMultiplier > 0 && b.staleMultiplier < 1) breakdownChips.push(`过时×${b.staleMultiplier}`);
            if (b.leakFlag) breakdownChips.push('越界已隔离');
            if (b.mmrSelected) breakdownChips.push('MMR');
            if (it.isHopExpanded) breakdownChips.push(`关联:${it.viaEntity || '多跳'}`);
            if (Array.isArray(it.secondOrderAware) && it.secondOrderAware.length) {
                breakdownChips.push(`二阶:${it.secondOrderAware.join('；')}`);
            }
            const aiMarkMeta = currentMark === 'hit'
                ? { lbl: '✓ 命中', cls: 'is-hit' }
                : (currentMark === 'noise'
                    ? { lbl: '○ 冗余', cls: 'is-noise' }
                    : currentMark === 'stale' ? { lbl: '◷ 过期', cls: 'is-noise' }
                    : (currentMark === 'leak' ? { lbl: '✕ 越权', cls: 'is-leak' } : null));
            const aiMarkHtml = aiMarkMeta
                ? `<div class="egm-log-fact-marks"><span class="egm-badge egm-ai-mark-badge ${aiMarkMeta.cls}" title="AI 裁判单条判定">${aiMarkMeta.lbl}</span></div>`
                : '';

            const score = `相关度 ${(Number(it.score) || 0).toFixed(3)}`;
            const scoreKey = entry.id + '-score-' + idx;
            const verdictTags = [];
            if (Array.isArray(aiItemVerdict?.triggers) && aiItemVerdict.triggers.length) {
                verdictTags.push(`<span class="egm-badge egm-fb-trigger">强化词：${escapeHtml(aiItemVerdict.triggers.join('、'))}</span>`);
            }
            if (Array.isArray(aiItemVerdict?.avoidTerms) && aiItemVerdict.avoidTerms.length) {
                verdictTags.push(`<span class="egm-badge egm-fb-avoid">避雷词：${escapeHtml(aiItemVerdict.avoidTerms.join('、'))}</span>`);
            }
            return `<div class="egm-log-fact ${it.emitted ? 'is-emitted' : 'is-dropped'} ${currentMark ? `is-marked-${currentMark}` : ''}" data-memory-kind="${memoryKind(it)}">
              <div class="egm-log-fact-top">
                <div class="egm-log-fact-meta">
                  <span class="egm-log-rank">#${idx + 1}</span>
                  ${recallKindBadge(it)}
                  <span>第${it.messageId}楼</span>
                  <span class="egm-log-shortid" title="${escapeHtml(it.factId || it.shortId || '')}">${escapeHtml((String(it.shortId || it.factId || '').length > 36 ? String(it.shortId || it.factId || '').slice(0, 35) + '…' : String(it.shortId || it.factId || '')))}</span>
                  ${entry.isSceneMode && Array.isArray(it.sharedNpcs) && it.sharedNpcs.length >= 2
                      ? `<span class="egm-badge">${escapeHtml(it.sharedNpcs.join('、'))} 共知</span>`
                      : (entry.isSceneMode && it.npcId ? `<span class="egm-badge">${escapeHtml(it.npcId)}</span>` : '')}
                  ${legacy ? `<span class="egm-badge">${it.emitted ? '曾选入预算' : '未选入预算'}</span>` : allSent ? '' : deliveryBadge(it.status || 'unverified')}
                </div>
                ${aiMarkHtml}
              </div>
              <div class="egm-log-fact-text">${escapeHtml(it.effectiveText || '')}</div>
              <div class="egm-log-fact-actions">
                ${breakdownChips.length ? `<details class="egm-log-score" data-log-prompt="${escapeHtml(scoreKey)}" ${logPromptOpenState.get(scoreKey) ? 'open' : ''}>
                  <summary>${score}${egIcon('down')}</summary>
                  <span class="egm-log-breakdown">${breakdownChips.map(label => `<span>${escapeHtml(label)}</span>`).join('')}</span>
                </details>` : `<span class="egm-log-score">${score}</span>`}
                ${matrixLinks(it)}
              </div>
              ${(aiItemVerdict?.reason || verdictTags.length) ? `<div class="egm-ai-item-reason">${escapeHtml(aiItemVerdict?.reason || '')} ${verdictTags.join(' ')}</div>` : ''}
            </div>`;
        }).join('');

    return `<div class="egm-log-body">
          ${stopped && entry.stats?.stop ? `<div class="egm-log-op-summary"><strong>${escapeHtml(entry.stats.stop)}</strong><br>${escapeHtml(entry.stats.reason || '')}</div>` : ''}
          <div class="egm-log-insights">
          ${entry.stats?.diagnostics ? logStage(entry, 'diagnostic', entry.stats.diagnostics, '生成诊断') : ''}
          <details class="egm-log-context" data-log-prompt="${escapeHtml(entry.id)}-query" ${logPromptOpenState.get(entry.id + '-query') ? 'open' : ''}>
            <summary>${egIcon('search')}检索信息${egIcon('down')}</summary>
            <div class="egm-log-metrics">
              <span>${escapeHtml(triggerTypeLabel(entry.triggerType))}</span>
              <span>· 预算后 ${entry.promptChars || 0} 字</span>
              ${entry.finalChars ? `<span>· 最终 ${entry.finalChars} 字</span>` : ''}
              <span>· ${entry.usedVector ? '向量+词法' : '词法'}</span>
              ${entry.visibleCount ? `<span>· 角色可见库 ${entry.visibleCount} 条</span>` : ''}
            </div>
            <div class="egm-log-query"><span class="egm-log-label">检索用查询　</span>${escapeHtml(entry.queryText || '（空查询）')}</div>
            ${(entry.expandedTerms?.length || entry.presentNpcs?.length) ? `<div class="egm-log-signals">
              ${entry.isAnaphora ? '<span class="egm-badge">指代追问</span>' : ''}
              ${entry.expandedTerms?.length ? `<span>扩展词：${escapeHtml(entry.expandedTerms.join('、'))}</span>` : ''}
              ${entry.presentNpcs?.length ? `<span>在场：${escapeHtml(entry.presentNpcs.join('、'))}</span>` : ''}
            </div>` : ''}
          </details>
          </div>
          ${aiEval ? aiBoxHtml : ''}
          ${entry.recallSkipped && !items.length && !entry.historicalCount
              ? `<div class="egm-log-facts">${itemsHtml}</div>`
              : `<h4 class="egm-subhead">召回明细${entry.historicalCount ? ` · 旧状态 ${entry.historicalCount} 条` : ''}</h4>
          <div class="egm-log-facts">${itemsHtml}${historicalHtml}</div>`}
          ${renderLogStages(entry)}
          ${aiEval ? '' : aiBoxHtml}
        </div>`;
}

function flowRows(panel,data) {
    const issue=panel.querySelector('[data-action="filterFlow"]')?.getAttribute('aria-pressed')==='true';
    const q=logSearchQuery.trim().toLowerCase();
    return (data.timeline||[]).filter(r=>!issue||r.issue).map(r=>{
        const date=new Date(r.time);
        const when=date.toLocaleDateString('zh-CN',{month:'2-digit',day:'2-digit'})+' '+date.toTimeString().slice(0,8);
        const source=[r.floor>=0?'#'+r.floor:'',r.ref].filter(Boolean).join(' ');
        return {...r,when,source};
    }).filter(r=> !q || (/^#\d+$/.test(q) ? r.floor===Number(q.slice(1)) :
        [r.source,r.label,r.detail].join(' ').toLowerCase().includes(q)));
}

function renderFlow(panel,data,state) {
    const list=panel.querySelector('[data-state="flowSteps"]');
    if (!list) return;
    const rows=flowRows(panel,data);
    const retry=panel.querySelector('[data-action="retryFilteredFloor"]');
    const q=logSearchQuery.trim();
    if (retry) {
        retry.hidden=!/^#\d+$/.test(q) || !state?.inspector?.silentFailures?.some(j=>j.floor===Number(q.slice(1)));
        if (!retry.hidden) retry.textContent='重试 #'+Number(q.slice(1));
    }
    const pause=panel.querySelector('[data-action="toggleBackground"]');
    pause.textContent=state?.inspector?.workflow?.paused?'恢复后台':'暂停后台';
    panel.querySelector('[data-state="flowLabel"]').textContent=rows.length ?
        rows.length+' 步 · '+rows.filter(r=>r.issue).length+' 条异常记录':'暂无匹配记录';
    const html=rows.map(r=>'<li class="'+(r.issue?'is-warn':'')+'"><small>'+escapeHtml(r.when+'　'+r.source)+
        '</small><strong>'+escapeHtml(r.label)+'</strong>'+(r.detail?'<span>'+escapeHtml(r.detail)+'</span>':'')+'</li>').join('');
    if (list._flow!==html) { list.innerHTML=html; list._flow=html; }
}

function renderLogsTab(stateSnap = actions?.getState?.() || {}, snapshot = null) {
    const panel = root();
    if (!panel) return;
    const summaryNode = panel.querySelector('[data-state="logsSummary"]');
    const listNode = panel.querySelector('[data-state="logsList"]');
    if (!listNode) return;

    const data = snapshot || actions?.getLogs?.() || { chatId: '', entries: [], summary: {} };
    const judgeState = stateSnap.recallJudge || {};
    const judgeBusy = Boolean(judgeState.running);
    const chatId = data?.chatId || '';
    if (logsRenderedChatId && chatId && logsRenderedChatId !== chatId) {
        logPage = 0;
        logDetailOpenState.clear();
        logPromptOpenState.clear();
    }
    if (chatId) logsRenderedChatId = chatId;

    renderFlow(panel,data,stateSnap);
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const summary = data?.summary || {};

    for (const node of panel.querySelectorAll('[data-log-count]')) {
        node.textContent = String(summary[node.dataset.logCount] || 0);
    }
    const judgeBatchBtn = panel.querySelector('[data-action="judgePendingLogs"]');
    const judgeStopBtn = panel.querySelector('[data-action="stopJudgeLogs"]');
    const judgeModelBadge = panel.querySelector('[data-state="judgeModelBadge"]');
    const judgeProgressNode = panel.querySelector('[data-state="judgeProgress"]');
    if (judgeBatchBtn) {
        judgeBatchBtn.hidden = judgeBusy;
        judgeBatchBtn.disabled = judgeBusy || Boolean(stateSnap.running) || !(summary.unratedRecallCount > 0);
        judgeBatchBtn.textContent = summary.unratedRecallCount > 0
            ? `批量评分 (${summary.unratedRecallCount})`
            : '批量评分';
    }
    if (judgeStopBtn) judgeStopBtn.hidden = !judgeBusy;
    if (judgeModelBadge) {
        judgeModelBadge.textContent = judgeModelLabel(judgeState);
    }
    if (judgeProgressNode) {
        const judgeProgressText = judgeState.progress || judgeState.note || '';
        judgeProgressNode.hidden = !judgeProgressText;
        judgeProgressNode.textContent = judgeProgressText;
    }

    panel.querySelectorAll('[data-action="setLogFilter"]').forEach(btn => {
        const active = btn.dataset.logFilter === logFilter;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
    const filterLabel = panel.querySelector('[data-state="logFilterLabel"]');
    if (filterLabel) filterLabel.textContent = ({ rated: '已评分', unrated: '未评分', low: '低分待改进' })[logFilter] || 'AI 评分';
    const searchInput = panel.querySelector('[data-logs="search"]');
    if (searchInput && document.activeElement !== searchInput && searchInput.value !== logSearchQuery) {
        searchInput.value = logSearchQuery;
    }
    const pgSpeakerSelect = panel.querySelector('[data-pg="speaker"]');
    if (pgSpeakerSelect) {
        const npcs = Array.isArray(stateSnap?.inspector?.npcs) ? stateSnap.inspector.npcs : [];
        const prevVal = pgSpeakerSelect.value || selectedNpcId || stateSnap?.inspector?.activeSpeaker || '';
        pgSpeakerSelect.innerHTML = npcs.length
            ? npcs.map(n => `<option value="${escapeHtml(n.id)}" ${n.id === prevVal ? 'selected' : ''}>${escapeHtml(n.name || n.id)}</option>`).join('')
            : '<option value="">暂无已登记角色</option>';
    }

    const storageWarning = panel.querySelector('[data-state="logsStorageWarning"]');
    if (storageWarning) storageWarning.hidden = !data.sessionOnly;
    if (summaryNode) {
        const pills = [
            `<span class="egm-ta-pill ${summary.ratedCount ? 'is-ok' : ''}">AI 已评分：${summary.ratedCount || 0}${summary.avgScore != null ? ` · 均分 ★${summary.avgScore}` : ''}</span>`
        ];
        if (judgeState.autoRunning) {
            pills.push('<span class="egm-ta-pill is-info">独立评分运行中</span>');
        } else if ((judgeState.queuedCount || 0) > 0) {
            pills.push(`<span class="egm-ta-pill is-info">待评队列：${judgeState.queuedCount}</span>`);
        }
        if (judgeState.cooldownUntil > Date.now()) {
            const sec = Math.max(1, Math.ceil((judgeState.cooldownUntil - Date.now()) / 1000));
            pills.push(`<span class="egm-ta-pill is-warn">限流冷却 ${sec} 秒</span>`);
        }
        if ((summary.lowScoreCount || 0) > 0) {
            pills.push(`<span class="egm-ta-pill is-warn">待改进：${summary.lowScoreCount} 条</span>`);
        }
        if ((summary.missedFactsCount || 0) > 0) {
            pills.push(`<span class="egm-ta-pill is-warn">疑似漏召回：${summary.missedFactsCount} 项</span>`);
        }
        const marksTotal = (summary.hitFactsCount || 0) + (summary.noiseFactsCount || 0) + (summary.leakFactsCount || 0) + (summary.staleFactsCount || 0);
        if (marksTotal > 0) {
            const rateStr = summary.hitRate != null ? `（命中 ${summary.hitRate}% · 冗余 ${summary.noiseRate ?? 0}%）` : '';
            pills.push(`<span class="egm-ta-pill is-info">事实判定：✓命中 ${summary.hitFactsCount || 0} · ○冗余 ${summary.noiseFactsCount || 0}${summary.staleFactsCount ? ` · ◷过期 ${summary.staleFactsCount}` : ''}${summary.leakFactsCount ? ` · ✕越权 ${summary.leakFactsCount}` : ''}${rateStr}</span>`);
        }
        if ((summary.learnedTriggerTotal || 0) > 0 || (summary.avoidTriggerTotal || 0) > 0 || (summary.learnedAliasCount || 0) > 0) {
            const fbBits = [];
            if (summary.learnedTriggerTotal > 0) fbBits.push(`触发词 ${summary.learnedTriggerTotal}`);
            if (summary.avoidTriggerTotal > 0) fbBits.push(`避雷词 ${summary.avoidTriggerTotal}`);
            if (summary.learnedAliasCount > 0) fbBits.push(`代称 ${summary.learnedAliasCount}`);
            pills.push(`<span class="egm-ta-pill is-ok">闭环已学：${fbBits.join(' · ')}</span>`);
        }
        if ((summary.leakAlertCount || 0) > 0) {
            pills.push(`<span class="egm-ta-pill is-warn">已隔离越界：${summary.leakAlertCount} 条</span>`);
        }
        if ((summary.autoLeakCorrectionCount || 0) > 0) {
            pills.push(`<span class="egm-ta-pill is-info">已自动纠错：${summary.autoLeakCorrectionCount} 条（可撤销）</span>`);
        }
        summaryNode.innerHTML = pills.join('');
    }
    const tipsNode = panel.querySelector('[data-state="logsTuningTips"]');
    if (tipsNode) {
        const tips = Array.isArray(summary.tuningTips) ? summary.tuningTips : [];
        tipsNode.hidden = !tips.length;
        tipsNode.innerHTML = tips.map(tip => `<div class="egm-tuning-tip-row">
          <span>${escapeHtml(tip.text || '')}</span>
          <button type="button" class="menu_button egm-btn-sm" data-action="applyTuningTip" data-tip-patch="${escapeHtml(JSON.stringify(tip.patch || {}))}">${escapeHtml(tip.label || '应用')}</button>
        </div>`).join('');
    }
    const aliasesNode = panel.querySelector('[data-state="logsLearnedAliases"]');
    if (aliasesNode) {
        const aliases = Array.isArray(summary.learnedAliases) ? summary.learnedAliases : [];
        aliasesNode.hidden = !aliases.length;
        aliasesNode.innerHTML = aliases.length
            ? `<div class="egm-hint-text" style="margin:0;">角色已学代称（按角色与首次习得楼层严格隔离，点击 × 可移除）：</div>
               <div class="egm-alias-chip-list">${aliases.map(a => {
                   const scope = a.legacyUnscoped || !a.npcId
                       ? '旧档未归属(已停用)'
                       : `${a.npcId} · #${Number.isInteger(a.floor) ? a.floor : 0}楼`;
                   const cls = a.legacyUnscoped || !a.npcId ? 'egm-alias-chip is-legacy' : 'egm-alias-chip';
                   return `<span class="${cls}" title="${escapeHtml(scope)}">${escapeHtml(scope)} · ${escapeHtml(a.term)} → ${escapeHtml(a.canonical)}<button type="button" class="egm-alias-chip-del" data-action="removeLearnedAlias" data-alias-term="${escapeHtml(a.term)}" data-alias-npc="${escapeHtml(a.npcId || '')}" title="移除此学习代称" aria-label="移除代称 ${escapeHtml(a.term)}">×</button></span>`;
               }).join('')}</div>`
            : '';
    }

    if (!entries.length) {
        showLogList(listNode, chatId, '<div class="egm-empty">当前聊天暂无日志记录。发送对话、预览召回或执行记忆操作后会自动在此显示。</div>');
        return;
    }

    const q = logSearchQuery.trim().toLowerCase();
    const filtered = entries.filter(entry => {
        if (!entry) return false;
        if (logFilter === 'recall' && entry.kind !== 'recall') return false;
        if (logFilter === 'op' && entry.kind !== 'op') return false;
        if (logFilter === 'rated' && !isLogRated(entry)) return false;
        if (logFilter === 'unrated' && (entry.kind !== 'recall' || entry.recallSkipped || isLogRated(entry))) return false;
        if (logFilter === 'low' && !isLogLowRated(entry)) return false;
        if (!q) return true;
        if (entry.stats?.writeAudit?.rows?.length) {
            if (entry.stats.writeAudit.rows.some(row=>matchesWriteRow(row,q))) return true;
            if (/^#\d+$/.test(q)) return entry.floor===Number(q.slice(1));
            if (/^f\d+$/.test(q)) return false;
        }
        const haystack = [
            entry.title,
            entry.summary,
            entry.opType,
            entry.stats?.diagnostics,
            Number.isInteger(entry.floor) && `第 ${entry.floor} 楼 第${entry.floor}楼 #${entry.floor}`,
            entry.speaker,
            ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []),
            entry.queryText,
            ...(Array.isArray(entry.expandedTerms) ? entry.expandedTerms : []),
            entry.aiEval?.diagnosis,
            entry.aiEval?.suggestion,
            ...(Array.isArray(entry.aiEval?.missedCandidates)
                ? entry.aiEval.missedCandidates.flatMap(m => [m.shortId, m.effectiveText, m.reason])
                : []),
            ...(Array.isArray(entry.items)
                ? entry.items.flatMap(it => [it.shortId, it.factId, it.effectiveText, it.npcId, it.episodeTitle])
                : [])
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
    });

    if (!filtered.length) {
        showLogList(listNode, chatId, '<div class="egm-empty">没有符合当前筛选或搜索条件的日志条目。</div>');
        return;
    }

    let renderedRecalls = 0;
    const deferred = new Map();
    const pages = Math.ceil(filtered.length / LOG_PAGE_SIZE);
    logPage = Math.min(Math.max(0, logPage), pages - 1);
    const pager = pages < 2 ? '' : `<div class="egm-log-pager">
        <button type="button" class="menu_button egm-btn-sm" data-action="logPage" data-page="${logPage - 1}" ${logPage ? '' : 'disabled'}>上一页</button>
        <span>${logPage + 1} / ${pages} 页 · 共 ${filtered.length} 条</span>
        <button type="button" class="menu_button egm-btn-sm" data-action="logPage" data-page="${logPage + 1}" ${logPage + 1 >= pages ? 'disabled' : ''}>下一页</button>
    </div>`;
    const html = pager + filtered.slice(logPage * LOG_PAGE_SIZE, (logPage + 1) * LOG_PAGE_SIZE).map(entry => {
        const timeStr = formatLogTime(entry.ts);
        const floorBadge = Number.isInteger(entry.floor) ? `<span class="egm-log-floor">第 ${entry.floor} 楼</span>` : '';

        if (entry.kind !== 'recall') {
            const meta = opTypeMeta(entry.opType);
            let guardHtml = '';
            if (entry.opType === 'consistency_guard' && Array.isArray(entry.stats?.findings) && entry.stats.findings.length) {
                const status = entry.stats.guardStatus || 'pending';
                const kindLabel = k => ({
                    trait_conflict: '外貌冲突',
                    item_conflict: '物品冲突',
                    presence_conflict: '已故现身',
                    secret_leak: '疑似越界'
                }[k] || k);
                const statusBadge = status === 'dismissed'
                    ? '<span class="egm-badge">已忽略</span>'
                    : status === 'armed'
                        ? '<span class="egm-ta-pill is-info">纠偏已就绪</span>'
                        : '<span class="egm-badge">下轮自动校准</span>';
                const rows = entry.stats.findings.map(f => `<div class="egm-guard-finding">
                    <span class="egm-badge ${f.severity === 'high' ? 'is-warn' : ''}">${escapeHtml(kindLabel(f.kind))}</span>
                    <span>${escapeHtml(f.summary || '')}</span>
                    ${f.excerpt ? `<small class="egm-guard-excerpt">「${escapeHtml(f.excerpt)}」</small>` : ''}
                </div>`).join('');
                const floorAttr = Number.isInteger(entry.floor) ? `data-floor="${entry.floor}"` : '';
                const recAttr = entry.stats.guardRecordId ? `data-record-id="${escapeHtml(entry.stats.guardRecordId)}"` : '';
                const logAttr = `data-log-id="${escapeHtml(entry.id)}"`;
                guardHtml = `<div class="egm-guard-card" data-guard-status="${escapeHtml(status)}">
                    <div class="egm-guard-list">${rows}</div>
                    <div class="egm-guard-actions">
                        ${statusBadge}
                        <button type="button" class="menu_button egm-btn-sm" data-action="dismissGuardFinding" ${floorAttr} ${recAttr} ${logAttr} ${status === 'dismissed' ? 'disabled' : ''}>忽略本次</button>
                        <button type="button" class="menu_button egm-btn-sm egm-btn-primary" data-action="armGuardRegenerate" ${floorAttr} ${recAttr} ${logAttr}>带纠偏重生成</button>
                    </div>
                </div>`;
            }
            const isRunning = entry.status === 'running';
            const opStatusBadge = isRunning
                ? '<span class="egm-ta-pill is-running"><i class="egm-live-pulse" aria-hidden="true"></i>进行中</span>'
                : entry.status === 'interrupted'
                    ? '<span class="egm-ta-pill is-warn">已中断</span>'
                    : entry.status === 'stopped'
                        ? '<span class="egm-ta-pill">已停止</span>'
                        : entry.status === 'error'
                            ? '<span class="egm-ta-pill is-warn">异常</span>'
                            : '';
            const elapsedText = !isRunning && Number.isFinite(Number(entry.elapsedMs)) && Number(entry.elapsedMs) >= 100
                ? `${formatSeconds(entry.elapsedMs)} · `
                : '';
            return `<article class="egm-log-card egm-log-op${isRunning ? ' is-running' : ''}" data-log-card="${escapeHtml(entry.id)}"${isRunning ? ' data-op-status="running"' : ''}>
              <div class="egm-log-head">
                <div class="egm-log-head-left">
                  ${opStatusBadge}
                  <span class="egm-ta-pill ${meta.cls}">${egIcon(meta.icon)} ${escapeHtml(meta.label)}</span>
                  ${entry.title && entry.title !== meta.label ? `<strong class="egm-log-title">${escapeHtml(entry.title)}</strong>` : ''}
                  ${entry.title?.includes('第 '+entry.floor+' 楼') ? '' : floorBadge}
                </div>
                <span class="egm-log-time">${escapeHtml(elapsedText + timeStr)}</span>
              </div>
              ${entry.summary && entry.summary !== (entry.title || meta.label) ? `<div class="egm-log-op-summary">${escapeHtml(entry.summary)}</div>` : ''}
              ${guardHtml}
              ${writeLogDetails(entry,deferred)}
              ${entry.stats?.diagnostics ? logStage(entry, 'diagnostic', entry.stats.diagnostics, entry.opType === 'generation_stop' ? '生成诊断' : '接口诊断') : ''}
            </article>`;
        }

        const isSkippedRecall = Boolean(entry.recallSkipped);
        if (!isSkippedRecall) renderedRecalls++;
        const effScore = effectiveLogScore(entry);
        const effVerdict = effectiveLogVerdict(entry);
        const isLow = isLogLowRated(entry);
        const defaultOpenDetails = (!isSkippedRecall && renderedRecalls === 1) || isLow || entry.deliveryStatus === 'failed';
        const detailsOpen = logDetailOpenState.has(entry.id) ? Boolean(logDetailOpenState.get(entry.id)) : defaultOpenDetails;
        const legacy = entry.traceVersion !== 2;
        const speakerLabel = entry.isSceneMode
            ? `群像：${(entry.sceneNpcs || []).join('、') || '自动'}`
            : (entry.speaker || '未指定角色');

        const ratingBadgeHtml = effScore > 0
            ? `<span class="egm-ta-pill egm-log-rating ${effScore >= 4 ? 'is-ok' : (effScore <= 2 ? 'is-warn' : 'is-info')}">${egIcon('star')}${effScore}/5</span>`
            : (effVerdict === 'good'
                ? '<span class="egm-ta-pill is-ok">准确</span>'
                : (effVerdict === 'bad' ? '<span class="egm-ta-pill is-warn">待改进</span>' : ''));
        const reunionBadgeHtml = Array.isArray(entry.reunionAnchors) && entry.reunionAnchors.length
            ? `<span class="egm-ta-pill is-accent" title="${escapeHtml(entry.reunionAnchors.map(a => a.line || '').join(' / '))}">重逢锚定</span>`
            : '';
        const guardCalBadgeHtml = entry.guardCalibration?.lines?.length
            ? `<span class="egm-ta-pill is-info" title="${escapeHtml(entry.guardCalibration.lines.join('\n'))}">状态校准</span>`
            : '';
        const recallPillHtml = isSkippedRecall
            ? `<span class="egm-ta-pill is-info">${egIcon('clock')} 首轮免召回</span>`
            : `<span class="egm-recall-icon" title="记忆召回">${egIcon('compass')}</span>`;
        const metricsHtml = isSkippedRecall
            ? `<span>待回复后补建开场</span><span class="egm-log-time">${escapeHtml(timeStr)}</span>`
            : `<span>召回 ${entry.recalledCount || 0} 条</span>
                <span>预算选入 ${entry.emittedCount || 0} 条</span>
                <span>${formatSeconds(entry.elapsedMs ?? 0)}</span>
                <span class="egm-log-time">${escapeHtml(timeStr)}</span>`;

        // Only build full traces for open cards. Search, counts, export
        // and rating still use the entire underlying log.
        const defer = !detailsOpen && typeof listNode.insertAdjacentHTML === 'function';
        if (defer) deferred.set(String(entry.id), entry);
        return `<article class="egm-log-card egm-log-recall ${isLow ? 'is-low-rated' : ''}" data-log-card="${escapeHtml(entry.id)}">
          <details class="egm-log-details" data-log-details="${escapeHtml(entry.id)}" ${detailsOpen ? 'open' : ''}>
            <summary>
              <span class="egm-log-head">
                <span class="egm-log-head-left">
                  ${recallPillHtml}
                  <strong class="egm-log-title">${escapeHtml(speakerLabel)}</strong>
                  ${floorBadge}
                  ${reunionBadgeHtml}
                  ${guardCalBadgeHtml}
                  ${ratingBadgeHtml}
                </span>
                ${deliveryBadge(legacy ? 'legacy' : entry.deliveryStatus)}
                ${egIcon('down')}
              </span>
              <span class="egm-log-metrics">
                ${metricsHtml}
              </span>
              ${legacy || entry.traceReduced ? `<span class="egm-log-note">${legacy ? '旧版日志' : '精简存档'}仅保留预览，内容可能被截断。</span>` : ''}
            </summary>
            ${defer ? '' : renderLogBody(entry, judgeBusy)}
          </details>
        </article>`;
    }).join('') + pager;
    showLogList(listNode, chatId, html, deferred, judgeBusy);
}

function isPanelInputProtected(panel, slice) {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (!activeEl || !panel?.contains?.(activeEl)) return false;
    const isTextControl = typeof activeEl.matches === 'function' && activeEl.matches('input, textarea, [contenteditable="true"]');
    if (!isTextControl) return false;
    if (imeComposing) return true;
    if (slice && slice !== 'all') {
        if (visibleEditor?.box?.contains?.(activeEl)) return true;
        if (typeof activeEl.closest === 'function' && activeEl.closest('[data-wb="npcProfileCard"], [data-wb="addFactDrawer"], [data-state="relationEditor"], [data-state="commitmentEditor"]')) {
            return true;
        }
    }
    return false;
}

function syncPanelConfigFields(panel, state, ta, s) {
    const syncField = (name, value, isCheckbox = false) => {
        const nodes = panel.querySelectorAll(`[data-config-field="${name}"]`);
        if (!nodes.length) return;
        nodes.forEach(el => {
            if (document.activeElement === el) return;
            if (isCheckbox) el.checked = Boolean(value);
            else el.value = String(value ?? '');
        });
    };
    const speakerMode = s.speakerMode || 'follow';
    syncField('speakerMode', speakerMode);
    syncField('activeSpeaker', s.activeSpeaker || '');
    const activeSpeakerField = panel.querySelector('[data-config="activeSpeaker"]');
    if (activeSpeakerField) activeSpeakerField.hidden = speakerMode !== 'manual';
    syncField('isolationMode', s.isolationMode || 'strict');
    syncField('recentWindowSize', Number(s.recentWindowSize) || 16);
    const limitRange = panel.querySelector('[data-state="topKRange"]');
    if (!limitRange || document.activeElement !== limitRange) {
        syncField('topK', Number(s.topK) || 8);
        if (limitRange) {
            limitRange.value = panel.querySelector('[data-config-field="topK"]')?.value || String(s.topK || 8);
            limitRange.setAttribute('aria-valuetext', limitRange.value + ' 条');
        }
    }
    syncField('vectorWaitMode',s.vectorWaitMode || 'auto');
    syncField('vectorTimeoutMs', msToSecondsInput(s.vectorTimeoutMs, 3000));
    const waitInput=panel.querySelector('[data-config-field="vectorTimeoutMs"]');
    if (waitInput) waitInput.disabled=s.vectorWaitMode==='fast';
    const policyNote=panel.querySelector('[data-state="vectorPolicy"]');
    if (policyNote) policyNote.textContent=vectorPolicyNote(s,state);
    const regexNote=panel.querySelector('[data-state="regexHealth"]');
    if (regexNote) regexNote.textContent=regexHealthText(state.displayRegex);
    const repairButton=panel.querySelector('[data-action="repairRegex"]');
    if (repairButton) repairButton.hidden=!(['missing','disabled','old'].includes(state.displayRegex?.state) ||
        (state.displayRegex?.active && state.displayRegex?.state==='ok'));
    syncField('maxPromptChars', Number(s.maxPromptChars) || 3200);
    const rawSyncBatch = Number(s.backfillBatchTokens);
    const syncBatchVal = Number.isFinite(rawSyncBatch) && rawSyncBatch > 0
        ? Math.min(200000, Math.max(1500, Math.round(rawSyncBatch)))
        : 0;
    syncField('backfillBatchTokens', syncBatchVal);
    const batchLabelEl = panel.querySelector('[data-state="backfillBatchLabel"]');
    if (batchLabelEl) {
        const faultText = s.skipRefusedSources ? '拒答自动跳过' : '遇截断/超时自动二分拆批';
        batchLabelEl.textContent = `${syncBatchVal > 0 ? `手动 ${syncBatchVal} tokens` : '自动（大模型最高 100k）'} · ${faultText}`;
    }
    syncField('maskAbsentHistory', s.maskAbsentHistory !== false, true);
    syncField('mergeAbsentPlaceholders', s.mergeAbsentPlaceholders !== false, true);
    syncField('hideUnresolvedLedger', Boolean(s.hideUnresolvedLedger), true);
    const linkedFollowups = s.enabled !== false && ta?.patched === true;
    const legacyOption = panel.querySelector('[data-state="legacyLedgerOption"]');
    if (legacyOption) legacyOption.hidden = linkedFollowups;
    const owner = panel.querySelector('[data-state="followupOwner"]');
    if (owner) {
        owner.hidden = !linkedFollowups;
        const notes = [];
        if (!ta?.modules?.haroFollowups) notes.push('已隐藏旧未决提醒。请将 P31 之前的预设更新至 P33，停止旧未决事项整理。');
        else {
            notes.push('约定与伏笔由哈啰统一管理。');
            notes.push(ta.modules.followupReview ? '三红大总结会同时查漏。' : '升级至 P33 可启用大总结查漏。');
            if (s.autoCommitments === false) notes.push('自动跟进约定已关闭，约定不会自动记录和提醒。');
            const check = ta.followupImport;
            if (check) notes.push(`旧事项 ${check.total} 条，补入 ${check.applied} 条，已有或已结清 ${check.duplicates} 条，未确认 ${check.total - check.applied - check.duplicates} 条。原书保留。`);
        }
        owner.textContent = notes.join(' ');
    }
    syncField('transamWindowOwner', s.transamWindowOwner || 'auto');
    syncField('analysisAccess', s.analysisAccess || 'public');
    syncField('transamArchivePolicy', s.transamArchivePolicy || 'compatible');
    syncField('coexistApiRefine', s.coexistApiRefine !== false, true);
    const coexistRefineRow = panel.querySelector('[data-state="coexistRefineOption"]');
    if (coexistRefineRow) coexistRefineRow.hidden = s.transamArchivePolicy !== 'coexist';
    const taPills = panel.querySelector('[data-state="transamPills"]');
    if (taPills) taPills.innerHTML = renderTransamPillsHtml(ta, s);
    const taTierBadge = panel.querySelector('[data-state="transamTierBadge"]');
    if (taTierBadge) {
        taTierBadge.hidden = !ta?.activeTier;
        if (ta?.activeTier) {
            taTierBadge.textContent = `${ta.activeTier}${ta.presetVersion ? ` · v${ta.presetVersion}` : ''}`;
            if (ta.tierColor) {
                taTierBadge.style.borderColor = ta.tierColor;
                taTierBadge.style.color = ta.tierColor;
            }
        }
    }
    renderTransamProgress(panel, 'transamProgress', ta?.report);
    syncHistoryControls(panel, ta, s);
    syncBackfillPreview(panel, state);
    panel.querySelectorAll('[data-state="importTransamSubApi"]').forEach(button => {
        const sec = button.closest('[data-api]');
        const isRerankProtocol = sec?.dataset?.api === 'rerank' && sec.querySelector('[data-field="mode"]')?.value === 'rerank-api';
        button.hidden = !state.transamSubApi || isRerankProtocol;
    });
    syncField('autoCommitments', s.autoCommitments !== false, true);
    syncField('consistencyGuard', s.consistencyGuard !== false, true);
    syncField('commitmentCooldown', s.commitmentCooldown ?? 5);
    const delay = panel.querySelector('[data-state="commitmentDelay"]');
    if (delay) delay.hidden = s.autoCommitments === false;
    const nc = s.nativeChronicle && typeof s.nativeChronicle === 'object' ? s.nativeChronicle : {};
    const ncEnabled = nc.enabled !== false;
    syncField('ncEnabled', ncEnabled, true);
    syncField('ncWriteMode', nc.writeMode === 'relay' ? 'relay' : 'combined');
    syncField('ncKeepRecentRawFloors', Number.isFinite(Number(nc.keepRecentRawFloors)) ? Number(nc.keepRecentRawFloors) : 5);
    syncField('ncRecallMaxCount', Number.isFinite(Number(nc.recallMaxCount)) ? Number(nc.recallMaxCount) : 6);
    syncField('ncRecallMaxChars', Number.isFinite(Number(nc.recallMaxChars)) ? Number(nc.recallMaxChars) : 16000);
    syncField('ncTargetMinChars', Number.isFinite(Number(nc.targetMinChars)) ? Number(nc.targetMinChars) : 500);
    syncField('ncAutoRetryMissing', nc.autoRetryMissing !== false, true);
    for (const key of ['ncWriteMode', 'ncKeepRecentRawFloors', 'ncRecallMaxCount', 'ncRecallMaxChars', 'ncTargetMinChars', 'ncAutoRetryMissing']) {
        const row = panel.querySelector(`[data-config="${key}"]`);
        if (row) row.hidden = !ncEnabled;
    }
    panel.querySelectorAll('.egm-stepper').forEach(syncConfigStepper);
    syncField('autoJudgeRecall', Boolean(s.autoJudgeRecall), true);
    syncField('autoJudgeMode', s.autoJudgeMode === 'smart' ? 'smart' : 'always');
    syncField('autoApplyJudgeFeedback', s.autoApplyJudgeFeedback !== false, true);
    const taConflictAlert = panel.querySelector('[data-state="transamConflictAlert"]');
    const blockingCount = Array.isArray(ta?.blockingHiddenFloors) ? ta.blockingHiddenFloors.length : 0;
    if (taConflictAlert) {
        taConflictAlert.hidden = !(ta?.detected && blockingCount > 0);
        if (ta?.detected && blockingCount > 0) {
            taConflictAlert.textContent = ta.patched
                ? `ℹ️ 有 ${blockingCount} 个历史哈罗小幽灵楼层：当前已使用补丁版三红预设，大总结会自动纳入并接管隐藏归属，也可点下方按钮手动提前释放。`
                : `⚠️ 有 ${blockingCount} 个由哈罗隐藏的小幽灵楼层，可能被原版三红大总结跳过，建议点击下方「一键释放阻塞楼层」。`;
        }
    }
    const ovReleaseBtn = panel.querySelector('[data-tabpanel="overview"] [data-action="releaseBlockingFloors"]');
    if (ovReleaseBtn) ovReleaseBtn.hidden = !(ta?.detected && blockingCount > 0);
    panel.querySelectorAll('[data-action="releaseBlockingFloors"]').forEach(btn => {
        btn.disabled = !state.hasChat || Boolean(state.running);
    });
    panel.querySelectorAll('[data-state="transamReport"]').forEach(el => {
        el.hidden = !ta?.report;
        el.textContent = ta?.report ? JSON.stringify(ta.report, null, 2) : '';
    });
    panel.querySelectorAll('[data-state="transamRawWrap"]').forEach(el => {
        el.hidden = !ta?.report;
    });
    const rep = ta?.report;
    const isCoexist = s.transamArchivePolicy === 'coexist';
    const allCovered = transamFullyCovered(rep);
    const coexistReady = Boolean(isCoexist && rep && Number(rep.units) > 0 && transamCoexistReady(rep));
    const coexistPendingBackdrops = isCoexist && s.coexistApiRefine !== false && hasUsableCoexistAnalysisApi(s)
        ? (Number(rep?.coexistBackdrops?.pending) || 0)
        : 0;
    const coexistBackdropOnly = Boolean(coexistReady && coexistPendingBackdrops > 0);
    const syncDisabled = !state.hasChat || !ta?.book || Boolean(state.running) || Boolean(ta?.busy) || Boolean(ta?.coexistRunning) || (coexistBackdropOnly ? analysisApiDirty() : graphApiDirty());
    const repGaps = Array.isArray(rep?.gapFloors) ? rep.gapFloors : [];
    const repFilteredSet = new Set(Array.isArray(rep?.filteredFloors) ? rep.filteredFloors : []);
    const repActionableGaps = repGaps.filter(fl => !repFilteredSet.has(fl));
    const repUnbuiltActionable = transamUnbuiltActionable(rep);
    const syncLabel = ta?.coexistRunning
        ? '精细宏观底稿生成中…'
        : (coexistReady
            ? (coexistPendingBackdrops > 0
                ? `生成 ${coexistPendingBackdrops} 条精细宏观底稿`
                : '✓ 协同共存就绪（保留大总结）')
            : (isCoexist && repUnbuiltActionable.length > 0
                ? `补齐 ${repUnbuiltActionable.length} 个未建图楼层`
                : (allCovered
                    ? (rep.noFactsUnits ? '✓ 已核验，无需同步' : '✓ 实时图谱已全覆盖（无需同步）')
                    : (repActionableGaps.length > 0
                        ? `补齐 ${repActionableGaps.length} 个缺口楼层`
                        : (repFilteredSet.size > 0 && !rep?.stale && !rep?.partial
                            ? `规则跳过 ${repFilteredSet.size} 楼（核对筛选）`
                            : '补齐缺口 / 同步三红')))));
    panel.querySelectorAll('[data-action="syncTransam"]').forEach(btn => {
        btn.disabled = syncDisabled;
        if (!btn.closest('.egm-bridge-banner')) {
            btn.textContent = syncLabel;
        }
    });
    const showAcceptGaps = isCoexist
        ? Boolean(rep && !coexistReady && repUnbuiltActionable.length > 0)
        : Boolean(rep && !allCovered && (repActionableGaps.length > 0 || rep.partial > 0 || rep.pending > 0));
    panel.querySelectorAll('[data-action="acceptTransamGaps"]').forEach(btn => {
        btn.hidden = !showAcceptGaps;
        btn.disabled = !state.hasChat || !ta?.book || Boolean(state.running) || Boolean(ta?.busy);
    });
    panel.querySelectorAll('[data-action="inspectTransam"]').forEach(btn => {
        btn.disabled = !state.hasChat || Boolean(state.running);
    });
    panel.querySelectorAll('[data-action="auditMemory"]').forEach(btn => {
        btn.disabled = !state.hasChat;
    });
    syncField('autoHideCoveredFloors', s.autoHideCoveredFloors !== false, true);
    syncField('showHaroFab', s.showHaroFab !== false, true);
    syncField('autoHideFabWithTransam', s.autoHideFabWithTransam !== false, true);
    syncField('skipRefusedSources', Boolean(s.skipRefusedSources), true);
    syncField('realtimeBuildMode', ['hybrid', 'background', 'inline'].includes(s.realtimeBuildMode) ? s.realtimeBuildMode : 'hybrid');
    syncField('includeTags', s.includeTags || '');
    syncField('includeRegex', s.includeRegex || '');
    syncField('excludeTags', s.excludeTags || '');
    syncField('excludeRegex', s.excludeRegex || '');
    for (const k of ['queryExpansion', 'mmr', 'strength', 'salience', 'episodes', 'episodeHeaders', 'theoryOfMind', 'reunionAnchor']) {
        syncField(`recallV2.${k}`, s.recallV2?.[k] !== false, true);
    }
    syncField('recallV2.rrfFusion', s.recallV2?.rrfFusion === true, true);
    syncField('llmRerank', s.llmRerank === true, true);
    syncField('llmRerankMinScore', String(Number(s.llmRerankMinScore) || 1.5));
    syncField('llmRerankSmart', s.llmRerankSmart !== false, true);
    syncField('llmRerankTimeoutMs', msToSecondsInput(s.llmRerankTimeoutMs, 5000));
    for (const key of ['llmRerankSmart', 'llmRerankTimeoutMs', 'llmRerankMinScore']) {
        const row = panel.querySelector(`[data-config="${key}"]`);
        if (row) row.hidden = s.llmRerank !== true;
    }
}

function syncPanelApiCards(panel, state) {
    for (const kind of apiKinds) {
        const status = panel.querySelector(`[data-api="${kind}"] [data-state="keyStatus"]`);
        if(status) status.textContent = state.keyStatus?.[kind] || '';
        const legacy = panel.querySelector(`[data-api="${kind}"] [data-state="legacyVault"]`);
        if (legacy) legacy.hidden = !state[kind+'Api']?.vault;
        const apiCfg = state[kind+'Api'];
        const section = panel.querySelector(`[data-api="${kind}"]`);
        const defaultMode = kind === 'vector' ? 'disabled' : (kind === 'analysis' ? 'inherit' : (kind === 'rerank' ? 'rerank-api' : 'tavern'));
        const mode = apiCfg?.mode || defaultMode;
        if (section) {
            const expanded = Boolean(apiExpandedState[kind] || apiDirty[kind]);
            setApiCardExpanded(section, expanded);
            const briefNode = section.querySelector('[data-state="apiBrief"]');
            if (briefNode) briefNode.textContent = apiBriefText(kind, apiCfg, state);
            const cntNode = section.querySelector('[data-state="apiProfileCount"]');
            if (cntNode) {
                const count = (state.providerProfiles || []).filter(p => p.kind === kind).length;
                cntNode.textContent = count ? `已存 ${count} 个` : '暂无';
            }
            const pillNode = section.querySelector('[data-state="apiPill"]');
            if (pillNode) {
                const ok = mode !== 'disabled' && (kind === 'rerank'
                    ? Boolean(String(apiCfg?.model || '').trim() && String(apiCfg?.baseUrl || '').trim())
                    : (mode !== 'openai-compatible' || Boolean(apiCfg?.model || apiCfg?.baseUrl)));
                pillNode.textContent = apiDirty[kind] ? '未保存' : (mode === 'disabled' ? '已关闭' : (ok ? '就绪' : '待配'));
                pillNode.className = `egm-ta-pill ${apiDirty[kind] ? 'is-warn' : (ok ? 'is-ok' : '')}`;
            }
        }
        if (!section) continue;
        if (apiDirty[kind]) {
            if (kind === 'analysis' && section.querySelector('[data-field="mode"]')?.value === 'inherit') updateApiVisibility(section);
            continue;
        }
        const modeEl = section.querySelector('[data-field="mode"]');
        if (modeEl && document.activeElement !== modeEl && modeEl.value !== mode) modeEl.value = mode;
        for (const key of ['baseUrl', 'model']) {
            const input = section.querySelector(`[data-field="${key}"]`);
            const value = String(apiCfg?.[key] ?? '');
            if (input && document.activeElement !== input && input.value !== value) input.value = value;
        }
        const rememberBox = section.querySelector('[data-field="rememberDirect"]');
        if (rememberBox && document.activeElement !== rememberBox) rememberBox.checked = rememberDirectChecked(apiCfg || {});
        const fmtSelect = section.querySelector('[data-field="apiFormat"]');
        if (fmtSelect && document.activeElement !== fmtSelect) {
            const nextFmt = ['auto', 'openai', 'google'].includes(apiCfg?.apiFormat) ? apiCfg.apiFormat : 'auto';
            if (fmtSelect.value !== nextFmt) fmtSelect.value = nextFmt;
        }
        if (kind !== 'vector') {
            const profileEl = section.querySelector('[data-field="profileId"]');
            const profileVal = String(apiCfg?.profileId || '');
            if (profileEl && document.activeElement !== profileEl && profileEl.value !== profileVal) profileEl.value = profileVal;
            for (const key of ['customSystemPrefix','maxOutputTokens','thinkingLevel','twinTailMode']) {
                const input = section.querySelector(`[data-field="${key}"]`);
                const value = String(apiCfg?.[key] ?? (key === 'thinkingLevel' ? 'default' : key === 'twinTailMode' ? 'auto' : ''));
                if (input && document.activeElement !== input && input.value !== value) input.value = value;
            }
            const thinking = section.querySelector('[data-field="disableThinking"]');
            if (thinking && document.activeElement !== thinking) thinking.checked = apiCfg?.disableThinking === true;
            const streamBox = section.querySelector('[data-field="stream"]');
            if (streamBox && document.activeElement !== streamBox) streamBox.checked = apiCfg?.stream === true;
            updateApiVisibility(section, apiCfg?.thinkingParam || 'auto');
        } else {
            updateApiVisibility(section);
        }
    }
    syncPromptEditors(panel, state);
}

function syncPanelBackfillControls(panel, state, inspector, coveredFloorCount, pluginHiddenCount) {
    const unhideBtn = panel.querySelector('[data-action="unhidePluginFloors"]');
    if (unhideBtn) unhideBtn.disabled = !state.hasChat || pluginHiddenCount === 0;

    const progressNode = panel.querySelector('[data-state="progress"]');
    if (progressNode) progressNode.textContent = state.progress || (state.running ? '正在提取…' : '可开始提取');
    const track = panel.querySelector('[data-state="progressTrack"]');
    if (track) {
        track.classList.toggle('is-running', Boolean(state.running));
        // These are history trimming markers. Only a gap preview can count missing floors.
        const total = Number(inspector.roleFloor) + 1;
        const share = total > 0 ? Math.min(100, coveredFloorCount * 100 / total) : 0;
        track.style?.setProperty?.('--egm-coverage', share + '%');
        track.title = total > 0 ? `历史裁剪标记 ${coveredFloorCount} / ${total} 楼` : '';
    }

    const skipSummaryNode = panel.querySelector('[data-state="skipSummary"]');
    if (skipSummaryNode) {
        if (!skipSummaryNode.style) skipSummaryNode.style = {};
        const summary = state.skipSummary || inspector.skipSummary || '';
        if (summary) {
            skipSummaryNode.textContent = `跳过提示：${summary}`;
            skipSummaryNode.style.display = '';
        } else {
            skipSummaryNode.textContent = '';
            skipSummaryNode.style.display = 'none';
        }
    }

    const dirty = graphApiDirty();
    const startBtn = panel.querySelector('[data-action="start"]');
    const stopBtn = panel.querySelector('[data-action="stop"]');
    if (startBtn) {
        startBtn.hidden = Boolean(state.running);
        startBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;
    }
    if (stopBtn) {
        stopBtn.hidden = !state.running;
        stopBtn.disabled = !state.running;
    }

    const reindexBar = panel.querySelector('[data-state="reindexBar"]');
    const vectorEnabled = (state.vectorApi?.mode || 'disabled') !== 'disabled';
    if (reindexBar) reindexBar.hidden = !vectorEnabled;
    const vectorHint = reindexBar?.querySelector('[data-state="reindexHint"]');
    if (vectorHint) vectorHint.textContent = state.vectorMismatchCount
        ? `${state.vectorMismatchCount} 条记忆的向量维度不匹配，暂用词法检索。请补齐向量。`
        : '可为历史记忆和失真传闻补齐向量';
    const reindexBtn = panel.querySelector('[data-action="reindex"]');
    if (reindexBtn) reindexBtn.disabled = !state.hasChat || Boolean(state.running) || dirty;

    const legacyBar = panel.querySelector('[data-state="legacyBar"]');
    if (legacyBar) {
        const legacyCount = Number(inspector.legacyVectorCount) || 0;
        legacyBar.hidden = legacyCount <= 0;
        const legacyText = legacyBar.querySelector('[data-state="legacyText"]');
        if (legacyText) {
            const probeLabel = formatProbeStatus(inspector.probeStatus);
            const probeStatus = probeLabel ? `（探针状态：${probeLabel}）` : '';
            legacyText.textContent = `共 ${legacyCount} 条未绑定空间向量${probeStatus}`;
        }
    }
}

export function refreshMemoryPanel(slice = 'all') {
    const panel = root();
    if (panel && actions?.getState) refreshPanel(panel, actions.getState(), slice);
}

function refreshPanel(panel, state, slice = 'all') {
    const inspector = state.inspector || {};
    renderSnapshotReview(panel,state);
    const upgradeCopyBtn=panel.querySelector('[data-action="exportUpgradeCopy"]');
    if (upgradeCopyBtn) upgradeCopyBtn.hidden=!inspector.upgradeCopy;

    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const npcCount = Array.isArray(inspector.npcs) ? inspector.npcs.length : 0;
    const coveredFloorCount = Number(inspector.coveredFloorCount) || 0;
    const pluginHiddenCount = Number(inspector.pluginHiddenCount) || 0;
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    // Persona changes can occur without a chat switch. Drop the private
    // selection, chart, and edit snapshot before exposing another identity.
    const identity = JSON.stringify([inspector.persona?.id, inspector.persona?.name]);
    const changedIdentity = Boolean(panelPersonaKey && identity !== panelPersonaKey);
    const changedChat = Boolean(roleChat && roleChat !== inspector.chatId);
    panelPersonaKey = identity;
    if (changedIdentity || changedChat) {
        choices?.close();
        if (typeof dismissConfirmation === 'function') dismissConfirmation(panel);
    }
    if (changedIdentity) {
        closeRelationEditor();
        closeCommitmentEditor();
        updatePersonaPill(panel, null);
        if (selectedNpcId && (!Array.isArray(inspector.npcs) || !inspector.npcs.some(n => n.id === selectedNpcId))) {
            selectPanelRole(inspector.persona?.id || '');
        }
        renderWorkbench(state);
    }
    // 第二轮#12: 面板已打开时若发生聊天切换，自动隐藏并清空旧聊天的矩阵详情与体检报告 DOM
    if (changedIdentity || (matrixDetailChatId && inspector.chatId !== matrixDetailChatId)) {
        closeMatrixDetail();
    }
    if (changedIdentity || matrixChatId !== (inspector.chatId || '')) {
        const previousSection = matrixChatId === inspector.chatId ? matrixSection : 'knowledge';
        resetMatrixSession(inspector.chatId);
        matrixSection = previousSection;
        // Do not retain the previous conversation's results behind an inactive tab.
        const section = panel.querySelector('[data-tabpanel="matrix"]');
        if (section) section.innerHTML = matrixWorkspaceHtml();
    }
    if (auditReportChatId && inspector.chatId !== auditReportChatId) {
        clearAuditOutputs(panel);
        auditReportChatId = '';
    }

    const ta = inspector.transam;
    panel.dataset.transam = ta?.detected ? 'on' : 'off';
    const uiTheme = resolveUiTheme(state);
    panel.dataset.uiTheme = uiTheme;
    if (typeof syncHostTone === 'function') syncHostTone(panel);
    const activeThemePill = panel.querySelector('[data-state="activeThemePill"]');
    if (activeThemePill) activeThemePill.textContent = themeLabelById(uiTheme);
    panel.querySelectorAll('[data-action="setUiTheme"]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.uiTheme === uiTheme);
        btn.setAttribute('aria-pressed',String(btn.dataset.uiTheme === uiTheme));
    });
    const headerTaBadge = panel.querySelector('[data-state="headerTaBadge"]');
    if (headerTaBadge) {
        headerTaBadge.hidden = !ta?.detected;
        if (ta?.detected) {
            headerTaBadge.textContent = `TRANS-AM ${ta.activeTier || ta.presetVersion || ''}`.trim();
            if (ta.tierColor) {
                headerTaBadge.style.borderColor = ta.tierColor;
                headerTaBadge.style.color = ta.tierColor;
            }
        }
    }
    // Drop deferred traces as soon as the host changes conversations,
    // even with the log page hidden or its search box still focused.
    const changedLogChat = logsRenderedChatId && logsRenderedChatId !== (inspector.chatId || '');
    if (changedLogChat) {
        const list = panel.querySelector('[data-state="logsList"]');
        if (list) {
            logMarkup.delete(list);
            list.innerHTML = '';
        }
        logDetailOpenState.clear();
        logPromptOpenState.clear();
        logsRenderedChatId = '';
        logPage = 0;
    }
    const changedDataChat = Boolean(changedChat || (dataRenderedChatId && dataRenderedChatId !== (inspector.chatId || '')));
    if (changedDataChat) {
        dataDbInventory = null;
        dataSection = 'all';
        dataSearchQuery = '';
        dataFactFilter = 'all';
        dataPageIdx = 0;
        dataRenderedChatId = '';
        chronicleExpandedFloors.clear();
        chronicleEditingFloor = null;
        const dataSearch = panel.querySelector('[data-data="search"]');
        if (dataSearch) dataSearch.value = '';
        const dataCarriers = panel.querySelector('[data-state="dataCarriers"]');
        const dataBody = panel.querySelector('[data-state="dataBody"]');
        if (dataCarriers) dataCarriers.innerHTML = '';
        if (dataBody) dataBody.innerHTML = '';
    }
    if (changedChat) liveBarSignature = '';
    const logs = activeTab === 'logs' ? actions.getLogs?.() : null;
    const logSummarySnap = logs?.summary || actions.getLogSummary?.() || actions.getLogs?.()?.summary || {};
    const ovDot = panel.querySelector('[data-tab-dot="overview"]');
    const isCoexist = state.settings?.transamArchivePolicy === 'coexist';
    const repHasUrgentGap = isCoexist
        ? Boolean((ta?.report?.stale > 0) || transamUnbuiltActionable(ta?.report).length > 0)
        : Boolean((ta?.report?.stale > 0) || (ta?.report?.pending > 0) || (ta?.report?.partial > 0) || ta?.report?.gapFloors?.length);
    if (ovDot) ovDot.hidden = !(ta?.pendingSync || (ta?.detected && !ta?.patched && ta?.blockingHiddenFloors?.length) || repHasUrgentGap || (ta?.report?.graphAudit?.totals?.issues > 0));
    const logsDot = panel.querySelector('[data-tab-dot="logs"]');
    if (logsDot) logsDot.hidden = !((logSummarySnap.unratedRecallCount || 0) > 0 || (inspector.workflow?.liveActivities?.length || 0) > 0);
    const memDot = panel.querySelector('[data-tab-dot="memories"]');
    if (memDot) {
        const hasPendingCand = Array.isArray(inspector.npcs) && inspector.npcs.some(n => {
            if (typeof n.hasAliasCandidates === 'boolean') return n.hasAliasCandidates;
            return Boolean(actions?.inspectNpc?.(n.id)?.aliasCandidates?.length);
        });
        memDot.hidden = !hasPendingCand;
    }
    syncLiveBar(panel, inspector);
    renderBridgeBanner(panel, inspector);

    const chatNode = panel.querySelector('[data-state="chat"]');
    if (chatNode) {
        chatNode.textContent = chatLabel;
        chatNode.title = chatLabel;
    }
    const floorNode = panel.querySelector('[data-state="headerFloor"]');
    if (floorNode) floorNode.textContent = currentFloorLabel(state);
    const countsNode = panel.querySelector('[data-state="counts"]');
    const timelineSuffix = inspector.timeAnchor?.currentLabel ? ` · 时间轴：${inspector.timeAnchor.currentLabel}` : '';
    if (countsNode) countsNode.textContent = `${npcCount} 位角色 · ${factCount} 条记忆 · 历史裁剪标记 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼${timelineSuffix}`;
    const coverageNode = panel.querySelector('[data-state="coverageCounts"]');
    if (coverageNode) coverageNode.textContent = `历史裁剪标记 ${coveredFloorCount} 楼 · 小幽灵隐藏 ${pluginHiddenCount} 楼`;
    const backendSyncNode = panel.querySelector('[data-state="backendSync"]');
    if (backendSyncNode) backendSyncNode.textContent = `酒馆后端同步状态：${formatBackendSyncText(inspector)}`;

    const s = state.settings || {};
    const syncAll = !slice || slice === 'all';
    if (syncAll || slice === 'settings' || slice === 'graph' || slice === 'overview') {
        syncPanelConfigFields(panel, state, ta, s);
    }
    if (syncAll || slice === 'settings') {
        syncPanelApiCards(panel, state);
    }
    if (syncAll || slice === 'backfill' || slice === 'graph' || slice === 'overview') {
        syncPanelBackfillControls(panel, state, inspector, coveredFloorCount, pluginHiddenCount);
    }

    if (syncAll || slice === 'overview' || slice === 'graph') {
        renderOverviewTab(panel, state);
    }
    syncRoleChat(panel, inspector);
    const protectActiveInput = !changedIdentity && !changedChat && isPanelInputProtected(panel, slice);
    if (activeTab === 'memories' && (syncAll || slice === 'memories' || slice === 'graph') && !protectActiveInput) {
        renderWorkbench(state);
    }
    const matrixRevokeBtn = panel.querySelector('[data-action="matrixRevoke"]');
    if (matrixRevokeBtn) matrixRevokeBtn.disabled = Boolean(state.running);
    if (activeTab === 'matrix' && (syncAll || slice === 'matrix' || slice === 'graph')) {
        renderMatrixTab();
    }
    if (activeTab === 'logs' && (syncAll || slice === 'logs' || slice === 'graph' || slice === 'live')) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const editingLogInput = Boolean(activeEl && typeof activeEl.matches === 'function' && activeEl.matches('[data-logs-note], [data-logs="search"]'));
        if ((!editingLogInput && !imeComposing) || changedLogChat) {
            syncExpandedLogDetailsFromDom();
            renderLogsTab(state, logs);
        }
    }
    if (activeTab === 'data' && (syncAll || slice === 'data' || slice === 'graph' || slice === 'settings' || slice === 'logs')) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const editingDataSearch = Boolean(activeEl && typeof activeEl.matches === 'function' && activeEl.matches('[data-data="search"], [data-chronicle-edit]'));
        const editingChronicle = dataSection === 'chronicles' && chronicleEditingFloor !== null;
        if ((!editingDataSearch && !editingChronicle && !imeComposing) || changedDataChat) {
            renderDataTab({ loadInventory: !dataDbInventory });
        }
    }
    choices?.refresh();
    scrollUI?.refresh();
}

export function isOpen() {
    return Boolean(popup && root());
}

export function toggleMemoryCenter(initialTab = 'memories') {
    if (isOpen()) {
        try { popup.completeCancelled(); } catch { releasePanel(); root()?.remove(); popup = null; }
        return false;
    }
    return openMemoryCenter(initialTab);
}

function setFollowupView(panel, opening) {
    const scroller = panel.querySelector('.egm-body');
    const previousTop = followupView?.scrollTop || 0;
    followupView = opening ? {role:selectedNpcId, scrollTop:scroller?.scrollTop || 0} : null;
    renderWorkbench(actions.getState());
    if (scroller) scroller.scrollTop = opening ? 0 : previousTop;
    const target = opening ? 'backFromFollowups' : 'openFollowups';
    panel.querySelector(`[data-action="${target}"]`)?.focus?.({preventScroll:true});
}

export function openMemoryCenter(initialTab = 'memories') {
    if (!actions?.getState) return false;
    activeTab = VALID_TABS.has(initialTab) ? initialTab : 'memories';
    if (popup && root()) {
        switchTab(activeTab, {skipRender:true});
        refreshMemoryPanel();
        if (initialTab === 'followups') setFollowupView(root(), true);
        actions?.onPanelStateChange?.(true);
        return true;
    }
    apiDirty = { summary: false, analysis: false, vector: false, rerank: false };
    promptDrafts.clear();
    pendingMetaSave = null;
    selectedNpcId = '';
    matrixViewMode = 'cards';
    matrixDetailChatId = '';
    auditReportChatId = '';
    npcManageOpen = false;
    profileEditOpen = false;
    addNpcOpen = false;
    addFactOpen = false;
    clearRoleWorkbench();
    logMoreOpen = false;
    quickThemeOpen = false;
    activeHelpTrigger = null;
    for (const kind of apiKinds) apiExpandedState[kind] = false;
    logDetailOpenState.clear();
    logPromptOpenState.clear();
    const snapshot = actions.getState();
    resetMatrixSession(snapshot.inspector?.chatId || '');
    popup = new Popup(panelHtml(snapshot), POPUP_TYPE.DISPLAY, '', {
        large: true,
        allowVerticalScrolling: false,
        onOpen: () => {
            bindPanel();
            actions?.onPanelStateChange?.(true);
        },
        onClose: () => {
            closeHelpPopover();
            releasePanel();
            closeRelationEditor();
            closeCommitmentEditor();
            profileEditors.get(root()?.querySelector('[data-wb="npcProfileCard"]'))?.observer?.disconnect();
            resetMatrixSession('');
            clearRoleWorkbench();
            matrixDetailChatId = '';
            auditReportChatId = '';
            popup = null;
            actions?.onPanelStateChange?.(false);
        }
    });
    popup.show();
    // SillyTavern mounts synchronously but defers onOpen until its animation
    // finishes. Enhance the controls before the first frame in either host.
    bindPanel();
    if (root()) {
        refreshPanel(root(), snapshot);
        if (initialTab === 'followups') setFollowupView(root(), true);
    }
    return true;
}

export function mountMemoryWand(nextActions) {
    actions = nextActions;
    const menu = document.querySelector('#extensionsMenu');
    if (!menu) return false;
    let entry = document.getElementById(MENU_ID);
    if (!entry) {
        entry = document.createElement('div');
        entry.id = MENU_ID;
        entry.className = 'list-group-item flex-container flexGap5';
        entry.tabIndex = 0;
        entry.setAttribute('role', 'button');
        const button = document.createElement('div');
        button.id = 'eg-memory-wand-button';
        button.className = 'fa-fw fa-solid fa-book-open extensionsMenuExtensionButton';
        const label = document.createElement('span');
        label.textContent = '哈罗记忆库';
        const open = () => openMemoryCenter('memories');
        entry.addEventListener('click', event => { event.preventDefault(); open(); });
        entry.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
        entry.append(button, label);
    }
    if (entry.parentElement !== menu) menu.append(entry);
    return true;
}
