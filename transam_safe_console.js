import { patchStockFunctions } from './transam_patch_utils.js';

// The export and local restore must agree. A URL can contain its own key,
// and importing a different endpoint must not redirect the local API key.
const stockFields = 'const TA_STITCH_SECRET_KEY_RX = /^(?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|api[_-]?secret|client[_-]?secret|password|passwd)$/i;';
const privateFields = 'custom[_-]?key|(?:custom|base|api)?[_-]?url|authorization|x-(?:goog-)?api-key';

function patchExport(source) {
    if (source.split(stockFields).length !== 2) return source;
    const updated = patchStockFunctions(source, {
        taStitchRedactSecretsInPlace: [['495:a76f4c2a'], fn => fn],
        taStitchRestoreSecretsInPlace: [['921:746071c7'], fn => fn],
        extractFullUserStateSnapshot: [['9553:acdafa25'], fn => fn.replace(
            "        if (redactSecrets && val && typeof val === 'object') {",
            [
                '        /* P33-haro-export-privacy */',
                '        // Do not fall back to exporting a broken credential store as raw text.',
                "        if (redactSecrets && (k === 'ta-core:self-heal-config:v1' || k === 'ta-core:settings:v1' || k === '__TA_BIG_SUMMARY_V1__:settings')",
                "            && (!val || typeof val !== 'object' || Array.isArray(val))) continue;",
                "        if (redactSecrets && val && typeof val === 'object') {",
            ].join('\n'))],
    });
    if (updated === source) return source;
    return updated.replace(stockFields, stockFields.replace('key|', 'key|' + privateFields + '|'));
}

// Embedded inside bigSummaryText. Work on the recovered original, never on
// the stored message. Do not reopen an unfinished private panel at <ta_zh>.
function visibleSummaryText(text) {
    const hidden = /^(?:thinking|think|thought|cot|\w+_cot|(?:ta|tw)_(?:plan|status|hub|record|user_record|choices|npc_inner|inner|noise_pad|source|mind|resolve|graph_delta)|graph_op|style|script|iframe|svg|noscript|UpdateVariable|JSONPatch|VariableUpdate)$/i;
    const tags = /(?:<|＜|&(?:amp;)*(?:lt|it|#0*60|#x0*3c);)(\/?)(\w+)(?:\s(?:[^<>＜&]|&(?!(?:amp;)*(?:lt|it|#0*60|#x0*3c);))*?)?(\/?)(?:>|＞|&(?:amp;)*(?:gt|#0*62|#x0*3e);)/gi;
    const stack = [];
    let end = 0, result = '';
    for (const token of text.matchAll(tags)) {
        const [, close, raw, self] = token;
        if (!hidden.test(raw)) continue;
        const name = raw.toLowerCase(), parent = stack.at(-1);
        if (!parent) result += text.slice(end, token.index);
        // Briefs may name a different panel literally in their instructions.
        if (close) {
            if (parent === name) stack.pop();
        } else if (!self && (parent === name || !/^(?:thinking|think|thought|cot|\w+_cot|(?:ta|tw)_plan)$/.test(parent))) {
            stack.push(name);
        }
        end = token.index + token[0].length;
    }
    return result + (stack.length ? '' : text.slice(end));
}

function patchCleaner(fn) {
    const filters = fn.indexOf('    .replace(/<StatusPlaceHolder');
    return [
        'function bigSummaryText(row) {',
        '  /* P33-haro-summary-privacy */',
        visibleSummaryText.toString().replace(/^/gm, '  '),
        "  const text = visibleSummaryText(String(bigSummaryOriginal(row) ?? ''))",
        fn.slice(filters),
    ].join('\n');
}

export function patchSafeConsole(source) {
    return patchStockFunctions(patchExport(source), {
        bigSummaryText: [['2433:d4ffe84b'], patchCleaner],
    });
}

