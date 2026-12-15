// These self-contained helpers also run inside the 1.5.0.9 console iframe.
// They read the projected preset for the form and the committed one for the bridge.
export function historyUiFields(settings, enabled, floors, haro) {
    const linked = Boolean(haro?.enabled);
    const managed = linked && haro.historyWindowOwner === 'haro';
    return {
        historyUi: true,
        historyFold: Boolean(enabled && floors > 0 && !managed && settings?.foldHistoryFloors !== false),
        historyStepped: settings?.cacheFirst !== false,
        historyShowRecord: Boolean(enabled && settings?.['show-record'] !== false),
        historyManagedByHaro: managed,
        historyHaroEnabled: linked,
    };
}

export function historyUiText(state, enabled, floors) {
    const managed = state.historyManagedByHaro;
    const mode = !enabled ? '已关闭' : state.historyShowRecord ? '前端展示' : '后台生成';
    const summary = floors ? '事件大总结另保留末尾 ' + floors + ' 楼剧情，不归档隐藏。' : '事件大总结不保护末尾楼层。';
    const display = (enabled ? (state.historyShowRecord ? '聊天中显示存档框，' : '聊天中隐藏存档框，') : '') +
        (state.historyFold ? '折叠有摘要的旧楼。' : '三红不折叠正文。');
    const recent = (state.historyStepped ? '至少 ' : '最近 ') + floors + ' 楼';
    const status = managed ? '全文由哈啰管理' : !enabled ? '三红存档关闭' : !floors ? '三红不压缩旧楼' : '三红保留' + recent + '全文';
    const send = managed ? '发给 AI 的全文楼数请在哈啰中调整。这里的数字仅用于事件大总结。'
        : !enabled ? '三红不生成存档，也不替换发给 AI 的旧楼。'
        : !floors ? '设为 0 时，三红不替换发给 AI 的旧楼。'
        : '发给 AI 时保留' + recent + '全文，较早楼层有摘要才替换。每条消息算一楼。' +
            (state.historyStepped ? '每积满 5 楼处理一次。' : '');
    const link = !state.historyHaroEnabled ? '' : !enabled || !floors
        ? '近期正文保护未启用，哈啰仍按角色知情范围筛选记忆。'
        : managed ? '' : '哈啰只筛选旧记忆并区分角色知情范围。';
    return {
        label: managed || !enabled ? '大总结保护楼数' : '最近全文楼数',
        tag: mode + ' · ' + (managed ? '哈啰管理全文' : '三红管理全文'),
        status,
        note: [display, send, link, summary].filter(Boolean).join(' '),
    };
}

export function historyUiOpen(disposed, openPanel, selectTab, page) {
    if (disposed) return false;
    try {
        openPanel();
        selectTab('frontend');
        // Both operations rebuild the controls. Query only the final page.
        const row = page.querySelector('[data-ta-history-row]');
        if (!row || page.hidden || row.isConnected === false) return false;
        row.focus?.({ preventScroll: true });
        row.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        return true;
    } catch { return false; }
}

export function historyUiNotifier(emit) {
    let previous = '';
    return snap => {
        const state = snap ? {
            ready: true,
            historyFloors: snap.historyFloors, historyWindow: snap.modules.historyWindow,
            historyFold: snap.historyFold, historyStepped: snap.historyStepped,
            historyShowRecord: snap.historyShowRecord, historyManagedByHaro: snap.historyManagedByHaro,
            historyHaroEnabled: snap.historyHaroEnabled,
        } : { ready: false };
        const key = JSON.stringify(state);
        if (previous === key) return;
        // A synchronous Haro listener may republish its status before emit returns.
        previous = key;
        emit('transam:history-change', state);
    };
}

const marker = '/* haro-bridge v1 P22-history-ui */';

export function patchHistoryUi(source) {
    if (source.includes(marker)) return source;
    let text = source.replace(/\r\n/g, '\n');
    function edit(anchor, replacement) {
        const i = text.indexOf(anchor);
        if (i < 0 || text.indexOf(anchor, i + anchor.length) !== -1) {
            throw Error('三红存档控制台与 1.5.0.9 不一致，未更新。定位失败 ' + anchor.slice(0, 40));
        }
        text = text.slice(0, i) + replacement + text.slice(i + anchor.length);
    }
    const helpers = [historyUiFields, historyUiText, historyUiOpen, historyUiNotifier].join('\n');
    edit('function readTaBridgeSnapshot() {', marker + '\n' + helpers + `
const notifyHistoryUi = historyUiNotifier(emitTaBridgeEvent);
function openHistorySettings() {
  return historyUiOpen(quickDisposed, openPanel, selectConsoleTab, frontendPage);
}
function readTaBridgeSnapshot() {`);
    edit('    historyFloors: floors,', `    historyFloors: floors,
    ...historyUiFields(preset?.extensions?.transam_console, isOn('ta-history-window'), floors, readHaroConsoleState()),`);
    edit('    getSnapshot: readTaBridgeSnapshot,', '    getSnapshot: readTaBridgeSnapshot, openHistorySettings,');
    edit('  return bridgeObj;', '  notifyHistoryUi(snap);\n  return bridgeObj;');
    edit('function syncTaBridgeState({ emitBusy = false } = {}) {',
        'function syncTaBridgeState({ emitBusy = false } = {}) {\n  if (quickDisposed) return null;');
    edit('commit: committed => { readConsoleSettings(committed);',
        'commit: committed => { readConsoleSettings(committed); try { syncTaBridgeState(); } catch {}');
    edit('   readConsoleSettings(live);\n   if (isUnmigratedTransAmPreset(live))',
        '   readConsoleSettings(live);\n    try { syncTaBridgeState(); } catch {}\n   if (isUnmigratedTransAmPreset(live))');
    // Remove only this instance before notifying listeners so fresh reads see the change.
    edit('taBridgeListeners.clear();taNotifiedInvalidatedBatches.clear();taReconcilePendingByChat.clear();for(const w of collectSameOriginWindows()){try{if(w.__taBridge__?.v===1)delete w.__taBridge__;}catch{}}',
        'for(const w of collectSameOriginWindows()){try{if(w.__taBridge__?.openHistorySettings===openHistorySettings)delete w.__taBridge__;}catch{}}notifyHistoryUi(null);taBridgeListeners.clear();taNotifiedInvalidatedBatches.clear();taReconcilePendingByChat.clear();');
    // Keep Haro status updates local to these labels. Rebuilding the whole page
    // while a user is typing a number would discard the uncommitted input.
    edit('const tabButtons = [];', 'let refreshHistoryRow = null;\nconst tabButtons = [];');
    edit('  frontendPage.replaceChildren();', '  refreshHistoryRow = null;\n  frontendPage.replaceChildren();');
    edit("  const recTag = recState === 'off' ? '⏸️ 已关闭' : (recState === 'bg' ? '⚡ 后台生成' : (curFloors === 0 ? '⚡ 前端展示 · 全部显示正文' : '⚡ 前端展示 · 保留最近 ' + curFloors + ' 楼正文'));",
        "  recRow.tabIndex = -1; recRow.setAttribute('data-ta-history-row', '');");
    edit("' + recTag + '", '');
    edit('关闭本轮存档与旧楼摘要压缩', '停止生成本轮存档，三红不再用摘要替换旧楼');
    edit('后台生成本轮存档与摘要发给 AI 省 Token，聊天界面隐藏底部存档框且不收起正文', '生成存档，聊天中隐藏存档框并展开正文');
    edit('后台生成并在界面显示存档框；最近全文楼数 > 0 时仅保留最近 N 楼正文，设为 0 则全部显示正文', '生成存档并显示存档框，正文折叠取决于当前窗口设置');
    edit('最近全文楼数 (0=全部显示正文)', '最近全文楼数');
    edit('每条聊天消息算一楼。0 表示所有有摘要的普通楼层都可压缩。', '每条消息算一楼。0 表示三红不压缩旧楼。');
    edit('请输入 0～999 之间的整数楼数（0 表示全部显示正文）。', '请输入 0～999 之间的整数楼数。');
    edit("nextN === 0 ? '✓ 已设为全部显示正文' : '✓ 已保存全文保留楼数'", "'✓ 已保存楼数'");
    edit("  flIn.disabled = flBtn.disabled = quickBusy || !recPrompt?.enabled || !quickPrompt(preset, 'ta-use-guide');", '');
    edit('  recRow.append(recTop, recFoot);', `  const recNote = doc.createElement('div');
  recNote.className = 'ta-quick-note';
  recNote.setAttribute('data-ta-history-note', '');
  recRow.append(recTop, recFoot, recNote);
  refreshHistoryRow = () => {
    const state = historyUiFields(preset.extensions?.transam_console, recOn, curFloors, readHaroConsoleState());
    const info = historyUiText(state, recOn, curFloors);
    flIn.disabled = flBtn.disabled = quickBusy || !recPrompt || !quickPrompt(preset, 'ta-use-guide') || (!recOn && !state.historyManagedByHaro);
    recTop.querySelector('.ta-scope-tag').textContent = info.tag;
    flLbl.textContent = info.label;
    flIn.setAttribute('aria-label', info.label);
    recNote.textContent = info.note;
  };
  refreshHistoryRow();`);
    edit(" + ' · 历史窗口：三红 ' + snap.historyFloors + ' 楼';",
        " + ' · ' + historyUiText(snap, snap.modules.historyWindow, snap.historyFloors).status;");
    edit("  if (!value && typeof renderSummaryRunState === 'function')", "  if (!value) refreshHistoryRow?.();\n  if (!value && typeof renderSummaryRunState === 'function')");
    edit('    refreshHaroBridgeCard();\n  } catch {}\n};\n// v1.0.0 扩展栏',
        '    refreshHistoryRow?.();\n    syncTaBridgeState();\n  } catch {}\n};\n// v1.0.0 扩展栏');
    return source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text;
}
