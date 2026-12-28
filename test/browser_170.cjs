// Offline browser integration. Run node test/browser_170.cjs [--screenshots PATH]
// [--root PATH] [--widths 320,390,1024] [--visual-only] [--host-css PATH_TO_ST_PUBLIC].
// Requires Playwright and Chromium.
// --visual-only is a screenshot pass, not a substitute for the interactive regression suite.
// Host chrome and event hooks are local fixtures. The extension, graph, actions,
// relation diagram, popup contents and styles are loaded from the actual package.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { values: opts } = require('node:util').parseArgs({ options: {
    root: { type: 'string', default: path.resolve(__dirname, '..') }, 'host-css': {type:'string'},
    samples: {type:'string', default:'9'}, 'visual-only': { type:'boolean' }, screenshots: { type: 'string' }, widths: { type: 'string', default: '320,390,1024' }
} });

const read = file => fs.readFileSync(path.join(opts.root, file), 'utf8');
const version=JSON.parse(read('manifest.json')).version;
const modules = Object.fromEntries(fs.readdirSync(opts.root)
    .filter(file => file.endsWith('.js')).map(file => [file, read(file)]));
// The offline page has no base URL for relative extension stylesheets.
const css = read('style.css').replace(/@import\s+(?:url\(\s*)?["']?(?:\.\/)?([\w.-]+\.css)["']?\s*\)?\s*;/g,
    (_, file) => read(file));
// A local SillyTavern checkout can supply the real .menu_button, popup,
// form control, and mobile overrides without booting the server or a chat.
const hostCss = opts['host-css'] && ['style.css','css/popup.css','css/extensions-panel.css','css/mobile-styles.css']
    .map(file => fs.readFileSync(path.join(opts['host-css'],file),'utf8')
        .replace(/@import\s+[^;]+;/g,'').replace(/url\([^)]+\)/g,'none')).join('\n');
const shell = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{margin:0;color:#f1f5ff;background:#0d1019;font:15px/1.4 system-ui,sans-serif}' +
    'button,input,textarea,select{font:inherit;color:inherit}' +
    'body:has(dialog[open]) #extensionsMenu{visibility:hidden}' +
    '.popup{box-sizing:border-box;color:inherit;background:#191f2d;border:1px solid #374151}' +
    '.menu_button,.text_pole{border:1px solid #71819660;border-radius:6px;background:#64748b20;padding:6px}' +
    '.text_pole{box-sizing:border-box;width:100%}</style><body>' +
    '<div id="extensionsMenu"></div><div id="extensions_settings2" hidden></div></body></html>';

async function bootstrap({ sources, legacyLayout, nativeStorage=false, extensionTypes }) {
    const store = new Map(), handlers = new Map(), prompts = new Map();
    if (!nativeStorage) Object.defineProperty(window, 'indexedDB', { value: undefined });
    Object.defineProperty(window, 'localStorage', { value: {
        getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value),
        removeItem: key => store.delete(key)
    } });
    const extension_settings = { 'st-epistemic-graph-rag': {
        // Load either former setting to exercise upgrades on both input types.
        enabled: true, speakerMode: 'manual', activeSpeaker: '沈星', uiLayout: legacyLayout,
        showHaroFab: false, autoHideCoveredFloors: false, autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }, vectorApi: { mode: 'disabled' }
    } };
    const ctx = {
        chatId: '雾港来信', name1: '林舟', user_avatar: 'lz.png', name2: '沈星',
        chat: Array.from({ length: 82 }, (_, i) => ({
            name: i % 2 ? '沈星' : '林舟', is_user: !(i % 2), mes: '雾港的第' + i + '条消息。', extra: {}
        })),
        characters: [{ name: '沈星' }], chatMetadata: {}, extensionSettings: extension_settings,
        powerUserSettings: { persona_description: '来雾港寻找失踪哥哥的旅人，自称小林。' },
        async saveMetadata() {}, async saveChat() {}, getCurrentChatId() { return this.chatId; }
    };
    class Popup {
        constructor(html, _, __, opts) {
            this.opts = opts;
            this.dlg = document.createElement('dialog');
            this.dlg.className = 'popup large_dialogue_popup';
            this.dlg.innerHTML = '<div class="popup-body"><div class="popup-content">' + html + '</div></div>';
            document.body.append(this.dlg);
        }
        show() {
            this.dlg.showModal();
            requestAnimationFrame(()=>{
                if (!this.dlg.isConnected) return;
                if (this.dlg.querySelector('select:not([multiple]):not(.egm-choice-source)'))
                    throw Error('Unstyled select visible during host opening animation');
                this.opts.onOpen?.();
            });
        }
        complete() { this.dlg.close(); this.opts.onClose?.(); this.dlg.remove(); }
        completeCancelled() { this.complete(); }
    }
    let ready;
    window.jQuery = arg => {
        if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
        return { length: 0, on() { return this; }, text() { return this; }, val() { return this; },
            prop() { return this; }, attr() { return this; } };
    };
    window.host = {
        extensionTypes, Popup, POPUP_TYPE: { DISPLAY: 'display' }, extension_settings, getContext: () => ctx,
        user_avatar: ctx.user_avatar, event_types: new Proxy({}, { get: (_, key) => key }),
        eventSource: { on: (key, fn) => handlers.set(key, fn), makeLast() {} },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt:(key,text)=>prompts.set(key,text),
        async saveSettings() {}, saveSettingsDebounced() {}, getRequestHeaders: () => ({})
    };
    const imports = {};
    sources['host.js'] = 'export const {' + Object.keys(window.host).join(',') + '} = window.host;';
    for (const [name, code] of Object.entries(sources)) {
        const rewritten = code.replace(/(\bfrom\s*|\bimport\(\s*)(["'])(\.\.?\/[^"']+\.js)\2/g,
            (_, prefix, quote, target) => prefix + quote + 'haro/' +
                (target.startsWith('../') ? 'host.js' : target.slice(2)) + quote);
        imports['haro/' + name] = URL.createObjectURL(new Blob([rewritten], { type: 'text/javascript' }));
    }
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports });
    document.head.append(map);
    const { graph: g } = await import('haro/index.js');
    const ui = await import('haro/memory_panel.js');
    await ready;
    const { id: u } = g.bindPersona(ctx);
    const cast = ['沈星', '陆离', '乔雨', '唐筝', '程雪', '叶安', '白芷', '陈墨'];
    for (const id of cast) g.registerNpc(id);
    for (const [floor, from, to, stance, trust, note] of [
        [44, '沈星', u, '好奇', '尚在观察', '小林来问十年前的渡船名册。'],
        [55, u, '沈星', '信赖', '较高', '林舟愿意把哥哥的信交给沈星保管。'],
        [57, '陆离', u, '感激', '较高', '小林帮他找回了丢失的零件。'],
        [61, u, '唐筝', '敬重', '较高', '林舟说，夜里出港只信唐筝带路。'],
        [62, '沈星', '唐筝', '熟识', '一般', '两人经常在档案馆核对航线。'],
        [64, '叶安', '白芷', '依赖', '较高', '白芷每周五替他捎来一封家书。'],
        [67, '乔雨', u, '友善', '一般', '小林常来喝茶，结账总是准时。'],
        [71, '沈星', u, '警惕', '偏低', '小林再次打听封存的名册，却没说明来意。'],
        [74, '乔雨', '程雪', '亲近', '很高', '乔雨每周歇业时都会帮程雪照看店面。'],
        [79, '唐筝', '陆离', '怀疑', '偏低', '陆离对停钟时间的说法前后不一。']
    ]) g.updateNpcRelation(from, to, { stance, trust, note }, { floor });
    for (const [floor, speaker, facts] of [
        [77, '乔雨', [{ id: 'pier', content: '乔雨约林舟明早在渡口见面。' },
            { id: 'code', content: '旧票背面写着暗号。', isSecret: true }]],
        [79, '陆离', [{ id: 'clock', content: '陆离把指针拨到了九点。' },
            { id: 'route', content: '名册缺了六月航次。', narrative: { key: '码头线索', status: 'open', importance: 2 } }]],
        [81, '沈星', [{ id: 'letter', content: '沈星把匿名信藏在夹层。', isSecret: true },
            { id: 'ship', content: '末班船驶离渡口。' }]]
    ]) {
        await g.ingestEvent({ event: { id: 'scene' + floor, messageId: floor, participants: [speaker] }, facts,
            epistemicGrants: facts.map(f => ({ npcId: speaker, factId: f.id, sourceType: 'ACTOR' })) });
    }
    g.grantManualKnowledge('唐筝', 'clock', { sourceType: 'WITNESS', learnedAtMsg: 79 });
    g.grantPersonaKnowledge(u, 'pier', { sourceType: 'ACTOR', learnedAtMsg: 77 });
    g.grantPersonaKnowledge(u, 'code', { sourceType: 'WITNESS', learnedAtMsg: 77 });
    g.grantPersonaKnowledge(u, 'route', { sourceType: 'WITNESS', learnedAtMsg: 79 });
    g.grantPersonaKnowledge(u, 'clock', { sourceType: 'HEARSAY', sourceNpc: '唐筝',
        learnedAtMsg: 81, distortedContent: '听说钟表铺的人动过钟。' });
    g.grantPersonaKnowledge(u, 'ship', { sourceType: 'WITNESS', learnedAtMsg: 81 });
    g.addCommitment({ content: '明早带上旧船票。', createdAtMsg: 77, knowers: [u, '乔雨'], withNpcs: [u, '乔雨'] });
    g.addCommitment({ content: '私下查阅封存的名册。', createdAtMsg: 79, knowers: ['沈星'], withNpcs: [u] });
    const done = g.addCommitment({ content: '归还茶壶。', createdAtMsg: 71, knowers: [u, '乔雨'] });
    g.resolveCommitment(done.id, { status: 'fulfilled', floor: 77 });
    window.story = { g, u, ui, ctx, handlers, prompts };
    return u;
}

// Earlier events and repeated, confirmed requests, including a tie and two
// never-used records. All go through the real graph and memory panel actions.
async function seedMemoryCards(page) {
    await page.evaluate(async () => {
        const {g, ui} = window.story;
        const npc = '沈星';
        g.updateNpcProfile(npc, {role:'雾港档案员', status:'正在核对旧船票'}, {floor:41});
        const facts = [
            ['ticket', 47, 'ACTOR', '沈星把那张泛黄的船票夹进了《雾港航志》的扉页。', 12],
            ['lantern', 55, 'WITNESS', '沈星看见陆离从灯塔里出来，袖口沾着白漆。', 7],
            ['fog', 37, 'HEARSAY', '起雾那晚，有人包下了去北岸的整条渡船。', 7, '乔雨'],
            ['key', 51, 'ACTOR', '旧档案室的备用钥匙藏在第三排书架下。', 5],
            ['seal', 57, 'INFERRED', '船票上的半枚蓝印或许出自旧海关。', 3],
            ['rumor', 31, 'RUMOR_FALSE', '听说渡口的钟已经停了三年。', 1, '唐筝']
        ];
        for (const [id, floor, sourceType, content, , sourceNpc] of facts) {
            await g.ingestEvent({event:{id:'archive_'+id, messageId:floor, participants:[npc]},
                facts:[{id, content, isSecret:id==='key'}]});
            if (!g.grantManualKnowledge(npc,id,{sourceType, sourceNpc, learnedAtMsg:floor})) {
                throw Error('Failed to record ' + id);
            }
        }
        g.recordVerifiedRecalls(Array.from({length:12},(_,n)=>({
            id:'rec_'+n, floor:59+n*2, holders:[[npc,facts.filter(f=>n<f[4]).map(f=>f[0])]]
        })));
        ui.refreshMemoryPanel();
    });
}

async function verifyMemoryCards(page, check, tap) {
    await seedMemoryCards(page);
    const sort = page.locator('select[data-wb="memorySort"]');
    const cards = page.locator('[data-wb="memoryList"] .egm-memory-card');
    const ids = () => cards.evaluateAll(nodes=>nodes.map(c=>c.dataset.factCard));
    const frequent = ['ticket','lantern','fog','key','seal','rumor'];
    assert.equal(await sort.inputValue(),'frequent');
    assert.deepEqual((await ids()).slice(0,6),frequent);
    assert.deepEqual(await cards.locator('.egm-recall-count').allTextContents(),
        [12,7,7,5,3,1,0,0].map(n=>'召回 '+n+' 次'));
    const themes = await page.locator('[data-state="quickThemeMenu"] [data-ui-theme]')
        .evaluateAll(nodes=>nodes.map(e=>e.dataset.uiTheme));
    assert.ok(themes.includes('auto') && themes.includes('paper-light'));
    const borders = new Set();
    for (const theme of [...themes,'auto']) {
        const result = await page.evaluate(theme=>{
            const {ui,ctx} = window.story;
            ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme=theme;
            ui.refreshMemoryPanel();
            const panel=document.querySelector('#eg-memory-panel');
            const bar=panel.querySelector('.egm-memory-tools').closest('.egm-filter-bar');
            if (bar.getBoundingClientRect().bottom>innerHeight) bar.scrollIntoView({block:'start'});
            const nodes=[...panel.querySelectorAll('[data-wb="memoryList"] .egm-memory-card')];
            const regions=panel.querySelectorAll('.egm-memory-tools, .egm-memory-card, .egm-memory-foot, .egm-recall-count');
            return {theme:panel.dataset.uiTheme,
                overflow:[...regions].filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className),
                colors:nodes.slice(0,6).map(e=>getComputedStyle(e).borderInlineStartColor),
                washes:nodes.slice(0,6).map(e=>getComputedStyle(e).backgroundImage),
                inconsistent:nodes.filter(node=>{
                    const legend=panel.querySelector('.egm-matrix-legend [data-memory-kind="'+node.dataset.memoryKind+'"]');
                    const tag=node.querySelector('.egm-memory-kind');
                    return !legend || getComputedStyle(tag).color!==getComputedStyle(legend).color ||
                        getComputedStyle(legend).borderColor!==getComputedStyle(node).borderColor;
                }).map(node=>node.dataset.memoryKind),
                kinds:nodes.slice(0,6).map(e=>e.dataset.memoryKind)};
        },theme);
        assert.equal(result.theme,theme);
        assert.deepEqual(result.overflow,[],theme);
        assert.deepEqual(result.kinds,['actor','witness','hearsay','secret','inferred','rumor']);
        assert.equal(new Set(result.colors).size,6,theme+' source borders');
        assert.equal(new Set(result.washes).size,6,theme+' card backgrounds');
        assert.deepEqual(result.inconsistent,[],theme+' legend vs cards');
        borders.add(result.colors.join());
        if (theme==='paper-light') await check('light');
    }
    assert.ok(borders.size>1,'theme palette affects card borders');
    await check('memories');
    await sort.selectOption('rare');
    assert.deepEqual((await ids()).slice(-6),['rumor','seal','key','lantern','fog','ticket']);
    await sort.selectOption('oldest');
    assert.deepEqual((await ids()).slice(0,6),['rumor','fog','ticket','key','lantern','seal']);
    await sort.selectOption('newest');
    assert.deepEqual((await ids()).slice(-6),['seal','lantern','key','ticket','fog','rumor']);
    await sort.selectOption('frequent');
    const search = page.locator('[data-wb="search"]');
    await search.fill('船票');
    assert.deepEqual(await ids(),['ticket','seal']);
    await sort.selectOption('rare');
    assert.deepEqual(await ids(),['seal','ticket']);
    await search.fill('');
    const filter = type => tap(page.locator('[data-action="setFilter"][data-filter="'+type+'"]'));
    await filter('rumor');
    assert.deepEqual(await ids(),['rumor','fog']);
    await sort.selectOption('frequent');
    assert.deepEqual(await ids(),['fog','rumor']);
    await filter('all');
    assert.deepEqual((await ids()).slice(0,6),frequent);
}

// Chromium touch contexts must exercise pointer capture on the real scroll
// thumb, not just simulate the final value by assigning scrollTop.
async function drag(page, touch, start, end) {
    if (touch) {
        const session=await page.context().newCDPSession(page);
        try {
            const send=(type,p)=>session.send('Input.dispatchTouchEvent',{type,
                touchPoints:p?[{...p,id:1,radiusX:1,radiusY:1}]:[]});
            await send('touchStart',start);
            for (let i=1; i<=6; i++) await send('touchMove',{
                x:start.x+(end.x-start.x)*i/6, y:start.y+(end.y-start.y)*i/6
            });
            await send('touchEnd');
        } finally {
            await session.detach();
        }
    } else {
        await page.mouse.move(start.x,start.y);
        await page.mouse.down();
        await page.mouse.move(end.x,end.y,{steps:6});
        await page.mouse.up();
    }
}

async function verifyControls(page,touch,check,tap) {
    const at=s=>page.locator(s).first();
    const use=s=>tap(at(s+':visible'));
    const action=n=>'[data-action="'+n+'"]';
    const option=v=>'.egm-choice-menu [role="option"][data-value="'+v+'"]';
    const choice=k=>'.egm-choice-trigger[data-choice="'+k+'"]';
    const settings=key=>page.evaluate(k=>story.ctx.extensionSettings['st-epistemic-graph-rag'][k],key);
    const versionTag=at('.egm-version');
    assert.equal((await versionTag.innerText()).trim(),'v'+version);
    const headerTop=(await versionTag.boundingBox()).y;
    const rail=at('[data-scroll-for="body"][role="scrollbar"]');
    await rail.waitFor();
    assert.equal(await rail.getAttribute('aria-orientation'),'vertical');
    await rail.press('Home');
    const thumb=rail.locator('.egm-scroll-thumb');
    const [box,nub]=await Promise.all([rail.boundingBox(),thumb.boundingBox()]);
    assert.ok(nub.height>=27 && nub.height<box.height && box.width>=16);
    const origin={x:nub.x+nub.width/2,y:nub.y+nub.height/2};
    await drag(page,touch,origin,{x:origin.x,y:origin.y+(box.height-nub.height)*.65});
    await page.waitForFunction(()=>document.querySelector('.egm-body').scrollTop>0);
    assert.ok(Number(await rail.getAttribute('aria-valuenow'))>30);
    assert.ok(Math.abs((await versionTag.boundingBox()).y-headerTop)<1,'sticky version');
    await rail.press('Home');
    if (touch) {
        const strip=at('[data-scroll-for="roles"][role="scrollbar"]');
        await strip.waitFor();
        assert.equal(await strip.getAttribute('aria-orientation'),'horizontal');
        await strip.press('End');
        assert.ok(await page.evaluate(()=>document.querySelector('[data-wb="npcTrack"]').scrollLeft>0));
        await strip.press('Home');
    }
    await use(action('openFollowups'));
    assert.match(await at('[data-wb="npcCommitmentsList"]').innerText(),/私下查阅/);
    await use(action('backFromFollowups'));
    const sort=at(choice('memorySort'));
    await tap(sort);
    assert.equal(await sort.getAttribute('aria-expanded'),'true');
    assert.equal(await at(option('frequent')).getAttribute('aria-selected'),'true');
    assert.equal(await page.locator('.egm-choice-menu [role="option"]').count(),4);
    await check('sort');
    await page.keyboard.press('Escape');
    assert.equal(await sort.getAttribute('aria-expanded'),'false');
    assert.equal(await settings('memorySort'),'frequent');
    await tap(sort);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await settings('memorySort'),'rare');
    assert.match(await sort.innerText(),/召回最少/);
    await tap(sort);
    await use(option('frequent'));
    assert.equal(await settings('memorySort'),'frequent');
    const remove=action('deleteFact')+'[data-fact-id="ticket"]';
    const kept=()=>page.evaluate(()=>story.g.facts.has('ticket'));
    await use(remove);
    await at('[role="alertdialog"]').waitFor();
    assert.ok(await kept(),'no deletion while confirmation is open');
    await check('confirm');
    await use(action('confirmCancel'));
    assert.ok(await kept(),'cancel leaves the graph intact');
    await use(remove);
    await use(action('confirmAccept'));
    await page.waitForFunction(()=>!story.g.facts.has('ticket'));
    assert.ok(await page.evaluate(()=>story.g.facts.has('lantern')));

    await use('[data-tab="settings"]');
    assert.equal(await page.locator('[data-state="appearanceCard"] .egm-pref-row').count(),3,
        'appearance groups the theme picker and both floating button preferences');
    await use('[data-state="appearanceCard"] '+action('toggleQuickTheme'));
    const picker=page.locator('[data-state="quickThemeMenu"]');
    const themes=picker.locator(action('setUiTheme')+':visible');
    await picker.waitFor();
    assert.equal(await picker.locator('input').count(),0,'theme picker has no search box');
    assert.equal(await themes.count(),10,'all themes are visible in settings');
    await check('themes');
    await tap(picker.locator('[data-ui-theme="paper-light"]'));
    assert.equal(await settings('uiTheme'),'paper-light');
    await check('settings');
    await use(choice('realtimeBuildMode'));
    assert.equal(await page.locator('.egm-choice-menu [role="option"] small').count(),3);
    await check('dropdown');
    await use(option('inline'));
    assert.equal(await settings('realtimeBuildMode'),'inline');
    await use(choice('realtimeBuildMode'));
    await use(option('hybrid'));
    const step=action('stepConfig')+'[data-field="commitmentCooldown"]';
    const delay=at('[data-config-field="commitmentCooldown"]');
    const start=Number(await delay.inputValue());
    await use(step+'[data-step="1"]');
    assert.equal(await settings('commitmentCooldown'),start+1);
    await use(step+'[data-step="-1"]');
    assert.equal(await settings('commitmentCooldown'),start);
    const limit=at('[data-state="topKRange"]'), number=at('[data-config-field="topK"]');
    await limit.press('End');
    assert.equal(await number.inputValue(),'24');
    assert.equal(await settings('topK'),24);
    await limit.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    const area=await limit.boundingBox();
    await drag(page,touch,{x:area.x+area.width-8,y:area.y+area.height/2},
        {x:area.x+area.width*.35,y:area.y+area.height/2});
    const changed=Number(await limit.inputValue());
    assert.ok(changed>5 && changed<13,'range thumb dragged to about one third');
    assert.equal(await settings('topK'),changed);
    assert.equal(await number.inputValue(),String(changed));
    await number.fill('8');
    await number.blur();
    assert.equal(await limit.inputValue(),'8');
    assert.equal(await settings('topK'),8);
    await use('.egm-header '+action('toggleQuickTheme'));
    assert.equal(await themes.count(),10,'all themes remain accessible from the header');
    assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-ui-theme'),'paper-light');
    await use('[data-state="quickThemeMenu"] '+action('setUiTheme')+'[data-ui-theme="auto"]');
    assert.equal(await settings('uiTheme'),'auto');
    assert.equal(await settings('uiLayout'),undefined,'saving settings must not restore the retired layout option');
    await check('settings-auto');
    await use('[data-tab="memories"]');
}

// Wait for the chart's entry and selection transitions but not continuous effects.
async function settleChart(page) {
    await page.locator('[data-state="relationGraph"]').evaluate(root => Promise.allSettled(
        root.getAnimations({subtree:true}).filter(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))
            .map(a => a.finished)));
}

// Keep the hit at the emblem centre even while a surrounding glow changes
// radius. This exercises the SVG's live touch target, not a synthetic click.
async function pickEmblem(page, person, touch) {
    await settleChart(page);
    const [x,y] = await person.evaluate(node => {
        const rim = node.querySelector('.egm-rc-rim');
        rim.scrollIntoView({block:'nearest', behavior:'instant'});
        const box = rim.getBoundingClientRect();
        const x = box.x + box.width/2, y = box.y + box.height/2;
        if (!node.contains(document.elementFromPoint(x, y))) throw Error('Obstructed emblem: '+node.dataset.id);
        return [x,y];
    });
    if (touch) await page.touchscreen.tap(x,y);
    else await page.mouse.click(x,y);
}

async function verifyStarLabels(page) {
    await settleChart(page);
    const collisions = await page.locator('.egm-rc-node').evaluateAll(nodes => {
        const rims = nodes.map(n => n.querySelector('.egm-rc-rim').getBoundingClientRect());
        const names = nodes.map(n => n.querySelector('.egm-rc-name').getBoundingClientRect());
        const overlap = (a,b) => Math.min(a.right,b.right)-Math.max(a.left,b.left)>1 &&
            Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;
        return nodes.filter((node,i) => {
            const n = names[i], box = node.ownerSVGElement.getBoundingClientRect();
            return !n.width || !n.height || n.left<box.left-1 || n.right>box.right+1 ||
                n.top<box.top-1 || n.bottom>box.bottom+1 || rims.some(r=>overlap(r,n)) ||
                names.slice(i+1).some(other=>overlap(other,n));
        }).map(node => node.getAttribute('aria-label'));
    });
    assert.deepEqual(collisions, [], 'place character names outside emblems, inside the chart, and clear of adjacent names');
}

// A curved SVG path's bounding-box centre can be far from its actual hit area.
// Find a point on the wire and send a real pointer event through the chart.
async function pickWire(page, wire, touch) {
    await wire.scrollIntoViewIfNeeded();
    const hit = await wire.evaluate(path => {
        const arc = path.closest('[data-rc="edge"]');
        for (const fraction of [.5, .35, .65, .2, .8]) {
            const at = path.getPointAtLength(path.getTotalLength() * fraction);
            const point = at.matrixTransform(path.getScreenCTM());
            const x = Math.round(point.x), y = Math.round(point.y);
            if (arc && arc.contains(document.elementFromPoint(x, y))) return {x, y};
        }
    });
    assert.ok(hit, 'the directed line should have a usable pointer target');
    if (touch) await page.touchscreen.tap(hit.x, hit.y);
    else await page.mouse.click(hit.x, hit.y);
}

async function checkFollowupType(box) {
    const result = await box.evaluate(root => {
        const nodes = selector => [...root.querySelectorAll(selector)];
        const weights = selector => [...new Set(nodes(selector).map(n => getComputedStyle(n).fontWeight))];
        return {
            regular: weights('.egm-follow-copy, .egm-memory-kind, small, button, summary'),
            bold: weights('.egm-section-title, .egm-follow-stamp'),
            story: nodes('.egm-follow-copy, .egm-follow-foot small').every(n =>
                !getComputedStyle(n).fontFamily.includes('Harbor Sans'))
        };
    });
    assert.deepEqual(result, {regular:['400'], bold:['700'], story:true},
        'open and archived follow-ups share typography and avoid the UI font subset in story text');
}

// Preview populated workspaces using the same popup, graph and tab commands as
// the regression scenarios. No production markup is copied into the fixture.
async function captureDesign(page, check, tap) {
    await seedMemoryCards(page);
    await page.evaluate(async()=>{
        const {g,u,ctx,ui,handlers,prompts}=window.story;
        for (let i=ctx.chat.length;i<=108;i++) ctx.chat.push({
            name:i%2?'沈星':'林舟', is_user:!(i%2), mes:i===108?'那张旧船票现在在哪？':'第'+i+'楼', extra:{}
        });
        const npc='沈星';
        const promise=(id,content,createdAtMsg,triggerLocation,triggerTime='')=>g.addCommitment({
            id,content,createdAtMsg,triggerTime,triggerLocation,knowers:[npc],withNpcs:[u]
        });
        promise('delivery','替林舟把家书送到北岸的灯塔。',105,'北岸渡口','明日黄昏');
        promise('map','比对旧航海图，补齐六月的渡船名册。',89,'雾港档案室');
        g.resolveCommitment('map',{status:'progress',floor:103});
        promise('return','归还借来的铜钥匙。',72,'南渡口');
        g.resolveCommitment('return',{status:'fulfilled',floor:108});
        await g.ingestEvent({event:{id:'lighthouse',messageId:99,participants:[npc]},
            facts:[{id:'lantern_clue',content:'灯塔熄灭的原因已查明，旧电缆进了水。',
                narrative:{key:'灯塔',status:'resolved',importance:3}}],
            epistemicGrants:[{npcId:npc,factId:'lantern_clue',sourceType:'WITNESS'}]});
        await window.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,()=>{},'normal');
        const memory=prompts.get('epistemic_graph_rag');
        if (!memory) throw Error('No writing request to display in log');
        await handlers.get('CHAT_COMPLETION_SETTINGS_READY')({type:'normal',messages:[
            {role:'system',content:memory},{role:'user',content:ctx.chat.at(-1).mes}
        ]});
        ui.refreshMemoryPanel();
    });
    const at=s=>page.locator(s+':visible').first();
    const action=k=>'[data-action="'+k+'"]';
    const go=async k=>tap(at('[data-tab="'+k+'"]'));
    const theme=t=>page.evaluate(name=>{
        const {ctx,ui}=window.story;
        ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme=name;
        ui.refreshMemoryPanel();
    },t);
    const top=()=>page.locator('.egm-body').first().evaluate(el=>el.scrollTo({top:0,behavior:'instant'}));
    const optionalOverlay=async (selector,name)=>{
        if(!await at(selector).isVisible())return;
        await tap(at(selector));
        await check(name);
        await page.keyboard.press('Escape');
    };
    await theme('haro-blue');
    await top();
    await check('memories');
    await theme('paper-light');
    await check('light');
    await theme('haro-blue');
    await optionalOverlay('.egm-choice-trigger[data-choice="memorySort"]','sort');
    await tap(at(action('deleteFact')+'[data-fact-id="ticket"]'));
    await check('confirm');
    await tap(at(action('confirmCancel')));
    await tap(at(action('editFact')+'[data-fact-id="ticket"]'));
    await check('edit');
    await tap(at(action('cancelEditFact')));
    await top();
    const shortcut=at(action('openFollowups'));
    if(await shortcut.isVisible())await tap(shortcut);
    const box=at('[data-wb="npcCommitmentsBox"]');
    if(await box.isVisible()){
        const history=box.locator('.egm-follow-closed');
        if(await history.count())await history.evaluate(e=>e.open=true);
        await box.evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));
        await check('fulfilled');
        await theme('paper-light');
        await check('fulfilled-light');
        await theme('haro-blue');
    }
    if(await at(action('backFromFollowups')).isVisible())await tap(at(action('backFromFollowups')));
    await tap(at(action('selectPersona')));
    await top();
    await check('profile');
    await go('matrix');
    await tap(at(action('setMatrixView')+'[data-matrix-view="table"]'));
    await top();
    await check('matrix');
    await tap(at(action('showRelations')));
    await top();
    await settleChart(page);
    await check('relations');
    await theme('paper-light');
    await settleChart(page);
    await check('relations-light');
    await theme('haro-blue');
    await tap(at('[data-rc="history"]'));
    const floor = at('[data-rc="floor"]');
    await floor.fill('62');
    await floor.blur();
    await top();
    await settleChart(page);
    await check('relations-history');
    await tap(at('[data-rc="latest"]'));
    for(const tab of ['overview','logs','backfill','settings']){
        await go(tab);
        await top();
        await check(tab);
    }
    await theme('paper-light');
    await top();
    await check('settings-light');
    await optionalOverlay('select[data-config-field="realtimeBuildMode"] + .egm-choice-trigger','dropdown');
    await theme('haro-blue');
    await tap(at(action('toggleQuickTheme')));
    await check('themes');
}

async function scenario(browser, width) {
    const touch = width < 720;
    const context = await browser.newContext({
        offline: true, viewport: { width, height: touch && width >= 360 ? 938 : 800 }, hasTouch: touch, isMobile: touch,
        reducedMotion: width === 320 ? 'reduce' : 'no-preference'
    });
    const page = await context.newPage(), errors = [];
    await context.route(/^https?:/, r => { errors.push(r.request().url()); return r.abort(); });
    page.on('pageerror', e => errors.push(e.stack));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('dialog', d => { errors.push('Unexpected native '+d.type()); return d.dismiss(); });
    page.setDefaultTimeout(12000);
    const at = selector => page.locator(selector).first();
    const tap = locator => touch ? locator.tap() : locator.click();
    const click = selector => tap(at(selector + ':visible'));
    const act = name => '[data-action="' + name + '"]';
    const wb = name => '[data-wb="' + name + '"]';
    const state = name => '[data-state="' + name + '"]';
    const tab = name => click('[data-tab="' + name + '"]');
    const graph = state('relationGraph') + ' ';
    const rc = kind => graph + '[data-rc="' + kind + '"]';
    const editor = state('relationEditor') + ' ';
    const snapshot = async name => {
        if (opts.screenshots) await page.screenshot({ path: path.join(opts.screenshots, width + '-' + name + '.png') });
    };
    async function check(name) {
        // Rotating chevrons can extend beyond their final bounds during transitions.
        await page.evaluate(()=>Promise.allSettled(document.getAnimations()
            .filter(a=>a.playState==='running' && a.effect?.getComputedTiming().endTime<=400).map(a=>a.finished)));
        await snapshot(name);
        const labels = await page.locator('#eg-memory-panel').evaluate(el => [
            el.innerText, ...[...el.querySelectorAll('[title],[aria-label]')].flatMap(node =>
                [node.title, node.getAttribute('aria-label')])
        ].join(' '));
        assert.doesNotMatch(labels, /[（(]\s*user\s*[）)]|@user:/i, name + ' has a leaked role identifier');
        const leaking = await page.evaluate(() => {
            const roots = [document.documentElement, document.getElementById('eg-memory-panel'),
                ...document.querySelectorAll('.egm-body,[data-tabpanel],[data-state="relationGraph"],[data-state="relationEditor"],[data-state="commitmentEditor"]')];
            return roots.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
                .map(el => [el.id || el.dataset.tabpanel || el.dataset.state || el.tagName, el.scrollWidth - el.clientWidth]);
        });
        assert.deepEqual(leaking, [], 'Unexpected horizontal overflow at ' + width + 'px on ' + name + ': ' + JSON.stringify(leaking));
    }
    try {
        await page.setContent(shell);
        if (hostCss) await page.addStyleTag({content:hostCss+'\n#extensionsMenu {display:block!important; inset:0 auto auto 0!important}'});
        await page.addStyleTag({ content: css });
        const u = await page.evaluate(bootstrap, { sources: modules, legacyLayout: touch ? 'compact' : 'classic' });
        assert.ok(u);
        await click('#eg-memory-wand-entry');
        const panel=at('#eg-memory-panel');
        await panel.waitFor();
        assert.equal(await panel.getAttribute('data-ui-layout'),null);
        assert.equal(await page.evaluate(()=>Object.hasOwn(story.ctx.extensionSettings['st-epistemic-graph-rag'],'uiLayout')),false);
        // Include hidden trees: the retired controls must not exist even in an unopened dialog.
        for (const scope of ['.egm-header',state('quickThemeMenu'),state('appearanceCard')]) {
            const region=panel.locator(scope);
            assert.equal(await region.count(),1);
            assert.equal(await region.locator('[data-action="setUiLayout"],[data-action="toggleUiLayout"],[data-ui-layout]').count(),0);
            assert.doesNotMatch(await region.textContent(),/界面布局|经典版|清爽版/);
        }
        if (opts['visual-only']) {
            await captureDesign(page, check, tap);
            assert.deepEqual(errors, []);
            console.log('Captured',width,'px with plugin',version);
            return;
        }
        const roster = at(wb('npcPills'));
        const persona = roster.locator(':scope > ' + wb('personaPill') + act('selectPersona') + ':first-child');
        const sections = at(wb('npcWorkspace'));
        assert.equal(await page.locator(wb('personaPill')).count(), 1, 'only one protagonist button');
        assert.equal(await persona.locator('.egm-persona-label').innerText(), '林舟');
        assert.equal(await persona.locator('.egm-pill-count').count(), 1);
        assert.equal(await persona.locator('.egm-pill-count').innerText(), '5');
        assert.equal(await page.locator(wb('personaWorkspace')).count(), 0, 'no separate persona workspace');
        const characters = roster.locator(wb('npcTrack') + ' ' + act('selectNpc'));
        assert.equal(await characters.count(), 8);
        const firstNpc = await characters.first().boundingBox();
        const lead = await persona.boundingBox();
        assert.ok(Math.abs(lead.y - firstNpc.y) < 1 && Math.abs(lead.height - firstNpc.height) < 1,
            'protagonist and NPC buttons share a single row and height');
        const shift = await roster.evaluate(row => {
            const first = row.firstElementChild;
            const track = row.querySelector('[data-wb="npcTrack"]');
            const left = first.getBoundingClientRect().left;
            track.scrollTo({ left: track.scrollWidth, behavior: 'instant' });
            const result = { scrolled: track.scrollLeft, delta: first.getBoundingClientRect().left - left,
                overlap: first.getBoundingClientRect().right - track.getBoundingClientRect().left };
            track.scrollTo({ left: 0, behavior: 'instant' });
            return result;
        });
        if (touch) assert.ok(shift.scrolled > 0, 'the role strip should scroll horizontally on mobile');
        assert.ok(Math.abs(shift.delta) < 1, 'the first button should stay pinned while scrolling');
        assert.ok(shift.overlap <= 0, 'the scrolled roles must not overlap the protagonist');
        await tap(characters.first());
        await verifyMemoryCards(page, check, tap);
        await verifyControls(page, touch, check, tap);
        await tap(persona);
        await at(wb('memoryList')).waitFor();
        assert.match(await at(wb('memoryList')).innerText(), /钟表铺的人动过钟/);
        assert.doesNotMatch(await at(wb('memoryList')).innerText(), /匿名信|@user:/);
        const profileCard = at(wb('npcProfileCard'));
        if (!await profileCard.isVisible()) await click(wb('npcManageBtn'));
        await profileCard.waitFor();
        const relBox = at(wb('npcRelationsList'));
        assert.match(await relBox.innerText(), /单向关系/);
        assert.match(await relBox.innerText(), /信赖/);
        assert.doesNotMatch(await relBox.innerText(), /警惕/);
        await tap(profileCard.locator(act('toggleProfileEdit')));
        await profileCard.locator('[data-profile-field="role"]').fill('渡口代理站长');
        await tap(profileCard.locator(act('saveNpcProfile')));
        await page.waitForFunction(() => story.g.getNpcProfile(story.u).role === '渡口代理站长');
        assert.equal(await profileCard.locator('[data-profile-field="role"]').inputValue(), '渡口代理站长');
        assert.match(await profileCard.locator(wb('profileContinuity')).innerText(), /渡口代理站长/);
        assert.match(await profileCard.locator(wb('profileContinuity')).innerText(), /手改/);
        assert.equal(await profileCard.locator(wb('profileLocks')).isHidden(), true);
        await check('profile');

        await tab('matrix');
        await click(act('showRelations'));
        const pair = (a, b) => '[data-from="' + a + '"][data-to="' + b + '"]';
        const record = (a, b) => at(graph + '.egm-rc-record' + pair(a, b));
        const person = name => rc('person') + '[data-id="' + name + '"]';
        const arc = (a,b) => at(graph + '.egm-rc-arc' + pair(a,b));
        const pick = id => pickEmblem(page, at(person(id)), touch);
        const lit = async (ids, pairs) => {
            const selected = await page.locator(graph + '.egm-rc-node.is-lit')
                .evaluateAll(nodes => nodes.map(n => n.dataset.id));
            assert.deepEqual(selected.sort(), ids.sort(), 'highlight the two people whose opinions are being compared');
            const edges = await page.locator(graph + '.egm-rc-arc.is-lit')
                .evaluateAll(nodes => nodes.map(n => [n.dataset.from, n.dataset.to]));
            assert.deepEqual(edges.sort(), pairs.sort(), 'only highlight actual directions between the selected people');
        };
        const runningEffects = () => at(graph.trim()).evaluate(root => root.getAnimations({subtree:true})
            .filter(a => a.playState==='running' && a.effect?.getTiming().iterations===Infinity).length);
        await record('沈星', u).waitFor();
        await verifyStarLabels(page);
        assert.equal(await at(person(u) + ' .egm-rc-name').textContent(), '林舟');
        assert.equal(await at(person(u)).getAttribute('aria-label'), '林舟');
        assert.equal(await page.locator(graph + '.egm-rc-node').count(), 6);
        assert.equal(await page.locator(graph + '.egm-rc-arc').count(), 8);
        await lit(['沈星',u], [['沈星',u], [u,'沈星']]);
        assert.match(await record('沈星', u).innerText(), /封存的名册/);
        assert.match(await record(u,'沈星').innerText(), /信交给沈星/);
        assert.equal(await arc('沈星',u).locator('.egm-rc-callout').textContent(), '警惕');
        assert.equal(await arc(u,'沈星').locator('.egm-rc-callout').textContent(), '信赖');
        assert.notEqual(await arc('沈星',u).locator('.egm-rc-wire').getAttribute('d'),
            await arc(u,'沈星').locator('.egm-rc-wire').getAttribute('d'));
        for (const [from,to] of [['沈星',u],[u,'沈星']]) {
            const mark = await at(person(from)).getAttribute('data-star');
            assert.ok(mark);
            assert.equal(await arc(from,to).getAttribute('data-star'), mark);
            assert.equal(await record(from,to).locator('.egm-rc-medal').getAttribute('data-star'), mark,
                'each direction uses its source character’s emblem');
        }
        assert.equal(await arc('唐筝','沈星').count(), 0, 'never imply a reverse relationship');
        await check('relations');
        const more=at(graph+'button.egm-rc-more');
        assert.equal(await more.getAttribute('aria-expanded'),'false');
        await tap(more);
        assert.equal(await more.getAttribute('aria-expanded'),'true');
        assert.match(await record('沈星','唐筝').innerText(), /熟识/);
        assert.ok(await at(graph.trim()).evaluate(root => {
            const nodes = root.querySelectorAll('.egm-rc-stars,.egm-rc-node,.egm-rc-arc,.egm-rc-record');
            window.story.ui.refreshMemoryPanel();
            return [...nodes].every(node => node.isConnected && root.contains(node));
        }), 'an unchanged background refresh preserves chart nodes, arrows and the expanded inspector');
        assert.equal(await more.getAttribute('aria-expanded'),'true');
        await tap(more);
        const labelColor = () => at(person(u) + ' .egm-rc-name').evaluate(n => getComputedStyle(n).fill);
        const selectTheme = async name => {
            await click('.egm-header ' + act('toggleQuickTheme'));
            await click(state('quickThemeMenu') + ' ' + act('setUiTheme') + '[data-ui-theme="' + name + '"]');
            await settleChart(page);
        };
        const darkInk = await labelColor();
        await selectTheme('paper-light');
        assert.notEqual(await labelColor(), darkInk, 'labels must adapt to light paper');
        await check('relations-light');
        await selectTheme('auto');
        await pick('陆离');
        await lit(['陆离',u], [['陆离',u]]);
        assert.match(await record('陆离', u).innerText(), /感激/);
        await at(person('乔雨')).press('Enter');
        await lit(['乔雨',u], [['乔雨',u]]);
        await at(person('程雪')).press('Space');
        await lit(['乔雨','程雪'], [['乔雨','程雪']]);
        await settleChart(page);
        await pickWire(page, arc('沈星','唐筝').locator('.egm-rc-wire'), touch);
        await lit(['沈星','唐筝'], [['沈星','唐筝']]);
        assert.match(await record('沈星','唐筝').innerText(), /核对航线/);
        await click(person('叶安'));
        assert.match(await record('叶安','白芷').innerText(), /依赖/);
        assert.equal(await page.locator(graph + '.egm-rc-arc.is-lit').count(), 0, 'detached pair has no main-chart edge');
        await pick('沈星');
        assert.match(await record('沈星', u).innerText(), /警惕/);
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        assert.equal(await at(rc('motion')).getAttribute('aria-pressed'), String(width !== 320));
        await settleChart(page);
        assert.equal((await runningEffects())>0,width!==320,'follow the system motion preference on first open');
        await click(rc('motion'));
        assert.equal(await at(rc('motion')).getAttribute('aria-pressed'), String(width === 320));
        assert.equal((await runningEffects())>0,width===320,'explicit play/pause controls chart effects');
        await click(rc('motion'));
        assert.equal((await runningEffects())>0,width!==320,'restoring the original state restores chart motion');

        const edit = (a, b) => click(rc('edit') + pair(a, b));
        const field = key => at(editor + '[data-rel-field="' + key + '"]');
        const save = async stance => {
            await field('stance').fill(stance);
            await click(editor + act('saveNpcRelation'));
            await at(state('relationEditor')).waitFor({ state: 'hidden' });
        };
        await click(rc('add'));
        assert.match(await at(editor + '[data-rel="title"]').innerText(), /^沈星 → /);
        const candidates = await field('target').locator('option').evaluateAll(opts => opts.map(o => o.value));
        assert.ok(candidates.includes('陆离') && ![u, '沈星', '唐筝'].some(id => candidates.includes(id)),
            'do not offer the source or its existing outgoing relationships as new targets');
        await click(editor + act('cancelRelation'));
        assert.equal(await arc('沈星','陆离').count(), 0);
        await edit('沈星', u);
        assert.equal(await field('stance').inputValue(), '警惕');
        assert.equal(await at(editor + '[data-rel="title"]').innerText(), '沈星 → 林舟');
        assert.equal(await field('target').locator('option:checked').textContent(), '林舟');
        await check('editor');
        await save('试探');
        assert.match(await record('沈星', u).innerText(), /试探/);
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        await click(rc('profile') + '[data-id="沈星"]');
        const roleCard = at(wb('npcRelationsList'));
        await roleCard.waitFor();
        assert.match(await roleCard.innerText(), /试探/);
        await tap(roleCard.locator(act('editRelation') + '[data-target="' + u + '"]'));
        assert.equal(await field('stance').inputValue(), '试探');
        await field('note').fill('<b data-literal>原文</b>' + '长'.repeat(80));
        await save('保持距离');
        assert.match(await roleCard.innerText(), /保持距离/);
        await tab('matrix');
        if (!await at(rc('person')).isVisible()) await click(act('showRelations'));
        await pick('沈星');
        assert.match(await record('沈星', u).innerText(), /保持距离/);
        assert.match(await record('沈星', u).textContent(), /<b data-literal>/);
        assert.equal(await page.locator('[data-literal]').count(), 0);
        await check('literal');

        await click(rc('history'));
        await at(rc('floor')).fill('68');
        await at(rc('floor')).blur();
        await at(rc('latest')).waitFor();
        assert.match(await record('沈星', u).innerText(), /好奇/);
        assert.equal(await arc('沈星',u).locator('.egm-rc-callout').textContent(),'好奇');
        assert.equal(await at(rc('slider')).inputValue(), '68');
        assert.equal(await arc('乔雨','程雪').count(), 0, 'no future relationship during replay');
        assert.equal(await page.locator(rc('edit') + ':visible:enabled').count(), 0);
        assert.equal(await page.locator(rc('add') + ':visible:enabled').count(), 0);
        assert.match(await at(graph + '.egm-rc-side').innerText(), /只读/);
        await check('as-of');
        await click(rc('latest'));
        await arc('乔雨','程雪').waitFor();
        assert.match(await record('沈星', u).innerText(), /保持距离/);
        await edit('沈星', u);
        await click(editor + act('deleteNpcRelation'));
        await at(state('relationEditor')).waitFor({ state: 'hidden' });
        assert.doesNotMatch(await record('沈星', u).innerText(), /保持距离/);
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        await lit(['沈星',u], [[u,'沈星']]);

        // A single new link must bring the entire detached pair into view.
        const connected = id => page.locator(graph + 'svg [data-rc="person"][data-id="' + id + '"]');
        await at(person('叶安')).waitFor();
        assert.equal(await connected('叶安').count(), 0);
        assert.equal(await connected('白芷').count(), 0);
        await tab('memories');
        await tap(persona);
        if (!await profileCard.isVisible()) await click(wb('npcManageBtn'));
        await profileCard.waitFor();
        assert.equal(await profileCard.locator('[data-profile-field="role"]').inputValue(), '渡口代理站长');
        // A seventh available target upgrades this field to a searchable sheet.
        await page.evaluate(()=>{ story.g.registerNpc('海音'); story.ui.refreshMemoryPanel(); });
        await click(wb('npcRelationsList') + ' ' + act('addRelation'));
        await click(editor+'.egm-choice-trigger[data-choice="target"]');
        const searchBox = at('.egm-choice-search');
        // A host skin can style dialog inputs even when the plugin supplies
        // a frame around the icon and text. Only that outer frame should show.
        const skin = await page.addStyleTag({content:`
            dialog input[role="combobox"] {
                border:1px solid red !important; background:white !important;
                box-shadow:inset 0 0 0 1px red !important;
            }
            dialog input[role="combobox"]:focus-visible {outline:2px solid red !important}
        `});
        const searchFrame = () => searchBox.evaluate(input => {
            const inner = getComputedStyle(input), outer = getComputedStyle(input.parentElement);
            return {
                inner: [inner.borderWidth, inner.outlineStyle, inner.boxShadow, inner.backgroundColor],
                width: outer.borderWidth, color: outer.borderColor
            };
        });
        const idleFrame = await searchFrame();
        await searchBox.fill('叶安');
        const focusedFrame = await searchFrame();
        await skin.evaluate(el => el.remove());
        for (const frame of [idleFrame, focusedFrame]) {
            assert.deepEqual(frame.inner, ['0px','none','none','rgba(0, 0, 0, 0)']);
            assert.equal(frame.width, '1px');
        }
        assert.notEqual(focusedFrame.color, idleFrame.color, 'focus remains visible on the outer search field');
        assert.equal(await page.locator('.egm-choice-menu [role="option"]').count(),1);
        await check('search-choice');
        await click('.egm-choice-menu [role="option"][data-value="叶安"]');
        assert.equal(await field('target').inputValue(),'叶安');
        await save('认识');
        assert.match(await at(wb('npcRelationsList')).innerText(), /认识/);
        await click(wb('npcRelationsList') + ' ' + act('openRoleChart'));
        await connected('叶安').waitFor();
        await connected('白芷').waitFor();

        // The complete name remains searchable and readable even with
        // a shortened caption under a densely spaced emblem.
        const fullName = '北岸灯塔值守员·海音';
        await page.evaluate(name => {
            const {g, ui, u} = story;
            g.registerNpc('海音', name);
            g.updateNpcRelation('海音', u, {stance:'尊重'}, {floor:80});
            ui.refreshMemoryPanel();
        }, fullName);
        await click(rc('search'));
        await at(rc('query')).fill('北岸灯塔');
        await click(rc('locate') + '[data-id="海音"]');
        await connected('海音').waitFor();
        assert.ok((await connected('海音').getAttribute('aria-label')).includes(fullName));
        assert.ok((await at(graph + '.egm-rc-side').innerText()).includes(fullName));
        await verifyStarLabels(page);
        const emblems = await page.locator(graph+'.egm-rc-node').evaluateAll(nodes=>nodes.map(el=>el.dataset.star));
        assert.equal(new Set(emblems).size,emblems.length,'distinct badges on the active page');
        await check('relations-long-name');

        await click(act('showKnowledge'));
        assert.equal(await runningEffects(),0,'hidden charts do not continue animating');
        await click(act('setMatrixView') + '[data-matrix-view="table"]');
        assert.equal(await at('.egm-matrix-table th:nth-child(2)').textContent(), '林舟');
        assert.equal(await at('.egm-matrix-table th:nth-child(3)').textContent(), '沈星');
        if (touch) {
            const hbar=at('[data-scroll-for="matrix"][aria-orientation="horizontal"]');
            await hbar.press('End');
            assert.equal(await hbar.getAttribute('aria-valuenow'),'100');
            await hbar.press('Home');
            assert.equal(await hbar.getAttribute('aria-valuenow'),'0');
        }
        const rewind=at('[data-mx="slider"]');
        await rewind.press('ArrowLeft');
        await at(act('matrixLatest')).waitFor();
        assert.equal(await rewind.inputValue(),'80');
        assert.equal(await at('[data-mx="asOf"]').inputValue(),'80');
        await check('rewind');
        const proof=at('[data-state="matrixDetail"]');
        await click(act('matrixFactInfo'));
        assert.match(await proof.innerText(),/事实详情/);
        assert.equal(await proof.locator(act('openMatrixGrant')).count(),0);
        assert.equal(await proof.locator(act('toggleNarratorBackground')).count(),0);
        await click(act('closeMatrixDetail'));
        assert.equal(await rewind.getAttribute('aria-valuetext'),'第 80 楼');
        await click(act('matrixLatest'));
        assert.equal(await rewind.inputValue(),'81');
        const byPersona = '[data-npc-id="' + u + '"]';
        assert.ok(await page.locator(act('matrixCell') + byPersona).count() > 0, 'protagonist matrix cells are editable');
        await check('matrix');
        await click(act('matrixFactInfo'));
        assert.ok(await proof.locator(act('openMatrixGrant')).isVisible());
        await check('fact-detail');
        await click(act('closeMatrixDetail'));
        await click(act('showRelations'));
        await pick('沈星');
        await edit(u, '沈星');
        await field('note').fill('这段草稿只属于林舟');
        const changePersona = (name, avatar, description) => page.evaluate(({ name, avatar, description }) => {
            const { ctx, ui, g } = window.story;
            ctx.name1 = name;
            ctx.user_avatar = avatar;
            ctx.powerUserSettings.persona_description = description;
            ui.refreshMemoryPanel();
            return g.activePersonaId;
        }, { name, avatar, description });
        // A Persona can change in the same chat and while a draft is on screen.
        const second = await changePersona('顾宁', 'gn.png', '来访的旅人。');
        assert.ok(second && second !== u);
        await at(state('relationEditor')).waitFor({ state: 'hidden' });
        assert.equal(await field('note').inputValue(), '');
        assert.match(await at(graph.trim()).textContent(), /顾宁/);
        assert.doesNotMatch(await at(graph.trim()).textContent(), /林舟|信赖|@user:/);
        assert.doesNotMatch(await at(wb('npcWorkspace')).textContent(), /林舟|旧船票|钟表铺/);
        const homonym = await changePersona('林舟', 'guest.png', '同名旅人。');
        assert.ok(homonym && homonym !== u && homonym !== second);
        assert.doesNotMatch(await at(graph.trim()).textContent(), /信赖|旧船票|钟表铺/);
        assert.equal(await changePersona('林舟', 'lz.png', '来雾港寻找失踪哥哥的旅人，自称小林。'), u);
        await pick('沈星');
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        await edit(u, '沈星');
        assert.doesNotMatch(await field('note').inputValue(), /草稿/);
        await field('note').fill('旧聊天的草稿');
        await page.evaluate(async () => {
            const { ctx, handlers, ui } = window.story;
            Object.assign(ctx, { chatId: '另一段故事', name1: '萧南', user_avatar: 'xn.png', chat: [], chatMetadata: {} });
            ctx.powerUserSettings.persona_description = '初到山城。';
            await handlers.get('CHAT_CHANGED')();
            ui.refreshMemoryPanel();
        });
        await at(state('relationEditor')).waitFor({ state: 'hidden' });
        assert.doesNotMatch(await at(graph.trim()).textContent(), /保持距离|沈星|林舟/);
        await tab('memories');
        assert.equal(await persona.locator('.egm-persona-label').innerText(), '萧南');
        assert.equal(await characters.count(), 0);
        assert.ok(await sections.isVisible(), 'open the protagonist by default when no NPCs exist');
        await tap(persona);
        assert.doesNotMatch(await sections.textContent(), /林舟|暗号|旧船票|沈星|钟表铺/);
        await check('new-chat');

        // Group duplicate labels only in the picker. Each choice still writes its own ID.
        const self = await page.evaluate(() => {
            const { g, ui } = window.story;
            g.registerNpc('同行者');
            g.registerNpc('萧南#npc', '萧南');
            ui.refreshMemoryPanel();
            return g.activePersonaId;
        });
        await click(act('selectNpc') + '[data-npc-id="同行者"]');
        if (!await roleCard.isVisible()) await click(wb('npcManageBtn'));
        await tap(roleCard.locator(act('addRelation')));
        const targets = await field('target').locator('option').evaluateAll(opts =>
            opts.map(o => [o.parentNode.label, o.textContent, o.value]));
        assert.deepEqual(targets,[['主角','萧南',self],['其他角色','萧南','萧南#npc']]);
        // A string selector also matches the first same-name label. Choose by stable value.
        await click(editor+'.egm-choice-trigger[data-choice="target"]');
        const groupedTargets=await page.locator('.egm-choice-menu [role="option"]').evaluateAll(nodes=>
            nodes.map(el=>[el.getAttribute('aria-label'),el.dataset.value]));
        assert.deepEqual(groupedTargets,[['主角 · 萧南',self],['其他角色 · 萧南','萧南#npc']]);
        await click('.egm-choice-menu [role="option"][data-value="萧南#npc"]');
        assert.equal(await field('target').inputValue(), '萧南#npc');
        await save('同事');
        const saved = await page.evaluate(() => window.story.g.getNpcRelations('同行者').map(r => r.target));
        assert.deepEqual(saved,['萧南#npc']);
        await tap(roleCard.locator(act('addRelation')));
        assert.equal(await field('target').inputValue(),self);
        await save('好友');
        assert.deepEqual(await page.evaluate(() => window.story.g.getNpcRelations('同行者').map(r => [r.target,r.stance])),
            [['萧南#npc','同事'],[self,'好友']]);
        // Reuse the fixture to check the 1.8 editor at every width. The other
        // party in an agreement does not automatically learn a private change.
        await page.evaluate(() => {
            const {g,ui,ctx} = window.story;
            ctx.chat=Array.from({length:109},(_,i)=>({
                name:i%2?'同行者':'萧南', is_user:!(i%2), mes:'北岸来信 '+i, extra:{}
            }));
            g.addCommitment({id:'tea',content:'归还借来的钥匙。',knowers:[g.activePersonaId,'同行者'],
                withNpcs:[g.activePersonaId],createdAtMsg:72,triggerTime:'明天早上',triggerLocation:'南渡口'});
            ui.refreshMemoryPanel();
        });
        const ledger = wb('npcCommitmentsList') + ' ';
        const reminder = kind=>ledger + act(kind) + '[data-cmt-id="tea"]';
        await click(reminder('editCommitment'));
        const editField = name=>at('[data-cmt-field="' + name + '"]');
        assert.equal(await editField('content').evaluate(el => getComputedStyle(el).fontFamily),
            await at(ledger+'.egm-follow-copy').evaluate(el => getComputedStyle(el).fontFamily));
        await editField('triggerTime').fill('后天傍晚');
        await editField('triggerItems').fill('铜钥匙、信封');
        await click(state('commitmentEditor')+' .egm-choice-trigger[data-choice="status"]');
        await click('.egm-choice-menu [role="option"][data-value="partial"]');
        assert.equal(await editField('status').inputValue(),'partial');
        await check('commitment-editor');
        await click(act('saveCommitment'));
        await at(state('commitmentEditor')).waitFor({state:'hidden'});
        assert.match(await at(ledger.trim()).innerText(),/部分履行/);
        assert.match(await at(ledger.trim()).innerText(),/后天傍晚/);
        await check('commitments');
        // Observe the asynchronously inserted seal at mutation time. Counting
        // distinct animations also detects replay while switching themes below.
        await at(ledger.trim()).evaluate(list=>{
            const seals = new Set();
            const observer = new MutationObserver(()=>{
                for(const a of list.getAnimations({subtree:true})) if(a.id==='egm-stamp-in') seals.add(a);
            });
            observer.observe(list,{subtree:true, childList:true, attributes:true, attributeFilter:['open']});
            window.story.stopStampCheck=()=>{ observer.disconnect(); return seals.size; };
        });
        await click(reminder('resolveCommitment'));
        assert.equal(await at(ledger+'details').evaluate(d=>d.open),true);
        assert.equal(await at(ledger+'.egm-follow-stamp').innerText(),'已兑现');
        await page.evaluate(async () => {
            const {g,ui}=window.story;
            g.addCommitment({id:'letter',content:'替萧南把家书送到北岸的灯塔。',knowers:['同行者'],
                withNpcs:[g.activePersonaId],createdAtMsg:105,triggerTime:'明日黄昏',triggerLocation:'北岸'});
            const map = g.addCommitment({id:'map',content:'雨停后，把渡口的新航线标在海图上。',knowers:['同行者'],createdAtMsg:89});
            g.resolveCommitment(map.id,{status:'progress',floor:103});
            await g.ingestEvent({event:{id:'e99',messageId:99,participants:['同行者']},
                facts:[{id:'lighthouse',content:'看守人找到了灯塔熄灭的原因，旧电缆进了水。',
                    narrative:{key:'灯塔',status:'resolved',importance:3}}],
                epistemicGrants:[{npcId:'同行者',factId:'lighthouse',sourceType:'WITNESS'}]});
            ui.refreshMemoryPanel();
        });
        const themes=await page.locator('[data-state="quickThemeMenu"] [data-ui-theme]')
            .evaluateAll(nodes=>nodes.map(e=>e.dataset.uiTheme));
        for (const theme of [...themes,'auto']) {
            const result=await page.evaluate(theme=>{
                const {ui,ctx}=window.story;
                ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme=theme;
                ui.refreshMemoryPanel();
                const box=document.querySelector('[data-wb="npcCommitmentsBox"]');
                box.scrollIntoView({block:'start',behavior:'instant'});
                const stamps=[...box.querySelectorAll('.egm-follow-stamp')];
                return {
                    labels:stamps.map(el=>el.textContent),
                    overflow:[...box.querySelectorAll('.egm-follow-entry,.egm-follow-head,.egm-follow-foot')]
                        .filter(el=>el.scrollWidth>el.clientWidth+2).map(el=>el.className),
                    ok:stamps.every(el=>{
                        const card=el.closest('.egm-follow-entry');
                        const r=el.getBoundingClientRect(), b=card.getBoundingClientRect();
                        const text=card.querySelector('.egm-follow-copy').getBoundingClientRect();
                        const meta=card.querySelector('.egm-follow-meta').getBoundingClientRect();
                        return r.width>0 && r.right<=b.right && r.top>=b.top &&
                            r.left>=meta.right && r.bottom<=text.top && getComputedStyle(el).transform!=='none';
                    })
                };
            },theme);
            assert.deepEqual(result.labels,['已兑现','已揭晓']);
            await checkFollowupType(at(wb('npcCommitmentsBox')));
            assert.deepEqual(result.overflow,[],theme);
            assert.ok(result.ok,theme+' stamps must stay inside their cards and clear of text');
            if(theme==='paper-light') await check('fulfilled-light');
        }
        await check('fulfilled');
        assert.equal(await page.evaluate(()=>story.stopStampCheck()),width===320?0:1,
            'only manual completion should animate a seal, and only with motion enabled');
        await click(reminder('resolveCommitment'));
        assert.equal(await page.locator(ledger+'[data-follow-status="fulfilled"]').count(),0);
        await tap(persona);
        assert.doesNotMatch(await sections.innerText(),/后天傍晚|特殊认知/);
        assert.match(await sections.innerText(),/明天早上/);
        await click('.egm-close');
        await at('#eg-memory-panel').waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        console.log('PASS', width, 'persona, directional edits, history, knowledge, commitments, isolation, memory order and themed borders');
    } catch (error) {
        console.error('FAIL at', width, errors);
        await snapshot('failed');
        throw error;
    } finally {
        await context.close();
    }
}

// A folded trace must expand to the same request after a passive refresh,
// and repeated opening should never append duplicate logs.
async function verifyFoldedLogs(page, tap) {
    const first = await page.evaluate(async () => {
        const {ctx, prompts, handlers} = window.story;
        const requests = [];
        for (const topic of ['旧船票','匿名信']) {
            const mes = '沈星，' + topic + '在哪里？';
            ctx.chat.push({is_user:true,name:'林舟',mes,extra:{}});
            await window.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,()=>{},'normal');
            const content = prompts.get('epistemic_graph_rag');
            if (!content) throw Error('Missing request for ' + topic);
            requests.push(content);
            await handlers.get('CHAT_COMPLETION_SETTINGS_READY')({type:'normal',messages:[
                {role:'system',content},{role:'user',content:mes}
            ]});
            ctx.chat.push({is_user:false,name:'沈星',mes:'我去查查。',extra:{}});
        }
        return requests[0];
    });
    await tap(page.locator('[data-tab="logs"]'));
    const details = page.locator('.egm-log-details').nth(1);
    const body = details.locator('.egm-log-body');
    assert.equal(await body.count(),0);
    await page.evaluate(()=>story.ui.refreshMemoryPanel());
    const header = details.locator(':scope > summary');
    await tap(header);
    await body.waitFor();
    assert.equal(await body.locator('[data-stage="budget"]').count(),0);
    assert.match(await body.locator('[data-stage="final"] summary').textContent(),/预算与最终请求一致/);
    const final = body.locator('[data-stage="final"] .egm-log-prompt-pre');
    assert.equal(await final.textContent(),first);
    const score = body.locator('details.egm-log-score').first();
    const breakdown = score.locator('.egm-log-breakdown');
    assert.equal(await breakdown.isVisible(),false);
    await tap(score.locator('summary'));
    assert.ok(await breakdown.isVisible());
    await page.evaluate(()=>story.ui.refreshMemoryPanel());
    assert.ok(await breakdown.isVisible(),'a refresh preserves the expanded score');
    await tap(score.locator('summary'));
    await tap(header);
    await tap(header);
    assert.equal(await body.count(),1);
    assert.equal(await final.textContent(),first);
    await page.evaluate(()=>story.ui.refreshMemoryPanel());
    assert.equal(await body.count(),1);
    assert.equal(await final.textContent(),first);
}

async function logScenario(browser) {
    const page = await browser.newPage({offline:true, viewport:{width:390,height:850}, isMobile:true, hasTouch:true});
    const errors = [];
    page.on('pageerror', e => errors.push(e.stack));
    page.setDefaultTimeout(5000);
    try {
        await page.setContent(shell);
        if (hostCss) await page.addStyleTag({content:hostCss+'\n#extensionsMenu {display:block!important; inset:0 auto auto 0!important}'});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap,{sources:modules});
        await page.locator('#eg-memory-wand-entry').tap();
        await seedMemoryCards(page);
        await verifyFoldedLogs(page, locator => locator.tap());
        assert.deepEqual(errors,[]);
        console.log('PASS folded traces match the final request on first open and refresh');
        await page.evaluate(()=>{
            Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
                writeText:async text=>{window.copiedGeneration=text;}
            }});
            story.handlers.get('GENERATION_STOPPED')();
        });
        const stopped=page.locator('.egm-log-recall').first();
        const trace=stopped.locator('[data-stage="diagnostic"]');
        assert.match(await stopped.innerText(),/酒馆停止事件/);
        assert.match(await trace.innerText(),/生成诊断/);
        await trace.locator('summary').tap();
        await trace.locator('[data-action="copyApiDiagnostic"]').tap();
        const copied=await page.evaluate(()=>window.copiedGeneration);
        assert.match(copied,/酒馆停止事件 · 校验后等待/);
        assert.match(copied,/记忆检索 .*秒/);
        assert.doesNotMatch(copied,/沈星|匿名信|旧船票/);
        assert.equal(await stopped.evaluate(el=>el.scrollWidth>el.clientWidth+1),false);
        console.log('PASS mobile generation diagnostics, source, timing and copy without chat content');
        const grade=page.locator('.egm-logs-grading > summary');
        await grade.tap();
        await page.locator('[data-log-filter="unrated"]').tap();
        await page.locator('[data-fold="recallPlayground"] > summary').tap();
        assert.equal(await page.locator('[data-action="judgePendingLogs"]').isVisible(),false);
        assert.equal(await grade.textContent(),'未评分');
        await page.locator('[data-fold="recallPlayground"] > summary').tap();
        await page.locator('[data-log-filter="all"]').tap();
        assert.equal(await grade.textContent(),'AI 评分');
        const more=page.locator('[data-action="toggleLogMore"]');
        await more.tap();
        assert.equal(await more.getAttribute('aria-expanded'),'true');
        await page.locator('[data-action="refreshLogs"]').tap();
        assert.equal(await more.getAttribute('aria-expanded'),'false');
        assert.equal(await page.locator('[data-state="logMoreMenu"]').isVisible(),false);

        await page.locator('[data-tab="backfill"]').tap();
        const rules=page.locator('[data-tabpanel="backfill"] [data-fold="extractRules"]');
        await rules.locator('> summary').tap();
        await rules.locator('[data-config-field="includeTags"]').waitFor();
        assert.equal(await rules.evaluate(el=>el.open),true);
        const batchFold=page.locator('[data-tabpanel="backfill"] [data-fold="backfillBatch"]');
        await batchFold.locator('> summary').tap();
        await batchFold.locator('[data-config-field="skipRefusedSources"]').waitFor();
        console.log('PASS log menu disclosure and backfill extraction/fault-tolerance controls');
        await page.locator('[data-tab="memories"]').tap();
        await page.locator('[data-action="selectNpc"][data-npc-id="沈星"]').tap();
        const list=page.locator('[data-wb="memoryList"]');
        await list.evaluate(el=>{
            window.cardUpdates=0;
            window.cardObserver=new MutationObserver(records=>window.cardUpdates+=records.length);
            window.cardObserver.observe(el,{childList:true});
        });
        await page.locator('[data-action="selectNpc"][data-npc-id="陆离"]').tap();
        assert.match(await list.innerText(),/指针/);
        assert.equal(await page.evaluate(()=>{
            window.cardObserver.disconnect();
            return window.cardUpdates;
        }),1,'switching to an unrelated set of cards updates the list once');

        await page.evaluate(()=>{
            const {g,u,ui}=story;
            for (const id of ['巡查员00','巡查员02']) {
                g.registerNpc(id);
                g.updateNpcRelation(id,u,{stance:'观察'},{floor:60});
            }
            ui.refreshMemoryPanel();
        });
        await page.locator('[data-tab="matrix"]').tap();
        await page.locator('[data-action="showRelations"]').tap();
        for (const id of ['巡查员00','巡查员02']) {
            const person=page.locator('.egm-rc-node[data-id="'+id+'"]');
            assert.equal(await person.getAttribute('aria-label'),id);
            assert.ok((await person.locator('.egm-rc-name').textContent()).endsWith(id.slice(-2)));
        }
        await verifyStarLabels(page);
        assert.deepEqual(errors,[]);
        console.log('PASS batched role changes and distinct chart captions with a shared prefix');
    } finally { await page.close(); }
}

// Share the exact host and package fixture with the motion regression suite.
module.exports = { shell, css, hostCss, modules, bootstrap, seedMemoryCards, opts, version };
if (require.main === module) (async () => {
    if (opts.screenshots) fs.mkdirSync(opts.screenshots, { recursive: true });
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        if (!opts['visual-only']) await logScenario(browser);
        for (const width of opts.widths.split(',').map(Number)) await scenario(browser, width);
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
