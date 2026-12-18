#!/usr/bin/env node
// Update the known embedded P16 function and stock summary ordering only.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { mountRubyWriting, upgradeRubyWriting } from './transam_ruby.mjs';

const [, , input, output] = process.argv;
if (!input || !output) throw Error('用法：node tools/upgrade_transam_ruby.mjs 输入预设.json 新预设.json');
const preset = JSON.parse(readFileSync(input, 'utf8').replace(/^\uFEFF/, ''));
const targets = preset.extensions?.tavern_helper?.scripts?.filter(s => s.content?.includes('/* P16-ruby-writing */'));
if (targets?.length !== 1) throw Error('找不到唯一的 P16 联动脚本');
const script = targets[0];
const source = script.content.replaceAll('\r\n', '\n');
const start = source.indexOf('function mountRubyWriting(');
const end = source.indexOf('})({\n    host, doc, ctx,', start) + 1;
if (start < 0 || end <= start || source.lastIndexOf('function mountRubyWriting(') !== start ||
    start < source.indexOf('/* P16-ruby-writing */') || end > source.indexOf('/* end P16-ruby-writing */')) {
    throw Error('RUBY 函数边界异常，保留原始预设');
}
const installed = source.slice(start, end);
const replacement = mountRubyWriting.toString().replaceAll('\r\n', '\n');
const known = ['a213e5f2b023250cd25de1ffc7cd6305a00b1ebe50e1ac3534022b25b619497e',
    '73bbc8ed6de0ad084a944f1b30541ae472f8a5aa00c25ecf82963df738aff863',
    'b6d0dae79d76924d6aad0cf096db12f22b86e1f4bceff62947927ec71f86a51a',
    '1bfec0e11a35927af4b358af382c1230de03c730311afa6fc6a1d36248e9ce17'];
if (installed !== replacement && !known.includes(createHash('sha256').update(installed).digest('hex'))) {
    throw Error('已有自定义 RUBY 函数，请手动核对改动');
}
script.content = upgradeRubyWriting(script.content);
if (!script.content.replaceAll('\r\n', '\n').includes(replacement)) {
    throw Error('已有自定义调度函数，无法成对升级，保留原始预设');
}
new Script(script.content, { filename: 'TRANS-AM-console.js' });
writeFileSync(output, JSON.stringify(preset, null, 2), { flag: 'wx' });
console.log('已校验 P16 联动函数并保存预设', output);
