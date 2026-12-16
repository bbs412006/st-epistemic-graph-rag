// Only a fresh reply may contain alternative drafts from a single generation.
// The kernel's delayed cleanups also visit earlier turns and unselected swipes.
// They must never discard a committed segment just because Continue added a
// second <ta_record>. Keep all the existing trailing-audit and tag cleanup.
const MARK = '/* haro-bridge v1 preserve-continued-segments */';

// A writing brief can mention a literal opening tag. It must not pair with
// the end of a real panel after </ta_plan> and swallow the preceding action.
// The console cleans assistant messages first. The kernel then applies its
// own formatter to chat completions and Google. Keep both sets of switches.
function boundPlanTags(source, isConsole = false) {
    const marker = isConsole ? '/* haro-bridge v1 P25-console-plan-boundaries */' : '/* haro-bridge v1 P25-plan-boundaries */';
    const anchor = isConsole ? 'function enforceNpcInnerOff(data) {' : 'function sanitizeAssistantTextForFormatGuard(rawText, flags, effMvuMode) {';
    const start = source.indexOf(anchor);
    const end = source.indexOf(isConsole ? 'function isCotSlotSelfCheck(' : 'function sanitizeExternalMvuSystemTextForFormatGuard(', start);
    if (source.includes(marker) || start < 0 || end < 0 || start !== source.lastIndexOf(anchor)) return source;
    const original = source.slice(start, end);
    const lt = isConsole ? '(?:<|&lt;|&#0*60;|&#x0*3c;)' : '<';
    const gt = isConsole ? '(?:>|&gt;|&#0*62;|&#x0*3e;)' : '>';
    const bounded = '(?:(?!' + lt + '\\/(?:ta|tw)_plan\\s*' + gt + ')[\\s\\S])*?';
    let patched = original;
    for (const name of isConsole ? ['inner', 'npc_inner'] : ['time', 'inner', 'npc_inner', 'hub', 'choices']) {
        const pattern = '/<(?:ta|tw)_' + name + '\\b[^>]*>[\\s\\S]*?' + lt + '\\/(?:ta|tw)_' + name + '\\s*' + gt + '/gi';
        patched = patched.replace(pattern, () => pattern.replace('[\\s\\S]*?', bounded));
    }
    if (patched === original) return source;
    return source.slice(0, start) + marker + (original.includes('\r\n') ? '\r\n' : '\n') +
        (isConsole ? '' : '    ') + patched + source.slice(end);
}

export function patchContinuation(source) {
    if (!source.includes('function taConvergeDuplicateStoryAndAuditDrafts(')) return source;
    let result = boundPlanTags(source);
    if (source.includes(MARK)) return result;
    function replaceOnce(anchor, replacement) {
        if (result.split(anchor).length !== 2) {
            throw new Error('未能唯一定位三红续写清理逻辑，请核对内核版本。');
        }
        result = result.replace(anchor, () => replacement);
    }

    replaceOnce('function taConvergeDuplicateStoryAndAuditDrafts(str) {',
        MARK + '\n    function taConvergeDuplicateStoryAndAuditDrafts(str, keepSegments = false) {');
    replaceOnce('if (recEndMatches.length >= 2) {', 'if (!keepSegments && recEndMatches.length >= 2) {');
    replaceOnce('} else {\n            const planMatches = [...out.matchAll(',
        '} else if (!keepSegments) {\n            const planMatches = [...out.matchAll(');
    replaceOnce('function stripLeakedInjectedArtifacts(str) {',
        'function stripLeakedInjectedArtifacts(str, keepSegments = false) {');
    replaceOnce('out = taConvergeDuplicateStoryAndAuditDrafts(out);',
        'out = taConvergeDuplicateStoryAndAuditDrafts(out, keepSegments);');

    replaceOnce('function sanitizeLatestChatMessageInPlace() {',
        'function sanitizeLatestChatMessageInPlace(freshIndex = -1) {');
    replaceOnce('stripLeakedInjectedArtifacts(unmaskNSFWTokens(msg.mes, sanitizeUnmaskOpts));',
        'stripLeakedInjectedArtifacts(unmaskNSFWTokens(msg.mes, sanitizeUnmaskOpts), idx !== freshIndex);');
    replaceOnce('stripLeakedInjectedArtifacts(unmaskNSFWTokens(msg.swipes[i], sanitizeUnmaskOpts));',
        'stripLeakedInjectedArtifacts(unmaskNSFWTokens(msg.swipes[i], sanitizeUnmaskOpts), idx !== freshIndex || i !== msg.swipe_id);');
    replaceOnce('stripLeakedInjectedArtifacts(unmaskNSFWTokens(tNode.nodeValue, sanitizeUnmaskOpts));',
        'stripLeakedInjectedArtifacts(unmaskNSFWTokens(tNode.nodeValue, sanitizeUnmaskOpts), true);');
    replaceOnce('const onAfterReply = () => {', 'const onAfterReply = (id, type) => {');
    replaceOnce('                        sanitizeLatestChatMessageInPlace();\n                        setTimeout(sanitizeLatestChatMessageInPlace, 120);',
        "                        const fresh = Number.isInteger(id) && ['normal', 'swipe', 'regenerate'].includes(type);\n" +
        '                        sanitizeLatestChatMessageInPlace(fresh ? id : -1);\n' +
        '                        setTimeout(sanitizeLatestChatMessageInPlace, 120);');
    replaceOnce('const onAfterReplyCoexist = () => {', 'const onAfterReplyCoexist = (id, type) => {');
    replaceOnce('                    onAfterReply();', '                    onAfterReply(id, type);');
    return result;
}

// Native Continue uses a prompt-filtered prefix; this can omit graph tags.
// TwinTail and TRANS-AM both collapse two completed records to the last draft.
// Reconcile the selected branch before either postprocessor or Haro sees it.
export function mergeClosedContinuation(original, received) {
    if (!original || !received || original === received) return null;
    const bodies = s => [...s.matchAll(/<ta_zh\b[^>]*>([\s\S]*?)<\/ta_zh\s*>/gi)];
    const prior = bodies(original);
    if (!prior.length || /<ta_zh\b/i.test(original.slice(prior.at(-1).index + prior.at(-1)[0].length))) return null;
    const parts = bodies(received);
    if (!parts.length) return null;
    const norm = text => text.replace(/\s+/g, ' ').trim();
    /* haro-bridge v1 P25-visible-prefix */
    // ST appends to the prompt copy, where private panels may already have
    // been removed. Compare all public prose but always keep the local source.
    const withoutPrivate = before => {
        const stack = [];
        let start = 0, text = '';
        for (const m of before.matchAll(/<(\/?)((?:ta|tw)_(?:npc_inner|inner|mind|user_record))\b[^>]*>/gi)) {
            const tag = m[2].toLowerCase();
            if (!m[1]) {
                if (!stack.length) text += before.slice(start, m.index);
                stack.push(tag);
            } else {
                if (stack.pop() !== tag) return null;
                if (!stack.length) start = m.index + m[0].length;
            }
        }
        return stack.length ? null : text + before.slice(start);
    };
    const sameBody = (before, after) => {
        const visible = norm(after);
        if (norm(before) === visible) return true;
        if (!visible) return false;
        const text = withoutPrivate(before);
        return text !== null && norm(text) === visible;
    };
    const prefix = prior.every((p,i) => parts[i] && sameBody(p[1], parts[i][1]));
    /* haro-bridge v1 P27-continuation-tail */
    if (prefix && parts.length === prior.length) {
        if (received.startsWith(original)) return null;
        // Native appendFinal can finish just a ledger or an interrupted graph.
        // Match Haro's exact recentWriterText placeholders after the last
        // verified body. Never infer a splice point from a stray closing tag.
        const after = (text, match) => text.slice(match.index + match[0].length);
        const tail = withoutPrivate(after(original, prior.at(-1)));
        const incoming = after(received, parts.at(-1));
        if (!tail) return null;
        let open = null, masked = false;
        const prompt = tail.replace(/<((?:ta|tw)_(?:plan|record|hub|choices|resolve)|ta_graph_delta|graph_op|thinking|think|thought|cot)\b[^>]*>(?:[\s\S]*?<\/\1\s*>|(?:(?!<(?:ta|tw)_(?:zh|source)\b)[\s\S])*)/gi, (block, tag) => {
            if (!/^(?:ta_graph_delta|graph_op|(?:ta|tw)_record)$/i.test(tag)) return '';
            masked = true;
            const opening = '<' + tag + '>';
            const record = /_record$/i.test(tag);
            if (/<\/\w+\s*>$/.test(block)) return opening + (record ? '' : '{}') + '</' + tag + '>';
            if (record) return opening;
            const body = block.slice(block.indexOf('>') + 1);
            open = { tag, body };
            return opening + body.replace(/"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|[^"{}[\],:\s]+/g, value =>
                value.startsWith('"') ? (/^"(?:\\[\s\S]|[^"\\])*"$/.test(value) ? '""' : '"') : '0');
        });
        if (!masked || !incoming.startsWith(prompt)) return null;
        const suffix = incoming.slice(prompt.length);
        if (open) {
            const end = suffix.search(new RegExp('</' + open.tag + '\\s*>', 'i'));
            if (end >= 0) {
                try {
                    const value = JSON.parse(open.body + suffix.slice(0, end));
                    if (!value || typeof value !== 'object' || Object.hasOwn(value, '')) return null;
                } catch { return null; }
            }
        }
        return original + suffix;
    }
    let offset = 0;
    if (received.startsWith(original)) {
        offset = original.length;
    } else if (prefix) {
        const last = parts[prior.length - 1];
        const after = last.index + last[0].length;
        const start = received.slice(after).search(/<ta_(?:zh|source|time|plan|en|ja)\b/i);
        if (start < 0) return null;
        offset = after + start;
    } else if (parts.length !== 1 || /<(?:ta_graph_delta|graph_op)\b[^>]*>\s*\{\s*(?:\}|""\s*:)/i.test(received)) {
        // A masked prefix with mismatching prose is not a fresh segment.
        return null;
    }
    let next = received.slice(offset).trimStart();
    const nextBody = bodies(next)[0];
    if (!nextBody || !nextBody[1].trim()) return null;
    // A restarted reply may echo some or all of the previous paragraph.
    const previous = prior.at(-1)[1].trim();
    if (previous && nextBody[1].trimStart().startsWith(previous)) {
        const tail = nextBody[1].trimStart().slice(previous.length).trimStart();
        if (!tail) return original;
        next = next.replace(nextBody[0], () => '<ta_zh>' + tail + '</ta_zh>');
    }
    const summaries = [];
    const collect = text => text.replace(/<ta_record\b[^>]*>([\s\S]*?)<\/ta_record\s*>/gi, (_, value) => {
        const line = value.trim();
        if (line && !summaries.includes(line)) summaries.push(line);
        return '';
    });
    let kept = collect(original);
    const fresh = collect(next);
    if (/<ta_plan\b/i.test(fresh)) kept = kept.replace(/<ta_plan\b[^>]*>[\s\S]*?<\/ta_plan\s*>/gi, '');
    let merged = kept.trimEnd() + '\n' + fresh;
    if (summaries.length) {
        const last = bodies(merged).at(-1);
        const pos = last.index + last[0].length;
        merged = merged.slice(0,pos) + '\n<ta_record>' + summaries.join('\n') + '</ta_record>' + merged.slice(pos);
    }
    return merged;
}

function protectClosedContinuation(id, type) {
    if (!['continue','appendFinal','append'].includes(type)) return;
    const run = planContinueRun, current = host.SillyTavern?.getContext?.();
    if (!run || current?.chat !== run.chat || current.getCurrentChatId() !== run.chatId ||
        id !== run.chat.length - 1 || run.chat[id] !== run.message || run.message.swipe_id !== run.swipe) return;
    const msg = run.message, text = mergeClosedContinuation(run.original, msg.mes);
    if (!text || run.protected) return;
    run.protected = true;
    const extra = msg.extra ||= {};
    extra.transam_continue_backup = { swipe: run.swipe ?? 0, original: run.original };
    msg.mes = text;
    if (Array.isArray(msg.swipes) && Number.isInteger(run.swipe)) msg.swipes[run.swipe] = text;
    current.updateMessageBlock?.(id, msg);
    current.saveChatDebounced?.();
}

export function patchContinueEvents(source) {
    source = boundPlanTags(source, true);
    if (source.includes('function protectClosedContinuation(')) {
        // Only replace a known stock merger. Its event handlers and
        // the rest of the user's console remain untouched.
        const blocks = source.match(/^function mergeClosedContinuation\(original, received\) \{[\s\S]*?\n\}/gm);
        if (blocks?.length !== 1) return source;
        const old = blocks[0], lf = old.replace(/\r\n/g, '\n');
        const expected = { 2360: 0x02fa747c, 3318: 0x2888712d }[lf.length];
        if (!expected) return source;
        let hash = 2166136261;
        for (let i = 0; i < lf.length; i++) hash = Math.imul(hash ^ lf.charCodeAt(i), 16777619);
        if ((hash >>> 0) !== expected) return source;
        return source.replace(old, () => mergeClosedContinuation.toString()
            .replace(/\r?\n/g, old.includes('\r\n') ? '\r\n' : '\n'));
    }
    if (!source.includes('let planContinueRun = null;')) return source;
    function edit(needle, text) {
        if (source.split(needle).length !== 2) throw new Error('无法定位三红续写事件，请核对控制台版本。');
        source = source.replace(needle, () => text);
    }
    const hook = 'let planContinueRun = null;';
    edit(hook, [hook, mergeClosedContinuation.toString(), protectClosedContinuation.toString()].join('\n'));
    const start = '  planContinueRun = {chat, chatId:current.getCurrentChatId(), message, swipe:message.swipe_id, original:message.mes};';
    edit(start, start + '\n  current.eventSource?.makeFirst?.(current.eventTypes.MESSAGE_RECEIVED, protectClosedContinuation);');
    const registration = '[ctx.eventTypes.MESSAGE_RECEIVED,restoreMalformedTagsOnMessage]';
    edit(registration, '[ctx.eventTypes.MESSAGE_RECEIVED,protectClosedContinuation],' + registration);
    return source;
}
