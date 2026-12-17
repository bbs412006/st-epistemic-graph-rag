import { fingerprint } from './transam_patch_utils.js';

// Embedded in the 1.5.0.9 console. Keep the native controls detached while Haro
// manages follow-ups. Neither the ledger nor its text is copied into this view.
function installHaroFollowupCard() {
    const head = doc.createElement('div');
    head.className = pendingHead.className;
    head.style.cssText = pendingHead.style.cssText;
    const title = doc.createElement('span');
    title.style.cssText = pendingTitleWrap.style.cssText;
    const badge = doc.createElement('span');
    badge.className = pendingCountBadge.className;
    badge.textContent = '哈啰管理';
    title.append(doc.createTextNode('约定与伏笔'), badge);
    const open = doc.createElement('button');
    open.type = 'button';
    open.className = pendingClearBtn.className;
    open.setAttribute('data-ta-haro-followups', '1');
    open.setAttribute('aria-label', '在哈啰查看约定与伏笔');
    open.textContent = '查看详情';
    head.append(title, open);
    const counts = doc.createElement('div');
    counts.className = pendingReadOnlyNote.className;
    const nativeRender = renderSummaryPendingCard;
    let managed = false;
    let opening = false;

    function refresh() {
        if (quickDisposed) return;
        const linked = haroOwnsFollowups();
        if (linked !== managed) {
            managed = linked;
            pendingOwnerEpoch++;
            lastPendingBook = [];
            lastPendingReadOnly = false;
            pendingClearBtn.disabled = true;
            pendingList.replaceChildren();
            if (managed) {
                pendingCard.removeAttribute('data-ta-pending-card');
                pendingCard.setAttribute('data-ta-haro-followups-card', '1');
                pendingCard.replaceChildren(head, counts);
            } else {
                pendingCard.removeAttribute('data-ta-haro-followups-card');
                pendingCard.setAttribute('data-ta-pending-card', '1');
                pendingCard.replaceChildren(pendingHead, pendingReadOnlyNote, pendingList);
                nativeRender([], false);
                if (!root.hidden && consoleTab === 'summary') void refreshSummaryProgress().catch(summaryFailure);
            }
        }
        if (!managed || root.hidden || consoleTab !== 'summary') return;
        const id = bigSummaryContext()?.getCurrentChatId?.();
        const bridge = host.__haroMemory__;
        let info;
        try { if (id) info = bridge?.followupOverview?.(id); } catch {}
        const label = Number.isSafeInteger(info?.pending) && Number.isSafeInteger(info?.threads)
            ? '待兑现 ' + info.pending + ' 条 · 未解伏笔 ' + info.threads + ' 条'
            : '当前对话的记录暂不可用';
        if (counts.textContent !== label) counts.textContent = label;
        const disabled = opening || quickBusy || !id || typeof bridge?.openCenter !== 'function';
        if (open.disabled !== disabled) open.disabled = disabled;
    }

    open.onclick = async () => {
        if (opening || quickDisposed || quickBusy || !managed || !haroOwnsFollowups() || open.disabled) return;
        const scope = summaryChatScope();
        const owner = pendingOwnerEpoch;
        if (!scope || typeof host.__haroMemory__?.openCenter !== 'function') return;
        opening = open.disabled = true;
        try {
            await closePanel();
            if (root.hidden && !quickDisposed && owner === pendingOwnerEpoch && haroOwnsFollowups() && scope === summaryChatScope()) {
                await host.__haroMemory__?.openCenter?.('followups');
            }
        } catch (error) {
            if (!quickDisposed) summaryFailure(error);
        } finally {
            opening = false;
            refresh();
        }
    };
    renderSummaryPendingCard = (book, readOnly) => {
        const owner = pendingOwnerEpoch;
        refresh();
        if (!quickDisposed && !managed && owner === pendingOwnerEpoch) nativeRender(book, readOnly);
    };
    return refresh;
}

// A click that started before a handoff or chat switch must not reach the
// updater after that handoff, even if the user has already switched back.
async function mutatePendingLedger(mutator, statusMsg) {
    if (quickDisposed || haroOwnsFollowups()) return;
    if (bigSummaryBusy || pendingWriteBusy) throw Error('正在执行总结或清理，请稍候再试。');
    const current = bigSummaryContext();
    const scope = summaryChatScope(current);
    const chat = current?.chat;
    const owner = pendingOwnerEpoch;
    const currentOwner = () => !quickDisposed && owner === pendingOwnerEpoch && !haroOwnsFollowups() &&
        chat === bigSummaryContext()?.chat && scope === summaryChatScope();
    try { await ensureSummaryBranchIsolation(current); }
    catch (error) { if (currentOwner()) throw error; else return; }
    if (!currentOwner() || bigSummaryBusy || pendingWriteBusy) return;
    const { bookName } = resolveActiveSummaryBookName(current);
    const writable = () => currentOwner() && isOwnedSummaryBook(bigSummaryContext(), bookName);
    if (!bookName || !writable()) throw Error('当前挂载为跨对话只读总结书，不可修改。');
    const update = resolveThFn('updateWorldbookWith');
    if (!update) throw Error('请更新酒馆助手以支持未决事项管理。');
    pendingWriteBusy = true;
    try {
        renderSummaryPendingCard(lastPendingBook, lastPendingReadOnly);
        renderSummaryRunState(true);
        if (!writable()) return;
        const saved = await update(bookName, entries => {
            if (!writable()) return entries;
            return (Array.isArray(entries) ? entries : []).map(entry =>
                entry.name === bigSummaryPendingName || entry.extra?.[bigSummaryKey]?.isPending === true ? mutator(entry) : entry);
        });
        if (writable()) {
            renderSummaryPendingCard(saved, false);
            summaryStatus.textContent = statusMsg;
        }
    } catch (error) {
        if (currentOwner()) throw error;
    } finally {
        pendingWriteBusy = false;
        if (!quickDisposed) {
            const active = writable();
            if (active) renderSummaryPendingCard(lastPendingBook, lastPendingReadOnly);
            renderSummaryRunState(active || haroOwnsFollowups() || root.hidden || consoleTab !== 'summary');
        }
    }
}

export function patchFollowupPanel(source) {
    const marker = '/* P31-haro-followup-panel */';
    if (source.includes(marker)) return source;
    const text = source.replaceAll('\r\n', '\n');
    const start = "const pendingCard = doc.createElement('div');";
    const end = "const summaryLogsBtn = doc.createElement('button');";
    const status = 'function refreshHaroBridgeCard() {';
    const changed = 'function onSummaryChatChanged() {';
    const progress = 'async function refreshSummaryProgress() {';
    if ([start, end, status, changed, progress].some(key => !text.includes(key) || text.indexOf(key) !== text.lastIndexOf(key))) return source;
    const block = text.slice(text.indexOf(start), text.indexOf(end));
    const load = text.match(/^async function refreshSummaryProgress\(\) \{[\s\S]*?\n\}/m)?.[0] || '';
    if (fingerprint(block) !== '5012:636016b6' || fingerprint(load) !== '1476:bf78fb0b') return source;
    const card = block
        .replace(/^async function mutatePendingLedger\([^\n]*\) \{[\s\S]*?\n\}/m, () => mutatePendingLedger.toString())
        .replace('renderSummaryPendingCard([], false);', () => [
            marker, 'let pendingOwnerEpoch = 0;', installHaroFollowupCard.toString(),
            'const refreshHaroPendingCard = installHaroFollowupCard();',
            'renderSummaryPendingCard([], false);'
        ].join('\n'));
    const next = text.replace(block, () => card)
        .replace(load, () => load.replace('  await ensureSummaryBranchIsolation(current);', [
            "  if (haroOwnsFollowups() && (root.hidden || consoleTab !== 'summary')) return;",
            '  const owner = pendingOwnerEpoch;',
            '  try { await ensureSummaryBranchIsolation(current); } catch (error) {',
            "    if (!quickDisposed && epoch === summaryProgressEpoch) console.warn('[TRANS-AM] Summary progress unavailable', error);",
            '    return;',
            '  }',
            '  if (quickDisposed || epoch !== summaryProgressEpoch || bigSummaryContext()?.chat !== current?.chat) return;'
        ].join('\n')).replace('    renderSummaryPendingCard(book, readOnly);',
            '    if (owner === pendingOwnerEpoch) renderSummaryPendingCard(book, readOnly);'))
        .replace(status, status + "\n  if (typeof refreshHaroPendingCard === 'function') refreshHaroPendingCard();")
        .replace(changed, changed + '\n  pendingOwnerEpoch++;\n  summaryProgressEpoch++;\n  renderSummaryPendingCard([], false);');
    return source.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
}
