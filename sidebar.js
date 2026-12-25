// Haro runtime · Extension settings, launcher and panel mount.
import { MODULE, currentChatId, currentStoryFilter, getSettings, normalizeTopK, persistSettings, toast } from './runtime_config.js';
import { pauseRealtimeBuild, usesTransAmCalendar } from './turn_source.js';
import { isOpen as isMemoryCenterOpen, mountMemoryWand, openMemoryCenter, refreshMemoryPanel, toggleMemoryCenter } from './memory_panel.js';
import { restorePluginHiddenFloors } from './ghost_tasks.js';
import { startBackfill, stopMemoryJob } from './backfill_tasks.js';
import { buildGraphRulesText } from './graph_extraction.js';
import { exportGraphJson, importGraphJson, seedMvpWarehouseScenario } from './graph_commands.js';
import { archiveState, panelState, storeState } from './runtime_state.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { graph } from './runtime_session.js';
import { askConfirmation } from './ui_dialogs.js';
import { wandActions } from './panel_actions.js';
import { getContext } from '../../../extensions.js';
import { buildCleanQuery, computeVisibleFullFloors, currentQueryTurn, inferLatestSceneLocation, resolveActiveNpc, resolveLatestObservedPresence, resolveSceneNpcs, resolveVisiblePresentNpcsForNpc, transamWindowCoordinated } from './writing_context.js';
import { memoryLogStore, nowMs, recordRecallLog } from './diagnostics.js';
import { dedupSceneRunnerUps } from './recall_pipeline.js';
import { createHaroFab } from './haro_fab.js';
import { GHOST_HIDE_META_KEY, countGhostHiddenFloors, findHaroHiddenBlockingTransAm } from './ghost_hide.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { syncHostTone } from './ui_art.js';
import { mountChoices } from './ui_choices.js';

function panelHtml() {
    const s = getSettings();
    const isManual = s.speakerMode === 'manual';
    return `
<div id="eg_panel_root" class="epistemic-graph-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>哈罗记忆库 (Epistemic GraphRAG) · 知情边界与长期记忆</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="eg-card">
        <div class="eg-card-row eg-header-row">
          <label class="checkbox_label eg-switch-label">
            <input id="eg_enabled" type="checkbox" ${s.enabled ? 'checked' : ''} />
            <span>启用角色记忆与防串戏</span>
          </label>
          <span class="eg-status-pill" id="eg_status">加载中…</span>
        </div>

        <div class="eg-card-row eg-perspective-row">
          <label for="eg_speaker_mode">视角</label>
          <select id="eg_speaker_mode" class="text_pole">
            <option value="follow">自动跟随（智能识别群像）</option>
            <option value="scene">群像同台</option>
            <option value="manual">锁定单角色</option>
          </select>
          <input id="eg_speaker" class="text_pole" type="text" placeholder="输入要锁定的角色名" ${isManual ? '' : 'hidden'} />
        </div>

        <div class="eg-card-row">
          <button id="eg_open_center" class="menu_button eg-primary-btn" type="button">打开记忆中心</button>
          <button id="eg_open_history" class="menu_button" type="button">历史与角色知情</button>
        </div>
      </div>

      <details class="eg-dev-drawer">
        <summary>高级调试</summary>
        <div class="eg-dev-body">
          <label class="checkbox_label">
            <input id="eg_show_haro" type="checkbox" ${s.showHaroFab !== false ? 'checked' : ''} />
            <span>显示哈罗悬浮球（可拖拽贴边吸附）</span>
          </label>
          <label class="checkbox_label">
            <input id="eg_debug" type="checkbox" ${s.debugLog ? 'checked' : ''} />
            <span>控制台输出注入内容（调试）</span>
          </label>

          <div class="eg-dev-grid">
            <div class="eg-row">
              <label for="eg_topk">召回条数 Top-K</label>
              <input id="eg_topk" class="text_pole" type="number" min="1" max="24" value="${s.topK}" />
            </div>
          </div>

          <div class="eg-actions">
            <button id="eg_preview" class="menu_button" type="button">预览本次注入</button>
            <button id="eg_abilities" class="menu_button" type="button">编辑当前角色能力</button>
            <button id="eg_unhide_floors" class="menu_button" type="button">恢复插件隐藏的楼层</button>
            <button id="eg_stats" class="menu_button" type="button">刷新状态</button>
            <button id="eg_rules" class="menu_button" type="button">复制建图规则</button>
            <button id="eg_clearlog" class="menu_button" type="button">清空输出</button>
          </div>

          <div class="eg-row">
            <label for="eg_backfill_mode">长聊天回填（快捷调试）</label>
            <div class="eg-actions">
              <select id="eg_backfill_mode" class="text_pole"><option value="gap">智能补缺（默认）</option><option value="book">仅世界书</option></select>
              <button id="eg_backfill_start" class="menu_button" type="button">回填记忆</button>
              <button id="eg_backfill_stop" class="menu_button" type="button">停止回填</button>
            </div>
          </div>
          <div id="eg_backfill_progress" class="eg-status">可恢复；每批单独保存。</div>

          <div class="eg-row">
            <label for="eg_import">自定义图谱导入（JSON，合并进当前聊天的图谱；messageId = 聊天数组序号，从 0 开始）</label>
            <textarea id="eg_import" class="text_pole eg-textarea" placeholder='{"npcs":["角色A","角色B"],"events":[{"id":"evt_1","messageId":12,"participants":["角色A"],"facts":[{"id":"f1","content":"...","entities":["角色A"],"keywords":["..."]}],"grants":[{"npcId":"角色A","factId":"f1","sourceType":"ACTOR"}]}]}'></textarea>
          </div>
          <div class="eg-actions">
            <button id="eg_do_import" class="menu_button" type="button">导入 JSON</button>
            <button id="eg_do_export" class="menu_button" type="button">导出到导入框</button>
            <button id="eg_seed" class="menu_button" type="button" hidden>载入测试图谱</button>
            <button id="eg_clear" class="menu_button" type="button">清空图谱</button>
          </div>
          <pre id="eg_output" class="eg-inspector">勾选“控制台输出注入内容”，正常发消息即可看到实际注入。</pre>
        </div>
      </details>
    </div>
  </div>
</div>`;
}

function bindPanel() {
    const $ = jQuery;
    const s = getSettings();
    const syncSpeakerVisibility = mode => {
        $('#eg_speaker').prop('hidden', mode !== 'manual');
    };

    $('#eg_enabled').on('change', function () {
        s.enabled = Boolean($(this).prop('checked'));
        if (!s.enabled) pauseRealtimeBuild();
        persistSettings();
        updateStatus();
    });
    $('#eg_show_haro').on('change', function () {
        s.showHaroFab = Boolean($(this).prop('checked'));
        persistSettings();
        syncHaroFab();
        refreshMemoryPanel();
    });
    $('#eg_debug').on('change', function () { s.debugLog = Boolean($(this).prop('checked')); persistSettings(); refreshMemoryPanel(); });
    $('#eg_speaker_mode').val(s.speakerMode).on('change', function () {
        const mode = String($(this).val());
        s.speakerMode = mode;
        syncSpeakerVisibility(mode);
        persistSettings();
        refreshMemoryPanel();
    });
    syncSpeakerVisibility(s.speakerMode);
    $('#eg_speaker').val(s.activeSpeaker).on('input', function () { s.activeSpeaker = String($(this).val()); persistSettings(); refreshMemoryPanel(); });
    $('#eg_topk').on('change', function () {
        s.topK = normalizeTopK($(this).val());
        $(this).val(s.topK);
        persistSettings();
        refreshMemoryPanel();
    });

    const launchCenter = (tab = 'memories') => {
        if (typeof openMemoryCenter === 'function') {
            openMemoryCenter(tab);
        } else {
            const wandEntry = document.getElementById('eg-memory-wand-entry');
            if (wandEntry) wandEntry.click();
            else toast('请通过扩展魔杖菜单打开「记忆中心」', 'info');
        }
    };
    $('#eg_open_center').on('click', () => launchCenter('memories'));
    $('#eg_open_history').on('click', () => launchCenter('settings'));
    $('#eg_abilities').on('click', () => launchCenter('memories'));
    $('#eg_unhide_floors').on('click', () => { Promise.resolve(restorePluginHiddenFloors()).catch(() => {}); });

    $('#eg_stats').on('click', () => updateStatus());
    $('#eg_backfill_mode').val(s.backfillMode);
    $('#eg_backfill_start').on('click', () => { Promise.resolve(startBackfill(String($('#eg_backfill_mode').val() || 'gap'))).catch(() => {}); });
    $('#eg_backfill_stop').on('click', stopMemoryJob);
    $('#eg_clearlog').on('click', () => $('#eg_output').text(''));

    $('#eg_rules').on('click', async () => {
        const rulesText = buildGraphRulesText(s);
        $('#eg_output').text(rulesText);
        try { await navigator.clipboard.writeText(rulesText); toast('建图规则已复制'); }
        catch { toast('已显示在下方，手动复制', 'warning'); }
    });

    $('#eg_do_export').on('click', () => {
        try { $('#eg_import').val(exportGraphJson()); toast('已填入导入框，可编辑后重新导入'); }
        catch (e) { toast('导出失败：' + e.message, 'error'); }
    });

    $('#eg_do_import').on('click', async () => {
        if (archiveState.backfillJob) { toast('回填期间不能导入图谱', 'warning'); return; }
        const text = String($('#eg_import').val() || '').trim();
        if (!text) { $('#eg_output').text('导入框是空的。'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        try {
            const r = await enqueueGraphWrite(chatId, async () => {
                const res = await importGraphJson(text, graph);
                await persistCurrentGraph(chatId);
                return res;
            });
            if (!r) return;
            updateStatus();
            $('#eg_output').text(
                `导入成功：NPC ${r.npcs} / 事件 ${r.events} / 事实 ${r.facts} / 认知边 ${r.edges}` +
                (r.warnings?.length ? '\n警告：\n- ' + r.warnings.join('\n- ') : '')
            );
            toast('自定义图谱已导入');
        } catch (e) {
            $('#eg_output').text('导入失败：' + e.message);
            toast('导入失败：' + e.message, 'error');
        }
    });

    $('#eg_seed').on('click', async () => {
        if (archiveState.backfillJob) { toast('回填期间不能修改图谱', 'warning'); return; }
        const chatId = currentChatId();
        if (!chatId || chatId !== storeState.activeGraphChatId) { toast('请先打开聊天', 'warning'); return; }
        await enqueueGraphWrite(chatId, async () => {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        });
        updateStatus();
        $('#eg_output').text('测试图谱已载入。把发言角色依次设为 小王 / 小李 / 小张 点「预览本次注入」对比。');
        toast('已载入测试图谱');
    });

    $('#eg_clear').on('click', async () => {
        try {
            const chatId = currentChatId();
            if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return;
            const version = graph.graphVersion;
            if (!await askConfirmation(document.getElementById('eg_panel_root'),'清空本聊记忆？',
                '此操作会移除当前聊天的整个记忆图谱。建议先导出备份。','清空记忆')) return;
            if (chatId !== currentChatId() || storeState.activeGraphChatId !== chatId || graph.graphVersion !== version || archiveState.backfillJob) {
                toast('聊天或记忆已变化，请重新核对。','warning');
                return;
            }
            await wandActions.clearGraph();
            $('#eg_output').text('当前聊天的图谱已清空。');
            toast('图谱已清空');
        } catch (err) {
            toast(err?.message || '清空图谱失败', 'warning');
        }
    });

    $('#eg_preview').on('click', async () => {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const npc = resolveActiveNpc();
        const resolvedNpc = npc ? graph.resolveNpcId(npc) : '';
        const isSceneMode = s.speakerMode === 'scene' || (
            s.speakerMode === 'follow' &&
            !ctx?.groupId &&
            graph.npcs.size > 0 &&
            !graph.npcs.has(resolvedNpc)
        );
        if (!isSceneMode && !npc) { $('#eg_output').text('无法确定发言角色：打开一个角色聊天，或改为手动指定。'); return; }
        const history = chat.slice();
        const floors = graph.sourceFloors(history, chat);
        const recallOpts = {...s.recallV2, autoCommitments:s.autoCommitments, commitmentCooldown:s.commitmentCooldown};
        const recentWindow = Math.max(4, Number(s.recentWindowSize) || 16);
        const rawCutoff = Math.max(0, history.length - recentWindow);
        const cutoff = s.steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        const previewVisibleFullFloors = computeVisibleFullFloors(history, floors, chat, cutoff, resolvedNpc, isSceneMode, s, graph);
        if (isSceneMode) {
            const query = buildCleanQuery(history, floors, '', true, currentStoryFilter(s));
            const observedPresent = resolveLatestObservedPresence(chat, chat.length);
            const { sceneNpcs, focusNpcs } = resolveSceneNpcs(chat, { maxFloor: chat.length, queryText: query, observedPresent });
            const previewInjected = new Map();
            const previewDetails = [];
            const previewMerged = [];
            const t0 = nowMs();
            const scenePrompt = await graph.buildSceneEpistemicPrompt(sceneNpcs, chat.length, query, {
                turnText: currentQueryTurn(chat, query, chat.length),
                presetCalendar: usesTransAmCalendar(),
                topK: Number(s.topK) || 8,
                maxPromptChars: Number(s.maxPromptChars) || 3200,
                recallOptions: recallOpts,
                presentNpcs: observedPresent,
                focusNpcs,
                currentLocation: inferLatestSceneLocation(chat,chat.length-1),
                outInjectedByNpc: previewInjected,
                outRecallDetails: previewDetails,
                outSceneMerged: previewMerged,
                visibleFullFloors: previewVisibleFullFloors,
                fallbackToVisible: true,
                customPrompts: s.customPrompts
            });
            const elapsedMs = Math.max(0, nowMs() - t0);
            if (memoryLogStore && ctx?.chatId) {
                const expandedSet = new Set();
                const rawRunnerUps = [];
                let isAnaphora = false;
                let usedVector = false;
                let visibleCount = 0;
                let historicalCount = 0;
                for (const d of previewDetails) {
                    if (d.meta) {
                        visibleCount += Number(d.meta.visibleCount) || 0;
                        if (d.meta.isAnaphora) isAnaphora = true;
                        if (d.meta.usedVector) usedVector = true;
                        for (const t of d.meta.expandedTerms || []) expandedSet.add(t);
                        for (const rc of d.meta.runnerUpCandidates || []) rawRunnerUps.push(rc);
                    }
                    historicalCount += Array.isArray(d.historicalFacts) ? d.historicalFacts.length : 0;
                }
                const items = previewMerged.length ? previewMerged : [];
                let emittedCount = items.filter(it => it.emitted).length;
                if (!items.length) {
                    for (const d of previewDetails) {
                        const emittedSet = new Set((previewInjected.get(d.npcId) || []).map(f => f.factId));
                        for (const it of d.activeFacts || []) {
                            const emitted = emittedSet.has(it.factId);
                            if (emitted) emittedCount++;
                            items.push({ ...it, npcId: d.npcId, emitted });
                        }
                    }
                }
                recordRecallLog(ctx.chatId, {
                    triggerType: 'preview',
                    floor: chat.length,
                    retrievalMsgId: chat.length,
                    isSceneMode: true,
                    sceneNpcs,
                    presentNpcs: observedPresent,
                    queryText: query,
                    isAnaphora,
                    expandedTerms: [...expandedSet],
                    usedVector,
                    visibleCount,
                    elapsedMs,
                    recalledCount: items.length,
                    historicalCount,
                    emittedCount,
                    promptChars: scenePrompt.length,
                    promptPreview: scenePrompt,
                    items,
                    runnerUpCandidates: dedupSceneRunnerUps(rawRunnerUps, focusNpcs)
                });
                refreshMemoryPanel();
            }
            $('#eg_output').text(
                scenePrompt
                    ? `【同台群像视角 (${sceneNpcs.join('、') || '自动'})】\n──────────────\n${scenePrompt}`
                    : '【同台群像视角】\n当前没有可召回的事实。'
            );
            return;
        }
        const query = buildCleanQuery(history, floors, resolvedNpc, false, currentStoryFilter(s));
        graph.restrictSceneDetails(history, resolvedNpc, {
            originalChat: chat,
            floors,
            recentWindowSize: Number(s.recentWindowSize) || 16,
            isolationMode: s.isolationMode || 'strict',
            steppedWindow: Boolean(s.steppedWindow)
        });
        const presentNpcs = resolveVisiblePresentNpcsForNpc(chat, resolvedNpc, chat.length);
        const previewMeta = {};
        const t0 = nowMs();
        const res = await graph.retrieveContextForNpc({
            npcId: resolvedNpc,
            queryText: query,
            currentMsgId: chat.length,
            topK: Number(s.topK) || 8,
            queryContext: { presentNpcs, turnText: currentQueryTurn(chat, query, chat.length) },
            recallOptions: recallOpts,
            outMeta: previewMeta,
            visibleFullFloors: previewVisibleFullFloors,
            fallbackToVisible: true
        });
        const elapsedMs = Math.max(0, nowMs() - t0);
        const previewContext = { ...recallOpts, currentMsgId: Math.max(0, chat.length - 1), queryText: query,
            currentLocation:inferLatestSceneLocation(chat,chat.length-1),presentNpcs };
        if (!res.activeFacts.length && !res.historicalFacts.length &&
            !graph.getProactiveCommitmentsForNpc(resolvedNpc,previewContext).length) {
            if (memoryLogStore && ctx?.chatId) {
                recordRecallLog(ctx.chatId, {
                    triggerType: 'preview',
                    floor: chat.length,
                    retrievalMsgId: chat.length,
                    isSceneMode: false,
                    speaker: resolvedNpc,
                    presentNpcs,
                    queryText: query,
                    isAnaphora: Boolean(previewMeta.isAnaphora),
                    expandedTerms: previewMeta.expandedTerms || [],
                    usedVector: Boolean(previewMeta.usedVector),
                    visibleCount: Number(previewMeta.visibleCount) || 0,
                    elapsedMs,
                    recalledCount: 0,
                    historicalCount: 0,
                    emittedCount: 0,
                    promptChars: 0,
                    promptPreview: '',
                    items: []
                });
                refreshMemoryPanel();
            }
            $('#eg_output').text(graph.perspectiveFor(resolvedNpc, s.customPrompts) + '\n当前没有可召回的事实。');
            return;
        }
        const emittedFacts = [];
        const prompt = graph.buildEpistemicPrompt({ queryContext: previewContext, queryText: query, visibleFullFloors: previewVisibleFullFloors, presetCalendar: usesTransAmCalendar(), npcId: resolvedNpc, activeFacts: res.activeFacts, coreFacts: res.coreFacts, historicalFacts: res.historicalFacts, maxPromptChars: Number(s.maxPromptChars) || 3200, recallOptions: recallOpts, customPrompts: s.customPrompts, outEmittedFacts: emittedFacts });
        if (memoryLogStore && ctx?.chatId) {
            const emittedSet = new Set(emittedFacts.map(f => f.factId));
            recordRecallLog(ctx.chatId, {
                triggerType: 'preview',
                floor: chat.length,
                retrievalMsgId: chat.length,
                isSceneMode: false,
                speaker: resolvedNpc,
                presentNpcs,
                queryText: query,
                isAnaphora: Boolean(previewMeta.isAnaphora),
                expandedTerms: previewMeta.expandedTerms || [],
                usedVector: Boolean(previewMeta.usedVector),
                visibleCount: Number(previewMeta.visibleCount) || 0,
                elapsedMs,
                recalledCount: res.activeFacts.length,
                historicalCount: res.historicalFacts.length,
                emittedCount: emittedSet.size,
                promptChars: prompt.length,
                promptPreview: prompt,
                items: res.activeFacts.map(it => ({ ...it, npcId: resolvedNpc, emitted: emittedSet.has(it.factId) }))
            });
            refreshMemoryPanel();
        }
        const breakdownLines = res.activeFacts.map((f, idx) => {
            const b = f.scoreBreakdown || {};
            const flags = [
                b.turnBoost ? '本轮提问+' + b.turnBoost : '',
                b.referenceBoost ? '近期指代+' + b.referenceBoost : '',
                b.mmrSelected ? 'MMR' : '',
                b.fromEpisode ? `段+${b.episodeBoost}` : '',
                b.anchorBoost ? '线索+' + b.anchorBoost : '',
                b.pathBoost ? ({episode:'相邻事件', entity:'共享实体', chain:'多跳关联'}[b.pathKind] + '+' + b.pathBoost) : '',
                f.isHopExpanded ? `关联:${f.viaEntity || ''}` : '',
                Array.isArray(f.secondOrderAware) && f.secondOrderAware.length ? `二阶:${f.secondOrderAware.map(a => a.npcName).join(',')}` : ''
            ].filter(Boolean).join(' | ');
            return `  #${idx + 1} [${f.shortId || f.factId}] 总=${(f.score || 0).toFixed(3)} (向=${b.vector ?? '-'} 词=${b.lexical ?? '-'} 时=${b.recency ?? '-'} 重=${b.salience ?? '-'} 强=${b.strength ?? '-'}${flags ? ` | ${flags}` : ''})`;
        });
        $('#eg_output').text(
            `${graph.perspectiveFor(resolvedNpc, s.customPrompts)}\n【召回】${res.activeFacts.length} 条有效 / ${res.historicalFacts.length} 条旧状态\n【得分构成】\n${breakdownLines.join('\n')}\n──────────────\n${prompt}`
        );
    });

    updateStatus();
}

const haroFab = typeof createHaroFab === 'function'
    ? createHaroFab({
        onToggle: () => {
            if (typeof toggleMemoryCenter === 'function') toggleMemoryCenter('memories');
            else openMemoryCenter?.('memories');
            syncHaroFab();
        },
        getVisualInput: () => ({
            enabled: getSettings().enabled !== false,
            running: Boolean(archiveState.backfillJob),
            panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false
        })
    })
    : null;

function refreshFloorBadges() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const ctx = getContext();
    const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const s = getSettings();
    const activeNpc = resolveActiveNpc();
    const resolvedNpc = activeNpc ? graph.resolveNpcId(activeNpc) : '';
    const isSceneMode = s.speakerMode === 'scene' || (
        s.speakerMode === 'follow' && !ctx?.groupId && graph.npcs.size > 0 && !graph.npcs.has(resolvedNpc)
    );
    const nodes = document.querySelectorAll('.mes[mesid]');
    for (const el of nodes) {
        const floor = Number(el.getAttribute('mesid'));
        if (!Number.isInteger(floor) || floor < 0 || floor >= rawChat.length) continue;
        const msg = rawChat[floor];
        const badges = [];
        if (msg?.extra?.[GHOST_HIDE_META_KEY] === true) {
            badges.push({ icon: '👻', cls: 'eg-badge-ghost', title: '已由哈罗自动隐藏（小幽灵）' });
        }
        if (msg?.extra?.ta_big_summary_v1?.batch) {
            badges.push({ icon: '📦', cls: 'eg-badge-ta', title: `已被三红大总结归档（批次 ${msg.extra.ta_big_summary_v1.batch}）` });
        }
        if (s.enabled && !isSceneMode && resolvedNpc) {
            const vis = graph.getFloorVisibilityForNpc(floor, resolvedNpc);
            if (vis.isAbsent) {
                badges.push({ icon: '🔒', cls: 'eg-badge-lock', title: `对当前角色「${resolvedNpc}」历史隔离（不在场）` });
            } else if (vis.isRestricted) {
                badges.push({ icon: '🔒', cls: 'eg-badge-lock', title: `本楼含「${resolvedNpc}」未获知的私密/细节事实，出站将局部遮蔽` });
            }
        }
        let host = el.querySelector('.eg-floor-badges');
        if (!badges.length) {
            if (host) host.remove();
            continue;
        }
        const header = el.querySelector('.mes_block .ch_name') || el.querySelector('.ch_name') || el.querySelector('.mes_header');
        if (!header) continue;
        if (!host) {
            host = document.createElement('span');
            host.className = 'eg-floor-badges';
            header.appendChild(host);
        }
        const sig = badges.map(b => b.icon + b.title).join('|');
        if (host.dataset.sig !== sig) {
            host.dataset.sig = sig;
            host.innerHTML = '';
            for (const b of badges) {
                const chip = document.createElement('span');
                chip.className = `eg-floor-badge ${b.cls}`;
                chip.textContent = b.icon;
                chip.title = b.title;
                host.appendChild(chip);
            }
        }
    }
}

export function syncHaroFab() {
    if (!haroFab) return;
    const s = getSettings();
    const ctx = getContext();
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const taPresence = detectTransAmPresence(ctx, globalThis);
    const cid = currentChatId();
    const alertCount =
        (archiveState.pendingTransamSync?.chatId === cid ? 1 : 0) +
        (taPresence.detected && !taPresence.patched ? findHaroHiddenBlockingTransAm(ctx?.chat).length : 0) +
        archiveState.invalidatedTransamBatches.filter(b => b.chatId === cid).length;
    const syncText = storeState.backendSyncStatus === 'synced' ? '已同步后端' : (storeState.backendSyncStatus === 'error' ? '后端同步失败' : '待同步');
    const taSuffix = taPresence.live ? ` · 三红${taPresence.activeTier || ''}${taPresence.patched ? '联动' : '协调'}` : '';
    const tooltip = s.enabled === false
        ? '哈罗记忆库：已暂停（点击打开 / 拖拽贴边）'
        : (archiveState.backfillJob
            ? `哈罗记忆库：${panelState.memoryProgress || '正在提取/同步…'}`
            : `哈罗记忆库：${graph.facts.size} 条记忆 · 历史裁剪标记 ${graph.coveredFloors.size} 楼 · 小幽灵 ${pluginHidden} 楼 · ${syncText}${taSuffix}`);
    // U1: 补丁版三红在线且勾选收纳时，哈罗悬浮球默认收纳进三红控制台卡片/魔杖，避免多球重叠
    const hiddenByTransam = Boolean(taPresence.patched && s.autoHideFabWithTransam !== false);
    haroFab.setVisible(s.showHaroFab !== false && !hiddenByTransam);
    haroFab.sync({
        enabled: s.enabled !== false,
        running: Boolean(archiveState.backfillJob),
        panelOpen: typeof isMemoryCenterOpen === 'function' ? isMemoryCenterOpen() : false,
        transamActive: taPresence.detected && transamWindowCoordinated(ctx, s),
        badgeCount: alertCount
    }, tooltip);
}

export function updateStatus(extra) {
    syncHaroBridgeState();
    refreshMemoryPanel();
    syncHaroFab();
    try { refreshFloorBadges(); } catch { /* ignore */ }
    const $ = jQuery;
    if (typeof $ === 'undefined' || !$('#eg_status')?.length) return;
    const ctx = getContext();
    const npc = resolveActiveNpc();
    const resolvedNpc = npc ? graph.resolveNpcId(npc) : '';
    const edges = Array.from(graph.knowledgeEdges.values()).reduce((a, m) => a + m.size, 0);
    const { pluginHidden } = countGhostHiddenFloors(ctx?.chat);
    const hasChat = Boolean(ctx?.chatId);
    const pillText = hasChat
        ? `${graph.npcs.size} 位角色 · ${graph.facts.size} 条记忆 · 历史裁剪标记 ${graph.coveredFloors.size} 楼 · 小幽灵隐藏 ${pluginHidden} 楼`
        : '未打开聊天';
    const syncLabel = storeState.backendSyncStatus === 'synced'
        ? `已同步后端(${Math.max(1, Math.round(storeState.backendSyncBytes / 1024))}KB)`
        : storeState.backendSyncStatus === 'too_large'
            ? '后端同步超限(仅本地)'
            : storeState.backendSyncStatus === 'error'
                ? '后端同步失败(仅本地)'
                : storeState.backendSyncStatus === 'pending'
                    ? '正在同步后端'
                    : '未同步';
    const detailLines = [
        `聊天：${ctx?.chatId || '（未打开）'}`,
        `发言：${npc || '（群像/未识别）'}`,
        `已登记专长：${graph.npcs.get(resolvedNpc)?.abilities?.join('、') || '暂无'}`,
        `NPC ${graph.npcs.size}　事件 ${graph.events.size}　事实 ${graph.facts.size}　认知边 ${edges}　历史裁剪标记 ${graph.coveredFloors.size} 楼　小幽灵隐藏 ${pluginHidden} 楼　后端：${syncLabel}`
    ];
    if (extra) detailLines.push(extra);
    $('#eg_status')
        .text(extra ? `${pillText} · ${extra}` : pillText)
        .attr('title', detailLines.join(' | '));
}
export function syncSidebarAppearance(settings) {
    const sidebar = document.getElementById('eg_panel_root');
    if (!sidebar) return;
    sidebar.dataset.uiTheme = settings.uiTheme || 'auto';
    if (typeof syncHostTone === 'function') syncHostTone(sidebar);
    panelState.sidebarChoices?.refresh();
}
function mountPanel() {
    if (typeof jQuery === 'undefined') return false;
    if (document.getElementById('eg_panel_root')) return true;
    const target = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!target) return false;
    target.insertAdjacentHTML('beforeend', panelHtml());
    bindPanel();
    panelState.sidebarChoices?.destroy();
    if (typeof mountChoices === 'function') panelState.sidebarChoices = mountChoices(document.getElementById('eg_panel_root'));
    syncSidebarAppearance(getSettings());
    console.log(MODULE, '设置面板已挂载到', target.id);
    return true;
}
export function tryMount(times = 0) {
    const wandReady = mountMemoryWand(wandActions);
    if (haroFab) {
        haroFab.mount();
        syncHaroFab();
    }
    if (mountPanel() && wandReady) { panelState.mounted = true; return; }
    if (times > 120) {
        console.error(MODULE, '设置面板挂载失败：未找到 #extensions_settings2 / #extensions_settings');
        return;
    }
    const timer = setTimeout(() => tryMount(times + 1), 500);
    timer?.unref?.();
}
