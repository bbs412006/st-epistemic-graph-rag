// Offline integration with the real Haro settings, menus and request adapter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { shell, css, hostCss, modules, bootstrap, opts } = require('./browser_170.cjs');

async function check(browser,width) {
    const page=await browser.newPage({offline:true,viewport:{width,height:860},isMobile:width<600,hasTouch:width<600});
    page.setDefaultTimeout(6500);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    try {
        await page.setContent(shell);
        if (hostCss) await page.addStyleTag({content:hostCss});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules});
        await page.evaluate(()=>{
            const {host,story}=window;
            host.eventSource.removeListener=()=>{};
            window.calls=[];
            window.fetch=async(url,opts)=>{
                if (url==='/api/settings/get') return Response.json({settings:{extension_settings:host.extension_settings}});
                if (url!=='https://adapter.invalid/v1/chat/completions') throw Error('unexpected request');
                window.calls.push({body:JSON.parse(opts.body),key:new Headers(opts.headers).get('Authorization')});
                return Response.json({choices:[{message:{content:'ok'}}]});
            };
            Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
                summaryApi:{mode:'openai-compatible',baseUrl:'https://adapter.invalid/v1',model:'builder',
                    disableThinking:true,apiFormat:'openai',rememberDirect:true,savedApiKey:'mock-graph'}
            });
            story.ui.openMemoryCenter('settings');
        });
        const panel=page.locator('#eg-memory-panel');
        const graph=panel.locator('[data-api=summary]'), review=panel.locator('[data-api=analysis]');
        const field=(card,key)=>card.locator('[data-field="'+key+'"]');
        const pick=async(card,key,value)=>{
            await card.locator('[data-choice="'+key+'"]').click();
            await page.locator('.egm-choice-layer[open] [data-value="'+value+'"]').click();
        };
        const act=(card,action)=>card.locator('[data-action="'+action+'"]:visible').click();
        const save=async card=>{
            await act(card,'save');
            await card.locator('[data-state=apiPill].is-ok').waitFor();
        };
        const capture=async (suffix,element)=>{
            const overflow=await panel.locator('.egm-api, .egm-api-body, .egm-api-scope,.egm-thinking-options,.egm-api-compact-summary,.egm-api-custom').evaluateAll(nodes=>
                nodes.filter(e=>e.clientWidth && e.scrollWidth>e.clientWidth+2).map(e=>e.className));
            assert.deepEqual(overflow,[],width+' '+suffix);
            if (opts.screenshots) {
                await element.evaluate(e=>e.scrollIntoView({block:'start'}));
                await page.screenshot({path:opts.screenshots+'/'+width+'-'+suffix+'.png'});
            }
        };
        await panel.locator('[data-api=analysis] .egm-api-scope').waitFor();
        assert.equal(await panel.locator('.egm-api-scope:visible').count(),3);
        assert.equal(await panel.locator('[data-api=vector] [data-field=thinkingLevel]').count(),0);
        await capture('scopes',panel.locator('.egm-apis'));
        await act(review,'toggleApiCard');
        assert.equal(await field(review,'mode').inputValue(),'inherit');
        assert.equal(await field(review,'disableThinking').isChecked(),false);
        await pick(review,'thinkingLevel','medium');
        assert.match(await review.locator('[data-state=thinkingHint]').textContent(),/reasoning_effort = medium/);
        await capture('analysis',review);
        await act(review,'test');
        await save(review);
        await pick(review,'mode','openai-compatible');
        await field(review,'baseUrl').fill('https://adapter.invalid/v1');
        await field(review,'model').fill('analyst');
        await field(review,'apiKey').fill('mock-review');
        await field(review,'maxOutputTokens').fill('3072');
        await pick(review,'thinkingParam','reasoning');
        await capture('custom',review.locator('.egm-api-custom'));
        await act(graph,'toggleApiCard');
        assert.equal(await graph.locator('[data-choice=thinkingLevel]').isVisible(),false);
        await field(graph,'disableThinking').uncheck();
        await pick(graph,'thinkingLevel','low');
        await save(graph);
        assert.equal(await field(review,'apiKey').inputValue(),'mock-review');
        await save(review);
        await act(review,'test');
        await act(graph,'test');
        const calls=await page.evaluate(()=>window.calls);
        assert.deepEqual(calls.map(c=>[c.key,c.body.model,c.body.max_tokens,c.body.reasoning_effort,c.body.reasoning?.effort]),[
            ['Bearer mock-graph','builder',1024,'medium',undefined],
            ['Bearer mock-review','analyst',3072,undefined,'medium'],
            ['Bearer mock-graph','builder',1024,'low',undefined]
        ]);
        await page.evaluate(()=>{
            window.story.ui.toggleMemoryCenter();
            window.story.ui.openMemoryCenter('settings');
        });
        await act(review,'toggleApiCard');
        assert.equal(await field(review,'model').inputValue(),'analyst');
        assert.equal(await field(review,'thinkingLevel').inputValue(),'medium');
        assert.equal(await field(review,'thinkingParam').inputValue(),'reasoning');
        assert.equal(await field(review,'apiKey').inputValue(),'');
        await field(review,'disableThinking').check();
        assert.equal(await review.locator('[data-choice=thinkingLevel]').isVisible(),false);
        await save(review);
        await act(review,'test');
        assert.deepEqual(await page.evaluate(()=>window.calls.at(-1).body.reasoning),{enabled:false});
        assert.deepEqual(errors,[]);
        console.log('PASS API scopes, isolation, persistence and thinking controls at '+width+'px');
    } finally {
        if (errors.length) console.error(errors);
        await page.close();
    }
}

(async()=>{
    if (opts.screenshots) fs.mkdirSync(opts.screenshots,{recursive:true});
    const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath,headless:true});
    try {
        for(const width of opts.widths.split(',').map(Number)) await check(browser,width);
    } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
