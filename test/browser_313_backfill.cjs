// Exercise a sparse first answer and its targeted evidence review in the mobile panel.
const {chromium}=require('playwright');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {shell,css,hostCss,modules,bootstrap,opts}=require('./browser_170.cjs');

async function verify(browser,width){
    const page=await browser.newPage({viewport:{width,height:852},hasTouch:true,isMobile:width<600});
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    page.setDefaultTimeout(12000);
    await page.route('**/*',route=>route.request().url()==='https://haro.invalid/'?
        route.fulfill({contentType:'text/html',body:shell}):route.abort());
    try {
        await page.goto('https://haro.invalid/');
        await page.addStyleTag({content:(hostCss||'')+css});
        await page.evaluate(bootstrap,{sources:modules,nativeStorage:true});
        await page.evaluate(async()=>{
            const {ctx,handlers,ui}=window.story;
            const {wandActions}=await import('haro/panel_actions.js');
            const {storage}=await import('haro/runtime_session.js');
            if (!(await storage.init() instanceof IDBDatabase)) throw Error('Native IndexedDB unavailable');
            ctx.chatId='proof-313';
            ctx.chatMetadata={};
            ctx.name2='雾港纪事';
            ctx.characterId=0;
            ctx.characters=[{name:ctx.name2,data:{}}];
            const slip='{{user}}把旧船票收回了口袋。随后在登记簿上签下名字。';
            const quote='沈星宣布：“第九艘渡轮今天停在南岸。”';
            const ask=(line,swipe_id=0)=>({name:ctx.name2,is_user:false,mes:'<ta_zh>'+line+'</ta_zh>',swipe_id,extra:{}});
            ctx.chat=[ask(slip,3),{name:ctx.name1,is_user:true,mes:'继续。',extra:{}},ask('你合上了笔记本。'+quote)];
            Object.assign(ctx.extensionSettings['st-epistemic-graph-rag'],{includeTags:'ta_zh',autoSeedProfileFromLore:false,backfillMode:'gap'});
            window.calls=0;
            ctx.generateRaw=async req=>{
                window.calls++;
                if(JSON.stringify(req).includes('HARO_PROOF_REVIEW')){
                    return JSON.stringify({items:[{source:0,proofs:[{candidate:1,from:1,to:2}]}]});
                }
                const evidence='在登记簿上签下名字';
                return JSON.stringify({items:[
                    {source:0,participants:['林舟'],facts:[{id:'x',content:'林舟在登记簿上签名。',quote:evidence}],
                        grants:[{npcId:'林舟',factId:'x',sourceType:'ACTOR',quote:evidence}]},
                    {source:1,participants:['沈星'],facts:[{id:'s',content:quote,quote}],
                        grants:[{npcId:'沈星',factId:'s',sourceType:'ACTOR',quote},
                            {npcId:'林舟',factId:'s',sourceType:'WITNESS',quote}]}
                ]});
            };
            await handlers.get('CHAT_CHANGED')();
            window.wand=wandActions;
            ui.openMemoryCenter('backfill');
        });
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>panel.locator(selector).first().tap();
        const act=action=>click('[data-action="'+action+'"]');
        await act('start');
        await page.waitForFunction(()=>window.calls>=2 && !wand.getState().running);
        const inspect=()=>page.evaluate(()=>wand.getState().inspector.npcs.map(n=>[n.name,n.memoryCount]));
        assert.deepEqual(await inspect(),[['林舟',2],['沈星',1]]);
        await click('[data-tab="memories"]');
        await act('selectPersona');
        await page.waitForFunction(()=>document.querySelector('#eg-memory-panel').innerText.includes('登记簿'));
        assert.match(await panel.innerText(),/第九艘渡轮/);
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-player.png')});
        await click('[data-tab="logs"]');
        await click('[data-log-filter="op"]');
        await click('[data-stage="writes"] summary');
        const detail=panel.locator('[data-stage="writes"]').first();
        assert.match(await detail.innerText(),/已补齐/);
        await detail.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-proof.png')});
        const again=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            await wand.start('gap');
            return [window.calls,story.g.facts.size,wand.inspectNpc(story.g.activePersonaId).items.length];
        });
        assert.deepEqual(again,[2,2,2]);
        assert.deepEqual(errors,[]);
        console.log('PASS protagonist, proof review, witness and IndexedDB reopen at '+width+'px');
    } catch(err) {
        console.error(errors,await page.evaluate(()=>[window.calls,window.story?.g.getNpcProfile('沈星'),document.querySelector('#eg-memory-panel')?.innerText?.slice(0,320)]));
        throw err;
    } finally {await page.close();}
}
(async()=>{
    if(opts.screenshots) fs.mkdirSync(opts.screenshots,{recursive:true});
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath});
    try {for(const width of opts.widths.split(',').map(Number))await verify(browser,width);}
    finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
