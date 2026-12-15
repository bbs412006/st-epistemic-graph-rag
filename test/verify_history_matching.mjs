import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { upgradeHistoryFile } from '../transam_history.js';
import { patchHistoryMatching } from '../transam_history_match.js';
import { patchFoldedHistory } from '../transam_history_repair.js';
import { floorStamp, missingFoldedOriginal, rowData } from '../backfill.js';

// Editing the display summary must not invalidate an archive or make the
// original disappear between the native edit event and the preset's sync.
{
    const original = '<ta_zh>白船鸣笛。</ta_zh><ta_record>白船鸣笛。</ta_record>';
    const compact = '<ta_record>【历史摘要】\n船鸣笛。\n</ta_record>';
    const raw = { mes: original, name: '顾澄', swipe_id: 1 };
    const edited = { ...raw, mes: compact.replace('船鸣笛。', '码头有船。'),
        swipe_info: [{}, { extra: { transam_history_window: { compact, original, swipe: 1 } } }] };
    assert.equal(rowData(edited).text, original);
    assert.equal(floorStamp(edited), floorStamp(raw));
    assert.equal(missingFoldedOriginal(edited), false);
    for (const other of [{...edited, mes: compact + '改写正文。'}, {...edited, mes: '正文全改。'},
        {...edited, mes: compact.replace('船鸣笛。', '<ta_zh>另一支。</ta_zh>')}]) {
        assert.equal(rowData(other).text, other.mes);
    }
    assert.equal(missingFoldedOriginal({mes: compact}), true);
    const stale = { ...edited, swipe_id: 0, extra: edited.swipe_info[1].extra };
    assert.equal(missingFoldedOriginal(stale), true);
    assert.equal(rowData(stale).text, stale.mes);
}

// A clean checkout need not include the upstream preset. Run the actual injected
// matcher against the minimum P19 hooks, then against the local preset if present.
const stub = `
  const original = row => row.message;
  const hasBbsLeaf = () => false;
  const buildMatchForms = (row, source, compact) => new Set([source, compact]);
  const extractRowSummary = (rows, i) => rows[i].message.match(/<ta_record>(.*?)<\\/ta_record>/)?.[1] || '';
  const findMatchingMsgIndex = () => -1;
  const haroOwnsHistory = () => false;
  const compactPromptMessages = data => {
    const chat = context().chat, activeRows = getChatMessages(), cutoff = 5;
    let cursor = 0;
    let firstMatchedRowIdx = -1;
    let firstChatMsgIdx = -1;
    for (let i = 0; i < cutoff; i++) {
      const row = activeRows[i], summary = extractRowSummary(activeRows, i);
      const forms = buildMatchForms(row, row.message), probeForms = forms;
      if (!summary) {
        findMatchingMsgIndex(data.messages, cursor, row, probeForms, '');
        continue;
      }
      const mIdx = findMatchingMsgIndex(data.messages, cursor, row, forms, summary);
      if (mIdx >= 0) Object.assign(data.messages[mIdx], { __taFloor: i, __taHistoryCompacted: true });
    }
    /* haro-bridge v1 P9-window-floors */
    if (!foldFloorsOn && firstMatchedRowIdx > 0) return;
  };`;

assert.equal(patchHistoryMatching('const compactPromptMessages = data => {};'), 'const compactPromptMessages = data => {};');
assert.throws(() => patchHistoryMatching(stub.replace('let firstMatchedRowIdx', 'var firstMatchedRowIdx')), /历史定位/);

const record = '<ta_record>沈星进站。</ta_record>';
const action = '<ta_zh>沈星进站。左手递票。</ta_zh>';
const ai = content => ({role: 'assistant', content});
const user = content => ({role: 'user', content});
const rows = Array.from({length: 10}, (_, i) => ({
    message_id: i, role: i % 2 ? 'user' : 'assistant', message: '楼层' + i
}));
rows[0].message = '<ta_zh>第一次进站。</ta_zh>' + record;
rows[1].message = rows[7].message = rows[9].message = '继续。';
rows[2].message += '<ta_user_record>他要求继续。</ta_user_record>';
rows[8].message = action + '<ta_npc_inner>心声。</ta_npc_inner><ta_record>检票中。</ta_record>';
const projected = rows.slice(5).map(({role, message, message_id: floor}) => ({
    floor, role, content: floor === 8 ? action : message
}));
const preset = { prompts: [{id: 'ta-history-window', enabled: true}], extensions: {transam_console: {}} };
const haro = {
    enabled: true,
    recentNarrativeRows: id => id === 'chat' ? projected : [],
    historySummary: (_chat, i) => i === 0 ? '按权限回填。' : ''
};

function exercise(source, real) {
    const patched = patchHistoryMatching(source);
    assert.equal(patchHistoryMatching(patched), patched);
    const script = new vm.Script(patched + '\ncompactPromptMessages(data);');
    const run = (messages, type = 'normal', plugin = haro) => {
        const data = {messages, type};
        script.runInNewContext({
            data, stopped: false, foldFloorsOn: true, key: 'transam_history_window', window: {},
            context: () => ({chat: rows, getCurrentChatId: () => 'chat'}),
            getPreset: () => preset, safeParentDoc: () => ({defaultView: {__haroMemory__: plugin}}),
            getChatMessages: () => type === 'swipe' ? [...rows, {role: 'assistant', message: '旧分支'}] : rows
        }, {timeout: 1000});
        return data.messages;
    };
    for (const type of ['normal', 'regenerate', 'swipe']) {
        const latest = ai(action), last = user('继续。');
        run([ai('【本角色未注意到该段细节】'), user('继续。'), latest, last], type);
        assert.equal(latest.content, action);
        assert.equal(latest.__taHistoryCompacted, undefined, '旧摘要中的短句不能命中近期正文');
        assert.equal(latest.__taFloor, 8);
        assert.equal(last.__taFloor, 9, '由后向前区分相同的玩家输入');
    }
    const transformed = {...ai('编码后的正文'), __taRawContentBeforeTransform: action};
    const tool = {...ai(action), tool_calls: [{}]};
    const backfill = {...ai(action), __taHistoryBackfilled: true};
    run([transformed, tool, backfill], 'continue');
    assert.equal(transformed.__taFloor, 8);
    assert.equal(tool.__taFloor, undefined);
    assert.equal(backfill.__taFloor, undefined);
    const [untagged] = run([ai(action)], 'normal', null);
    assert.equal(untagged.__taHistoryCompacted, undefined, '没有哈啰标注时也不能仅凭摘要子串定位');
    const [old] = run([ai('<ta_zh>正则处理后。</ta_zh>' + record), ai(action)], 'normal');
    assert.equal(old.__taHistoryCompacted, true, '老消息保留完整匹配的存档时仍可压缩');
    assert.equal(old.__taFloor, 0);
    if (patched.includes('P25-recent-recaps')) {
        const original = rows[8].message;
        rows[8].message = action + record;
        // ST may have room for only the final exchange and append media titles
        // after regex processing. Its source row still has the unadorned text.
        for (const fold of [true, false]) {
            preset.extensions.transam_console.foldHistoryFloors = fold;
            for (const type of ['normal', 'swipe', 'regenerate']) {
                const withTitle = rows[8].message + '\n\n[图片：检票口]';
                const recent = ai(withTitle), last = user('继续。');
                run([recent, last], type, null);
                assert.equal(recent.content, withTitle, '旧楼与最新楼摘要相同，附件不能导致最新动作被替换');
                assert.equal(recent.__taHistoryCompacted, undefined);
                assert.equal(recent.__taFloor, undefined, '不能只凭相同摘要推测具体楼号');
                assert.equal(last.__taFloor, 9);
                const exact = ai(rows[0].message);
                run([exact, ai(withTitle), user('继续。')], type, null);
                assert.equal(exact.__taFloor, 0, '有原文可核对时仍能定位旧楼');
                assert.equal(exact.__taHistoryCompacted, true);
            }
        }
        rows[8].message = original;
        delete preset.extensions.transam_console.foldHistoryFloors;
    }
    if (!real) return;
    const last = user('继续。');
    run([last]);
    assert.equal(last.content, '继续。', '截断历史后，旧玩家摘要不能抢占本轮相同输入');
    assert.equal(last.__taFloor, 9);
    preset.extensions.transam_console.foldHistoryFloors = false;
    const filled = run([ai(action), user('继续。')]);
    assert.match(filled[0].content, /按权限回填/);
    assert.equal(filled[0].__taHaroScoped, true);
    assert.equal(filled[1].__taFloor, 8);
    assert.equal(filled[1].content, action);
}

exercise(stub, false);
const previous = '/* haro-bridge v1 P24-folded-history */\n' +
    patchHistoryMatching(stub) + '\n  const recordParts = message => extractRowSummary([{message}], 0);';
const upgraded = patchFoldedHistory(previous);
assert.match(upgraded, /P25-recent-recaps/);
assert.equal(patchFoldedHistory(upgraded), upgraded);
exercise(upgraded, false);

function checkRegeneratedTail(source) {
    const part = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
    const hooks = new vm.Script(part('function readHistoryFloors(', '  const hasImageOrChatu8Payload') +
        part('  const onBbsGenStarted =', '  const onBbsStopWindow =') +
        '\nonBbsGenStarted(data.type, {}, false); updateChat(); compactPromptMessages(data);');
    const compact = '<ta_record>【历史摘要】\n收好。\n</ta_record>';
    const body = '<ta_zh>沈星关上箱子。</ta_zh>';
    const original = body + '<ta_record>收好。</ta_record>';
    for (const folded of [false, true]) {
        for (const state of ['removed', 'retained', 'swipe', 'unrelated']) {
            const chat = [{mes: '早先'}, {is_user: true, mes: '请继续。'},
                {mes: folded ? compact : original, extra: folded ? {
                    transam_history_window: {compact, original, swipe: 0}
                } : {}}, {mes: '即将被替换的旧答。'}];
            const latest = ai(chat[2].mes);
            const data = {type: state === 'swipe' ? 'swipe' : 'regenerate',
                messages: [ai(chat[0].mes), user(chat[1].mes), latest]};
            hooks.runInNewContext({
                data, key: 'transam_history_window', stopped: false, window: {}, bbsTurnStartMs: 0,
                clearBbsRecheckTimers() {}, getPreset: () => preset, safeParentDoc: () => null,
                context: () => ({chat, getCurrentChatId: () => 'branch'}),
                updateChat() {
                    if (state === 'removed' || state === 'unrelated') chat.pop();
                    if (state === 'unrelated') chat[2] = {...chat[2]};
                    if (state === 'retained') data.messages.push(ai(chat[3].mes));
                },
                getChatMessages: () => chat.map((r, message_id) => ({
                    message_id, role: r.is_user ? 'user' : 'assistant', message: r.mes, extra: r.extra
                })),
            }, {timeout: 1000});
            if (state === 'unrelated') {
                assert.equal(latest.__taFloor, undefined, '长度变化不足以证明原回复已经移除');
                continue;
            }
            assert.equal(latest.__taFloor, 2, state + ' 不应漏掉连续助手消息的前一楼');
            assert.equal(latest.content, folded ? body : original);
            if (state === 'retained') assert.equal(data.messages.at(-1).__taFloor, undefined);
        }
    }
}
for (const version of ['1.5.0.4','1.5.0.9']) {
    const dist = new URL('../dist/TRANS-AM-v' + version + '-haro.json', import.meta.url);
    if (!fs.existsSync(dist)) continue;
    const result = await upgradeHistoryFile(fs.readFileSync(dist, 'utf8'));
    const scripts = JSON.parse(result.json).extensions.tavern_helper.scripts;
    const source = scripts.find(s => s.content?.includes('P19-recent-narrative')).content;
    assert.match(source, /P20-recent-alignment/, '面板升级必须包含新的定位逻辑');
    assert.equal(source.includes('P25-recent-recaps'), version === '1.5.0.9');
    if (version === '1.5.0.9') checkRegeneratedTail(source);
    assert.equal((await upgradeHistoryFile(result.json)).historyChanged, false);
    const start = source.indexOf('function readHistoryFloors(');
    const end = source.indexOf('  const hasImageOrChatu8Payload', start);
    assert.ok(start > 0 && end > start);
    exercise(source.slice(start, end), true);
}
console.log('verify_history_matching: ok');
