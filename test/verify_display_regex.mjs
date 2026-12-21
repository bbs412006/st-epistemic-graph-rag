import assert from 'node:assert/strict';
import {
    DISPLAY_HIDE_FIND_REGEX,
    DISPLAY_HIDE_REGEX_ID,
    DISPLAY_HIDE_SCRIPT_NAME,
    buildDisplayHideRegexScript,
    ensureDisplayHideRegex
} from '../display_regex.js';

function compileStRegex(regexStr) {
    const match = regexStr.match(/^\/([\w\W]+)\/([gimsuy]*)$/);
    assert.ok(match, `regex string must match /pattern/flags: ${regexStr}`);
    return new RegExp(match[1], match[2]);
}

// 1. Contract check
const script = buildDisplayHideRegexScript();
assert.equal(script.id, DISPLAY_HIDE_REGEX_ID);
assert.equal(script.scriptName, DISPLAY_HIDE_SCRIPT_NAME);
assert.equal(script.findRegex, DISPLAY_HIDE_FIND_REGEX);
assert.equal(script.replaceString, '');
assert.equal(script.markdownOnly, true);
assert.equal(script.promptOnly, false);
assert.deepEqual(script.placement, [2]);
assert.equal(script.disabled, false);

// 2. Idempotent registration and preserving user disabled: true
let saveCalls = 0;
const ctx = {
    extensionSettings: {},
    saveSettingsDebounced() { saveCalls++; }
};
assert.equal(ensureDisplayHideRegex(ctx), true);
assert.equal(saveCalls, 1);
assert.equal(ctx.extensionSettings.regex.length, 1);

assert.equal(ensureDisplayHideRegex(ctx), false, 'second call is idempotent and does not save again');
assert.equal(saveCalls, 1);

// User disables the rule manually; even if outdated findRegex triggers update, disabled: true is preserved
ctx.extensionSettings.regex[0].disabled = true;
assert.equal(ensureDisplayHideRegex(ctx), false, 'manual disabled toggle alone does not trigger rewrite');
// Use the actual original stock pattern. A hand-edited rule must survive.
ctx.extensionSettings.regex[0].findRegex = /\s*(?:<ta_graph_delta\b[^>]*>[\s\S]*?(?:<\/ta_graph_delta\s*>|$)|<graph_op\b[^>]*>[\s\S]*?(?:<\/graph_op\s*>|$))/gi.toString();
assert.equal(ensureDisplayHideRegex(ctx), true, 'outdated findRegex updates in place');
assert.equal(saveCalls, 2);
assert.equal(ctx.extensionSettings.regex.length, 1);
assert.equal(ctx.extensionSettings.regex[0].disabled, true, 'user disabled: true is preserved on update');
assert.equal(ctx.extensionSettings.regex[0].findRegex, DISPLAY_HIDE_FIND_REGEX);

// 3. Regex matching behavior
const rx = compileStRegex(DISPLAY_HIDE_FIND_REGEX);

const closedDelta = '故事正文。\n\n<ta_graph_delta>{"facts":[]}</ta_graph_delta>';
assert.equal(closedDelta.replace(rx, ''), '故事正文。');

const streamingDelta = '正在流式输出的正文。\n<ta_graph_delta>{"present":["林东"';
assert.equal(streamingDelta.replace(rx, ''), '正在流式输出的正文。');

const bothTags = '第一段。<ta_graph_delta attr="1">{"facts":[]}</ta_graph_delta >\n<graph_op>{"type":"TELL"}</graph_op >';
assert.equal(bothTags.replace(rx, ''), '第一段。');

const otherTagsPreserved = '<thinking>内部思考</thinking>\n正文内容\n<details><summary>展开</summary>内容</details>\n<ta_graph_delta>{"facts":[]}</ta_graph_delta>';
assert.equal(
    otherTagsPreserved.replace(rx, ''),
    '<thinking>内部思考</thinking>\n正文内容\n<details><summary>展开</summary>内容</details>'
);

console.log('[PASS] verify_display_regex: contract, idempotency, user disabled preservation, and tag hiding passed');
