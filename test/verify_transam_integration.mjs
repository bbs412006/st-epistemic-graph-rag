import assert from 'node:assert/strict';
import {floorStamp,planSources} from '../backfill.js';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {decodeNpcRepair,applyNpcRepair} from '../npc_repair.js';
import {restoreGhostHiddenFloors} from '../ghost_hide.js';
const META='ta_big_summary_v1', name='TRANS-AM';
const chat=[{name:'旁白',is_system:true,mes:'压缩',extra:{transam_summary_hidden:true,transam_history_window:{compact:'压缩',original:'沈星亲手接过玉佩。'},[META]:{batch:'a',floor:0}}},{name:'旁白',is_system:true,mes:'沈星约好三日后见面。',extra:{[META]:{batch:'a',floor:1}}},{name:'旁白',is_system:true,mes:'不应读取的手动隐藏'}];
const refs=[[0,floorStamp(chat[0])],[1,floorStamp(chat[1])]];
const book={entries:{0:{content:'沈星约好三日后见面。',extra:{[META]:{batch:'a',index:0,source:refs}}},1:{content:'约定见面',extra:{[META]:{isPending:true}}}}};
const ctx={chat,chatId:'c',chatMetadata:{[META]:{book:name,ownerChatId:'c'}},loadWorldInfo:async()=>book};
const normal=planSources(ctx,name,book,false);assert.equal(normal.length,1);
const raw=planSources(ctx,name,book,false,{rawFirst:true});assert.equal(raw.length,2);assert.ok(raw[0].text.includes('玉佩'));assert.equal(raw[0].refs.length,1);assert.equal(raw[0].book,'');assert.equal(chat[0].is_system,true);
const g=new LongTermEpistemicGraph();g.registerNpc('沈星');
const decoded=decodeNpcRepair(JSON.stringify({items:[{source:0,memories:[{content:'沈星亲手接过玉佩',quote:'沈星亲手接过玉佩',sourceType:'ACTOR'}]}]}),[raw[0]],g.npcs.get('沈星'));
assert.equal((await applyNpcRepair(g,'沈星',decoded)).added,1);
const event=[...g.events.values()][0];assert.equal(event.messageId,0);assert.equal(event.npcRepair.approximate,false);assert.equal(event.npcRepair.sourceKind,'original');
const both=[{is_system:true,extra:{epistemic_graph_hidden:true,transam_summary_hidden:true}}];restoreGhostHiddenFloors(both);assert.equal(both[0].is_system,true);assert.equal(both[0].extra.epistemic_graph_hidden,undefined);
console.log('[PASS] TRANS-AM original-first repair, exact floor and shared hiding');

const fallback=planSources(ctx,name,book,false,{rawFirst:true,storyFilter:{includeTags:'story'}});
assert.deepEqual(fallback.map(s => [s.refs[0][0],s.book,s.text]), [[0,'','旁白：沈星亲手接过玉佩。']],
    'only the original opening survives the include miss, without reintroducing the aggregate summary');
