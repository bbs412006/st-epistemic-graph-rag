import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { deriveSecondOrderAwareness } from '../recall_signals.js';
import { buildBackendBackupEnvelope, buildBackendBackupEnvelopeAsync, decodeBackendBackupEnvelope } from '../backend_sync.js';
import * as backfill from '../backfill.js';
import * as ghost from '../ghost_hide.js';
import * as bridge from '../transam_bridge.js';

const actor = '林悦', other = '乔雨', witness = '陆离';
const factId = 'letter', content = '林悦把蓝信封交给陆离。';
const evidence = '林悦以为乔雨还不知道蓝信封的事。';
const sample = { npcId: actor, factId, targetNpcId: other, stance: 'unaware', observedAtMsg: 4, evidence };
const participants = [actor, other, witness];
async function build({ shared = false } = {}) {
    const g = new LongTermEpistemicGraph();
    for (const id of participants) g.registerNpc(id);
    await g.ingestEvent({
        event: { id: 'delivery', messageId: 2, participants },
        facts: [{ id: factId, content, isSecret: !shared }],
        epistemicGrants: (shared ? participants : [actor]).map(npcId =>
            ({ npcId, factId, sourceType: npcId === actor ? 'ACTOR' : 'WITNESS' }))
    });
    return g;
}
const view = (g, opts = {}) => g.beliefsFor(actor, factId, opts.floor);
async function asActor(g, { floor = 10, audience = participants, npcId = actor, allow = true } = {}) {
    const recallOptions = { theoryOfMind: allow };
    const result = await g.retrieveContextForNpc({ npcId, currentMsgId: floor, queryText: '蓝信封',
        queryContext: { presentNpcs: audience }, recallOptions });
    return g.buildEpistemicPrompt({ npcId, ...result, queryContext: { currentMsgId: floor }, recallOptions });
}

test('Explicit second-order belief neither requires nor grants the target knowledge', async () => {
    const g = await build();
    assert.equal(g.recordBelief({ ...sample, npcId: witness }), false, 'owner does not know it');
    assert.equal(g.recordBelief({ ...sample, observedAtMsg: 1 }), false);
    for (const patch of [{ targetNpcId: actor }, { targetNpcId: '路人乙' }, { evidence: ' ' },
        { evidence: 'x'.repeat(161) }, { stance: 'true' }, { observedAtMsg: -2 }]) {
        assert.equal(g.recordBelief({ ...sample, ...patch }), false);
    }
    assert.equal(g.recordBelief({ ...sample, stance: 'knows', evidence: '林悦猜对方见到了信封。审计用词074' }), true);
    assert.equal(g.knowledgeEdges.get(other).size, 0);
    assert.doesNotMatch(await asActor(g, { npcId: other }), /信封|判断/);
    const text = await asActor(g);
    assert.match(text, /认为乔雨已知道此事/);
    assert.doesNotMatch(text, /审计用词074/);
    assert.doesNotMatch(await asActor(g, { floor: 3 }), /认为乔雨/);
    assert.doesNotMatch(await asActor(g, { audience: [actor, witness] }), /认为乔雨/);
    assert.doesNotMatch(await asActor(g, { allow: false }), /认为乔雨/);
    g.grantManualKnowledge(other, factId, { learnedAtMsg: 6, distortedContent: '无关线索052' });
    assert.equal(await asActor(g), text, 'a third-party grant cannot change the owner’s assessment');
    assert.doesNotMatch(await asActor(g, { npcId: other }), /林悦把蓝信封交给陆离|认为乔雨/);
});

test('Latest stance overrides inferred labels only in its own private perspective', async () => {
    const g = await build({ shared: true });
    assert.ok(g.recordBelief(sample));
    assert.ok(g.recordBelief({ ...sample, stance: 'pretending', observedAtMsg: 5, evidence: '乔雨似乎是在装傻。' }));
    assert.ok(g.recordBelief({ ...sample, stance: 'unsure', observedAtMsg: 6, evidence: '林悦不确定。' }));
    const at4 = await asActor(g, {floor:4});
    assert.match(at4, /以为乔雨还不知情/);
    assert.doesNotMatch(at4, /乔雨也知道/);
    assert.match(await asActor(g, {floor:5}), /怀疑乔雨在装作不知/);
    assert.match(await asActor(g), /拿不准乔雨是否知道/);
    const scene = await g.buildSceneEpistemicPrompt(participants, 6, '蓝信封', { presentNpcs: participants });
    const own = scene.match(/<private_memory of="林悦">([\s\S]+?)<\/private_memory>/u)?.[1] || '';
    assert.match(own, /拿不准乔雨是否知道/);
    assert.doesNotMatch(scene.replace(own, ''), /拿不准乔雨是否知道/);
    const disabled = await g.buildSceneEpistemicPrompt(participants, 6, '蓝信封', {
        presentNpcs: participants, recallOptions: {theoryOfMind:false}
    });
    assert.doesNotMatch(disabled, /拿不准乔雨是否知道/);
    const capped = deriveSecondOrderAwareness({ graph:g, resolvedNpc:actor,
        presentNpcs:participants, selectedFacts:[{factId}], maxAnnotations:0 });
    assert.equal(capped.totalAnnotated,0);
    assert.ok(g.recordBelief({ ...sample, stance: 'clear', observedAtMsg:7, evidence:'' }));
    assert.equal(view(g).length,0);
    assert.match(await asActor(g), /乔雨也知道/);
    assert.match(await asActor(g, {floor:6}), /拿不准乔雨是否知道/);
});

test('Save, reload, branch restore, delete, truncation, identity changes and invalidation', async () => {
    const g = await build();
    for(const n of [4,6]) assert.ok(g.recordBelief({...sample,observedAtMsg:n}));
    assert.equal(g.switchSwipeBranch(6,0,1), false);
    assert.equal(view(g)[0].observedAtMsg,4);
    const saved = new LongTermEpistemicGraph();
    saved.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    saved.shiftFloorsAfterDelete(1);
    assert.equal(view(saved)[0].observedAtMsg,3);
    assert.ok(saved.switchSwipeBranch(5,1,0));
    assert.equal(view(saved)[0].observedAtMsg,5);
    saved.mergeNpcs(other,witness);
    assert.equal(view(saved)[0].targetNpcId,witness);
    saved.truncateFromFloor(5);
    assert.equal(view(saved)[0].observedAtMsg,3);
    saved.removeNpc(witness);
    assert.equal(saved.beliefObservations.length,0);
    g.rollbackFloor(4);
    assert.equal(view(g).length,0);
    assert.ok(g.recordBelief(sample));
    g.updateFact(factId, { content:'这回是绿信封。' });
    assert.equal(view(g).length,0,'old assessment must not apply to a different account');
    g.removeFact(factId);
    assert.equal(g.beliefObservations.length,0);
    g.deserialize({});
    assert.equal(g.beliefObservations.length,0);
});

test('Inline claims use literal story proof, same-segment owner and local IDs', async () => {
    const source = runtimeSource()
        .replace(/^import[\s\S]*?;\r?\n/gm,'').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g,'');
    const sandbox = {
        ...backfill,...ghost,...bridge,LongTermEpistemicGraph,console,Map,Set,Array,
        GraphStorage:class {},EmbeddingService:class {},jQuery(){},getContext:()=>({}),
        extension_settings:{},setTimeout(){}
    };
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source,sandbox,{filename:'index.js'});
    const { parseAndApplyGraphMarkup:apply } = sandbox;
    function block(prose, patch={}, present = participants) {
        const data = { present, facts:[{id:'f',content,isSecret:true}],
            grants:[{npcId:actor,factId:'f',sourceType:'ACTOR'}],
            beliefs:[{...sample,factId:'f',observedAtMsg:1,source:'manual',...patch}] };
        return '<ta_zh>'+prose+'</ta_zh><ta_graph_delta>'+JSON.stringify(data)+'</ta_graph_delta>';
    }
    const g = await build();
    await apply(block(content+evidence),8,g);
    assert.equal(g.beliefObservations.length,1);
    const [added] = g.beliefObservations;
    assert.equal(added.source,'inline');
    assert.equal(added.observedAtMsg,8);
    assert.equal(g.facts.get(added.factId).messageId,8);
    assert.equal(g.knowledgeEdges.get(other).size,0);
    const unrelated = '林悦以为乔雨还不知道值班安排。';
    for(const text of [
        block(content),block(content+evidence,{stance:'knows'}),
        block(content+'<ta_inner>'+evidence+'</ta_inner>'), block(content+unrelated,{evidence:unrelated}),
        block(content+evidence,{},[other]), block(content)+block(evidence,{},[witness])
    ]) {
        const testGraph=await build();
        await apply(text,8,testGraph);
        assert.equal(testGraph.beliefObservations.length,0,text);
    }
    sandbox.extension_settings['st-epistemic-graph-rag'].recallV2 = {theoryOfMind:false};
    await apply(block(content+evidence),9,g);
    assert.equal(g.beliefObservations.length,1);
});

test('Plain and compressed chat metadata retain independent belief records and ignore legacy roleStates', async () => {
    const g = await build();
    assert.ok(g.recordBelief(sample));
    const serialized = g.serialize();
    serialized.roleStates = [{ npcId: actor, kind: 'goal', floor: 3, segment: 0, source: 'manual', content: '找到蓝信封', ttl: 12 }];
    for (const pack of [buildBackendBackupEnvelope, buildBackendBackupEnvelopeAsync]) {
        const backup = await pack(serialized, {uid:'test'});
        const { graph } = await decodeBackendBackupEnvelope(backup.envelope);
        assert.equal(graph.roleStates, undefined);
        assert.deepEqual(graph.beliefObservations, serialized.beliefObservations);
        assert.notEqual(graph.beliefObservations[0], serialized.beliefObservations[0]);
        const saved = new LongTermEpistemicGraph();
        saved.deserialize(graph);
        assert.deepEqual(view(saved), view(g));
    }
});
