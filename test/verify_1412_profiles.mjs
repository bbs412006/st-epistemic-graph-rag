import { runtimeSource } from './experience/runtime_source.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {LongTermEpistemicGraph, PROFILE_FIELDS} from '../long_term_graph_rag.js';
import {floorStamp} from '../backfill.js';

const graph = new LongTermEpistemicGraph();
const name = '小周';
const story = (floor, fields) => graph.updateNpcProfile(name, fields, {floor, source:'story'});
const at = floor => graph.getNpcProfileAtFloor(name, floor);
graph.updateNpcProfile(name, {role:'向导'}, {source:'lorebook',recordRevision:false});
story(3,{status:'木屋',appearance:'蓝衣'});
story(12,{status:'旅馆',appearance:'白衣'});
const ctx = {chatId:'A',chat:Array.from({length:21},(_,n)=>({mes:String(n)}))};

// Check the actual UI action's optimistic checks and reversible write.
const entry = runtimeSource();
const range = (s, a, b) => {
    const start = s.indexOf(a), end = s.indexOf(b,start);
    assert.ok(start !== -1 && end > start);
    return s.slice(start,end);
};
const api = new Function('graph','getContext','floorStamp', `
  const storeState={activeGraphChatId:'A'}, archiveState={backfillJob:null}, currentChatId=()=>getContext().chatId;
  const enqueueGraphWrite=(_id,fn)=>fn(), persistCurrentGraph=async()=>{},recordMemoryOp=()=>{},uiHooks={updateStatus(){}};
  ${range(entry,'function floorIdentity(', 'function initFloorSwipeMap(')}
  return ({${range(entry,'    inspectNpcProfileHistory(', '    async seedNpcProfileFromLore(')}});
`)(graph,()=>ctx,floorStamp);
assert.equal(await api.saveNpcProfile(name,{status:'港口'}),true);
assert.equal(at(4).status,'木屋');
assert.equal(at(13).status,'旅馆');
assert.equal(at(20).status,'港口');
const history = api.inspectNpcProfileHistory(name);
assert.deepEqual(history.fields.status, {source:'manual',floor:20});
assert.equal(history.fields.role.source,'lorebook');
assert.deepEqual(history.fields.appearance,{source:'story',floor:12});
assert.deepEqual(history.changes[0],{key:'status',source:'manual',floor:20,previous:'旅馆',value:'港口'});
assert.ok(!JSON.stringify(graph.getNpcProfile(name)).includes('旅馆'));
const edit = {scope:'current',npcId:name,chatId:'A',floor:20,stamp:history.stamp,swipe:0,before:{status:'港口'}};
ctx.chat[20].swipe_id=1;
assert.equal(await api.saveNpcProfile(name,{status:'错分支',__profileEdit:edit}),false);
ctx.chat[20].swipe_id=0;
assert.equal(await api.saveNpcProfile(name,{status:'错误',__profileEdit:{...edit,before:{status:'过时'}}}),false);
assert.equal(at(20).status,'港口');
story(20,{publicTraits:'内向'});
graph.switchSwipeBranch(20,0,1);
assert.equal(at(20).status,'旅馆');
graph.switchSwipeBranch(20,1,0);
assert.equal(at(20).status,'港口');
assert.equal(graph.getNpcProfileHistory(name).fields.status.source,'manual');
assert.equal(graph.getNpcProfileHistory(name).fields.publicTraits.source,'story');
graph.switchSwipeBranch(20,0,1);
assert.ok(await api.saveNpcProfile(name,{status:'老家',__profileEdit:{...edit,scope:'all',before:{status:'旅馆'}}}));
graph.switchSwipeBranch(20,1,0);
assert.equal(at(0).status,'老家');
assert.equal(at(20).status,'老家');
assert.equal(at(20).publicTraits,'内向');
assert.equal(at(4).appearance,'蓝衣');
assert.equal(at(20).appearance,'白衣');
assert.deepEqual(graph.getNpcProfileHistory(name).fields.status,{source:'manual',floor:null});
for(let i=21;i<75;i++) story(i,{appearance:'外套'+i});
const restored = new LongTermEpistemicGraph();
restored.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
assert.equal(restored.getNpcProfileAtFloor(name,4).appearance,'蓝衣');
assert.equal(restored.getNpcProfileHistory(name).fields.status.source,'manual');
restored.updateNpcProfile(name,{appearance:''},{source:'manual',floor:75});
assert.equal(restored.getNpcProfileAtFloor(name,75).appearance,'');
restored.rollbackProfileAtFloor(75);
assert.equal(restored.getNpcProfile(name).appearance,'外套74');

// Profile drafts survive field blur, page refresh and NPC selection. Render only changed fields.
const panelSource = readFileSync(new URL('../memory_panel.js', import.meta.url),'utf8');
const nodes = new Map(), listeners = {};
const card = {
    querySelector(sel) {
        if(sel==='[data-wb="npcProfileCard"]') return card;
        if(!nodes.has(sel)) nodes.set(sel,{value:'',addEventListener(){}});
        return nodes.get(sel);
    },
    addEventListener(evt,fn) {listeners[evt]=fn;}
};
const ui = new Function('actions','document',`
  ${range(panelSource,'const escapeHtml =','function parseTagList(')}
  ${range(panelSource,'const profileLabels =','function renderWorkbench(')}
  return {renderProfileEditor,read:card=>readProfileEdits(card,profileEditors.get(card))};
`)(api,{activeElement:null});
const field = k => card.querySelector(`[data-profile-field="${k}"]`);
const wb = k => card.querySelector(`[data-wb="${k}"]`);
const show = (chat='A',npc=name)=>ui.renderProfileEditor(card,graph.getNpcProfile(npc),chat,npc);
show();
assert.equal(wb('profileScope').value,'current');
assert.match(wb('profileScopeNote').textContent,/第 20 楼/);
assert.match(wb('profileHistory').innerHTML,/第 74 楼/);
assert.equal((wb('profileHistory').innerHTML.match(/<li>/g)||[]).length,20);
field('status').value='<山庄>';
listeners.input();
assert.match(wb('profilePreview').innerHTML,/老家 → &lt;山庄&gt;/);
show('A','小林');
assert.equal(field('status').value,'');
show('B');
assert.equal(field('status').value,'老家');
show();
assert.equal(field('status').value,'<山庄>');
assert.deepEqual(ui.read(card),{status:'<山庄>'});
for(const key of PROFILE_FIELDS) assert.equal(typeof field(key).value,'string');
console.log('[PASS] profile edit scopes, historical replay, swipe isolation, field provenance, preview and drafts');
