// Exercise first-person extraction and single-person lorebook alignment in the packaged plugin.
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
            ctx.chatId='qa-320-roles';
            ctx.chatMetadata={};
            ctx.name2='雾港纪事';
            ctx.characterId=0;
            ctx.characters=[{name:ctx.name2,data:{extensions:{world:'人物设定'}}}];
            ctx.chatCompletionSettings={prompts:[{identifier:'ta-pov-first',enabled:true,content:'<ta_rule_pov_first>'}]};
            const line='沈星牵着我穿过铜门。';
            const row=(prose,swipe_id=0)=>({name:ctx.name2,is_user:false,mes:'<ta_zh>'+prose+'</ta_zh>',swipe_id,extra:{}});
            ctx.chat=[row(line,3),{name:ctx.name1,is_user:true,mes:'继续。',extra:{}},row('我签下了登记文书。')];
            Object.assign(ctx.extensionSettings['st-epistemic-graph-rag'],{
                includeTags:'ta_zh',autoSeedProfileFromLore:true,backfillMode:'gap',activeSpeaker:'沈星',
                summaryApi:{mode:'tavern'},analysisApi:{mode:'profile',profileId:'analyst'}
            });
            window.calls=[];
            ctx.loadWorldInfo=async book=>{
                calls.push(book);
                return {entries:{0:{key:['沈星'],comment:'沈星',content:'沈星负责修补古籍，银灰短发，担心姐姐的病情。'}}};
            };
            ctx.generateRaw=async({prompt,systemPrompt})=>{
                if (!prompt.includes('第一人称旁白') || !systemPrompt.includes('events')) throw Error('Missing POV or event schema');
                calls.push('graph');
                return JSON.stringify({items:[
                    {source:0,participants:['沈星'],events:[{line:1,text:'沈星牵着林舟穿过铜门。',actors:['沈星']}]},
                    {source:1,participants:['林舟'],events:[{line:1,text:'林舟签下了登记文书。',actors:['林舟']}]}
                ]});
            };
            ctx.ConnectionManagerRequestService={async sendRequest(id,[system,user]){
                if (system.content.includes('HARO_PROFILE_REVIEW'))return '{"profilePatches":[]}';
                if(id!=='analyst'||!user.content.includes('目标角色：沈星')||!user.content.includes('银灰短发'))throw Error('Wrong lore scope');
                calls.push('lore');
                return JSON.stringify({identity:'古籍修复师',role:'修补古籍',appearance:'银灰短发',privateTraits:'担心姐姐的病情'});
            }};
            await handlers.get('CHAT_CHANGED')();
            window.wand=wandActions;
            ui.openMemoryCenter('backfill');
        });
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>panel.locator(selector).first().tap();
        const act=action=>click('[data-action="'+action+'"]');
        await act('start');
        await page.waitForFunction(()=>window.calls.includes('lore') && !wand.getState().running &&
            story.g.getNpcProfile('沈星').appearance==='银灰短发');
        const inspect=()=>page.evaluate(()=>wand.getState().inspector.npcs.map(n=>[n.name,n.memoryCount]));
        assert.deepEqual(await inspect(),[['林舟',2],['沈星',1]]);
        assert.deepEqual(await page.evaluate(()=>window.calls),['人物设定','graph','lore']);
        await click('[data-tab="memories"]');
        await act('toggleNpcManage');
        const card=panel.locator('[data-wb="npcProfileCard"]');
        const values=await card.locator('[data-profile-field]').evaluateAll(nodes=>
            Object.fromEntries(nodes.map(n=>[n.dataset.profileField,n.value])));
        assert.equal(values.identity,'古籍修复师');
        assert.equal(values.privateTraits,'担心姐姐的病情');
        assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+2));
        await act('selectPersona');
        await page.waitForFunction(()=>document.querySelector('#eg-memory-panel').innerText.includes('铜门'));
        assert.match(await panel.innerText(),/登记文书/);
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-roles.png')});
        const again=await page.evaluate(async()=>{
            await story.handlers.get('CHAT_CHANGED')();
            await wand.start('gap');
            return [window.calls.filter(c=>c==='lore'||c==='graph'),story.g.facts.size,
                wand.inspectNpc(story.g.activePersonaId).items.length,story.g.getNpcProfile('沈星').identity];
        });
        assert.deepEqual(again,[['graph','lore'],2,2,'古籍修复师']);
        assert.deepEqual(errors,[]);
        console.log('PASS first-person, lore sync, controls and IndexedDB reopen at '+width+'px');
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
