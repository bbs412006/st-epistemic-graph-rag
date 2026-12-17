import assert from 'node:assert/strict';
import test from 'node:test';
import { bootHarness } from './host_fixture.mjs';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { floorStamp } from '../backfill.js';

const both = ['沈星', '陆离'];
const key = '明晚去茶馆交还钥匙。';
const clue = '窗下的鞋印朝向码头。';
const lines = [key, '窗下有鞋印。', clue, '暗中约好烧掉密信。', '两人进了茶馆。', '鞋印属于邮差。'];

async function fixture() {
    const chat = lines.map(mes => ({ name: '旁白', mes, is_user: false }));
    const h = await bootHarness({ chat });
    const { graph, ctx, idxSandbox: env } = h;
    env.analysisSnapshot = analysisSnapshot;
    const bridge = env.window.__haroMemory__;
    const addFact = async (i, status, secret = false) => {
        const id = 'fact' + i, participants = secret ? [both[0]] : both;
        const narrative = status && { key: secret ? '私人线索' : '鞋印内部编号', status, importance: 3 };
        assert.deepEqual(await graph.ingestEvent({
            event: { id: 'event' + i, messageId: i, participants, floorStamp: floorStamp(chat[i]) },
            facts: [{ id, content: lines[i], narrative, isSecret: secret }],
            epistemicGrants: participants.map(npcId => ({ npcId, factId: id, sourceType: 'WITNESS' }))
        }, { skipEmbedding: true }), []);
    };
    await addFact(0);
    await addFact(1, 'open');
    await addFact(2, 'progress');
    await addFact(3, 'open', true);
    await addFact(4);
    for (const i of [0, 3]) {
        assert.ok(graph.addCommitment({ id: 'promise' + i, content: lines[i], factId: 'fact' + i,
            createdAtMsg: i, knowers: i === 3 ? [both[0]] : both }));
    }
    const read = () => bridge.publicFollowups(ctx.chatId);
    const counts = () => ({ ...bridge.followupOverview(ctx.chatId) });
    return { ...h, env, bridge, read, counts, addFact };
}

test('面板按图谱去重计数，交接仅分享已核验的公开约定与最新伏笔，同文事实不抢占约定', async () => {
    const { graph, env, read, counts, addFact } = await fixture();
    env.getSettings().analysisAccess = 'director';
    const revision = graph.graphVersion;
    assert.deepEqual(counts(), { pending: 2, threads: 2 });
    const expected = ['- 待兑现约定 · ' + key, '- 伏笔 · ' + clue].sort();
    assert.deepEqual(read().split('\n').sort(), expected);
    assert.equal(graph.graphVersion, revision);
    assert.ok(graph.resolveCommitment('promise0', { floor: 4, status: 'fulfilled', knowers: both }));
    await addFact(5, 'resolved');
    assert.deepEqual(counts(), { pending: 1, threads: 1 });
    assert.equal(read(), '');
    graph.rollbackFloor(5);
    graph.rollbackFloor(4);
    assert.deepEqual(counts(), { pending: 2, threads: 2 });
    assert.deepEqual(read().split('\n').sort(), expected);
});

test('交接遵守分析授权、楼层指纹、建图写锁及聊天切换，三红自己的交接忙碌不阻塞读取', async () => {
    const { ctx, bridge, env, read, taBridgeObj } = await fixture();
    taBridgeObj.busy = true;
    assert.ok(read().includes(key));
    ctx.chat[0].mes = '另一条回复。';
    assert.ok(!read().includes(key));
    ctx.chat[0].mes = key;
    const gate = Promise.withResolvers();
    const job = env.enqueueGraphWrite(ctx.chatId, () => gate.promise);
    try {
        assert.equal(read(), '');
        assert.equal(bridge.followupOverview(ctx.chatId), null);
    } finally {
        gate.resolve();
        await job;
    }
    assert.ok(read().includes(key));
    const cfg = env.getSettings();
    cfg.analysisAccess = 'off';
    assert.equal(read(), '');
    cfg.analysisAccess = 'public';
    cfg.enabled = false;
    assert.equal(read(), '');
    assert.equal(bridge.followupOverview(ctx.chatId), null);
    cfg.enabled = true;
    const previous = ctx.chatId;
    ctx.chatId = '另一段聊天';
    for (const id of [previous, ctx.chatId]) {
        assert.equal(bridge.publicFollowups(id), '');
        assert.equal(bridge.followupOverview(id), null);
    }
});

test('联动检查跳过旧账本及重叠提示，断开桥接后仅有总结书元数据仍可读取原记录', async () => {
    const { ctx, env, wandActions, panel, taBridgeObj } = await fixture();
    const owner = panel.querySelector('[data-state="followupOwner"]');
    const oldOption = panel.querySelector('[data-state="legacyLedgerOption"]');
    assert.equal(oldOption.hidden, true);
    assert.match(owner.textContent, /P31/);
    taBridgeObj.modules.haroFollowups = true;
    const book = { entries: [{ content: clue, extra: { ta_big_summary_v1: { isPending: true } } }] };
    const original = structuredClone(book);
    ctx.chatMetadata.ta_big_summary_v1 = { book: '旧存档' };
    ctx.loadWorldInfo = async () => book;
    const active = await wandActions.inspectTransam();
    assert.equal(owner.hidden, false);
    assert.match(owner.textContent, /哈啰统一管理/);
    assert.deepEqual(active.ledger, []);
    assert.deepEqual(active.possibleOverlap, []);
    assert.equal(active.openThreads.length, 2);
    env.window.__taBridge__ = env.__taBridge__ = null;
    const offline = await wandActions.inspectTransam();
    assert.equal(oldOption.hidden, false);
    assert.equal(owner.hidden, true);
    assert.deepEqual(offline.ledger, [clue]);
    assert.deepEqual(offline.possibleOverlap, ['鞋印内部编号']);
    assert.deepEqual(book, original);
});

test('联动拦截旧预设的两种账本提醒，保留事件与用户原文，暂停哈啰后恢复三红行为', async () => {
    const { idxSandbox: env, taBridgeObj } = await bootHarness();
    taBridgeObj.modules.pendingLedger = true;
    const cfg = env.getSettings();
    Object.assign(cfg, { hideUnresolvedLedger: false, transamArchivePolicy: 'compatible' });
    const tag = '[TRANS-AM CHAT EVENT ARCHIVE]\n';
    const pending = tag + '[ACTIVE PENDING LEDGER — READ-ONLY BOOKKEEPING]\n- 原账本';
    const events = tag + 'AUTHORITATIVE HISTORICAL CONTINUITY\n码头已封锁。';
    const messages = [
        { role: 'system', content: events + '\n\n【当前未决定事项】\n- 原账本' },
        { role: 'system', content: pending },
        { role: 'user', content: pending }
    ];
    const send = async () => {
        const request = { type: 'normal', messages: structuredClone(messages) };
        await env.filterOutgoingArchive(request);
        return request.messages;
    };
    const linked = await send();
    assert.equal(linked.length, 2);
    assert.match(linked[0].content, /码头已封锁/);
    assert.doesNotMatch(linked[0].content, /原账本|当前未决定事项/);
    assert.deepEqual(linked[1], messages[2]);
    assert.equal(cfg.hideUnresolvedLedger, false);
    cfg.enabled = false;
    assert.deepEqual(await send(), messages);
});

test('从三红直达角色的约定与伏笔，关闭面板后再次打开也能定位', async () => {
    const { bridge, uiSandbox } = await fixture();
    for (let i = 0; i < 2; i++) {
        bridge.openCenter('followups');
        const panel = uiSandbox.document.querySelector('#eg-memory-panel');
        assert.equal(panel.querySelector('[data-action="backFromFollowups"]').hidden, false);
        const list = panel.querySelector('[data-wb="npcCommitmentsList"]');
        assert.ok(list.textContent.includes(key));
        assert.ok(list.textContent.includes(clue));
        uiSandbox.toggleMemoryCenter('memories');
        assert.equal(uiSandbox.isOpen(), false);
    }
});
