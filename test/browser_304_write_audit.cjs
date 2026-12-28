// Local Chromium fixture. No external APIs, credentials or saved chats.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const {shell,css,modules,bootstrap,opts}=require('./browser_170.cjs');

async function verify(browser,width) {
    const page=await browser.newPage({offline:true,viewport:{width,height:850},hasTouch:true,isMobile:width<600});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(7000);
    try {
        await page.setContent(shell);
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules});
        await page.evaluate(async()=>{
            const {ctx,handlers,ui}=window.story;
            Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.copied=t;}}});
            Object.assign(ctx,{chatId:'audit-fixture',name2:'雾港故事',chatMetadata:{},chat:[{is_user:true,name:'林舟',mes:'继续。'}]});
            Object.assign(ctx.extensionSettings['st-epistemic-graph-rag'],{realtimeBuildMode:'inline',includeTags:'ta_zh'});
            await handlers.get('CHAT_CHANGED')();
            const quote='沈星站在台上宣布：“明天下午两点在市政厅开会。”';
            const delta={present:['沈星','苏晴'],trackedNpcs:['沈星','苏晴'],facts:[{id:'notice',
                content:'沈星宣布明天下午两点在市政厅开会。',quote}],grants:[
                {factId:'notice',npcId:'沈星',sourceType:'ACTOR',quote},
                {factId:'notice',npcId:'苏晴',sourceType:'WITNESS',quote}
            ]};
            let prose=quote+'十分钟后，苏晴才赶到会场，完全没听到刚才的发言。';
            for(let n=2;n<=10;n++) {
                const text='沈星亲手签收了第'+n+'封信。';
                prose+=text;
                delta.facts.push({id:'letter'+n,content:text,quote:text});
                delta.grants.push({npcId:'沈星',factId:'letter'+n,sourceType:'ACTOR',quote:text});
            }
            ctx.chat.push({is_user:false,name:ctx.name2,swipe_id:0,extra:{},mes:'<ta_zh>'+prose+'</ta_zh><ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>'});
            await handlers.get('MESSAGE_RECEIVED')(1,'normal');
            ui.openMemoryCenter('logs');
        });
        const root=page.locator('#eg-memory-panel');
        await root.locator('[data-log-filter="op"]').tap();
        const detail=root.locator('[data-stage="writes"]').first();
        await detail.locator('summary').tap();
        const rows=detail.locator('.egm-write-line');
        await rows.first().waitFor({state:'visible'});
        assert.ok(await rows.count()>=11);
        const search=root.locator('[data-logs="search"]');
        await search.fill('苏晴');
        await search.blur();
        await page.waitForFunction(()=>document.querySelector('.egm-write-details summary')?.textContent.includes('匹配'));
        if(!await detail.evaluate(d=>d.open)) await detail.locator('summary').tap();
        assert.equal(await detail.locator('.egm-write-item').count(),1);
        const text=await detail.innerText();
        assert.match(text,/沈星/);
        assert.match(text,/苏晴/);
        assert.match(text,/事后才到|未听到/);
        assert.doesNotMatch(text,/第10封/);
        await detail.locator('[data-anonymous="true"]').tap();
        const copied=await page.evaluate(()=>window.copied);
        assert.match(copied,/#1 · f\d+/);
        assert.match(copied,/未写入/);
        assert.doesNotMatch(copied,/沈星|苏晴|市政厅|雾港|notice|签收|audit-fixture/);
        await detail.locator('[data-action="copyWriteAudit"]:not([data-anonymous])').tap();
        assert.match(await page.evaluate(()=>window.copied),/苏晴/);
        await detail.evaluate(d=>d.scrollIntoView({block:'center'}));
        assert.ok(await detail.evaluate(d=>[d,...d.querySelectorAll('button,section,div')].every(n=>n.scrollWidth<=n.clientWidth+2)));
        if (opts.screenshots) await page.screenshot({path:opts.screenshots+'/'+width+'-writes.png'});
        await search.fill('f1');
        await search.blur();
        assert.doesNotMatch(await detail.innerText(),/第10封/);
        await search.fill('');
        await search.blur();
        await page.evaluate(async()=>{
            const {ctx,handlers}=window.story;
            const line='沈星亲手签收了蓝色信封。';
            const chat=[{name:'林舟',is_user:true,mes:'收到信了吗？',extra:{}},
                {name:'雾港故事',is_user:false,mes:'<ta_zh>'+line+'</ta_zh>',swipe_id:0,extra:{}}];
            Object.assign(ctx,{chatId:'audit-backfill',chatMetadata:{},chat});
            ctx.generateRaw=async()=>JSON.stringify({items:[{source:0,participants:['沈星'],
                facts:[{id:'n',content:line,quote:line}],grants:[
                    {npcId:'沈星',sourceType:'ACTOR',factId:'n',quote:line},
                    {npcId:'苏晴',sourceType:'WITNESS',factId:'n',quote:'苏晴并没有在原楼说过这句话。'}]}]});
            await handlers.get('CHAT_CHANGED')();
            const {wandActions}=await import('haro/panel_actions.js');
            await wandActions.start('gap');
            window.story.ui.openMemoryCenter('logs');
        });
        await root.locator('[data-log-filter="op"]').tap();
        const backfill=root.locator('[data-stage="writes"]').first();
        if(!await backfill.evaluate(d=>d.open)) await backfill.locator('summary').tap();
        assert.match(await backfill.innerText(),/本段正文没有这句引文/);
        assert.match(await backfill.innerText(),/签收了蓝色信封/);
        assert.doesNotMatch(await backfill.innerText(),/原楼说过这句话|市政厅/);
        await backfill.locator('[data-anonymous="true"]').tap();
        const anonymous=await page.evaluate(()=>window.copied);
        assert.match(anonymous,/本段正文没有这句引文/);
        assert.doesNotMatch(anonymous,/苏晴|沈星|信封|市政厅|audit-backfill/);
        if (opts.screenshots) await page.screenshot({path:opts.screenshots+'/'+width+'-backfill-writes.png'});
        assert.deepEqual(errors,[]);
        console.log('PASS '+width+'px write audit, lazy detail, matching, anonymous and private clipboard');
    } finally {await page.close();}
}
(async()=>{
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    try {for(const w of opts.widths.split(',').map(Number)) await verify(browser,w);}
    finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
