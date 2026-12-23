// Exercise reversible compaction with real IndexedDB in the packaged plugin.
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
            const {floorStamp}=await import('haro/floor_source.js');
            ctx.chatId='qa-321-memory';
            ctx.chatMetadata={};
            ctx.name2='雾港纪事';
            ctx.characterId=0;
            ctx.characters=[{name:ctx.name2,data:{}}];
            const water='沈星喝了一口水。',letter='沈星读完信，得知明天上午九点要开会。';
            ctx.chat=[{name:ctx.name1,is_user:true,mes:'继续。',swipe_id:0,extra:{}},
                {name:ctx.name2,is_user:false,mes:'<ta_zh>'+water+letter+'</ta_zh>',swipe_id:0,extra:{}}];
            Object.assign(ctx.extensionSettings['st-epistemic-graph-rag'],{
                includeTags:'ta_zh',autoSeedProfileFromLore:false,backfillMode:'gap',activeSpeaker:'沈星',
                summaryApi:{mode:'tavern'},analysisApi:{mode:'profile',profileId:'analyst'}
            });
            await handlers.get('CHAT_CHANGED')();
            window.wand=wandActions;
            const g=window.story.g;
            g.bindPersona(ctx);
            const stamp=floorStamp(ctx.chat[1]);
            const facts=[water,letter].map((content,i)=>({id:'old'+i,content,entities:['沈星']}));
            await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:['沈星'],floorStamp:stamp,swipe:0,coverageComplete:true},
                facts,epistemicGrants:facts.map(f=>({npcId:'沈星',factId:f.id,sourceType:'ACTOR'}))});
            g.coveredFloors.set(1,stamp);
            g.planMemoryQuality(()=>water+letter);
            ui.openMemoryCenter('memories');
        });
        const panel=page.locator('#eg-memory-panel');
        const compact=panel.locator('[data-filter="compacted"]');
        assert.equal(await compact.innerText(),'已精简 1');
        assert.match(await panel.innerText(),/明天上午九点/);
        assert.doesNotMatch(await panel.innerText(),/喝了一口水/);
        await compact.tap();
        const btn=panel.locator('[data-action="restoreCompacted"]');
        await btn.waitFor({state:'visible'});
        assert.match(await panel.innerText(),/喝了一口水/);
        assert.doesNotMatch(await panel.innerText(),/明天上午九点/);
        assert.ok(await panel.locator('[data-fact-card="old0"]').evaluate(el=>el.scrollWidth<=el.clientWidth+2));
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-quality.png')});
        await btn.tap();
        await compact.waitFor({state:'hidden'});
        await page.waitForFunction(()=>story.g.facts.get('old0')?.qualityKeep);
        assert.match(await panel.innerText(),/明天上午九点/);
        assert.match(await panel.innerText(),/喝了一口水/);
        const again=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            const role=wand.inspectNpc('沈星');
            return [story.g.facts.size,role.items.length,role.compacted.length,story.g.knowledgeEdges.get('沈星').size];
        });
        assert.deepEqual(again,[2,2,0,2]);
        assert.deepEqual(errors,[]);
        console.log('PASS compacted list, restore, branch and IndexedDB reopen at '+width+'px');
    } catch(err) {
        console.error(errors,await page.evaluate(()=>[window.story?.g.graphVersion,document.querySelector('#eg-memory-panel')?.innerText?.slice(0,550)]));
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
