// Patch existing 1.5.0.4 entries in place. The console compares the live
// row with its factory text on a tier change and saves differences as overrides.
const continuity = 'ta-character-continuity';
const history = 'ta-history-window';
const authority = "HARO KNOWLEDGE AUTHORITY: When [HARO CHARACTER KNOWLEDGE] is present in context, each character's known facts are strictly governed by it; omit unlisted private facts even if mentioned in global summaries.";
const scopedAuthority = 'HARO KNOWLEDGE AUTHORITY: Apply [HARO CHARACTER KNOWLEDGE] to its named recipients. It governs private recall over global summaries. Omission alone cannot erase direct experience.';

// Length and FNV-1a over the entire original entry (UTF-16, LF, without the
// optional stock P5 trailer). Leave even partially edited entries untouched.
const layouts = {
    [continuity]: { '1398:8b894f92': '4H', '4396:6b14b369': '4C', '4534:f427491c': '4A' },
    [history]: { '1653:91b5204b': '4H', '3234:ca34cab4': '4C', '2737:5c4ba1a3': '4A' },
};

function fingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length + ':' + (h >>> 0).toString(16);
}

const perspective = [
    'Continue from the latest action or line on this branch. Carry movements forward without replay. Update only what changed.',
    'Each person acts on what they last learned, even if now outdated. Forgetting needs a story cause.',
    'Listeners weigh the source and hear only the version told. Repeated hearsay stays secondhand.',
    'In a shared scene, perception still depends on attention, sight and hearing. Match deductions to clues and skills. A pause may prompt a question, never pinpoint a secret.',
    'Narration, summaries, other viewpoints, OOC and unspoken thoughts grant no knowledge. Honor explicit card senses within limits. Avoid invented tells or lucky discoveries. Show memory through choices and speech.',
].join(' ');
const extended = [
    'Keep off-site events unknown to {{user}} until discovered or relayed. Mark that separation in the turn record when enabled.',
    'Characters may investigate or misread a clue through their own biases. Keep guesses tentative until verified.',
].join(' ');

function reviseContinuity(text, layout) {
    if (layout === '4H') {
        return text.replace(/Knowledge stays distinct: .*?(?=Carry promises,)/, perspective + ' ');
    }
    // The two longer editions each repeat the inference rule in a separate paragraph.
    return text.replace(/Distinguish fact, inference, rumor, and unknown; .*?(?=Explicitly carry forward relevant past interactions:|Relationship labels or affection scores do not replace event history:)/,
        perspective + ' ' + extended + ' ')
        .replace(/^(?:Knowledge and inference rest only|INFERENCE ENTROPY CAP & PLAUSIBLE MISINTERPRETATION:).*\n/m, '');
}

function reviseHistory(text) {
    // Preserve event provenance when the original floor leaves the recent window.
    return text.replace('older floors summarized beyond 5-floor window still keep card/UI payloads in full; 5-floor window untouched; ', '')
        .replace(/; note witnesses when knowledge scope affects play \(no invented witnesses\)\.|\. When character knowledge scope affects plot[^\n]*?(?= Record every relationship change)/,
            '. When relevant, note who noticed what, who told whom which version, and what remains uncertain. Never invent witnesses.')
        .replace('Record observable acts, leverage, and physical state strictly;',
            'For changes in location, possession or condition, preserve the resulting state and any action still in progress. Record observable acts and leverage;');
}

export function reviseHaroRule(content) {
    if (typeof content !== 'string') return content;
    const lf = content.replace(/\r\n/g, '\n');
    if (fingerprint(lf) !== '2278:756defb0') return content;
    const next = lf
        .replace(/4\. 严格知情授权：[^\n]+/, '4. 逐条授权：present 只说明在场，trackedNpcs 只供登记。只给确实亲历、看见、听见或有明确传递渠道的具名者 grants。可见迹象与隐情分开，看到手抖不代表知道原因。subtle:true 填实际察觉机会 noticedCue。INFERRED 用 basisFactIds 引用本人已有线索，保留不确定性。转述写 sourceNpc，distortedContent 只写听者收到的版本。玩家未说出口的内容不入图。')
        .replace(/5\. 状态演进与无事处理：[^\n]+/, '5. 物品易手、伤势变化等记录最新状态，有可核对的旧事实才填 supersedesFactId（如 f1）。重提约定不算履行。没有新事实时 facts 和 grants 为空数组，仍按实填 present 和 userPresent，别把被提及者算作在场。');
    return content.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
}

function revise(id, content) {
    if (typeof content !== 'string') return content;
    const lf = content.replace(/\r\n/g, '\n');
    const trailer = id === continuity && lf.endsWith('\n' + authority + '\n</ta_rule_character_continuity>');
    const original = trailer ? lf.replace(authority + '\n', '') : lf;
    const layout = layouts[id][fingerprint(original)];
    if (!layout) return content;
    const next = id === continuity
        ? reviseContinuity(lf, layout).replace(authority, scopedAuthority)
        : reviseHistory(lf);
    return content.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
}

export function patchNarrativePrompts(preset) {
    const config = preset?.extensions?.transam_console;
    if (config?.presetVersion !== '1.5.0.4' || !Array.isArray(preset.prompts)) return false;
    let changed = false;
    function update(object, key, id) {
        const current = object?.[key];
        const next = revise(id, current);
        if (next === current) return;
        object[key] = next;
        changed = true;
    }
    for (const id of [continuity, history]) {
        const rows = preset.prompts.filter(row => (row?.id ?? row?.identifier) === id);
        if (rows.length !== 1) continue;
        update(rows[0], 'content', id);
        for (const key of ['common4H4N', 'common4A4C', 'override4A']) {
            update(config.tierPacks?.[key], id, id);
        }
    }
    const memory = preset.prompts.filter(row => (row?.id ?? row?.identifier) === 'ta-haro-memory');
    if (memory.length === 1) {
        const content = reviseHaroRule(memory[0].content);
        if (content !== memory[0].content) {
            memory[0].content = content;
            changed = true;
        }
    }
    return changed;
}
