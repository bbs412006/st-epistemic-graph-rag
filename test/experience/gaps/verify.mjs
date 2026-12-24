import { runtimeSource } from '../runtime_source.mjs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const haroPath = file => resolve(process.env.HARO_DIR,file);
const modules = Object.assign({}, ...await Promise.all(
    ['task_scheduler','turn_identity','graph_ingest','recall_pipeline','judge_tasks','twintail_compat','prompt_registry','sentence_anchor','backfill_evidence','profile_review','lore_profile_sync']
        .map(file => import(pathToFileURL(haroPath(file+'.js'))))));
const { auditMemory } = await import(pathToFileURL(haroPath('memory_audit.js')));
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const npc = await import(pathToFileURL(haroPath('npc_repair.js')));
import vm from 'node:vm';
const backfill = await import(pathToFileURL(haroPath('backfill.js')));
const ghost = await import(pathToFileURL(haroPath('ghost_hide.js')));
const backend = await import(pathToFileURL(haroPath('backend_sync.js')));
const provider = await import(pathToFileURL(haroPath('provider_api.js')));
const { EmbeddingService } = await import(pathToFileURL(haroPath('embedding_service.js')));
const { LongTermEpistemicGraph } = await import(pathToFileURL(haroPath('long_term_graph_rag.js')));

// Adapted from test/verify_smart_backfill.mjs (5207428). Calls the real wand actions.
// Replies are deterministic fixtures, including tests of malformed or inaccurate extraction.
const script = new vm.Script(runtimeSource(process.env.HARO_DIR)
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, ''), { filename: 'index.js' });
const quote = i => '阿宁在第' + i + '站取走信封。';
const floors = n => Array.from({ length: n }, (_, i) => i);
const row = i => ({ name: '旁白', is_user: false, extra: {},
    mes: '<ta_zh>' + quote(i) + '</ta_zh><ta_record>站台有动静。</ta_record>' });
const meta = 'ta_big_summary_v1';

function archive(ctx, indices) {
    const source = indices.map(i => {
        const m = ctx.chat[i];
        m.is_system = true;
        m.extra[meta] = { batch: 'part', floor: i };
        return [i, backfill.floorStamp(m)];
    });
    ctx.chatMetadata[meta] = { book: 'summary', ownerChatId: ctx.chatId };
    const book = { entries: { 1: { content: '阿宁外出。', extra: { [meta]: { batch: 'part', index: 0, source } } } } };
    ctx.loadWorldInfo = async () => book;
}

async function fixture(n, withPreset = true) {
    const chat = floors(n).map(row);
    const settings = {
        enabled: true, recentWindowSize: 16, autoHideCoveredFloors: false, transamWindowOwner: 'auto',
        summaryApi: { mode: 'tavern' }, vectorApi: { mode: 'disabled' },
    };
    const ctx = { chatId: 'scan', chat, chatMetadata: {}, name2: '阿宁', characters: [{ name: '阿宁' }],
        saveMetadata: async () => {}, saveChat: async () => {} };
    let ready, actions;
    const requested = [];
    const empty = new Set();
    const noop = () => {};
    const sandbox = {
        ...modules, auditMemory, ...npc, ...backfill, ...ghost, ...backend, ...provider, EmbeddingService, LongTermEpistemicGraph,
        getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': settings },
        structuredClone, console: { log: noop, warn: noop, error: console.error }, URL, Map, Set, JSON, Math, Number,
        Array, String, Boolean, Promise, RegExp, Object, Error, setTimeout: () => 0, clearTimeout: noop,
        document: { getElementById: () => null, querySelector: () => null },
        jQuery(arg) {
            if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; },
                attr() { return this; }, prop() { return false; } };
        },
        GraphStorage: class {
            async loadGraph() { return null; }
            async loadGraphByMeta() { return null; }
            async saveGraph() {}
            async saveGraphWithUid() {}
            async deleteGraph() {}
        },
        mountMemoryWand: api => { actions = api; return true; }, refreshMemoryPanel: noop,
        openMemoryCenter: () => true, ensureDisplayHideRegex: () => false,
        eventSource: { on: noop }, event_types: { CHAT_CHANGED: 'chat_changed' },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt: noop, saveSettings: noop, saveSettingsDebounced: noop,
        async generateSummary(_, { prompt }) {
            if(ctx.respond) return JSON.stringify(ctx.respond(prompt));
            if(prompt.trim().startsWith('{')||prompt.startsWith('SOURCE 0\n{')) {
                let payload=JSON.parse(prompt.slice(prompt.indexOf('{')));
                ctx.seen=payload;return JSON.stringify({items:payload.sources.map(({source,text})=>{ const evidence=text.match(/阿宁在第\d+站取走信封。|阿宁外出。/)?.[0]; return {source,memories:evidence?[{content:evidence,quote:evidence,sourceType:'ACTOR'}]:[]}; })});
            }
            const sources = prompt.split(/\nSOURCE \d+\n/).slice(1);
            assert.ok(sources.length);
            return JSON.stringify({ items: sources.map((text, source) => {
                const content = text.match(/阿宁在第\d+站取走信封。|阿宁外出。/)?.[0];
                assert.ok(content, '回填必须使用可核对正文');
                requested.push(content);
                assert.ok(requested.length <= 50, '同一任务不得反复提取空回执');
                const id = 'fact' + source;
                return { source, participants: ['阿宁'],
                    facts: empty.has(content) ? [] : [{ id, content, quote: content }],
                    grants: empty.has(content) ? [] : [{ npcId: '阿宁', factId: id, sourceType: 'ACTOR', quote: content }] };
            }) });
        },
    };
    if (withPreset) {
        sandbox.__taBridge__ = { v: 1, getSnapshot: () => ({ presetVersion: '1.5.0.9', historyFloors: 5,
            modules: { historyWindow: true }, capabilities: { floorAnnotation: true } }) };
        sandbox.document[Symbol.for('transam.history.window')] = {
            recentWindowStart: count => Math.floor(Math.max(0, count - 5) / 5) * 5,
        };
    }
    vm.createContext(sandbox);
    script.runInContext(sandbox);
    await ready;
    const graph = vm.runInContext('graph', sandbox);
    return {
        ctx, graph, settings, empty, actions, requested, sandbox,
        pending: vm.runInContext('buildState.silentExtractJobs', sandbox),
        reload: () => vm.runInContext('syncCurrentChatGraph()', sandbox),
        async preview(planned, covered) {
            const plan = await actions.previewBackfill();
            assert.deepEqual([...plan.plannedFloors], planned);
            assert.deepEqual([...plan.coveredFloors], covered);
            assert.equal(requested.length, 0, '预览不能调用提取接口');
            return plan;
        },
        async run(expected, mode = 'gap') {
            const result = await actions.start(mode);
            assert.equal(result?.succeeded, true);
            assert.deepEqual(requested.splice(0), expected, '实际送出的楼层与预览应一致');
            return result;
        },
        verify(indices, stations = indices) {
            assert.deepEqual([...graph.facts.values()].map(f => f.content).sort(), stations.map(quote).sort());
            assert.deepEqual([...graph.coveredFloors.keys()].sort((a, b) => a - b), indices);
        },
    };
}
const baseline=new Map();
let scenario;
const log=(label,...args)=>{
  baseline.set(scenario+'/'+label, JSON.parse(JSON.stringify(args)));
  console.log(...[label,...args].map(x=>JSON.stringify(x)));
};
async function probe(name,n,fn) {
  scenario=name;
  const e=await fixture(n);e.graph.registerNpc('阿宁'); log(name);
  await fn(e);
}
const facts=g=>Array.from(g.facts.values()).map(f=>{const ev=g.events.get(f.eventId);return [f.messageId,f.content,ev?.npcRepair?'npc':ev?.backfill?.sourceKey??ev?.id,!!ev?.backfill?.sourceDeleted,g.knowledgeEdges.get('阿宁')?.has(f.id)]});
const plan=async a=>{const p=await a.previewBackfill();return [[...p.plannedFloors],[...p.coveredFloors]]};
async function recall(g) {
 const outMeta={};
 const result=await g.retrieveContextForNpc({npcId:'阿宁',currentMsgId:12,queryText:'阿宁在第1站取走信封。',outMeta});
 const prompt=g.buildEpistemicPrompt({npcId:'阿宁',...result});
 return {visible:outMeta.visibleCount, promptQuotes:prompt.match(/阿宁在第\d+站取走信封。/g)};
}
await probe('multi',1,async({actions:a,graph:g,ctx:c})=>{
 log('npc',await a.repairNpc('阿宁','smart'),facts(g),await plan(a));await a.start('gap');log('gap',facts(g),await plan(a),await recall(g));
 log('npc2',await a.repairNpc('阿宁','full'),facts(g));
});
await probe('book',1,async({actions:a,graph:g,ctx:c})=>{
 archive(c,[0]);(await c.loadWorldInfo()).entries[1].content=quote(0);await a.start('book');log('book',facts(g),await plan(a));await a.start('gap');log('gap',facts(g),await plan(a),await recall(g));await a.start('gap');log('gap2',facts(g));
});
await probe('deleted',1,async({actions:a,graph:g,ctx:c})=>{
 archive(c,[0]);(await c.loadWorldInfo()).entries[1].content=quote(0);await a.start('book');
 log('mark',g.markTransamBatchInvalidated('part',[0]),facts(g));c.chat[0].is_system=false;delete c.chat[0].extra[meta];delete c.chatMetadata[meta];
 log('npc',await a.repairNpc('阿宁','smart'),facts(g),c.seen?.alreadyKnown,await recall(g));
 await a.start('gap');const pairs=auditMemory(g).duplicates;log('stale duplicates after global repair',pairs,await recall(g));
 if(pairs.length){log('merge stale',await a.resolveAuditDuplicate(...pairs[0]),await recall(g));}
});
for(const mode of ['npc','gap','mixed']){
 await probe('silent-edit-'+mode,4,async({actions:a,graph:g,ctx:c,reload})=>{
 if(mode!=='npc')await a.start('gap');
 if(mode==='mixed')c.chat.push(row(4));
 if(mode!=='gap')await a.repairNpc('阿宁','full');
 log('initial',facts(g)); c.chat.splice(1,1);await reload();log('reload',facts(g),await plan(a));
 if(mode==='gap')await a.start('gap');else log('repair',await a.repairNpc('阿宁','full'));log('final',await recall(g),await plan(a),facts(g));
 });
}
for(const mode of ['gap','npc']){
 await probe('revoke-'+mode,1,async({actions:a,graph:g,ctx:c})=>{
 await a.start('gap');
 const f=[...g.facts.values()][0];log('revoke',await a.revokeNpcFact('阿宁',f.id),facts(g),await plan(a),await recall(g));
 if(mode==='gap')await a.start('gap');else log('repair',await a.repairNpc('阿宁','full'));
 log('after revoke retry',facts(g),await plan(a),await recall(g));
 assert.equal(await a.grantManualKnowledge('阿宁',f.id),true);
 assert.equal((await recall(g)).visible,1);
 });
}
await probe('partial-retry',1,async({actions:a,graph:g,ctx:c})=>{
 c.chat[0].mes='<ta_zh>'+quote(0)+quote(1)+'</ta_zh>';
 const raw=arr=>({items:[{source:0,participants:['阿宁'],facts:arr.map((v,i)=>({id:'id'+i,content:quote(v),quote:quote(v)})),grants:arr.map((v,i)=>({factId:'id'+i,npcId:'阿宁',sourceType:'ACTOR',quote:quote(v)}))}]});
 c.respond=()=>raw([0,7]);await a.start('gap');log('partial',facts(g),await plan(a),await recall(g));
 c.respond=()=>raw([1]);await a.start('gap');log('retry',facts(g),await plan(a),await recall(g));
});
const report=({units,converted,gapFloors,pending,stale,stalePersonalRepair,syncOutcome,syncCompleted,realtimeCovered,backfillConverted})=>({units,converted,gapFloors,pending,stale,stalePersonalRepair,syncOutcome,syncCompleted,realtimeCovered,backfillConverted});
for(const mode of ['clean','invalid','replaced','edited']){
 await probe('archive-sync-'+mode,2,async({actions:a,graph:g,ctx:c,requested:r})=>{
 archive(c,[0,1]);const book=await c.loadWorldInfo();await a.start('book');
 if(['invalid','replaced'].includes(mode))g.markTransamBatchInvalidated('part',[0,1]);
 if(mode==='replaced'){
 for(const m of c.chat)m.extra[meta].batch='part2';book.entries[1].extra[meta].batch='part2';
 }
 if(mode==='edited'){book.entries[1].content=quote(0);}
 log('before',report(await a.inspectTransam()));
 log('sync1',report(await a.syncTransam()),r.splice(0),await recall(g));
 log('sync2',report(await a.syncTransam()),r.splice(0));
 });
}
await probe('manual-partial',1,async({actions:a,graph:g,ctx:c})=>{
 c.chat[0].mes='<ta_zh>'+quote(0)+quote(1)+'</ta_zh>';
 const raw=arr=>({items:[{source:0,participants:['阿宁'],facts:arr.map((v,i)=>({id:'id'+i,content:quote(v),quote:quote(v)})),grants:arr.map((v,i)=>({factId:'id'+i,npcId:'阿宁',sourceType:'ACTOR',quote:quote(v)}))}]});
 c.respond=()=>raw([0,7]);await a.start('gap');const f=[...g.facts.values()][0];log('update',await a.updateFact(f.id,{content:'阿宁取信，留作证据。'}),facts(g));
 log('author additionally grants to Chen',await a.grantManualKnowledge('阿辰',f.id),g.knowledgeEdges.get('阿辰').size);
 c.respond=()=>raw([0,1]);await a.start('gap');log('manual retry',facts(g),await plan(a),await recall(g),{chen:g.knowledgeEdges.get('阿辰')?.size});
});
for(const mode of ['npc','book']){
await probe('inspect-and-merge-'+mode,1,async({actions:a,graph:g,ctx:c})=>{
 if(mode==='npc')await a.repairNpc('阿宁','smart');
 else{archive(c,[0]);(await c.loadWorldInfo()).entries[1].content=quote(0);await a.start('book');}
 await a.start('gap');const pairs=auditMemory(g).duplicates;log('automatic duplicate suggestion',pairs);
 assert.deepEqual(pairs,[]);
 // A previous release could also leave a duplicate in a saved chat.
 const evt=[...g.events.values()].find(v=>mode==='npc'?v.npcRepair:v.backfill?.book);
 const id='legacy-duplicate';
 await g.ingestEvent({event:{...evt},facts:[{id,content:quote(0)}],epistemicGrants:[{npcId:'阿宁',factId:id,sourceType:'ACTOR'}]},{skipEmbedding:true});
 const duplicate=auditMemory(g).duplicates;
 assert.equal(duplicate.length,1);
 assert.equal(duplicate[0][1],id,'保留原文事实');
 const success=await a.resolveAuditDuplicate(...duplicate[0]);log('merged',success,await plan(a),await recall(g));
 await a.start('gap');log('post-merge',await plan(a),await recall(g),auditMemory(g).duplicates);
});
}
await probe('npc-after-change',1,async({actions:a,graph:g,ctx:c,reload})=>{
 await a.repairNpc('阿宁','full');c.chat[0]=row(5);
 await reload();await a.repairNpc('阿宁','full');log('changed',facts(g),await recall(g));
});
await probe('gap-after-change',1,async({actions:a,graph:g,ctx:c,reload})=>{
 await a.start('gap');c.chat[0]=row(5);
 await reload();await a.start('gap');log('changed',facts(g),await recall(g));
});
await probe('negative-hearsay',1,async({actions:a,graph:g,ctx:c})=>{
 const quote='隔音门紧闭，阿宁没有听见沈星说出「密码是三七二九」。';
 c.chat[0].mes='<ta_zh>'+quote+'</ta_zh>';g.registerNpc('沈星');
 c.respond=()=>({items:[{source:0,memories:[{quote,content:'密码是三七二九',heard:'密码是三七二九',sourceType:'HEARSAY',sourceNpc:'沈星'}]}]});
 const res=await a.repairNpc('阿宁','smart');
 const result=await g.retrieveContextForNpc({npcId:'阿宁',currentMsgId:5,queryText:'密码是什么'});
 log('bad extractor claim',res,facts(g),g.buildEpistemicPrompt({npcId:'阿宁',...result}).includes('密码是三七二九'));
});
await probe('npc-first-then-silent-delete-followed-by-gap',4,async({actions:a,graph:g,ctx:c,reload})=>{
 await a.repairNpc('阿宁','full');c.chat.splice(1,1);await reload();await a.start('gap');
 log('after-gap',await plan(a),await recall(g));
});

// Acceptance checks against the expected post-fix behavior.
const observed=(scenario,label)=>{const data=baseline.get(scenario+'/'+label);assert.ok(data,scenario+' / '+label);return data;};
for (const scenario of ['multi','book']) {
 const [records,preview,recall] = observed(scenario,'gap');
 assert.deepEqual(preview,[[],[0]]);
 assert.equal(records.length,1);
 assert.deepEqual(recall,{visible:1,promptQuotes:[quote(0)]});
}
for(const scenario of ['revoke-gap','revoke-npc']){
 assert.equal(observed(scenario,'revoke').at(-1).visible,0);
 assert.equal(observed(scenario,'after revoke retry').at(-1).visible,0);
}
for (const mode of ['gap','npc']) assert.deepEqual(observed(mode+'-after-change','changed')[1].promptQuotes,[quote(5)]);
assert.equal(observed('negative-hearsay','bad extractor claim').at(-1),false);
for (const mode of ['book','npc']) {
 assert.equal(observed('inspect-and-merge-'+mode,'merged')[0],true);
 assert.deepEqual(observed('inspect-and-merge-'+mode,'post-merge'),[[[],[0]],{visible:1,promptQuotes:[quote(0)]},[]]);
}
for (const mode of ['gap','npc','mixed']) {
 const {promptQuotes}=observed('silent-edit-'+mode,'final')[0];
 assert.deepEqual(promptQuotes.sort(),(mode==='mixed'?[0,2,3,4]:[0,2,3]).map(quote));
}
assert.deepEqual(observed('npc-first-then-silent-delete-followed-by-gap','after-gap')[1].promptQuotes.sort(),[0,2,3].map(quote));
assert.deepEqual(observed('partial-retry','retry')[2].promptQuotes.sort(),[0,1].map(quote));
assert.deepEqual(observed('manual-partial','author additionally grants to Chen'),[true,1]);
const manual=observed('manual-partial','manual retry');
assert.equal(manual.at(-1).chen,1);
assert.deepEqual(manual[0].map(f=>f[1]).sort(),['阿宁取信，留作证据。',quote(1)].sort());
const [res,,known,after]=observed('deleted','npc');
assert.equal(res.added,1);
assert.deepEqual(known,[]);
assert.equal(after.visible,1);
for (const mode of ['clean','edited','invalid','replaced']) {
 const [sync,calls]=observed('archive-sync-'+mode,'sync2');
 assert.deepEqual([sync.pending,sync.stale,sync.gapFloors,sync.syncOutcome,calls],[0,0,[],'already_covered',[]]);
}
console.log('PASS gaps — 20 directed scenarios');
