// Optional, offline Chromium smoke test. Run with the same Playwright install as browser_161.cjs:
// node test/browser_161_storage.cjs [--root /path/to/extension]
// The synthetic origin uses only intercepted responses. No server, persistent
// browser profile, real chats, API provider, or storage mock is involved.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { values: { root } } = require('node:util').parseArgs({
    options: { root: { type:'string', default:path.resolve(__dirname, '..') } }
});
const origin = 'https://haro-storage.invalid';
const modules = new Map(fs.readdirSync(root).filter(f => f.endsWith('.js')).map(name =>
    ['/'+name, fs.readFileSync(path.join(root,name),'utf8')]));

async function makeContext(browser) {
    const context = await browser.newContext({ offline:true, serviceWorkers:'block' });
    const blocked = [];
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && route.request().method() === 'GET') {
            if (url.pathname === '/') return route.fulfill({ contentType:'text/html',
                body:'<!doctype html><meta charset="UTF-8"><link rel="icon" href="data:,"><title>Haro storage</title>' });
            if (modules.has(url.pathname)) return route.fulfill({
                contentType:'text/javascript; charset=utf-8', body:modules.get(url.pathname)
            });
        }
        blocked.push(url.origin+url.pathname);
        return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', e => blocked.push(e.message));
    await page.goto(origin);
    return { page, context, blocked };
}

// All references are re-created on each navigation, including the extension's
// localStorage cache and IndexedDB connection. A memory-only fallback must fail.
async function open(page) {
    await page.evaluate(async () => {
        const {GraphStorage} = await import('/db_store.js');
        const {LongTermEpistemicGraph} = await import('/long_term_graph_rag.js');
        const {createMemoryLogStore,MEMORY_LOG_STORAGE_PREFIX} = await import('/memory_logs.js');
        const store = new GraphStorage();
        const db = await store.init();
        const ok = (value,label) => { if (!value) throw new Error(label); };
        ok(db instanceof IDBDatabase && localStorage instanceof Storage,'native browser storage missing');
        const makeGraph = snapshot => {
            const graph = new LongTermEpistemicGraph();
            if (snapshot) graph.deserialize(snapshot);
            return graph;
        };
        window.haro = {
            store, makeGraph, ok, logs:createMemoryLogStore(), prefix:MEMORY_LOG_STORAGE_PREFIX,
            a:'沈星', b:'陆离', c:'乔雨', factId:'letter',
            prompt:'预算段落'+'字'.repeat(2900)+'完整段落结尾',
            final:'最终请求'+'字'.repeat(2640)+'最终请求结尾',
            item:'完整证词'+'字'.repeat(510)+'证词结尾'
        };
    });
}

async function seed(page) {
    await page.evaluate(async () => {
        const {store,makeGraph,ok,logs,prefix,a,b,c,factId,prompt,final,item}=window.haro;
        const g=makeGraph();
        for (const n of [a,b,c]) g.registerNpc(n);
        await g.ingestEvent({
            event:{ id:'scene', messageId:1, participants:[a] },
            facts:[{id:factId,content:'沈星把信封放进了书桌暗格。',isSecret:true}],
            epistemicGrants:[{factId,npcId:a,sourceType:'ACTOR'}]
        });
        const tell=(floor,text)=>g.propagateFact({fromNpcId:a,toNpcId:b,factId,learnedAtMsg:floor,partialOrDistortedText:text});
        ok(tell(2,'有一个信封。'),'initial disclosure');
        ok(g.forgetKnowledge(b,factId,4),'forget');
        ok(tell(7,'信封在书桌里。'),'relearn');
        ok(g.recordBelief({npcId:a,factId,targetNpcId:c,stance:'unaware',observedAtMsg:7,
            evidence:'沈星认为乔雨不知情。',source:'manual'}),'manual belief');
        ok(g.updateRoleState(a,{kind:'goal',content:'找回旧信封',ttl:10},{floor:7}),'goal');
        ok(!g.switchSwipeBranch(7,0,1),'empty swipe');
        ok(tell(7,'信封被人拿走了。'),'alternate disclosure');
        ok(g.updateRoleState(a,{kind:'goal',content:'打听信封主人',ttl:5},{floor:7}),'alternate goal');
        ok(await store.upgradeCopy('old-role',{facts:[['old','only original']]}),'pre-upgrade snapshot');
        ok(await store.upgradeCopy('old-role',{facts:[]}),'never overwrite first snapshot');
        ok(await store.upgradeCopy('old-role',{roleSchema:1,facts:[['v2','before']]},{version:300}),'v3 copy');
        await store.upgradeCopy('old-role',{roleSchema:2,facts:[]},{version:300});
        ok(await store.saveGraphWithUid('source','original-uid',g.serialize()),'save original');
        ok(await store.saveGraph('legacy',{graph:makeGraph().serialize()}),'legacy graph');
        const entry=logs.appendRecall('source',{floor:8,speaker:a,queryText:'问'.repeat(1400)+'查询末尾',
            promptChars:prompt.length,promptPreview:prompt,items:[{factId,npcId:a,effectiveText:item,emitted:true}]});
        logs.recordOutgoing('source',entry.id,{verified:true,ownMemory:final});
        logs.attachReply('source',entry.id,'信'.repeat(7050)+'回复末尾');
        localStorage.setItem(prefix+'legacy',JSON.stringify([{
            id:'old',kind:'recall',chatId:'legacy',promptChars:2890,promptPreview:'历史预览…',items:[]
        }]));
        const failed=logs.appendRecall('alternate',{speaker:b,floor:8,promptPreview:'已取消'});
        logs.recordOutgoing('alternate',failed.id,{failed:true});
        store.db.close();
    });
}

async function verifyAndClone(page) {
    await page.evaluate(async () => {
        const {store,makeGraph,ok,logs,a,b,c,factId,prompt,final,item}=window.haro;
        const saved=await store.upgradeCopy('old-role',null,{read:true});
        ok(saved.facts[0][0]==='old' && !await store.upgradeCopy('other-role'),'isolated pre-upgrade snapshot after reload');
        const v3=await store.upgradeCopy('old-role',null,{read:true,version:300});
        ok(v3.roleSchema===1 && v3.facts[0][0]==='v2','v3 copy must not overwrite or replace oldest copy');
        await store.deleteGraph('old-role');
        ok(!await store.upgradeCopy('old-role',null,{version:300}),'remove v3 copy when clearing a chat');
        ok(!await store.upgradeCopy('old-role'),'remove upgrade copy when clearing a chat');
        const original=await store.loadGraphByMeta('source');
        ok(original.uid==='original-uid','UID alias after reload');
        ok((await store.loadGraphByMeta('legacy')).legacyKey,'legacy storage key');
        ok(await store.loadGraphByMeta('alternate')===null,'chat isolation');
        const clone=await store.loadGraphByMeta('branch',{uid:original.uid,mainChatId:'source'});
        ok(clone.needsBranchClone && clone.branchedFromUid===original.uid && !clone.uid,'clone required');
        const g=makeGraph(clone.graph);
        ok(g.knowledgeAt(b,factId,3)?.distortedContent==='有一个信封。','early knowledge');
        ok(g.knowledgeAt(b,factId,6)===null,'forgotten interval');
        ok(g.knowledgeAt(b,factId)?.distortedContent==='信封被人拿走了。','alternate after reload');
        ok(g.roleStatesAt(a,8)[0]?.content==='打听信封主人' && !g.beliefsFor(a,factId).length,'swipe isolation');
        ok(g.switchSwipeBranch(7,1,0),'restored swipe');
        ok(g.knowledgeAt(b,factId)?.distortedContent==='信封在书桌里。','prior testimony');
        ok(g.beliefsFor(a,factId)[0]?.stance==='unaware' && !g.knowledgeAt(c,factId),'private belief');
        ok(g.roleStatesAt(a,8)[0]?.content==='找回旧信封','goal restored');
        ok(await store.saveGraphWithUid('branch','child-uid',g.serialize()),'save independent child');
        const record=logs.getLogs('source')[0];
        ok(record.deliveryStatus==='sent' && record.promptPreview===prompt && record.finalMemory===final,'budget and final text');
        ok(record.queryText.endsWith('查询末尾') && record.replyFull.endsWith('回复末尾') &&
            record.items[0].effectiveText===item,'long fields preserved');
        ok(!logs.getLogs('branch').length && logs.getLogs('alternate')[0].deliveryStatus==='failed','logs scoped');
        const old=logs.getLogs('legacy')[0];
        ok(!old.traceVersion && old.promptPreview==='历史预览…' && !old.finalMemory,'legacy preview');
        store.db.close();
    });
}

// Fill only this fresh context's isolated synthetic origin, leaving enough room
// for the reduced trace. Bound work even if a future engine increases its quota.
async function quota(page) {
    return page.evaluate(() => {
        const {logs,ok,a,prompt}=window.haro;
        localStorage.setItem('reserve','r'.repeat(20000));
        let hit=false, n=0;
        try {
            for (;n<40;n++)localStorage.setItem('pad'+n,'x'.repeat(262144));
        } catch(e) {
            if (e.name!=='QuotaExceededError') throw e;
            hit=true;
        }
        ok(hit,'expected a native localStorage quota error within 10 Mi characters');
        localStorage.removeItem('reserve');
        const full=prompt.repeat(110);
        const log=logs.appendRecall('quota',{speaker:a,floor:8,promptPreview:full,promptChars:full.length});
        ok(logs.hasVolatileLogs('quota') && logs.getEntry('quota',log.id).promptPreview===full,'live full trace');
        for(let i=0;i<n;i++)localStorage.removeItem('pad'+i);
        return full.length;
    });
}

async function verifyReload(page,expected) {
    await page.evaluate(async len=>{
        const {store,makeGraph,ok,logs,a,b,factId}=window.haro;
        const parent=makeGraph((await store.loadGraphByMeta('source')).graph);
        const branch=makeGraph((await store.loadGraphByMeta('branch')).graph);
        ok(parent.knowledgeAt(b,factId).distortedContent==='信封被人拿走了。','child write changed parent');
        ok(branch.knowledgeAt(b,factId).distortedContent==='信封在书桌里。','child lost own swipe');
        ok(branch.roleStatesAt(a,8)[0]?.content==='找回旧信封' && branch.beliefsFor(a,factId).length===1,'child private state');
        const compact=logs.getLogs('quota')[0];
        ok(compact?.traceReduced && compact.promptPreview.length===2400 && compact.promptChars===len,'native reduced trace after reload');
        ok(logs.getLogs('source')[0].finalMemory===window.haro.final,'unrelated log changed under quota');
        ok((await store.loadGraphByMeta('renamed',{uid:'original-uid'})).renamedFrom==='source','rename detection');
        await store.deleteGraph('branch');
        ok(!await store.loadGraphByMeta('branch') && await store.loadGraphByMeta('source'),'delete alias isolation');
        store.db.close();
    },expected);
}

(async()=>{
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({headless:true,executablePath});
    try {
        const {context,page,blocked}=await makeContext(browser);
        await open(page);
        await seed(page);
        await page.reload();
        await open(page);
        await verifyAndClone(page);
        const length=await quota(page);
        await page.reload();
        await open(page);
        await verifyReload(page,length);
        assert.deepEqual(blocked,[]);
        await context.close();
        const other=await makeContext(browser);
        assert.ok(await other.page.evaluate(async()=>localStorage.length===0 && (await indexedDB.databases()).length===0));
        assert.deepEqual(other.blocked,[]);
        await other.context.close();
        console.log('PASS Chromium',browser.version(),'native IndexedDB, UID clone, swipe restore, evidence timeline, private belief, goal, full/legacy/quota logs and context isolation');
    } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
