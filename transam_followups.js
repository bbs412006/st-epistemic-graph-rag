import { patchStockFunctions } from './transam_patch_utils.js';
import { upgradeFollowupOrder } from './transam_ruby.js';
import { patchSummaryOwner } from './transam_summary_owner.js';
import { patchArchiveOwner } from './transam_archive_owner.js';
import { patchFollowupPanel } from './transam_followup_panel.js';

// Embedded in the preset. Do not call status(), which can read TRANS-AM's
// snapshot in turn. The prompt module may be off during background builds.
function haroOwnsFollowups() {
    const haro = readHaroConsoleState();
    return haro?.v >= 1 && haro.enabled === true;
}

const marker = '/* P31-haro-followups */';
export function hasFollowupOwner(source) {
    return source.includes(marker) && ['event-summary', 'archive-owner', 'followup-panel']
        .every(tag => source.includes('/* P31-haro-' + tag + ' */'));
}

export function patchFollowupOwner(raw) {
    if (raw.includes(marker)) return raw;
    // Treat the switch as a single migration. If any stock reader or writer
    // has been customised, never install half of the new ownership policy.
    let text = upgradeFollowupOrder(raw.replaceAll('\r\n', '\n'));
    if (!text) return raw;
    text = patchStockFunctions(text, {
        readHaroConsoleState: [['576:b93336c'], fn => fn],
        bigSummaryPendingEntry: [['202:452cd967'], fn => [marker, haroOwnsFollowups.toString(),
            fn.replace('{', '{\n  if (haroOwnsFollowups()) return undefined;')].join('\n')],
        syncUnresolvedItems: [['2683:3a1e429d'], fn => fn
            .replace('{', '{\n  if (haroOwnsFollowups()) return;')
            .replace('if (quickDisposed || summaryEpoch !== turn.epoch || bigSummaryBusy', 'if (haroOwnsFollowups() || quickDisposed || summaryEpoch !== turn.epoch || bigSummaryBusy')
            .replace("if (turn.phase === 'failed' ||", "if (haroOwnsFollowups() || turn.phase === 'failed' ||")],
    });
    if (!text.includes(marker)) return raw;
    text = patchFollowupPanel(patchArchiveOwner(patchSummaryOwner(text)));
    if (!hasFollowupOwner(text)) return raw;
    const rollback = 'const updatedBook = await _thUpdWbRec(bookName, entries => entries.map(entry => {';
    const anchors = [
        ['async function reconcileOnMessageMutation(reason) {',
            "async function reconcileOnMessageMutation(reason) {\n  const haroAtMutation = typeof haroOwnsFollowups === 'function' && haroOwnsFollowups();"],
        ['const pendingEntry = bigSummaryPendingEntry(book);',
            'const pendingEntry = haroAtMutation ? null : bigSummaryPendingEntry(book);'],
        ['if ((toRestore.length || remapped) && isSameActiveChat())',
            'if (!haroOwnsFollowups() && (toRestore.length || remapped) && isSameActiveChat())'],
        [rollback, rollback + '\n          if (haroOwnsFollowups()) return entry;'],
        ['function readTaBridgeSnapshot() {', 'function readTaBridgeSnapshot() {\n  const haroFollowups = haroOwnsFollowups();'],
        ['pendingLedger: Boolean(bigSummaryContext()?.chatMetadata?.[bigSummaryKey]?.book)',
            'haroFollowups,\n      pendingLedger: !haroFollowups && Boolean(bigSummaryContext()?.chatMetadata?.[bigSummaryKey]?.book)'],
        ['pendingRollback: true,', 'pendingRollback: !haroFollowups,\n      followupOwner: true,'],
    ];
    for (const [original, replacement] of anchors) {
        if (!text.includes(original) || text.indexOf(original) !== text.lastIndexOf(original)) return raw;
        text = text.replace(original, () => replacement);
    }
    return raw.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text;
}
