import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { patchSafeRelations, relationFloor, relationSnapshot } from '../transam_safe_relations.js';

const marker = '/* P33-haro-safe-relations */';
const hub = value => '<ta_hub>' + JSON.stringify({version:1, characters:[{affection:value}]}) + '</ta_hub>';
const valid = hub(6), example = hub(-14.11);

test('X004 不把正文、引号、思考及旧格式示例当成本楼关系，保留 JSON 里的字面标签', () => {
    const raw = relationSnapshot(valid);
    assert.equal(JSON.parse(raw).characters[0].affection, 6);
    for (const quote of "'\"\x60“”‘’") {
        const quoted = quote + example + quote;
        assert.equal(relationSnapshot(quoted), undefined);
        assert.equal(relationSnapshot(valid + quoted), raw);
        assert.equal(relationSnapshot('<ta_zh>笔记上写着' + quoted + '。</ta_zh>' + valid), raw);
    }
    for (const block of ['thinking','think','ta_zh','tw_zh','ta_plan','ta_record','ta_choices']) {
        assert.equal(relationSnapshot('<' + block + '>' + example + '</' + block + '>'), undefined);
        assert.equal(relationSnapshot('<' + block + '>' + example + '&lt;/' + block + '&gt;' + valid), raw);
    }
    assert.equal(relationSnapshot(example + valid), raw);
    assert.equal(relationSnapshot(valid.replace('<ta_hub>', '<tw_hub>').replace('</ta_hub>', '&lt;/tw_hub&gt;')), raw);
    assert.equal(relationSnapshot(valid.replace('</ta_hub>', '</tw_hub>')), undefined);
    assert.equal(relationSnapshot('<ta_hub>{"text":"<think>原话</think>"}</ta_hub>'), '{"text":"<think>原话</think>"}');
});

test('X004 允许 0 楼与纯数字楼号，拒绝空值、负数与隐式转换', () => {
    for (const value of [0, '0', 11, '11']) assert.equal(relationFloor(value), Number(value));
    for (const value of [null, undefined, '', ' ', false, [], '0x3', '1e2', -1, '-1', 3.4, '3.4', 2 ** 53]) {
        assert.equal(relationFloor(value), null);
    }
    const custom = "Symbol.for('transam.relationship.renderer');\n  async function sync() {\n    custom();\n  }";
    assert.equal(patchSafeRelations(custom), custom);
});

// A local preset is optional. Compile its script but execute only the
// upgraded sync function with in-memory host services and synthetic messages.
const file = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
].find(existsSync);
const source = file && JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    .extensions.tavern_helper.scripts.find(s => s.content.includes('transam.relationship.renderer')).content;
const code = source && patchSafeRelations(source);
const local = {skip: !source && '未提供本地三红预设'};

test('X004 只升级原版同步函数，保留自定义界面、手改逻辑和换行，重复导入幂等', local, () => {
    assert.equal(code.split(marker).length, 2);
    new Script(code);
    assert.ok(patchSafeRelations(code) === code);
    const edited = source.replace('人物关系（只读）', '自定义标题');
    assert.ok(patchSafeRelations(edited) === code.replace('人物关系（只读）', '自定义标题'));
    assert.ok(patchSafeRelations(source.replaceAll('\n', '\r\n')) === code.replaceAll('\n', '\r\n'));
    const changed = source.replace('    busy = true;', '    busy = custom();');
    assert.ok(patchSafeRelations(changed) === changed);
    const duplicate = source + '\nfunction sync() { custom(); }';
    assert.ok(patchSafeRelations(duplicate) === duplicate);
});

function fixture() {
    const body = code.match(/^  async function sync\(\) \{[\s\S]*?^  \}/m)[0];
    const state = {chat:'A', id:'0', reads:[], shown:[], errors:[]};
    const mes = {getAttribute:() => state.id, querySelector:() => null};
    const fallback = {isConnected:true, closest:() => mes};
    const host = {
        document:{querySelectorAll:() => [fallback]},
        SillyTavern:{getContext:() => ({getCurrentChatId:() => state.chat})},
        TavernHelper:{getChatMessages:id => {state.reads.push(id); return state.rows;}},
    };
    const mounts = new Map();
    state.sync = new Script('(' + body + ')').runInNewContext({
        host, mounts, stopped:false, busy:false, chatKey:null,
        findHost:() => host, attach(){}, clear:() => mounts.clear(), disposeMount:id => mounts.delete(id),
        makeMount(id, fallback, target) {
            const m = {target, fallback, node:{isConnected:true}, revision:0, ack:-1};
            mounts.set(id, m);
            return m;
        },
        status:(_, text) => state.errors.push(text), syncTheme(){}, console:{warn:assert.fail},
        send:m => state.shown.push(m.snapshot.characters[0].affection),
    });
    state.mounts = mounts;
    return state;
}

test('X004 缺楼号不调读楼接口，缺返回楼号不冒充 0 楼，同楼示例不会盖掉真实快照', local, async () => {
    const f = fixture();
    f.id = null;
    await f.sync();
    assert.deepEqual(f.reads, []);
    f.id = '0';
    f.rows = [{message_id:null, message:example}];
    await f.sync();
    assert.deepEqual(f.shown, []);
    f.rows = [{message_id:'0', message:'<ta_zh>“' + example + '”</ta_zh>' + valid}];
    await f.sync();
    assert.deepEqual(f.shown, [6]);
});

test('X004 迟到的结果或错误在复用 DOM 切聊、换楼后均失效，下一轮可继续挂载', local, async () => {
    for (const change of [{chat:'B'}, {id:'1'}]) for (const fail of [false, true]) {
        const f = fixture();
        f.rows = [{message_id:0, message:valid}];
        await f.sync();
        const pending = Promise.withResolvers();
        f.rows = pending.promise;
        const job = f.sync();
        Object.assign(f, change);
        if (fail) pending.reject(new Error('A 的错误'));
        else pending.resolve([{message_id:0, message:hub(19.53)}]);
        await job;
        assert.equal(f.mounts.size, 0);
        assert.deepEqual(f.shown, [6]);
        assert.ok(!f.errors.join('').includes('A 的错误'));
        f.rows = [{message_id:f.id, message:example}];
        await f.sync();
        assert.deepEqual(f.shown, [6, -14.11]);
    }
});
