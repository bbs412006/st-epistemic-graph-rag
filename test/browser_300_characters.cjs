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
            g.projectPersonaChanges(facts,67,injury);
            const q=['沈星怀疑有人调包了船票','沈星想知道船长去了哪里'];
            for(const content of q)g.updateRoleState('沈星',{kind:'question',content,separate:true,ttl:0},{floor:69});
            window.storyCalls=[];
            const original=wandActions.characterStory;
            wandActions.characterStory=id=>{storyCalls.push(id);return original(id);};
            ui.openMemoryCenter('memories');
        },width===390);
        const panel=page.locator('#eg-memory-panel');
        const click=async selector=>{
            const b=panel.locator(selector).first();
            return touch?b.tap():b.click();
        };
        const act=name=>click('[data-action="'+name+'"]');
        const drawer=panel.locator('[data-wb=characterStory]');
        const choose=key=>click('[data-story-view="'+key+'"]');
        const assertFits=async()=>assert.deepEqual(await drawer.evaluate(box=>[box,...box.querySelectorAll('ol,li,button,span,blockquote')].filter(n=>
            n.clientWidth && n.scrollWidth>n.clientWidth+2).map(n=>[n.tagName,n.className,n.clientWidth,n.scrollWidth])),[]);
        await act('toggleNpcManage');
        await page.evaluate(()=>story.ui.refreshMemoryPanel());
        assert.deepEqual(await page.evaluate(()=>storyCalls),[]);
        const version=await page.evaluate(()=>story.g.graphVersion);
        await act('toggleCharacterStory');
        assert.deepEqual(await page.evaluate(()=>storyCalls),['沈星']);
        assert.match(await drawer.innerText(),/雾港档案员/);
        assert.doesNotMatch(await drawer.innerText(),/初到港口/);
        const source=floor=>click('[data-wb=characterStory] [data-action=storySource][data-floor="'+floor+'"]');
        await source(81);
        assert.match(await drawer.locator('mark').innerText(),/匿名信/);
        await source(81);
        await choose('sheet');
        await source(75);
        assert.match(await drawer.locator('mark').innerText(),/雾港的档案员/);
        assert.match(await drawer.innerText(),/他推开窗/);
        assert.doesNotMatch(await drawer.innerText(),/不可见计划|私密信息|摘要噪音|ta_zh/);
        assert.match(await drawer.innerText(),/末尾/);
        assert.equal(await drawer.locator('img').count(),0);
        await assertFits();
        await choose('timeline');
        await source(75);
        if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-character.png')});
        const next=drawer.locator('[data-action=storyNext]');
        for(let page=0;page<4&&await next.isEnabled();page++)await act('storyNext');
        assert.match(await drawer.innerText(),/初到港口/);
        await source(0);
        assert.match(await drawer.innerText(),/雾港的第一场雨/);
        await act('storyPrev');
        await choose('identities');
        assert.match(await drawer.innerText(),/首次登场/);
        await choose('voice');
        assert.match(await drawer.innerText(),/在下/);
        await page.evaluate(()=>story.ui.refreshMemoryPanel());
        assert.match(await drawer.innerText(),/在下/);
        assert.deepEqual(await page.evaluate(()=>storyCalls),['沈星']);
        assert.equal(await page.evaluate(()=>story.g.graphVersion),version);
        await page.evaluate(()=>story.ctx.chat[65].mes='已换成新的回复。');
        await source(65);
        assert.match(await drawer.innerText(),/未找到这句引文/);
        assert.doesNotMatch(await drawer.innerText(),/已换成新的回复/);
        await act('toggleCharacterStory');
        const role=panel.locator('[data-profile-field=role]');
        await role.fill('代班馆长');
        await click('[data-wb=profileHistoryBox] summary');
        await click('[data-wb=profileHistory] [data-action=storySource][data-floor="75"]');
        assert.match(await panel.locator('[data-wb=profileHistory] mark').innerText(),/雾港的档案员/);
        assert.equal(await role.inputValue(),'代班馆长');
        await click('[data-action=selectNpc][data-npc-id="陆离"]');
        assert.doesNotMatch(await drawer.innerText(),/在下|船票/);
        await click('[data-action=selectNpc][data-npc-id="沈星"]');
        const rows = panel.locator('.egm-role-state-row').filter({hasText:'船票'});
        await rows.locator('[data-action=resolveRoleState]').click();
        await page.waitForFunction(()=>[...document.querySelectorAll('.egm-role-state-row')].some(row=>row.textContent.includes('船票')&&row.textContent.includes('已结束')));
        assert.equal(await panel.locator('.egm-role-state-row').filter({hasText:'船长'}).locator('[data-action=resolveRoleState]').count(),1);
        await click('[data-role-state=kind] + .egm-choice-trigger');
        await page.locator('.egm-choice-menu [role=option][data-value=principle]').click();
        await panel.locator('[data-role-state=content]').fill('绝不伪造航运档案');
        await act('saveRoleState');
        const rule=panel.locator('.egm-role-state-row').filter({hasText:'绝不伪造航运档案'});
        await rule.waitFor();
        assert.match(await rule.innerText(),/原则与底线/);
        assert.match(await rule.innerText(),/长期/);
        await act('toggleCharacterStory');
        await choose('sheet');
        assert.match(await drawer.innerText(),/绝不伪造航运档案/);
        // The open sheet must track a new turn without another click.
        await page.evaluate(async()=>{
            const {ctx,g,ui}=story;
            const {floorStamp}=await import('haro/floor_source.js');
            const goal='沈星决定找回蓝信封。';
            const found='沈星终于找回了蓝信封。';
            for (const [i,content] of [[83,'沈星感到紧张。'],[85,'沈星感到焦虑。']]) {
                const mes=content+(i===83?goal:found);
                ctx.chat.push({is_user:true,name:'林舟',mes:'继续。'},{is_user:false,name:'沈星',mes});
                const event={id:'ev'+i,messageId:i,participants:['沈星'],floorStamp:floorStamp(ctx.chat[i])};
                await g.ingestEvent({event,facts:i===83?[]:[{id:'found',content:found}],
                    epistemicGrants:i===83?[]:[{npcId:'沈星',factId:'found',sourceType:'ACTOR'}]});
                const rows=[{npcId:'沈星',kind:'emotion',content}];
                if (i===83)rows.push({npcId:'沈星',kind:'goal',content:goal});
                g.recordStoryStates(rows,event.id,0,mes);
                ui.refreshMemoryPanel();
            }
        });
        assert.match(await drawer.innerText(),/情绪基调/);
        await source(85);
        assert.match(await drawer.locator('mark').innerText(),/感到焦虑/);
        const goal=panel.locator('.egm-role-state-row').filter({hasText:'蓝信封'});
        assert.match(await goal.innerText(),/第 85 楼已结束/);
        assert.equal(await goal.locator('[data-action=resolveRoleState]').count(),0);
        await act('selectPersona');
        assert.equal(await drawer.isVisible(),false);
        await click('[data-role-field=health] > summary');
        await click('[data-wb=personaProfile] [data-action=storySource][data-floor="67"]');
        assert.match(await panel.locator('[data-wb=personaProfile] mark').innerText(),/左手腕扭伤/);
        assert.deepEqual(errors,[]);
        console.log('PASS character story, source privacy, paging, independent questions and role switches at '+width+'px');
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
