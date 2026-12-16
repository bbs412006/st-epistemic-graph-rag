// Offline browser integration. Run node test/browser_170.cjs [--screenshots PATH]
// [--root PATH] [--widths 320,390,1024]. Requires Playwright and Chromium.
// Host chrome and event hooks are local fixtures. The extension, graph, actions,
// relation diagram, popup contents and styles are loaded from the actual package.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { values: opts } = require('node:util').parseArgs({ options: {
    root: { type: 'string', default: path.resolve(__dirname, '..') },
    screenshots: { type: 'string' }, widths: { type: 'string', default: '320,390,1024' }
} });

const read = file => fs.readFileSync(path.join(opts.root, file), 'utf8');
const modules = Object.fromEntries(fs.readdirSync(opts.root)
    .filter(file => file.endsWith('.js')).map(file => [file, read(file)]));
const css = read('style.css').replace(/@import\s+(?:url\()?["']?(?:\.\/)?relation_chart\.css["']?\)?\s*;/g,
    () => read('relation_chart.css'));
const shell = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{margin:0;color:#f1f5ff;background:#0d1019;font:15px/1.4 system-ui,sans-serif}' +
    'button,input,textarea,select{font:inherit;color:inherit}' +
    'body:has(dialog[open]) #extensionsMenu{visibility:hidden}' +
    '.popup{box-sizing:border-box;color:inherit;background:#191f2d;border:1px solid #374151}' +
    '.menu_button,.text_pole{border:1px solid #71819660;border-radius:6px;background:#64748b20;padding:6px}' +
    '.text_pole{box-sizing:border-box;width:100%}</style><body>' +
    '<div id="extensionsMenu"></div><div id="extensions_settings2" hidden></div></body></html>';

async function bootstrap({ sources, layout }) {
    const store = new Map(), handlers = new Map();
    Object.defineProperty(window, 'indexedDB', { value: undefined });
    Object.defineProperty(window, 'localStorage', { value: {
        getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value),
        removeItem: key => store.delete(key)
    } });
    const extension_settings = { 'st-epistemic-graph-rag': {
        enabled: true, speakerMode: 'manual', activeSpeaker: '沈星', uiLayout: layout,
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
        show() { this.dlg.showModal(); this.opts.onOpen?.(); }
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
        Popup, POPUP_TYPE: { DISPLAY: 'display' }, extension_settings, getContext: () => ctx,
        user_avatar: ctx.user_avatar, event_types: new Proxy({}, { get: (_, key) => key }),
        eventSource: { on: (key, fn) => handlers.set(key, fn), makeLast() {} },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt() {},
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
        [77, '乔雨', [{ id: 'pier', content: '乔雨约林舟明早在渡口见面。' }]],
        [79, '陆离', [{ id: 'clock', content: '陆离把指针拨到了九点。' }]],
        [81, '沈星', [{ id: 'letter', content: '沈星把匿名信藏在夹层。', isSecret: true },
            { id: 'ship', content: '末班船驶离渡口。' }]]
    ]) {
        await g.ingestEvent({ event: { id: 'scene' + floor, messageId: floor, participants: [speaker] }, facts,
            epistemicGrants: facts.map(f => ({ npcId: speaker, factId: f.id, sourceType: 'ACTOR' })) });
    }
    g.grantManualKnowledge('唐筝', 'clock', { sourceType: 'WITNESS', learnedAtMsg: 79 });
    g.grantPersonaKnowledge(u, 'pier', { sourceType: 'ACTOR', learnedAtMsg: 77 });
    g.grantPersonaKnowledge(u, 'clock', { sourceType: 'HEARSAY', sourceNpc: '唐筝',
        learnedAtMsg: 81, distortedContent: '听说钟表铺的人动过钟。' });
    g.grantPersonaKnowledge(u, 'ship', { sourceType: 'WITNESS', learnedAtMsg: 81 });
    g.addCommitment({ content: '明早带上旧船票。', createdAtMsg: 77, knowers: [u, '乔雨'], withNpcs: [u, '乔雨'] });
    g.addCommitment({ content: '私下查阅封存的名册。', createdAtMsg: 79, knowers: ['沈星'], withNpcs: [u] });
    window.story = { g, u, ui, ctx, handlers };
    return u;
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
    page.on('dialog', d => d.accept());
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
        const leaking = await page.evaluate(() => {
            const roots = [document.documentElement, document.getElementById('eg-memory-panel'),
                ...document.querySelectorAll('.egm-body,[data-tabpanel],[data-state="relationGraph"],[data-state="relationEditor"]')];
            return roots.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
                .map(el => [el.id || el.dataset.tabpanel || el.dataset.state || el.tagName, el.scrollWidth - el.clientWidth]);
        });
        assert.deepEqual(leaking, [], 'Unexpected horizontal overflow at ' + width + 'px on ' + name + ': ' + JSON.stringify(leaking));
        await snapshot(name);
    }
    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        const u = await page.evaluate(bootstrap, { sources: modules, layout: touch ? 'compact' : 'classic' });
        assert.ok(u);
        await click('#eg-memory-wand-entry');
        const persona = at(wb('personaPill'));
        assert.match(await persona.innerText(), /林舟（user）/);
        assert.equal(await page.locator(wb('npcPills') + ' ' + act('selectNpc')).count(), 8);
        assert.ok((await persona.boundingBox()).y < (await at(wb('npcPills')).boundingBox()).y);
        await tap(persona);
        await at(wb('personaProfile')).waitFor();
        assert.match(await at(wb('personaProfile')).innerText(), /寻找失踪哥哥/);
        assert.match(await at(wb('roleRelations')).innerText(), /信赖/);
        assert.doesNotMatch(await at(wb('roleRelations')).innerText(), /警惕/);
        assert.match(await at(wb('personaCommitments')).innerText(), /带上旧船票/);
        assert.doesNotMatch(await at(wb('personaCommitments')).innerText(), /封存的名册/);
        const grouped = page.locator(wb('personaMemories') + ' details');
        assert.equal(await grouped.count(), 2, 'uses discovery floor, not event floor');
        const first = grouped.first();
        if (!await first.evaluate(e => e.open)) await tap(first.locator('summary'));
        assert.match(await first.innerText(), /钟表铺的人动过钟/);
        assert.match(await first.innerText(), /末班船/);
        assert.doesNotMatch(await at(wb('personaMemories')).textContent(), /匿名信|九点/);
        await check('profile');

        await tab('matrix');
        await click(act('showRelations'));
        const pair = (a, b) => '[data-from="' + a + '"][data-to="' + b + '"]';
        const record = (a, b) => at(graph + '.egm-rc-record' + pair(a, b));
        const person = name => rc('person') + '[data-id="' + name + '"]';
        await record('沈星', u).waitFor();
        if (opts.screenshots) await page.waitForTimeout(900);
        await check('relations');
        await click(person('陆离'));
        assert.match(await record('陆离', u).innerText(), /感激/);
        await click(person('沈星'));
        assert.match(await record('沈星', u).innerText(), /警惕/);
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        assert.equal(await at(rc('motion')).getAttribute('aria-pressed'), String(width !== 320));
        await click(rc('motion'));
        assert.equal(await at(rc('motion')).getAttribute('aria-pressed'), String(width === 320));
        await click(rc('motion'));

        const edit = (a, b) => click(rc('edit') + pair(a, b));
        const field = key => at(editor + '[data-rel-field="' + key + '"]');
        const save = async stance => {
            await field('stance').fill(stance);
            await click(editor + act('saveNpcRelation'));
            await at(state('relationEditor')).waitFor({ state: 'hidden' });
        };
        await edit('沈星', u);
        assert.equal(await field('stance').inputValue(), '警惕');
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
        await click(person('沈星'));
        assert.match(await record('沈星', u).innerText(), /保持距离/);
        assert.match(await record('沈星', u).textContent(), /<b data-literal>/);
        assert.equal(await page.locator('[data-literal]').count(), 0);
        await check('literal');

        await click(rc('history'));
        await at(rc('floor')).fill('68');
        await at(rc('floor')).blur();
        await at(rc('latest')).waitFor();
        assert.match(await record('沈星', u).innerText(), /好奇/);
        assert.equal(await page.locator(rc('edit') + ':visible:enabled').count(), 0);
        await check('as-of');
        await click(rc('latest'));
        assert.match(await record('沈星', u).innerText(), /保持距离/);
        await edit('沈星', u);
        await click(editor + act('deleteNpcRelation'));
        await at(state('relationEditor')).waitFor({ state: 'hidden' });
        assert.doesNotMatch(await record('沈星', u).innerText(), /保持距离/);
        assert.match(await record(u, '沈星').innerText(), /信赖/);

        // A single new link must bring the entire detached pair into view.
        const connected = id => page.locator(graph + 'svg [data-rc="person"][data-id="' + id + '"]');
        await at(person('叶安')).waitFor();
        assert.equal(await connected('叶安').count(), 0);
        assert.equal(await connected('白芷').count(), 0);
        await tab('memories');
        await tap(persona);
        await click(wb('roleRelations') + ' ' + act('addRelation'));
        await field('target').selectOption('叶安');
        await save('认识');
        assert.match(await at(wb('roleRelations')).innerText(), /认识/);
        await click(wb('roleRelations') + ' ' + act('openRoleChart'));
        await connected('叶安').waitFor();
        await connected('白芷').waitFor();

        await click(act('showKnowledge'));
        await click(act('setMatrixView') + '[data-matrix-view="table"]');
        assert.match(await at('.egm-matrix-table th:nth-child(2)').textContent(), /林舟（user）/);
        const byPersona = '[data-npc-id="' + u + '"]';
        assert.equal(await page.locator(act('openMatrixGrant') + byPersona).count(), 0);
        await click(act('matrixCell') + byPersona + '[data-fact-id="clock"]');
        const detail = at(state('matrixDetail'));
        assert.match(await detail.innerText(), /钟表铺的人动过钟/);
        assert.doesNotMatch(await detail.textContent(), /@user:/, 'author UI leaked an internal identifier');
        assert.equal(await detail.locator('[data-action="matrixGrant"],[data-action="matrixForget"],' +
            '[data-action="openMatrixGrant"],[data-action="matrixRevoke"],[data-action="saveMatrixBelief"]').count(), 0);
        await check('matrix');
        await click(act('closeMatrixDetail'));
        await click(act('showRelations'));
        await click(person('沈星'));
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
        assert.doesNotMatch(await at(wb('personaWorkspace')).textContent(), /林舟|旧船票|钟表铺/);
        const homonym = await changePersona('林舟', 'guest.png', '同名旅人。');
        assert.ok(homonym && homonym !== u && homonym !== second);
        assert.doesNotMatch(await at(graph.trim()).textContent(), /信赖|旧船票|钟表铺/);
        assert.equal(await changePersona('林舟', 'lz.png', '来雾港寻找失踪哥哥的旅人，自称小林。'), u);
        await click(person('沈星'));
        assert.match(await record(u, '沈星').innerText(), /信赖/);
        await edit(u, '沈星');
        assert.doesNotMatch(await field('note').inputValue(), /草稿/);
        await field('note').fill('旧聊天的草稿');
        await page.evaluate(async () => {
            const { ctx, handlers, ui } = window.story;
            Object.assign(ctx, { chatId: '另一段故事', name1: '萧南', user_avatar: 'xn.png', chat: [], chatMetadata: {} });
            await handlers.get('CHAT_CHANGED')();
            ui.refreshMemoryPanel();
        });
        await at(state('relationEditor')).waitFor({ state: 'hidden' });
        assert.doesNotMatch(await at(graph.trim()).textContent(), /保持距离|沈星|林舟/);
        await tab('memories');
        assert.match(await persona.innerText(), /萧南（user）/);
        await check('new-chat');
        await click('.egm-close');
        await at('#eg-memory-panel').waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        console.log('PASS', width, 'persona, directional edits, history, knowledge, isolation');
    } catch (error) {
        console.error('FAIL at', width, errors);
        await snapshot('failed');
        throw error;
    } finally {
        await context.close();
    }
}

(async () => {
    if (opts.screenshots) fs.mkdirSync(opts.screenshots, { recursive: true });
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        for (const width of opts.widths.split(',').map(Number)) await scenario(browser, width);
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
