import { fingerprint, patchStockFunctions } from './transam_patch_utils.js';

// 1.5.1.16 moved blind draws from X003 to the author's X006 preflight.
// Leave sampling, user-selected channel, failure fallback and UI under TRANS-AM.
const marker = '/* P35-haro-native-dice */';
export function hasNativeDiceGuard(code) {
    return code.includes(marker) && code.includes('function haroDiceView(') &&
        code.includes('const view = haroDiceView(parsedBody);') && code.includes('view.check();') && code.includes('/* P35-haro-dice-actors */');
}

// Embedded as a self-contained function in the kernel. Prepare a separate
// view for the optional dice provider. Never mutate the writing messages.
function haroDiceView(body) {
    if (body.dry_run || body.dryRun || /^(quiet|impersonate|continue)$/i.test(body.type || '') ||
        isTransAmGraphRagMemoryRequest(body) || isTransAmBigSummaryRequest(body) ||
        isTransAmUtilityRequest(body)) return null;
    const messages = extractMessagesFromRequest(body);
    const privateHeader = /\[(?:HARO CHARACTER KNOWLEDGE\b|HARO TURN CONSTRAINTS\]|EPISTEMIC GRAPH DELTA\]|TA_RUBY_WRITING\])|【本轮约定与伏笔】/i;
    const linked = !!rootWindow()?.__haroMemory__?.enabled ||
        messages.some(m => privateHeader.test(m.text) || m.text.includes('<ta_rule_haro_memory>'));
    const context = () => typeof resolveStContext === 'function' ? resolveStContext() : null;
    const live = context();
    const chatId = resolveDiceChatId();
    // Ignore a host placeholder or a refreshed array of identical messages.
    // A real continuation, selected candidate, persona or chat change retires the result.
    const stamp = ctx => {
        const rows = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const last = rows.at(-1);
        const end = last && !last.is_system && !last.is_user && ['', '...'].includes(String(last.mes ?? '').trim())
            ? rows.length-1 : rows.length;
        return JSON.stringify([ctx?.characterId,ctx?.name1,ctx?.getCurrentChatId?.(),end,
            rows.slice(Math.max(0,end-DICE_CONTEXT_FLOORS),end)
                .map(m=>[m?.name,m?.mes,m?.swipe_id ?? 0,!!m?.is_user,!!m?.is_system])]);
    };
    const original = stamp(live);
    const check = () => {
        if (resolveDiceChatId() !== chatId || stamp(context()) !== original) {
            throw new DOMException('盲抽期间聊天或回复已换页', 'AbortError');
        }
    };
    const visible = text => {
        text = String(text || '').replace(/&(?:amp;)*(?:lt|it|#0*60|#x0*3c);|＜/gi,'<')
            .replace(/&(?:amp;)*(?:gt|#0*62|#x0*3e);|＞/gi,'>').replace(/<!--[\s\S]*?(?:-->|$)/g,'');
        // Nested or cut-off private blocks must not reopen at a fake story tag.
        const tags = /<(\/?)((?:ta|tw(?:[a-z0-9]{2,4})?)_(?:plan|mind|inner|npc_inner|graph_delta|record|user_record|resolve|choices|source|dice_settled|roll_pool|noise_pad|hub|status)|graph_op|scene_card|thinking|think|thought|cot|UpdateVariable|JSONPatch)\b[^>]*>/gi;
        const stack = [];
        let end = 0, result = '';
        for (const token of text.matchAll(tags)) {
            const tag = token[2].toLowerCase();
            if (!stack.length) result += text.slice(end,token.index);
            if (token[1]) {
                if (tag === stack.at(-1)) stack.pop();
            } else if (!/\/>$/.test(token[0])) stack.push(tag);
            end = token.index + token[0].length;
        }
        return result + (stack.length ? '' : text.slice(end));
    };
    const safe = !linked ? messages : messages.flatMap(m=>{
        if (privateHeader.test(m.text)) return [];
        const text = visible(m.text.replace(/<ta_rule_(?:haro_memory|epistemic_gate)\b[^>]*>[\s\S]*?(?:<\/ta_rule_(?:haro_memory|epistemic_gate)\s*>|$)/gi,''));
        return text.trim() ? [{...m,text}] : [];
    });
    // Include the whole recent input rather than just the head/tail of a
    // repeated user line. Cache keys never contain verbatim dialogue.
    let hash = 2166136261;
    const latest = safe.findLastIndex(m=>m.role==='user');
    if (linked && (latest < 0 || /^\s*(?:\[?\s*OOC\b|\(\s*OOC\b)/i.test(safe[latest].text))) return null;
    const selected = safe.slice(0,latest+1).filter(m=>/^(?:assistant|model|user)$/.test(m.role)).slice(-DICE_CONTEXT_FLOORS);
    const player = Array.isArray(live?.chat) ? live.chat.findLast(m=>m?.is_user && !m.is_system) : null;
    const signature = JSON.stringify([live?.characterId,live?.name1,selected,player?.swipe_id ?? 0]);
    for (let i=0;i<signature.length;i++) hash=Math.imul(hash^signature.charCodeAt(i),16777619);
    return {messages:safe,linked,check,key:signature.length+'-'+(hash>>>0)};
}

export function patchNativeDice(source) {
    if (typeof source !== 'string' || source.includes(marker)) return source;
    const matches = [...source.matchAll(/^    async function maybeRunDiceSubApiBeforePrepare\([^\n]*\) \{[\s\S]*?^    \}/gm)];
    if (matches.length!==1) return source;
    const samplers = [...source.matchAll(/^    function parseAndSampleDiceDecisions\([^\n]*\) \{[\s\S]*?^    \}/gm)];
    if (samplers.length!==1) return source;
    const sampler=samplers[0][0];
    const samplerSig = fingerprint(sampler.replaceAll('\r\n','\n'));
    if (samplerSig!=='9116:7aab9bce' && samplerSig!=='9121:a2a9346a') return source;
    const fn = matches[0][0], lf=fn.replaceAll('\r\n','\n');
    const signature = fingerprint(lf);
    const sharedRunner = signature === '31583:a7b7046' || signature === '33190:57bebe8e'; // 2.1.0.2 / 2.1.1.0
    if (!sharedRunner && signature !== '27143:818a883f') return source;
    let changed = lf
        .replace('        if (parsedBody.dry_run || parsedBody.dryRun) return rawBodyText;',
            '        const view = haroDiceView(parsedBody);\n        if (!view) return rawBodyText;')
        .replace('const allMsgs = extractMessagesFromRequest(parsedBody);','const allMsgs = view.messages;')
        .replace('if (stChat.length > 0) {','if (!view.linked && stChat.length > 0) {')
        .replace(/        const buildRerollCacheKey = \(\) => \{[\s\S]*?        const rerollCacheKey = buildRerollCacheKey\(\);/,
            "        const rerollCacheKey = JSON.stringify([chatId,view.key,allowPlayerDraw]);")
        .replace("            if (err && (err.name === 'AbortError'", "            view.check();\n            if (err && (err.name === 'AbortError'");
    const boundary = 'Use only what each named actor has witnessed or learned. Never use another character’s private knowledge, hidden plans or author notes to weight a reaction. ';
    if (sharedRunner) {
        // All transports and retries use runDiceSubApi. Check before dispatch,
        // after each await and at handoff so stale results never reach the cache.
        changed = changed
            .replace('const allowPlayerDraw = rawBodyText.includes', [
                "const directiveText = view.linked ? view.messages.map(m => m.text).join('\\n') : rawBodyText;",
                '        const allowPlayerDraw = directiveText.includes'
            ].join('\n'))
            .replaceAll("!rawBodyText.includes('<ta_rule_ta_player_guard>')", "!directiveText.includes('<ta_rule_ta_player_guard>')")
            .replaceAll("!rawBodyText.includes('<ta_rule_player_semi>')", "!directiveText.includes('<ta_rule_player_semi>')")
            .replace('extractActiveDirectivesForDiceSubApi(rawBodyText)', 'extractActiveDirectivesForDiceSubApi(directiveText)')
            .replace('content: systemPrompt }', 'content: ' + JSON.stringify(boundary) + ' + systemPrompt }')
            .replace(/^( +)(res = await sendSubApiRequest\([^\n]+\n)/m, '$1view.check();\n$1$2$1view.check();\n')
            .replace(/^( +)(const (?:initialRun|retryRun) = await runDiceSubApi\([^\n]+\n)/gm, '$1$2$1view.check();\n');
    } else {
        changed = changed.replace('Analyze the story context and produce', boundary + 'Analyze the story context and produce')
            .replace(/^( +)(const (?:res|retryRes) = await sendSubApiRequest\([^\n]+\n)/gm, '$1$2$1view.check();\n');
    }
    if (changed.split('view.check();').length !== (sharedRunner ? 7 : 4) ||
        !changed.includes('view.key') || !changed.includes(boundary)) return source;
    const helper = haroDiceView.toString().replaceAll('\r\n','\n').replace(/^/gm,'    ');
    const result = '    '+marker+'\n'+helper+'\n\n'+changed;
    // The retired Haro tool protected the player even if an upstream
    // model labelled their name as an NPC. Keep that check before sampling.
    const protectedSampler=sampler.replaceAll('\r\n','\n')
        .replace('        const settled = [];',[
            '        /* P35-haro-dice-actors */',
            '        const settled = [], seenFocus = new Set();',
            "        const playerName = String(resolveStContext()?.name1 || '').trim().toLowerCase();",
        ].join('\n'))
        .replace('            const rawOptions = Array.isArray(d.options)', [
            "            if (actor === 'npc' && (/^(?:user|\\{\\{user\\}\\}|玩家|主角)$/i.test(who) || (playerName && who.toLowerCase()===playerName))) {",
            '                npcCount--; playerDisallowedCount++; continue;',
            '            }',
            '            const focus = JSON.stringify([actor,who,question]);',
            "            if (seenFocus.has(focus)) { if (actor==='npc') npcCount--; continue; }",
            '            const rawOptions = Array.isArray(d.options)'
        ].join('\n'))
        .replace('            const roll = random10000ForDice();','            seenFocus.add(focus);\n            const roll = random10000ForDice();');
    const replace = (old,next) => old.includes('\r\n') ? next.replaceAll('\n','\r\n') : next;
    return source.replace(fn,()=>replace(fn,result)).replace(sampler,()=>replace(sampler,protectedSampler));
}


// The previous Haro blind mode turned the roll pool OFF. Both native modes
// need that pool. Restore its wrapper, never opt a user into another model
// request solely because an old tool was enabled. Explicit native settings
// remain owned by TRANS-AM.
const migration = '/* P35-haro-dice-migration */';
export function patchDiceMigration(source) {
    if (source.includes(migration)) return source;
    return patchStockFunctions(source,{
        applyFullUserStateSnapshot:[['23389:ae106cd7','23239:54e86d13','24203:ae476283','24477:11538541'], fn => fn.replace(
            /    const snapDiceCfgKey = [\s\S]*?(?=    if \(map\['ta-cot-brief'\])/,
            [
                '    '+migration,
                "    delete map['ta-haro-memory'];",
                "    if (snapshot.promptOrderEnabled['ta-decision-tool'] === true) map['ta-reaction-dice-pool'] = true;",
                ''
            ].join('\n'))],
        ensurePresetUserPrefsMigrated:[['24243:ca940ee','25176:640b0b70','24963:2ddd9778','26001:ca3f4af7','26691:ab30eec9'],fn => fn.replace(
            /    let hasDiceSubApiStore = false;[\s\S]*?(?=    if \(newOrder\) \{)/,
            [
                '    if (oldDecisionToolEnabled) {',
                '      for (const item of [...(newOrder || []), ...targetPreset.prompts]) {',
                "        if ((item.identifier ?? item.id) === 'ta-reaction-dice-pool') item.enabled = true;",
                '      }',
                '    }',
                ''
            ].join('\n'))]
    });
}
export const hasDiceMigration = source => source.includes(migration) &&
    source.includes('if (oldDecisionToolEnabled) {') && !source.includes('writeDiceSubApiConfig({ enabled: true });');
