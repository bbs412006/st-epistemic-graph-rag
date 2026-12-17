import { patchStockFunctions } from './transam_patch_utils.js';

// Only patch the shipped archive functions as a set. A customized parser,
// writer or recovery path must not leave the other half on a new contract.
const marker = '/* P31-haro-event-summary */';

// Hold the same owner for every batch, including archive recovery requests.
// The host already calls assertSummaryChat at each write boundary, including
// inside the atomic worldbook updater. Stage and handover runs are unrelated.
function upgradeRun(fn) {
    return fn.replace('  const singleBatchOnly =', '  const haroOnly = haroOwnsFollowups();\n  const singleBatchOnly =')
        .replace('const run = { chat, scope:', 'const run = { chat, haroOnly, scope:')
        .replace("' 个事件，未决定事项 ' + lastOpenCount + ' 条）。世界书：'",
            "' 个事件' + (haroOnly ? '' : '，未决定事项 ' + lastOpenCount + ' 条') + '）。世界书：'");
}

function upgradeParser(fn) {
    return fn.replace('priorPendingItems = [])', 'priorPendingItems = [], haroOnly = haroOwnsFollowups())')
        .replaceAll('return { events: [], openItems: [...priorPendingItems]',
            'if (haroOnly) return { events: [], partial: true, truncatedZeroEvents: true };\n      return { events: [], openItems: [...priorPendingItems]')
        .replace('payload = { events: recoverSummaryEvents(text), open_items: recoverSummaryOpenItems(text) };',
            'payload = { events: recoverSummaryEvents(text) };\n    if (!haroOnly) payload.open_items = recoverSummaryOpenItems(text);')
        .replace('const openField = normalizeSummaryField(event?.open);',
            'const openField = !haroOnly && normalizeSummaryField(event?.open);')
        .replace('  const hasExplicitOpenItems =', '  if (haroOnly) return { events, partial };\n  const hasExplicitOpenItems =');
}

function upgradeRecovery(fn) {
    return fn.replace('let openItems = Array.isArray(', 'let openItems = !options.haroOnly && Array.isArray(')
        .replace('      if ((error && error.taSummaryParseError)', '      assertAlive();\n      if ((error && error.taSummaryParseError)')
        .replace('if (attempt) openItems =', 'if (!options.haroOnly && attempt) openItems =')
        .replace('    openItems,\n    open_items: openItems,', '    ...(!options.haroOnly && {openItems, open_items: openItems}),');
}

function upgradeWriter(fn) {
    // Do not reformat prior events, drop resolvedHistory, clear the pending
    // entry or create an empty replacement when Haro owns follow-ups.
    return fn.replace('  const pendingContent = formatPendingEntryContent(openItems);\n  const pendingEntry = {',
        '  run.haroOnly ??= haroOwnsFollowups();\n  assertSummaryChat(run);\n  const pendingEntry = run.haroOnly ? null : {')
        .replace('    content: pendingContent,', '    content: formatPendingEntryContent(openItems),')
        .replace('      /* haro-bridge v1 D6-preserve-history */',
            '      if (run.haroOnly) return [...list, ...newEventEntries];\n      /* haro-bridge v1 D6-preserve-history */');
}

function upgradeBatch(fn) {
    return fn.replace('  assertSummaryChat(run);', '  const haroOnly = run.haroOnly ??= haroOwnsFollowups();\n  assertSummaryChat(run);')
        .replace(/^  const priorPendingEntry = [\s\S]*?^  const priorPendingItems = .*;$/m, source =>
            '  let priorPendingItems;\n  if (!haroOnly) {\n' +
            source.replace('const priorPendingItems =', 'priorPendingItems =').replace(/^/gm, '  ') + '\n  }')
        .replace('const priorPendingPrompt = (priorPendingItems.length', "const priorPendingPrompt = haroOnly ? '' : (priorPendingItems.length")
        .replace('      "Return only one JSON object with an ',
            '      haroOnly ? \'Return only {"events":[...]} with no other fields.\' : "Return only one JSON object with an ')
        .replace(/Do NOT put unresolved hooks in [^\n]*?—keep /, instruction =>
            '" + (haroOnly ? "Keep " : "' + instruction + '") + "')
        .replace(/^      "An event may carry [\s\S]*?^      "- If no unresolved items remain, .*,$/m,
            source => '      ...(haroOnly ? [] : [\n' + source.replace(/^/gm, '  ') + '\n      ]),')
        .replace('        \'Return only {"events":[...],"open_items":[]}.',
            '        haroOnly ? \'Return only {"events":[...]} with no other fields.\' : \'Return only {"events":[...],"open_items":[]}.')
        .replaceAll('events: [], openItems: [], partial: true, noProgress: true',
            'events: [], ...(!haroOnly && {openItems: []}), partial: true, noProgress: true')
        .replace('parseBigSummary(normalizedRecovery, rows, [])', 'parseBigSummary(normalizedRecovery, rows, [], haroOnly)')
        .replace('parseBigSummary(reply, targets, priorPendingItems)', 'parseBigSummary(reply, targets, priorPendingItems, haroOnly)')
        .replace('recoverSummaryCoverage(targets, parsed, {', 'recoverSummaryCoverage(targets, parsed, {\n        haroOnly,')
        .replace('    nextOpenItems = (streamFailure', '    if (!haroOnly) nextOpenItems = (streamFailure')
        .replace('openCount: nextOpenItems.length,', 'openCount: haroOnly ? 0 : nextOpenItems.length,');
}

export function patchSummaryOwner(source) {
    if (source.includes(marker)) return source;
    return patchStockFunctions(source, {
        assertSummaryChat: [['235:f36410c5'], fn => marker + '\n' + fn.replace('  const current =', [
            '  if (run.haroOnly !== undefined && run.haroOnly !== haroOwnsFollowups()) {',
            "    throw Error('约定与伏笔的管理方式已切换，请重新发起总结。');",
            '  }',
            '  const current ='
        ].join('\n'))],
        recoverSummaryCoverage: [['2418:160bcd37'], upgradeRecovery],
        parseBigSummary: [['4648:ec156ece'], upgradeParser],
        writeSummaryWorldbook: [['1779:b5a38b98'], upgradeWriter],
        runSingleSummaryBatch: [['21411:e6885d65'], upgradeBatch],
        runBigSummary: [['5294:52b05f9'], upgradeRun],
    });
}
