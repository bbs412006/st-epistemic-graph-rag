import assert from 'node:assert/strict';
import { bootHarness } from './host_fixture.mjs';

// Follow one real intercepted generation through the author UI. The owner knows
// the destination; the listener was told a different version two floors later.
const owner = '沈星', listener = '陆离';
const chat = ['开始。','书桌脚边有一个箱子。','随后呢？','沈星悄声对陆离解释了信封的事。','蓝信封在哪？']
    .map((mes, i) => ({ mes, is_user: i % 2 === 0, name: i % 2 === 0 ? '玩家' : owner }));
const { idxSandbox: host, ctx, panel, graph, handlers, wandActions: actions } =
    await bootHarness({ chatId: 'matrix-log', chat });
ctx.saveMetadata = async () => {};
Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
    speakerMode: 'manual', activeSpeaker: listener, summaryApi: { mode: 'tavern' },
    autoHideCoveredFloors: false, maxPromptChars: 600
});
const prompts = new Map();
host.setExtensionPrompt = (key, value) => prompts.set(key, value);
for (const npc of [owner, listener]) graph.registerNpc(npc);
const truth = '沈星把蓝信封放在北仓。', report = '蓝信封应该还在图书馆。';
const tooLong = '蓝信封的完整清单。' + '纸'.repeat(610);
await graph.ingestEvent({
    event: { id: 'secret', messageId: 1, participants: [owner] },
    facts: [{ id: 'letter', content: truth, isSecret: true }],
    epistemicGrants: [{ npcId: owner, factId: 'letter', sourceType: 'ACTOR' }]
});
assert.ok(graph.propagateFact({
    fromNpcId: owner, toNpcId: listener, factId: 'letter', learnedAtMsg: 3,
    partialOrDistortedText: report, confidence: .6
}));
await graph.ingestEvent({
    event: { id: 'over', messageId: 3, participants: [listener] },
    facts: [{ id: 'inventory', content: tooLong }],
    epistemicGrants: [{ npcId: listener, factId: 'inventory', sourceType: 'ACTOR' }]
});

const copy = chat.map(row => ({ ...row }));
await host.epistemicGraphInterceptor(copy, 8192, () => {}, 'normal');
const prompt = prompts.get('epistemic_graph_rag');
assert.equal(actions.inspectKnowledge(listener, 'letter').cell.logStatus, 'selected');
const request = { type: 'normal', messages: [
    { role: 'system', content: prompt },
    ...copy.map((m, i) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes, __taFloor: i }))
] };
await handlers.get('chat_completion_settings_ready')(request);
const log = actions.getLogs().entries.find(e => e.kind === 'recall');
assert.equal(log.speaker, listener);
assert.ok(log.finalMemory.includes(report));
assert.ok(!log.finalMemory.includes(truth) && !log.finalMemory.includes(tooLong));
assert.ok(request.messages.some(m => m.content === log.finalMemory));
const selectBy = (npcId, status) =>
    actions.inspectMatrix(40, { npcIds: [npcId], status }).facts.map(f => f.factId).join();
assert.equal(selectBy(listener, 'sent'), 'letter');
assert.equal(selectBy(listener, 'budget'), 'inventory');
assert.equal(selectBy(owner, 'sent'), '', 'do not label the original owner as sent');
assert.equal(actions.inspectKnowledge(owner, 'letter').cell.logId, undefined);

assert.equal(actions.resolveLogMatrixCell(log.id, owner, 'letter'), null, 'wrong speaker');
assert.equal(actions.resolveLogMatrixCell(log.id, listener, 'letter').factId, 'letter');

const el = selector => panel.querySelector(selector);
const click = async selector => {
    const button = el(selector);
    assert.ok(button && !button.disabled, selector);
    await panel.dispatch('click', button);
};
const tab = name => click('[role="tab"][data-tab="' + name + '"]');
const set = async (key, value) => {
    const control = el('[data-mx="' + key + '"]');
    control.value = String(value);
    await panel.dispatch('change', control);
};
const detail = () => el('[data-state="matrixDetail"]');
const cell = (npc = listener, id = 'letter') =>
    '[data-action="matrixCell"][data-npc-id="' + npc + '"][data-fact-id="' + id + '"]';
const logCard = '[data-log-card="' + log.id + '"]';
const link = id => logCard + ' [data-action="matrixFromLog"][data-npc-id="' + listener +
    '"][data-fact-id="' + id + '"][data-log-id="' + log.id + '"]';

// An existing filter must not make the clicked run disappear.
await tab('logs');
await click('[data-action="setLogFilter"][data-log-filter="op"]');
assert.equal(el(logCard), null);
await tab('matrix');
await set('status', 'budget');
assert.ok(el(cell(listener, 'inventory')) && !el(cell()));
await set('status', 'sent');
assert.ok(el(cell()) && !el(cell(listener, 'inventory')));
await click(cell());
assert.equal(detail().querySelector('[data-action="matrixJumpLog"]').dataset.logId, log.id);
assert.match(detail().textContent, /第 3 楼获知/);
assert.match(detail().textContent, /进入最终请求/);
await click('[data-action="matrixOpenRole"]');
assert.equal(el('[data-tabpanel="memories"]').hidden, false);
assert.ok(el('[data-fact-card="letter"]').textContent.includes(report));
// The exact f1 must not be buried behind a whole page of newer f10…f199
// substring matches. Add unrelated evidence after the captured generation.
assert.equal(graph.facts.get('letter').shortId, 'f1');
await graph.ingestEvent({
    event: { id: 'similar', messageId: 3, participants: [owner] },
    facts: Array.from({ length: 42 }, (_, i) => ({
        id: 'extra' + i, shortId: 'f' + (100 + i), content: '另一件旧物' + i
    }))
});
assert.ok(actions.inspectMatrix(40, {query: 'f1'}).filteredFacts > 40);
await click('[data-action="matrixFocusRole"][data-fact-id="letter"]');
assert.ok(el(cell()) && !el(cell(owner)), 'return to the same listener');
await click(cell());
await click('[data-action="matrixJumpLog"]');
assert.equal(el('[data-tabpanel="logs"]').hidden, false);
assert.ok(el(logCard).querySelector('[data-stage="final"]').open);
assert.ok(el(logCard).querySelector('[data-stage="final"]').textContent.includes(report));
assert.ok(el(logCard).querySelector('[data-delivery="budget"]'));
assert.ok(!el(logCard).textContent.includes(truth));
await click(link('letter'));
assert.equal(el('[data-tabpanel="matrix"]').hidden, false);
assert.ok(el(cell()) && !el(cell(owner)), 'a log must open the speaker’s account of the fact');

// The same listener at an earlier floor must not see a future message or badges.
await set('asOf', 2);
assert.equal(el(cell()), null);
await set('asOf', 3);
await click(cell());
assert.ok(detail().textContent.includes(report));
assert.equal(detail().querySelector('[data-action="matrixJumpLog"]'), null);
assert.equal(detail().querySelector('[data-action="matrixRevoke"]'), null);
assert.doesNotMatch(detail().textContent, /进入最终请求|超预算未发/);
assert.equal(actions.inspectMatrix(40, { asOf: 3, status: 'sent' }).filteredFacts, 0);
await click('[data-action="matrixLatest"]');
await click(cell());
await click('[data-action="matrixRevoke"]');
const revoked = actions.inspectKnowledge(listener, 'letter').cell;
assert.equal(revoked.status, 'revoked');
assert.equal(revoked.logId, undefined);
assert.equal(selectBy(listener, 'sent'), '');
assert.equal(actions.inspectKnowledge(owner, 'letter').cell.status, 'active');
assert.ok(!actions.getMatrixLogState().byNpc.get(listener).has('letter'));
await tab('logs');
await click(link('letter'));
assert.equal(el('[data-tabpanel="logs"]').hidden, false, 'a revoked grant cannot be reopened through the log');
assert.match(el('[data-state="notice"]').textContent, /不匹配|无法定位/);
assert.ok(actions.getLogs().entries.some(row=>row.opType==='fact_revoke' && row.floor===1));
assert.ok(await actions.grantManualKnowledge(listener,'letter',{learnedAtMsg:3,distortedContent:report}));
assert.ok(actions.getLogs().entries.some(row=>row.opType==='tell' && row.floor===3));
assert.ok(await actions.revokeNpcFact(listener,'letter',{mode:'forget'}));
assert.ok(actions.getLogs().entries.some(row=>row.opType==='fact_forget' && row.floor===4));
assert.equal(actions.inspectKnowledge(listener,'letter',3).cell.distortedContent,report);
assert.equal(actions.inspectKnowledge(listener,'letter').cell.status,'forgotten');

// Removing the testimony floor breaks the branch match for the whole run.
// Old author logs remain available, but cannot relink to a shifted floor.
chat.splice(3, 1);
await handlers.get('message_deleted')(chat.length);
assert.equal(actions.getMatrixLogState(), null);
assert.equal(actions.inspectKnowledge(listener, 'inventory'), null);
assert.equal(actions.inspectMatrix(40, { status: 'budget' }).filteredFacts, 0);
assert.ok(actions.getLogs().entries.some(e => e.id === log.id && e.finalMemory === log.finalMemory));
assert.equal(actions.resolveLogMatrixCell(log.id, listener, 'inventory'), null);
el('[data-state="notice"]').textContent = '';
await click(link('inventory'));
assert.equal(el('[data-tabpanel="logs"]').hidden, false);
assert.match(el('[data-state="notice"]').textContent, /不匹配|无法定位/);
console.log('[PASS] 生成请求与角色、矩阵、日志双向联动，回看、撤销和删楼隔离');
