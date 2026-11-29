import { Popup, POPUP_TYPE } from '../../../popup.js';

const MENU_ID = 'eg-memory-wand-entry';
const ROOT_ID = 'eg-memory-panel';
let actions = null;
let popup = null;
let apiDirty = false;
let selectedNpcId = '';

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function parseTagList(raw) {
    return String(raw || '')
        .split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean);
}

function sourceTypeLabel(sourceType, sourceNpc) {
    if (sourceType === 'ACTOR') return '亲身经历';
    if (sourceType === 'WITNESS') return '亲眼目击';
    if (sourceType === 'INFERRED') return '线索推测';
    if (sourceType === 'RUMOR_FALSE') return `轻信传言${sourceNpc ? `(${sourceNpc})` : ''}`;
    if (sourceType === 'HEARSAY') return `听闻转述${sourceNpc ? `(${sourceNpc})` : ''}`;
    return sourceType || '已知';
}

function apiFields(kind, title, config = {}) {
    const vector = kind === 'vector';
    const mode = config.mode || (vector ? 'disabled' : 'tavern');
    const profiles = kind === 'summary' ? (actions?.getState?.().profiles || []) : [];
    const rememberSession = config.rememberSession === true;
    return `<section class="egm-api" data-api="${kind}">
      <h3>${title}</h3>
      <label>连接<select class="text_pole" data-field="mode">
        ${vector ? `<option value="disabled" ${mode === 'disabled' ? 'selected' : ''}>关闭</option>` : `<option value="tavern" ${mode === 'tavern' ? 'selected' : ''}>当前酒馆</option><option value="profile" ${mode === 'profile' ? 'selected' : ''}>已保存预设</option>`}
        <option value="openai-compatible" ${mode === 'openai-compatible' ? 'selected' : ''}>OpenAI 兼容接口</option>
      </select></label>
      ${kind === 'summary' ? `<label data-config="profile">预设<select class="text_pole" data-field="profileId"><option value="">选择预设</option>${profiles.map(p => `<option value="${escapeHtml(p.id)}" ${config.profileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select></label>` : ''}
      <div data-config="custom">
        <label>接口地址<input class="text_pole" data-field="baseUrl" type="url" value="${escapeHtml(config.baseUrl)}" placeholder="https://…"></label>
        <label>模型<input class="text_pole" data-field="model" type="text" value="${escapeHtml(config.model)}" placeholder="模型名称"></label>
        <label>API Key<input class="text_pole" data-field="apiKey" type="password" value="" autocomplete="new-password" placeholder="留空则保留此地址的密钥"></label>
        <label class="egm-checkbox-inline"><input type="checkbox" data-field="rememberSession" ${rememberSession ? 'checked' : ''}> 仅当前标签页记住 Key (sessionStorage，关页即焚)</label>
        <p class="egm-hint">推荐优先使用酒馆 Connection Manager 预设把密钥留在服务端</p>
        <label class="egm-clear-key"><input type="checkbox" data-field="clearKey"> 清除此地址已保存的密钥</label>
      </div>
      <div class="egm-actions"><button class="menu_button" type="button" data-action="test" data-kind="${kind}">测试连接</button></div>
      <div class="egm-result" data-api-result="${kind}" aria-live="polite"></div>
    </section>`;
}

function advancedConfigHtml(settings = {}) {
    const speakerMode = settings.speakerMode || 'follow';
    const isolationMode = settings.isolationMode || 'strict';
    const maxPromptChars = Number(settings.maxPromptChars) || 3200;
    const hideUnresolvedLedger = Boolean(settings.hideUnresolvedLedger);
    return `<section class="egm-advanced">
      <div class="egm-advanced-head">
        <h3>认知隔离与归档设置</h3>
        <button class="menu_button" type="button" data-action="saveConfig">保存设置</button>
      </div>
      <div class="egm-advanced-grid">
        <label>视角模式
          <select class="text_pole" data-config-field="speakerMode">
            <option value="follow" ${speakerMode === 'follow' ? 'selected' : ''}>跟随角色卡自动识别群像</option>
            <option value="scene" ${speakerMode === 'scene' ? 'selected' : ''}>强制同台群像 (scene)</option>
            <option value="manual" ${speakerMode === 'manual' ? 'selected' : ''}>手动锁定单角色 (manual)</option>
          </select>
        </label>
        <label>隔离档位
          <select class="text_pole" data-config-field="isolationMode">
            <option value="strict" ${isolationMode === 'strict' ? 'selected' : ''}>严格局部物理遮蔽 (strict)</option>
            <option value="cache_friendly" ${isolationMode === 'cache_friendly' ? 'selected' : ''}>KV-Cache 优先软隔离 (cache_friendly)</option>
          </select>
        </label>
        <label>最大注入字符预算
          <input class="text_pole" type="number" min="400" max="32000" step="100" data-config-field="maxPromptChars" value="${escapeHtml(maxPromptChars)}">
        </label>
        <label class="egm-checkbox-inline egm-advanced-check">
          <input type="checkbox" data-config-field="hideUnresolvedLedger" ${hideUnresolvedLedger ? 'checked' : ''}>
          归档隐藏【当前未决定事项】防剧透
        </label>
      </div>
    </section>`;
}

function legacyVectorBarHtml(inspector = {}) {
    const count = Number(inspector.legacyVectorCount) || 0;
    const probeStatus = inspector.probeStatus ? `（探针状态：${escapeHtml(inspector.probeStatus)}）` : '';
    return `<section class="egm-legacy-bar" data-state="legacyBar" ${count > 0 ? '' : 'hidden'}>
      <div class="egm-legacy-info">
        <strong>旧版 v0.3.0 未绑定向量：</strong>
        <span data-state="legacyText">共 ${count} 条未绑定空间向量${probeStatus}</span>
      </div>
      <div class="egm-actions">
        <button class="menu_button" type="button" data-action="bindLegacyProbe">探针校验认领</button>
        <button class="menu_button" type="button" data-action="bindLegacyForce">强制沿用当前空间</button>
      </div>
    </section>`;
}

function workbenchHtml() {
    return `<details class="egm-workbench">
      <summary>可解释记忆与角色能力工作台</summary>
      <div class="egm-workbench-body">
        <div class="egm-wb-controls">
          <label>选择角色
            <select class="text_pole" data-wb="npcSelect"></select>
          </label>
          <label>角色别名（逗号分隔）
            <input class="text_pole" type="text" data-wb="aliases" placeholder="例如：阿明, 明哥">
          </label>
          <label>角色能力（逗号分隔）
            <input class="text_pole" type="text" data-wb="abilities" placeholder="例如：辨音, 开锁">
          </label>
          <div class="egm-actions egm-wb-meta-actions">
            <button class="menu_button" type="button" data-action="saveNpcMeta">保存角色元数据</button>
          </div>
        </div>
        <div class="egm-memory-list" data-wb="memoryList"></div>
        <div class="egm-wb-footer">
          <button class="menu_button" type="button" data-action="exportCompact">下载紧凑备份 (.json，不含向量)</button>
        </div>
      </div>
    </details>`;
}

function panelHtml(state = {}) {
    const mode = state.mode === 'book' ? 'book' : 'gap';
    const inspector = state.inspector || {};
    const factCount = Number(inspector.factCount ?? state.factCount) || 0;
    const vectorCount = Number(state.vectorCount) || 0;
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    return `<div id="${ROOT_ID}" class="eg-memory-panel">
      <header class="egm-header"><strong>记忆回填与可解释工作台</strong><button class="egm-close" type="button" aria-label="关闭">×</button></header>
      <section class="egm-state"><div><span>当前聊天</span><strong data-state="chat">${escapeHtml(chatLabel)}</strong></div><div><span>进度</span><strong data-state="progress">${escapeHtml(state.progress || '可开始回填')}</strong></div><div><span>图谱</span><strong data-state="counts">${factCount} 条事实 · ${vectorCount} 个向量</strong></div></section>
      <fieldset class="egm-mode"><legend>回填范围</legend>
        <label><input type="radio" name="egm-mode" value="gap" ${mode === 'gap' ? 'checked' : ''}> 世界书优先补缺</label>
        <label><input type="radio" name="egm-mode" value="book" ${mode === 'book' ? 'checked' : ''}> 仅世界书</label>
      </fieldset>
      <div class="egm-actions egm-job-actions">
        <button class="menu_button" data-action="start" type="button" ${!state.hasChat || state.running ? 'disabled' : ''}>开始 / 继续</button>
        <button class="menu_button" data-action="stop" type="button" ${!state.running ? 'disabled' : ''}>停止</button>
        <button class="menu_button" data-action="reindex" type="button" ${!state.hasChat || state.running ? 'disabled' : ''}>为旧记忆补向量</button>
      </div>
      ${legacyVectorBarHtml(inspector)}
      <div class="egm-unsaved" data-state="unsaved" hidden>API 设置有未保存修改；保存后再运行回填或补向量。</div>
      <div class="egm-apis">${apiFields('summary', '总结 API', state.summaryApi)}${apiFields('vector', '向量 API', state.vectorApi)}</div>
      <footer class="egm-footer"><button class="menu_button" data-action="save" type="button">保存 API 设置</button><span data-state="notice" aria-live="polite"></span></footer>
      ${advancedConfigHtml(state.settings)}
      ${workbenchHtml()}
    </div>`;
}

function root() { return popup?.dlg?.querySelector(`#${ROOT_ID}`) || null; }

function setNotice(text, kind = '') {
    const node = root()?.querySelector('[data-state="notice"]');
    if (node) { node.textContent = text || ''; node.dataset.kind = kind; }
}

function draft(kind) {
    const section = root()?.querySelector(`[data-api="${kind}"]`);
    const value = field => section?.querySelector(`[data-field="${field}"]`)?.value || '';
    const config = { mode: value('mode') };
    if (kind === 'summary') config.profileId = value('profileId');
    if (config.mode === 'openai-compatible') {
        config.baseUrl = value('baseUrl').trim();
        config.model = value('model').trim();
        config.rememberSession = Boolean(section.querySelector('[data-field="rememberSession"]')?.checked);
        const key = value('apiKey');
        config.apiKey = key || (section.querySelector('[data-field="clearKey"]')?.checked ? null : undefined);
    }
    return config;
}

function renderWorkbench(state = {}) {
    const panel = root();
    if (!panel) return;
    const npcSelect = panel.querySelector('[data-wb="npcSelect"]');
    const aliasesInput = panel.querySelector('[data-wb="aliases"]');
    const abilitiesInput = panel.querySelector('[data-wb="abilities"]');
    const listNode = panel.querySelector('[data-wb="memoryList"]');
    if (!npcSelect || !listNode) return;

    const inspector = state.inspector || {};
    const npcs = Array.isArray(inspector.npcs) ? inspector.npcs : [];
    if (!npcs.length) {
        selectedNpcId = '';
        npcSelect.innerHTML = '<option value="">暂无已登记角色</option>';
        if (aliasesInput) aliasesInput.value = '';
        if (abilitiesInput) abilitiesInput.value = '';
        listNode.innerHTML = '<div class="egm-empty">当前图谱暂无角色与记忆记录。</div>';
        return;
    }

    if (!selectedNpcId || !npcs.some(n => n.id === selectedNpcId)) {
        const active = inspector.activeSpeaker;
        selectedNpcId = (active && npcs.some(n => n.id === active)) ? active : npcs[0].id;
    }

    npcSelect.innerHTML = npcs
        .map(n => `<option value="${escapeHtml(n.id)}" ${n.id === selectedNpcId ? 'selected' : ''}>${escapeHtml(n.name || n.id)}</option>`)
        .join('');

    const inspected = actions?.inspectNpc?.(selectedNpcId);
    const currentNpc = npcs.find(n => n.id === selectedNpcId) || {};
    const aliases = inspected?.aliases ?? currentNpc.aliases ?? [];
    const abilities = inspected?.abilities ?? currentNpc.abilities ?? [];
    if (aliasesInput && document.activeElement !== aliasesInput) {
        aliasesInput.value = aliases.join(', ');
    }
    if (abilitiesInput && document.activeElement !== abilitiesInput) {
        abilitiesInput.value = abilities.join(', ');
    }

    const items = Array.isArray(inspected?.items) ? inspected.items : [];
    if (!items.length) {
        listNode.innerHTML = '<div class="egm-empty">该角色暂无已登记的主观认知记忆。</div>';
        return;
    }

    listNode.innerHTML = items.map(item => {
        const shortId = item.shortId || item.factId;
        const floorNum = Number(item.messageId ?? 0);
        const srcLabel = sourceTypeLabel(item.sourceType, item.sourceNpc);
        const isDistorted = Boolean(item.distortedContent);
        const displayText = item.distortedContent || item.content || '';
        const conflict = item.conflictRumor;
        return `<article class="egm-memory-card">
          <div class="egm-memory-main">
            <div class="egm-memory-meta">
              <span class="egm-badge">[${escapeHtml(shortId)} · 第 ${floorNum} 楼 · ${escapeHtml(srcLabel)}]</span>
              ${item.isSecret ? '<span class="egm-badge egm-badge-secret" title="秘密事实">🔒 秘密</span>' : ''}
              ${isDistorted ? '<span class="egm-badge egm-badge-distorted">失真传闻</span>' : ''}
            </div>
            <div class="egm-memory-text">${escapeHtml(displayText)}</div>
            ${conflict ? `<div class="egm-conflict-rumor"><span class="egm-badge egm-badge-conflict">冲突传言存疑</span> 来自 ${escapeHtml(conflict.sourceNpc || '他人')}：${escapeHtml(conflict.distortedContent || '')}</div>` : ''}
          </div>
          <div class="egm-memory-actions">
            <button class="menu_button egm-btn-sm" type="button" data-action="revokeFact" data-fact-id="${escapeHtml(item.factId)}">忘却此条</button>
            <button class="menu_button egm-btn-sm egm-btn-danger" type="button" data-action="deleteFact" data-fact-id="${escapeHtml(item.factId)}">全图删事实</button>
          </div>
        </article>`;
    }).join('');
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

async function handleClick(event) {
    const button = event.target.closest('[data-action], .egm-close');
    if (!button) return;
    if (button.matches('.egm-close')) { popup?.complete(0); return; }
    const action = button.dataset.action;
    try {
        if ((action === 'start' || action === 'reindex') && apiDirty) { setNotice('请先保存 API 修改，回填任务使用已保存的连接。', 'error'); return; }
        if (action === 'start') await actions.start(root().querySelector('[name="egm-mode"]:checked').value);
        else if (action === 'stop') await actions.stop();
        else if (action === 'reindex') await actions.reindex();
        else if (action === 'save') {
            button.disabled = true;
            button.textContent = '保存中…';
            try {
                await actions.saveApis({ summary: draft('summary'), vector: draft('vector') });
                apiDirty = false;
                root()?.querySelectorAll('[data-field="apiKey"]').forEach(input => { input.value = ''; });
                root()?.querySelectorAll('[data-field="clearKey"]').forEach(input => { input.checked = false; });
                root()?.querySelector('[data-state="unsaved"]')?.setAttribute('hidden', '');
                setNotice('设置已保存；密钥不在面板中回显。', 'ok');
            } finally {
                if (button.isConnected) { button.disabled = false; button.textContent = '保存 API 设置'; }
            }
        } else if (action === 'test') {
            const kind = button.dataset.kind;
            const resultNode = root()?.querySelector(`[data-api-result="${kind}"]`);
            button.disabled = true;
            button.textContent = '测试中…';
            if (resultNode) resultNode.textContent = '';
            try {
                const result = await actions.testApi(kind, draft(kind));
                if (resultNode?.isConnected) resultNode.textContent = typeof result === 'string' ? result : (result?.message || '连接成功');
            } catch (error) {
                if (resultNode?.isConnected) resultNode.textContent = error?.message || String(error);
            } finally {
                if (button.isConnected) { button.disabled = false; button.textContent = '测试连接'; updateApiVisibility(button.closest('.egm-api')); }
            }
        } else if (action === 'saveConfig') {
            const panel = root();
            const speakerMode = panel?.querySelector('[data-config-field="speakerMode"]')?.value || 'follow';
            const isolationMode = panel?.querySelector('[data-config-field="isolationMode"]')?.value || 'strict';
            const maxPromptChars = Math.max(400, Number(panel?.querySelector('[data-config-field="maxPromptChars"]')?.value) || 3200);
            const hideUnresolvedLedger = Boolean(panel?.querySelector('[data-config-field="hideUnresolvedLedger"]')?.checked);
            if (!actions?.saveConfig) throw new Error('当前版本暂不支持保存高级设置');
            await actions.saveConfig({ speakerMode, isolationMode, maxPromptChars, hideUnresolvedLedger });
            setNotice('认知隔离与归档设置已保存。', 'ok');
        } else if (action === 'bindLegacyProbe' || action === 'bindLegacyForce') {
            if (!actions?.bindLegacyVectors) throw new Error('当前版本暂不支持旧向量认领');
            const force = action === 'bindLegacyForce';
            button.disabled = true;
            try {
                const res = await actions.bindLegacyVectors({ force });
                const kind = res?.noticeKind || (res?.ok ? 'ok' : (res?.status === 'mismatch' ? 'warn' : (res?.status === 'error' ? 'error' : 'muted')));
                setNotice(res?.message || (force ? '已强制沿用当前向量空间。' : '已完成旧向量探针校验。'), kind);
            } finally {
                if (button.isConnected) button.disabled = false;
            }
        } else if (action === 'saveNpcMeta') {
            if (!selectedNpcId) throw new Error('请先选择一个角色');
            if (!actions?.saveNpcMeta) throw new Error('当前版本暂不支持保存角色元数据');
            const panel = root();
            const aliases = parseTagList(panel?.querySelector('[data-wb="aliases"]')?.value);
            const abilities = parseTagList(panel?.querySelector('[data-wb="abilities"]')?.value);
            await actions.saveNpcMeta(selectedNpcId, { aliases, abilities });
            setNotice(`已保存角色「${selectedNpcId}」的别名与能力。`, 'ok');
        } else if (action === 'revokeFact') {
            const factId = button.dataset.factId;
            if (!selectedNpcId || !factId || !actions?.revokeNpcFact) return;
            await actions.revokeNpcFact(selectedNpcId, factId);
            setNotice(`已让「${selectedNpcId}」忘却该条记忆。`, 'ok');
        } else if (action === 'deleteFact') {
            const factId = button.dataset.factId;
            if (!factId || !actions?.deleteFact) return;
            await actions.deleteFact(factId);
            setNotice('已从全图删除该条事实。', 'ok');
        } else if (action === 'exportCompact') {
            if (!actions?.exportGraphFile) throw new Error('当前版本暂不支持导出紧凑备份');
            const res = await actions.exportGraphFile({ includeEmbeddings: false });
            if (!res?.json) throw new Error('导出结果为空');
            triggerJsonDownload(res.filename, res.json);
            setNotice(`已导出紧凑备份：${res.filename || 'epistemic-graph-backup.json'}`, 'ok');
        }
    } catch (error) {
        setNotice(error?.message || String(error), 'error');
    }
    refreshMemoryPanel();
}

function bindPanel() {
    const panel = root();
    if (!panel) return;
    panel.addEventListener('click', handleClick);
    panel.addEventListener('change', event => {
        if (event.target.matches('[data-wb="npcSelect"]')) {
            selectedNpcId = event.target.value;
            const aliasesInput = panel.querySelector('[data-wb="aliases"]');
            const abilitiesInput = panel.querySelector('[data-wb="abilities"]');
            if (aliasesInput) aliasesInput.blur();
            if (abilitiesInput) abilitiesInput.blur();
            renderWorkbench(actions?.getState?.());
            return;
        }
        const api = event.target.closest('.egm-api');
        if (api) { apiDirty = true; updateApiVisibility(api); api.querySelector('[data-api-result]').textContent = ''; }
        if (apiDirty) panel.querySelector('[data-state="unsaved"]').hidden = false;
    });
    panel.addEventListener('input', event => {
        if (!event.target.closest('.egm-api')) return;
        apiDirty = true;
        event.target.closest('.egm-api').querySelector('[data-api-result]').textContent = '';
        panel.querySelector('[data-state="unsaved"]').hidden = false;
    });
    panel.querySelectorAll('.egm-api').forEach(updateApiVisibility);
}

function updateApiVisibility(section) {
    const mode = section.querySelector('[data-field="mode"]')?.value;
    const custom = section.querySelector('[data-config="custom"]');
    const profile = section.querySelector('[data-config="profile"]');
    if (custom) custom.hidden = mode !== 'openai-compatible';
    if (profile) profile.hidden = mode !== 'profile';
    const test = section.querySelector('[data-action="test"]');
    if (test) test.disabled = mode === 'disabled';
}

export function refreshMemoryPanel() {
    const panel = root();
    if (!panel || !actions?.getState) return;
    const state = actions.getState();
    const inspector = state.inspector || {};
    const chatLabel = inspector.chatId || state.chatName || (state.hasChat ? '当前聊天' : '未打开聊天');
    panel.querySelector('[data-state="chat"]').textContent = chatLabel;
    panel.querySelector('[data-state="progress"]').textContent = state.progress || (state.running ? '正在运行…' : '可开始回填');
    const counts = panel.querySelector('[data-state="counts"]');
    if (counts) {
        const factCount = Number(inspector.factCount ?? state.factCount) || 0;
        const vectorCount = Number(state.vectorCount) || 0;
        counts.textContent = `${factCount} 条事实 · ${vectorCount} 个向量`;
    }
    panel.querySelector('[data-state="unsaved"]').hidden = !apiDirty;
    panel.querySelector('[data-action="start"]').disabled = !state.hasChat || state.running || apiDirty;
    panel.querySelector('[data-action="stop"]').disabled = !state.running;
    panel.querySelector('[data-action="reindex"]').disabled = !state.hasChat || state.running || apiDirty;

    const legacyBar = panel.querySelector('[data-state="legacyBar"]');
    if (legacyBar) {
        const legacyCount = Number(inspector.legacyVectorCount) || 0;
        legacyBar.hidden = legacyCount <= 0;
        const legacyText = legacyBar.querySelector('[data-state="legacyText"]');
        if (legacyText) {
            const probeStatus = inspector.probeStatus ? `（探针状态：${inspector.probeStatus}）` : '';
            legacyText.textContent = `共 ${legacyCount} 条未绑定空间向量${probeStatus}`;
        }
    }

    renderWorkbench(state);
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
        label.textContent = '记忆回填';
        const open = () => {
            apiDirty = false;
            selectedNpcId = '';
            popup = new Popup(panelHtml(actions.getState()), POPUP_TYPE.DISPLAY, '', {
                large: true,
                allowVerticalScrolling: true,
                onOpen: bindPanel,
                onClose: () => { popup = null; },
            });
            popup.show();
            refreshMemoryPanel();
            return true;
        };
        entry.addEventListener('click', event => { event.preventDefault(); open(); });
        entry.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
        entry.append(button, label);
    }
    if (entry.parentElement !== menu) menu.append(entry);
    return true;
}
