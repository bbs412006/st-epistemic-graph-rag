import { patchStockFunctions } from './transam_patch_utils.js';

const marker = '/* P33-haro-safe-candidates */';

// Keep one envelope per cited passage. Only the graph can tell whether a
// proposed action has the right evidence. Never let the first guess hide
// another one, and never forward fields other than those cleaned by P32.
export function patchSafeCandidates(source) {
    if (!source.includes('/* P32-haro-review */') || source.includes(marker)) return source;
    return patchStockFunctions(source, {
        createHaroFollowupReview: [['4740:7feff2f1'], fn => fn
            .replace('            if (items.has(key)) continue;\n', '')
            .replace('            items.set(key, item);', [
                '            ' + marker,
                '            const first = items.get(key);',
                '            if (!first) { items.set(key, item); continue; }',
                '            const {floor: _f, kind: _k, quote: _q, alternatives = [], ...base} = first;',
                '            const {floor: _floor, kind: _kind, quote: _quote, ...choice} = item;',
                '            const token = JSON.stringify(choice);',
                '            if (alternatives.length < 11 && ![base, ...alternatives].some(v => JSON.stringify(v) === token))',
                '                (first.alternatives ??= []).push(choice);',
            ].join('\n'))],
    });
}
