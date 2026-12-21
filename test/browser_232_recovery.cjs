// Offline native IndexedDB and real panel actions, including transactional abort.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const {shell,css,hostCss,modules,bootstrap,opts}=require('./browser_170.cjs');

async function check(browser,width){
    const page=await browser.newPage({viewport:{width,height:850},hasTouch:true,isMobile:width<600});
    const errors=[];
    page.setDefaultTimeout(8000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if (m.type()==='error') errors.push(m.text().slice(0,180))});
    await page.route('**/*',r=>r.request().url()==='https://haro.invalid/'?
        r.fulfill({contentType:'text/html',body:shell}):r.abort());
    try {
        await page.goto('https://haro.invalid/');
        if(hostCss) await page.addStyleTag({content:hostCss});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules,nativeStorage:true});
        await page.evaluate(async()=>{
            const {ctx,g,handlers,ui}=window.story;
            const {storage,embedder}=await import('haro/runtime_session.js');
            const {wandActions:actions}=await import('haro/panel_actions.js');
            const {floorStamp}=await import('haro/backfill.js');
            const {BACKEND_BACKUP_KEY:key,buildBackendBackupEnvelope,resolveBestGraphSnapshot}=await import('haro/backend_sync.js');
            const id='native-test',uid='db-01';
            const ensure=(x,why)=>{if(!x)throw Error(why)};
            ensure((await storage.init()) instanceof IDBDatabase,'native IndexedDB required');
            const source='沈星找到了信封。';
            ctx.chatId=id;
            ctx.chat=[{name:'沈星',mes:'钟声响起。'},{is_user:true,name:'林舟',mes:'看看四周。'},
                {name:'沈星',mes:source},{name:'林舟',is_user:true,mes:'收好信封。'}];
            const sample=new g.constructor();
            sample.bindPersona({...ctx,chat:ctx.chat.slice(0,3)});
            sample.addManualFact({content:source,messageId:2,npcIds:['沈星']});
            const local=sample.serialize({binaryEmbeddings:true});
            local._floorStamps=ctx.chat.slice(0,3).map(floorStamp);
            const remote=buildBackendBackupEnvelope(local,{uid,ownerChatId:id,revision:3,updatedAt:1000}).envelope;
            local._syncMeta={uid,revision:3,updatedAt:1000,counts:remote.counts};
            local.personaFloors.push([3,local.activePersonaId]);
            await storage.saveGraphWithUid(id,uid,local);
            ctx.chatMetadata={[key]:remote,epistemic_graph_uid:uid};
            const load=()=>handlers.get('CHAT_CHANGED')();
            const read=async()=> (await storage.loadGraphByMeta(id,{uid})).graph;
            const agree=async revision=>{
                const saved=await read();
                ensure(saved._syncMeta.revision===revision,'local revision '+revision);
                ensure(ctx.chatMetadata[key].revision===revision,'host revision '+revision);
                ensure(resolveBestGraphSnapshot(saved,ctx.chatMetadata[key],{chatId:id,uid}).source==='local','matching copies');
            };
            // Abort the transaction after both the backup and the replacement
            // have been queued. Neither is allowed to survive.
            const put=IDBObjectStore.prototype.put;
            let aborted=false;
            IDBObjectStore.prototype.put=function(record,...rest){
                const result=put.call(this,record,...rest);
                if(record.chatId==='uid:'+uid && !aborted) {
                    aborted=true;
                    this.transaction.abort();
                }
                return result;
            };
            try {await load()} finally {IDBObjectStore.prototype.put=put}
            ensure(aborted,'transaction was not exercised');
            ensure((await read())._syncMeta.revision===3 && ctx.chatMetadata[key].revision===3,'aborted save changed original');
            ensure(!(await storage.recoveryPairs(id,uid)).length,'aborted backup survived');
            await load();
            await agree(4);
            const pair=await storage.recoveryPairs(id,uid,{revision:3});
            ensure(pair.local.personaFloors.length===2 && pair.backend.personaFloors.length===1,'two originals');
            const cfg=host.extension_settings['st-epistemic-graph-rag'];
            cfg.vectorApi={mode:'openai-compatible',apiFormat:'openai',baseUrl:'https://vector.invalid/v1',model:'mock'};
            window.fetch=async(_,request)=>Response.json({data:JSON.parse(request.body).input.map((text,index)=>({index,embedding:[1,2,3]}))});
            ctx.chat.push({is_user:true,name:'林舟',mes:'新一轮尚未收到回复。'});
            g.bindPersona(ctx);
            await actions.reindex();
            await agree(4);
            const patched=await read();
            ensure(patched.facts[0][1].embedding?.length===3,'stored vector');
            ensure(patched.personaFloors.length===2,'vector must leave speaker index alone');
            ctx.chat.pop();
            ctx.chatMetadata[key].graph.facts[0][1].content='沈星找到了另一把钥匙。<img src=x onerror=alert(1)>';
            await load();
            ensure(!actions.getState().hasChat,'real conflict was not blocked');
            ui.openMemoryCenter('overview');
            window.fixture={ctx,id,uid,storage,actions,agree,load,read,key,ensure};
        });
        const panel=page.locator('#eg-memory-panel');
        await panel.locator('[data-action=reviewSnapshots]').click();
        const card=panel.locator('[data-state=snapshotReview]');
        await card.waitFor();
        assert.equal(await panel.locator('[data-action=exportCompact]').isDisabled(),true);
        await card.locator('[data-action=compareSnapshots]').click();
        await card.getByText(/另一把钥匙/).waitFor();
        assert.equal(await card.locator('img').count(),0);
        assert.ok(await card.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
        if(opts.screenshots)await page.screenshot({path:opts.screenshots+'/'+width+'-recovery.png'});
        const use=card.locator('[data-action=restoreSnapshot][data-side=backend]');
        await use.click();
        await panel.locator('[data-action=confirmCancel]').click();
        assert.equal(await card.isVisible(),true);
        await use.click();
        await panel.locator('[data-action=confirmAccept]').click();
        await card.waitFor({state:'hidden'});
        const archive=panel.locator('[data-state=recoveryPairs]');
        await archive.waitFor();
        await archive.locator('summary').click();
        assert.equal(await archive.locator('[data-action=exportSnapshot]').count(),4);
        await page.evaluate(async()=>{
            const {ctx,id,uid,storage,actions,agree,load,read,key,ensure}=window.fixture;
            await agree(5);
            ensure(!(await read()).facts[0][1].embedding,'changed fact inherited old vector');
            const pair=await storage.recoveryPairs(id,uid,{revision:4});
            ensure(pair.local.facts[0][1].embedding.length===3 && pair.backend.facts[0][1].content.includes('另一把'),'manual backup');
            storage.db.close(); storage.db=null;
            await load();
            await agree(5);
            ensure(actions.getState().hasChat,'not reopened');
            await storage.deleteGraph(id);
            ensure(!(await storage.recoveryPairs(id,uid)).length,'delete left private snapshots');
        });
        assert.deepEqual(errors,[]);
        console.log('PASS',width,'native IDB rollback, repair, vector-only write, review, restore and reopen');
    } catch(err) {
        if(opts.screenshots) await page.screenshot({path:opts.screenshots+'/'+width+'-failed.png'});
        console.error(errors);
        throw err;
    } finally {await page.close()}
}
(async()=>{
    if(opts.screenshots) fs.mkdirSync(opts.screenshots,{recursive:true});
    const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath,headless:true});
    try {for (const width of opts.widths.split(',').map(Number)) await check(browser,width)}
    finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
