// Exercise the actual smart-backfill button, IndexedDB, and both profile views.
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
            const line='沈星签收了蓝色信封。';
            ctx.chatId='profile-301';
            ctx.chatMetadata={};
            ctx.name2='雾港纪事';
            ctx.characterId=0;
            ctx.characters=[{name:ctx.name2,data:{character_book:{entries:[{comment:'沈星',keys:['沈星'],
                content:'**职业**：北港医生\n## 外貌特征\n黑色短发\n性格：\n#核心性格\n沉稳细致'}]}}}];
            ctx.chat=[{name:ctx.name1,is_user:true,mes:'签收了吗？',extra:{}},
                {name:ctx.name2,is_user:false,mes:'<ta_zh>'+line+'</ta_zh>',swipe_id:0,extra:{}}];
            Object.assign(ctx.extensionSettings['st-epistemic-graph-rag'],{includeTags:'ta_zh',autoSeedProfileFromLore:true,backfillMode:'gap'});
            window.calls=0;
            ctx.generateRaw=async()=>{
                window.calls++;
                return JSON.stringify({items:[{source:0,participants:['沈星'],facts:[{id:'s',content:line,quote:line}],
                    grants:[{npcId:'沈星',factId:'s',sourceType:'ACTOR',quote:line}]}]});
            };
            await handlers.get('CHAT_CHANGED')();
            window.wand=wandActions;
            ui.openMemoryCenter('backfill');
        });
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>panel.locator(selector).first().tap();
        const act=action=>click('[data-action="'+action+'"]');
        await act('start');
        await page.waitForFunction(()=>window.calls===1 && !wand.getState().running &&
            story.g.getNpcProfile('沈星').publicTraits==='沉稳细致');
        await click('[data-tab="memories"]');
        await act('toggleNpcManage');
        const drawer=panel.locator('[data-wb="characterStory"]');
        const card=panel.locator('[data-wb="npcProfileCard"]');
        for(const [field,value] of Object.entries({role:'北港医生',appearance:'黑色短发',publicTraits:'沉稳细致'})){
            assert.equal(await card.locator('[data-profile-field="'+field+'"]').inputValue(),value);
        }
        assert.match(await card.locator('[data-wb=profileActivity]').innerText(),/最近亲历.*#1.*签收/);
        await act('toggleCharacterStory');
        assert.match(await drawer.innerText(),/沈星签收了蓝色信封/);
        assert.doesNotMatch(await drawer.innerText(),/#核心性格/);
        await drawer.getByText('沈星签收了蓝色信封。',{exact:true}).locator('..').locator('[data-action=storySource]').tap();
        assert.match(await drawer.locator('mark').innerText(),/签收/);
        await click('[data-story-view="sheet"]');
        assert.match(await drawer.innerText(),/最近亲历/);
        assert.equal(await drawer.locator('.egm-story-setting').count(),3);
        assert.equal(await drawer.locator('[data-action=storySource]').count(),1);
        for (const box of [card,drawer]) assert.ok(await box.evaluate(el=>el.scrollWidth<=el.clientWidth+2));
        if (opts.screenshots) {
            await drawer.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
            await page.screenshot({path:path.join(opts.screenshots,width+'-backfill.png')});
        }
        const again=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            const result=await wand.start('gap');
            return [window.calls,result.completed,story.g.facts.size,story.g.getNpcProfile('沈星').publicTraits,
                wand.characterStory('沈星').timeline.filter(row=>row.label==='亲历').length];
        });
        assert.deepEqual(again,[1,0,1,'沉稳细致',1]);
        assert.deepEqual(errors,[]);
        console.log('PASS smart backfill, activity, both profiles, timeline, IndexedDB reopen and replay at '+width+'px');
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
