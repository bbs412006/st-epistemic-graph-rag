import { HISTORY_NOTE_REGEX, stripPrivatePanels } from './transam_bridge.js';

// The matching checks also run in the preset, before its next 1.5 s sync.
// A replacement story, extra text outside the record or another swipe is not
// an edit of the folded summary. Never restore an old story over those inputs.
export function foldedSummary(text) {
    if (typeof text !== 'string' || !text.includes('【历史摘要】')) return null;
    const match = /^\s*<((?:ta|tw)_record)\s*>\s*【历史摘要】((?:(?!<\/?(?:ta|tw)_(?:record|zh|source)\b)[\s\S])*)<\/\1\s*>\s*$/i.exec(text);
    return match ? match[2].trim() : null;
}

export function matchesFold(text, backup, swipe) {
    if (!backup || typeof text !== 'string' || typeof backup.compact !== 'string') return false;
    if (Number.isInteger(swipe) && Number.isInteger(backup.swipe) && backup.swipe !== swipe) return false;
    return text === backup.compact ||
        (foldedSummary(text) !== null && foldedSummary(backup.compact) !== null);
}

// Injected into the 1.5.0.9 history script. Keep a revision separate from the
// immutable source, so toggling the view cannot invalidate archive fingerprints.
function revisionStamp(source) {
    let h = 2166136261;
    for (let i = 0; i < source.length; i++) h = Math.imul(h ^ source.charCodeAt(i), 16777619);
    return source.length + ':' + (h >>> 0).toString(16);
}

function activeBackup(row) {
    const saved = row.extra?.[key];
    return matchesFold(row.message, saved, context().chat?.[row.message_id]?.swipe_id ?? 0) &&
        typeof saved.original === 'string' && saved.original.trim() ? saved : null;
}

function revisionFor(row, paired) {
    const saved = activeBackup(row);
    if (saved && saved.compact.trim() !== row.message.trim()) return foldedSummary(row.message);
    const revision = row.extra?.transam_history_revision;
    if (!revision || revision.swipe !== (context().chat?.[row.message_id]?.swipe_id ?? 0) ||
        revision.source !== revisionStamp(original(row)) ||
        (row.role === 'user' && revision.pair !== paired)) return null;
    return revision.text;
}

function recordParts(source, user = false) {
    const pattern = user
        ? /<((?:ta|tw)_user_record)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi
        : /<((?:ta|tw)_record)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
    const parts = [];
    for (const [, , record] of source.matchAll(pattern)) {
        const text = user ? record : record.replace(/<(?:ta|tw)_user_record\b[^>]*>[\s\S]*?<\/(?:ta|tw)_user_record\s*>/gi, '');
        if (text.trim()) parts.push(text.trim());
    }
    return parts.join('\n');
}

function pairStamp(reply) {
    // Continuing the same reply can append a new story segment without
    // changing its account of the player's earlier words.
    return reply ? revisionStamp(block(original(reply), 'ta_user_record') || '') + ':' + (context().chat?.[reply.message_id]?.swipe_id ?? 0) : null;
}

function rememberPair(row, live, rows, index, edited) {
    if (!live || row.role !== 'user' || row.is_system || row.is_hidden) return false;
    const pair = pairStamp(findUserRecordRow(rows, index));
    const prior = row.extra?.transam_history_pair;
    if (!pair || prior?.pair === pair) return false;
    // An edit can be the very first event after loading the preset. Without an
    // earlier source we cannot vouch for the old reply's player summary.
    const source = edited && !activeBackup(row) ? null : revisionStamp(original(row));
    const slot = live.swipe_info?.[live.swipe_id ?? 0];
    for (const meta of new Set([live.extra ??= {}, slot, slot?.extra, row.extra])) {
        if (meta && typeof meta === 'object') meta.transam_history_pair = { pair, source };
    }
    return true;
}

function staleUserRecord(rows, i) {
    const reply = rows[i];
    if (reply?.role !== 'assistant' || !/<(?:ta|tw)_user_record\b/i.test(original(reply))) return false;
    let j = i - 1;
    while (j >= 0 && rows[j]?.role !== 'user' && isDecisionBridgeRow(rows[j])) j--;
    const player = rows[j];
    if (player?.role !== 'user') return false;
    const pair = player.extra?.transam_history_pair;
    return player.is_hidden || player.is_system ||
        (pair?.pair === pairStamp(reply) && pair.source !== revisionStamp(original(player)));
}

function rowSummary(rows, index) {
    const row = rows[index];
    if (!row || row.is_hidden || row.is_system) return '';
    const text = original(row);
    if (foldedSummary(text) !== null) return ''; // Compact-only imports cannot be folded again.
    if (row.role === 'assistant') return staleUserRecord(rows, index) ? '' : revisionFor(row) ?? recordParts(text);
    if (row.role !== 'user') return '';
    const reply = findUserRecordRow(rows, index);
    if (!reply) return '';
    const pair = pairStamp(reply);
    const origin = row.extra?.transam_history_pair;
    if (origin?.pair === pair && origin.source !== revisionStamp(text)) return '';
    return revisionFor(row, pair) ?? recordParts(original(reply), true);
}

function rememberRevision(row, live, saved, rows, index) {
    if (!live || !saved || row.message === saved.compact || row.message !== live.mes) return false;
    const text = foldedSummary(row.message);
    if (text === null) return false;
    const revision = {
        source: revisionStamp(saved.original), swipe: live.swipe_id ?? 0, text,
        pair: saved.pair ?? (row.role === 'user' ? pairStamp(findUserRecordRow(rows, index)) : null),
    };
    const slot = live.swipe_info?.[live.swipe_id ?? 0];
    for (const meta of new Set([live.extra, slot, slot?.extra, row.extra])) {
        if (!meta || typeof meta !== 'object') continue;
        if (saved.compact.trim() !== row.message.trim()) meta.transam_history_revision = revision;
        meta[key] = { ...saved, compact: row.message };
    }
    return true;
}

// Recover only a positively identified, still-folded outgoing copy. Never
// replace an independently reworded/projected message, a scene mask or a tool.
function restoreWindowCopy(msg, rows, index, copy) {
    const row = rows[index];
    const saved = activeBackup(row);
    const stale = staleUserRecord(rows, index);
    if ((!saved || foldedSummary(row.message) === null) && !stale) return;
    if (typeof msg.content !== 'string') return;
    const raw = msg.__taContextTransformed && typeof msg.__taRawContentBeforeTransform === 'string'
        ? msg.__taRawContentBeforeTransform : msg.content;
    const prefix = matchingPrefix(raw, row);
    const current = raw.slice(prefix.length);
    const folded = saved && normalizeHistory(current) === normalizeHistory(row.message);
    if (!folded && !stale) return;
    let text = folded && copy?.role === row.role && copy.content && foldedSummary(copy.content) === null
        ? copy.content : folded ? saved.original : current;
    if (folded && text === saved.original && typeof formatAsTavernRegexedString === 'function') {
        try { text = formatAsTavernRegexedString(text, row.role === 'user' ? 'user_input' : 'ai_output', 'prompt', { depth: rows.length - 1 - index }); }
        catch { /* Fall back to the authenticated original and strip metadata below. */ }
    }
    if (typeof text !== 'string') return;
    if (row.role === 'assistant') {
        text = text.replace(/<(graph_op|(?:ta|tw)_(?:graph_delta|record|user_record|npc_inner|inner|plan|resolve|hub|status|choices|noise_pad)|think|thought|thinking|cot|UpdateVariable|JSONPatch|VariableUpdate)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '').trim();
    }
    if (!text && stale) text = '[原存档对应的玩家输入已变更]';
    if (!text || foldedSummary(text) !== null) return;
    const result = prefix && !matchingPrefix(text, row) ? prefix + text : text;
    if (msg.__taContextTransformed) {
        if (typeof window.__taEncodeHistoryCopy !== 'function') return;
        msg.content = window.__taEncodeHistoryCopy(result, row.role);
    } else msg.content = result;
    if (typeof msg.__taRawContentBeforeTransform === 'string') msg.__taRawContentBeforeTransform = result;
}

function matchingPrefix(message, row) {
    if (!row.name || !message.startsWith(row.name)) return '';
    const delimiter = /^(?::[ \t]+|：[ \t]*)/.exec(message.slice(row.name.length));
    return delimiter ? row.name + delimiter[0] : '';
}

const shared = [foldedSummary, matchesFold].join('\n');
const historyHelpers = [shared, revisionStamp, activeBackup, revisionFor, recordParts, pairStamp, rememberPair, staleUserRecord, rowSummary,
    rememberRevision, restoreWindowCopy, matchingPrefix].join('\n');

function edits(source) {
    let result = source.replace(/\r\n/g, '\n');
    const index = key => {
        const i = result.indexOf(key);
        if (i < 0 || result.indexOf(key, i + key.length) >= 0) throw Error('三红历史更新无法唯一定位 ' + key.slice(0, 48));
        return i;
    };
    return {
        edit(start, replacement, end = null) {
            const a = index(start), b = end ? index(end) : a + start.length;
            if (b < a) throw Error('三红历史脚本结构已变更。');
            result = result.slice(0, a) + replacement + result.slice(b);
        },
        done: () => source.includes('\r\n') ? result.replaceAll('\n', '\r\n') : result,
    };
}

// A title, attachment or external formatter can change the prompt copy of a
// recent reply. If ST also trimmed its preceding turns, no earlier match may
// bound the old-history search. In that case a shared recap proves nothing.
function protectRecentRecaps(source) {
    const marker = '/* haro-bridge v1 P25-recent-recaps */';
    if (source.includes(marker)) return source;
    const { edit, done } = edits(source);
    edit('    const projected = new Map();',
        '    ' + marker + '\n    const unmatchedRecaps = new Set();\n    const projected = new Map();');
    edit('      if (index < 0) continue;\n      messages[index].__taFloor = row.message_id;',
        `      if (index < 0) {
        if (cutoff && row.role === 'assistant' && typeof original(row) === 'string') {
          const recap = recordParts(original(row));
          if (recap) unmatchedRecaps.add(normalizeHistory(recap));
        }
        continue;
      }
      messages[index].__taFloor = row.message_id;`);
    edit('    return {end, firstRow, firstMessage};', '    return {end, firstRow, firstMessage, unmatchedRecaps};');
    edit('      const mIdx = findMatchingMsgIndex(data.messages, cursor, row, forms, summary, recent.end);',
        "      const fallback = recent.unmatchedRecaps.size && recent.unmatchedRecaps.has(normalizeHistory(summary)) ? '' : summary;\n" +
        '      const mIdx = findMatchingMsgIndex(data.messages, cursor, row, forms, fallback, recent.end);');
    return done();
}

// ST removes the old answer before assembling a regenerate request. Some
// clients leave it in the live chat, as ST does on swipe. Never infer which
// one happened just from the last role: two assistants can speak in a row.
function protectRegeneratedTail(source) {
    const marker = '/* haro-bridge v1 P25-regenerated-tail */';
    if (source.includes(marker) || !source.includes('  const onBbsGenStarted =')) return source;
    const { edit, done } = edits(source);
    const compact = '  const compactPromptMessages = data => {';
    edit(compact, '  ' + marker + `
  let regenerationSource = null;
  const rememberRegeneration = type => {
    const current = context();
    const chat = current.chat;
    regenerationSource = type === 'regenerate' && chat?.length >= 2 && !chat.at(-1)?.is_user
      ? { chatId: current.getCurrentChatId?.(), length: chat.length, previous: chat.at(-2) } : null;
  };
` + compact);
    edit("    const replacingReply = (data.type === 'swipe' || data.type === 'regenerate') && rows.at(-1)?.role === 'assistant';",
        `    const current = context();
    const chat = current.chat || [];
    const prior = regenerationSource;
    const alreadyRemoved = data.type === 'regenerate' && prior && prior.chatId === current.getCurrentChatId?.() &&
      chat.length === rows.length && prior.length === chat.length + 1 && prior.previous === chat.at(-1);
    const replacingReply = (data.type === 'swipe' || (data.type === 'regenerate' && !alreadyRemoved)) &&
      rows.at(-1)?.role === 'assistant';`);
    edit('    const chat = context().chat || [];\n    let cursor = 0;', '    let cursor = 0;');
    const start = "    if (stopped || dryRun || type === 'quiet' || type === 'impersonate') return;";
    edit(start, start + '\n    rememberRegeneration(type);');
    for (const hook of ['onBbsChatChanged', 'onBbsGenEnded']) {
        const head = '  const ' + hook + ' = () => {';
        edit(head, head + '\n    regenerationSource = null;');
    }
    return done();
}

export function patchFoldedHistory(source) {
    const marker = '/* haro-bridge v1 P24-folded-history */';
    if (source.includes(marker)) return protectRegeneratedTail(protectRecentRecaps(source));
    const { edit, done } = edits(source);
    edit("      if (row.role !== 'assistant') continue;\n      if (block(original(row), 'ta_user_record')) return row;",
        "      if (row.role !== 'assistant') continue;\n" +
        "      if (row.is_hidden || row.is_system || row.extra?.ta_big_summary_v1?.batch || context().chat?.[row.message_id]?.is_system) {\n" +
        "        if (isDecisionBridgeRow(row)) continue;\n        return null;\n      }\n" +
        "      if (block(original(row), 'ta_user_record')) return row;");
    edit('  const original = row => {', marker + '\n' + historyHelpers + '\n  const original = row => activeBackup(row)?.original ?? row.message;\n', '  /**\n   * Issue #22:');
    edit('  const extractRowSummary = (activeRows, i) => {', '  const extractRowSummary = rowSummary;\n', '  const buildMatchForms =');
    edit('      if (matches.has(normalizeHistory(msg.content)) || matches.has(normalizeHistory(raw))) return mIdx;',
        "      if ([msg.content, raw].some(value => matches.has(normalizeHistory(value)) ||\n" +
        "          (matchingPrefix(value, row) && matches.has(normalizeHistory(value.slice(matchingPrefix(value, row).length)))))) return mIdx;");
    edit('      messages[index].__taFloor = row.message_id;', '      messages[index].__taFloor = row.message_id;\n' +
        '      restoreWindowCopy(messages[index], rows, i, copy);');
    edit('      if (!summary) {\n        if (firstMatchedRowIdx < 0) {',
        "      if (!summary) {\n        if (firstMatchedRowIdx < 0 || activeBackup(row) || staleUserRecord(activeRows, i)) {");
    edit('            firstMatchedRowIdx = i;\n            firstChatMsgIdx = probeIdx;',
        '            restoreWindowCopy(data.messages[probeIdx], activeRows, i, null);\n' +
        '            data.messages[probeIdx].__taFloor = row.message_id;\n' +
        '            if (firstMatchedRowIdx < 0) { firstMatchedRowIdx = i; firstChatMsgIdx = probeIdx; }');
    edit('  const sync = async () => {\n    if (stopped) return;', '  const sync = async (edited = null) => {\n    if (stopped) return;');
    edit('      st.eventSource.on(type, sync);\n      listeners.push(type);',
        "      const listener = name === 'MESSAGE_EDITED' ? id => sync({ floor: Number(id) }) : () => sync();\n" +
        "      st.eventSource.on(type, listener);\n      listeners.push([type, listener]);");
    edit('    for (const type of listeners) st.eventSource.removeListener(type, sync);',
        '    for (const [type, listener] of listeners) st.eventSource.removeListener(type, listener);');
    edit('        const saved = row.extra?.[key];\n        const live = chat[row.message_id];',
        '        const live = chat[row.message_id];\n' +
        '        let saved = activeBackup(row);\n' +
        '        if (promptCompactOn && rememberPair(row, live, rows, i, edited?.floor === row.message_id)) clearedStaleBackups = true;\n' +
        '        if (rememberRevision(row, live, saved, rows, i)) { clearedStaleBackups = true; saved = activeBackup(row); }\n' +
        '        if (!saved && foldedSummary(row.message) !== null) continue;');
    edit('          const record = block(source, "ta_record");\n          const summary = record?.replace(',
        '          const summary = rowSummary(rows, i);\n', '          if (summary) mvuSummaries.set');
    edit("          if (row.role === 'assistant') summary = block(source, 'ta_record');",
        "          summary = rowSummary(rows, i);\n        }\n", '        const next = summary ?');
    edit('backup: summary ? { version: 1, original: source, compact: next } : undefined',
        "backup: summary ? { version: 2, original: source, compact: next, swipe: live?.swipe_id ?? 0,\n" +
        "            pair: row.role === 'user' ? pairStamp(findUserRecordRow(rows, i)) : null } : undefined");
    return protectRegeneratedTail(protectRecentRecaps(done()));
}

// A model can copy a private aside into the turn record. Match the unmodified
// record first, then clean the outgoing copy, including in standalone mode.
export function patchPublicRecaps(source, graphRegex) {
    const marker = '/* haro-bridge v1 P26-public-recaps */';
    if (source.includes(marker) || !source.includes('const extractRowSummary = rowSummary;')) return source;
    const { edit, done } = edits(source);
    const rule = '  const extractRowSummary = rowSummary;';
    edit(rule, rule + '\n  ' + marker + '\n  ' + stripPrivatePanels.toString() +
        '\n  const publicRecap = text => stripPrivatePanels(text).replace(' + graphRegex +
        ", '').replace(" + HISTORY_NOTE_REGEX + ", '$1').trim();");
    const match = '        const wasTransformed = msg.__taContextTransformed === true;';
    edit(match, match + '\n        const visible = publicRecap(summary);\n' +
        "        const safeCopy = visible ? '<ta_record>【历史摘要】\\n' + visible + '\\n</ta_record>' : '[本段无可共享的现场记录]';");
    edit('window.__taEncodeHistoryCopy(compact, row.role)\n          : compact;',
        'window.__taEncodeHistoryCopy(safeCopy, row.role)\n          : safeCopy;');
    const floor = '        const floorNo = Number.isFinite(Number(row.message_id))';
    edit(floor, '        summary = publicRecap(summary);\n        if (!summary) continue;\n' + floor);
    return done();
}

// ST's activateSendButtons also emits GENERATION_ENDED. An old stop or
// timeout must not end a fast retry, including before its first network call.
export function patchSendRecovery(source) {
    const marker = '/* haro-bridge v1 send-recovery */';
    const schedule = 'function scheduleSendButtonRecovery(delayMs = 1500) {';
    const stop = 'const onStopAll = () => {';
    if (source.includes(marker) || !source.includes(schedule) || !source.includes(stop)) return source;
    const { edit, done } = edits(source);
    // storyGenSeq resets on chat changes, so it alone cannot identify a turn.
    for (const line of ['runtime.storyGenSeq = (runtime.storyGenSeq || 0) + 1;', 'runtime.storyGenSeq = 0;']) {
        edit(line, line + '\n            ++sendRecoveryEpoch;');
    }
    edit(schedule, marker + '\n' +
        '    let sendRecoveryEpoch = 0;\n' +
        '    function canRecoverSendButtons(epoch) {\n' +
        '        return epoch === sendRecoveryEpoch && !runtime.disposed && !runtime.externalYielded && !runtime.activeRuns.size;\n' +
        '    }\n' +
        '    function scheduleSendButtonRecovery(delayMs = 1500, epoch = sendRecoveryEpoch) {');
    // The idle-timeout callback itself can run five seconds after the abort.
    const run = 'const runId = ++runtime.runSerial;';
    edit(run, run + '\n        const recoveryEpoch = sendRecoveryEpoch;');
    edit('scheduleSendButtonRecovery(1500);', 'scheduleSendButtonRecovery(1500, recoveryEpoch);');
    edit('if (runtime.disposed || runtime.activeRuns.size > 0) return;', 'if (!canRecoverSendButtons(epoch)) return;');
    edit(stop, stop + '\n                    const recoveryEpoch = sendRecoveryEpoch;');
    const timer = 'setTimeout(() => {\n                        try {\n                            ';
    edit(timer + 'const doc = hostDocument();', timer + 'if (!canRecoverSendButtons(recoveryEpoch)) return;\n' +
        '                            const doc = hostDocument();');
    return done();
}

// Continuing a reply must not offer the model four new rolls. Work on
// the host's outgoing copy, leaving chat history and other rules intact.
export function skipContinuationDraw(chat) {
    const replace = text => text.replace(/<ta_rule_(reaction_dice_pool|decision_tool)>[\s\S]*?<\/ta_rule_\1>/g,
        '接续同一条回复。沿用已经作出的决定及其后果，不抽签，不重判。');
    for (const m of chat) {
        if (m.role !== 'user' && m.role !== 'system') continue;
        if (typeof m.content === 'string') m.content = replace(m.content);
        else if (Array.isArray(m.content)) {
            for (const part of m.content) {
                if (part?.type === 'text' && typeof part.text === 'string') part.text = replace(part.text);
            }
        }
    }
}

function protectDrawContinuation(source) {
    const marker = '/* haro-bridge v1 P26-continue-draw */';
    if (source.includes(marker)) return source;
    const { edit, done } = edits(source);
    const listeners = '  const listeners = [';
    edit(listeners, '  ' + marker + '\n  ' + skipContinuationDraw.toString() + '\n  let continuing = false;\n' + listeners);
    edit("(_type, _opts, dryRun) => { if (!dryRun) bridge.turnStatus = ''; }",
        "(type, _opts, dryRun) => { if (!dryRun) { continuing = type === 'continue'; bridge.turnStatus = ''; } }");
    const gate = "      if (enabled('ta-decision-tool')) {";
    edit(gate, "      if (continuing && !dryRun) return skipContinuationDraw(chat);\n" + gate);
    return done();
}

// Keep transport availability distinct from a completed tool call. The private
// bridge belongs to the current script instance, never to a previous chat.
export function patchDrawFeedback(source) {
    const marker = '/* haro-bridge v1 P24-draw-feedback */';
    if (source.includes(marker)) return protectDrawContinuation(source);
    const { edit, done } = edits(source);
    edit('    active.actionCalls = (active.actionCalls || 0) + 1;',
        "    active.actionCalls = (active.actionCalls || 0) + 1;\n    bridge.turnStatus = '本轮已调用';");
    edit('  const listeners = [', '  ' + marker + '\n' +
        "  const listeners = [\n" +
        "    eventOn(tavern_events.GENERATION_STARTED, (_type, _opts, dryRun) => { if (!dryRun) bridge.turnStatus = ''; }),\n" +
        "    ...[tavern_events.GENERATION_STOPPED, tavern_events.CHAT_CHANGED, tavern_events.MESSAGE_SWIPED,\n" +
        "      tavern_events.MESSAGE_DELETED, tavern_events.MESSAGE_EDITED].filter(Boolean).map(type => eventOn(type, () => {\n" +
        "        if (bridge.turnStatus) bridge.turnStatus = '上次调用已失效';\n" +
        "      })),");
    return protectDrawContinuation(done());
}

// Used both by the offline updater (raw prompt_order) and by the live
// console (Tavern Helper flattens enabled flags into prompts).
export function setHaroDrawMode(preset, blind) {
    function sync(row) {
        const id = row?.id ?? row?.identifier;
        if (id !== 'ta-decision-tool' && id !== 'ta-reaction-dice-pool') return;
        row.enabled = id === 'ta-decision-tool' ? blind : !blind;
        if ('is_enabled' in row) row.is_enabled = row.enabled;
    }
    preset.prompts.forEach(sync);
    for (const bucket of preset.prompt_order || []) bucket.order?.forEach(sync);
    return preset;
}

// The two ways to draw are exclusive. Expose both costs before the user
// opts in to another request. Only the blind path needs tool diagnostics.
function renderHaroDrawMode(preset, card, spec) {
    const pool = 'ta-reaction-dice-pool';
    const blind = readPromptEnabledState(preset, spec.on) === true;
    const single = !blind && readPromptEnabledState(preset, pool) === true;
    const row = doc.createElement('div');
    row.className = 'ta-pair-row is-tri';
    const label = doc.createElement('span');
    label.className = 'ta-pair-label';
    label.textContent = '剧情抽签';
    const controls = doc.createElement('div');
    controls.className = 'ta-pair-switch';
    const missing = !quickPrompt(preset, pool) || !quickPrompt(preset, spec.on);
    for (const useTool of [false, true]) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = useTool ? '盲抽 · 最多2次' : '单次抽签';
        button.dataset.taQuickKey = useTool ? 'decisionTool' : 'singleDraw';
        button.setAttribute('aria-pressed', String(useTool ? blind : single));
        button.disabled = missing || quickBusy;
        button.onclick = () => editQuickPreset(v => setHaroDrawMode(v, useTool)).catch(quickFailure);
        controls.append(button);
    }
    row.append(label, controls);
    const note = doc.createElement('small');
    note.style.cssText = 'display:block;color:var(--ta-c-muted);line-height:1.55;overflow-wrap:anywhere';
    note.textContent = missing ? '缺少抽签词条，请检查预设。'
        : blind ? '独立盲抽先定权重，触发抽签时再请求一次正文。' + spec.sub
        : single ? '酒馆预掷骰点。按角色所知和动机判定，与正文共用一次请求。'
        : '抽签已关闭。选择一种模式即可启用。';
    card.append(row, note);
}

export function patchDrawModes(preset, source) {
    const marker = '/* haro-bridge v1 P26-single-draw */';
    const config = preset.extensions.transam_console;
    if (!source.includes('function decisionHint(') || !source.includes("key: 'decisionTool'")) return source;
    if (!config.haroDrawVersion) {
        // An old opt-in to “独立抽签” predates the visible two-request cost.
        // Leave deliberately disabled pools alone if neither mode was on.
        const oldTool = row => (row?.id ?? row?.identifier) === 'ta-decision-tool' && (row.enabled || row.is_enabled);
        if (preset.prompts.some(oldTool) || preset.prompt_order?.some(b => b.order?.some(oldTool))) {
            setHaroDrawMode(preset, false);
        }
        config.haroDrawVersion = 1;
    }
    if (source.includes(marker)) return source;
    const { edit, done } = edits(source);
    const toggle = 'function applyQuickToggle(preset, spec, value) {';
    edit(toggle, marker + '\n' + setHaroDrawMode.toString() + '\n' + renderHaroDrawMode.toString() + '\n' + toggle);
    const chips = '  for (const spec of chipSpecs) {';
    edit(chips, chips + "\n    if (spec.key === 'decisionTool') { renderHaroDrawMode(preset, pairCard, spec); continue; }");
    const prefs = '    consolePrefs: {\n      oocGuard: srcExt.oocGuard,';
    edit(prefs, prefs + '\n      haroDrawVersion: srcExt.haroDrawVersion,');
    const snapshot = '  applyHaroGateSettings(targetPreset, cp.epistemicGateByTier, snapshot.activeTier, snapshot.presetVersion);';
    edit(snapshot, snapshot + "\n  if (!cp.haroDrawVersion && snapshot.promptOrderEnabled?.['ta-decision-tool']) setHaroDrawMode(targetPreset, false);");
    const migrate = '    applyHaroGateSettings(targetPreset, oldExt.epistemicGateByTier, oldTierRaw, oldExt.presetVersion);';
    edit(migrate, migrate + "\n    if (!oldExt.haroDrawVersion && oldOrder.some(r => r?.identifier === 'ta-decision-tool' && r.enabled)) setHaroDrawMode(targetPreset, false);");
    return done();
}

function decisionHint(host, channel, supported) {
    const draw = host.__taPrivateDecision;
    if (!draw || channel === '旧工具仍注册') return channel;
    const settings = host.SillyTavern?.getContext?.()?.chatCompletionSettings;
    if (settings?.function_calling === false) return '酒馆工具调用已关闭';
    if (settings?.chat_completion_source && !supported.includes(settings.chat_completion_source)) return '当前渠道不支持抽签';
    if (draw.turnStatus) return draw.turnStatus;
    return ['外置协同抽签', '内核抽签'].includes(channel) ? channel + '可用' : channel;
}

// Injected into the console. A silent Haro deletion does not generate ST's
// MESSAGE_DELETED. Reuse the console's busy queue and batch reconciliation.
function onHaroFloorDeletion(event) {
    const id = event?.detail?.chatId;
    if (!id || quickDisposed || bigSummaryContext()?.getCurrentChatId?.() !== id) return;
    void refreshSummaryProgress();
    void reconcileOnMessageMutation('deleted');
}

// The helper exposes "enabled", the raw lore cache uses "disable". A stage
// and its covered entries are intentionally disabled. Only use the stage if
// the console can verify the signature of the complete, ordered source set.
function collectCrossChatArchiveParts(book) {
    if (!Array.isArray(book)) return [];
    const entries = book.filter(e => e && !stageMeta(e).isPending).map(e =>
        typeof e.disable === 'boolean' ? { ...e, enabled: !e.disable && e.enabled !== false } : e);
    const batches = entries.filter(e => stageMeta(e).batch && e.content?.trim())
        .sort((a, b) => (stageMeta(a).source?.[0]?.[0] ?? 0) - (stageMeta(b).source?.[0]?.[0] ?? 0) ||
            (stageMeta(a).index ?? 0) - (stageMeta(b).index ?? 0));
    const view = stageView(entries, batches);
    return batches.flatMap(e => {
        if (view.usable && stageMeta(e).closedByStage === view.owner) {
            return e === view.covered[0] ? [view.stage.content] : [];
        }
        return e.enabled ? [stripLegacyOpenLine(e.content)] : [];
    });
}

export function patchSummaryLifecycle(source) {
    const marker = '/* haro-bridge v1 P27-summary-lifecycle */';
    if (source.includes(marker) || !source.includes('function injectBigSummary(data) {')) return source;
    const { edit, done } = edits(source);
    const dispose = 'function disposeSummarySettings() {';
    edit(dispose, [
        marker, onHaroFloorDeletion.toString(),
        "host.addEventListener?.('haro:floors-deleted', onHaroFloorDeletion);", '',
        dispose, "  host.removeEventListener?.('haro:floors-deleted', onHaroFloorDeletion);",
    ].join('\n'));

    // Keep user-defined book readers intact.
    const blocks = source.match(/^function collectCrossChatArchiveParts\(book\) \{[\s\S]*?\n\}/gm);
    const original = blocks?.length === 1 && blocks[0].replace(/\r\n/g, '\n');
    if (original && revisionStamp(original) === '1029:b82c4db5') {
        edit(original, collectCrossChatArchiveParts.toString());
    }
    // A previously enabled entry must not survive the next lore load, or a
    // successful read of a now-empty book, via the raw-entry fallback.
    edit('  if (interceptedSummaryCache.chatId !== chatId) {\n' +
        '    interceptedSummaryCache = { chatId, books: new Set(), entriesByBook: new Map() };\n  }',
        '  interceptedSummaryCache = { chatId, books: new Set(), entriesByBook: new Map() };');
    edit('      let candBook = [];', '      let candBook;');
    edit('try { candBook = await _thGetWbSync(candName); } catch { candBook = []; }',
        'try { candBook = await _thGetWbSync(candName); } catch {}');
    edit('if ((!Array.isArray(candBook) || !candBook.length) && interceptedSummaryCache.chatId === chatId)',
        'if (!Array.isArray(candBook) && interceptedSummaryCache.chatId === chatId)');

    // Matching fingerprints alone cannot turn a mounted book into an owned
    // one. Keep its header separate so Haro cannot consume it as local rows.
    edit('      const entries = validSummaryEntries(book, bigSummaryRows(chat));',
        '      const entries = ownsBook ? validSummaryEntries(book, bigSummaryRows(chat)) : [];');
    edit('    const archiveParts = ownArchiveParts.length ? [...extParts, ...ownArchiveParts] : extParts;\n' +
        '    if (!ownArchiveParts.length && extParts.length) crossChatReadOnly = true;\n' +
        '    const pendingLines = pendingEntry?.enabled ? extractPendingLines(pendingEntry.content) : [];', [
        '    const pendingLines = pendingEntry?.enabled ? extractPendingLines(pendingEntry.content) : [];',
        '    if (!ownArchiveParts.length && extParts.length && !(ownsBook && pendingLines.length)) crossChatReadOnly = true;',
        '    const mixed = !crossChatReadOnly && extParts.length > 0;',
        '    const archiveParts = mixed ? [...ownArchiveParts] : [...extParts, ...ownArchiveParts];',
    ].join('\n'));
    edit('    const continuityHeader = crossChatReadOnly', '    const continuityHeader = readOnly => readOnly');
    edit("    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {\n" +
        "      role: 'system',\n      content: continuityHeader + haroPrecedenceNote + '\\n' + archive,\n    });", [
        '    const archiveMessage = (readOnly, body) => ({',
        "      role: 'system',",
        "      content: continuityHeader(readOnly) + haroPrecedenceNote + '\\n' + body,",
        '    });',
        '    const inserts = [archiveMessage(crossChatReadOnly, archive)];',
        "    if (mixed) inserts.unshift(archiveMessage(true, extParts.join('\\n\\n')));",
        '    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, ...inserts);',
    ].join('\n'));
    return done();
}

export function patchHistoryConsole(source, drawSource) {
    const marker = '/* haro-bridge v1 P24-history-console */';
    if (source.includes(marker)) return source;
    const { edit, done } = edits(source);
    edit('function bigSummaryOriginal(row) {', marker + '\n' + shared + '\nfunction bigSummaryOriginal(row) {');
    edit("  return row.message === backup?.compact && typeof backup?.original === 'string' ? backup.original : (row.message ?? '');",
        "  return matchesFold(row.message, backup, row.swipe_id) && typeof backup.original === 'string' ? backup.original : (row.message ?? '');");

    // Load the active tier's saved text before applying style, length, choice
    // and conflict decisions. Otherwise switching away deletes the override.
    edit('  if (cp.cacheFirst !== undefined) ext.cacheFirst = cp.cacheFirst;',
        "  const importedPrompts = (cp.customPromptsByTier ?? snapshot.customPromptsByTier)?.[activeTier];\n" +
        "  if (importedPrompts && ext.tierPacks && typeof getFactoryPackContent === 'function') {\n" +
        "    for (const row of targetPreset.prompts || []) {\n" +
        "      const id = taPid(row);\n" +
        "      if (id !== 'ta-use-guide' && typeof importedPrompts[id] === 'string' &&\n" +
        "          typeof getFactoryPackContent(ext.tierPacks, activeTier, id) === 'string') row.content = importedPrompts[id];\n" +
        "    }\n  }\n  if (cp.cacheFirst !== undefined) ext.cacheFirst = cp.cacheFirst;");
    edit('事件大总结另保留末尾 ', '事件大总结按可归档剧情计数，另保留末尾 ');
    edit(' 楼剧情，不归档隐藏。', ' 楼，不归档隐藏。');
    edit("state.historyFold ? '折叠有摘要的旧楼。'", "state.historyFold ? '折叠有摘要的旧楼。点「查看原文」可对照。保留摘要标签修改，切到后台可恢复原文并保留改动。'");
    edit('每条消息算一楼。\' +', "按聊天总楼数计算，隐藏楼占位但不发送。' +");
    edit(" + recent + '全文';", " + recent + '（含隐藏楼）';");
    edit("      if (p) p.enabled = Boolean(enabled);",
        "      if (p) p.enabled = Boolean(enabled);\n" +
        "      if (fromUser) preset.extensions.transam_console.haroRuleOverride = enabled ? 'on' : 'off';");
    edit("    if (fromUser) { try { host.localStorage?.setItem(haroAutoKey, enabled ? 'on' : 'off'); } catch {} }\n", '');
    edit("      const ruleStatusText = !haro.enabled ? '已暂停' :", "      const ruleStatusText = !haro.enabled ? (snap.modules.haroMemory ? '已暂停，固定规则仍在注入' : '已暂停，固定规则关闭') :");
    edit("      meta.textContent = '未安装或未启用哈罗记忆库；ta-haro-memory 保持关闭，不影响三红正常使用。';",
        "      meta.textContent = snap.modules.haroMemory ? '未检测到哈啰，固定建图规则仍在注入。' : '未检测到哈啰，固定建图规则已关闭。';");
    edit("  if (toggleBtn) toggleBtn.textContent =", "  if (toggleBtn) toggleBtn.disabled = !snap.modules.haroMemory && (!online || !haro.enabled);\n  if (toggleBtn) toggleBtn.textContent =");
    edit('    const override = host.localStorage?.getItem(haroAutoKey);',
        "    const ruleOn = readTaBridgeSnapshot().modules.haroMemory;\n" +
        "    const config = typeof quickApi !== 'undefined' ? quickApi.get()?.extensions?.transam_console : null;\n" +
        "    let override = config?.haroRuleOverride;\n" +
        "    if (!override && config?.userPrefsInitialized) {\n" +
        "      try { const old = host.localStorage?.getItem(haroAutoKey); if (old === (ruleOn ? 'on' : 'off')) override = old; } catch {}\n" +
        "    }\n" +
        "    const wanted = Boolean(haro?.v >= 1 && haro.enabled && (override === 'on' || (override !== 'off' && haro.inlineBuildEnabled !== false)));\n" +
        "    if (wanted !== ruleOn) void setHaroPresetRuleEnabled(wanted, false);\n",
        '    refreshHistoryRow?.();');
    edit("  if (typeof isUnmigratedTransAmPreset !== 'function' || !isUnmigratedTransAmPreset(quickApi.get())) {",
        "  if (typeof isUnmigratedTransAmPreset !== 'function' || !isUnmigratedTransAmPreset(quickApi.get()) || readTaBridgeSnapshot().modules.haroMemory) {");
    // Keep the builder's original chip as the source of the transport label.
    const supported = /const supportsTools = (\[(?:'[a-z0-9]+'(?:, )?)+\]);/.exec(drawSource ?? '')?.[1];
    if (supported) {
        edit('  for (const spec of chipSpecs) {',
            '  ' + decisionHint.toString() + '\n' +
            "  const drawSpec = chipSpecs.find(item => item.key === 'decisionTool');\n" +
            '  if (drawSpec) drawSpec.sub = decisionHint(host, drawSpec.sub, ' + supported + ');\n' +
            '  for (const spec of chipSpecs) {');
    }
    return done();
}
