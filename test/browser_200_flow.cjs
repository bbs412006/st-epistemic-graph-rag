// Real extension modules under an isolated Tauri-style mobile event host.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const {shell,css,hostCss,modules,bootstrap,opts,version}=require('./browser_170.cjs');

async function testFlow(browser,width) {
    const page=await browser.newPage({offline:true,viewport:{width,height:850},hasTouch:true,isMobile:width<600});
    page.setDefaultTimeout(6000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    try {
        await page.setContent(shell);
        if(hostCss)await page.addStyleTag({content:hostCss});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules});
        await page.evaluate(async()=>{
            const {ctx,handlers,ui}=window.story;
            Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}});
            Object.defineProperty(navigator,'onLine',{value:true});
            let cfg=host.extension_settings['st-epistemic-graph-rag'];
            cfg.realtimeBuildMode='hybrid';
            cfg.summaryApi={mode:'openai-compatible',baseUrl:'https://adapter.invalid/v1',model:'mock-secret-model',
                apiFormat:'openai',rememberDirect:true,savedApiKey:'fake-private-key'};
            window.fetch=async()=>Response.json({error:{message:'private-payload'}},{status:429,headers:{'Retry-After':'200'}});
            Object.assign(ctx,{chatId:'qa-test',chatMetadata:{},chat:[{is_user:true,mes:'私密用户输入'}]});
            await handlers.get('CHAT_CHANGED')();
            ctx.chat.push({is_user:false,mes:'<ta_zh>沈星翻开了账本。</ta_zh>',name:'沈星'});
            await handlers.get('MESSAGE_RECEIVED')(1,'normal');
            ui.openMemoryCenter('logs');
        });
        const root=page.locator('#eg-memory-panel');
        const pane=root.locator('[data-fold=flow]');
        await pane.locator('summary').tap();
        await page.waitForFunction(()=>document.querySelector('.egm-flow-steps')?.textContent.includes('429'));
        await pane.locator('[data-action=filterFlow]').tap();
        const rows=pane.locator('li');
        assert.ok(await rows.count());
        assert.equal(await rows.count(),await pane.locator('li.is-warn').count());
        await root.locator('[data-logs=search]').fill('#1');
        const retry=pane.locator('[data-action=retryFilteredFloor]');
        assert.equal(await retry.innerText(),'重试 #1');
        assert.equal(await retry.isVisible(),true);
        await pane.locator('[data-action=copyFlow]').tap();
        const copied=await page.evaluate(()=>window.copied);
        assert.ok(copied.includes('v'+version));
        assert.match(copied,/#1 .*限流.*429/);
        assert.doesNotMatch(copied,/private|mock|账本|沈星|私密|adapter|https:|qa-test/);
        const toggle=pane.locator('[data-action=toggleBackground]');
        await toggle.tap();
        assert.match(await toggle.innerText(),/恢复后台/);
        await toggle.tap();
        assert.match(await toggle.innerText(),/暂停后台/);
        assert.ok(await pane.evaluate(p=>[p,...p.querySelectorAll('button,li,ol')].every(n=>n.scrollWidth<=n.clientWidth+2)));
        if (opts.screenshots) await page.screenshot({path:opts.screenshots+'/'+width+'-flow.png'});
        await page.evaluate(()=>{
            const {ctx}=window.story;
            ctx.chat.push({is_user:false,name:'沈星',swipe_id:0,extra:{},
                mes:'<<ta_plan>>内部占位\n<<ta_zh>><ta_time>第2天·正午</ta_time>沈星右臂已经痊愈。</ta_zh>'});
        });
        await root.locator('[data-tab=backfill]').tap();
        const preview=root.locator('[data-fold=floorPreview]');
        await preview.locator('summary').tap();
        const number=preview.locator('[data-preview-field=floor]');
        const recover=preview.locator('[data-action=recoverPreview]');
        assert.equal(await recover.isVisible(),false);
        await number.fill('2');
        await number.blur();
        await recover.waitFor({state:'visible'});
        assert.doesNotMatch(await preview.locator('[data-preview=text]').inputValue(),/内部占位/);
        await recover.tap();
        const dialog=root.locator('dialog.egm-confirm');
        assert.match(await dialog.innerText(),/右臂已经痊愈/);
        assert.doesNotMatch(await dialog.innerText(),/内部占位/);
        await dialog.locator('[data-action=confirmCancel]').tap();
        await number.fill('1');
        await number.blur();
        await recover.waitFor({state:'hidden'});
        assert.deepEqual(errors,[]);
        console.log('PASS '+width+'px timeline, HTTP 429, floor filter, redacted clipboard, pause/resume and isolated single-floor preview');
    }finally{await page.close();}
}
(async()=>{
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({headless:true,executablePath});
    try{for(const w of opts.widths.split(',').map(Number)) await testFlow(browser,w);}
    finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
