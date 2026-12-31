import { floorStamp, rowData } from './floor_source.js';

// Perform this after the writer pass has compressed any facts already present
// in the recent story. Never rebuild a removed or redacted row from the graph.
const heading = '【本轮约定与伏笔】';
// Older TRANS-AM blind draws recognize the HARO prefix and exclude this
// block just as they exclude private character memories.
const memoryHeading = '【本轮记忆重点】[HARO CHARACTER KNOWLEDGE · 仅署名者]';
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
    let chronicle = false;
    for (const [i, line] of lines.entries()) {
        if (line.startsWith('<haro_chronicles ')) chronicle = true;
        if (chronicle) {
            if (line === '</haro_chronicles>') chronicle = false;
            continue;
        }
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

function evidence(row) {
    return JSON.stringify([row.factId, row.floor, row.body, [...row.owners].sort()]);
}

function promiseVersion(row) {
    return JSON.stringify([row.id, row.line, row.factId, row.floor]);
}

// Cite only an exact occurrence that survived the final history pass. The
// projected "当时所见所做" lines can appear without a TA floor because they
// replace the original before TRANS-AM aligns its compacted messages.
function historyReferences(messages, chat, rows, promiseFacts) {
    const bases = new Set(promiseFacts);
    for (const row of rows) if (row.kind === 'promise' && row.factId) bases.add(row.factId);
    const refs = new Map();
    for (const row of rows) {
        const {floor, stamp, body} = row;
        if (row.kind !== 'fact' || !stamp || !body || refs.has(evidence(row))) continue;
        const source = chat[floor];
        if (!source || source.is_user || source.is_system || floorStamp(source) !== stamp ||
            !rowData(source).text.includes(body)) continue;
        const byRole = '当时所见所做：' + body;
        for (const m of messages) {
            if (m.role !== 'assistant' || m.__taHistoryBackfilled || typeof m.content !== 'string' || !m.content.includes(body) ||
                (Number.isInteger(m.__taFloor) && m.__taFloor !== floor)) continue;
            const text = m.content.trim();
            const summary = text.replace(/^<(?:ta|tw)_record>【历史摘要】\s*/i, '').replace(/<\/(?:ta|tw)_record>$/i, '');
            const projected = summary.split(/[\n；]/).some(line => line.trim() === byRole);
            // A plain projection in a group can be scoped more narrowly than
            // the whole memory row. Require a verified compacted group recap
            // unless the shared promise itself supplied the same audience.
            if (projected && (m.__taFloor === floor || summary === byRole) &&
                (row.owners.length === 1 || m.__taHistoryCompacted || bases.has(row.factId))) {
                refs.set(evidence(row), '见第' + floor + '楼摘要');
                break;
            }
            // A group projection can consist of one visible phrase cut out
            // of a mixed/private floor. Do not relabel it as the full prose.
            const plain = text === body && rowData(source).text.trim() === body;
            if (m.__taFloor === floor && !m.__taHistoryCompacted && (plain ||
                [...text.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([^<>]*)<\/\1\s*>/gi)].some(match => match[2].trim() === body))) {
                refs.set(evidence(row), '见第' + floor + '楼正文');
                break;
            }
        }
    }
    return refs;
}

// The build hint can be a user-role extension next to a real player turn.
// Only replace our own unique generated copy, never user-authored JSON.
function compactBuild(messages, at, build, visible, refs) {
    if (!build?.text || !build.rows?.length) return;
    const matches = messages.filter((m, i) => i !== at && ['system','user'].includes(m.role) &&
        !Number.isInteger(m.__taFloor) && !m.__taHistoryBackfilled && typeof m.content === 'string' &&
        m.content.includes(build.text));
    const target = matches[0];
    if (matches.length !== 1 || target.content.indexOf(build.text) !== target.content.lastIndexOf(build.text)) return;
    let text = build.text;
    for (const row of build.rows) {
        const data = JSON.parse(row.line);
        if (data[2] !== row.body) continue;
        const exact = visible.filter(v => v.factId === row.factId && v.body === row.body &&
            v.floor === row.floor && v.line.includes(row.body));
        const covered = kind => {
            const recipients = new Set(exact.filter(v => v.kind === kind &&
                (kind !== 'promise' || v.id === row.id)).flatMap(v => v.owners));
            return recipients.size === row.owners.length && row.owners.every(id => recipients.has(id));
        };
        let ref = refs.get(evidence(row));
        if (!ref && covered(row.kind)) ref = row.kind === 'promise' ? '见同号约定' : '见同号记忆';
        // A clue on cooldown still occurs as the same ordinary, numbered
        // memory. Refer to that surviving row without waking the reminder.
        if (!ref && row.kind === 'thread' && row.factId && covered('fact')) ref = '见同号记忆';
        if (!ref && row.kind === 'promise' && row.factId && covered('fact')) {
            const source = exact.find(v => v.kind === 'fact');
            const short = source?.line.match(/\| id=(f\d+)\] /)?.[1];
            if (short) ref = '见角色记忆' + short;
        }
        if (!ref || ref.length > row.body.length) continue;
        data[2] = ref;
        text = text.replace(row.line, () => JSON.stringify(data));
    }
    if (text !== build.text) messages[messages.indexOf(target)] = {...target, content:target.content.replace(build.text, () => text)};
}

function splitMemory(lines, visible, maxPromptChars, priorities = []) {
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
        const key = promiseVersion(row);
        if (!promises.has(key)) promises.set(key, {...row, owners:new Set()});
        for (const id of row.owners) promises.get(key).owners.add(id);
    }
    for (const item of promises.values()) add([...item.owners], item.line);
    for (const row of visible) {
        if (row.kind === 'promise') continue;
        // A promise may cite the exact same text as a selected fact. Keep the
        // dated attribution, thread label and original short ID as a reference.
        const promise = row.factId && row.body && row.line.endsWith(row.body) &&
            [...promises.values()].find(p => p.factId === row.factId && p.floor === row.floor && p.body === row.body &&
                p.line.includes(row.body) && p.owners.size === row.owners.length && row.owners.every(id => p.owners.has(id)));
        if (!promise && row.kind !== 'thread') continue;
        moved.add(row.index);
        const ref = promise && /^[\w:.~-]{1,96}$/.test(promise.id) ? '「' + promise.id + '」' : '';
        add(row.owners, promise ? row.line.slice(0, -row.body.length) + '见上列约定' + ref : row.line);
    }
    const hasFollowup = moved.size > 0;
    for (const row of priorities) {
        if (moved.has(row.index)) continue;
        moved.add(row.index);
        add(row.owners, '〔本轮相关〕' + row.line);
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
        if (line === '【⭐ 核心记忆（常驻置顶）】：') return kept.some(s => /^⭐ \d+\. \[/.test(s));
        if (line === '【同场角色共有事实（按发生先后从早到晚排列）】：') return kept.some(s => /^- (?:⭐ )?\[.* 共知.*\| id=/.test(s));
        if (/^【[^】]+ 的当前有效认知子图（.*）】：$/.test(line)) return kept.some(s => /^\d+\. \[.*\| id=/.test(s));
        return true;
    }).join('\n');
    const room = maxPromptChars - memory.length - 1;
    // TRANS-AM merges static system messages at the start of the request.
    // Its existing dynamic marker keeps the reminder after the story instead.
    const title = (hasFollowup ? heading : memoryHeading) + '[TA_DYNAMIC]';
    const linesForFocus = [hasFollowup ? title + '仅署名者按本人所知自然回应，勿强推履约或揭晓。'
        : title + '按本人所知自然回应，不复述清单。'];
    for (const group of groups.values()) linesForFocus.push('<private_memory of="' + group.names + '">', ...group.lines, privateClose);
    const focus = linesForFocus.join('\n');
    if (focus.length <= room) return {memory, focus};
    // With just one audience a short explicit scope is enough. Never cut a
    // line or remove the name to fit. Separate audiences keep their tags.
    if (groups.size === 1) {
        const group = groups.values().next().value;
        const short = [title + '仅' + group.names + '知情', ...group.lines].join('\n');
        if (short.length <= room) return {memory, focus:short};
        // Preserve the compact promise fallback for older, tight budgets.
        if (hasFollowup && !priorities.length) {
            const legacy = short.replace('[TA_DYNAMIC]', '');
            if (legacy.length <= room) return {memory, focus:legacy};
        }
    }
    return null;
}

// A compacted history row may itself have been reconstructed from Haro
// grants (including paraphrased backfill facts). Keep the selected near-turn
// account intact. Only shorten an exact, complete Haro projection, never
// the original story, a free-form recap, or someone else's version.
export function compactFocusedRecaps(messages, focus, focusLines, graph, npc) {
    if (!focus || !npc || !focusLines?.length ||
        !messages.some(m => m.role === 'system' && m.content === focus)) return;
    const lines = new Set(focus.split('\n'));
    const byFloor = new Map();
    for (const row of focusLines) {
        if (row.kind !== 'fact' || !row.direct || row.owners.length !== 1 || row.owners[0] !== npc ||
            !lines.has('〔本轮相关〕' + row.line)) continue;
        const fact = graph.facts.get(row.factId);
        if (!fact || fact.messageId !== row.floor || !/^f\d+$/.test(fact.shortId) ||
            fact.content !== row.body || /[<>\r\n]/.test(row.body)) continue;
        const key = '当时所见所做：' + row.body;
        const ref = '见本轮记忆 ' + fact.shortId;
        if (key.length <= ref.length) continue;
        if (!byFloor.has(row.floor)) byFloor.set(row.floor, new Map());
        byFloor.get(row.floor).set(key, ref);
    }
    if (!byFloor.size) return;
    const shorten = (text, floor) => {
        const refs = byFloor.get(floor);
        if (!refs) return text;
        const {visibleLines} = graph.getFloorVisibilityForNpc(floor, npc);
        if (visibleLines.join('；') !== text) return text;
        return visibleLines.map(line => refs.get(line) || line).join('；');
    };
    for (const msg of messages) {
        if (typeof msg.content !== 'string') continue;
        const before = msg.content;
        if (msg.role === 'assistant' && msg.__taHistoryCompacted === true && byFloor.has(msg.__taFloor)) {
            msg.content = before.replace(/^(<ta_record>【历史摘要】\n)([^<>]+)(\n<\/ta_record>)$/u,
                (_, start, text, end) => start + shorten(text, msg.__taFloor) + end);
        } else if (msg.role === 'system' && msg.__taHistoryBackfilled && msg.__taHaroScoped &&
            before.startsWith('【早先历史摘要补充 · 角色认知】\n')) {
            msg.content = before.replace(/^(\[#(\d+) AI\] )([^\r\n]*)$/gm,
                (_, label, n, text) => label + shorten(text, Number(n) - 1));
        }
        if (before !== msg.content && msg.__taRawContentBeforeTransform === before)
            msg.__taRawContentBeforeTransform = msg.content;
    }
}

// Keep the original budgeted memory intact when the active input, scope,
// or remaining room cannot be established. Never introduce a new user role.
export function focusFollowups(messages, {ownMemory, focusLines = [], maxPromptChars, chat, buildHint} = {}) {
    if ((!focusLines.length && !buildHint) ||
        !Number.isFinite(maxPromptChars) || !Array.isArray(messages) || messages.some(m =>
            m.role === 'tool' || m.tool_calls?.length || m.tool_call_id ||
            (m.role === 'system' && typeof m.content === 'string' && (m.content.startsWith(heading) || m.content.startsWith(memoryHeading))))) return null;
    const at = playerIndex(messages, chat);
    if (at < 0) return null;
    const blocks = messages.filter(m => ownMemory && m.role === 'system' && !m.__taHistoryBackfilled &&
        typeof m.content === 'string' && m.content.includes(ownMemory));
    const target = blocks[0];
    const memoryIndex = messages.indexOf(target);
    const valid = blocks.length === 1 && target.content.indexOf(ownMemory) === target.content.lastIndexOf(ownMemory);
    const lines = valid ? ownMemory.split('\n') : [];
    const visible = visibleRows(lines, focusLines);
    const refs = historyReferences(messages, chat, [...focusLines, ...(buildHint?.rows || [])], buildHint?.promiseFacts);
    compactBuild(messages, at, buildHint, visible, refs);
    if (!valid) return null;
    const remapped = new Map(), referencedIds = [], coOwners = new Map();
    for (const row of visible) {
        if (row.kind !== 'promise') continue;
        const key = promiseVersion(row);
        if (!coOwners.has(key)) coOwners.set(key,new Set());
        for (const owner of row.owners) coOwners.get(key).add(owner);
    }
    for (const row of visible) {
        const owners = row.kind === 'promise' ? coOwners.get(promiseVersion(row)) : row.owners;
        const ref = refs.get(evidence({...row, owners}));
        if (!ref || ref.length >= row.body.length || !row.line.includes(row.body) ||
            row.line.indexOf(row.body) !== row.line.lastIndexOf(row.body)) continue;
        const next = row.line.replace(row.body, ref);
        if (row.kind === 'promise') remapped.set(row.line, next);
        else referencedIds.push(row.factId);
        lines[row.index] = row.line = next;
    }
    // Reuse exactly the lines surviving projection, budget and earlier
    // compression. Keep drilled detail rows attached to their parent.
    const reserved = new Set(visible.filter(row => row.kind !== 'fact').map(row => row.factId));
    const priorities = visible.filter(row => row.kind === 'fact' && row.priority > 0 &&
        !reserved.has(row.factId) && !buildHint?.promiseFacts?.has(row.factId) &&
        !referencedIds.includes(row.factId) && !/^\s*↳/.test(lines[row.index+1] || '') &&
        !/<\/?(?:private_memory|haro_chronicles)\b/.test(row.line))
        .sort((a,b) => b.priority - a.priority || b.floor - a.floor || a.index - b.index)
        .slice(0,5);
    // Do not spend extra room to move a single marginal hit. In a tight
    // budget keep the promises first; ordinary lines stay in the main block.
    let result = null;
    for (let size = priorities.length; size >= 2 && !result; --size) {
        result = splitMemory(lines, visible, maxPromptChars, priorities.slice(0,size));
    }
    result ||= splitMemory(lines, visible, maxPromptChars) ||
        ((remapped.size || referencedIds.length) && {memory:lines.join('\n'),focus:''});
    if (!result) return null;
    const current = messages[memoryIndex];
    messages[memoryIndex] = {...current, content:current.content.replace(ownMemory, () => result.memory)};
    if (result.focus) messages.splice(at, 0, {role:'system', content:result.focus});
    if (remapped.size) result.remapped = remapped;
    if (referencedIds.length) result.referencedIds = referencedIds;
    return result;
}
