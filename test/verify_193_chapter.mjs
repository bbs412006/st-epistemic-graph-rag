import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as chapters from '../chapter_consolidation.js';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {floorStamp} from '../backfill.js';
import {bootHarness} from './host_fixture.mjs';

const owner = '沈星', speaker = '许棠', bystander = '陆离';
const truth = '许棠把蓝宝石藏到了暗格。', rumor = '船舱有一颗红珠。';
const fabrication = '沈星昨夜亲手杀死了码头守卫并偷走王冠。';
const rows = ['沈星来到渡口。', truth, '许棠在船边招手。', '沈星收好铜钥匙。', '船已离港。'];
const opts = {minFactsPerChapter:4, keepRecentFloors:0};
const roundtrip = g => {
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return copy;
};

async function seed(g, chat) {
    for (const npc of [owner, speaker, bystander]) g.registerNpc(npc);
    for (const [i, content] of rows.entries()) {
        const npcId = i === 1 ? speaker : owner;
        await g.ingestEvent({
            event:{id:'e'+i, messageId:i, participants:[npcId], floorStamp:floorStamp(chat[i])},
            facts:[{id:'f'+i, content, isSecret:i===1}],
            epistemicGrants:[{npcId, factId:'f'+i, sourceType:'ACTOR'}]
        }, {skipEmbedding:true});
    }
    assert.ok(g.tell({fromNpcId:speaker, toNpcId:owner, factId:'f1', learnedAtMsg:2,
        distortedContent:rumor, isFalseRumor:true}));
}
const messages = () => rows.map(mes => ({mes, name:'旁白', is_user:false, extra:{}, swipe_id:0}));
const visible = graph => chapters.selectRelevantNpcChapters(graph.getNpcChapters(owner),
    {graph, npcId:owner, currentMsgId:5});

test('B21 只按编号摘录本人可见原文，乱序去重，杜绝伪造标题、摘要和越权消息', async () => {
    const g = new LongTermEpistemicGraph();
    await seed(g, messages());
    const [candidate] = chapters.planNpcChapterCandidates(g, owner, opts);
    const [system, prompt] = chapters.buildChapterConsolidationMessages(owner, candidate);
    assert.match(system.content, /picks/);
    assert.ok(prompt.content.includes(rumor) && !prompt.content.includes(truth));
    const read = payload => chapters.parseChapterConsolidationResponse(JSON.stringify(payload), candidate);
    for (const picks of [[], [0], [6], ['1'], [1,1.5], [1,-1], [true], [1,2,3,4,5,1,2], null]) {
        assert.equal(read({picks, summary:rows[0]}), null);
    }
    assert.equal(read({title:'码头',summary:fabrication}), null);
    const legacy = read({title:fabrication, summary:rows[0] + fabrication});
    assert.equal(legacy.summary, rows[0]);
    assert.ok(!legacy.title.includes(fabrication));
    const selected = read({picks:[4,2,4], title:fabrication, summary:truth});
    assert.equal(selected.summary, '【未经证实的传闻】' + rumor + ' ' + rows[3]);
    assert.ok(!selected.title.includes(fabrication));
    g.upsertNpcChapter(owner, selected);
    const reloaded = roundtrip(g);
    assert.equal(visible(reloaded)[0].summary, selected.summary);
    assert.equal(chapters.planNpcChapterCandidates(reloaded, owner, opts).length, 0);
    assert.equal(reloaded.getNpcChapters(bystander).length, 0);
    for (const patch of [{title:fabrication}, {summary:fabrication},
        {evidenceDigest:candidate.evidenceDigest, summary:fabrication}]) {
        reloaded.upsertNpcChapter(owner, {...selected, ...patch});
        assert.deepEqual(visible(reloaded), []);
        assert.equal(chapters.planNpcChapterCandidates(reloaded, owner, opts).length, 1);
    }
});

test('B21 凝练错误回包走本地，删除前可取消，确认期间换角色撤销，明确确认仅删除章节', async () => {
    const chat = messages();
    const {ctx, graph:g, idxSandbox:env, uiSandbox:ui, panel, wandActions:actions} = await bootHarness({chat});
    ctx.saveMetadata = async () => {};
    Object.assign(env, chapters, {generateSummary:async () => JSON.stringify({title:'码头',summary:fabrication})});
    await seed(g, chat);
    const result = await actions.consolidateNpcChapters(owner, opts);
    assert.equal(result.createdCount, 1);
    assert.equal(result.usedLlm, false);
    const [chapter] = visible(roundtrip(g));
    assert.equal(chapter.source, 'heuristic');
    assert.match(chapter.summary, /传闻/);
    assert.doesNotMatch(chapter.summary, /王冠|蓝宝石/);
    const click = async selector => {
        const target = panel.querySelector(selector);
        assert.ok(target, selector);
        await panel.dispatch('click', target);
    };
    const select = id => click(`[data-action="selectNpc"][data-npc-id="${id}"]`);
    const remove = () => click('[data-action="deleteNpcChapter"]');
    ui.openMemoryCenter('memories');
    await select(owner);
    let prompts = 0;
    ui.askConfirmation = async () => { prompts++; return false; };
    await remove();
    assert.equal(prompts, 1);
    assert.equal(visible(roundtrip(g)).length, 1);
    ui.askConfirmation = async () => { await select(speaker); return true; };
    await remove();
    assert.equal(visible(g).length, 1);
    await select(owner);
    ui.askConfirmation = async () => true;
    await remove();
    const copy = roundtrip(g);
    assert.equal(copy.getNpcChapters(owner).length, 0);
    assert.equal(copy.facts.size, rows.length);
    assert.equal(copy.knowledgeAt(owner, 'f1').distortedContent, rumor);
    assert.equal(copy.knowledgeAt(bystander, 'f1'), null);
    env.generateSummary = async () => '{"picks":[2,4]}';
    const rebuilt = await actions.consolidateNpcChapters(owner, opts);
    assert.equal(rebuilt.usedLlm, true);
    assert.equal(visible(roundtrip(g))[0].summary, '【未经证实的传闻】' + rumor + ' ' + rows[3]);
    assert.equal((await actions.consolidateNpcChapters(owner, opts)).createdCount, 0);
});
