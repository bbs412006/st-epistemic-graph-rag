import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchSafeConsoleRouting, patchSafeKernel } from '../transam_safe_kernel.js';

const file = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
const check = file ? test : test.skip;
const scripts = file && JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).extensions.tavern_helper.scripts;
const source = file && scripts.find(x => x.content.includes('function transformStreamResponse(')).content;
const code = file && patchSafeKernel(source);
const summary = '[TRANS-AM BIG SUMMARY REQUEST]';
const graph = '[TRANS-AM GRAPH RAG MEMORY REQUEST]';
const cot = '[[TA-COT-SLOT-CHECK]]';
const local = 'SYNTHETIC_LOCAL_TEST';
const user = content => ({role:'user',content});
const system = content => ({role:'system',content});
const request = (...messages) => ({messages, type:'normal'});

test('P33 未识别的内核和自定义控制台原样保留', () => {
    const custom = 'function isBigSummaryRequest(data) {\n  return custom(data);\n}';
    assert.equal(patchSafeConsoleRouting(custom), custom);
    assert.equal(patchSafeKernel('    function transformStreamResponse(x) {\n        return x;\n    }'),
        '    function transformStreamResponse(x) {\n        return x;\n    }');
});

check('P33 内核与控制台幂等，缺失、重复和定制过的函数不做半套升级', () => {
    const control = scripts.find(s => s.content.includes('function isBigSummaryRequest(data)')).content;
    for (const [original, apply, marker, name] of [
        [source, patchSafeKernel, 'P33-haro-safe-kernel', 'transformStreamResponse'],
        [control, patchSafeConsoleRouting, 'P33-haro-console-routing', 'isBigSummaryRequest'],
    ]) {
        const next = apply(original);
        assert.ok(next.includes(marker));
        new vm.Script(next);
        assert.equal(apply(next), next);
        const crlf = s => s.replace(/\r?\n/g, '\r\n');
        assert.equal(apply(crlf(original)), crlf(next));
        if (next === original) continue;
        const token = 'function ' + name + '(';
        const anchor = original.indexOf(token);
        const from = original.lastIndexOf('\n', anchor) + 1;
        const duplicate = original.slice(from, original.indexOf('\n', anchor)) + '\n' + (name === 'transformStreamResponse' ? '    ' : '') + '}';
        for (const custom of [
            original.replace(token, 'function modified('),
            original.replace(token, token + '/* custom */'),
            original + '\n' + duplicate,
        ]) assert.ok(apply(custom) === custom);
        assert.ok(apply(original + '\n// my changes') === next + '\n// my changes');
    }
});

// Run the actual decoders with Web Streams, but leave browser startup and
// network hooks unmounted. Only trusted local test presets should be used.
function kernel() {
    const start = code.lastIndexOf('    setTimeout(() => {');
    assert.ok(start > 0);
    const expose = 'return {isTransAmBigSummaryRequest, isTransAmGraphRagMemoryRequest, isTransAmUtilityRequest, ' +
        'isBaiBaiBookOrExplicitBypassPluginRequest, createRun, observeStream, transformStreamResponse, createResilientPlainSseResponse, ' +
        'handleResilientPlainJsonResponse, transformJsonResponse};})();';
    return vm.runInNewContext(code.slice(0, start) + expose, {
        setTimeout(){}, clearTimeout(){}, setInterval(){}, clearInterval(){}, DOMException, window:{}, document:{}, TextDecoder, TextEncoder,
        Response, Request, Headers, ReadableStream, TransformStream, AbortController, performance,
    }, {timeout:3000});
}

check('系统标记独占首行才声明辅助任务，用户及历史引用不夺取正文', () => {
    const k = kernel();
    const original = scripts.find(s => s.content.includes('function isBigSummaryRequest(data)')).content;
    const fn = patchSafeConsoleRouting(original).match(/^function isBigSummaryRequest\(data\) \{[\s\S]*?^\}/m)[0];
    const ui = vm.runInNewContext('(' + fn + ')');
    for (const match of [ui,k.isTransAmBigSummaryRequest]) {
        assert.ok(match(request(system('  ' + summary + ' \r\n归档'),user(graph))));
        assert.ok(match(request(system([{type:'text',text:summary},{type:'text',text:'归档'}]))));
        assert.ok(match(request(system('<ta_big_summary_context>摘要</ta_big_summary_context>'))));
        for (const text of [summary, '<ta_big_summary_context>', '<ta_big_summary_context>摘要</ta_big_summary_context>']) {
            assert.equal(match(request(user(text))), false);
            assert.equal(match(request({role:'assistant',content:text},user('继续'))), false);
            assert.equal(match(request(system('引用 ' + text),user('继续'))), false);
            assert.equal(match(request(system(text + ' 仅为示例'),user('继续'))), false);
        }
    }
    assert.ok(k.isTransAmGraphRagMemoryRequest(request(system(graph + '\n修复'),user(local))));
    assert.equal(k.isTransAmGraphRagMemoryRequest(request(system('角色扮演'),user(graph))), false);
    assert.equal(k.isTransAmGraphRagMemoryRequest(request(user('SOURCE 0\nExtract retrospective memories ' + '甲'.repeat(500)))),false);
    assert.ok(k.isTransAmUtilityRequest(request(user(cot))));
    assert.ok(k.isTransAmUtilityRequest(request(system('Return only the supplied token.'),user(local))));
    for (const token of [local,cot]) {
        assert.equal(k.isTransAmUtilityRequest(request(user(token),user('继续'))), false);
        assert.equal(k.isBaiBaiBookOrExplicitBypassPluginRequest(request(user('纸条写着 ' + token))), false);
    }
});

function makeRun() {
    return {
        stats:{requestTier:'story'}, signal:new AbortController().signal, bytes(){}, content(){}, record(){},
        update(obj){Object.assign(this.stats,obj);}, finish(obj){this.update(obj);},
    };
}
const fragment = '<ta_zh>沈星指';
const frame = (text,reason=null) => 'data: ' + JSON.stringify({choices:[{index:0,delta:{content:text},finish_reason:reason}]}) + '\n\n';
const partial = frame(fragment);
const done = 'data: [DONE]\n\n';
const receiver = (k,plain,body,run) => {
    const response = new Response(body,{headers:{'content-type':'text/event-stream'}});
    return plain ? k.createResilientPlainSseResponse(response,{},run) : k.transformStreamResponse(response,'transam_content',run);
};

for (const plain of [false,true]) {
    const mode = plain ? '普通与回退通道' : '工具通道';
    check(mode + '帧中断保留已收到片段，向下游报错并阻止虚假 stop、DONE', async () => {
        const k = kernel();
        const reset = new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode(partial)); },
            pull(c) { c.error(new TypeError('模拟读取中断')); },
        });
        for (const body of [partial,partial + 'data: {broken\n\n' + done,reset]) {
            const run = makeRun();
            const wire = await receiver(k,plain,body,run).text();
            const packets = wire.split('\n').filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6)));
            assert.equal(packets.map(p => p.choices?.[0]?.delta?.content || '').join(''),fragment);
            assert.ok(packets.at(-1).error?.code);
            assert.doesNotMatch(wire,/"finish_reason":"stop"|\[DONE\]/);
            assert.equal(run.stats.endedCleanly,false);
            assert.ok(run.stats.error);
        }
    });
    check(mode + '只有 finish_reason 或只有 DONE 都可正常结束', async () => {
        const k = kernel();
        for (const body of [partial + frame('向柜子。</ta_zh>', 'stop'), partial + done, (partial + done).replaceAll('\n','\r\n')]) {
            const run = makeRun();
            const wire = await receiver(k,plain,body,run).text();
            assert.equal(wire.split('[DONE]').length,2);
            assert.doesNotMatch(wire,/"error"/);
            assert.equal(run.stats.endedCleanly,true);
        }
    });
    check(mode + '无效 JSON 显式失败，下一轮正常响应照常返回', async () => {
        const k = kernel();
        const read = async text => {
            const res = new Response(text,{headers:{'content-type':'application/json'}});
            return plain ? k.handleResilientPlainJsonResponse(res,makeRun()) : (await k.transformJsonResponse(res,'transam_content',makeRun())).response;
        };
        for (const raw of ['', '  ', '{"choices":[', '{"choices":[{"message":{"content":"<ta_zh>片段']) {
            await assert.rejects(read(raw), {code:'invalid_json_response'});
        }
        const text = '<ta_zh>重新开始。</ta_zh>';
        const normal = JSON.stringify({choices:[{index:0,message:{role:'assistant',content:text},finish_reason:'stop'}]});
        assert.equal((await (await read(normal)).json()).choices[0].message.content,text);
    });
}

check('已有正文时触发空闲超时，下游读取结束且本次运行标记为失败', {timeout:3000}, async () => {
    const k = kernel();
    const run = k.createRun({summary:{requestTier:'story'},request:{model:'fixture'}},[{},{}]);
    const response = new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(partial)); },
    }));
    const reader = k.observeStream(response,run,false,true).body.getReader();
    assert.equal((await reader.read()).done,false);
    run.content(fragment.length,5);
    const pending = reader.read();
    run.idleTimeout('mid',5000);
    await assert.rejects(pending, /断流保护/);
    assert.equal(run.stats.phase,'error');
    assert.equal(run.stats.error,'idle_timeout');
    assert.equal(run.stats.endedCleanly,false);
    assert.equal(run.stats.recoveredChars,fragment.length);
});
