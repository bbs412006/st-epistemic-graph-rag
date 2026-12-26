import { fingerprint, patchStockFunctions, isModernPreset } from './transam_patch_utils.js';

// Identical stock 1.5.0.9 and 1.5.1.16 expressions and replacement templates, including route,
// scope and ID. The user can independently rename, reorder and toggle them.
// 3 already only matches the opening line. 19 remains the shared P19 rule.
const stock = [
    '3119:fbcc957f', ['583:49a4352d', '4697:aae5e5dd'], null, '377:d3bd5211', '707:41c64b02',
    '308:f2bc8757', '292:ccc1e821', '1164:7b6e7f76', '1528:607ee104',
    '989:71d0193', '2057:52dfaeab', '1957:436e5e1c', '1522:8155c6d5',
    '1529:bb390706', '580:ed7ce92c', '648:c371a52f', '1539:ebf2241b',
    '2634:9a01adfb', null, '153:60513456', ['17491:7f14e85c', '20539:b19337bd'],
    ['486:360fd27d', '578:d9a9a91f'], '214:a320aa64', '380:6e56556e',
];
function templateId(r) {
    return fingerprint(JSON.stringify([r.id, r.findRegex, r.replaceString,
        r.markdownOnly, r.promptOnly, r.placement, r.minDepth, r.maxDepth,
        r.runOnEdit, r.substituteRegex, r.trimStrings]));
}

// ST always expands the same replacement string. Matching a code block as
// an alternative would still wrap it in a panel. Test the opening position
// instead, only after a cheap test for the expected tag. No new captures.
const raw = String.raw;
const fence = /(?:```|~~~)/.source;
const gap = /(?:[^`~]|`(?!``)|~(?!~~))*/.source;
const outsideFence = `(?<!^(?:${gap}${fence}${gap}${fence})*${gap}${fence}${gap})`;
const outsideInline = /(?!(?<=(?:^|[\r\n])(?:[^`\r\n]*`[^`\r\n]*`)*[^`\r\n]*`[^`\r\n]*)[^`\r\n]*`)/.source;
// Most turns contain no code. Avoid the fence scan altogether when the
// prefix contains neither delimiter (especially after expanding HTML).
const outside = raw`(?:(?<![\x60~][^\x60~]*)|${outsideFence}${outsideInline})`;
const guard = (source, prefix) => `(?=${prefix})${outside}(?:${source})`;
const literal = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\r\n]*`)/.source;
const fenced = /(```[\s\S]*?(?:```|$))/.source;
const ta = '(?:ta|tw)_';
const quoteGuard = /(?<!['"`“”‘’])/.source;
const story = /<\/?(?:ta|tw)_(?:zh|source)\b|<bbs_start\b/.source;
const tail = story + /|<(?:ta|tw)_(?:record|choices|status|time|graph_delta|plan|hub|npc_inner|resolve|noise_pad)\b|<(?:UpdateVariable|graph_op|StatusPlaceHolderImpl)\b|<!--\s*<tableEdit\b/.source;
const open = name => raw`<${name}\b[^>]*>`;
const close = name => raw`<\/${name}\s*>`;

// JS regular expressions do not recurse. Unroll nested panels, using
// disjoint ordinary-character and child-tag branches. For a broken outer
// tag, stop before the next actual story or update block.
function block(name, { capture = false, stop = story, ending = close(name), partial = true } = {}) {
    const start = open(name);
    const plain = raw`(?!${start}|${ending})[\s\S]`;
    let content = `(?:${plain})*`;
    for (let i = 0; i < 3; i++) {
        content = `(?:${plain}|${start}${content}${ending})*`;
    }
    if (!partial) return start + content + ending;
    // A valid outer pair takes precedence over any quoted story tags
    // inside it. Recover only when no matching closing tag was found.
    const broken = stop ? raw`(?:(?!${stop})[\s\S])*(?=${stop}|$)` : raw`[\s\S]*`;
    if (capture) return start + `(${content}(?=${ending})|${broken})(?:${ending})?`;
    return start + `(?:${content}${ending}|${broken})`;
}

const thought = '(?:thinking|think|thought|cot|[a-zA-Z0-9_]+_cot)';
const choices = /(?<![`=“‘])/.source + block(ta + 'choices', {stop:tail});
const noise = ['noise_pad', 'resolve'].map(type => block(ta + type, {stop:tail})).join('|');
const oldPanels = ['plan','hub','npc_inner','inner'].map(type =>
    (type === 'hub' ? quoteGuard : '') + block(ta + type, {stop: type.endsWith('inner') ? null : tail})).join('|');
const nonEmptyTranslation = /(?=<(?:ta|tw)_speech_zh\b[^>]*>\s*[^<\s](?:(?!<\/?(?:ta|tw)_speech_(?:src|zh)\b)[\s\S])*<\/(?:ta|tw)_speech_zh\s*>)/.source;

function revise(rule, number) {
    const last = rule.findRegex.lastIndexOf('/');
    const original = rule.findRegex.slice(1, last);
    const flags = rule.findRegex.slice(last + 1);
    let source = original;
    let prefix = raw`<${ta}${({10:'time', 11:'plan', 12:'plan', 13:'status', 14:'npc_inner',
        15:'inner', 16:'inner', 17:'hub', 18:'record', 21:'choices'})[number]}\b`;
    switch (number) {
        case 2:
            // 2.1.1.0 extends #2 to thought blocks. Keep nested/second thought openings
            // unescaped so a broken <thinking> before prose cannot pair with a later block
            // or escape an inner <think> opening and leak the trailing tail.
            if (original.includes('<thinking\\b')) {
                for (const name of ['thinking', 'think', 'thought', 'cot', '[a-z0-9_]+_cot']) {
                    source = source
                        .replaceAll('<(?!\\/' + name + '\\s*>)', '<(?!\\/?' + name + '\\b)')
                        .replaceAll('(?!\\/' + name + '\\s*>)', '(?!\\/?' + name + '\\b)');
                }
                source = source.replace(
                    '(?=[\\s\\S]*<\\/[a-z0-9_]+_cot\\s*>)',
                    '(?=[^<]*(?:<(?!\\/?[a-z0-9_]+_cot\\b)[^<]*)*<\\/[a-z0-9_]+_cot\\s*>)'
                );
            }
            return new RegExp('(?:' + source + ')' + outside, flags).toString();
        case 1:
        case 10:
        case 20:
            // Short non-spanning tags: check the end, only on an actual hit.
            return new RegExp('(?:' + (number === 20 ? '(?=<)' : '') + original + ')' + outside, flags).toString();
        case 6:
            return new RegExp(original.replace(fenced,literal), flags).toString();
        case 4:
            prefix = raw`<${thought}\b`;
            source = block(thought, {partial:false}) + '|' +
                open(thought) + raw`(?:(?!${tail}|${close(thought)})[\s\S])*(?=${tail})`;
            // Whitespace alone is safe on the prompt route. Rule 5 can
            // recognize the short gap before the first story token.
            rule.replaceString = '\n\t\n';
            break;
        case 5:
            source = guard(raw`<(${thought})\b[^>]*>((?:(?!${close(thought)}|${tail})[\s\S])*)$`, raw`<${thought}\b`) +
                /|^\s*\n\t\n\s*(?:<(?:ta|tw)_(?:zh|source)\b[^>]*>\s*)?$/.source;
            return new RegExp(source, flags).toString();
        case 7:
            return new RegExp(original.replace(fenced,literal) + nonEmptyTranslation, flags).toString();
        case 8:
            return new RegExp('(?:' + original + ')' + outside, flags).toString();
        case 9: {
            // Keep explicit bilingual pairs. Different quote styles alone
            // are never proof that two utterances are duplicates.
            const first = original.indexOf('|([“');
            const next = original.indexOf(raw`|<\/?(?:ta|tw)_speech_`, first);
            if (first < 0 || next < first) return rule.findRegex;
            source = original.slice(0,first) + original.slice(next);
            return new RegExp(source.replace(fenced,literal), flags).toString();
        }
        case 13: source = block(ta + 'status', {capture:true}); break;
        case 14: source = block(ta + 'npc_inner', {capture:true, stop:null}); break;
        case 15:
        case 16:
            if (number === 16) rule.replaceString = rule.replaceString.replace('$1',
                '<span data-ta-inner-text="1" style="visibility:hidden">$1</span>');
            source = original.slice(0, original.indexOf('<(?:ta|tw)_inner')) +
                block(ta + 'inner', {capture:true, stop:null});
            break;
        case 17:
            source = quoteGuard + block(ta + 'hub', {
                ending: /(?:<|&lt;|&#0*60;|&#x0*3c;)\/(?:ta|tw)_hub\s*(?:>|&gt;|&#0*62;|&#x0*3e;)/.source
            });
            break;
        case 22:
        case 23:
        case 24:
            rule.replaceString = '$1';
            return new RegExp(literal + '|' + [oldPanels, choices, noise][number - 22], flags).toString();
    }
    return new RegExp(guard(source, prefix), flags).toString();
}

export function patchSafeRegex(preset) {
    const rules = preset?.extensions?.regex_scripts;
    if (!isModernPreset(preset?.extensions?.transam_console?.presetVersion) || !Array.isArray(rules)) return false;
    const counts = new Map();
    for (const rule of rules) if (rule?.id) counts.set(rule.id, (counts.get(rule.id) || 0) + 1);
    let changed = false;
    for (const rule of rules) {
        if (!rule?.id || counts.get(rule.id) !== 1) continue;
        const tid = templateId(rule);
        const number = stock.findIndex(expected => Array.isArray(expected) ? expected.includes(tid) : expected === tid) + 1;
        if (!number) continue;
        const next = revise(rule, number);
        if (next === rule.findRegex) continue;
        rule.findRegex = next;
        changed = true;
    }
    return changed;
}

// ST may reuse a floor or replace a node in place on swipe or edit. A
// reveal belongs to the exact text the user opened at that index.
export function patchInnerReveals(source) {
    if (!source || source.includes('/* P33-haro-inner-reveal */')) return source;
    return patchStockFunctions(source, {
        ensureInlineInnerStyle:[['2349:a50458e2'], fn => fn.replace('  const css = [', [
            '  const css = [',
            "    '#chat [data-ta-revealed=\"1\"] [data-ta-inner-text],',",
            "    'html[data-ta-inline-inner-mode=\"show\"] #chat [data-ta-inline-inner] [data-ta-inner-text] { visibility:visible !important; }',"
        ].join('\n'))],
        restoreInlineInnerReveals:[['580:ba6d258'], fn => fn
            .replace('if (set.has(idx)) {', [
                '/* P33-haro-inner-reveal */',
                '        if (!set.has(idx)) return;',
                "        if (set.get(idx) === el.textContent) {"
            ].join('\n'))
            .replace('        }\n      });', [
                '        } else {',
                '          set.delete(idx);',
                "          el.removeAttribute('data-ta-revealed');",
                "          el.setAttribute('aria-expanded', 'false');",
                '        }',
                '      });',
                '      for (const idx of set.keys()) if (idx >= inners.length) set.delete(idx);',
                '      if (!set.size) revealedInnerMap.delete(mid);'
            ].join('\n'))],
        toggleInlineInnerReveal:[['1111:da6307be'], fn => fn
            .replace('set = new Set()', 'set = new Map()')
            .replace('set.add(idx)', 'set.set(idx, el.textContent)')],
    });
}

export function patchOldAssistantCleanup(source) {
    if (!source || source.includes('/* P33-haro-old-assistant */')) return source;
    const blocks = source.match(/^    function stripOldAssistantRedundantBlocks\([^\n]*\) \{[\s\S]*?\n    \}/gm);
    if (blocks?.length !== 1 || fingerprint(blocks[0].replaceAll('\r\n','\n')) !== '501:19adc6a4') return source;
    const clean = new RegExp([literal,oldPanels,choices,noise].join('|'), 'gi');
    const next = [
        '    function stripOldAssistantRedundantBlocks(text) {',
        '        /* P33-haro-old-assistant */',
        "        if (typeof text !== 'string' || !text) return text;",
        "        return text.replace(" + clean + ", '$1');",
        '    }'
    ].join(blocks[0].includes('\r\n') ? '\r\n' : '\n');
    return source.replace(blocks[0], () => next);
}
