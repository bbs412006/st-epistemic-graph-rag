import { patchStockFunctions } from './transam_patch_utils.js';

const marker = '/* P33-haro-safe-archive */';

// The bound lorebook is a valid *read* fallback. Only the current chat's
// dedicated, still-existing archive can be a write target.
function patchBook(fn) {
    return fn.replace('resolveActiveSummaryBookName(current)', 'resolveActiveSummaryBookName(current, forWrite = false)')
        .replace('  const chatBound =', [
            '  if (forWrite) {',
            '    const id = current?.getCurrentChatId?.();',
            '    const owned = id && meta?.ownerChatId === id && recorded && worldNames.includes(recorded);',
            "    return {bookName: owned ? recorded : '', lostRecorded: Boolean(recorded && !owned)};",
            '  }',
            '  const chatBound ='
        ].join('\n'));
}

// Installed inside runSingleSummaryBatch. A retry has no trusted in-memory
// original after a reload, so validate the event schema independently before
// using any entry as a reference or hiding a floor.
function checkedBatch(records) {
    const reject = () => { throw Error('归档事件正文、楼号或来源不完整，未隐藏原楼层。请检查总结世界书。'); };
    if (!records.length) reject();
    const ids = [...fingerprints.keys()];
    const digest = [];
    let last = -1;
    records.sort((a,b) => a.extra[bigSummaryKey].index - b.extra[bigSummaryKey].index);
    const partial = records[0].extra[bigSummaryKey].partial === true;
    for (const [i, entry] of records.entries()) {
        const m = entry.extra[bigSummaryKey];
        if (m.batch !== batch || !entry.enabled || m.index !== i || m.total !== records.length ||
            partial !== (m.partial === true) ||
            !Array.isArray(m.source) || !m.source.length || typeof entry.content !== 'string') reject();
        const body = stripLegacyOpenLine(entry.content).replaceAll('\r\n','\n');
        const range = /（#(\d+)–#(\d+)）\n时间：/.exec(body);
        const facts = body.match(/\n经过与结果：([\s\S]*?)\n人物知情范围：/);
        if (!body.startsWith('事件｜') || !range || !facts?.[1].trim() || !body.includes('\n后续影响：') ||
            Number(range[1]) !== m.source[0]?.[0] || Number(range[2]) !== m.source.at(-1)?.[0]) reject();
        for (const [j,pair] of m.source.entries()) {
            if (!Array.isArray(pair) || pair.length !== 2) reject();
            const position = ids.indexOf(pair[0]);
            if (position <= last || pair[1] !== fingerprints.get(pair[0]) ||
                ((j || !partial) && position !== last + 1)) reject();
            last = position;
        }
        digest.push([body, m.source, m.partial === true]);
    }
    if (!partial && last + 1 !== ids.length) reject();
    return JSON.stringify(digest);
}

function patchBatch(fn) {
    return fn.replaceAll('    syncChatWorldbookBinding(current, bookName);', '    bind();')
    .replace('  let { bookName, lostRecorded } = resolveActiveSummaryBookName(current);', [
        '  ' + marker,
        '  let { bookName, lostRecorded } = resolveActiveSummaryBookName(current, true);',
        '  const originalBook = bookName;',
        '  const binding = () => JSON.stringify([current.chatMetadata[bigSummaryKey]?.book, current.chatMetadata[bigSummaryKey]?.ownerChatId, current.chatMetadata.world_info]);',
        '  const originalBinding = binding();',
        '  const bind = () => {',
        '    assertSummaryChat(run);',
        '    if (binding() !== originalBinding || resolveActiveSummaryBookName(current, true).bookName !== originalBook)',
        "      throw Error('总结世界书绑定已变化，请重新核对。');",
        '    syncChatWorldbookBinding(current, bookName);',
        '  };'
    ].join('\n'))
    .replace('  const ensureUnchanged = () => {', [
        '  const swipes = new Map(targets.map(row => [row.message_id, row.swipe_id ?? 0]));',
        '  const ensureUnchanged = () => {'
    ].join('\n'))
    .replace('if (!currentRow ||', 'if (!currentRow || (currentRow.swipe_id ?? 0) !== swipes.get(row.message_id) ||')
    // Keep one failed handoff per live chat. The closure holds no worldbook
    // data. Never write raw review candidates to metadata, events or settings.
    .replace(/  const review = haroOnly && !entries\.length[^\n]*\n[^\n]*;/, () => [
        checkedBatch.toString().replace(/^/gm,'  '),
        '  const reuse = entries.length > 0;',
        '  const persisted = reuse && checkedBatch(entries);',
        '  const retries = runSingleSummaryBatch.haroRetries ??= new WeakMap();',
        '  const previousReview = retries.get(chat);',
        '  const page = JSON.stringify([run.scope, [...swipes]]);',
        '  const retry = reuse && previousReview?.batch === batch && previousReview.bookName === bookName && previousReview.page === page;',
        "  if (retry && previousReview.digest !== persisted) throw Error('归档内容已改变，未隐藏原楼层。');",
        '  const review = haroOnly && typeof host.__haroMemory__?.applyFollowupReview === "function"',
        '    ? (retry && previousReview.review) || createHaroFollowupReview(run, chatId, transcript, targets, fingerprints) : null;'
    ].join('\n'))
    // A reload discards the volatile handoff. Recover only from the ordinary
    // summary request on retry and leave the already verified events intact.
    .replace('  if (!entries.length) {', '  if (!reuse || (review && !retry)) {')
    .replace('    entries = events.map(', '    if (!reuse) entries = events.map(')
    .replace('    if (!bookName) {', [
        '  }',
        '  const digest = reuse ? persisted : checkedBatch(entries);',
        '  if (!reuse) {',
        '    if (!bookName) {'
    ].join('\n'))
    .replace('  if (saved.length !== entries.length ||', '  if (checkedBatch(saved) !== digest || saved.length !== entries.length ||')
    .replace('  await current.saveMetadata();', [
        '  if (review) retries.set(chat, {batch, bookName, page, digest, review});',
        '  await current.saveMetadata();'
    ].join('\n'))
    .replace('if (current.chatMetadata[bigSummaryKey]?.book !== bookName)', 'if (resolveActiveSummaryBookName(current, true).bookName !== bookName || current.chatMetadata[bigSummaryKey]?.book !== bookName)')
    .replace('  /* haro-bridge v1 P7-batch-event */', [
        '  if (!reviewFailed) retries.delete(chat);',
        '  /* haro-bridge v1 P7-batch-event */'
    ].join('\n'));
}

// A failed partial hide can leave just the first of several complete events
// hidden. Roll back the whole batch before choosing targets for the retry.
function patchOrphans(fn) {
    return fn.replace('  const covered = new Set();','  const covered = new Set(), invalid = new Set();')
        .replace('    if (!Array.isArray(meta.source) || !meta.source.length) continue;', [
            '    if (typeof entry.content !== "string" || !stripLegacyOpenLine(entry.content).trim() ||',
            '        !Array.isArray(meta.source) || !meta.source.length || meta.source.some(pair => !Array.isArray(pair) || pair.length !== 2)) {',
            '      invalid.add(meta.batch);',
            '      continue;',
            '    }'
        ].join('\n'))
        .replace('    if (valid) for (const', '    if (!valid) invalid.add(meta.batch);\n    if (valid) for (const')
        .replace('lostRecorded || !covered.has(', 'lostRecorded || invalid.has(mark.batch) || !covered.has(');
}

export function patchSafeArchive(source) {
    if (source.includes(marker) || !source.includes('/* P32-haro-review */')) return source;
    return patchStockFunctions(source, {
        resolveActiveSummaryBookName: [['1289:29dd5f3f'], patchBook],
        orphanedSummaryFloors: [['1014:322a6818'], patchOrphans],
        runBigSummary: [['5449:8a93368a'], fn => fn.replace('resolveActiveSummaryBookName(current)', 'resolveActiveSummaryBookName(current, true)')],
        runSingleSummaryBatch: [['22283:69e3ebe1'], patchBatch],
        writeSummaryWorldbook: [['1888:61cbd483'], fn => fn.replace('      const list = Array.isArray(currentEntries)', [
            '      if (resolveActiveSummaryBookName(bigSummaryContext(), true).bookName !== bookName)',
            "        throw Error('总结世界书归属已变化，停止写入。');",
            '      const list = Array.isArray(currentEntries)'
        ].join('\n'))]
    });
}
