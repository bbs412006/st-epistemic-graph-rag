// Only a fresh reply may contain alternative drafts from a single generation.
// The kernel's delayed cleanups also visit earlier turns and unselected swipes.
// They must never discard a committed segment just because Continue added a
// second <ta_record>. Keep all the existing trailing-audit and tag cleanup.
const MARK = '/* haro-bridge v1 preserve-continued-segments */';

export function patchContinuation(source) {
    if (source.includes(MARK) || !source.includes('function taConvergeDuplicateStoryAndAuditDrafts(')) return source;
    let result = source;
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
    const prefix = prior.every((p,i) => parts[i] && norm(parts[i][1]) === norm(p[1]));
    if (prefix && parts.length === prior.length) return null;
    let offset = 0;
    if (received.startsWith(original)) {
        offset = original.length;
    } else if (prefix) {
        const last = parts[prior.length - 1];
        const after = last.index + last[0].length;
        const start = received.slice(after).search(/<ta_(?:zh|source|time|plan|en|ja)\b/i);
        if (start < 0) return null;
        offset = after + start;
    } else if (parts.length !== 1) {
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
    if (source.includes('function protectClosedContinuation(') || !source.includes('let planContinueRun = null;')) return source;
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
