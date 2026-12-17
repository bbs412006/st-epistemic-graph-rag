import test from 'node:test';
import assert from 'node:assert/strict';
import { bootHarness } from './host_fixture.mjs';
import { getSessionApiKey, setSessionApiKey } from '../provider_api.js';

const extension = 'st-epistemic-graph-rag';
const provider = id => ({
    mode: 'openai-compatible', apiFormat: 'openai', model: 'sample',
    baseUrl: 'https://' + id + '.invalid/v1'
});

async function fixture() {
    const h = await bootHarness();
    const { idxSandbox: env, wandActions: api, uiSandbox, panel } = h;
    let disk;
    const persist = async () => {
        disk = structuredClone(env.extension_settings);
        h.handlers.get('settings_updated')?.();
    };
    env.saveSettings = persist;
    env.AbortSignal = AbortSignal;
    env.fetch = async url => {
        assert.equal(url, '/api/settings/get');
        return Response.json({settings:{extension_settings:disk}});
    };
    const section = () => uiSandbox.root().querySelector('[data-api="summary"]');
    const field = id => section().querySelector('[data-field="'+id+'"]');
    const click = async action => uiSandbox.handleClick({
        target: section().querySelectorAll('[data-action="'+action+'"]').at(-1), preventDefault() {}
    });
    const save = summary => api.saveApis({onlyKind:'summary', summary});
    const profile = (action, name) => api.manageProviderProfile('summary', action, name);
    return { ...h, env, api, persist, field, click, profile, save, saved: () => disk[extension] };
}

test('宿主未确认前继续使用原接口，明确拒绝后保留旧设置、会话和其他设置修改', async () => {
    const {env, api, saved, persist, handlers} = await fixture();
    const summary = {...provider('primary'), apiKey:'sample-A', rememberDirect:true};
    const vector = {...provider('vector'), apiKey:'sample-B'};
    await api.saveApis({summary, vector});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    env.saveSettings = async () => {
        entered.resolve();
        await release.promise;
        throw Error('host echoed sample-C');
    };
    const pending = api.saveApis({
        summary:{...summary, model:'other', apiKey:'sample-C'},
        vector:{...vector, apiKey:null}
    });
    await entered.promise;
    try {
        assert.equal(env.getSettings().summaryApi.model, 'sample');
        assert.equal(api.getState().summaryApi.savedApiKey, 'sample-A');
        assert.equal(getSessionApiKey('vector', env.getSettings().vectorApi), 'sample-B');
        env.getSettings().recentWindowSize = 23;
    } finally {
        release.resolve();
    }
    await assert.rejects(pending, err => /保存接口配置失败/.test(err.message) && !err.message.includes('sample-C'));
    assert.equal(env.extension_settings[extension], env.getSettings());
    assert.equal(env.getSettings().recentWindowSize, 23);
    assert.equal(env.getSettings().summaryApi.savedApiKey, 'sample-A');
    assert.equal(saved().summaryApi.savedApiKey, 'sample-A');
    assert.equal(getSessionApiKey('vector', env.getSettings().vectorApi), 'sample-B');

    // An unrelated settings event does not prove the changed endpoint was saved.
    env.saveSettings = async () => handlers.get('settings_updated')();
    await assert.rejects(api.saveApis({summary:{...summary, model:'wrong'}, vector}), /尚未确认/);
    assert.equal(env.getSettings().summaryApi.model, 'sample');
    env.saveSettings = persist;
    await api.saveApis({summary:{...summary, model:'next'}, vector});
    assert.equal(saved().summaryApi.model, 'next');
    assert.equal(env.getSettings().summaryApi.model, 'next');
});

test('命名档保存、读取、删除被拒绝时不移除会话密钥或修改任一档案', async () => {
    const {env, profile, save, saved, persist} = await fixture();
    const config = provider('same-address');
    await save({...config, apiKey:'sample-A', rememberDirect:true});
    await profile('save', '海风');
    await save({...config, apiKey:'sample-B', rememberDirect:false});
    env.saveSettings = async () => false;
    for (const [action, name] of [['save','新档'], ['load','海风'], ['delete','海风']]) {
        await assert.rejects(profile(action, name), /拒绝保存/);
        const live = env.getSettings();
        assert.equal(live.providerProfiles.length, 1);
        assert.equal(saved().providerProfiles[0].config.savedApiKey, 'sample-A');
        assert.equal(live.summaryApi.savedApiKey, undefined);
        assert.equal(getSessionApiKey('summary', live.summaryApi), 'sample-B');
    }
    env.saveSettings = persist;
    await profile('load','海风');
    assert.equal(getSessionApiKey('summary', env.getSettings().summaryApi), 'sample-A');
    await save({...env.getSettings().summaryApi, rememberDirect:false});
    assert.equal(saved().summaryApi.savedApiKey, undefined);
    assert.equal(getSessionApiKey('summary', env.getSettings().summaryApi), 'sample-A');
    await save({...config, savedApiKey:'sample-A', apiKey:null});
    assert.equal(getSessionApiKey('summary', env.getSettings().summaryApi), null);
    assert.equal(saved().providerProfiles[0].config.savedApiKey, 'sample-A');
});

test('配置档删除确认可取消，确认后只删除选中的配置档', async () => {
    const {uiSandbox, field, click, profile, save, saved, panel} = await fixture();
    await save({...provider('profiles'), apiKey:'sample-A', rememberDirect:true});
    await profile('save','海风');
    await profile('save','山雨');
    assert.match(panel.textContent, /明文.*独立副本/);
    field('savedProvider').value = '海风';
    let confirm = false, count = 0;
    uiSandbox.askConfirmation = async (_, title, text) => {
        count++;
        assert.match(text, /海风.*密钥副本/);
        return confirm;
    };
    await click('provider-delete');
    assert.equal(count, 1);
    assert.equal(saved().providerProfiles.length, 2);
    confirm = true;
    await click('provider-delete');
    assert.equal(count, 2);
    assert.deepEqual(saved().providerProfiles.map(p=>p.name), ['山雨']);
    assert.equal(saved().summaryApi.savedApiKey, 'sample-A');
});

test('三红导入尊重会话选择，未提供密钥不复用旧密钥，变更地址不转发导入密钥', async () => {
    const {env, field, click, saved, save, uiSandbox} = await fixture();
    const config = provider('import');
    await save({...config, apiKey:'old', rememberDirect:true});
    let imported = '';
    env.localStorage = { getItem: () => JSON.stringify({...config, apiKey:imported}) };
    field('rememberDirect').checked = false;
    await click('importTransamSubApi');
    assert.equal(field('rememberDirect').checked, false);
    assert.equal(field('clearKey').checked, true);
    assert.equal(uiSandbox.draft('summary').apiKey, null);
    assert.equal(saved().summaryApi.savedApiKey, 'old');
    await click('save');
    assert.equal(getSessionApiKey('summary', saved().summaryApi), null);

    imported = 'new-value';
    await click('importTransamSubApi');
    field('baseUrl').value = provider('other').baseUrl;
    assert.throws(() => uiSandbox.draft('summary'), /已移除导入的密钥/);
    assert.equal(field('apiKey').value, '');
    assert.equal(uiSandbox.draft('summary').apiKey, null);
    await click('importTransamSubApi');
    await click('save');
    assert.equal(saved().summaryApi.savedApiKey, undefined);
    assert.equal(getSessionApiKey('summary', saved().summaryApi), 'new-value');
    assert.equal(field('apiKey').value, '');
});

test('会话密钥重开面板、只改模型、加载命名档均保持不落盘，主动勾选才永久保存', async () => {
    const {uiSandbox, field, click, saved, save, profile, env} = await fixture();
    const config = provider('reopen');
    const reopen = () => {
        uiSandbox.toggleMemoryCenter();
        uiSandbox.openMemoryCenter('settings');
        // MiniElement does not implement native select default values.
        for (const id of ['mode','apiFormat']) field(id).value = field(id).querySelector('option[selected]').value;
    };
    await save({...config, apiKey:'sample-session', rememberDirect:false});
    assert.equal(saved().summaryApi.rememberDirect, false);
    reopen();
    assert.equal(field('rememberDirect').checked, false);
    field('model').value = 'new-model';
    await click('save');
    assert.equal(saved().summaryApi.model, 'new-model');
    assert.equal(saved().summaryApi.rememberDirect, false);
    assert.equal(getSessionApiKey('summary', saved().summaryApi), 'sample-session');
    await profile('save', '会话');
    assert.equal(saved().providerProfiles[0].config.rememberDirect, false);
    assert.ok(!JSON.stringify(saved()).includes('sample-session'));

    // A pre-upgrade session-only connection has no recorded preference.
    delete env.getSettings().summaryApi.rememberDirect;
    reopen();
    assert.equal(field('rememberDirect').checked, false);
    field('rememberDirect').checked = true;
    await click('save');
    assert.equal(saved().summaryApi.savedApiKey, 'sample-session');
    field('savedProvider').value = '会话';
    await click('provider-load');
    assert.equal(field('rememberDirect').checked, false);
    assert.equal(saved().summaryApi.rememberDirect, false);
    assert.ok(!JSON.stringify(saved()).includes('sample-session'));
});

test('受限来源读取 sessionStorage 属性或调用方法抛错时，会话仍能设置、保留、清除', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
    const config = {...provider('denied'), rememberSession:true};
    function denied() { throw new DOMException('Access denied', 'SecurityError'); }
    try {
        for (const spec of [{get:denied}, {value:{getItem:denied, setItem:denied, removeItem:denied}}]) {
            Object.defineProperty(globalThis, 'sessionStorage', {configurable:true, ...spec});
            assert.equal(getSessionApiKey('summary', config), null);
            assert.equal(setSessionApiKey('summary', config, 'sample-A'), true);
            assert.equal(setSessionApiKey('summary', config, undefined), true);
            assert.equal(getSessionApiKey('summary', config), 'sample-A');
            assert.equal(setSessionApiKey('summary', config, null), true);
            assert.equal(getSessionApiKey('summary', config), null);
        }
    } finally {
        if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
        else delete globalThis.sessionStorage;
    }
});


test('设置面板保存、重开、加载命名档和清空输出上限，不影响密钥和向量接口', async()=>{
    const {uiSandbox,field,click,saved,save,profile,env}=await fixture();
    const reopen=()=>{
        uiSandbox.toggleMemoryCenter();
        uiSandbox.openMemoryCenter('settings');
        for(const id of ['mode','apiFormat']) field(id).value=field(id).querySelector('option[selected]').value;
    };
    const cfg={...provider('limit'),apiKey:'fixture-key',rememberDirect:true};
    await save(cfg);
    reopen();
    assert.equal(uiSandbox.root().querySelector('[data-api="vector"] [data-field="maxOutputTokens"]'),null);
    const previous=structuredClone(env.getSettings().vectorApi);
    field('maxOutputTokens').value='8192';
    await click('save');
    assert.equal(saved().summaryApi.maxOutputTokens,8192);
    assert.equal(saved().summaryApi.savedApiKey,'fixture-key');
    assert.deepEqual(saved().vectorApi,previous);
    await profile('save','长输出');
    reopen();
    assert.equal(field('maxOutputTokens').value,'8192');
    field('maxOutputTokens').value='-1';
    await click('save');
    assert.equal(saved().summaryApi.maxOutputTokens,8192);
    field('maxOutputTokens').value='';
    await click('save');
    assert.equal('maxOutputTokens' in saved().summaryApi,false);
    field('savedProvider').value='长输出';
    await click('provider-load');
    assert.equal(saved().summaryApi.maxOutputTokens,8192);
    assert.equal(String(field('maxOutputTokens').value),'8192');
    assert.equal(saved().summaryApi.savedApiKey,'fixture-key');
});
