import { fingerprint } from './transam_patch_utils.js';

const marker = '/* P33-haro-safe-input */';
const hook = 'if (isStoryPayload && !isCompiledCarrier && !waveCtx.present && (!policy.transAm?.active || policy.transAm?.latestInputAnchor === true)) {';
const call = 'restoreHaroInputTail(body.messages, floor, readLiveChatMessages);';

// Embedded in X006. The host can append a role=user perspective rule after
// the actual turn, even before Haro has a previous reply to arrange. Move
// only this standalone rule, before any Haro reminder, before input encoding.
export function restoreHaroInputTail(messages, floor, live) {
    if (typeof floor?.text !== 'string' || !floor.text.trim() ||
        !Number.isInteger(floor.index) || floor.index < 0 || !Array.isArray(messages)) return;
    let end = messages.length - 1;
    while (messages[end]?.role === 'system') end--;
    const gate = messages[end], player = messages[end - 1];
    if (gate?.role !== 'user' || typeof gate.content !== 'string' || gate.__taFloor != null ||
        gate.__taHistoryBackfilled || gate.__taHistoryCompacted ||
        !/^\s*<ta_rule_epistemic_gate>[^<>]*<\/ta_rule_epistemic_gate>\s*$/.test(gate.content) ||
        player?.role !== 'user' || typeof player.content !== 'string' ||
        player.__taHistoryBackfilled || player.__taHistoryCompacted ||
        (player.__taFloor != null && player.__taFloor !== floor.index)) return;
    if (messages.some(m => m?.role === 'tool' || m?.tool_calls?.length || m?.tool_call_id ||
        m?.function_call || (m !== player && m?.__taFloor === floor.index))) return;
    const source = floor.text.trim(), value = player.content.trim();
    if (value !== source) {
        const name = live()[floor.index]?.name;
        if (typeof name !== 'string' || !name.trim() || !value.startsWith(name)) return;
        const rest = value.slice(name.length);
        if (!/^[：:]/.test(rest) || rest.slice(1).trim() !== source) return;
    }
    // An unmarked copy cannot authorize moving a player's own literal gate.
    if (player.__taFloor == null && (gate.content.trim() === source ||
        messages.some(m => m !== player && m?.role === 'user' && m.__taFloor == null &&
            typeof m.content === 'string' && m.content.trim() === value))) return;
    const reminder = messages[end - 2];
    const before = reminder?.role === 'system' && typeof reminder.content === 'string' &&
        reminder.content.startsWith('【本轮约定与伏笔】') ? end - 2 : end - 1;
    messages.splice(end, 1);
    messages.splice(before, 0, gate);
}

export function hasSafeInput(source) {
    return source.includes(marker) && source.includes(call) && source.includes('function restoreHaroInputTail(');
}

export function patchSafeInput(source) {
    if (source.includes(marker) || source.includes('restoreHaroInputTail')) return source;
    const matches = [...source.matchAll(/^    function prepareRequest\([^\n]*\) \{[\s\S]*?\n    \}/gm)];
    if (matches.length !== 1) return source;
    const [fn] = matches[0];
    if (!['75363:35daecab','77959:4aec376c','77971:1a2d8014','78479:89525428','80497:9edd33f','87207:c572f521'].includes(fingerprint(fn.replaceAll('\r\n', '\n'))) || fn.split(hook).length!==2) return source;
    const eol = fn.includes('\r\n') ? '\r\n' : '\n';
    const helper = restoreHaroInputTail.toString().replaceAll('\r\n', '\n').split('\n').join(eol + '    ');
    const guarded = [
        'if (isStoryPayload && policy.transAm?.active && !isContinueTurnReq && !isArchiveTask &&',
        '            !body.dryRun && !isCompiledCarrier && !waveCtx.present) {',
        '            ' + call,
        '        }',
        '        ' + hook,
    ].join(eol);
    return source.replace(fn, () => '    ' + marker + eol + '    ' + helper + eol + eol +
        fn.replace(hook, () => guarded));
}
