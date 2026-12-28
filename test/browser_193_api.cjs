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
            window.vectorCalls=[];
            window.rerankCalls=[];
            const cfg=host.extension_settings['st-epistemic-graph-rag'];
            Object.assign(cfg,{vectorApi:{mode:'openai-compatible',baseUrl:'https://adapter.invalid/v1',
                model:'test-vector',apiFormat:'openai'}});
            host.extension_settings.regex[0].disabled=true;
            window.fetch=async(url,opts)=>{
                if (url==='/api/settings/get') return Response.json({settings:{extension_settings:host.extension_settings}});
                if (url==='https://adapter.invalid/v1/embeddings') {
                    window.vectorCalls.push(JSON.parse(opts.body).input);
                    return Response.json({data:[{index:0,embedding:[1,2,3]}]});
                }
                if (url==='https://adapter.invalid/v1/rerank') {
                    window.rerankCalls.push({body:JSON.parse(opts.body),key:new Headers(opts.headers).get('Authorization')});
                    return Response.json({results:[{index:0,relevance_score:0.93},{index:1,relevance_score:0.11}]});
                }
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
        assert.equal(await panel.locator('.egm-api-scope:visible').count(),4);
        assert.deepEqual(
            await panel.locator('.egm-apis > [data-api]').evaluateAll(nodes => nodes.map(n => n.dataset.api)),
            ['summary', 'analysis', 'vector', 'rerank']
        );
        assert.equal(await panel.locator('[data-api=vector] [data-field=thinkingLevel]').count(),0);
        assert.equal(await panel.locator('[data-api=vector] [data-field=twinTailMode]').count(),0);
        await capture('scopes',panel.locator('.egm-apis'));
        const openAdv = async card => {
            const fold = card.locator('[data-api-fold="advanced"]');
            if (await fold.evaluate(el => !el.open)) await fold.locator('> summary').click();
        };
        await act(review,'toggleApiCard');
        assert.equal(await field(review,'mode').inputValue(),'inherit');
        await openAdv(review);
        assert.equal(await field(review,'twinTailMode').inputValue(),'auto');
        assert.match(await review.locator('[data-state=twinTailHint]').textContent(),/跟随建图/);
        await pick(review,'twinTailMode','plugin');
        assert.match(await review.locator('[data-state=twinTailHint]').textContent(),/白名单/);
        await field(review,'stream').check();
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
        await openAdv(review);
        await field(review,'maxOutputTokens').fill('3072');
        await pick(review,'thinkingParam','reasoning');
        await capture('custom',review.locator('.egm-api-custom'));
        await act(graph,'toggleApiCard');
        await openAdv(graph);
        await pick(graph,'twinTailMode','direct');
        assert.match(await graph.locator('[data-state=twinTailHint]').textContent(),/直连/);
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
        const rerank=panel.locator('[data-api=rerank]');
        await act(rerank,'toggleApiCard');
        assert.deepEqual(
            await field(rerank,'mode').locator('option').evaluateAll(nodes => nodes.map(o => o.value)),
            ['rerank-api', 'openai-compatible']
        );
        assert.equal(await field(rerank,'mode').inputValue(),'rerank-api');
        assert.equal(await rerank.locator('[data-state=rerankLlmControls]').isVisible(),false);
        assert.equal(await rerank.locator('[data-state=apiFormatWrap]').isVisible(),false);
        await field(rerank,'baseUrl').fill('https://adapter.invalid/v1');
        await field(rerank,'model').fill('BAAI/bge-reranker-v2-m3');
        await field(rerank,'apiKey').fill('mock-rerank');
        await capture('rerank-api',rerank);
        await act(rerank,'test');
        await rerank.locator('[data-api-result=rerank]').getByText(/专业精排/).waitFor();
        const rCalls=await page.evaluate(()=>window.rerankCalls);
        assert.equal(rCalls.length,1);
        assert.equal(rCalls[0].key,'Bearer mock-rerank');
        assert.equal(rCalls[0].body.model,'BAAI/bge-reranker-v2-m3');
        await save(rerank);
        await pick(rerank,'mode','openai-compatible');
        assert.equal(await rerank.locator('[data-state=rerankLlmControls]').isVisible(),true);
        assert.equal(await rerank.locator('[data-state=apiFormatWrap]').isVisible(),true);
        await capture('rerank-llm',rerank);
        await pick(rerank,'mode','rerank-api');
        assert.equal(await rerank.locator('[data-state=rerankLlmControls]').isVisible(),false);
        await save(rerank);
        await page.evaluate(()=>{
            window.story.ui.toggleMemoryCenter();
            window.story.ui.openMemoryCenter('settings');
        });
        await act(review,'toggleApiCard');
        assert.equal(await field(review,'model').inputValue(),'analyst');
        assert.equal(await field(review,'twinTailMode').inputValue(),'plugin');
        assert.equal(await field(graph,'twinTailMode').inputValue(),'direct');
        assert.equal(await field(review,'stream').isChecked(),true);
        assert.equal(await field(graph,'stream').isChecked(),false);
        assert.equal(await field(review,'thinkingLevel').inputValue(),'medium');
        assert.equal(await field(review,'thinkingParam').inputValue(),'reasoning');
        assert.equal(await field(review,'apiKey').inputValue(),'');
        await act(rerank,'toggleApiCard');
        assert.equal(await field(rerank,'mode').inputValue(),'rerank-api');
        assert.equal(await field(rerank,'model').inputValue(),'BAAI/bge-reranker-v2-m3');
        assert.equal(await field(rerank,'apiKey').inputValue(),'');
        if (await review.getAttribute('data-expanded') !== 'true') await act(review,'toggleApiCard');
        await field(review,'disableThinking').check();
        assert.equal(await review.locator('[data-choice=thinkingLevel]').isVisible(),false);
        await save(review);
        await act(review,'test');
        assert.deepEqual(await page.evaluate(()=>window.calls.at(-1).body.reasoning),{enabled:false});
        const vector=panel.locator('[data-api=vector]');
        if (await vector.getAttribute('data-expanded')!=='true') await act(vector,'toggleApiCard');
        const limit=vector.locator('[data-config-field=vectorTimeoutMs]');
        assert.equal(await limit.inputValue(),'3');
        const policy=vector.locator('[data-state=vectorPolicy]');
        assert.match(await policy.innerText(),/设置上限 3 秒，当前最多等 3 秒/);
        await pick(vector,'vectorWaitMode','fixed');
        await limit.fill('1.75');
        await limit.blur();
        await page.waitForFunction(()=>host.extension_settings['st-epistemic-graph-rag'].vectorTimeoutMs===1750);
        await page.waitForFunction(()=>document.querySelector('[data-state=vectorPolicy]').textContent.includes('每轮最多等 1.75 秒'));
        await act(vector,'vectorLoad');
        const result=vector.locator('[data-api-result=vector]');
        await result.getByText(/模拟召回.*秒/).waitFor();
        const samples=await page.evaluate(()=>window.vectorCalls);
        assert.equal(samples.length,1);
        assert.ok(samples[0][0].length>200);
        assert.doesNotMatch(samples[0][0],/雾港|林舟|沈星/);
        assert.ok(await vector.evaluate(root=>[root,...root.querySelectorAll('button,.egm-api-grid')].every(n=>!n.clientWidth || n.scrollWidth<=n.clientWidth+2)));
        if (opts.screenshots) {
            await vector.locator('[data-state=vectorPolicy]').evaluate(el=>el.scrollIntoView({block:'center'}));
            await page.screenshot({path:opts.screenshots+'/'+width+'-vectors.png'});
        }
        await pick(vector,'vectorWaitMode','fast');
        await page.waitForFunction(()=>host.extension_settings['st-epistemic-graph-rag'].vectorWaitMode==='fast');
        assert.ok(await limit.isDisabled());
        assert.match(await policy.innerText(),/只读已有缓存/);
        await act(panel,'repairRegex');
        await panel.locator('[data-action=confirmAccept]').click();
        await page.waitForFunction(()=>host.extension_settings.regex[0].disabled===false);
        await act(panel,'checkRegex');
        assert.match(await panel.locator('[data-state=regexHealth]').innerText(),/已启用/);
        const advanced = panel.locator('details').filter({has:page.locator('[data-config-field="llmRerank"]')}).last();
        await advanced.locator('summary').first().click();
        const precision = panel.locator('[data-config-field="llmRerank"]');
        const smart = panel.locator('[data-config-field="llmRerankSmart"]');
        const deadline = panel.locator('[data-config-field="llmRerankTimeoutMs"]');
        assert.equal(await precision.isChecked(),false);
        assert.equal(await deadline.isVisible(),false);
        await precision.check();
        await smart.waitFor();
        assert.ok(await smart.isChecked());
        assert.equal(await deadline.inputValue(),'5');
        await deadline.fill('45');
        await deadline.blur();
        await page.waitForFunction(()=>host.extension_settings['st-epistemic-graph-rag'].llmRerankTimeoutMs===45000);
        await deadline.fill('0.9');
        await deadline.blur();
        await page.waitForFunction(()=>host.extension_settings['st-epistemic-graph-rag'].llmRerankTimeoutMs===900);
        await smart.uncheck();
        await page.waitForFunction(()=>host.extension_settings['st-epistemic-graph-rag'].llmRerankSmart===false);
        assert.ok(await advanced.evaluate(root=>[root,...root.querySelectorAll('label')].every(e=>e.scrollWidth<=e.clientWidth+2)));
        await precision.uncheck();
        await deadline.waitFor({state:'hidden'});
        await precision.check();
        assert.equal(await deadline.inputValue(),'0.9');
        assert.equal(await smart.isChecked(),false);
        assert.deepEqual(errors,[]);
        console.log('PASS API scopes, isolation, persistence, vector wait, synthetic load, regex repair and thinking controls at '+width+'px');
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
