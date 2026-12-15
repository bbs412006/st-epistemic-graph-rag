// Applied after the P19 history handoff. Never run imported preset code here.
const marker = '/* haro-bridge v1 P20-recent-alignment */';

const matcher = String.raw`  const normalizeHistory = text => text.replace(/\r\n?/g, '\n').trim();
  const findMatchingMsgIndex = (messages, startIdx, row, forms, summary, end = messages.length, reverse = false) => {
    const matches = new Set([...forms].filter(text => typeof text === 'string').map(normalizeHistory).filter(Boolean));
    for (let offset = 0; offset < end - startIdx; offset++) {
      const mIdx = reverse ? end - 1 - offset : startIdx + offset;
      const msg = messages[mIdx];
      if (!msg || msg.role !== row.role || typeof msg.content !== 'string' || msg.tool_calls?.length ||
          msg.__taHistoryBackfilled || (reverse && msg.__taHistoryCompacted) ||
          (Number.isInteger(msg.__taFloor) && msg.__taFloor !== row.message_id)) continue;
      const raw = typeof msg.__taRawContentBeforeTransform === 'string' ? msg.__taRawContentBeforeTransform : msg.content;
      if (matches.has(normalizeHistory(msg.content)) || matches.has(normalizeHistory(raw))) return mIdx;
      // An old recap can occur verbatim in newer prose. Only a complete matching
      // record block in the older part of the request may substitute for exact text.
      if (summary && row.role === 'assistant') {
        const sameRecord = message => /<(?:ta|tw)_record\b/i.test(message) &&
          normalizeHistory(extractRowSummary([{role: 'assistant', message}], 0)) === normalizeHistory(summary);
        if (sameRecord(raw) || (msg.content !== raw && sameRecord(msg.content))) return mIdx;
      }
    }
    return -1;
  };
  const alignRecentHistory = (messages, rows, cutoff, chat) => {
    const projected = new Map();
    const haro = safeParentDoc()?.defaultView?.__haroMemory__;
    if (haro?.enabled && typeof haro.recentNarrativeRows === 'function') {
      try {
        const ctx = context();
        for (const row of haro.recentNarrativeRows(ctx.getCurrentChatId?.() ?? ctx.chatId)) {
          if (Number.isInteger(row?.floor) && typeof row.content === 'string') projected.set(row.floor, row);
        }
      } catch { /* Older or unloaded Haro. Use only the preset's own match forms. */ }
    }
    let end = messages.length, firstRow = -1, firstMessage = -1;
    // Align the newest visible copies first. This also protects repeated short
    // user inputs when ST dropped their earlier occurrences to fit its budget.
    for (let i = rows.length - 1; i >= cutoff; i--) {
      const row = rows[i];
      if (!row || row.is_hidden || row.is_system || !['assistant', 'user'].includes(row.role)) continue;
      const forms = buildMatchForms(row, original(row), '', rows, i);
      const copy = projected.get(row.message_id);
      if (copy?.role === row.role) forms.add(copy.content);
      const index = findMatchingMsgIndex(messages, 0, row, forms, '', end, true);
      if (index < 0) continue;
      messages[index].__taFloor = row.message_id;
      end = index;
      if (!hasBbsLeaf(row, chat[row.message_id])) {
        firstRow = i;
        firstMessage = index;
      }
    }
    return {end, firstRow, firstMessage};
  };
`;

export function patchHistoryMatching(source) {
    if (source.includes(marker) || !source.includes('const findMatchingMsgIndex =')) return source;
    let text = source;
    function edit(start, end, value) {
        const i = text.indexOf(start);
        const j = end ? text.indexOf(end, i + start.length) : i + start.length;
        if (i < 0 || j < 0 || i !== text.lastIndexOf(start) || (end && j !== text.lastIndexOf(end))) {
            throw new Error('三红历史定位脚本不匹配，未修改原预设。');
        }
        text = text.slice(0, i) + value + text.slice(j);
    }
    edit('  const findMatchingMsgIndex =', '  const haroOwnsHistory =', '  ' + marker + '\n' + matcher);
    // P9 remains a marker for idempotent upgrades. Reuse already aligned indices
    // for backfill rather than searching the outgoing history a second time.
    edit('    /* haro-bridge v1 P9-window-floors */', '    if (!foldFloorsOn && firstMatchedRowIdx > 0',
        `    /* haro-bridge v1 P9-window-floors */
    if (!foldFloorsOn && firstMatchedRowIdx < 0) {
      firstMatchedRowIdx = recent.firstRow;
      firstChatMsgIdx = recent.firstMessage;
    }
`);
    edit('    let firstMatchedRowIdx = -1;', '', `    const recent = alignRecentHistory(data.messages, activeRows, cutoff, chat);
    let firstMatchedRowIdx = -1;`);
    for (const args of ["probeForms, ''", 'forms, summary']) {
        const call = 'findMatchingMsgIndex(data.messages, cursor, row, ' + args;
        edit(call + ')', '', call + ', recent.end)');
    }
    return text;
}
