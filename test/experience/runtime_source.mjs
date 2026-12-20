// Offline VM tests provide their own ST services, graph and test doubles. Load
// the actual adapter modules into that one sandbox, in dependency order.
// Browser tests separately exercise the native ES imports of the shipped files.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runtimeSource(root = fileURLToPath(new URL('../../',import.meta.url))) {
    const visited = new Set(), sources = [];
    const visit = name => {
        if (visited.has(name)) return;
        visited.add(name);
        const text = readFileSync(resolve(root,name),'utf8');
        if (name!=='index.js' && !text.startsWith('// Haro runtime')) return;
        for (const [,file] of text.matchAll(/^import\b[^;]+?\bfrom\s+['"]\.\/([\w.-]+\.js)['"]/gm)) visit(file);
        sources.push(text.replace(/^import[\s\S]*?;\r?\n/gm,'')
            .replace(/^export \{[^}]*\};$/gm,'').replace(/^export /gm,''));
    };
    visit('index.js');
    return sources.join('\n\n');
}
