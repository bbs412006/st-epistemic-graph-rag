// Read and rewrite text parts without modifying non-text multimodal content.

// A provider can split a single tag across text parts. Inspect the entire text
// once, without serializing images, tool calls, or their metadata as prose.
function isTextPart(part) {
    return typeof part?.text === 'string' && ['text', 'input_text', 'output_text'].includes(part.type);
}

export function outgoingText(message) {
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(isTextPart).map(part => part.text).join('');
}

// Only a system header can own an internal request. A player, an old reply
// or a quotation inside an instruction can legitimately repeat these words.
export function isTransAmAuxiliaryMessage(message) {
    if (message?.role !== 'system' || message.__taFloor != null ||
        message.__taHistoryCompacted || message.__taHistoryBackfilled) return false;
    const text = outgoingText(message).trimStart();
    return /^(?:\[TRANS-AM (?:BIG SUMMARY|GRAPH RAG MEMORY) REQUEST\]|\[TA_BIG_SUMMARY_REQUEST\]|TA_BIG_SUMMARY_REQUEST)[ \t]*(?:\r?\n|$)/.test(text) ||
        /^<ta_big_summary_context(?:\s[^>]*)?>[\s\S]*<\/ta_big_summary_context>\s*$/i.test(text);
}

export function replaceOutgoingText(message, change) {
    const content = message.content;
    const before = outgoingText(message);
    const transform = typeof change === 'function' ? change : null;
    const next = transform ? transform(before) : change;
    if (before === next) return;
    if (typeof message.__taRawContentBeforeTransform === 'string') message.__taRawContentBeforeTransform = next;
    if (!Array.isArray(content)) {
        message.content = next;
        return;
    }

    // If there are independent edits on either side of an attachment, keep
    // each in its original part. Never accept a partial match across parts.
    if (transform && content.length > 1) {
        const parts = content.flatMap(part => {
            if (!isTextPart(part)) return [part];
            const text = transform(part.text);
            return text ? [{ ...part, text }] : [];
        });
        if (outgoingText({ content: parts }) === next) {
            message.content = parts;
            return;
        }
    }
    // For a tag split across parts, replace its span in the joined text.
    // Preserve the matching prefix and suffix around the attachments.
    const limit = Math.min(before.length, next.length);
    let start = 0, tail = 0;
    while (start < limit && before[start] === next[start]) start++;
    while (tail < limit - start && before[before.length - tail - 1] === next[next.length - tail - 1]) tail++;
    const end = before.length - tail;
    let replacement = next.slice(start, next.length - tail);
    let offset = 0;
    message.content = content.flatMap(part => {
        if (!isTextPart(part)) return [part];
        const pos = offset;
        offset += part.text.length;
        if (offset < start || pos > end || (offset === start && start !== end)) return [part];
        const text = part.text.slice(0, Math.max(0, start - pos)) + replacement +
            part.text.slice(Math.max(0, end - pos));
        replacement = '';
        return text ? [{ ...part, text }] : [];
    });
}
