// Offline integration with the actual ES modules, native IndexedDB, old receipts
// and a host mock. No network provider, real chat or account is used.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {shell,css,hostCss,modules,bootstrap,opts} = require('./browser_170.cjs');
const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/backfill-240.json')));

async function verify(browser,width){
    const page=await browser.newPage({viewport:{width,height:844},isMobile:width<600,hasTouch:true});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>route.request().url()==='https://haro.invalid/'?
        route.fulfill({contentType:'text/html',body:shell}):route.abort());
    try {
        await page.goto('https://haro.invalid/');
        await page.addStyleTag({content:(hostCss||'')+css});
        await page.evaluate(bootstrap,{sources:modules,nativeStorage:true});
        const stats=await page.evaluate(async old=>{
            const {g,ctx,handlers}=window.story;
            const {storage,embedder}=await import('haro/runtime_session.js');
            const {storeState}=await import('haro/runtime_state.js');
            const {wandActions:ui}=await import('haro/panel_actions.js');
            const {enqueueGraphWrite}=await import('haro/graph_commit.js');
            const {floorStamp}=await import('haro/backfill.js');
            const {BACKEND_BACKUP_KEY:key,buildBackendBackupEnvelope,resolveBestGraphSnapshot}=await import('haro/backend_sync.js');
            const check=(flag,reason)=>{if(!flag)throw Error(reason)};
            const bounded=(promise,ms=5000)=>new Promise((resolve,reject)=>{
                const timer=setTimeout(()=>reject(Error('fixture timed out')),ms);
                promise.then(resolve,reject).finally(()=>clearTimeout(timer));
            });
            check(await storage.init() instanceof IDBDatabase,'native storage');
            const id='upgrade',uid='archive-240';
            ctx.chatId=id;
            ctx.chat=old.chat;
            const local=old.save;
            local._floorStamps=ctx.chat.map(floorStamp);
            const remote=buildBackendBackupEnvelope(local,{uid,ownerChatId:id,revision:4,updatedAt:1200}).envelope;
            local._syncMeta={uid,revision:4,updatedAt:1200,counts:remote.counts};
            await storage.saveGraphWithUid(id,uid,local);
            ctx.chatMetadata={[key]:remote,epistemic_graph_uid:uid};
            const read=async()=> (await storage.loadGraphByMeta(id,{uid})).graph;
            const reopen=()=>handlers.get('CHAT_CHANGED')();
            const checkOld=()=>{
                const fid=local.facts[0][0];
                check(g.knowledgeEdges.get('阿辰')?.get(fid)?.manual,'manual grant');
                check(g.knowledgeEdges.get('阿宁')?.get(fid)?.distortedContent==='我只看到信封上的红印。','account');
                check(g.facts.get(fid)?.content===local.facts[0][1].content && g.commitments.size===1,'corrected fact and commitment');
            };
            await reopen();
            checkOld();
            const quote='沈星在码头接过了船票。';
            let calls=0;
            ctx.generateRaw=async()=>{
                calls++;
                return JSON.stringify({items:[{source:0,participants:['沈星'],facts:[{id:'s',content:quote,quote}],
                    grants:[{npcId:'沈星',factId:'s',sourceType:'ACTOR',quote}]}]});
            };
            await ui.start('gap');
            check(!calls,'no duplicate model request on upgrade');
            ctx.chat.push({is_user:true,name:ctx.name1,mes:'请收好。',extra:{}},
                {name:'沈星',is_user:false,mes:'<ta_zh>'+quote+'</ta_zh>',extra:{},swipe_id:0});
            const settings=ctx.extensionSettings['st-epistemic-graph-rag'];
            settings.vectorApi={mode:'openai-compatible',model:'offline-test',baseUrl:'https://vector.invalid/v1'};
            const latch=Promise.withResolvers(), entered=Promise.withResolvers();
            embedder.embedTexts=async texts=>{
                check(!storeState.activeWriteContext,'writer locked during vector');
                entered.resolve();
                await latch.promise;
                return texts.map(()=>new Float32Array([1,0]));
            };
            const running=ui.start('gap');
            try {
                await bounded(Promise.race([entered.promise,running.then(()=>{throw Error('no pending vector')})]));
                check(g.facts.size===1 && (await read()).facts.length===1,'unpublished batch leaked');
                check(await bounded(enqueueGraphWrite(id,()=>true)),'writer blocked');
            } finally {latch.resolve();}
            const done=await running;
            check(done.completed===1 && calls===1,'commit once');
            check((await read()).facts.some(([,row])=>row.content===quote && row.embedding?.length===2),'new vector saved');
            await reopen();
            checkOld();
            await ui.start('gap');
            check(calls===1 && g.facts.size===2,'duplicate backfill after reopen');
            // Force a candidate change immediately after IndexedDB accepts the put.
            // The same serial permit must compensate before any next reader.
            settings.vectorApi={mode:'disabled'};
            ctx.chat.push({is_user:true,name:ctx.name1,mes:'下一站。',extra:{}},
                {name:'沈星',is_user:false,mes:quote+'她看了看。',extra:{},swipe_id:0});
            const save=storage.saveGraphWithUid.bind(storage);
            let interrupted=false;
            storage.saveGraphWithUid=async(...args)=>{
                const ok=await save(...args);
                if (!interrupted) {interrupted=true;ctx.chat[4].swipe_id++;}
                return ok;
            };
            let rejected=false;
            try {await ui.start('gap');} catch(err){rejected=/来源已变化|回填保存未确认/.test(err.message);}
            storage.saveGraphWithUid=save;
            check(interrupted && rejected,'swipe not rejected');
            const saved=await read();
            check(g.facts.size===2 && saved.facts.length===2 && !saved.events.some(([,v])=>v.messageId===4),'abandoned batch survived');
            check(resolveBestGraphSnapshot(saved,ctx.chatMetadata[key],{chatId:id,uid}).source==='local','replicas disagree');
            await reopen();
            checkOld();
            check(g.facts.size===2,'abandoned data on re-open');
            return {calls,committed:done.completed};
        },fixture);
        assert.deepEqual(errors,[]);
        assert.deepEqual(stats,{calls:2,committed:1});
        console.log('PASS',width,'2.4.0 upgrade, detached backfill, real IndexedDB rollback and reopen');
    } finally {await page.close();}
}
(async()=>{
    const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath,headless:true});
    try {for (const w of opts.widths.split(',').map(Number))await verify(browser,w);}
    finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
