import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

// Compare a trusted previous checkout with the checkout or installed package.
// HARO_COMPARE_DIR=/path/to/2.4.0 node test/compare_backfill.mjs [installation]
if (!process.env.HARO_COMPARE_DIR) throw Error('请通过 HARO_COMPARE_DIR 指定 2.4.0 代码所在目录');
const base=resolve(process.env.HARO_COMPARE_DIR);
const next=process.argv[2]?resolve(process.argv[2]):fileURLToPath(new URL('../',import.meta.url));
const mod=(root,file)=>import(pathToFileURL(root+'/'+file+'.js'));
const pairs=await Promise.all([base,next].map(root=>mod(root,'backfill')));
const imgs=await Promise.all([base,next].map(root=>mod(root,'long_term_graph_rag')));
const sample=JSON.parse(readFileSync(new URL('./fixtures/backfill-240.json',import.meta.url)));
assert.deepEqual(Object.keys(pairs[0]),Object.keys(pairs[1]));
const texts=[
'开场白。','<ta_plan>想法</ta_plan><ta_zh><ta_time>2026-04-03</ta_time>取走信封。</ta_zh><ta_record>旧摘要</ta_record>',
'<ta_plan>未闭合的想法<ta_zh>他转身离开。</ta_zh>',
'<ta_zh>他拿起船票。</ta_zh><ta_zh>车门关上了。</ta_zh><ta_graph_delta>{"facts":[]}</ta_graph_delta>',
'<tw12_zh>角色正文</tw12_zh><tw12_plan>想法</tw12_plan>', '＜ta_zh＞开门＜/ta_zh＞',
'<ta_zh>字</ta_zh><scene_card>晴</scene_card>', '【正文】出门。【/正文】',
'<story>古城西门</story>', '<ta_record>【历史摘要】旧记录</ta_record>',
'<ta_zh>沈星的来信。</ta_zh><ta_hub>{"present":["沈星"]}</ta_hub>',
'<!--<ta_zh>示例</ta_zh>--><ta_zh>真实正文</ta_zh>','',
'<ta_zh>'+'夜班轮船靠岸。'.repeat(1350)+'</ta_zh>'];
const filters=[{}, {includeTags:'ta_zh'},{includeTags:'<ta_zh>'},{includeTags:'story,正文',excludeTags:'ta_plan'},
 {includeRegex:'/<ta_zh>([\\s\\S]*?)<\\/ta_zh>/gi'},{includeRegex:'/[broken/g'}];
let checks=0, valid=0;
for(const [i,text] of texts.entries())for(const f of filters)for(const role of ['assistant','user','system','narrator'])for(const swipe of [0,2]){
 const msg={name:'沈星',mes:text,is_user:role==='user',is_system:role==='system',swipe_id:swipe,extra:role==='narrator'?{type:'narrator'}:{}};
 if(i===9)msg.extra.transam_history_window={compact:msg.mes,original:texts[1],swipe};
 if(i===3&&swipe)msg.extra.manual_hidden=true;
 const rows=[msg,{...msg,name:'林舟',is_user:true},{...msg,swipe_id:0}];
 const values=pairs.map(b=> {
   const preview=[0,2].map(k=>[b.floorStamp(rows[k]),b.rowData(rows[k]),b.previewBackfillFloor(rows[k],f,k),b.extractQueryFloorText(rows[k],f,k)]);
   const diagnostics={};
   let sources;
   try {sources=b.planSources({chat:rows,chatMetadata:{}},'',null,false,{rawFirst:true,storyFilter:f,diagnostics});}
   catch(e){if(b.compileBackfillStoryFilter(f).valid)throw e;sources=e.message;}
   return {preview,diagnostics,sources};
 });
 assert.deepEqual(values[0],values[1]);checks++;
 if(Array.isArray(values[0].sources))valid++;
}
const oldRecord=sample.save;
const graphs=imgs.map(({LongTermEpistemicGraph})=>new LongTermEpistemicGraph());
for(const g of graphs)g.deserialize(structuredClone(oldRecord));
assert.deepEqual(graphs[0].serialize(),graphs[1].serialize());
const results=pairs.map((b,k)=>b.assessFloorsRealtimeCoverage([0],sample.chat,graphs[k]));
assert.deepEqual(results[0],results[1]);
console.log('PASS', {checks,valid,invalid:checks-valid,publicAPIs:Object.keys(pairs[1]).length,snapshotRoundTrip:true});
