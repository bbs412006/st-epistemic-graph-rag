// The actual panel, graph and styles run in Chromium without network access.
// Seed the real graph with an opening, quoted profile, voice and two separate questions.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shell, css, hostCss, modules, bootstrap, opts } = require('./browser_170.cjs');

async function inspect(browser, width) {
    const touch = width < 600;
    const page = await browser.newPage({viewport:{width,height:870},hasTouch:touch,isMobile:touch,offline:true});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(12000);
    try {
        await page.setContent(shell);
        if (hostCss) await page.addStyleTag({content:hostCss});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules});
        await page.evaluate(async light => {
            const {g,ctx,ui}=story;
            const {wandActions}=await import('haro/panel_actions.js');
            ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme=light?'paper-light':'haro-blue';
            const {floorStamp}=await import('haro/floor_source.js');
            const quote='沈星是雾港的档案员。';
            ctx.chat[75].mes='<ta_plan>不可见计划</ta_plan><ta_zh>雨停了。'+quote+'<ta_inner>私密信息</ta_inner>他推开窗。</ta_zh><ta_record>摘要噪音</ta_record>';
            ctx.chat[81].mes='<ta_zh>沈星把匿名信藏在夹层。</ta_zh>';
            ctx.chat[0]={is_user:false,name:'沈星',mes:'雾港的第一场雨。'};
            g.updateNpcProfile('沈星',{status:'初到港口'},{floor:0});
            for(let i=1;i<24;i+=2)g.updateNpcProfile('沈星',{status:'核对第'+i+'册档案'},{floor:i});
            for(const i of [61,63,65]){
                ctx.chat[i].mes='沈星说：“在下要去第'+i+'号码头。”';
                await g.ingestEvent({event:{id:'ev'+i,messageId:i,participants:['沈星'],floorStamp:floorStamp(ctx.chat[i])}});
            }
            g.updateNpcProfile('沈星',{appearance:'黑色短发 <img src=x> '+'Z'.repeat(125)+'末尾'},{recordRevision:false,source:'manual'});
            g.updateNpcProfile('沈星',{role:'雾港档案员'},{floor:75,source:'story',proofs:{role:{quote}}});
            const injury='林舟左手腕扭伤。';
            ctx.chat[67].mes='<ta_zh>'+injury+'</ta_zh>';
            const facts=[{id:'hurt',content:injury,quote:injury,entities:['user'],state:{entity:'user',field:'伤势',value:'左手腕扭伤'}}];
            await g.ingestEvent({event:{id:'ev67',messageId:67,participants:[],floorStamp:floorStamp(ctx.chat[67])},facts});
            g.projectProfileChanges(facts,67,injury);
            window.storyCalls=[];
            const original=wandActions.inspectNpcDetails;
            if (wandActions.characterStory) throw Error('年表接口仍存在');
            if (wandActions.saveRoleState) throw Error('心境接口仍存在');
            wandActions.inspectNpcDetails=id=>{storyCalls.push(id);return original(id);};
            ui.openMemoryCenter('memories');
        },width===390);
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>{
            const b=panel.locator(selector).first();
            return touch?b.tap():b.click();
        };
        const act=name=>click('[data-action="'+name+'"]');
        const drawer=panel.locator('[data-wb=npcProfileCard]');
        assert.equal(await panel.locator('[data-wb=characterStory],[data-story-view],[data-wb=npcRoleStatesBox],[data-action=saveRoleState]').count(),0);
        assert.equal(await drawer.locator('[data-wb=aliases],[data-wb=abilities]').count(),2);
        assert.equal(await drawer.locator('[placeholder]').count(),0);
        const assertFits=async()=>assert.deepEqual(await drawer.evaluate(box=>[box,...box.querySelectorAll('ol,li,button,span,blockquote')].filter(n=>
            n.clientWidth && n.scrollWidth>n.clientWidth+2).map(n=>[n.tagName,n.className,n.clientWidth,n.scrollWidth])),[]);
        assert.deepEqual(await page.evaluate(()=>storyCalls),[]);
        await act('toggleNpcManage');
        const version=await page.evaluate(()=>story.g.graphVersion);
        const role=panel.locator('[data-profile-field=role]');
        assert.equal(await role.inputValue(),'雾港档案员');
        assert.match(await panel.locator('[data-profile-field=appearance]').inputValue(),/末尾/);
        assert.equal(await drawer.locator('img').count(),0);
        await page.evaluate(()=>story.ui.refreshMemoryPanel());
        assert.deepEqual(await page.evaluate(()=>storyCalls),['沈星']);
        assert.equal(await page.evaluate(()=>story.g.graphVersion),version);
        await assertFits();
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-character.png')});
        await act('toggleProfileEdit');
        await role.fill('代班馆长');
        await click('[data-wb=profileHistoryBox] summary');
        const source=()=>click('[data-wb=profileHistory] [data-action=storySource][data-floor="75"]');
        await source();
        assert.match(await drawer.locator('mark').innerText(),/雾港的档案员/);
        assert.match(await drawer.innerText(),/他推开窗/);
        assert.doesNotMatch(await drawer.innerText(),/不可见计划|私密信息|摘要噪音|ta_zh/);
        assert.equal(await role.inputValue(),'代班馆长');
        await source();
        await page.evaluate(()=>story.ctx.chat[75].mes='已换成新的回复。');
        await source();
        assert.match(await drawer.innerText(),/未找到这句引文/);
        assert.doesNotMatch(await drawer.innerText(),/已换成新的回复/);
        await click('[data-wb=profileHistoryBox] summary');
        await click('[data-action=selectNpc][data-npc-id="陆离"]');
        assert.doesNotMatch(await drawer.innerText(),/在下/);
        await click('[data-action=selectNpc][data-npc-id="沈星"]');
        await drawer.locator('[data-wb=aliases]').fill('阿星、星哥');
        await drawer.locator('[data-wb=abilities]').fill('辨音、速记');
        await act('saveNpcProfile');
        await page.waitForFunction(()=>story.g.npcs.get('沈星')?.aliases?.includes('阿星') && story.g.npcs.get('沈星')?.abilities?.includes('辨音'));
        assert.equal(await role.inputValue(),'代班馆长');
        assert.equal(await drawer.locator('[data-wb=aliases]').inputValue(),'阿星, 星哥');
        assert.equal(await drawer.locator('[data-wb=abilities]').inputValue(),'辨音, 速记');
        await act('selectPersona');
        assert.equal(await drawer.isVisible(),true);
        assert.match(await drawer.locator('[data-profile-field=health]').inputValue(),/左手腕扭伤/);
        await click('[data-wb=profileHistoryBox] summary');
        await click('[data-wb=profileHistory] [data-action=storySource][data-floor="67"]');
        assert.match(await drawer.locator('mark').innerText(),/左手腕扭伤/);
        assert.deepEqual(errors,[]);
        console.log('PASS unified profile, moved aliases/abilities, zero placeholders, source privacy and role switches at '+width+'px');
    } finally { await page.close(); }
}
(async()=>{
    if(opts.screenshots)fs.mkdirSync(opts.screenshots,{recursive:true});
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath});
    try {
        for(const width of opts.widths.split(',').map(Number))await inspect(browser,width);
    } finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
