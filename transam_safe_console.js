import { patchStockFunctions } from './transam_patch_utils.js';

// The export and local restore must agree. A URL can contain its own key,
// and importing a different endpoint must not redirect the local API key.
const stockFields = 'const TA_STITCH_SECRET_KEY_RX = /^(?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|api[_-]?secret|client[_-]?secret|password|passwd)$/i;';
const privateFields = 'custom[_-]?key|(?:custom|base|api)?[_-]?url|authorization|x-(?:goog-)?api-key';

function patchExport(source) {
    const nativeFields = stockFields.replace('key|token|','key|custom[_-]?key|token|');
    const native = source.includes(nativeFields);
    const keyPattern = native ? nativeFields : stockFields;
    if (source.split(keyPattern).length !== 2) return source;
    const updated = patchStockFunctions(source, {
        taStitchRedactSecretsInPlace: [['495:a76f4c2a'], fn => fn],
        taStitchRestoreSecretsInPlace: [['921:746071c7'], fn => !native ? fn : fn.replace(
            '  for (const pk of Object.keys(nextNode)) {', [
                '  // A foreign URL must not receive the local credential on restore.',
                "  for (const name of ['customUrl','baseUrl','apiUrl','url']) {",
                "    if (name in nextNode && (prevNode.customKey || prevNode.apiKey || prevNode.key))",
                "      nextNode[name] = typeof prevNode[name] === 'string' ? prevNode[name] : '';",
                '  }',
                '  for (const pk of Object.keys(nextNode)) {',
            ].join('\n'))],
        extractFullUserStateSnapshot: [native ? ['9581:7b5e31f7', '9945:b6215b8', '10095:db723e18', '10509:220566f3'] : ['9553:acdafa25'], fn => fn.replace(
            "        if (redactSecrets && val && typeof val === 'object') {",
            [
                '        /* P33-haro-export-privacy */',
                '        // Do not fall back to exporting a broken credential store as raw text.',
                "        if (redactSecrets && (k === 'ta-core:self-heal-config:v1' || k === 'ta-core:settings:v1' || k === '__TA_BIG_SUMMARY_V1__:settings'" +
                    (native ? " || k === 'ta-core:dice-subapi-config:v1' || k === 'ta_big_summary_v1:settings'" : '') + ")",
                "            && (!val || typeof val !== 'object' || Array.isArray(val))) continue;",
                "        if (redactSecrets && val && typeof val === 'object') {",
            ].join('\n'))],
    });
    if (updated === source) return source;
    return updated.replace(keyPattern, stockFields.replace('key|', 'key|' + privateFields + '|'));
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
    const native = fn.includes('applySummaryCleanRules(');
    const cleaner = native ? visibleSummaryText.toString()
        .replace('(?:ta|tw)_', '(?:ta|tw(?:[a-z0-9]{2,4})?)_')
        .replace('|graph_delta)', '|graph_delta|dice_settled|roll_pool)') : visibleSummaryText.toString();
    return [
        'function bigSummaryText(row) {',
        '  /* P33-haro-summary-privacy */',
        cleaner.replace(/^/gm, '  '),
        ...(native ? [
            "  let cleaned = visibleSummaryText(String(bigSummaryOriginal(row) ?? ''));",
            "  try { cleaned = applySummaryCleanRules(cleaned, readSummarySettings().cleanRules); } catch {}",
            "  const text = visibleSummaryText(cleaned)",
            String.raw`    .replace(/<\/?tw[a-z0-9]{2,4}_zh\b[^>]*>/gi, "")`
        ] : ["  const text = visibleSummaryText(String(bigSummaryOriginal(row) ?? ''))"]),
        fn.slice(filters),
    ].join('\n');
}

export function patchSafeConsole(source) {
    return patchStockFunctions(patchExport(source), {
        bigSummaryText: [['2433:d4ffe84b','2533:d88e6c76'], patchCleaner],
    });
}

