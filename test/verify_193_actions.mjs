import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { patchSafeContinue, patchSafeDraw } from '../transam_safe_actions.js';

const zh = '<ta_zh>渡口</ta_zh>';
const graph = '<ta_graph_delta>';
const mvu = '<UpdateVariable>';
const placeholder = '<StatusPlaceHolderImpl/>';
const source = readFileSync(new URL('../transam_safe_actions.js', import.meta.url), 'utf8');
const branch = vm.runInNewContext('(' + source.match(/^function watchStoryBranch[^]*?\n\}/m)[0] + ')');
const unquote = vm.runInNewContext('(' + source.match(/^function withoutQuotedExamples[^]*?\n\}/m)[0] + ')');
const mutations = [
    ctx => { ctx.chat[0].swipe_id = 1; },
    ctx => { ctx.chat[0].mes += '修改'; },
    ctx => { ctx.chat[0].swipes[0] = '另一个版本'; },
    ctx => { ctx.chat[0] = { ...ctx.chat[0] }; },
    ctx => { ctx.chat.splice(0, 1); },
    ctx => { ctx.chat[1].mes += '修改'; },
    ctx => { ctx.characterId++; },
    ctx => { ctx.name1 = '小舟'; },
    ctx => { ctx.chatId = '换聊天'; },
];
function context() {
    return { chatId:'A', characterId:0, name1:'林舟', chat:[
        { mes:'旧回复', swipe_id:0, swipes:['旧回复'] }, { is_user:true, mes:'登船' },
    ] };
}

test('仅放行同一分支，正文、选中页、旧楼和身份变化均使旧请求失效', () => {
    for (const mutate of mutations) {
        const ctx = context();
        const current = branch(ctx);
        ctx.chat[0].extra = { harmless:true };
        assert.ok(current(ctx));
        mutate(ctx);
        assert.ok(!current(ctx), String(mutate));
    }
});

const examples = ['“<ta_graph_delta>”', '「<UpdateVariable>」', '“<ta_zh>”', '『<ta_source>』',
    '"<ta_zh>"', "'<ta_zh>'", '‘</ta_zh>’', '“这里写 <ta_zh> 作为示例。”'];
test('引用中的标签不改变续写判断，正常截断与未配对引号保留', () => {
    for (const example of examples) assert.equal(unquote(zh + example + graph), zh + ' ' + graph);
    assert.equal(unquote('<ta_zh>“登船'), '<ta_zh>“登船');
    for (const patch of [patchSafeContinue, patchSafeDraw]) {
        const custom = 'const inspectIncomplete = text => {}; const runSingle = args => {};';
        assert.equal(patch(custom), custom);
    }
});

const file = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
if (file) {
    const rows = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).extensions.tavern_helper.scripts;
    function compile(anchor, patch, marker) {
        const raw = rows.find(row => row.content.includes(anchor)).content;
        const next = patch(raw);
        assert.ok(next.includes(marker), marker);
        assert.equal(patch(next), next);
        const crlf = text => text.replace(/\r?\n/g, '\r\n');
        assert.equal(patch(crlf(raw)), crlf(next));
        const edited = raw.replace(anchor, anchor.replace('const', 'let  '));
        assert.equal(edited.length, raw.length);
        assert.equal(patch(edited), edited);
        return new vm.Script(next);
    }
    const auto = compile('const inspectIncomplete = text =>', patchSafeContinue, 'P33-safe-continue');
    const native = rows.some(r=>r.content.includes('function maybeRunDiceSubApiBeforePrepare('));
    const blind = native ? null : compile("const name = 'transam_decide';", patchSafeDraw, 'P33-safe-draw');

    function fixture(script, mode = 'guard') {
        const ctx = context(), events = {}, timers = new Map();
        const state = { ctx, mode, calls:0, rolls:0, timers, delay:0 };
        ctx.streamingProcessor = { isFinished:true };
        ctx.chatCompletionSettings = {function_calling:true, chat_completion_source:'custom'};
        ctx.substituteParams = () => '';
        ctx.generate = async (type, opts) => {
            state.calls++;
            state.kind = type;
            state.automatic = opts.automatic_trigger;
            await state.onGenerate?.();
        };
        const host = { SillyTavern:{ getContext:() => ctx }, addEventListener() {} };
        state.emit = (id, ...args) => (events[id] || []).forEach(fn => fn(...args));
        const always = ['ta-auto-continue', 'ta-mvu-payload', 'ta-decision-tool'];
        script.runInNewContext({
            window:host, SillyTavern:host.SillyTavern, DOMException,
            tavern_events:new Proxy({}, {get:(_, key) => key}),
            eventOn(id, fn) { (events[id] ??= []).push(fn); return {stop(){}}; },
            setTimeout(fn, ms) { state.delay = ms; timers.set(fn, fn); return fn; },
            clearTimeout:fn => timers.delete(fn),
            toastr:{ info(){}, warning(){} },
            getPreset:() => ({ prompts:[...always, ...state.mode.split('+').map(x => 'ta-player-' + x)]
                .map(id => ({id, enabled:true})) }),
            crypto:{getRandomValues(buffer) { state.rolls++; buffer[0] = 3000; return buffer; }},
        }, {timeout:3000});
        state.flush = async () => {
            const jobs = [...timers.values()];
            timers.clear();
            for (const fn of jobs) await fn();
        };
        state.emit('GENERATION_STARTED', 'normal', {}, false);
        if (script === blind) {
            const tx = host.__taPrivateDecision.start({ messages:[{role:'user', content:'登船'}] });
            assert.ok(tx);
            state.draw = async decisions => {
                const response = await tx.follow([{id:'x', name:'transam_decide', args:{decisions}}]);
                return JSON.parse(response.messages.find(m => m.role === 'tool').content).decisions;
            };
        }
        return state;
    }

    function queue(text) {
        const f = fixture(auto);
        f.msg = { mes:text, swipe_id:0, swipes:[text] };
        f.ctx.chat.push(f.msg);
        f.emit('GENERATION_ENDED');
        return f;
    }

    test('900ms 和 3100ms 等待期间换页、换人、旧楼编辑、替换或删除不续新分支', async () => {
        for (const tail of [graph, mvu]) for (const mutate of [
            ...mutations, ctx => { ctx.chat.at(-1).swipe_id++; },
            ctx => { ctx.chat.at(-1).mes += '另一段'; },
            ctx => { ctx.chat.push({mes:zh + graph}); },
            ctx => { ctx.chat[2] = {...ctx.chat[2]}; },
        ]) {
            const f = queue(zh + tail);
            assert.equal(f.delay, tail === graph ? 900 : 3100);
            mutate(f.ctx);
            await f.flush();
            assert.equal(f.calls, 0, String(mutate));
        }
    });

    test('引用示例不误续，真截断正常续写，同楼连续最多两次', async () => {
        for (const text of [...examples.map(x => zh + x), '<ta_zh>“<ta_zh>”</ta_zh>', zh + graph + '{ "quoted": "</ta_graph_delta>" }</ta_graph_delta>']) {
            const f = queue(text);
            await f.flush();
            assert.equal(f.calls, 0, text);
        }
        for (const text of [zh + graph, '<ta_zh>“<ta_zh>”', '<tw_zh>舟', '<ta_source>boat</ta_source>', zh + '“<UpdateVariable>”' + mvu]) {
            const f = queue(text);
            await f.flush();
            assert.equal(f.kind, 'continue');
            assert.equal(f.automatic, true);
            for (let i = 0; i < 2; i++) {
                f.emit('GENERATION_STARTED', 'continue', {}, false);
                f.msg.mes += '…';
                f.emit('GENERATION_ENDED');
                await f.flush();
            }
            assert.equal(f.calls, 2, text);
        }
    });

    test('变量续写异常只回滚原分支，不覆盖等待期间用户改写的新页', async () => {
        const original = zh + mvu + placeholder;
        for (const switched of [false, true]) {
            const f = queue(original);
            f.onGenerate = () => {
                if (switched) {
                    f.msg.swipe_id = 1;
                    f.msg.mes = '新页';
                    f.msg.swipes.push('新页');
                }
                throw Error('模拟请求中断');
            };
            await f.flush();
            assert.equal(f.calls, 1);
            assert.equal(f.msg.mes, switched ? '新页' : original);
            assert.equal(f.msg.swipes[f.msg.swipe_id], f.msg.mes);
        }
    });

    if (native) {
        test('新版 X003 仅清理旧抽签工具，盲抽由 X006 统一管理',()=>{
            const script=rows.find(r=>r.content.includes("const name = 'transam_decide';")).content;
            assert.equal(patchSafeDraw(script),script);
            assert.ok(script.includes('retireRegisteredDecisionTool()'));
            assert.doesNotMatch(script,/__taPrivateDecision|\bregisterFunctionTool\s*\(/);
            assert.ok(rows.some(row=>row.content.includes('P35-haro-native-dice')));
        });
    } else {
        const npc = {actor:'npc', npc:'沈星', focus:'去留', options:[
            {id:'a', weight:30, action:'登船', support:'赶早'}, {id:'b', weight:70, action:'等待', support:'等人'},
        ]};
        const player = {...npc, npc:'林舟', actor:'player'};
        test('玩家选择权优先于抽签，不占骰点，NPC 同批抽签、重复复用及授权代写正常', async () => {
            for (const mode of ['guard', 'semi', 'none', 'autowrite+guard', 'autowrite+semi']) {
                const f = fixture(blind, mode);
                const [denied, result, replay, disguised] = await f.draw([player, npc, npc, {...npc,npc:'林舟'}]);
                assert.equal(denied.code, 'player_reserved');
                assert.equal(disguised.code, 'invalid_actor');
                assert.equal(result.draw_id, 'D1');
                assert.equal(result.selected, 'b');
                assert.equal(replay.replayed, true);
                assert.equal(f.rolls, 1);
            }
            const f = fixture(blind, 'autowrite');
            assert.equal((await f.draw([player]))[0].draw_id, 'D4');
            assert.equal(f.rolls, 1);
            for (const start of ['autowrite', 'guard']) {
                const changing = fixture(blind, start);
                changing.mode = start === 'guard' ? 'autowrite' : 'guard';
                assert.equal((await changing.draw([player]))[0].ok, false);
                assert.equal(changing.rolls, 0);
            }
        });

        test('停止、换页、编辑、删除以及无事件的旧助手变动均拒绝迟到抽签', async () => {
            const events = ['MESSAGE_EDITED','MESSAGE_DELETED','MESSAGE_SWIPED','GENERATION_STOPPED','CHAT_CHANGED'];
            for (const mutation of [...events, ...mutations]) {
                const f = fixture(blind);
                if (typeof mutation === 'string') f.emit(mutation);
                else mutation(f.ctx);
                await assert.rejects(f.draw([npc]), {name:'AbortError'});
                assert.equal(f.rolls, 0);
            }
            const late = fixture(blind);
            const pending = late.draw([npc]);
            late.ctx.chat[0].mes += '改写';
            await assert.rejects(pending, {name:'AbortError'});
        });
    }
}
