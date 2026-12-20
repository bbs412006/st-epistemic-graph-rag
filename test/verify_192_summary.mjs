import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import vm from 'node:vm';
import {patchFollowupReview,hasFollowupReview} from '../transam_followup_review.js';
import {upgradeHistoryFile} from '../transam_history.js';
import {patchSafeCandidates} from '../transam_safe_candidates.js';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../backfill.js';

const key = 'ta_big_summary_v1';
const quotes = ['沈星答应明天在码头交还钥匙。','陆离看到门槛上的湿脚印。','陆离发现脚印通往码头。'];
const promise = {floor:0,kind:'promise',action:'add',quote:quotes[0],triggerTime:'明天'};
const clue = {floor:1,kind:'thread',action:'open',quote:quotes[1]};
const change = {floor:2,kind:'thread',action:'progress',quote:quotes[2],prior:quotes[1]};
const main = new URL('../transam_followup_review.js',import.meta.url);
const read = file => readFileSync(file,'utf8').replace(/^\uFEFF/,'');
const helper = read(main).match(/^function createHaroFollowupReview\([^\n]*\) \{[\s\S]*?\n\}/m)[0];
const script = text => JSON.parse(text).extensions.tavern_helper.scripts.find(row => row.content.includes('function runSingleSummaryBatch(')).content;
const preset = version => new URL('../../TRANS-AM-v1.5.0.9-haro-dev-' + version + '.json',import.meta.url);
const file = process.env.HARO_REVIEW_TEST_PRESET || [preset('1.9.1'),new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url)].find(existsSync);
const original = file && read(file);
const before = original && script(original.includes('/* P31-haro-followups */') ? original : (await upgradeHistoryFile(original)).json);
const source = original && script((await upgradeHistoryFile(original)).json);

test('只转交本次覆盖且可核对的助手原句，拒绝用户输入、旧摘要、重复、跨楼和模型自授知情人', async () => {
    const rows = [...quotes,'请继续。'].map((text,floor) => ({
        message_id:floor, message:text, is_hidden:true, extra:{[key]:{batch:'batch'}},
    }));
    const current = {chat:rows,chatMetadata:{[key]:{book:'B',ownerChatId:'C'}},getCurrentChatId:()=>'C'};
    let saved;
    const env = {AbortController, quickDisposed:false,bigSummaryAbort:false,
        host:{setTimeout,clearTimeout,__haroMemory__:{applyFollowupReview:r=>{saved=r; return r.isCurrent();}}},
        summaryChatScope:()=>1, bigSummaryKey:key, haroOwnsFollowups:()=>true,
        resolveThFn:name=>name==='getChatMessages' && (range=>{assert.equal(range,'0-3'); return rows;}),
        bigSummaryFingerprint:r=>r.message, bigSummaryContext:()=>current};
    const review = vm.runInNewContext('(' + helper + ')',env)({chat:rows,scope:1},'C',
        rows.map((r,floor)=>({floor,text:r.message,role:floor===3?'user':'assistant'})),rows,
        new Map(rows.map(r=>[r.message_id,r.message])));
    review.collect([null, { ...promise, knowers:['旁人'], id:'fake', content:'错误' }, promise, {...clue, action:'breach'},
        { ...promise, floor:1 }, { ...clue, quote:'小总结' }, { ...clue, floor:3, quote:'请继续。' }, change],new Set([0,1,3]));
    review.collect([{...clue,floor:'1'}],new Set([1]));
    assert.equal(await review.commit('B','batch',[0,1,2,3]),true);
    assert.deepEqual(structuredClone(saved.items),[promise,clue]);
    assert.equal(saved.isCurrent(),false);
    assert.equal(env.activeSummaryBatchAbort,null);
});

test('P32 核查与大总结读写一起升级，未知或改写过的实现原样保留', () => {
    const custom = '/* P31-haro-followups */\nasync function runBigSummary() {\n  return 1;\n}';
    assert.equal(patchFollowupReview(custom),custom);
    assert.equal(hasFollowupReview(custom),false);
    if (!source) return;
    assert.ok(hasFollowupReview(source));
    const shipped = patchSafeCandidates('/* P32-haro-review */\n' + helper).split('\n').slice(1).join('\n');
    assert.ok(source.includes(shipped));
    new vm.Script(source);
    assert.equal(patchFollowupReview(source),source);
    assert.equal(hasFollowupReview(source.replace('followupReview: true,','')),false);
    if (hasFollowupReview(before)) return;
    assert.equal(patchFollowupReview(before.replaceAll('\n','\r\n')).replaceAll('\r\n','\n'),patchFollowupReview(before));
    for (const fn of ['runBigSummary','runSingleSummaryBatch','parseBigSummary','readTaBridgeSnapshot']) {
        const edited = before.replace('function '+fn+'(', 'function '+fn+'(/* custom */');
        assert.ok(edited!==before && patchFollowupReview(edited)===edited,fn);
    }
});

if (source && existsSync(preset('1.4.10'))) test('旧版经 P31 升级和 P31 直接升级得到相同的复核函数', async()=>{
    const old = await upgradeHistoryFile(read(preset('1.4.10')));
    const migrated = script(old.json);
    assert.ok(hasFollowupReview(migrated));
    if (source.includes('/* P31-haro-followups */') && !source.includes('/* Haro scoped analysis v1 */')) {
        assert.equal(migrated,source);
    }
    const reviewFn=txt=>txt.match(/^function createHaroFollowupReview\([^\n]*\) \{[\s\S]*?\n\}/m)?.[0];
    assert.ok(reviewFn(source));
    assert.equal(reviewFn(migrated),reviewFn(source));
});

// Only run the matched functions from the release fixture. No preset setup,
// browser APIs, real generation, or real chat data are needed.
function fixture({count=2, answer, apply, failSave=false, bridge=true}={}) {
    const chat = quotes.slice(0,count).map((message,message_id)=>({message_id,role:'assistant',name:'旁白',message,extra:{}}));
    const stages=[], requests=[], reviews=[];
    let book=[];
    const current = {chat, chatMetadata:{[key]:{book:'B',ownerChatId:'A'}},getCurrentChatId:()=>'A',mainApi:'openai',
        saveMetadata:async()=>stages.push('meta'),
        saveChat:async()=>{ stages.push('save'); if (failSave) throw Error('保存失败'); }};
    const services = {
        getWorldbook:async()=>book, getChatMessages:()=>chat,
        updateWorldbookWith:async(_,update)=>{ book=update(book);stages.push('book'); },
        setChatMessages:async rows=>{ for (const r of rows) Object.assign(chat[r.message_id],r); stages.push('hide'); },
    };
    const env = {
        AbortController,host:{crypto:globalThis.crypto,setTimeout,clearTimeout,__haroMemory__:bridge?{
            async applyFollowupReview(data) {
                stages.push('review'); reviews.push(data);
                return apply ? apply(data) : true;
            }
        }:{}},
        bigSummaryContext:()=>current, summaryChatScope:()=>'A', quickDisposed:false,root:{hidden:false},summaryStatus:{},
        ctx:{eventSource:{on(){},removeListener(){}}}, bigSummaryKey:key, bigSummaryRequestMark:'ARCHIVE',
        haroSummaryOrder:{locked:()=>false},haroOwnsFollowups:()=>true, MAX_SUMMARY_CONTINUATIONS:2,
        resolveThFn:name=>services[name] || (()=>{}), resolveActiveSummaryBookName:()=>({bookName:'B'}),
        ensureSummaryBranchIsolation:async()=>{},restoreOrphanedSummaryFloors:async()=>0, syncChatWorldbookBinding(){},
        bigSummaryBusy:false,pendingWriteBusy:false,bigSummaryAbort:false,bigSummaryKeepFloors:()=>0,
        settleSummaryHostGeneratingState(){},renderSummaryRunState(){},bigSummaryAllEligible:()=>chat,
        matchesFold:()=>false, normalizeSummaryField:value=>String(value||'').trim(),stripSummaryThinkingAndPreamble:v=>v,
        tryParseJsonWithRepair:JSON.parse,recoverSummaryEvents:()=>[],summaryLooksTruncatedJson:()=>true,
        isSummaryAbortError:()=>false,emitTaBridgeEvent:()=>stages.push('batch'),
        async summaryGenerateRawOrKernel(_api,_cfg,_abort,{ordered_prompts}) {
            requests.push(ordered_prompts);
            const {floors} = JSON.parse(ordered_prompts[1].content);
            const event = {from:floors[0].floor,to:floors.at(-1).floor,title:'进展',facts:'事件经过'};
            const payload = answer ? answer(event,requests.length) : {events:[event],haro_review:[promise]};
            return typeof payload === 'string' ? payload : JSON.stringify(payload);
        },
    };
    const helpers = ['createHaroFollowupReview','assertSummaryChat','assertSummaryBatchWritable','bigSummaryEntries','stripLegacyOpenLine',
        'bigSummaryOriginal','bigSummaryFingerprint','bigSummaryRows','bigSummaryText','summaryUncoveredFloors','summaryEventFingerprint',
        'mergeSummaryEvents','recoverSummaryCoverage','parseBigSummary','writeSummaryWorldbook','runSingleSummaryBatch','runBigSummary'];
    const code = helpers.map(name=>source.match(new RegExp('^(?:async )?function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}','m'))[0]);
    vm.runInNewContext(code.join('\n'),env,{timeout:1000});
    return {chat,stages,requests,reviews,env,book:()=>book,run:()=>env.runBigSummary(count,null,{singleBatch:true})};
}

if (source) {
    test('配套大总结向真实哈啰桥写入漏记约定，下一次正文前只有一份署名提醒',async()=>{
        const chat = quotes.slice(0,2).map(mes=>({mes,is_user:false,name:'旁白',extra:{}}));
        const {graph,ctx,idxSandbox:env,taBridgeObj,handlers}=await bootHarness({chatId:'A',bookName:'B',chat});
        ctx.getCurrentChatId=()=>ctx.chatId;
        ctx.chatMetadata[key].ownerChatId='A';
        ctx.saveMetadata=async()=>{};
        Object.assign(taBridgeObj.modules,{haroFollowups:true,followupReview:true});
        Object.assign(env.getSettings(),{speakerMode:'manual',activeSpeaker:'沈星',autoCommitments:true,autoSeedProfileFromLore:false});
        assert.deepEqual(await graph.ingestEvent({
            event:{id:'event',messageId:0,participants:['沈星','陆离'],floorStamp:floorStamp(chat[0])},
            facts:[{id:'key',content:quotes[0]}],
            epistemicGrants:[{npcId:'沈星',factId:'key',sourceType:'ACTOR'}]
        },{skipEmbedding:true}),[]);
        const h=fixture({apply:async request=>{
            for (const row of h.chat) {
                chat[row.message_id].extra=row.extra;
                chat[row.message_id].is_system=row.is_hidden;
            }
            return env.window.__haroMemory__.applyFollowupReview(request);
        }});
        taBridgeObj.busy=true;
        await h.run();
        taBridgeObj.busy=false;
        assert.equal(h.requests.length,1);
        assert.equal(graph.listCommitments({npcId:'沈星'}).length,1);
        assert.equal(graph.listCommitments({npcId:'陆离'}).length,0);
        chat.push({is_user:true, name:'林舟', mes:'沈星，答应交还的钥匙呢？'});
        const prompts=new Map();
        env.setExtensionPrompt=(k,v)=>prompts.set(k,v);
        await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
        const data={type:'normal',messages:[{role:'system',content:prompts.get('epistemic_graph_rag')},
            {role:'user',content:chat[2].mes,__taFloor:2}]};
        await handlers.get('chat_completion_settings_ready')(data);
        assert.match(data.messages.at(-2).content,/【本轮约定与伏笔】[\s\S]*沈星答应明天在码头交还钥匙/);
        assert.equal(data.messages.map(m=>m.content).join('\n').split(quotes[0]).length,2);
    });

    test('合用原大总结和补救请求，每个片段只审核自身已归档楼层，依次核验后再发布归档',async()=>{
        const h=fixture({count:3,answer:(event,n)=>n===1
            ? {events:[{...event,to:0}],haro_review:[promise,{...clue,action:'progress'}]}
            : {events:[event],haro_review:[clue,change]}});
        await h.run();
        assert.equal(h.requests.length,3);
        for (const [system] of h.requests) {
            assert.match(system.content, /"haro_review"/);
            assert.doesNotMatch(system.content,/open_items|未决定事项|with no other fields/);
        }
        assert.deepEqual(h.stages,['book','meta','hide','save','review','batch']);
        assert.deepEqual(structuredClone(h.reviews[0].items),[promise,clue,change]);
        assert.deepEqual(Array.from(h.reviews[0].floors),[0,1,2]);
        assert.equal(h.reviews[0].batch,h.chat[0].extra[key].batch);
        assert.doesNotMatch(JSON.stringify(h.book()),/haro_review|交还钥匙|湿脚印/);
    });

    test('缺失或错误的可选核查不重试，不影响事件。旧桥只收到原 P31 提示',async()=>{
        for (const [bridge,field] of [[true,null],[true,{}],[true,[{...promise,quote:'编造'}]],[false,[promise]]]) {
            const h=fixture({bridge,answer:event=>({events:[event],haro_review:field})});
            await h.run();
            assert.equal(h.requests.length,1);
            assert.equal(h.requests[0][0].content.includes('haro_review'),bridge);
            assert.equal(h.book().length,1);
            assert.equal(h.reviews.length,0);
            assert.ok(!h.book()[0].extra[key].partial);
        }
    });

    test('归档保存未完成时禁止复核。复核失败仍保留已归档事件并拒绝放行下一步',async()=>{
        const lost=fixture({failSave:true});
        await assert.rejects(lost.run(),/保存失败/);
        assert.equal(lost.reviews.length,0);
        for (const fail of ['reject','false','edit','swipe']) {
            const h=fixture({apply:r=>{
                if (fail==='reject') throw Error('写入失败');
                if (fail==='false') return false;
                if (fail==='edit') h.chat[0].message='另一页';
                else h.chat[0].swipe_id=1;
                return r.isCurrent();
            }});
            await assert.rejects(h.run(),/事件已归档.*已完成 1 批/);
            assert.equal(h.book().length,1);
            assert.equal(h.env.bigSummaryBusy,false);
            assert.deepEqual(h.stages.slice(-2),['review','batch']);
        }
    });
}
