// node test/benchmark_ui.cjs [--root checkout] [--host-css path/to/ST/public] [--samples 9]
// Run one browser at a time on the same machine. medianMs is the warm UI
// handler, microtasks and forced style/layout flush, excluding paint and
// animation duration. nextFrameMs also includes the wait to the following
// animation frame (a scheduling cross-check, not device FPS or paint time).
// Data setup and model calls are not timed. No network access is required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
// Keep the offline host and story fixed. Only the extension comes from --root.
const fixture = require('./browser_170.cjs');
const samples = Number(fixture.opts.samples);
assert.ok(Number.isSafeInteger(samples) && samples >= 3, 'Use at least 3 samples');

async function populate() {
    const {g, ctx, handlers, prompts} = window.story;
    for (let i=0;i<12;i++) g.registerNpc('船员'+i);
    const cast = [...g.npcs.keys()];
    // A 314-message conversation, 1,006 facts and 20 NPCs. Each lead has
    // more than a full page of memories. NPCs have unequal access.
    for (let batch=0;batch<100;batch++) {
        const floor = ctx.chat.length+1;
        const facts=[], epistemicGrants=[];
        for (let j=0;j<10;j++) {
            const id = 'bench_'+batch+'_'+j;
            const npc = j<2 ? ['沈星','陆离'][j] : cast[2+(batch*8+j-2)%(cast.length-2)];
            facts.push({ id, content:npc+'核对了第'+batch+'批渡船名册，发现船票编号'+id+'有缺损。' });
            epistemicGrants.push({npcId:npc,factId:id,sourceType:'ACTOR'});
        }
        ctx.chat.push({is_user:true,name:'林舟',mes:'名册核对得怎样了？',extra:{}},
            {is_user:false,name:'沈星',mes:facts.map(f=>f.content).join(''),extra:{}});
        await g.ingestEvent({event:{id:'batch_'+batch,messageId:floor,participants:['沈星','陆离']},
            facts,epistemicGrants},{skipEmbedding:true});
    }
    // Use the actual interceptor and final-request hook, without an API call.
    const generations=16;
    for(let turn=0;turn<generations;turn++) {
        const mes='沈星，渡船名册第'+(turn+1)+'批的船票有缺损吗？';
        ctx.chat.push({is_user:true,name:'林舟',mes,extra:{}});
        await window.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,()=>{},'normal');
        const text=prompts.get('epistemic_graph_rag');
        if (!text) throw Error('Missing generation context');
        await handlers.get('CHAT_COMPLETION_SETTINGS_READY')({type:'normal',
            messages:[{role:'system',content:text},{role:'user',content:mes}]});
        ctx.chat.push({is_user:false,name:'沈星',mes:'我再查查第'+(turn+1)+'批。',extra:{}});
    }
    return {messages:ctx.chat.length,npcs:g.npcs.size,facts:g.facts.size,generations};
}

async function exercise(samples) {
    const { ui } = window.story;
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    const el=selector=>document.querySelector(selector);
    const active=tab=>'[data-tab="'+tab+'"][aria-selected="true"]';
    const npc=name=>'[data-action="selectNpc"][data-npc-id="'+name+'"]';
    const node=name=>'[data-state="relationGraph"] svg [data-rc="person"][data-id="'+name+'"]';
    const metrics = new Map();
    let changes = 0;
    const observer = new MutationObserver(records=>{changes+=records.length});
    const rounds = samples+2;
    for (let i=0;i<=rounds;i++) {
        await frame();
        // Mutation sampling runs separately so the observer does not distort timings.
        if (i===rounds) observer.observe(document.body,{subtree:true,attributes:true,childList:true,characterData:true});
        async function measure(key, selector, expected) {
            const target = selector && el(selector);
            if (selector && !target?.getClientRects().length) throw Error('Missing control '+selector);
            changes = 0;
            const t = performance.now();
            if (target) target.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));
            else ui.refreshMemoryPanel();
            // Let pending handlers and MutationObservers run, then force layout.
            await Promise.resolve();
            await Promise.resolve();
            void document.body.offsetHeight;
            const elapsed = performance.now()-t;
            const writes = changes + observer.takeRecords().length;
            await frame();
            const nextFrame = performance.now()-t;
            if (!el(expected)?.getClientRects().length) throw Error(key+' did not show '+expected);
            if (i<2) return;
            if (!metrics.has(key)) metrics.set(key,{values:[],frames:[]});
            const row=metrics.get(key);
            if (i===rounds) row.mutations=writes;
            else {
                row.values.push(elapsed);
                row.frames.push(nextFrame);
            }
        }
        await measure('open','#eg-memory-wand-entry',active('memories'));
        await document.fonts.ready;
        await measure('refreshMemories',null,'.egm-memory-card');
        await measure('selectNpc',npc('陆离'),npc('陆离')+'[aria-pressed="true"]');
        if (!el('[data-wb="memoryList"]').textContent.includes('陆离')) throw Error('Missing NPC memories');
        await measure('switchBack',npc('沈星'),npc('沈星')+'[aria-pressed="true"]');
        await measure('showLogs','[data-tab="logs"]','.egm-log-recall');
        if (document.querySelectorAll('.egm-log-recall').length!==12) throw Error('Expected full page of generation logs');
        await measure('refreshLogs',null,'.egm-log-recall');
        await measure('showMatrix','[data-tab="matrix"]','.egm-mx-card');
        await measure('showGraph','[data-action="showRelations"]',node('沈星'));
        await measure('selectNode',node('陆离'),'.egm-rc-record[data-from="陆离"]');
        await measure('refreshGraph',null,node('陆离'));
        await measure('showSettings','[data-tab="settings"]',active('settings'));
        await measure('showOverview','[data-tab="overview"]',active('overview'));
        await measure('backToMemories','[data-tab="memories"]','.egm-memory-card');
        el('.egm-close').click();
        if (ui.isOpen()) throw Error('Panel failed to close');
    }
    observer.disconnect();
    function median(values) {
        values.sort((a,b)=>a-b);
        const value=(values[Math.floor((samples-1)/2)]+values[Math.floor(samples/2)])/2;
        return +value.toFixed(2);
    }
    return Object.fromEntries([...metrics].map(([key,{values,frames,mutations}])=>[
        key,{medianMs:median(values),nextFrameMs:median(frames),mutations}
    ]));
}

(async()=>{
    const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({executablePath,headless:true});
    try {
        const viewport={width:390,height:938};
        const page=await browser.newPage({offline:true,hasTouch:true,isMobile:true,viewport});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.setContent(fixture.shell);
        if (fixture.hostCss) await page.addStyleTag({content:fixture.hostCss+'\n#extensionsMenu {display:block!important; inset:0 auto auto 0!important}'});
        await page.addStyleTag({content:fixture.css});
        await page.evaluate(fixture.bootstrap,{sources:fixture.modules});
        const data=await page.evaluate(populate);
        assert.equal(data.facts,1006);
        const metrics=await page.evaluate(exercise,samples);
        assert.deepEqual(errors,[]);
        console.log(JSON.stringify({version:fixture.version,chromium:browser.version(),viewport,hostCss:!!fixture.hostCss,
            samples,...data,metrics},null,2));
    } finally { await browser.close(); }
})().catch(err=>{ console.error(err); process.exitCode=1; });
