import { fingerprint } from './transam_patch_utils.js';

const marker = '/* P33-haro-safe-relations */';

// Embedded in the relationship renderer. Only literal non-negative floor
// numbers are valid, both on the DOM node and on the returned message.
export function relationFloor(value) {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Slot 4 lives outside the narrative. Mirror the display regex's exclusion
// of quoted examples and retain support for tw_hub and escaped closing tags.
export function relationSnapshot(message) {
    if (typeof message !== 'string') return;
    // Match whole blocks in source order. Stripping markup before locating
    // the snapshot could silently alter literal text inside its JSON.
    const tags = /<(thinking|think|thought|cot|\w+_cot|(?:ta|tw)_(?:plan|zh|record|choices|source))\b[^>]*>[\s\S]*?(?:(?:<|&lt;|&#0*60;|&#x0*3c;)\/\1\s*(?:>|&gt;|&#0*62;|&#x0*3e;)|$)|(?<!['"\x60“”‘’])<(ta|tw)_hub\s*>([\s\S]*?)(?:<|&lt;|&#0*60;|&#x0*3c;)\/\2_hub\s*(?:>|&gt;|&#0*62;|&#x0*3e;)/gi;
    let raw;
    for (const match of message.matchAll(tags)) if (match[2]) raw = match[3];
    return raw;
}

// X004 uses a nested, indented function rather than a top-level console
// function. Upgrade only that stock function and leave custom markup intact.
export function patchSafeRelations(source) {
    if (typeof source !== 'string' || source.includes(marker) || !source.includes('transam.relationship.renderer')) return source;
    if (source.match(/\bfunction\s+sync\s*\(/g)?.length !== 1) return source;
    const original = source.match(/^  async function sync\(\) \{[\s\S]*?^  \}/m)?.[0];
    if (!original) return source;
    const fn = original.replaceAll('\r\n', '\n');
    if (fingerprint(fn) !== '3923:12998bc2') return source;
    const updated = fn
        .replace('    busy = true;', [
            '    ' + marker,
            relationFloor.toString().replace(/^/gm, '    '),
            relationSnapshot.toString().replace(/^/gm, '    '),
            '    busy = true;',
        ].join('\n'))
        .replace(/^      let identity;[\s\S]*?^      if \(identity !== chatKey\)/m, [
            '      function chatIdentity() {',
            '        try {',
            "          const api = host?.SillyTavern ?? (typeof SillyTavern !== 'undefined' ? SillyTavern : null);",
            "          const st = typeof api?.getContext === 'function' ? api.getContext() : api;",
            '          return st?.getCurrentChatId?.() ?? st?.chat;',
            '        } catch {}',
            '      }',
            '      const identity = chatIdentity();',
            '      if (identity !== chatKey)',
        ].join('\n'))
        .replace("Number(mes?.getAttribute('mesid'))", "relationFloor(mes?.getAttribute('mesid'))")
        .replace('        let m = mounts.get(id);', [
            '        const current = () => {',
            '          if (stopped) return false;',
            '          if (findHost() !== next || chatIdentity() !== identity) {',
            '            clear();',
            '            return false;',
            '          }',
            "          if (!fallback.isConnected || fallback.closest('.mes') !== mes ||",
            "              relationFloor(mes.getAttribute('mesid')) !== id || (mes.querySelector('.mes_block') ?? mes) !== target) {",
            '            disposeMount(id);',
            '            return false;',
            '          }',
            '          return true;',
            '        };',
            '        let m = mounts.get(id);',
        ].join('\n'))
        .replace('          if (stopped || !fallback.isConnected)\n            continue;', '          if (!current()) return;')
        .replace('Number(x.message_id)', 'relationFloor(x?.message_id)')
        .replace(/^          const raw = row\.message.*$/m, '          const raw = relationSnapshot(row.message);')
        .replace('        } catch (error) {\n          if (m)', '        } catch (error) {\n          if (!current()) return;\n          if (m)');
    return source.replace(original, () => original.includes('\r\n') ? updated.replaceAll('\n', '\r\n') : updated);
}
