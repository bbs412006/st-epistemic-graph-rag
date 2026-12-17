import { HISTORY_NOTE_REGEX } from './transam_bridge.js';
import { upgradeRubyWriting } from './transam_ruby.js';
import { patchNarrativePrompts, patchFollowupContract, patchFollowupTrailers } from './transam_prompts.js';
import { patchFollowupOwner, hasFollowupOwner } from './transam_followups.js';
import { patchFollowupReview, hasFollowupReview } from './transam_followup_review.js';
import { patchHistoryUi } from './transam_history_ui.js';
import { patchHistoryMatching } from './transam_history_match.js';
import { patchDrawFeedback, patchDrawModes, patchFoldedHistory, patchHistoryConsole, patchPublicRecaps, patchSendRecovery, patchSummaryLifecycle } from './transam_history_repair.js';
import { patchContinuation, patchContinueEvents } from './transam_continuation.js';

// Shared by the offline preset updater and the Node preset builder. Only edit
// known anchors. No evaluation of imported scripts, uploads or preset activation.
const RULE_ID = 'e149c0de-4f2a-4b8d-9c11-7a6e5d4c0149';
const STOCK_HASH = 'ab2529f526a30bff9a6f250e6eb81e415d66cc790a59c7f98d21a4ad14877de2';
const VERSIONS = ['1.5.0.4', '1.5.0.9'];
const marker = '/* haro-bridge v1 P19-recent-narrative */';
export { HISTORY_NOTE_REGEX };
export const SUMMARY_GRAPH_REGEX = /<((?:ta|tw)_graph_delta|graph_op)(?=\s|\/?>)[^>]*?(?:\/>|>[\s\S]*?(?:<\/\1\s*>|$))/gi;

// The console embeds its own copy of the old bracket rule. Fingerprint only
// this stock function (FNV-1a over UTF-16 with LF), leaving custom cleaners,
// backup reads and archive fingerprints untouched. Never run the preset here.
function patchSummaryText(source) {
    const blocks = source.match(/^function bigSummaryText\(row\) \{[\s\S]*?\n\}/gm);
    if (blocks?.length !== 1) return source;
    const original = blocks[0];
    const lf = original.replace(/\r\n/g, '\n');
    if (lf.length !== 4574) return source;
    let hash = 2166136261;
    for (let i = 0; i < lf.length; i++) hash = Math.imul(hash ^ lf.charCodeAt(i), 16777619);
    if ((hash >>> 0) !== 0x7ae92b78) return source;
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
    if (!VERSIONS.includes(ext?.transam_console?.presetVersion)) throw new Error('仅支持 TRANS-AM 1.5.0.4 和 1.5.0.9。');
    const entries = ext.tavern_helper?.scripts;
    const histories = Array.isArray(entries) && entries.filter(s =>
        typeof s?.content === 'string' && s.content.includes('const compactPromptMessages =') &&
        s.content.includes('function computeHistoryCutoff(') && s.content.includes('P9-window-floors'));
    if (histories?.length !== 1) throw new Error('未找到唯一的三红 Haro 历史脚本。请选用已联动的 Haro 版。');
    const history = histories[0];
    let updated = patchHistoryMatching(patchHistoryScript(history.content));
    let followupReady, reviewReady;
    let historyUiChanged = false, summaryChanged = false, repairChanged = false, reviewChanged = false;
    if (ext.transam_console.presetVersion === '1.5.0.9') {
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
        const repaired = patchContinueEvents(patchHistoryConsole(upgradeRubyWriting(withSummary), nextDraw));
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
    return {
        historyChanged: historyOwnerChanged || reviewChanged, historyOwnerChanged,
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
