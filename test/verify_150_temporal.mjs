import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const a = '林芷', b = '沈星', c = '卢绮';
const clue = 'clue', guess = 'guess', text = '红笔属于失踪的画家。';
async function setup() {
    const g = new LongTermEpistemicGraph();
    for (const npc of [c, b, a]) g.registerNpc(npc);
    await g.ingestEvent({
        event: { id: 'scene', messageId: 1, participants: [a, b] },
        facts: [{ id: clue, content: '红笔刻着姓名。' }, { id: guess, content: text }]
    });
    return g;
}
const tell = (g, fromNpcId, toNpcId, learnedAtMsg, partialOrDistortedText) =>
    g.propagateFact({ factId: guess, fromNpcId, toNpcId, learnedAtMsg, partialOrDistortedText });
const infer = g => g.grantKnowledge({
    npcId: a, factId: guess, sourceType: 'INFERRED', learnedAtMsg: 3, basisFactIds: [clue]
});

test('同楼修订仅修改当前证词，遗忘后的手动恢复不倒灌至事实发生楼', async () => {
    const g = await setup();
    for (const confidence of [.3, .5]) assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 2, confidence }));
    assert.ok(g.grantManualKnowledge(a, clue, { replace: true, confidence: .8 }));
    assert.deepEqual(g.knowledgeHistory(a, clue).map(r => r.confidence), [.3, .8]);
    assert.ok(g.forgetKnowledge(a, clue, 4));
    assert.ok(g.grantManualKnowledge(a, clue));
    assert.equal(g.knowledgeAt(a, clue, 1), null);
    assert.equal(g.knowledgeAt(a, clue, 3).confidence, .8);
    assert.equal(g.knowledgeAt(a, clue).learnedAtMsg, 4);
    assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 7, distortedContent: '未来证词' }));
    assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 6, confidence: .4 }));
    assert.ok(!g.knowledgeAt(a, clue, 6).distortedContent);
});

test('切走唯一依据会隐藏后续推理和多跳证词，切回后恢复。事后遗忘不会抹除当时已作出的推断', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 2 }));
    assert.ok(infer(g));
    assert.ok(tell(g, a, b, 4));
    assert.ok(tell(g, b, c, 4));
    assert.ok(g.forgetKnowledge(a, clue, 5));
    assert.equal(g.knowledgeAt(c, guess).sourceNpc, b);
    g.switchSwipeBranch(2, 0, 1);
    for (const npcId of [a, b, c]) {
        assert.equal(g.knowledgeAt(npcId, guess), null);
        const inactive = g.knowledgeView().inspect(npcId, guess);
        assert.equal(inactive.cell.status, 'invalid');
        assert.deepEqual(inactive.chain, []);
        const r = await g.retrieveContextForNpc({ npcId, queryText: '红笔', currentMsgId: 6 });
        assert.equal(r.activeFacts.length + r.historicalFacts.length, 0);
        assert.equal(g.recordRecallUsage(6, npcId, [guess]), 0);
    }
    assert.ok(!(await g.buildSceneEpistemicPrompt([a,b,c], 6, '红笔')).includes(text));
    assert.equal(tell(g, a, c, 6), false);
    assert.ok(g.switchSwipeBranch(2, 1, 0));
    assert.ok((await g.buildSceneEpistemicPrompt([a,b,c], 6, '红笔')).includes(text));
    g.rollbackFloor(2);
    assert.equal(g.knowledgeAt(c, guess), null);
});

test('依据延迟获知时退回独立证词，失效版本不能再次授权', async () => {
    const g = await setup();
    assert.ok(g.grantKnowledge({ npcId: a, factId: guess, sourceType: 'HEARSAY', learnedAtMsg: 1,
        sourceNpc: b, distortedContent: '红笔也许有主人。' }));
    assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 2 }));
    assert.ok(infer(g));
    assert.ok(tell(g, a, b, 4));
    assert.ok(g.grantManualKnowledge(a, clue, { learnedAtMsg: 5, replace: true }));
    assert.equal(g.knowledgeAt(a, guess).sourceType, 'HEARSAY');
    assert.equal(g.knowledgeView().inspect(a, guess).cell.distortedContent, '红笔也许有主人。');
    assert.equal(g.knowledgeAt(b, guess), null);
    assert.equal(infer(g), false);
    assert.ok(tell(g, a, c, 6));
    assert.equal(g.knowledgeAt(c, guess).distortedContent, '红笔也许有主人。');
});

test('同楼转述后再听到新版本，倒序导入不能以新版本倒推原证词；来源被删除后保留已听到的内容', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 1 }));
    assert.ok(tell(g, a, b, 2, '只听说有红笔。'));
    assert.ok(tell(g, b, c, 2));
    assert.ok(tell(g, a, b, 2, '画家在使用红笔。'));
    for (const deleted of [false, true]) {
        if (deleted) g.removeNpc(a);
        const next = new LongTermEpistemicGraph();
        assert.deepEqual((await importGraphJson(exportGraphJson(g), next)).warnings, []);
        assert.equal(next.knowledgeAt(c, guess).distortedContent, '只听说有红笔。');
        assert.equal(next.knowledgeView().inspect(c,guess).chain.find(r => r.npcId===b).distortedContent, '只听说有红笔。');
        assert.equal(next.knowledgeAt(b, guess).distortedContent, '画家在使用红笔。');
        assert.ok(next.knowledgeAt(c, guess).verifiedSource);
    }
});

test('同楼无根循环转述不会互相授权', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 1 }));
    assert.ok(tell(g, a, b, 2));
    assert.ok(tell(g, b, c, 2));
    assert.ok(tell(g, c, b, 2));
    assert.ok(g.knowledgeAt(b, guess));
    g.knowledgeEdges.get(a).delete(guess);
    assert.equal(g.knowledgeAt(c, guess), null);
    assert.equal(g.knowledgeAt(b, guess), null);
});

test('重复导入同楼的获知、遗忘和再获知，保留第三条且不重复追加', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 2 }));
    assert.ok(g.forgetKnowledge(a, guess, 2));
    assert.ok(g.grantManualKnowledge(a, guess));
    const next = new LongTermEpistemicGraph();
    for (let i = 0; i < 2; i++) {
        assert.deepEqual((await importGraphJson(exportGraphJson(g), next)).warnings, []);
        assert.deepEqual(next.knowledgeHistory(a, guess).map(r => !!r.forgotten), [false, true, false]);
        assert.equal(next.knowledgeAt(a, guess).learnedAtMsg, 2);
    }
});

test('缓存的单人和群像召回在输出前再次验证获知、遗忘和修订', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 1 }));
    const query = { npcId: a, queryText: '红笔', currentMsgId: 2 };
    const cached = await g.retrieveContextForNpc(query);
    g.retrieveContextForNpc = async () => cached;
    const single = currentMsgId => g.buildEpistemicPrompt({ npcId: a, ...cached, queryContext: { currentMsgId } });
    const group = currentMsgId => g.buildSceneEpistemicPrompt([a], currentMsgId, '红笔');
    assert.ok(g.forgetKnowledge(a, guess, 3));
    assert.ok(single(2).includes(text));
    assert.ok((await group(2)).includes(text));
    assert.ok(!single(3).includes(text));
    assert.ok(!(await group(3)).includes(text));
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 4, distortedContent: '仅见红笔。' }));
    assert.ok(!single(4).includes(text));
    assert.ok(!(await group(4)).includes(text));
    g.removeFact(guess);
    assert.ok(!single(2).includes(text));
});

test('长链根依据被撤回时校验随层数线性增长', async () => {
    const g = await setup();
    assert.ok(g.grantManualKnowledge(a, guess, { learnedAtMsg: 1 }));
    let last = a;
    for (let i = 0; i < 20; i++) {
        const who = '陈' + i;
        assert.ok(tell(g, last, who, 2));
        last = who;
    }
    g.knowledgeEdges.get(a).delete(guess);
    const original = g._evidenceAt;
    let calls = 0;
    g._evidenceAt = function (...args) {
        assert.ok(++calls <= 50);
        return original.apply(this, args);
    };
    assert.equal(g.knowledgeAt(last, guess), null);
});
