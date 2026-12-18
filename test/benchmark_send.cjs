// Offline, warm interceptor + final request check. Run without other
// benchmarks. Host rendering, payload construction and model time excluded.
// node test/benchmark_send.cjs --samples 40 [--root extracted-plugin-dir]
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const {opts,shell,bootstrap,modules}=require('./browser_170.cjs');

async function measure(browser,n,samples) {
    const page=await browser.newPage({offline:true,viewport:{width:390,height:850},isMobile:true,hasTouch:true});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    try {
        await page.setContent(shell);
        await page.evaluate(bootstrap,{sources:modules});
        const result=await page.evaluate(async ({n,samples})=>{
            const {g,ctx,handlers,prompts}=window.story;
            ctx.chatId='bench-'+n;
            ctx.chatMetadata={};
            ctx.chat=[];
            const events=[];
            for(let floor=0;floor<n;floor++){
                const is_user=!!(floor%2);
                const facts=Array.from({length:4},(_,k)=>({
                    id:'ship_'+floor+'_'+k,
                    content:'沈星核对了渡船名册第'+floor+'批，船票编号'+floor+'-'+k+'背面的印章有缺损。',
                    keywords:['船票','渡船名册','印章'],
                }));
                const mes=is_user?'沈星，第'+floor+'批船票有问题吗？':'<ta_zh>'+facts.map(f=>f.content).join('')+'</ta_zh>';
                ctx.chat.push({name:is_user?'林舟':'沈星',mes,is_user,extra:{}});
                if(!is_user)events.push({event:{id:'row_'+floor,messageId:floor,participants:['沈星']},facts,
                    epistemicGrants:facts.map(f=>({npcId:'沈星',factId:f.id,sourceType:'ACTOR'}))});
            }
            await handlers.get('CHAT_CHANGED')();
            for(const e of events)await g.ingestEvent(e,{skipEmbedding:true});
            const timings=[];
            for(let i=-5;i<samples;i++){
                const chat=structuredClone(ctx.chat);
                const start=performance.now();
                await window.epistemicGraphInterceptor(chat,8192,()=>{throw Error('Unexpected abort');},'normal');
                const memory=prompts.get('epistemic_graph_rag');
                if(!memory) throw Error('No recall');
                const mid=performance.now();
                const messages=[...Array.from(prompts,([key,content])=>({key,role:'system',content})).filter(m=>m.content),
                    ...chat.filter(m=>!m.is_system).map(m=>({role:m.is_user?'user':'assistant',content:m.mes}))];
                const beforeCheck=performance.now();
                await handlers.get('CHAT_COMPLETION_SETTINGS_READY')({messages,type:'normal'});
                if(i>=0)timings.push(performance.now()-beforeCheck+mid-start);
            }
            timings.sort((a,b)=>a-b);
            const percentile=q=>+timings[Math.ceil(q*samples)-1].toFixed(1);
            return {messages:n,facts:g.facts.size,samples,medianMs:percentile(.5),p95Ms:percentile(.95),maxMs:percentile(1)};
        },{n,samples});
        assert.deepEqual(errors,[]);
        assert.equal(result.facts,n*2);
        console.log(JSON.stringify(result));
    } finally {await page.close();}
}

(async()=>{
    const samples=Number(opts.samples);
    assert.ok(Number.isSafeInteger(samples)&&samples>0);
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({headless:true,executablePath});
    try{for(const n of [500,1000])await measure(browser,n,samples);}
    finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
