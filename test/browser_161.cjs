// Optional: node test/browser_161.cjs [--root PATH] [--screenshots PATH]
// --widths 360,390,1280 runs touch and desktop checks. --baseline is
// diagnostic only for earlier builds. The default requires all features.
// Requires Playwright, Chromium (or CHROMIUM_PATH) and a Chinese font.
// All modules and styles live in a fresh, offline browser context. No ST data,
// credentials, external server, or model provider are used. Run trusted builds.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { values: opts } = require('node:util').parseArgs({options:{
    root:{type:'string',default:path.resolve(__dirname,'..')}, screenshots:{type:'string'},
    widths:{type:'string',default:'360,390,1280'}, baseline:{type:'boolean'}, debug:{type:'boolean'}
}});
const read = name => fs.readFileSync(path.resolve(opts.root, name), 'utf8');
const modules = Object.fromEntries(fs.readdirSync(opts.root).filter(f=>f.endsWith('.js')).map(name=>[name,read(name)]));
// The offline page has no base URL for relative extension stylesheets.
const css = read('style.css').replace(/@import\s+(?:url\(\s*)?["']?(?:\.\/)?([\w.-]+\.css)["']?\s*\)?\s*;/g,
    (_, file) => read(file));
const testing = name => !opts.baseline || modules['memory_panel.js'].includes(name);
const version = JSON.parse(read('manifest.json')).version;

// Only the ST popup shell and host buttons need base styles. Overflow in
// plugin-owned elements must be handled by the actual extension stylesheet.
const shell = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;color:#f1f5ff;background:#0d1019;font:15px/1.4 system-ui,sans-serif}
button,input,textarea,select{font:inherit;color:inherit}
.popup{box-sizing:border-box;color:inherit;background:#191f2d;border:1px solid #374151}
.menu_button,.text_pole{border:1px solid #71819660;border-radius:6px;background:#64748b20;padding:6px}
.text_pole{box-sizing:border-box;width:100%}.menu_button{cursor:pointer}
</style><body><div id="extensionsMenu"></div><div id="extensions_settings2" hidden></div></body></html>`;

async function bootstrap({sources}){
    const {window:w,document:d}=globalThis;
    const kv = new Map();
    Object.defineProperty(w,'indexedDB',{value:undefined});
    Object.defineProperty(w,'localStorage',{value:{
        getItem:k=>kv.get(k)??null, setItem:(k,v)=>kv.set(k,v), removeItem:k=>kv.delete(k)
    }});
    const prompts=new Map(), handlers=new Map();
    const player=mes=>({is_user:true,name:'玩家',mes,extra:{}});
    const assistant=mes=>({is_user:false,name:'沈星',mes,extra:{}});
    const extension_settings={'st-epistemic-graph-rag':{
        enabled:true,speakerMode:'manual',activeSpeaker:'沈星',
        showHaroFab:false,autoHideCoveredFloors:false,autoSeedProfileFromLore:false,
        summaryApi:{mode:'tavern'},vectorApi:{mode:'disabled'}
    }};
    const ctx={
        chatId:'长篇行旅',chat:Array.from({length:83},(_,i)=>i%2?assistant('旅店的第'+i+'份记录。'):player('旅店来客'+i)),
        name2:'沈星',characters:[{name:'沈星'}],chatMetadata:{},extensionSettings:extension_settings,
        async saveMetadata(){},async saveChat(){},getCurrentChatId(){return this.chatId}
    };
    ctx.chat[82]=player('最后一次看到蓝信封是什么时候？');
    class Popup {
        constructor(html,_,__,opts){
            this.opts=opts;
            this.dlg=d.createElement('dialog');
            this.dlg.className='popup large_dialogue_popup';
            this.dlg.innerHTML='<div class="popup-body"><div class="popup-content">'+html+'</div></div>';
            d.body.append(this.dlg);
        }
        show(){this.dlg.showModal();this.opts.onOpen?.()}
        complete(){this.dlg.close();this.dlg.remove();this.opts.onClose?.()}
        completeCancelled(){this.complete()}
    }
    let ready;
    w.jQuery=arg=>{
        if(typeof arg==='function'){ready=Promise.resolve().then(arg);return}
        return {length:0,on(){return this},text(){return this},val(){return this},prop(){return this},attr(){return this}};
    };
    w.host={
        Popup,POPUP_TYPE:{DISPLAY:'display'},getContext:()=>ctx,extension_settings,
        event_types:new Proxy({}, {get:(_,k)=>k}),
        eventSource:{on:(k,fn)=>handlers.set(k,fn), makeLast(){}},
        extension_prompt_types:{IN_CHAT:1},setExtensionPrompt:(k,v)=>prompts.set(k,v),
        async saveSettings(){},saveSettingsDebounced(){},getRequestHeaders:()=>({})
    };
    const mock='export const {'+Object.keys(w.host).join(',')+'} = window.host;';
    const urls={};
    for(const [name,source] of Object.entries({...sources,'mock.js':mock})){
        // Preserve native ESM binding/cycle semantics inside about:blank.
        const code=source.replace(/(\bfrom\s*|\bimport\(\s*)(["'])(\.\.?\/[^"']+\.js)\2/g,
            (_,prefix,q,s)=>prefix+q+'haro/'+(s.startsWith('../')?'mock.js':s.slice(2))+q);
        urls['haro/'+name]=URL.createObjectURL(new Blob([code], {type:'text/javascript'}));
    }
    const map=d.createElement('script');
    map.type='importmap';map.textContent=JSON.stringify({imports:urls});d.head.append(map);
    const {graph:g}=await import('haro/index.js');
    const ui=await import('haro/memory_panel.js');
    await ready;
    const [a,b,c]=['沈星','陆离','乔雨'];
    [a,b,c].forEach(n=>g.registerNpc(n));
    for(let i=1;i<=81;i+=2){
        const letter=i===81;
        const factId=letter?'letter':'stop'+i;
        const content=letter?'沈星在旅店书桌上放下一封蓝信封。':'沈星在第'+i+'站收拾好行装。'+(i>=65 ? '旅店的窗台上摆放着青瓷花瓶。'.repeat(22)+'第'+i+'站的记录完毕。' : '');
        await g.ingestEvent({event:{messageId:i,id:'evt_'+i,participants:[a,b],location:'旅店'},
            facts:[{id:factId,content,isSecret:letter}],
            epistemicGrants:[{npcId:a,factId,sourceType:'ACTOR'}]});
    }
    const rows=structuredClone(ctx.chat);
    await w.epistemicGraphInterceptor(rows,8192,()=>{},'normal');
    const memory=prompts.get('epistemic_graph_rag');
    if(!memory?.includes('蓝信封')) throw Error('Missing expected recall from real generator');
    const request={type:'normal',messages:[{role:'system',content:memory},{role:'user',content:ctx.chat.at(-1).mes}]};
    await handlers.get('CHAT_COMPLETION_SETTINGS_READY')(request);
    if(!request.messages.some(m=>m.content.includes('蓝信封')))throw Error('Missing final memory');
    w.demo={g,ui,ctx,handlers,prompts,request};
}

async function scenario(browser,width) {
    const mobile=width<800;
    const context=await browser.newContext({viewport:{width,height:mobile?800:940},hasTouch:mobile,isMobile:mobile,offline:true});
    const page=await context.newPage();
    const errors=[], overflow=[], widths=[];
    page.on('pageerror', e=>errors.push(e.stack));
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text());if(opts.debug)console.log(m.text())});
    page.on('dialog',dialog=>dialog.accept());
    await context.route(/^https?:/i,r=>{errors.push('Network attempted');return r.abort()});
    page.setDefaultTimeout(6500);
    const el=s=>page.locator(s).first();
    const click=s=>mobile?el(s).tap():el(s).click();
    const action=name=>'[data-action="'+name+'"]';
    const act=name=>click(action(name));
    const state=name=>'[data-state="'+name+'"]';
    const field=(name,key)=>'[data-'+name+'-field="'+key+'"]';
    const wb=name=>'[data-wb="'+name+'"]';
    const selectNpc=n=>click(action('selectNpc')+'[data-npc-id="'+n+'"]');
    const scrollTo=async selector=>el(selector).evaluate(e=>e.scrollIntoView({block:'center'}));
    const grab=async name=>{if(opts.screenshots)await page.screenshot({path:path.join(opts.screenshots,width+'-'+name+'.png')})};
    async function check(name) {
        const metrics=await page.evaluate(()=>{
            const root=document.getElementById('eg-memory-panel');
            const regions=[document.documentElement,root,...root.querySelectorAll('.egm-body,.egm-tabpanel:not([hidden])')];
            return regions.map(n=>[n.id||n.className||'document',n.clientWidth,n.scrollWidth]);
        });
        widths.push([name,...metrics]);
        const leaks=metrics.filter(([,client,scroll])=>!client||scroll>client+2);
        if(leaks.length)overflow.push([name,...leaks]);
        if (!opts.baseline && ['memories','edit','profile','profileHistory','states','wrappedProfile'].includes(name)) {
            const violations=await page.evaluate(()=>{
                const tab=document.querySelector('[data-tabpanel="memories"]');
                const buttons=[...tab.querySelectorAll('button')].filter(b=>b.offsetHeight);
                const issues=[];
                // Commands, filters, characters and field triggers now have their own
                // sizing rules. Long labels can wrap outside compact action strips.
                for (const b of buttons) {
                    const key=b.dataset.action||b.dataset.choice||b.className;
                    const font=parseFloat(getComputedStyle(b).fontSize);
                    // A transparent ::before extends the tap area 4px vertically.
                    const tapPadding = b.closest('.egm-memory-actions') ? 4 : 0;
                    if (b.scrollWidth>b.clientWidth+1 || b.scrollHeight>b.clientHeight+tapPadding+1)
                        issues.push([key,'overflow',b.scrollWidth,b.clientWidth,b.scrollHeight,b.clientHeight]);
                    if (b.closest('.egm-memory-actions')) {
                        if (b.offsetHeight!==28 || font<11.5 || font>12)
                            issues.push([key,'action',b.offsetHeight,font]);
                    }
                    if (b.closest('.egm-filter-pills') && b.offsetHeight!==30)
                        issues.push([key,'filter',b.offsetHeight]);
                    if (b.closest('[data-wb="npcTrack"]') && b.offsetHeight!==31)
                        issues.push([key,'role',b.offsetHeight]);
                    if (b.matches('.egm-choice-trigger[data-choice="memorySort"]') && b.offsetHeight!==38)
                        issues.push([key,'sort',b.offsetHeight]);
                }
                for (const g of tab.querySelectorAll('.egm-memory-actions,.egm-npc-meta,[data-wb="npcProfileCard"] .egm-actions')) {
                    const widths=[...g.querySelectorAll('button:not(.egm-choice-trigger)')].map(b=>b.offsetWidth).filter(Boolean);
                    if (Math.max(...widths)-Math.min(...widths)>1) issues.push([g.className,'uneven',widths]);
                }
                return issues;
            });
            assert.deepEqual(violations,[],name+' button layout');
        }
        await grab(name);
    }
    async function tab(name){
        await click('[role=tab][data-tab="'+name+'"]');
        await el('[role=tabpanel][data-tabpanel="'+name+'"]').waitFor();
        await check(name);
    }
    try{
        await page.setContent(shell);
        await page.addStyleTag({content:css});
        // Exercise the legacy WebView height fallback on one touch viewport.
        if (!opts.baseline && width===390) {
            await page.addStyleTag({content:'textarea[data-profile-field]{field-sizing:fixed !important}'});
            await page.evaluate(()=>{
                const supports=CSS.supports.bind(CSS);
                CSS.supports=(...args)=>args[0]==='field-sizing' ? false : supports(...args);
            });
        }
        await page.evaluate(bootstrap,{sources:modules});
        await click('#eg-memory-wand-entry');
        await el('#eg-memory-panel').waitFor();
        await check('initial');
        await tab('overview');
        await tab('memories');
        // A long role list must stay bounded. Only its owner may see the draft.
        await selectNpc('沈星');
        if(testing('memoryPage')){
            assert.equal(await page.locator('[data-fact-card]').count(),24);
            await click(action('memoryPage')+'[data-step="1"]');
            await el('[data-fact-card="stop1"]').waitFor();
            await click(action('memoryPage')+'[data-step="-1"]');
        }
        const card='[data-fact-card="letter"]';
        assert.match(await el(card).innerText(),/蓝信封/);
        await click(card+' '+action('editFact'));
        await check('edit');
        const text=el(field('edit','content'));
        const draft='沈星把蓝信封放在旅店窗台。';
        await text.fill(draft);
        if(testing('collapseEditFact')){
            // Closing the sheet differs from cancelling an edit. Neither
            // keyboard nor touch dismissal should commit the revision.
            const back=async()=>assert.equal(await page.evaluate(()=>{
                const dlg=document.querySelector('dialog.popup');
                return dlg.dispatchEvent(new Event('cancel',{cancelable:true}));
            }),false,'the visible editor handles the host cancel before closing the panel');
            for(const dismiss of [()=>text.press('Escape'),back,()=>act('collapseEditFact')]){
                await dismiss();
                await text.waitFor({state:'hidden'});
                assert.doesNotMatch(await page.evaluate(()=>demo.g.facts.get('letter').content),/窗台/);
                await click(card+' '+action('editFact'));
                assert.equal(await text.inputValue(),draft);
            }
        }
        if(testing('memoryPage')){
            await page.evaluate(()=>window.demo.ui.refreshMemoryPanel());
            await selectNpc('陆离');
            assert.equal(await page.locator(field('edit','content')).count(),0);
            await selectNpc('沈星');
            assert.match(await el(field('edit','content')).inputValue(),/窗台/);
        }
        await act('saveEditFact');
        await page.waitForFunction(()=>window.demo.g.facts.get('letter')?.content.includes('窗台'));
        // A current edit must preserve the earlier snapshot of a profile.
        if (!opts.baseline) assert.equal(await el(wb('npcManageDrawer')).isVisible(),false);
        await act('toggleNpcManage');
        await check('profile');
        await el(field('profile','status')).fill('借住旅店');
        if(testing('profileScope')){
            assert.equal(await el(wb('profileScope')).inputValue(),'current');
            assert.match(await el(wb('profilePreview')).innerText(),/借住旅店/);
            await page.evaluate(()=>window.demo.ui.refreshMemoryPanel());
            assert.equal(await el(field('profile','status')).inputValue(),'借住旅店');
        }
        await act('saveNpcProfile');
        await page.waitForFunction(()=>window.demo.g.getNpcProfile('沈星').status==='借住旅店');
        if(testing('profileScope')){
            assert.equal(await page.evaluate(()=>demo.g.getNpcProfileAtFloor('沈星',81).status),'');
            await click(wb('profileHistoryBox')+' summary');
            assert.match(await el(wb('profileHistory')).innerText(),/借住旅店/);
            await check('profileHistory');
        }
        if (!opts.baseline) {
            // A stored profile must wrap before the first keystroke, even when
            // its management drawer was hidden at the time of the initial load.
            const loaded={
                identity:"驻港观察员",affiliation:"北港公会",health:"左腕扭伤；右腿骨折",items:"铜钥匙；票据",
                role:'航运档案管理员，平日负责收集沿岸的水文记录，遇到雾天还要跟随领航员登船，核对每艘渔船的航线和靠岸时间。'.repeat(2),
                appearance:'右手总握着一本旧航海簿，封面印着编号 '+ 'WX37'.repeat(32) + '。尾',
                status:'暂住南街的旅店，等下一趟船。'.repeat(8),
                publicTraits:'Quiet but careful with navigation records. '.repeat(3).trim(),
                privateTraits:'隐藏线索'+'Q'.repeat(154)+'末尾'
            };
            async function expectProfile(expected,stage){
                const rows=await page.evaluate(async()=>{
                    await document.fonts.ready;
                    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
                    return Array.from(document.querySelectorAll('[data-profile-field]'),n=>({
                        key:n.dataset.profileField,value:n.value,w:n.clientWidth,h:n.clientHeight,
                        dx:n.scrollWidth-n.clientWidth,dy:n.scrollHeight-n.clientHeight
                    }));
                });
                assert.deepEqual(Object.fromEntries(rows.map(r=>[r.key,r.value])),expected,stage);
                for(const r of rows)assert.ok(r.w>0 && r.h>0 && r.dx<=2 && r.dy<=2,
                    stage+' / '+r.key+' clipped by '+r.dx+' × '+r.dy+' px');
            }
            await act('toggleNpcManage');
            await page.evaluate(p=>demo.g.updateNpcProfile('陆离',p,{floor:59}),loaded);
            await selectNpc('陆离');
            await act('toggleNpcManage');
            await expectProfile(loaded,'loaded');
            const info=el(wb('npcCompactSub'));
            assert.ok((await info.textContent()).includes(loaded.role));
            assert.ok((await info.textContent()).includes(loaded.status));
            assert.ok(!(await info.textContent()).includes(loaded.privateTraits));
            assert.ok(await info.evaluate(n=>n.scrollWidth<=n.clientWidth+1 && n.scrollHeight<=n.clientHeight+1));
            await scrollTo(field('profile','appearance'));
            await check('wrappedProfile');
            const draft={...loaded,status:'旅店里的密信'+ 'LongUnbrokenID'.repeat(10)+'草稿尾'};
            await el(field('profile','status')).fill(draft.status);
            await expectProfile(draft,'input');
            await page.evaluate(()=>demo.ui.refreshMemoryPanel());
            await selectNpc('沈星');
            assert.notEqual(await el(field('profile','privateTraits')).inputValue(),loaded.privateTraits);
            await selectNpc('陆离');
            await act('toggleNpcManage');
            await act('toggleNpcManage');
            await expectProfile(draft,'draft restored');
            const viewport=page.viewportSize();
            await page.setViewportSize({...viewport,width:mobile?620:390});
            await expectProfile(draft,'resized');
            await page.setViewportSize(viewport);
            await expectProfile(draft,'size restored');
            await act('saveNpcProfile');
            await page.waitForFunction(s=>demo.g.getNpcProfile('陆离').status===s,draft.status);
            await expectProfile(draft,'saved');
            assert.equal(await page.evaluate(()=>demo.g.getNpcProfileAtFloor('陆离',81).status),loaded.status);
            await selectNpc('沈星');
            assert.ok(await el(field('profile','role')).evaluate(n=>n.clientHeight<50),'short profile shrinks again');
        }
        if(testing('saveRoleState')){
            const list=wb('npcRoleStatesList');
            for (const [kind,text] of [['goal','想找回旅店丢失的蓝信封'],['emotion','仍为蓝信封的去向焦虑'],['blindspot','不知蓝信封里藏着荷花印章']]){
                await el('[data-role-state="kind"]').selectOption(kind);
                await el('[data-role-state="content"]').fill(text);
                await act('saveRoleState');
                await page.waitForFunction(s=>document.querySelector('[data-wb="npcRoleStatesList"]').textContent.includes(s),text);
            }
            await scrollTo(list);
            await check('states');
            await click(action('resolveRoleState')+'[data-kind="emotion"]');
            await page.waitForFunction(()=>document.querySelector('[data-wb="npcRoleStatesList"]').textContent.includes('已结束'));
            assert.match(await el(list).innerText(),/想找回/);
        }
        await tab('matrix');
        // An immediate assertion and a settled screenshot can both miss the
        // frame when the matrix first reserves space for a vertical rail.
        if (width===390 && !opts.baseline) await page.evaluate(()=>{
            const panel=document.querySelector('[data-tabpanel="matrix"]');
            window.matrixFrameChecks=[];
            panel.addEventListener('click', event=>{
                const control=event.target.closest('[data-matrix-view="table"],[data-state="matrixCompare"] summary');
                if (!control) return;
                window.matrixFrameChecks.push(new Promise(resolve=>{
                    const widths=[];
                    function sample() {
                        widths.push(panel.scrollWidth-panel.clientWidth);
                        if (widths.length<12) requestAnimationFrame(sample);
                        else resolve({control:control.dataset.matrixView || 'compare',widths});
                    }
                    requestAnimationFrame(sample);
                }));
            },true);
        });
        // Page two and all-library search must both reach the oldest entry.
        const mxView=kind=>click(action('setMatrixView')+'[data-matrix-view="'+kind+'"]');
        if (!opts.baseline) assert.ok(await el('.egm-mx-cards').isVisible(),'matrix starts in cards view at every width');
        await mxView('cards');
        const compactTools=testing('matrixToggleTools');
        const showTools=async open=>{
            if(compactTools && await el(state('matrixTools')).isVisible()!==open) await act('matrixToggleTools');
        };
        if(compactTools){
            assert.equal(await el(state('matrixTools')).isVisible(),false);
            const legend=page.locator('.egm-matrix-legend .egm-mx-dot');
            if (testing('memoryLabels')) {
                assert.deepEqual(await legend.allTextContents(),['亲历','目击','听传','推测','谣言','存疑','秘密','未知']);
            } else assert.equal(await legend.count(),6);
            assert.equal((await el('.egm-mx-chip[data-npc-id="沈星"]').innerText()).trim(),'沈星 · 亲');
            await check('cards');
            const disclosure='.egm-mx-card .egm-mx-long';
            await click(disclosure+' summary');
            assert.match(await el(disclosure).innerText(),/第79站的记录完毕/);
            await click(disclosure+' summary');
            assert.doesNotMatch(await el(disclosure).innerText(),/第79站的记录完毕/);
        }
        if(testing('matrixNext')){
            await act('matrixNext');
            await el(action('matrixCell')+'[data-fact-id="stop1"]').waitFor();
            await act('matrixPrev');
            await showTools(true);
            await el('[data-mx="query"]').fill('第1站收拾');
            await el(action('matrixCell')+'[data-fact-id="stop1"]').waitFor();
            assert.equal(await page.locator('.egm-mx-card').count(),1);
            await act('matrixReset');
            await el('[data-mx="sort"]').selectOption('learned');
            await el('[data-mx="sort"]').selectOption('event');
            await click(state('matrixCompare')+' summary');
            await click(action('matrixToggleNpc')+'[data-npc-id="沈星"]');
            await check('matrixCompare');
            await showTools(false);
            if(compactTools)assert.match(await el(state('matrixTimeHint')).innerText(),/沈星/);
            await act('matrixReset');
            await mxView('cards');
        }
        await click(action('matrixCell')+'[data-npc-id="沈星"][data-fact-id="letter"]');
        await el(state('matrixDetail')).waitFor();
        assert.match(await el(state('matrixDetail')).innerText(),/窗台/);
        await check('matrixdetail');
        if(testing('saveMatrixBelief')){
            // A subjective judgement must not add the target's own knowledge.
            const target=el(field('belief','targetNpcId'));
            if(!await target.isVisible()){
                const group=target.locator('xpath=ancestor::details[1]/summary');
                if(mobile)await group.tap();else await group.click();
            }
            await target.selectOption('乔雨');
            await el(field('belief','stance')).selectOption('pretending');
            await el(field('belief','evidence')).fill('乔雨说话时刻意避开蓝信封。');
            await act('saveMatrixBelief');
            await page.waitForFunction(()=>demo.g.beliefsFor('沈星','letter').some(e=>
                e.targetNpcId==='乔雨' && e.stance==='pretending'));
            assert.equal(await page.evaluate(()=>demo.g.knowledgeEdges.get('乔雨').has('letter')),false);
            await check('belief');
        }
        if(await el(state('matrixDetail')).isVisible()) await act('closeMatrixDetail');
        await mxView('table');
        await check('table');
        if(compactTools && width>=360){
            const dims=await el(state('matrixTable')).evaluate(n=>[n.clientWidth,n.scrollWidth]);
            assert.ok(dims[1]<=dims[0]+2,'three short names should fit without scrolling '+dims);
        }
        // A delayed disclosure may not predate the event. Reopen the form
        // and check the recorded floor, speaker and confidence survived.
        await click(action('openMatrixGrant')+'[data-npc-id="陆离"][data-fact-id="letter"]');
        await el(field('grant','sourceType')).selectOption('HEARSAY');
        if(testing('data-grant-field="sourceNpc"')){
            await el(field('grant','sourceNpc')).selectOption('沈星');
            await el(field('grant','learnedAtMsg')).fill('80');
            await act('matrixGrant');
            assert.equal(await page.evaluate(()=>demo.g.knowledgeEdges.get('陆离').has('letter')),false);
            await el(field('grant','learnedAtMsg')).fill('82');
            await el(field('grant','confidence')).fill('0.45');
        }
        await el(field('grant','distortedContent')).fill('信封在旅店。');
        await check('grant');
        await act('matrixGrant');
        await page.waitForFunction(()=>window.demo.g.knowledgeEdges.get('陆离').get('letter')?.distortedContent==='信封在旅店。');
        const lu=action('matrixCell')+'[data-npc-id="陆离"][data-fact-id="letter"]';
        if(testing('data-grant-field="sourceNpc"')){
            await click(lu);
            await click(state('matrixDetail')+' '+action('openMatrixGrant'));
            assert.equal(await el(field('grant','learnedAtMsg')).inputValue(),'82');
            assert.equal(await el(field('grant','confidence')).inputValue(),'0.45');
            assert.equal(await el(field('grant','sourceNpc')).inputValue(),'沈星');
            await act('closeMatrixDetail');
        }
        if(testing('matrixNext')){
            await showTools(true);
            await el('[data-mx="asOf"]').fill('81');
            await el('[data-mx="asOf"]').blur();
            await el(lu).waitFor({state:'detached'});
            await showTools(false);
            if(compactTools)assert.match(await el(state('matrixTimeHint')).innerText(),/81 楼 · 只读/);
            assert.equal(await page.locator(action('openMatrixGrant')).count(),0);
            await check('asOf');
            await act('matrixLatest');
            await click(lu);
            assert.match(await el(state('matrixDetail')).innerText(),/45%/);
            await check('source');
            if(testing('memoryPage')){
                await act('matrixOpenRole');
                await el('[data-tabpanel="memories"]').waitFor();
                assert.match(await el(card).innerText(),/信封在旅店/);
                await tab('matrix');
                if(await el(state('matrixDetail')).isVisible()) await act('closeMatrixDetail');
            }else await act('closeMatrixDetail');
        }
        await tab('logs');
        const recall='.egm-log-recall';
        await el(recall).waitFor();
        assert.match(await el(recall).innerText(),/沈星/);
        if(testing('data-stage=')){
            // Compare the stored request to the actual pre-edit injection,
            // including its tail beyond the old 2,400-character preview.
            const budget=recall+' details[data-stage="budget"]';
            const final=recall+' details[data-stage="final"]';
            // The old UI showed identical text twice. Keep a baseline run possible.
            if (!opts.baseline) {
                assert.equal(await page.locator(budget).count(),0);
                assert.match(await el(final+' summary').textContent(),/预算与最终请求一致/);
            }
            if(!await el(final).evaluate(e=>e.open)) await click(final+' summary');
            const text=await el(final+' .egm-log-prompt-pre').textContent();
            assert.ok(text.length>2400);
            assert.equal(text,await page.evaluate(()=>demo.prompts.get('epistemic_graph_rag')));
            await scrollTo(final);
            await check('trace');
            if (testing('matrixFromLog')) {
                const details=recall+' details[data-log-details]';
                if (!await el(details).evaluate(e=>e.open)) await click(details+' summary');
                const link=action('matrixFromLog')+'[data-npc-id="沈星"][data-fact-id="letter"]';
                await scrollTo(link);
                await check('traceLink');
                // The user moved this letter after generation in the editor
                // above. The old trace must never reopen the new account.
                await click(link);
                assert.equal(await el('[role=tabpanel][data-tabpanel="logs"]').isVisible(),true);
                assert.match(await el(state('notice')).textContent(), /不匹配/);
                await click(action('matrixFromLog')+'[data-npc-id="沈星"][data-fact-id="stop79"]');
                await el('[role=tabpanel][data-tabpanel="matrix"]').waitFor();
                assert.equal(await el('[data-mx="query"]').inputValue(),'f40');
                await click(action('matrixCell')+'[data-npc-id="沈星"][data-fact-id="stop79"]');
                await check('traceDetail');
                await act('matrixJumpLog');
                await el('[role=tabpanel][data-tabpanel="logs"]').waitFor();
                assert.equal(await el(final).evaluate(e=>e.open),true);
            }
        }
        await tab('backfill');
        if (!opts.baseline) {
            for (const name of ['extractRules','floorPreview'])
                assert.equal(await el('details[data-fold="'+name+'"]').evaluate(n=>n.open),false);
        }
        await tab('settings');
        await act('toggleQuickTheme');
        await click(state('quickThemeMenu')+' '+action('setUiTheme')+'[data-ui-theme="paper-light"]');
        assert.equal(await el('#eg-memory-panel').getAttribute('data-ui-theme'),'paper-light');
        await tab('matrix');
        if(compactTools) assert.equal(await el(state('matrixDetail')).isVisible(),false,'a log jump closes the old detail');
        await check('light');
        if(!opts.baseline){
            // Isolate chat-specific details when the host changes chats with
            // the popup still open. All data for this scenario is disposable.
            if (testing('matrixFromLog')) await act('matrixReset');
            await mxView('cards');
            await click(action('matrixCell')+'[data-npc-id="沈星"][data-fact-id="letter"]');
            await page.evaluate(async()=>{
                Object.assign(demo.ctx,{chatId:'另一段旅程',chat:[],chatMetadata:{}});
                await demo.handlers.get('CHAT_CHANGED')();
                demo.ui.refreshMemoryPanel();
            });
            await el(state('matrixDetail')).waitFor({state:'hidden'});
            assert.doesNotMatch(await el(state('matrixTable')).textContent(),/蓝信封/);
            await check('newChat');
            if (compactTools) {
                await page.evaluate(async()=>{
                    const {g,ctx,ui}=demo;
                    const names=['沈星','陆离','乔雨'];
                    names.forEach(n=>g.registerNpc(n));
                    const scenes=[
                        ['沈星把一封没有署名的信藏在旧书的夹层里。','A--',true],
                        ['钟楼停在了九点一刻。陆离记下了指针的位置。','WA-'],
                        ['乔雨约沈星明早在渡口见面。','W-A'],
                        ['陆离在旅店柜台取走了铜钥匙。','-AW'],
                        ['沈星独自看过了末班船的乘客名单。','A--',true],
                        ['河面起雾，摆渡人把船系回岸边。','WWI'],
                        ['乔雨替旅店老板保管了一本旧账簿。','-RA',true],
                        ['三人在南街的茶馆碰面。','AAA']
                    ];
                    ctx.chat=Array.from({length:83},(_,i)=>({name:'旅人',mes:'旅途记录 '+i,is_user:i%2===0}));
                    for (const [i,[content,types,isSecret]] of scenes.entries()){
                        const floor=81-i*2, id='story'+i;
                        ctx.chat[floor].mes=content;
                        await g.ingestEvent({event:{id:'scene'+i,messageId:floor,participants:names},facts:[{id,content,isSecret}]});
                        for(const [n,kind] of [...types].entries()){
                            const sourceType={A:'ACTOR',W:'WITNESS',I:'INFERRED',R:'RUMOR_FALSE'}[kind];
                            if(sourceType)g.grantManualKnowledge(names[n],id,{sourceType,learnedAtMsg:floor,
                                ...(kind==='R' && {sourceNpc:'乔雨',distortedContent:'旧账簿已经烧掉了。'})});
                        }
                    }
                    g.propagateFact({fromNpcId:'沈星',toNpcId:'陆离',factId:'story0',learnedAtMsg:82,
                        partialOrDistortedText:'沈星收到了信，没说放在哪里。',confidence:.7});
                    ui.refreshMemoryPanel();
                });
                const theme=async name=>{
                    await act('toggleQuickTheme');
                    await click(state('quickThemeMenu')+' '+action('setUiTheme')+'[data-ui-theme="'+name+'"]');
                };
                const row=action('matrixCell')+'[data-npc-id="陆离"][data-fact-id="story0"]';
                await el(row).waitFor();
                assert.match(await el(row).innerText(),/陆离 · 传\*/);
                const noticeCleared=()=>page.waitForFunction(()=>!document.querySelector('[data-state="notice"]').textContent);
                await noticeCleared();
                await check('paperCards');
                if (width >= 360) {
                    const tops = await el('.egm-mx-card-chips').evaluate(n=>Array.from(n.children,x=>x.offsetTop));
                    assert.equal(new Set(tops).size,1,'two known, unknown and grant chips should fit one line');
                }
                await theme('haro-blue');
                await noticeCleared();
                await check('storyCards');
                await mxView('table');
                await check('storyTable');
                assert.equal(await el(row).innerText(),'传*');
                await click(row);
                await check('storyDetail');
                await click('.egm-mx-records summary');
                assert.match(await el(state('matrixDetail')).innerText(),/传播路径/);
                await act('closeMatrixDetail');
                await page.evaluate(()=>{
                    demo.g.registerNpc('旅店里负责记录来往船只的临时管理员');
                    demo.ui.refreshMemoryPanel();
                });
                await check('longName');
                assert.ok((await el('.egm-matrix-table thead').boundingBox()).height < 72, 'a long name must not stretch the header down the screen');
                await mxView('cards');
                await showTools(true);
                await click(state('matrixCompare')+' summary');
                await check('longNameFilters');
                if (width===390 && !opts.baseline) {
                    const frames=await page.evaluate(()=>Promise.all(window.matrixFrameChecks));
                    assert.ok(['table','compare'].every(name=>frames.some(f=>f.control===name)));
                    assert.deepEqual(frames.filter(f=>f.widths.some(x=>x>2)),[], 'matrix must fit during transitions');
                }
            }
        }
        await click('.egm-close');
        await el('#eg-memory-panel').waitFor({state:'detached'});
        if(opts.debug)console.log(JSON.stringify(widths));
        assert.deepEqual(errors,[]);
        if(!opts.baseline)assert.deepEqual(overflow,[]);
        console.log(opts.baseline?'BASELINE':'PASS',width,mobile?'touch':'desktop','checked',widths.length,'views','overflow', JSON.stringify(overflow));
    }catch(err){
        console.error('Failed at',width,errors,JSON.stringify(overflow));await grab('failed');throw err;
    }finally{await context.close()}
}

(async()=>{
    if(opts.screenshots)fs.mkdirSync(opts.screenshots,{recursive:true});
    const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser=await chromium.launch({headless:true,executablePath});
    try{
        console.log('Haro',version,'Chromium',browser.version());
        for(const width of opts.widths.split(',').map(Number))await scenario(browser,width);
    }finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
