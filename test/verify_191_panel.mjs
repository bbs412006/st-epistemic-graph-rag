import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchFollowupPanel } from '../transam_followup_panel.js';

const marker = '/* P31-haro-followup-panel */';
const file = process.env.HARO_PANEL_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.0.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
const original = file && JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    .extensions.tavern_helper.scripts.find(s => s.content?.includes('async function mutatePendingLedger(')).content;
const patched = original && patchFollowupPanel(original).replaceAll('\r\n', '\n');

test('未决管理整组升级，保留定制脚本，重复运行不叠加监听或卡片', () => {
    const custom = 'function refreshHaroBridgeCard() {}\nasync function mutatePendingLedger() {}';
    assert.equal(patchFollowupPanel(custom), custom);
    if (!original) return;
    assert.ok(patched.includes(marker));
    new vm.Script(patched);
    assert.equal(patchFollowupPanel(patched), patched);
    assert.equal(patchFollowupPanel(original.replace(/\r?\n/g, '\r\n')), patched.replaceAll('\n', '\r\n'));
    assert.match(patched, /function refreshHaroBridgeCard\(\) \{\n  if .*refreshHaroPendingCard\(\);/);
    assert.match(patched, /function onSummaryChatChanged\(\) \{\n  pendingOwnerEpoch\+\+;/);
    if (original.includes(marker)) return;
    const edited = original.replace('清空未决', '手动清空未决');
    assert.notEqual(edited, original);
    assert.equal(patchFollowupPanel(edited), edited);
    assert.equal(patchFollowupPanel(original + '\nfunction refreshHaroBridgeCard() {}'), original + '\nfunction refreshHaroBridgeCard() {}');
});

// Use only the shipped card and progress functions if a local preset is
// available. The embedded handlers can also run alone in a clean checkout.
const moduleText = readFileSync(new URL('../transam_followup_panel.js', import.meta.url), 'utf8');
const handlersStart = moduleText.indexOf('function installHaroFollowupCard(');
const handlersEnd = moduleText.indexOf('export function patchFollowupPanel(');
assert.ok(handlersStart >= 0 && handlersEnd > handlersStart, 'transam_followup_panel.js embedded handlers boundary not found');
const handlers = moduleText.slice(handlersStart, handlersEnd);
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(linked = true) {
    const log = { mutations:0, legacyReads:0, loads:0, writes:0, nav:[], requests:[] };
    class Element {
        style = {};
        attrs = {};
        children = [];
        disabled = false;
        append(...nodes) { this.children.push(...nodes); log.mutations++; }
        replaceChildren(...nodes) { this.children = nodes; log.mutations++; }
        setAttribute(key, val) { this.attrs[key] = val; log.mutations++; }
        removeAttribute(key) { delete this.attrs[key]; log.mutations++; }
        set textContent(val) { this.replaceChildren(val); }
        get textContent() { return this.children.map(c => c.textContent ?? c).join(''); }
    }
    const doc = { createElement:() => new Element(), createTextNode:text => text };
    const chat = { id:'A', chat:[], getCurrentChatId:() => chat.id };
    const book = [{name:'旧账本', enabled:true, content:'旧清单文本'}];
    const bridge = {
        followupOverview:id => { log.requests.push(id); return id === 'A' ? {pending:2, threads:3} : null; },
        openCenter:tab => log.nav.push(tab),
    };
    const env = {
        doc, host:{__haroMemory__:bridge}, linked, haroOwnsFollowups:() => env.linked,
        root:{hidden:false}, consoleTab:'summary', quickBusy:false, quickDisposed:false,
        bigSummaryContext:() => chat, summaryChatScope:() => chat.id,
        summaryProgress:{}, summaryStatus:{}, summaryFailure:assert.fail, renderSummaryRunState() {},
        closePanel:async () => { log.nav.push('close'); env.root.hidden = true; },
        bigSummaryBusy:false, pendingWriteBusy:false, bigSummaryPendingName:book[0].name, bigSummaryKey:'ta',
        ensureSummaryBranchIsolation:async () => {}, resolveActiveSummaryBookName:() => ({bookName:'A'}),
        isOwnedSummaryBook:() => true, bigSummaryRows:() => [], orphanedSummaryFloors:() => [],
        bigSummaryPendingEntry:entries => { log.legacyReads++; return entries[0]; },
        extractPendingLines:text => [text], formatPendingEntryContent:lines => lines.join('\n'),
        resolveThFn:name => name === 'getWorldbook'
            ? async () => { log.loads++; return book; }
            : async (_, update) => { log.writes++; return update(book); },
    };
    let card;
    if (patched) {
        card = patched.slice(patched.indexOf('let lastPendingBook = [];'), patched.indexOf('const summaryActions =')) +
            patched.slice(patched.indexOf('const pendingCard ='), patched.indexOf('const summaryLogsBtn ='));
    } else {
        for (const name of ['pendingCard','pendingHead','pendingTitleWrap','pendingCountBadge','pendingClearBtn','pendingList','pendingReadOnlyNote']) env[name] = new Element();
        env.pendingHead.append('当前未决事项');
        env.pendingCard.append(env.pendingHead);
        Object.assign(env, {
            lastPendingBook:[], lastPendingReadOnly:false, pendingOwnerEpoch:0,
            renderSummaryPendingCard(entries) { env.lastPendingBook = entries; env.bigSummaryPendingEntry(entries); },
            refreshSummaryProgress:async () => { log.loads++; env.renderSummaryPendingCard(book); },
        });
        card = handlers + '\nconst refreshHaroPendingCard = installHaroFollowupCard();\nrenderSummaryPendingCard([], false);';
    }
    const api = vm.runInNewContext(card + '\n;({pendingCard, pendingClearBtn, pendingList, refreshHaroPendingCard,' +
        'renderSummaryPendingCard, refreshSummaryProgress, mutatePendingLedger, saved:() => lastPendingBook})', env, {timeout:1000});
    return { env, bridge, book, chat, log, ...api, refresh:api.refreshHaroPendingCard, card:api.pendingCard };
}

test('联动时只读哈啰计数，不读取三红清单，隐藏和重复刷新均不改写界面', async () => {
    const { env, bridge, chat, card, log, refresh, renderSummaryPendingCard, mutatePendingLedger, book, saved } = harness();
    assert.match(card.textContent, /约定与伏笔哈啰管理.*待兑现 2 条 · 未解伏笔 3 条/);
    assert.doesNotMatch(card.textContent, /未决|删除|清空|旧清单文本/);
    const before = log.mutations;
    refresh();
    renderSummaryPendingCard(book, false);
    await mutatePendingLedger(assert.fail);
    assert.equal(log.mutations, before);
    assert.equal(saved().length, 0);
    assert.equal(log.legacyReads + log.writes + log.loads, 0);
    env.root.hidden = true;
    const calls = log.requests.length;
    refresh();
    assert.equal(log.requests.length, calls);
    env.root.hidden = false;
    chat.id = 'B';
    refresh();
    assert.equal(log.requests.at(-1), 'B');
    assert.match(card.textContent, /暂不可用/);
    bridge.followupOverview = () => { throw Error('切聊'); };
    refresh();
    assert.doesNotMatch(card.textContent, /2 条|3 条|未决/);
    bridge.followupOverview = () => ({pending:0, threads:0});
    refresh();
    assert.match(card.textContent, /待兑现 0 条 · 未解伏笔 0 条/);
});

test('查看详情先关闭三红，拒绝关闭或中途换聊时不跨聊天跳转', async () => {
    const { card, env, chat, log, refresh } = harness();
    const open = card.children[0].children[1];
    const close = env.closePanel;
    env.closePanel = async () => {};
    await open.onclick();
    assert.deepEqual(log.nav, []);
    env.closePanel = async () => { chat.id = 'B'; env.root.hidden = true; };
    await open.onclick();
    assert.deepEqual(log.nav, []);
    env.root.hidden = false;
    env.closePanel = close;
    refresh();
    await Promise.all([open.onclick(),open.onclick()]);
    assert.deepEqual(log.nav, ['close', 'followups']);
});

test('暂停后恢复三红，恢复联动时阻止排队中的旧清单删除', async () => {
    const { env, card, log, refresh, saved, book, mutatePendingLedger } = harness();
    env.linked = false;
    refresh();
    await tick();
    assert.match(card.textContent, /当前未决事项/);
    assert.equal(log.loads, 1);
    assert.equal(saved(), book);
    const delayed = mutatePendingLedger(assert.fail);
    env.linked = true;
    refresh();
    await delayed;
    assert.equal(log.writes, 0);
    assert.equal(saved().length, 0);
    env.linked = false;
    refresh();
    await tick();
    const resolve = env.resolveThFn;
    env.resolveThFn = key => key !== 'updateWorldbookWith' ? resolve(key) : async (_, update) => {
        env.linked = true;
        refresh();
        env.linked = false;
        refresh();
        return update(book);
    };
    await mutatePendingLedger(assert.fail, '错误的删除反馈');
    assert.equal(env.pendingWriteBusy, false);
    assert.equal(env.summaryStatus.textContent, undefined);
    env.resolveThFn = resolve;
    await tick();
    await mutatePendingLedger(entry => ({...entry,enabled:false}), '已删除');
    assert.equal(log.writes, 1);
    assert.equal(env.summaryStatus.textContent, '已删除');
    assert.equal(book[0].enabled, true);
});

if (patched) test('联动时不为隐藏的进度条读取总结书，进入大总结页才加载事件', async () => {
    const { env, log, refreshSummaryProgress } = harness();
    env.root.hidden = true;
    await refreshSummaryProgress();
    env.root.hidden = false;
    env.consoleTab = 'quick';
    await refreshSummaryProgress();
    assert.equal(log.loads,0);
    env.consoleTab = 'summary';
    await refreshSummaryProgress();
    assert.equal(log.loads,1);
    assert.equal(log.legacyReads,0);
});

if (patched) test('原预设清空和删除控件失效，先前对话的迟到刷新不能覆盖新状态', async () => {
    const { env, log, chat, saved, refresh, pendingClearBtn, pendingList, refreshSummaryProgress } = harness(false);
    await refreshSummaryProgress();
    const del = pendingList.children[0].children[1];
    let finish;
    env.resolveThFn = () => () => new Promise(resolve => { finish = resolve; });
    const loading = refreshSummaryProgress();
    await tick();
    env.linked = true;
    refresh();
    chat.id = 'B';
    pendingClearBtn.onclick();
    del.onclick();
    finish([{ enabled:true, content:'前聊天迟到内容' }]);
    await loading;
    await tick();
    assert.equal(pendingList.children.length, 0);
    assert.equal(saved().length, 0);
    assert.equal(log.writes, 0);
});
