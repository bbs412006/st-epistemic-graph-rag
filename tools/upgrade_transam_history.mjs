#!/usr/bin/env node
// Update an existing Haro preset without rebuilding unrelated integration scripts.
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { readFileSync, writeFileSync } from 'node:fs';
import { patchHistoryHandoff } from '../transam_history.js';

const [, , input, output] = process.argv;
if (!input || !output) throw new Error('用法：node tools/upgrade_transam_history.mjs 输入文件.json 输出文件.json');
const preset = JSON.parse(readFileSync(input, 'utf8').replace(/^\uFEFF/, ''));
const report = patchHistoryHandoff(preset, text => createHash('sha256').update(text).digest('hex'));
for (const script of preset.extensions.tavern_helper.scripts) {
    if (script.content?.includes('P20-recent-alignment') || script.content?.includes('P36-haro-tier-gate')) {
        new Script(script.content, { filename: script.name });
    }
}
if (report.regex === 'preserved') console.warn('未匹配原版自纠正则，保留原有设置。');
if (report.tierGateReady === false) console.warn('已保留未识别的分档开关代码，无法确认防全知设置是否独立。');
writeFileSync(output, JSON.stringify(preset, null, 2), { flag: 'wx' });
console.log('已保存', output, report);
