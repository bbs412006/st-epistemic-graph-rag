import assert from 'node:assert/strict';
import test from 'node:test';
import { embedText, embedTexts } from '../provider_api.js';

const config = apiFormat => ({
    mode:'openai-compatible', apiFormat, baseUrl:'https://vector.invalid', model:'synthetic'
});
const inputs = ['钥匙', '外套'];
const a = [0, 1, 0], b = [1, 0, 0];
const response = data => ({ok:true,json:async()=>data});

for (const format of ['openai','google']) {
    test(format + ' 批量向量仅接受完整索引排列或全无索引的顺序返回', async t => {
        const field = format === 'google' ? 'values' : 'embedding';
        const rowsKey = format === 'google' ? 'embeddings' : 'data';
        const row = (values, index) => index === undefined ? {[field]:values} : {[field]:values,index};
        let data;
        t.mock.method(globalThis, 'fetch', async () => response({[rowsKey]:data}));
        const request = rows => {
            data = rows;
            return embedTexts(config(format),inputs);
        };
        for (const rows of [[row(b,1),row(a,0)], [row(a),row(b)]]) {
            assert.deepEqual(await request(rows), [new Float32Array(a),new Float32Array(b)]);
        }
        for (const invalidIndex of [1,2,-1,0.5,'0',null,undefined]) {
            await assert.rejects(request([row(a,invalidIndex),row(b,1)]),{code:'INVALID_EMBEDDINGS'});
        }
        await assert.rejects(request([row(a,0),row(b)]),{code:'INVALID_EMBEDDINGS'});
        await assert.rejects(request([row(a,0),row(b,1),row(a,2)]),{code:'INVALID_EMBEDDINGS'});
        await assert.rejects(request([row(a,0)]),{code:'INCOMPLETE_EMBEDDINGS'});
        await assert.rejects(request([]),{code:'INCOMPLETE_EMBEDDINGS'});
        for (const values of [null,[],[1,2],[1,2,3,4],[0,0,0],[1,'2',3],[0,Infinity,2],
            [null,1,2],[1,NaN,2],[1e80,0,1],[1e-80,0,0]]) {
            await assert.rejects(request([row(a,0),row(values,1)]),{code:'INVALID_EMBEDDINGS'});
        }
    });

    test(format + ' 向量请求取消与超时均会释放不响应中止信号的上游', {timeout:3000}, async t => {
        const signals = [];
        t.mock.method(globalThis, 'fetch', (_, init) => {
            signals.push(init.signal);
            return new Promise(() => {});
        });
        const control = new AbortController();
        const request = embedText(config(format),inputs[0],null,control.signal,1000);
        await Promise.resolve();
        control.abort();
        await assert.rejects(request,{name:'AbortError'});
        await assert.rejects(embedTexts(config(format),inputs,null,control.signal),{name:'AbortError'});
        assert.equal(signals.length,1);
        assert.equal(signals[0].aborted,true);
        await assert.rejects(embedTexts(config(format),inputs,null,undefined,20), /向量接口等待超时/);
        assert.equal(signals[1].aborted,true);
    });
}

test('429 支持秒数、HTTP 日期和缺失等待时间，错误信息不含上游私有文本', async t => {
    const now = Date.UTC(2026,1,2);
    t.mock.method(Date, 'now', () => now);
    let retry;
    t.mock.method(globalThis, 'fetch', async () => ({
        ok:false, status:429, headers:new Headers(retry ? {'Retry-After':retry} : {}),
        text:async()=>JSON.stringify({error:{status:'RESOURCE_EXHAUSTED',message:'private-data'}})
    }));
    for (const [header,expected] of [['3',3000], ['0',0], [new Date(now+12000).toUTCString(),12000],
        [new Date(now-2000).toUTCString(),0], ['-1',undefined], ['invalid',undefined], ['',undefined]]) {
        retry = header;
        await assert.rejects(embedText(config('openai'),inputs[0]), error => {
            assert.equal(error.status,429);
            assert.equal(error.retryAfterMs,expected);
            assert.equal(error.message,'API 请求失败 (HTTP 429 RESOURCE_EXHAUSTED)');
            return true;
        });
    }
});
