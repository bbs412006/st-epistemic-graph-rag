import assert from 'node:assert/strict';
import { patchHistoryHandoff, HISTORY_NOTE_REGEX, upgradeHistoryFile } from '../transam_history.js';
import { patchSendRecovery } from '../transam_history_repair.js';
import { restoreRecentHaroHiddenFloors, GHOST_HIDE_META_KEY } from '../ghost_hide.js';

// A minimal copy of the 1.5.0.4 history hooks. Do not evaluate user-supplied presets.
const template = [
    'let stopped = false;',
    'const owner = Symbol.for("transam.history.window");',
    'function dispose() { stopped = true; }',
    'function readHistoryFloors(preset) { return preset.floors; }',
    'function readFoldHistoryFloors(preset) { return true; }',
    'function computeHistoryCutoff(preset, n) { return Math.floor(Math.max(0, n-preset.floors)/5)*5; }',
    '  const compactPromptMessages = data => {',
    '    const promptCompactOn = true, rows = data.rows;',
    '    if (!promptCompactOn) return;',
    "    const activeRows = data.type === 'swipe' || data.type === 'regenerate' ? rows.slice(0, -1) : rows;",
    '    return activeRows.length;',
    '  };',
    '  host[owner] = dispose;',
    '  function folds() { const preset = getPreset(), promptCompactOn = true;',
    '      const foldFloorsOn = promptCompactOn && readFoldHistoryFloors(preset) && readHistoryFloors(preset) > 0;',
    '      return foldFloorsOn; }',
    '  /* haro-bridge v1 P9-window-floors */'
].join('\n');
const stub = () => ({ extensions: {
    transam_console: { presetVersion: '1.5.0.4', cacheFirst: true },
    tavern_helper: { scripts: [{ content: template }, { content: 'draw must not change' }] },
    regex_scripts: [{ id: 'e149c0de-4f2a-4b8d-9c11-7a6e5d4c0149', disabled: true, placement: [2],
        runOnEdit: true, markdownOnly: true, promptOnly: true, minDepth: null, maxDepth: null,
        substituteRegex: 0, trimStrings: [], replaceString: '$1', findRegex: '/custom/gi' }]
}});
const data = stub();
const unchanged = JSON.stringify(data);
const panel = await upgradeHistoryFile(unchanged);
const updated = JSON.parse(panel.json);
assert.equal(JSON.stringify(data), unchanged);
assert.equal(updated.extensions.regex_scripts[0].findRegex, '/custom/gi');
assert.equal(updated.extensions.tavern_helper.scripts[1].content, 'draw must not change');
assert.equal(panel.filename, 'TRANS-AM-v1.5.0.4-haro.json');
assert.equal((await upgradeHistoryFile(panel.json)).historyChanged, false);
const stock = () => 'ab2529f526a30bff9a6f250e6eb81e415d66cc790a59c7f98d21a4ad14877de2';
assert.equal(patchHistoryHandoff(updated, stock).regex, 'updated');
assert.equal(updated.extensions.regex_scripts[0].disabled, true);
assert.equal(patchHistoryHandoff(updated, stock).regex, 'current');
const re = new RegExp(HISTORY_NOTE_REGEX.slice(1,-3), 'gi');
const clean = s => s.replace(re, '$1');
for (const line of ['他说（别抢话，钥匙在门口）然后离开', '文件（第一人称证词）',
    '纸条写着（不要用“红钥匙”）', '（更正：刚才说的是左手）', '（自纠：<ta_zh>正文</ta_zh>）',
    '`（自检：代码）`']) assert.equal(clean(line), line);
assert.equal(clean('伸手（自纠：换词）拿票(SELF-CHECK: rewrite)'), '伸手拿票');
const broken = stub();
broken.extensions.tavern_helper.scripts[0].content = template.replace('host[owner] = dispose', 'void 0');
assert.throws(() => patchHistoryHandoff(broken, stock), /历史脚本/);
assert.equal(broken.extensions.regex_scripts[0].findRegex, '/custom/gi');
const host = { defaultView: {} };
const config = { floors: 5, prompts: [{ id: 'ta-history-window', enabled: true }] };
const restored = new Function('host', 'safeParentDoc', 'getPreset',
    updated.extensions.tavern_helper.scripts[0].content +
    '\nreturn {dispose, folds, compactPromptMessages};')(host, () => host, () => config);
const start = restored.dispose.recentWindowStart;
assert.equal(start(12), 5);
assert.equal(start(15), 10);
const prompt = (type, role) => restored.compactPromptMessages({ type, rows: [{ role: 'assistant' }, { role }] });
assert.equal(prompt('regenerate','user'), 2);
assert.equal(prompt('swipe','assistant'), 1);
assert.equal(prompt('normal','user'), 2);
assert.equal(restored.folds(), true);
host.defaultView.__haroMemory__ = { enabled: true, historyWindowOwner: 'haro' };
assert.equal(restored.folds(), false);
assert.equal(prompt('normal','user'), undefined);
host.defaultView.__haroMemory__.enabled = false;
assert.equal(restored.folds(), true);
config.floors = 0;
assert.equal(start(15), null);
config.floors = 5;
config.prompts[0].enabled = false;
assert.equal(start(15), null);
config.prompts[0].enabled = true;
restored.dispose();
assert.equal(start(15), null);

const row = (extra = {}) => ({ mes: '正文', is_system: true, extra: { [GHOST_HIDE_META_KEY]: true, ...extra } });
const archived = { ta_big_summary_v1: { batch: 'batch-1' } };
const chat = [row(), row({keep: 1}), { is_system: true }, row({transam_summary_hidden: true}), row(archived),
    { ...row(), swipe_info: [{ extra: archived }] }, row({ manual_hidden: true }),
    { ...row(), swipe_id: 1, swipe_info: [{ extra: archived }, {}] }, row({ [GHOST_HIDE_META_KEY]: 'true' })];
const original = JSON.parse(JSON.stringify(chat));
const changes = [];
assert.deepEqual(restoreRecentHaroHiddenFloors({chat}, 1, {updateDom: (i, flag) => changes.push([i, flag])}), [1, 7]);
assert.deepEqual(changes, [[1,false],[7,false]]);
assert.deepEqual(restoreRecentHaroHiddenFloors({chat}, 1), []);
for (const i of [1,7]) { original[i].is_system = false; delete original[i].extra[GHOST_HIDE_META_KEY]; }
assert.deepEqual(chat, original);
for (const startAt of [-1, '0', null, NaN, 1.5, Infinity]) assert.deepEqual(restoreRecentHaroHiddenFloors({chat}, startAt), []);

// 1.5.0.9 内核的两个延时入口。只运行本地夹具，模拟按钮仍停在“生成中”的状态。
const kernel = `
    function start() {
            runtime.storyGenSeq = (runtime.storyGenSeq || 0) + 1;
    }
    function changeChat() {
            runtime.storyGenSeq = 0;
    }
    function scheduleSendButtonRecovery(delayMs = 1500) {
        setTimeout(() => {
            try {
                if (runtime.disposed || runtime.activeRuns.size > 0) return;
                const doc = hostDocument();
                if (doc.stuck) resolveStContext().activateSendButtons();
            } catch (_) {}
        }, delayMs);
    }
    function createRun() {
        const runId = ++runtime.runSerial;
        const graceful = false, stats = { requestTier: 'story' };
        return () => {
                    if (!graceful && stats.requestTier === 'story') scheduleSendButtonRecovery(1500);
        };
    }
                const onStopAll = () => {
                    for (const r of Array.from(runtime.activeRuns.values())) r.abort();
                    setTimeout(() => {
                        try {
                            const doc = hostDocument();
                            if (doc.stuck) resolveStContext().activateSendButtons();
                        } catch (_) {}
                    }, 1200);
                };
`;
const fixed = patchSendRecovery(kernel);
assert.equal(patchSendRecovery(fixed), fixed);
assert.equal(patchSendRecovery(template), template);
function recovery(source, ms, scenario) {
    const runtime = { runSerial: 0, activeRuns: new Map(), externalYielded: scenario === 'yielded' };
    const timers = [];
    let ended = 0;
    const run = new Function('runtime', 'setTimeout', 'hostDocument', 'resolveStContext',
        source + '\nreturn { start, changeChat, createRun, onStopAll };')(
        runtime, (fn, delay) => timers.push({ fn, delay }), () => ({ stuck: true }),
        () => ({ activateSendButtons() { ended++; } }));
    run.start();
    const settle = run.createRun();
    if (scenario === 'late-settle') run.start(); // 断流请求的结算本身也会延迟 5 秒
    if (ms === 1200) run.onStopAll();
    else settle();
    if (scenario === 'retry') run.start();
    if (scenario === 'other-chat') { run.changeChat(); run.start(); } // storyGenSeq 又等于 1
    if (scenario === 'disposed') runtime.disposed = true;
    if (scenario === 'busy') runtime.activeRuns.set(2, {});
    for (const timer of timers) {
        assert.equal(timer.delay, ms);
        timer.fn();
    }
    return ended;
}
for (const ms of [1200, 1500]) {
    assert.equal(recovery(kernel, ms, 'retry'), 1, '原内核会错误结束刚刚开始的新一轮');
    assert.equal(recovery(fixed, ms, 'stuck'), 1, '同一轮卡住时应恢复发送按钮');
    for (const scenario of ['retry', 'other-chat', 'yielded', 'disposed', 'busy']) {
        assert.equal(recovery(fixed, ms, scenario), 0, ms + ' ' + scenario);
    }
}
assert.equal(recovery(fixed, 1500, 'late-settle'), 0);
console.log('verify_history_handoff: ok');
