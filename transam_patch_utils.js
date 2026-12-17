// Match the shipped functions as LF-normalized UTF-16 without running imported code.
export function fingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length + ':' + (h >>> 0).toString(16);
}

// A group shares one contract. Never replace just the reader or just the
// writer if a custom preset changed, removed or duplicated a function.
export function patchStockFunctions(source, specs) {
    const names = Object.keys(specs);
    const pattern = new RegExp('^(?:async )?function (' + names.join('|') + ')\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}', 'gm');
    const seen = new Set();
    for (const [fn, name] of source.matchAll(pattern)) {
        const [allowed] = specs[name];
        if (seen.has(name) || !allowed.includes(fingerprint(fn.replaceAll('\r\n', '\n')))) return source;
        seen.add(name);
    }
    if (seen.size !== names.length) return source;
    return source.replace(pattern, (fn, name) => {
        const next = specs[name][1](fn.replaceAll('\r\n', '\n'));
        return fn.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next;
    });
}
