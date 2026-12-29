import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryLogStore } from '../memory_logs.js';
import { bootHarness } from './host_fixture.mjs';

const tick = () => new Promise(r => setTimeout(r, 15));

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: k => map.has(k) ? map.get(k) : null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: k => map.delete(k)
    };
}

test('3.3.5 live op store: startOp -> updateOp -> finishOp updates in-place, discardOp removes, reload marks stale running as interrupted', () => {
    let clock = 1767000000000;
    const storage = makeMemoryStorage();
    const store = createMemoryLogStore({ storage, now: () => clock });

    const started = store.startOp('chat-live', {
        opType: 'backfill',
        floor: 12,
        title: '历史回填',
        summary: '正在读取第 1/4 批…'
    });
    assert.ok(started?.id);
    assert.equal(started.status, 'running');
    assert.equal(store.getActiveOps('chat-live').length, 1);
    assert.equal(store.getSummary('chat-live').runningOpCount, 1);

    clock += 1500;
    const updated = store.updateOp('chat-live', started.id, {
        floor: 24,
        summary: '正在提取第 2/4 批（#13–#24）…'
    });
    assert.equal(updated.id, started.id);
    assert.equal(updated.status, 'running');
    assert.equal(updated.floor, 24);
    assert.equal(store.getLogs('chat-live').length, 1, 'updateOp must update in-place without duplicating');

    clock += 2000;
    const finished = store.finishOp('chat-live', started.id, {
        title: '历史回填完成',
        summary: '完整核验 4 个来源',
        stats: { completed: 4 }
    });
    assert.equal(finished.id, started.id);
    assert.equal(finished.status, 'done');
    assert.equal(finished.elapsedMs, 3500);
    assert.equal(store.getActiveOps('chat-live').length, 0);
    assert.equal(store.getLogs('chat-live').length, 1, 'finishOp must settle in-place without duplicating');

    // Discard no-op live entry
    const temp = store.startOp('chat-live', { opType: 'transam_batch', title: '空同步', summary: '核对中…' });
    assert.equal(store.getActiveOps('chat-live').length, 1);
    assert.equal(store.discardOp('chat-live', temp.id), true);
    assert.equal(store.getActiveOps('chat-live').length, 0);
    assert.equal(store.getLogs('chat-live').length, 1);

    // Stale running op left in localStorage before reload must normalize to interrupted
    const crashed = store.startOp('chat-live', { opType: 'ingest', floor: 30, title: '后台静默建图 · 第 30 楼', summary: '提取中…' });
    assert.equal(crashed.status, 'running');
    const reloaded = createMemoryLogStore({ storage, now: () => clock + 5000 });
    assert.equal(reloaded.getActiveOps('chat-live').length, 0, 'Reloaded session must never carry active running ops');
    const restored = reloaded.getEntry('chat-live', crashed.id);
    assert.equal(restored.status, 'interrupted');
});

test('3.3.5 live bar UI: sits below header, reflects running ops, escapes XSS, jumps directly to matching log card clearing filters, and settles in-place', async () => {
    const xss = '<img src=x onerror="window.__xss=1">';
    const chat = [
        { is_user: true, name: '林舟', mes: '初遇码头', swipe_id: 0, extra: {} },
        { is_user: false, name: '沈星', mes: '沈星递来铜钥匙', swipe_id: 0, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'chat-live-ui', chat, withBridge: false });
    const { panel, idxSandbox: env } = h;
    const liveBar = panel.querySelector('[data-state="liveBar"]');
    const header = panel.querySelector('.egm-header');
    const tabs = panel.querySelector('.egm-tabs');
    assert.ok(liveBar && header && tabs, 'Panel must contain header, liveBar, and tabs');

    // Verify DOM element order: liveBar is directly after header and before tabs
    const children = panel.children.filter(c => c.tagName !== '#TEXT');
    assert.equal(children.indexOf(liveBar), children.indexOf(header) + 1, 'liveBar must sit directly below header');
    assert.equal(children.indexOf(tabs), children.indexOf(liveBar) + 1, 'tabs must sit right below liveBar');
    assert.equal(liveBar.hidden, true, 'liveBar must stay hidden when idle');

    // Switch to settings tab, then start a live op
    await panel.dispatch('click', panel.querySelector('[data-tab="settings"]'));
    await tick();

    const liveOp = env.beginLiveOp('chat-live-ui', {
        opType: 'transam_batch',
        floor: 1,
        title: `协同共存 · 宏观底稿生成 ${xss}`,
        summary: `正在使用 gemini-2.5-flash 精细脱敏第 1/3 条归档（#1–#5） ${xss}`
    });
    await tick();

    assert.equal(liveBar.hidden, false, 'liveBar must appear when an operation is running');
    assert.equal(liveBar.dataset.logId, liveOp.id);
    assert.equal(liveBar.dataset.logKind, 'op');
    assert.equal(liveBar.querySelectorAll('img').length, 0, 'liveBar must escape XSS payloads');
    assert.ok(liveBar.textContent.includes('正在使用 gemini-2.5-flash 精细脱敏第 1/3 条归档'));
    assert.equal(panel.querySelector('[data-tab-dot="logs"]').hidden, false, 'Logs tab indicator dot should illuminate during active op');

    // Set a conflicting filter on logs first (recall only), then go back to data tab and click liveBar
    await panel.dispatch('click', panel.querySelector('[data-tab="logs"]'));
    await tick();
    const recallFilterBtn = panel.querySelector('[data-action="setLogFilter"][data-log-filter="recall"]');
    if (recallFilterBtn) {
        await panel.dispatch('click', recallFilterBtn);
        await tick();
    }
    await panel.dispatch('click', panel.querySelector('[data-tab="data"]'));
    await tick();

    // Click the global live bar -> must jump to logs tab, reset filter, show & highlight exact running card
    await panel.dispatch('click', liveBar);
    await tick();
    assert.equal(panel.querySelector('[data-tab="logs"]').getAttribute('aria-selected'), 'true');
    const card = panel.querySelector(`[data-log-card="${liveOp.id}"]`);
    assert.ok(card, 'Clicking liveBar must reveal the exact target log card even after conflicting filter');
    assert.equal(card.classList.contains('is-running'), true, 'Target log card should display running state');
    assert.equal(card.classList.contains('is-jump-highlight'), true, 'Target log card should flash highlight ring');
    assert.ok(card.textContent.includes('进行中'));

    // Progress update streams into both liveBar and the live card
    liveOp.update({ summary: '正在精细脱敏第 2/3 条归档（#6–#10）…' });
    await tick();
    assert.ok(liveBar.textContent.includes('第 2/3 条归档'));
    const updatedCard = panel.querySelector(`[data-log-card="${liveOp.id}"]`);
    assert.ok(updatedCard.textContent.includes('第 2/3 条归档'));

    // Finish settles the exact same card in-place and hides liveBar
    liveOp.finish({
        title: '协同共存 · 宏观底稿精细脱敏',
        summary: '已生成 3 条纯净宏观底稿'
    });
    await tick();
    assert.equal(liveBar.hidden, true, 'liveBar must hide once all operations complete');
    const allCards = panel.querySelectorAll(`[data-log-card="${liveOp.id}"]`);
    assert.equal(allCards.length, 1, 'Settled live op must update in-place without duplicate cards');
    assert.equal(allCards[0].classList.contains('is-running'), false);
    assert.ok(allCards[0].textContent.includes('已生成 3 条纯净宏观底稿'));
});
