// Perform this after the writer pass has compressed any facts already present
// in the recent story. Never rebuild a removed or redacted row from the graph.
const heading = '【本轮约定与伏笔】';
const privateClose = '</private_memory>';

function playerIndex(messages, chat) {
    const floor = chat?.findLastIndex(row => row?.is_user && !row.is_system);
    if (!(floor >= 0)) return -1;
    const player = chat[floor];
    const source = typeof player.mes === 'string' ? player.mes.trim() : '';
    const stamped = [], literal = [];
    for (const [i, m] of messages.entries()) {
        if (m.role !== 'user' || m.__taHistoryBackfilled || m.__taHistoryCompacted) continue;
        if (m.__taFloor === floor) stamped.push(i);
        if (m.__taFloor != null || !source || typeof m.content !== 'string') continue;
        const text = m.content.trim();
        if (text === source || (player.name && text.startsWith(player.name) &&
            /^[：:]/.test(text.slice(player.name.length)) && text.slice(player.name.length + 1).trim() === source)) {
            literal.push(i);
        }
    }
    const matches = stamped.length ? stamped : literal;
    return matches.length === 1 ? matches[0] : -1;
}

// Match the exact locally rendered lines, not lookalike text in biographies,
// other prompts, or the user's input. Any references to recent prose remain
// where the writer pass placed them.
function visibleRows(lines, focusLines) {
    const positions = new Map();
    for (const [i, line] of lines.entries()) {
        if (!positions.has(line)) positions.set(line, []);
        positions.get(line).push(i);
    }
    const matches = new Map();
    for (const row of focusLines) {
        const line = row.line;
        if (!positions.has(line) || /<\/?(?:private_memory|epistemic_long_term_memory)\b/i.test(line) ||
            !row.owners?.length || row.owners.some(id => !id || /[、"<>\n\r]/.test(id))) continue;
        if (!matches.has(line)) matches.set(line, []);
        matches.get(line).push(row);
    }
    const result = [];
    for (const [line, rows] of matches) {
        const found = positions.get(line);
        if (found.length !== rows.length) continue;
        rows.forEach((row, i) => result.push({...row, index:found[i]}));
    }
    return result;
}

function splitMemory(ownMemory, focusLines, maxPromptChars) {
    const lines = ownMemory.split('\n');
    const visible = visibleRows(lines, focusLines);
    const moved = new Set();
    const groups = new Map();
    const add = (owners, line) => {
        const key = JSON.stringify([...owners].sort());
        if (!groups.has(key)) groups.set(key, {names:owners.join('、'), lines:new Set()});
        groups.get(key).lines.add(line);
    };
    // The same promise can be in two private sections with different terms.
    // Coalesce only byte-identical versions of the very same reminder.
    const promises = new Map();
    for (const row of visible) {
        if (row.kind !== 'promise') continue;
        moved.add(row.index);
        const key = JSON.stringify([row.id, row.line, row.factId]);
        if (!promises.has(key)) promises.set(key, {...row, owners:new Set()});
        for (const id of row.owners) promises.get(key).owners.add(id);
    }
    for (const item of promises.values()) add([...item.owners], item.line);
    for (const row of visible) {
        if (row.kind === 'promise') continue;
        // A promise may cite the exact same text as a selected fact. Keep the
        // dated attribution, thread label and original short ID as a reference.
        const promise = row.factId && row.body && row.line.endsWith(row.body) &&
            [...promises.values()].find(p => p.factId === row.factId && p.body === row.body &&
                p.line.includes(row.body) && p.owners.size === row.owners.length && row.owners.every(id => p.owners.has(id)));
        if (!promise && row.kind !== 'thread') continue;
        moved.add(row.index);
        const ref = promise && /^[\w:.~-]{1,96}$/.test(promise.id) ? '「' + promise.id + '」' : '';
        add(row.owners, promise ? row.line.slice(0, -row.body.length) + '见上列约定' + ref : row.line);
    }
    if (!moved.size) return null;
    const kept = [];
    for (const [i, line] of lines.entries()) {
        if (moved.has(i)) continue;
        if (line === privateClose && moved.has(i - 1) && kept.at(-1)?.startsWith('<private_memory of="')) kept.pop();
        else kept.push(line);
    }
    // A role may have nothing but a clue this turn. Keep its knowledge
    // boundary, but avoid empty episode and shared-memory headings.
    const memory = kept.filter((line, i) => {
        if (/^【事件段 · .*】$/.test(line)) return /^\d+\. \[/.test(kept[i+1]);
        if (line === '【同场角色共有事实（按发生先后从早到晚排列）】：') return kept.some(s => /^- \[.* 共知.*\| id=/.test(s));
        if (/^【[^】]+ 的当前有效认知子图（.*）】：$/.test(line)) return kept.some(s => /^\d+\. \[.*\| id=/.test(s));
        return true;
    }).join('\n');
    const room = maxPromptChars - memory.length - 1;
    const linesForFocus = [heading + '仅署名者按本人所知自然回应，勿强推履约或揭晓。'];
    for (const group of groups.values()) linesForFocus.push('<private_memory of="' + group.names + '">', ...group.lines, privateClose);
    const focus = linesForFocus.join('\n');
    if (focus.length <= room) return {memory, focus};
    // With just one audience a short explicit scope is enough. Never cut a
    // line or remove the name to fit. Separate audiences keep their tags.
    if (groups.size === 1) {
        const group = groups.values().next().value;
        const short = [heading + '仅' + group.names + '知情', ...group.lines].join('\n');
        if (short.length <= room) return {memory, focus:short};
    }
    return null;
}

// Keep the original budgeted memory intact when the active input, scope,
// or remaining room cannot be established. Never introduce a new user role.
export function focusFollowups(messages, {ownMemory, focusLines, maxPromptChars, chat} = {}) {
    if (!ownMemory || !focusLines?.some(r => r.kind === 'thread' || r.kind === 'promise') ||
        !Number.isFinite(maxPromptChars) || !Array.isArray(messages) || messages.some(m =>
            m.role === 'tool' || m.tool_calls?.length || m.tool_call_id ||
            (m.role === 'system' && typeof m.content === 'string' && m.content.startsWith(heading)))) return null;
    const at = playerIndex(messages, chat);
    if (at < 0) return null;
    const blocks = messages.filter(m => m.role === 'system' && !m.__taHistoryBackfilled &&
        typeof m.content === 'string' && m.content.includes(ownMemory));
    const target = blocks[0];
    if (blocks.length !== 1 || target.content.indexOf(ownMemory) !== target.content.lastIndexOf(ownMemory)) return null;
    const result = splitMemory(ownMemory, focusLines, maxPromptChars);
    if (!result) return null;
    messages[messages.indexOf(target)] = {...target, content:target.content.replace(ownMemory, () => result.memory)};
    messages.splice(at, 0, {role:'system', content:result.focus});
    return result;
}
