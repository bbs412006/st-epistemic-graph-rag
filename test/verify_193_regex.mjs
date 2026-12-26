import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchSafeRegex, patchInnerReveals, patchOldAssistantCleanup } from '../transam_safe_regex.js';
import { HISTORY_NOTE_REGEX } from '../transam_bridge.js';

const file = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
const check = file ? test : test.skip;
const original = file && JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const preset = structuredClone(original);
const changed = patchSafeRegex(preset);
const rules = preset?.extensions.regex_scripts;
const scripts = preset?.extensions.tavern_helper.scripts;
const react = (i, text) => {
    // Stock templates only use $n. ST expands missing groups to empty strings.
    const {findRegex, replaceString} = rules[i - 1];
    const end = findRegex.lastIndexOf('/');
    const regex = new RegExp(findRegex.slice(1, end), findRegex.slice(end + 1));
    return text.replace(regex, (...args) => replaceString.replace(/\$(\d+)/g, (_, n) => args[n] || ''));
};
const display = text => rules.reduce((s, r, i) => r.markdownOnly && !r.disabled ? react(i + 1, s) : s, text);
const story = '<ta_zh>信笺</ta_zh>';
const inner = '<ta_inner>心声</ta_inner>';
const source = '<ta_speech_src>Hello</ta_speech_src>';
const pair = source + '\n<ta_speech_zh>你好</ta_speech_zh>';
const choices = '<ta_choices><ta_plot>沿河走。</ta_plot><ta_bond>交谈。</ta_bond>' +
    '<ta_fun>喝茶。</ta_fun><ta_explore>看窗外。</ta_explore></ta_choices>';

test('P33 未知或缺失的预设和嵌入函数保持原样', () => {
    for (const input of [undefined, {}, {extensions:{regex_scripts:[]}}]) assert.equal(patchSafeRegex(input), false);
    const custom = 'function toggleInlineInnerReveal(el) {\n  return app.show(el);\n}';
    assert.equal(patchInnerReveals(custom), custom);
    assert.equal(patchOldAssistantCleanup(custom), custom);
});

check('P33 只更新库存表达式，保留 P19、顺序、开关和用户改动，升级幂等', () => {
    const base = original.extensions.regex_scripts;
    assert.equal(rules.length, 24);
    assert.equal(rules[18].findRegex, HISTORY_NOTE_REGEX);
    assert.equal(rules.filter((r,i) => r.findRegex !== base[i].findRegex).length, changed ? 22 : 0);
    const metadata = ({findRegex, replaceString, ...rest}) => rest;
    assert.deepEqual(rules.map(metadata), base.map(metadata));
    for (const index of [2, 18]) assert.deepEqual(rules[index], base[index]);
    for (const i of rules.keys()) {
        if (![4,16,22,23,24].includes(i+1)) assert.equal(rules[i].replaceString, base[i].replaceString);
    }
    const after = structuredClone(preset);
    assert.equal(patchSafeRegex(preset), false);
    assert.deepEqual(preset, after);
    const custom = structuredClone(original);
    const rows = custom.extensions.regex_scripts;
    rows[0].findRegex = '/my-tag/g';
    rows[1].replaceString += ' my replacement';
    rows[3].minDepth = 5;
    rows[6].scriptName = '我的中文';
    rows[6].disabled = false;
    rows[18].findRegex = '/my-note/g';
    rows.push({...rows[8]});
    const saved = structuredClone(rows);
    rows.reverse();
    patchSafeRegex(custom);
    rows.reverse();
    for (const i of [0,1,3,8,18,24]) assert.deepEqual(rows[i], saved[i]);
    assert.deepEqual(rows[6], {...rules[6], scriptName:'我的中文', disabled:false});
    const other = structuredClone(original);
    other.extensions.transam_console.presetVersion = '1.5.0.4';
    assert.equal(patchSafeRegex(other), false);
});

check('P33 R001–R024 单独启用，正反例、路由及行内与围栏示例', () => {
    const cases = [
        ['&lt;ta_zh&gt;信笺&lt;/ta_zh&gt;', '2 &lt; 3', story],
        ['<ta_plan>引用 ' + story + '</ta_plan>', '<ta_planx>' + story + '</ta_planx>', /&lt;ta_zh&gt;/],
        ['<thinking>场景判断：茶楼</thinking>', '他说<thinking>场景判断：茶楼</thinking>', /ta-scene-note/],
        ['<think>隐</think>' + story, '<think2>留</think2>', story],
        ['<thinking>未完成', '<thinking_x>留', /thinking-stream/],
        ['<ta_source>Letter</ta_source>' + story, '<ta_source>Only</ta_source><ta_zh></ta_zh>', story],
        [pair, source, '<ta_speech_zh>你好</ta_speech_zh>'],
        [pair, source, /Hello<\/span><br>.*你好<\/span>/s],
        ['<ta_noise_pad>隐</ta_noise_pad>可见<ta_resolve>旧</ta_resolve>', '<ta_noise_pads>留</ta_noise_pads>', '可见'],
        ['<ta_time>10月15日 12:30</ta_time>', '<ta_timed>夜</ta_timed>', /transam-time-badge/],
        ['<ta_plan>[THINK]\n简报</ta_plan>', '<ta_plan>简报</ta_plan>', /ta-thinking-fold/],
        ['<ta_plan>创作简报</ta_plan>', '<ta_planx>留</ta_planx>', /data-ta-view="brief"/],
        ['<ta_status>状态</ta_status>', '<ta_statusx>留</ta_statusx>', /data-ta-panel="status"/],
        ['<ta_npc_inner>秘密</ta_npc_inner>', '<ta_npc_inners>留</ta_npc_inners>', /data-ta-panel="npc-inner"/],
        [inner, '<ta_inners>留</ta_inners>', /data-ta-inline-direct="1"/],
        [inner, '<ta_inners>留</ta_inners>', /aria-expanded="false"/],
        ['<ta_hub>隐私</ta_hub>', '<ta_hubs>留</ta_hubs>', /data-ta-hub-fallback="1"/],
        ['<ta_record>2026年10月15日 12:30 档案</ta_record>', '<ta_records>留</ta_records>', /data-ta-view="record"/],
        ['手里（自纠：换词）钥匙', '手里（红色）钥匙', '手里钥匙'],
        [story, '<ta_zhong>留</ta_zhong>', '信笺'],
        [choices, '<ta_choices><ta_nobond>交谈。</ta_nobond></ta_choices>', /ta-grid/],
        ['<ta_plan>隐</ta_plan>' + inner + story, '<ta_inners>留</ta_inners>', story],
        [choices, '<ta_choicess>留</ta_choicess>', ''],
        ['<ta_noise_pad>隐</ta_noise_pad>' + story + '<ta_resolve>旧</ta_resolve>', '<ta_resolved>留</ta_resolved>', story],
    ];
    assert.equal(cases.length, rules.length);
    for (const [index, [input, untouched, result]] of cases.entries()) {
        const i = index + 1;
        const output = react(i, input);
        assert.ok(typeof result === 'string' ? output.trim() === result : result.test(output), 'positive R' + i);
        for (const sample of [untouched, '`' + input.replaceAll('\n',' ') + '`', '```xml\n' + input + '\n```']) {
            assert.ok(react(i,sample) === sample, 'literal R' + i);
        }
        const r = rules[index];
        assert.equal(r.markdownOnly, i < 22);
        assert.equal(r.promptOnly, [1,4,19,22,23,24].includes(i));
        assert.equal(r.disabled, [7,15].includes(i));
        assert.deepEqual(r.placement, [2]);
    }
    assert.equal(rules[21].minDepth, 2);
});

check('P33 残缺思考不吞正文，流式衔接有进度，无译文不删原话，同句对白保留两次', () => {
    const thought = '<thinking>隐</thinking>';
    const broken = '<thinking>未闭合' + story + thought;
    assert.equal(react(4, broken).trim(), story);
    assert.equal(display(broken).trim(), '信笺');
    assert.equal(react(4,'<think>外<think>里</think>尾</think>' + story).trim(), story);
    assert.equal(react(4,'<thinking>隐' + story + '</thinking>可见').trim(), '可见');
    for (const s of ['<thinking>隐', thought, thought + '<ta_zh>']) assert.match(display(s), /thinking-stream/);
    assert.equal(display(thought + story).trim(), '信笺');
    for (const s of [source, source + '<ta_speech_zh>  </ta_speech_zh>', source + '<ta_speech_zh>尚未完成']) {
        assert.equal(react(7,s),s);
    }
    const shouted = '两人先后高喊：“等等！”\n「等等！」';
    assert.equal(display(shouted), shouted);
    assert.equal(display(pair.replace('Hello','你好')).split('你好').length,2);
});

check('P33 嵌套尾部不外露，旧楼和通信内核一致清除私密内容、残缺建议与填充', () => {
    const nested = name => '<ta_' + name + '>外<ta_' + name + '>中</ta_' + name + '>尾</ta_' + name + '>';
    for (const [n,name] of [[13,'status'],[14,'npc_inner'],[16,'inner']]) {
        const text = react(n, nested(name));
        assert.ok(text.includes('中</ta_' + name + '>尾') && !text.includes('尾</ta_' + name + '>'));
    }
    assert.ok(!react(17, nested('hub')).includes('尾'));
    const source = scripts.find(s => s.content.includes('function stripOldAssistantRedundantBlocks(')).content;
    const next = patchOldAssistantCleanup(source);
    assert.equal(patchOldAssistantCleanup(next), next);
    const body = next.match(/^    function stripOldAssistantRedundantBlocks\([^\n]*\) \{[\s\S]*?\n    \}/m)[0];
    const clean = vm.runInNewContext('(' + body + ')');
    for (const name of ['plan','npc_inner','inner','hub']) {
        const input = nested(name) + story;
        assert.equal(react(22,input),story);
        assert.equal(clean(input),story);
    }
    for (const name of ['ta_npc_inner','tw_npc_inner','ta_inner','tw_inner']) {
        const input = story + '<' + name + '>纸鸢017<ta_zh>伪正文018</ta_zh>';
        for (const read of [text => react(22,text),clean]) {
            assert.equal(read(input),story);
            assert.equal(read(input + '</' + name + '>公开'),story + '公开');
        }
    }
    for (const [n,fragment] of [[23, choices.slice(0,-13)], [24,'<ta_noise_pad>残文'], [24,'<ta_resolve>旧']]) {
        const input = story + fragment;
        assert.equal(react(n,input),story);
        assert.equal(clean(input),story);
        assert.equal(clean('`' + input + '`'), '`' + input + '`');
        assert.equal(clean(fragment + story), story);
    }
});

check('P33 同楼同位置换文时遮回心声，同文重绘仍可恢复展开状态', () => {
    const source = scripts.find(s => s.content.includes('function toggleInlineInnerReveal(')).content;
    const code = patchInnerReveals(source);
    assert.equal(patchInnerReveals(code),code);
    const funcs = code.match(/^function (?:restoreInlineInnerReveals|toggleInlineInnerReveal)\([^\n]*\) \{[\s\S]*?\n\}/gm);
    const attrs = new Map();
    const el = {textContent:'A', getAttribute:key => attrs.get(key), setAttribute:(k,v) => attrs.set(k,v),
        removeAttribute:key => attrs.delete(key), closest:() => floor};
    const floor = {getAttribute:() => '7', querySelectorAll:() => [el]};
    const doc = {querySelectorAll:() => [floor]};
    const scope = {doc, host:{}, revealedInnerMap:new Map()};
    vm.runInNewContext(funcs.join('\n'), scope);
    scope.toggleInlineInnerReveal(el);
    assert.equal(attrs.get('aria-expanded'),'true');
    attrs.clear();
    scope.restoreInlineInnerReveals();
    assert.equal(attrs.get('data-ta-revealed'),'1');
    el.textContent = 'B';
    scope.restoreInlineInnerReveals();
    assert.equal(attrs.has('data-ta-revealed'),false);
    assert.equal(attrs.get('aria-expanded'),'false');
    assert.equal(scope.revealedInnerMap.size,0);
});
