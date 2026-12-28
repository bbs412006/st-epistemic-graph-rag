// Exercise the actual smart-backfill button, IndexedDB, and the single editable profile.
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
            ctx.chatId='北港来信';
            ctx.chatMetadata={};
            ctx.name2='雾港故事';
            ctx.characterId=0;
            ctx.characters=[{name:ctx.name2,data:{}}];
            const actor='陆青';
            const lines=['在海事处当值的陆青负责航道巡检。','陆青把一头银灰卷发挽进了帽子。',
                '陆青因伤暂停出海，目前留在港区等候复查。','熟悉陆青的人都知道，陆青待人一向和气。','陆青始终对外隐瞒自己是密信的寄件人。'];
            lines.push('陆青一直以来的公开身份为特派调查员。','陆青目前仍隶属于北港公会。','陆青的右手腕缠着绷带。','陆青随身携带铜钥匙。');
            const fields=['role','appearance','status','publicTraits','privateTraits','identity','affiliation','health','items'];
            const values=['航道巡检','银灰卷发','留在港区等候复查','待人一向和气','密信的寄件人'];
            values.push('特派调查员','北港公会','右手腕缠着绷带','铜钥匙');
            ctx.chat=[{name:ctx.name1,is_user:true,mes:'发生了什么？',extra:{}},
                {name:ctx.name2,is_user:false,mes:'<ta_zh>'+lines.join('')+'</ta_zh>',swipe_id:0,extra:{}}];
            const settings=ctx.extensionSettings['st-epistemic-graph-rag'];
            Object.assign(settings,{includeTags:'ta_zh',activeSpeaker:actor,autoSeedProfileFromLore:false,backfillMode:'gap',
                analysisApi:{mode:'tavern'}});
            window.calls=[];
            ctx.generateRaw=async({systemPrompt,prompt})=>{
                if (!systemPrompt.includes('HARO_PROFILE_REVIEW')){
                    calls.push('graph');
                    return JSON.stringify({items:[{source:0,participants:[actor],trackedNpcs:[actor],
                        noNewFacts:true,facts:[],grants:[]}]});
                }
                calls.push('profile');
                const input=JSON.parse(prompt).characters[0];
                return JSON.stringify({profilePatches:lines.map((quote,i)=>({quote,npc:actor,[fields[i]]:values[i],
                    source:input.sources.find(s=>s.text.includes(quote))?.source})).filter(row=>row.source)});
            };
            await handlers.get('CHAT_CHANGED')();
            window.wand=wandActions;
            // Recreate a settled 3.0.1 chat with no grants and no profile.
            await wand.start('gap');
            if ((await wand.previewBackfill()).plannedFloors.length || story.g.getNpcActivity(actor).length ||
                fields.some(k=>story.g.getNpcProfile(actor)[k])) throw Error('expected an empty profile on a settled floor');
            settings.autoSeedProfileFromLore=true;
            ui.openMemoryCenter('backfill');
        });
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>panel.locator(selector).first().tap();
        const act=action=>click('[data-action="'+action+'"]');
        await act('start');
        await page.waitForFunction(()=>window.calls.length===2 && !wand.getState().running &&
            story.g.getNpcProfile('陆青').privateTraits==='密信的寄件人');
        await click('[data-tab="memories"]');
        await act('toggleNpcManage');
        const card=panel.locator('[data-wb="npcProfileCard"]');
        const values=['航道巡检','银灰卷发','留在港区等候复查','待人一向和气','密信的寄件人'];
        const expected=Object.fromEntries(['role','appearance','status','publicTraits','privateTraits'].map((k,i)=>[k,values[i]]));
        Object.assign(expected,{identity:'特派调查员',affiliation:'北港公会',health:'右手腕缠着绷带',items:'铜钥匙'});
        assert.deepEqual(await card.locator('[data-profile-field]').evaluateAll(nodes=>
            Object.fromEntries(nodes.map(n=>[n.dataset.profileField,n.value]))),expected);
        assert.ok(!await card.locator('[data-wb=profileActivity]').isVisible());
        assert.equal(await panel.locator('[data-wb=characterStory],[data-story-view]').count(),0);
        assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+2));
        if(opts.screenshots) {
            await card.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
            await page.screenshot({path:path.join(opts.screenshots,width+'-profile.png')});
        }
        await click('[data-wb=profileHistoryBox] summary');
        await click('[data-wb=profileHistory] [data-action=storySource]');
        assert.ok(await card.locator('mark').count());
        const again=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            const result=await wand.start('gap');
            const p=story.g.getNpcProfile('陆青');
            return [window.calls,result.completed,story.g.facts.size,p.role,p.appearance,p.status,p.publicTraits,p.privateTraits];
        });
        assert.deepEqual(again,[['graph','profile'],0,0,...values]);
        if (!await panel.isVisible()) await page.evaluate(()=>story.ui.openMemoryCenter('memories'));
        if (!await card.isVisible()) await act('toggleNpcManage');
        await act('toggleProfileEdit');
        await card.locator('[data-profile-field=affiliation]').fill('海港联合会');
        await card.locator('[data-profile-field=health]').fill('');
        await card.locator('[data-profile-field=items]').fill('铜钥匙、旧船票');
        await act('saveNpcProfile');
        await page.waitForFunction(()=>story.g.getNpcProfile('陆青').protectedFields.includes('health'));
        const manual=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            await wand.start('gap');
            const {fields,inventory}=story.g.getStructuredNpcProfile('陆青');
            return [fields.affiliation,fields.health,inventory.map(r=>r.name),fields.role,story.g.facts.size];
        });
        assert.deepEqual(manual,['海港联合会','',['铜钥匙','旧船票'],'航道巡检',0]);
        assert.deepEqual(errors,[]);
        console.log('PASS smart profile analysis from zero pending floors, nine saved fields and stable reload at '+width+'px');
    } catch(err) {
        console.error(errors,await page.evaluate(()=>[window.calls,window.story?.g.getNpcProfile('陆青'),document.querySelector('#eg-memory-panel')?.innerText?.slice(0,320)]));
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
