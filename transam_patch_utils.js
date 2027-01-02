// Opt in only reviewed versions. The CLI and the in-panel updater must
// agree on the kernel, tier switching and archive contract of a release.
export const usesStratifiedGraph = v => v === '2.1.0.2' || v === '2.1.1.0' || v === '2.1.2.2' || v === '2.2.1' || v === '2.2.1.0';
export const usesScopedWorkflow = v => v === '1.6.0.18' || usesStratifiedGraph(v);
export const usesTierSwitches = v => v === '1.6.0.9' || usesScopedWorkflow(v);
export const usesNativeDice = v => v === '1.5.1.16' || usesTierSwitches(v);
export const isModernPreset = v => v === '1.5.0.9' || usesNativeDice(v);

// Match the shipped functions as LF-normalized UTF-16 without running imported code.
export function fingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length + ':' + (h >>> 0).toString(16);
}

const _patchDiagnostics = [];
const MAX_PATCH_DIAGNOSTICS = 64;

function recordPatchMismatch(entry) {
    _patchDiagnostics.push({ ...entry, at: Date.now() });
    if (_patchDiagnostics.length > MAX_PATCH_DIAGNOSTICS) {
        _patchDiagnostics.splice(0, _patchDiagnostics.length - MAX_PATCH_DIAGNOSTICS);
    }
}

export function getPatchDiagnostics() {
    return _patchDiagnostics.map(x => ({ ...x }));
}

export function clearPatchDiagnostics() {
    _patchDiagnostics.length = 0;
}

// Detailed variant that always reports which function(s) mismatched instead of
// silently returning the original source without diagnostics.
export function patchStockFunctionsDetailed(source, specs, { group = '' } = {}) {
    const names = Object.keys(specs);
    const pattern = new RegExp('^(?:async )?function (' + names.join('|') + ')\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}', 'gm');
    const seen = new Set();
    const mismatches = [];
    for (const [fn, name] of source.matchAll(pattern)) {
        const [allowed] = specs[name];
        const actual = fingerprint(fn.replaceAll('\r\n', '\n'));
        if (seen.has(name)) {
            mismatches.push({ group, name, status: 'duplicate', actual, expected: [...allowed] });
            continue;
        }
        if (!allowed.includes(actual)) {
            mismatches.push({ group, name, status: 'fingerprint_mismatch', actual, expected: [...allowed] });
            continue;
        }
        seen.add(name);
    }
    for (const name of names) {
        if (!seen.has(name) && !mismatches.some(m => m.name === name)) {
            mismatches.push({ group, name, status: 'missing', actual: '', expected: [...specs[name][0]] });
        }
    }
    if (mismatches.length || seen.size !== names.length) {
        for (const m of mismatches) recordPatchMismatch(m);
        return { source, applied: false, matched: seen.size, total: names.length, mismatches };
    }
    const patched = source.replace(pattern, (fn, name) => {
        const next = specs[name][1](fn.replaceAll('\r\n', '\n'));
        return fn.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
    });
    return { source: patched, applied: true, matched: seen.size, total: names.length, mismatches: [] };
}

// A group shares one contract. Never replace just the reader or just the
// writer if a custom preset changed, removed or duplicated a function.
export function patchStockFunctions(source, specs, diagnosticsOrGroup = null) {
    const group = typeof diagnosticsOrGroup === 'string' ? diagnosticsOrGroup : (diagnosticsOrGroup?.group || '');
    const res = patchStockFunctionsDetailed(source, specs, { group });
    if (diagnosticsOrGroup && typeof diagnosticsOrGroup === 'object' && Array.isArray(diagnosticsOrGroup.mismatches)) {
        diagnosticsOrGroup.mismatches.push(...res.mismatches);
    }
    return res.source;
}
