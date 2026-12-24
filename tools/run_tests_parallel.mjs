// Fast parallel test runner for Haro architecture and core regression suites.
// Groups node:test files into concurrent batches and runs standalone scripts in parallel.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, 'test');

const args = process.argv.slice(2);
const filter = args.find(a => a.startsWith('--filter='))?.slice('--filter='.length) || '';
const concurrency = Math.max(1, Number(args.find(a => a.startsWith('--concurrency='))?.slice('--concurrency='.length)) || 4);

const allFiles = fs.readdirSync(testDir)
    .filter(f => /^verify_.*\.mjs$/.test(f))
    .filter(f => !filter || f.includes(filter))
    .sort();

const nodeTestFiles = [];
const scriptFiles = [];
for (const f of allFiles) {
    const src = fs.readFileSync(path.join(testDir, f), 'utf8');
    if (/from\s+['"]node:test['"]/.test(src)) nodeTestFiles.push(path.join('test', f));
    else scriptFiles.push(path.join('test', f));
}

function runProcess(cmd, cmdArgs) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(cmd, cmdArgs, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => resolve({ code, ms: Date.now() - started, out, err }));
    });
}

const startedAt = Date.now();
let failed = [];

if (nodeTestFiles.length) {
    console.log(`[test:fast] Running ${nodeTestFiles.length} node:test files (concurrency=${concurrency})...`);
    const res = await runProcess(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...nodeTestFiles]);
    if (res.code !== 0) {
        failed.push({ file: 'node:test batch', code: res.code, tail: (res.out + '\n' + res.err).slice(-2000) });
    } else {
        const summary = res.out.split('\n').filter(l => /^# (tests|pass|fail|duration_ms)/.test(l)).join(' | ');
        console.log(`[test:fast] node:test batch PASSED (${res.ms}ms): ${summary}`);
    }
}

if (scriptFiles.length) {
    console.log(`[test:fast] Running ${scriptFiles.length} standalone verify scripts (concurrency=${concurrency})...`);
    let idx = 0;
    const worker = async () => {
        while (idx < scriptFiles.length) {
            const file = scriptFiles[idx++];
            const res = await runProcess(process.execPath, [file]);
            if (res.code !== 0) {
                failed.push({ file, code: res.code, tail: (res.out + '\n' + res.err).slice(-1000) });
                console.log(`  FAIL ${file} (${res.ms}ms)`);
            } else {
                console.log(`  PASS ${file} (${res.ms}ms)`);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, scriptFiles.length) }, worker));
}

const totalMs = Date.now() - startedAt;
console.log(`[test:fast] Completed in ${(totalMs / 1000).toFixed(1)}s | failures=${failed.length}`);
if (failed.length) {
    for (const f of failed) {
        console.error(`\n--- FAILED: ${f.file} (exit ${f.code}) ---\n${f.tail}`);
    }
    process.exit(1);
}
