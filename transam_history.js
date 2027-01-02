import { HISTORY_NOTE_REGEX } from './transam_bridge.js';
import { patchScopedWorkflow } from './transam_scoped.js';
import { fingerprint, isModernPreset, usesScopedWorkflow, usesTierSwitches, usesNativeDice } from './transam_patch_utils.js';
import { upgradeRubyWriting } from './transam_ruby.js';
import { patchNarrativePrompts, patchFollowupContract, patchFollowupTrailers } from './transam_prompts.js';
import { patchFollowupOwner, hasFollowupOwner } from './transam_followups.js';
import { patchFollowupReview, hasFollowupReview } from './transam_followup_review.js';
import { patchHistoryUi } from './transam_history_ui.js';
import { patchHistoryMatching } from './transam_history_match.js';
import { patchDrawFeedback, patchDrawModes, patchFoldedHistory, patchHistoryConsole, patchPublicRecaps, patchSendRecovery, patchSummaryLifecycle } from './transam_history_repair.js';
import { patchContinuation, patchContinueEvents } from './transam_continuation.js';
import { patchSafeConsole } from './transam_safe_console.js';
import { patchSafeArchive } from './transam_safe_archive.js';
import { patchSafeCandidates } from './transam_safe_candidates.js';
import { patchSafeConsoleRouting, patchSafeKernel } from './transam_safe_kernel.js';
import { patchSafeInput } from './transam_safe_input.js';
import { patchSafeContinue, patchSafeDraw } from './transam_safe_actions.js';
import { patchSafeRelations } from './transam_safe_relations.js';
import { patchNativeDice, hasNativeDiceGuard, patchDiceMigration, hasDiceMigration } from './transam_native_dice.js';
import { patchSafeSequence } from './transam_safe_sequence.js';
import { patchSafeRegex, patchInnerReveals, patchOldAssistantCleanup } from './transam_safe_regex.js';

// Apply after earlier migrations, including P32. Never replace an entire
// user script just because a separate feature in that script is outdated.
export function upgradePlaySafety(preset) {
    const entries = preset.extensions.tavern_helper.scripts;
    let changed = false;
    const missing = [];
    function update(id, label, patches, markers) {
        const matches = entries.filter(s => s?.id === id && typeof s.content === 'string');
        if (matches.length !== 1) { missing.push(label); return; }
        const [script] = matches;
        const next = patches.reduce((text, patch) => patch(text), script.content);
        if (markers.some(m => !next.includes('/* P33-' + m + ' */'))) missing.push(label);
        if (next !== script.content) {
            changed = true;
            script.content = next;
        }
    }
    update('5e4b75d1-e2c0-450f-aef9-e743a8cf57a1', '控制台',
        [patchSafeConsole, patchSafeArchive, patchSafeCandidates, patchSafeConsoleRouting, patchSafeSequence, patchInnerReveals],
        ['haro-export-privacy','haro-summary-privacy','haro-safe-archive','haro-safe-candidates',
         'haro-console-routing','haro-safe-order','haro-safe-sequence','haro-inner-reveal']);
    update('8f4a4500-7a4d-4b2e-9c10-5ded9f424500', '通信内核',
        [patchSafeKernel, patchSafeInput, patchOldAssistantCleanup], ['haro-safe-kernel','haro-safe-input','haro-old-assistant']);
    update('34a14cc1-d883-4f43-ac3f-5bb7ffcd7821', '续写', [patchSafeContinue], ['safe-continue']);
    // X003 now only retires the old tool. Leave its cleanup intact.
    if (!usesNativeDice(preset.extensions.transam_console.presetVersion))
        update('634f3578-30a4-405a-a958-1f7aa2787835', '抽签', [patchSafeDraw], ['safe-draw']);
    update('a6fb9e65-0bbd-4a2e-b079-cb3460e20550', '关系面板', [patchSafeRelations], ['haro-safe-relations']);
    if (patchSafeRegex(preset)) changed = true;
    return { changed, missing };
}

// Shared by the offline preset updater and the Node preset builder. Only edit
// known anchors. No evaluation of imported scripts, uploads or preset activation.
const RULE_ID = 'e149c0de-4f2a-4b8d-9c11-7a6e5d4c0149';
const STOCK_HASH = 'ab2529f526a30bff9a6f250e6eb81e415d66cc790a59c7f98d21a4ad14877de2';
const marker = '/* haro-bridge v1 P19-recent-narrative */';
export { HISTORY_NOTE_REGEX };
export const SUMMARY_GRAPH_REGEX = /<((?:ta|tw)_graph_delta|graph_op)(?=\s|\/?>)[^>]*?(?:\/>|>[\s\S]*?(?:<\/\1\s*>|$))/gi;

// The 1.6 console restores enabledByTier before saving the previous tier's
// gate. Keep this preference exclusively in epistemicGateByTier. Do not
// rewrite snapshots or reset a user's choices, including explicit false.
export function patchTierGate(source) {
    const matches = source.match(/^const isManagedTogglePromptId = id => \{[\s\S]*?^\};$/gm);
    if (matches?.length !== 1) return { source, ready:false };
    const original = matches[0];
    const lf = original.replaceAll('\r\n', '\n');
    const guard = "  if (id === 'ta-4a-epistemic-gate') return false; /* P36-haro-tier-gate */";
    const anchor = "  if (id.startsWith('ta-group-')) return false;";
    const plain = lf.replace(anchor + '\n' + guard, anchor);
    if (fingerprint(plain) !== '349:9a4504ed') return { source, ready:false };
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    let result = source;
    if (plain === lf) {
        const next = original.replace(anchor, anchor + newline + guard);
        result = result.replace(original, () => next);
    }
    const snapOld = "      if (prevTier && typeof prevSnap['ta-4a-epistemic-gate'] === 'boolean') {" + newline +
        "        ext.epistemicGateByTier[prevTier] = prevSnap['ta-4a-epistemic-gate'];" + newline + '      }';
    if (result.includes(snapOld)) {
        const snapNew = '      /* P36-haro-tier-gate-save */' + newline +
            "      const prevGate = prevSnap['ta-4a-epistemic-gate'] ?? readPromptEnabledState(preset, 'ta-4a-epistemic-gate');" + newline +
            "      if (prevTier && typeof prevGate === 'boolean') {" + newline +
            '        ext.epistemicGateByTier[prevTier] = prevGate;' + newline + '      }';
        result = result.replace(snapOld, () => snapNew);
    }
    return { source:result, ready:true };
}

// The console embeds its own copy of the old bracket rule. Fingerprint only
// this stock function (FNV-1a over UTF-16 with LF), leaving custom cleaners,
// backup reads and archive fingerprints untouched. Never run the preset here.
function patchSummaryText(source) {
    const blocks = source.match(/^function bigSummaryText\(row\) \{[\s\S]*?\n\}/gm);
    if (blocks?.length !== 1) return source;
    const original = blocks[0];
    const lf = original.replace(/\r\n/g, '\n');
    if (lf.length !== 4574 && lf.length !== 4674) return source;
    let hash = 2166136261;
    for (let i = 0; i < lf.length; i++) hash = Math.imul(hash ^ lf.charCodeAt(i), 16777619);
    if (lf.length === 4574 ? (hash >>> 0) !== 0x7ae92b78 : (hash >>> 0) !== 0xc94cfe3f) return source;
    const replacement = [
        '    /* haro-bridge v1 P23-summary-narrative */',
        "    .replace(" + SUMMARY_GRAPH_REGEX + ", '')",
        "    .replace(" + HISTORY_NOTE_REGEX + ", '$1')",
    ].join(original.includes('\r\n') ? '\r\n' : '\n');
    const updated = original.replace(/^    \.replace\(new RegExp\(".*$/m, () => replacement);
    return source.replace(original, () => updated);
}

function annotationRule(preset) {
    const rules = preset?.extensions?.regex_scripts;
    if (!Array.isArray(rules)) return null;
    return rules.find(r => r?.id === RULE_ID && typeof r.findRegex === 'string' &&
        r.replaceString === '$1' && r.markdownOnly === true && r.promptOnly === true &&
        r.placement?.length === 1 && r.placement[0] === 2 && r.minDepth === null &&
        r.maxDepth === null && r.runOnEdit === true && r.substituteRegex === 0 &&
        r.trimStrings?.length === 0);
}

function patchHistoryScript(source) {
    if (source.includes(marker)) return source;
    let text = source;
    function edit(anchor, replacement) {
        if (text.split(anchor).length !== 2) {
            throw new Error('历史脚本与预期版本不一致，已停止更新。请选用未修改历史脚本的 Haro 版。');
        }
        text = text.replace(anchor, () => replacement);
    }
    // The parent document already owns the cleanup function. A reloaded script
    // replaces it, and an old reference can no longer release a history window.
    edit('  host[owner] = dispose;', [
        '  host[owner] = dispose;',
        '  ' + marker,
        '  dispose.recentWindowStart = count => {',
        '    if (stopped || host[owner] !== dispose) return null;',
        "    const current = getPreset('in_use');",
        "    if (!current?.prompts?.some(p => (p.id ?? p.identifier) === 'ta-history-window' && p.enabled)",
        '        || readHistoryFloors(current) <= 0) return null;',
        '    return computeHistoryCutoff(current, count);',
        '  };'
    ].join('\n'));
    edit('  const compactPromptMessages = data => {', [
        '  const haroOwnsHistory = () => {',
        '    const haro = safeParentDoc()?.defaultView?.__haroMemory__;',
        "    return haro?.enabled && haro.historyWindowOwner === 'haro';",
        '  };',
        '  const compactPromptMessages = data => {'
    ].join('\n'));
    edit('    if (!promptCompactOn) return;', '    if (!promptCompactOn || haroOwnsHistory()) return;');
    edit('const foldFloorsOn = promptCompactOn && readFoldHistoryFloors(preset)',
        'const foldFloorsOn = promptCompactOn && !haroOwnsHistory() && readFoldHistoryFloors(preset)');
    // ST may already have removed the old reply. Never discard the last user input.
    edit("    const activeRows = data.type === 'swipe' || data.type === 'regenerate' ? rows.slice(0, -1) : rows;",
        "    const replacingReply = (data.type === 'swipe' || data.type === 'regenerate') && rows.at(-1)?.role === 'assistant';\n" +
        "    const activeRows = replacingReply ? rows.slice(0, -1) : rows;");
    return text;
}

// Operates on a private copy. Both the panel and the CLI pass the UTF-8 SHA-256
// digest of the unescaped stock findRegex so user edits remain untouched.
export function patchHistoryHandoff(preset, sha256) {
    const ext = preset?.extensions;
    if (ext?.transam_console?.presetVersion !== '1.5.0.4' && !isModernPreset(ext?.transam_console?.presetVersion)) throw new Error('仅支持 TRANS-AM 1.5.0.4、1.5.0.9、1.5.1.16、1.6.0.9、1.6.0.18、2.1.0.2、2.1.1.0、2.1.2.2 和 2.2.1 的 Haro 版。');
    const nativeDice = usesNativeDice(ext.transam_console.presetVersion);
    const modern = nativeDice || ext.transam_console.presetVersion === '1.5.0.9';
    const entries = ext.tavern_helper?.scripts;
    const histories = Array.isArray(entries) && entries.filter(s =>
        typeof s?.content === 'string' && s.content.includes('const compactPromptMessages =') &&
        s.content.includes('function computeHistoryCutoff(') && s.content.includes('P9-window-floors'));
    if (histories?.length !== 1) throw new Error('未找到唯一的三红 Haro 历史脚本。请选用已联动的 Haro 版。');
    const history = histories[0];
    let updated = patchHistoryMatching(patchHistoryScript(history.content));
    let scopeReady, scopeChanged, followupReady, reviewReady, nativeDiceReady, nativeDiceChanged, tierGateReady, tierGateChanged;
    let historyUiChanged = false, summaryChanged = false, repairChanged = false, reviewChanged = false;
    if (modern) {
        const consoles = entries.filter(s => typeof s?.content === 'string' && s.content.includes('function readTaBridgeSnapshot() {'));
        if (consoles.length !== 1) throw Error('未找到唯一的三红 Haro 联动控制台。');
        const consoleScript = consoles[0];
        const withUi = patchHistoryUi(consoleScript.content);
        const withSummary = patchSummaryText(withUi);
        historyUiChanged = consoleScript.content !== withUi;
        summaryChanged = withUi !== withSummary;
        updated = patchPublicRecaps(patchFoldedHistory(updated), SUMMARY_GRAPH_REGEX);
        const draw = entries.find(s => s?.content?.includes('/* haro private draw */'));
        const nextDraw = draw && patchDrawFeedback(draw.content);
        const ordered = withSummary.includes('/* P31-haro-followups */') ? withSummary : upgradeRubyWriting(withSummary);
        const repaired = patchContinueEvents(patchHistoryConsole(ordered, nextDraw));
        const previousDrawVersion = ext.transam_console.haroDrawVersion;
        const withOwner = patchFollowupContract(patchFollowupOwner(patchDrawModes(preset, patchSummaryLifecycle(repaired))));
        followupReady = hasFollowupOwner(withOwner);
        // The review uses P31's event-only path. Never install it on a
        // customised console that still maintains its own unresolved items.
        const nextConsole = followupReady ? patchFollowupReview(withOwner) : withOwner;
        reviewChanged = nextConsole !== withOwner;
        reviewReady = followupReady && hasFollowupReview(nextConsole);
        const kernels = entries.filter(s => s?.content?.includes('function taConvergeDuplicateStoryAndAuditDrafts('));
        if (kernels.length > 1) throw Error('三红通信内核不唯一，无法更新。');
        const kernel = kernels[0];
        const nextKernel = kernel && patchFollowupContract(patchSendRecovery(patchContinuation(kernel.content)));
        repairChanged = withOwner !== withSummary || nextDraw !== draw?.content || nextKernel !== kernel?.content ||
            previousDrawVersion !== ext.transam_console.haroDrawVersion;
        if (draw) draw.content = nextDraw;
        if (kernel) kernel.content = nextKernel;
        consoleScript.content = nextConsole;
    }
    const historyOwnerChanged = history.content !== updated || repairChanged;
    const rule = annotationRule(preset);
    let regex = 'preserved';
    if (rule?.findRegex === HISTORY_NOTE_REGEX) regex = 'current';
    else if (rule && sha256(rule.findRegex) === STOCK_HASH) {
        rule.findRegex = HISTORY_NOTE_REGEX;
        regex = 'updated';
    }
    history.content = updated;
    const trailersChanged = patchFollowupTrailers(preset);
    const safety = modern
        ? upgradePlaySafety(preset) : { changed:false, missing:[] };
    if (nativeDice) {
        const kernel = entries.find(s=>s?.content?.includes('function maybeRunDiceSubApiBeforePrepare('));
        if (kernel) {
            const updatedKernel = patchNativeDice(kernel.content);
            nativeDiceChanged = updatedKernel !== kernel.content;
            kernel.content = updatedKernel;
        }
        const consoleScript = entries.find(s=>s?.content?.includes('function readTaBridgeSnapshot() {'));
        const withMigration = patchDiceMigration(consoleScript.content);
        nativeDiceChanged ||= withMigration !== consoleScript.content;
        consoleScript.content = withMigration;
        if (usesTierSwitches(ext.transam_console.presetVersion)) {
            const gate = patchTierGate(withMigration);
            tierGateReady = gate.ready;
            tierGateChanged = gate.source !== withMigration;
            consoleScript.content = gate.source;
            if (gate.ready && usesScopedWorkflow(ext.transam_console.presetVersion)) {
                const scoped=patchScopedWorkflow(gate.source);
                scopeChanged=scoped!==gate.source;
                scopeReady=scoped.includes('/* Haro scoped archive v1 */') && scoped.includes('/* Haro scoped analysis v1 */');
                consoleScript.content=scoped;
            }
        }
        nativeDiceReady = !!kernel && hasNativeDiceGuard(kernel.content) && hasDiceMigration(withMigration);
        if (!nativeDiceReady) safety.missing.push('盲抽副接口');
    }
    return {
        ...(scopeReady!==undefined && {scopeReady,scopeChanged}),
        historyChanged: !!scopeChanged || historyOwnerChanged || reviewChanged || safety.changed || !!nativeDiceChanged || !!tierGateChanged, historyOwnerChanged,
        ...(tierGateReady !== undefined && {tierGateReady, tierGateChanged}),
        ...(nativeDice && {nativeDiceReady, nativeDiceChanged}),
        safetyChanged: safety.changed, safetyMissing: safety.missing,
        workflowReady:modern ?
            entries.some(s=>typeof s?.content==='string' && s.content.split('/* P34-haro-workflow */').length===3 &&
                s.content.includes('canArchiveBatch') && s.content.includes('beginLinkedStage')) : undefined,
        historyUiChanged, summaryChanged, repairChanged, followupReady, reviewReady, reviewChanged,
        regex, promptsChanged: patchNarrativePrompts(preset) || trailersChanged,
    };
}

export async function upgradeHistoryFile(text) {
    const preset = JSON.parse(text.replace(/^\uFEFF/, ''));
    const rule = annotationRule(preset);
    let hash = '';
    if (rule && rule.findRegex !== HISTORY_NOTE_REGEX && globalThis.crypto?.subtle) {
        const bytes = new TextEncoder().encode(rule.findRegex);
        const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }
    const report = patchHistoryHandoff(preset, () => hash);
    return { ...report, historyChanged: report.historyChanged || report.historyUiChanged || report.summaryChanged, filename: 'TRANS-AM-v' + preset.extensions.transam_console.presetVersion + '-haro.json', json: JSON.stringify(preset, null, 2) };
}
