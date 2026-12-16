import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the installed matrix renderer with a read-only host. The shipped
// integration suites separately exercise the actual graph and dialog bindings.
const source = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const controls = new Map();
function control(selector) {
    if (!controls.has(selector)) controls.set(selector, {
        innerHTML: '', value: '', textContent: '', disabled: false, hidden: false,
        dataset: {}, classList: { toggle() {} }, setAttribute() {}
    });
    return controls.get(selector);
}
const panel = {
    dataset: {uiLayout:'compact'}, querySelector: control,
    querySelectorAll(selector) { return selector.includes('matrixPager') ? [control(selector)] : []; },
};
const people = [{ id: '沈星', name: '沈星' }, { id: '陆离', name: '陆离' }, { id: '旁观', name: '<旁观>' }];
const letter = { sourceNpc:'沈星', sourceType:'HEARSAY', status:'partial', distortedContent:'可能在<客厅>。',
    learnedAtMsg:8, logStatus:'referenced', lastUsedFloor:9, confidence:0.45 };
const observation = { sourceType:'ACTOR', status:'active', learnedAtMsg:1 };
const fact = { factId:'letter', shortId:'f1', messageId:1, content:'信封放在<书桌>。', isSecret:true,
    anchor:'灯下压着一枚信封。', location:'书房', cells: { '沈星':observation, '陆离':letter } };
let options, chatId = 'A';
const api = {
    inspectMatrix(limit, o) {
        options = o;
        assert.equal(limit, 40);
        const npcs = people.filter(p => !o.npcIds.length || o.npcIds.includes(p.id));
        const total = o.query ? 1 : 41;
        const facts = Array.from({length: Math.min(total - o.offset, limit)}, (_,i) => ({
            ...fact, factId:i + o.offset ? 'f' + (i + o.offset + 1) : fact.factId,
            cells:o.asOf !== null && o.asOf < 8 ? { '沈星':observation } : fact.cells
        }));
        return { chatId, facts, npcs, allNpcs:people, offset:o.offset, maxFloor:10, totalFacts:41, filteredFacts:total };
    },
    inspectKnowledge() { throw Error('evidence must only load on demand'); },
    getMatrixLogState(){return null;}
};
const ctx = vm.createContext({ console, api, panel, document:{activeElement:null}, clearTimeout, setTimeout });
vm.runInContext(source + `
    actions = api; popup = {dlg:{querySelector:()=>panel}};
    globalThis.ui = {render:renderMatrixTab, html:matrixTabHtml, proof:matrixEvidenceHtml,
        action:(action,dataset)=>matrixAction(action,{dataset}), set:matrixInput,
        table:()=>{matrixViewMode='table';renderMatrixTab()}
    };`,ctx);
const ui = ctx.ui;
const view = () => control('[data-state="matrixTable"]').innerHTML;
const change = (mx,value) => ui.set({ dataset:{mx}, value, max:'10' });
assert.match(ui.html(),/data-mx="asOf"/);
assert.match(ui.html(),/data-state="matrixCompare"/);
ui.render();
assert.match(view(), /data-action="matrixCell"/);
assert.match(view(), /正文引用/);
assert.doesNotMatch(view(), /data-fact-text=/);
assert.match(view(), /&lt;书桌&gt;/);
assert.equal(control('[data-state="matrixCount"]').textContent,'1–40 / 41 条');
ui.action('matrixNext',{});
assert.equal(options.offset,40);
assert.equal(control('[data-state="matrixCount"]').textContent,'41–41 / 41 条');
ui.action('matrixPrev',{});
assert.equal(options.offset,0);
ui.action('matrixToggleNpc',{npcId:'陆离'});
assert.deepEqual([...options.npcIds],['陆离']);
assert.doesNotMatch(view(),/data-npc-id="沈星"/);
change('query','信封');
assert.equal(options.query,'信封');
assert.equal(control('[data-state="matrixCount"]').textContent,'1–1 / 1 条');
change('sort','learned');
change('status','referenced');
assert.equal(options.sort,'learned');
assert.equal(options.status,'referenced');
change('asOf','0');
assert.equal(options.asOf,0);
assert.equal(options.status,'');
assert.doesNotMatch(view(), /正文引用|openMatrixGrant|data-action="matrixCell"/);
change('slider','8');
assert.equal(options.asOf,8);
assert.match(view(), /data-as-of="8"/);
assert.doesNotMatch(view(),/正文引用|openMatrixGrant/);
ui.action('matrixLatest',{});
assert.equal(options.asOf,null);
const html = ui.proof(fact,'陆离',letter,{history:[letter,{learnedAtMsg:10,forgotten:true}],chain:[
    {npcId:'沈星',...observation},{npcId:'陆离',...letter}
]});
for (const text of ['发生于第 1 楼','第 8 楼获知','听闻转述(沈星)','45%','传播路径','知情经过','已忘却','书房',
    '灯下压着一枚信封。','可能在&lt;客厅&gt;。','信封放在&lt;书桌&gt;。','正文引用']) assert.ok(html.includes(text),text);
assert.doesNotMatch(html, /<客厅>|<书桌>/);
ui.table();
assert.match(view(),/egm-matrix-table/);
ui.action('matrixReset',{});
assert.equal(options.query,'');
assert.equal(options.sort,'event');
assert.equal(options.npcIds.length,0);
assert.match(view(),/egm-mx-grant-cell/);
assert.match(view(),/&lt;旁观&gt;/);
change('asOf','7');
change('query','不能跨聊');
ui.action('matrixToggleNpc',{npcId:'沈星'});
chatId = 'B';
ui.render();
assert.equal(options.query,'');
assert.equal(options.asOf,null);
assert.equal(options.npcIds.length,0);
console.log('[PASS] 角色矩阵筛选、分页、回溯只读、证词来源、双视图和会话隔离');
