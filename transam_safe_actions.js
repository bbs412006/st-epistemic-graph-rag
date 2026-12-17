// These scripts are embedded in the companion preset. Match complete P32
// factory copies (UTF-16 FNV-1a, LF) before editing any part of the lifecycle.
function patchStock(source, expected, replacements) {
    if (typeof source !== 'string') return source;
    let text = source.replaceAll('\r\n', '\n');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    if (text.length + ':' + (hash >>> 0).toString(16) !== expected) return source;
    for (const [anchor, replacement] of replacements) {
        const at = text.indexOf(anchor);
        if (at === -1 || at !== text.lastIndexOf(anchor)) return source;
        text = text.replace(anchor, () => replacement);
    }
    return source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text;
}

// Capture the selected revisions, not references to a mutable last message.
// String references keep the check independent of the length of each reply.
function watchStoryBranch(ctx) {
    const { chat, characterId, groupId, name1 } = ctx;
    const id = ctx.getCurrentChatId?.() ?? ctx.chatId;
    const rows = Array.isArray(chat) && chat.map(m => [m, m?.mes, m?.swipe_id, m?.swipes?.[m.swipe_id]]);
    return live => rows && live?.chat === chat && characterId === live.characterId && groupId === live.groupId && name1 === live.name1 &&
        id === (live.getCurrentChatId?.() ?? live.chatId) && chat.length === rows.length &&
        rows.every(([m, text, swipe, selected], i) => m === chat[i] && m?.mes === text &&
            m?.swipe_id === swipe && m?.swipes?.[swipe] === selected);
}

// Only paired quotes are examples. An unfinished line of dialogue must not
// hide a real unclosed story block or a trailing graph update.
function withoutQuotedExamples(text) {
    return text.replace(/“[^“”]*”|「[^「」]*」|『[^『』]*』|‘[^‘’]*’|"(?:\\.|[^"\\])*"|(?<!\w)'[^'\r\n]*'(?!\w)/g, ' ');
}

export function patchSafeContinue(source) {
    const inspect = '  const inspectIncomplete = text => {';
    const end = '      const preStatus = preLast ?';
    const timer = '        const current = context();';
    const generate = "        try { await current.generate('continue', { automatic_trigger: true }); }";
    return patchStock(source, '7512:d683af07', [
        [inspect, ['  /* P33-safe-continue */', watchStoryBranch.toString(), withoutQuotedExamples.toString(), inspect].join('\n')],
        ['    const cleanForZh = text.replace(', '    text = withoutQuotedExamples(text);\n    const cleanForZh = text.replace('],
        ['chatId: st?.getCurrentChatId?.(), previous:', 'chatId: st?.getCurrentChatId?.() ?? st?.chatId, characterId: st?.characterId, previous:'],
        [end, '      const sameBranch = watchStoryBranch(st);\n' + end],
        [timer, timer + '\n        if (serial !== run.serial || !sameBranch(current)) return;'],
        ['serial !== run.serial || current?.chat !== run.chat || current?.getCurrentChatId?.() !== run.chatId',
            'current.chat !== run.chat || current.characterId !== run.characterId || (current.getCurrentChatId?.() ?? current.chatId) !== run.chatId'],
        [generate, '        const canRestore = strippedPlaceholder && watchStoryBranch(current);\n' + generate],
        ['          if (strippedPlaceholder) {', '          if (canRestore && canRestore(context())) {'],
        ['          cancel();', '          if (serial !== run.serial) return;\n          cancel();'],
    ]);
}

export function patchSafeDraw(source) {
    const single = '  const runSingle = args => {';
    const invalidate = "        if (bridge.turnStatus) bridge.turnStatus = '上次调用已失效';";
    const oldGuard = [
        '        const id = ctx.getCurrentChatId?.() ?? ctx.chatId;',
        '        const { chat, characterId } = ctx;',
        '        const user = ctx.chat?.findLast(m => m.is_user && !m.is_system);',
        '        const text = user?.mes, swipe = user?.swipe_id;',
        '        const current = () => {',
        '            const live = context();',
        '            return owner === getOwner() && chat === live?.chat && characterId === live?.characterId',
        '                && id === (live.getCurrentChatId?.() ?? live.chatId)',
        '                && user === live.chat?.findLast(m => m.is_user && !m.is_system)',
        '                && user?.mes === text && user?.swipe_id === swipe && allowed();',
        '        };',
    ].join('\n');
    return patchStock(source, '24092:e889e49a', [
        [single, [
            '  /* P33-safe-draw */', watchStoryBranch.toString(),
            "  const allowPlayerDraw = () => enabled('ta-player-autowrite') && !enabled('ta-player-guard') && !enabled('ta-player-semi');",
            single,
        ].join('\n')],
        ['    const actor = args.actor;', [
            '    const actor = args.actor;',
            "    if (actor === 'player' && (!active?.playerAllowed || !allowPlayerDraw()))",
            "      return error('player_reserved', 'Leave this decision to the player. Do not roll, select, or write a player action.');",
            "    if (actor === 'npc' && typeof args.npc === 'string' &&",
            "        (args.npc.trim() === context()?.name1 || /^(?:\\{\\{user\\}\\}|user|玩家|主角)$/i.test(args.npc.trim())))",
            "      return error('invalid_actor', 'A player decision cannot use an NPC draw.');",
        ].join('\n')],
        [invalidate, '        if (active?.inFlight) active = null;\n' + invalidate],
        [oldGuard, [
            '        const sameBranch = watchStoryBranch(ctx);',
            '        owner.playerAllowed = allowPlayerDraw();',
            '        const current = () => owner === getOwner() && sameBranch(context()) && allowed();',
        ].join('\n')],
    ]);
}
