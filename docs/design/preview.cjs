// Build an offline design sample with the real memory panel, graph and CSS.
// Use the same fictional chat and in-memory host as the mobile regression suite.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { shell, css, bootstrap, modules, seedMemoryCards, version } = require('../../test/browser_170.cjs');

const root = path.resolve(__dirname, '../..');
const dir = path.join(root, 'dist/design');
const refresh = process.env.HARO_DESIGN_WRITE === '1';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const base = git('log', '-1', '--format=%h', '--abbrev=7', '--',
    ':(top,glob)*.js', ':(top,glob)*.css', 'manifest.json');

async function sample() {
    await seedMemoryCards({ evaluate: run => run() });
    const { g, u, ui, ctx } = window.story;
    ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme = 'haro-blue';
    g.updateNpcProfile('沈星',{identity:'驻港观察员',affiliation:'北港公会',appearance:'短发，常穿灰色外套',
        health:'左手腕扭伤',items:'旧船票；档案室钥匙',publicTraits:'沉稳，熟悉航运记录'},{floor:41});
    const key = g.addCommitment({content:'归还借来的铜钥匙。', createdAtMsg:72, knowers:['沈星'], withNpcs:[u]});
    g.resolveCommitment(key.id, {status:'fulfilled',floor:79});
    const prose = '林舟正式接任渡口主管。';
    const promotion = {id:'promotion', content:prose, quote:prose, entities:['user'],
        state:{entity:'user', field:'职业', value:'渡口主管'}};
    await g.ingestEvent({event:{id:'promotion-event', messageId:73, participants:[]},
        facts:[promotion], epistemicGrants:[]}, {skipEmbedding:true});
    g.projectProfileChanges([promotion], 73, prose);
    const port = '北港即日起全面停航。';
    await g.ingestEvent({
        event:{id:'port-notice', messageId:75, participants:[]},
        facts:[
            {id:'closure',content:port,entities:['北港']},
            {id:'parcel',content:'一封密信藏在信箱底部。',isSecret:true},
            {id:'reflection',content:'港口的灯光映在水面上。'}
        ], epistemicGrants:[]
    },{skipEmbedding:true});
    g.reconcileAttribution(()=>port,{floor:75,audit:false});
    const open = async view => {
        ui.openMemoryCenter(['relations','world'].includes(view) ? 'matrix' : 'memories');
        await new Promise(resolve => requestAnimationFrame(resolve));
        const click = action => document.querySelector('#eg-memory-panel [data-action="'+action+'"]').click();
        if (view === 'relations') click('showRelations');
        if (view === 'world') {
            document.querySelector('[data-action="showKnowledge"]').click();
            document.querySelector('[data-action="matrixFactInfo"][data-fact-id="closure"]').click();
        }
        if (view === 'profile') {
            if (document.querySelector('[data-wb="npcManageDrawer"]').dataset.open!=='true') click('toggleNpcManage');
            document.querySelector('[data-wb="npcProfileCard"]').scrollIntoView({block:'start'});
        }
        if (view === 'persona') click('selectPersona');
        if (view === 'promises') {
            click('openFollowups');
            const closed = document.querySelector('[data-wb="npcCommitmentsBox"] .egm-follow-closed');
            if (closed) closed.open = true;
        }
    };
    document.querySelectorAll('main [data-view]').forEach(b => b.onclick = () => open(b.dataset.view));
    await open(location.hash.slice(1));
}

function build() {
    const title = '哈罗记忆库 · 雾港来信';
    const csp = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'";
    const intro = `<title>${title}</title><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${css}
body{min-height:100svh;display:grid;place-items:center;background:radial-gradient(ellipse at top,#25324b,transparent 68%),#101724}
#extensionsMenu{display:none}
main{max-width:30rem;padding:1.5rem;color:#bbc8dc}
main small{color:#87dbf8;letter-spacing:.07em}
main h1{font-family:serif;color:#edf2ff;font-size:1.5rem}
main p{line-height:1.8}
main button{margin:.3rem .3rem .3rem 0;border:1px solid #465b78;border-radius:.65rem;padding:.55rem .96rem;cursor:pointer;color:#edf2ff;background:linear-gradient(110deg,#283c52,#2d3150)}
main button:hover{border-color:#87dbf8}
body:has(.popup[open]) main{visibility:hidden}
</style>`;
    // Exclude any local scratch scripts picked up by the integration harness.
    const files = git('ls-files', '--', ':(top,glob)*.js').split('\n');
    // During development a tracked module can import a new sibling before
    // it is staged. Follow just those imports and keep unrelated files out.
    // A removed module can still be in the index before staging. Missing
    // live imports are still caught by the dependency walk below.
    const bundled = new Set(files.filter(file=>Object.hasOwn(modules,file)));
    for (const file of bundled) {
        const code = modules[file];
        assert.ok(code, 'Missing design module '+file);
        for (const [,name] of code.matchAll(/(?:from\s+|import\s*\(\s*)['"]\.\/([\w.-]+\.js)['"]/g)) {
            bundled.add(name);
        }
    }
    const sources = JSON.stringify(Object.fromEntries([...bundled].sort().map(file => [file, modules[file]]))).replaceAll('<','\\u003c');
    const html = shell.replace('<style>', () => intro+'<style>').replace('</body>', () => `
<main><small>离线交互稿　v${version} · ${base}</small><h1>${title}</h1>
<p>选择入口，或从面板顶栏切换页面。示例使用虚构人物，修改仅在本页生效。刷新即可重置。请勿输入真实凭据或导入私人存档。</p>
<button data-view="memories">角色记忆</button><button data-view="profile">角色档案</button><button data-view="persona">主角档案</button>
<button data-view="world">事实详情</button><button data-view="promises">约定与伏笔</button><button data-view="relations">关系图</button></main>
<script type="module">
const seedMemoryCards = ${seedMemoryCards};
window.fetch = async () => { throw new Error('离线设计稿不发送请求'); };
await (${bootstrap})({sources:${sources}});
await (${sample})();
</script></body>`);
    fs.mkdirSync(dir,{recursive:true});
    const output = path.join(dir,'Haro-Design.html');
    fs.writeFileSync(output,html);
    return output;
}

// Read the cascade, including the auto theme in all three environments.
// Menu swatches are decorative and do not define the panel's palette.
function measure(panel, info) {
    const el = sel => panel.querySelector(sel);
    const style = (sel, props) => {
        const s = getComputedStyle(el(sel));
        return Object.fromEntries(props.split(' ').map(k => [k, s[k]]));
    };
    const names = [...panel.querySelectorAll('[data-action="setUiTheme"]')];
    const saved = {...panel.dataset};
    function colors(theme, light=false, linked=false) {
        Object.assign(panel.dataset,{uiTheme:theme, hostLight:String(light), transam:linked?'on':'off'});
        const cs = getComputedStyle(panel);
        const vars = list => Object.fromEntries(list.split(' ').map(k=>[k,cs.getPropertyValue('--egm-'+k).trim()]));
        return vars('panel-bg layer popover-bg accent start finish');
    }
    const themes = names.map(n=>({id:n.dataset.uiTheme,name:n.innerText.trim(),...colors(n.dataset.uiTheme)}));
    const auto = {dark:colors('auto'),darkLinked:colors('auto',false,true),light:colors('auto',true,true)};
    const semantic = {}, gradients = {};
    for (const mode of ['dark','light']) {
        colors(mode==='dark'?'haro-blue':'paper-light');
        const cs = getComputedStyle(panel);
        const vars = 'ink sub muted on ok info warn inferred secret danger conflict settled memory-start memory-end done-start done-end';
        semantic[mode] = Object.fromEntries(vars.split(' ').map(k=>[k,cs.getPropertyValue('--egm-'+k).trim()]));
        gradients[mode] = Object.fromEntries(['action','selected','hero','glass'].map(k=>
            [k,cs.getPropertyValue('--egm-'+k).trim()]));
    }
    for (const k of ['uiTheme','hostLight','transam']) {
        if (k in saved) panel.dataset[k]=saved[k]; else delete panel.dataset[k];
    }
    const type = 'fontSize lineHeight fontWeight';
    const dims = 'height borderRadius';
    const range = el('[data-state="topKRange"]');
    const xRail = '.egm-scroll-rail[aria-orientation="horizontal"]';
    const kinds = ['actor','witness','hearsay','inferred','rumor','secret','conflict','other','promise','clue','breached','settled'];
    const swatch = document.createElement('div');
    panel.append(swatch);
    const classification = Object.fromEntries(kinds.map(kind=>{
        swatch.dataset.memoryKind=kind;
        return [kind,getComputedStyle(swatch).getPropertyValue('--egm-kind').trim()];
    }));
    swatch.remove();
    const memoryGradient = getComputedStyle(el('.egm-memory-card')).backgroundImage;
    const cardAngle = memoryGradient.match(/linear-gradient\(([-.0-9]+deg)/)?.[1];
    if (!cardAngle) throw new Error('Missing memory card gradient');
    const rail = '.egm-scroll-rail[aria-orientation="vertical"]';
    const railSize = (selector) => {
        const elRail = el(selector);
        if (!elRail) return null;
        const read = () => getComputedStyle(elRail).getPropertyValue('--rail-width').trim();
        const rest = read();
        elRail.classList.add('is-grabbing');
        const drag = read();
        elRail.classList.remove('is-grabbing');
        return {rest,drag};
    };
    const bodyCs = getComputedStyle(el('.egm-body'));
    const spacing = Object.fromEntries(['block-gap','inner-gap','row-gap','card-pad'].map(k =>
        [k, bodyCs.getPropertyValue('--egm-'+k).trim()]));
    return {
        ...info, themePrefix:'--egm-', themes, auto, semantic, classification, gradients, cardAngle,
        typography:{
            title:style('.egm-title',type), version:style('.egm-version',type),
            memory:style('.egm-memory-text',type), meta:style('.egm-memory-meta',type),
        },
        spacing,
        controls:{
            role:style('.egm-npc-pill',dims),
            card:style('.egm-memory-card','borderRadius padding gap'),
            action:style('.egm-memory-actions button',dims),
            dropdown:style('[data-choice="memorySort"]','minHeight borderRadius'),
            slider:style('[data-state="topKRange"]','height'),
            verticalRail:{...style(rail,'width'),...railSize(rail)},
            horizontalRail:el(xRail) && {...style(xRail,'height'),...railSize(xRail)},
            topK:{min:+range.min,max:+range.max,step:+range.step,default:+range.value}
        }
    };
}

async function verify(browser, output, width) {
    const page = await browser.newPage({viewport:{width,height:850},offline:true,hasTouch:true,
        isMobile:width<600,reducedMotion:'reduce'});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if(m.type()==='error') errors.push(m.text().slice(0,160))});
    const panel = page.locator('#eg-memory-panel');
    const click = selector => panel.locator(selector+':visible').first().click();
    const snap = async name => {
        await page.evaluate(async()=>{await document.fonts.ready; await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
        assert.ok(await panel.evaluate(p=>[p,p.querySelector('.egm-body'),p.querySelector('[data-tabpanel].is-active')]
            .every(el=>el && el.scrollWidth<=el.clientWidth+2)),name+' overflows at '+width);
        if (!refresh || width!==390) return;
        const cdp = await page.context().newCDPSession(page);
        const {data}=await cdp.send('Page.captureScreenshot',{format:'webp',quality:90});
        fs.mkdirSync(path.join(__dirname,'images'),{recursive:true});
        fs.writeFileSync(path.join(__dirname,'images',name+'.webp'),Buffer.from(data,'base64'));
        await cdp.detach();
    };
    try {
        await page.setContent(fs.readFileSync(output,'utf8'));
        await panel.locator('[data-fact-card="ticket"]').first().waitFor();
        assert.equal(await panel.locator('.egm-version').textContent(), 'v'+version);
        await panel.locator('.egm-version').evaluate(el=>el.ownerDocument.activeElement.blur());
        await snap('memories');
        const tokens = await panel.evaluate(measure,{version,base,viewport:width});
        assert.equal(tokens.themes.length,10);
        for (const [mode,id] of [['darkLinked','transam'],['light','paper-light']]) {
            const theme = tokens.themes.find(t=>t.id===id);
            for (const [name,color] of Object.entries(tokens.auto[mode])) {
                assert.equal(color.toLowerCase(),theme[name].toLowerCase(),mode+' '+name);
            }
        }
        await click('[data-choice="memorySort"]');
        await page.locator('.egm-choice-menu:visible').waitFor();
        await snap('sort');
        await page.keyboard.press('Escape');
        await click('[data-action="toggleQuickTheme"]');
        await snap('themes');
        await page.keyboard.press('Escape');
        await click('[data-action="toggleNpcManage"]');
        const card=panel.locator('[data-wb=npcProfileCard]');
        await card.waitFor();
        assert.equal(await card.locator('[data-profile-field]').count(),9);
        assert.equal(await card.locator('[data-profile-field=affiliation]').inputValue(),'北港公会');
        await card.evaluate(el=>el.scrollIntoView({block:'start'}));
        await snap('profile');
        await click('[data-action="toggleNpcManage"]');
        await click('[data-action="selectPersona"]');
        const role = panel.locator('[data-role-field="role"]');
        await role.locator('.egm-role-value').filter({hasText:'渡口主管'}).waitFor();
        await click('[data-role-field="role"] summary');
        assert.match(await role.innerText(),/林舟正式接任渡口主管/);
        assert.equal(await panel.locator('[data-wb="personaMemories"]').count(),0);
        await snap('persona');
        await click('[data-tab="matrix"]');
        await click('[data-action="setMatrixView"][data-matrix-view="table"]');
        await snap('matrix');
        await click('[data-action="showRelations"]');
        await panel.locator('.egm-rc-node.is-center').waitFor();
        await snap('relations');
        await click('[data-rc="history"]');
        await panel.locator('[data-rc="floor"]').fill('62');
        await panel.locator('[data-rc="floor"]').blur();
        await panel.getByText('好奇',{exact:true}).first().waitFor();
        await click('[data-action="toggleQuickTheme"]');
        await click('[data-ui-theme="paper-light"]');
        await click('[data-action="dismissNotice"]');
        await snap('relations-light');
        await click('[data-rc="latest"]');
        await click('.egm-close');
        await page.locator('main [data-view="promises"]').click();
        await panel.locator('[data-wb="npcCommitmentsBox"] .egm-follow-stamp').first().waitFor();
        await snap('promises');
        await click('[data-tab="settings"]');
        await snap('settings');
        await click('.egm-close');
        await page.locator('main [data-view="world"]').click();
        const world = panel.locator('[data-state="matrixDetail"]');
        await world.locator('[data-action="toggleNarratorBackground"][data-enabled="true"]').waitFor();
        assert.match(await world.innerText(),/持续公共状态/);
        assert.equal(await panel.locator('[data-wb="narratorSection"]').count(),0);
        await snap('world');
        assert.ok(await world.evaluate(el=>[el,...el.querySelectorAll('button')]
            .every(n=>!n.clientWidth || n.scrollWidth<=n.clientWidth+2)));
        for (const [view,selector] of [['relations','.egm-rc-node.is-center'],['persona','.egm-persona-name']]) {
            await click('.egm-close');
            await page.locator('main [data-view="'+view+'"]').click();
            await panel.locator(selector).first().waitFor();
        }
        assert.deepEqual(errors,[]);
        console.log('PASS',width,'px');
        return tokens;
    } catch (err) {
        console.error(errors);
        throw err;
    } finally { await page.close(); }
}

async function verifyFlow(browser) {
    const html = fs.readFileSync(path.join(__dirname,'workflow.html'),'utf8');
    const page = await browser.newPage({offline:true,reducedMotion:'reduce'});
    try {
        assert.ok(html.includes('v'+version) && html.includes('dev '+base), 'Check workflow baseline');
        await page.setContent(html);
        const buttons=page.locator('nav button');
        assert.equal(await buttons.count(),8);
        for (const width of [320,1024]) {
            await page.setViewportSize({width,height:840});
            for (const button of await buttons.all()) {
                await button.click();
                const result = await page.locator('#result').innerText();
                await page.locator('#toggle').click();
                assert.notEqual(await page.locator('#result').innerText(),result);
                assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
            }
            await page.locator('#theme').click();
        }
        console.log('PASS workflow scenarios');
    } finally { await page.close(); }
}

(async()=>{
    const output=build();
    const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
    const browser = await chromium.launch({executablePath});
    try {
        const tokens=await verify(browser,output,390);
        const compact=await verify(browser,output,320);
        tokens.compact = {viewport:compact.viewport,typography:compact.typography,spacing:compact.spacing,controls:compact.controls};
        await verify(browser,output,1024);
        await verifyFlow(browser);
        const file=path.join(__dirname,'design-tokens.json');
        if (refresh) fs.writeFileSync(file,JSON.stringify(tokens,null,2)+'\n');
        else assert.deepEqual(tokens,JSON.parse(fs.readFileSync(file,'utf8')));
        console.log('PASS',output);
    } finally { await browser.close(); }
})().catch(err=>{console.error(err); process.exitCode=1});
