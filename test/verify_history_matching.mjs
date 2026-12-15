import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { upgradeHistoryFile } from '../transam_history.js';
import { patchHistoryMatching } from '../transam_history_match.js';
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
      const j = findMatchingMsgIndex(data.messages, cursor, row, forms, summary);
      if (j >= 0) Object.assign(data.messages[j], { __taFloor: i, __taHistoryCompacted: true });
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
for (const version of ['1.5.0.4','1.5.0.9']) {
    const dist = new URL('../dist/TRANS-AM-v' + version + '-haro.json', import.meta.url);
    if (!fs.existsSync(dist)) continue;
    const result = await upgradeHistoryFile(fs.readFileSync(dist, 'utf8'));
    const scripts = JSON.parse(result.json).extensions.tavern_helper.scripts;
    const source = scripts.find(s => s.content?.includes('P19-recent-narrative')).content;
    assert.match(source, /P20-recent-alignment/, '面板升级必须包含新的定位逻辑');
    assert.equal((await upgradeHistoryFile(result.json)).historyChanged, false);
    const start = source.indexOf('function readHistoryFloors(');
    const end = source.indexOf('  const hasImageOrChatu8Payload', start);
    assert.ok(start > 0 && end > start);
    exercise(source.slice(start, end), true);
}
console.log('verify_history_matching: ok');
