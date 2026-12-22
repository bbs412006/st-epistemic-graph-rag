import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionUpdater, installedExtension } from '../extension_update.js';

const source = {
    currentBranchName: 'dev', currentCommitHash: '1234567'.padEnd(40, 'a'),
    isUpToDate: false, remoteUrl: 'https://private-token@repo.invalid/haro',
};
const target = () => ({ extensionName: 'Haro-dev', global: true });
const headers = () => ({ 'X-CSRF-Token': 'session', 'Content-Type': 'application/json' });
const updater = (request, options) => createExtensionUpdater({ target, headers, request, ...options });
const success = { shortCommitHash: 'abcde77', isUpToDate: false };

test('更新仅定位确切安装目录，区分用户与全局安装，不匹配同名后缀或越级路径', () => {
    const types = { 'third-party/Haro-dev': 'global', 'third-party/Haro': 'local', clone: 'local' };
    const url = name => 'https://host.invalid/scripts/extensions/third-party/' + name + '/extension_update.js?v=2';
    assert.deepEqual(installedExtension(types, 'Haro', url('Haro-dev')), target());
    assert.deepEqual(installedExtension(types, 'Haro', 'blob:https://host.invalid/id'), { extensionName: 'Haro', global: false });
    assert.deepEqual(installedExtension(types, '', url('clone')), { extensionName: 'clone', global: false });
    for (const folder of ['dev', 'xHaro', '..%2fHaro', '%5CHaro', '%ff', 'other']) {
        assert.equal(installedExtension(types, 'Haro', url(folder)), null);
    }
    assert.equal(installedExtension(types, 'Haro', url('nested/child')), null);
    assert.equal(installedExtension({ Haro: 'system' }, 'Haro', url('Haro')), null);
    assert.equal(installedExtension(undefined, 'Haro', url('Haro')), null);
});

test('打开面板只检查一次，十分钟缓存可手动绕过，重复点击只安装一次', async () => {
    let clock = 0;
    const calls = [];
    const u = updater(async (url, options) => {
        calls.push(url);
        assert.deepEqual(options.headers, headers());
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'same-origin');
        assert.deepEqual(JSON.parse(options.body), target());
        return Response.json(url.endsWith('/version') ? source : success);
    }, { now: () => clock });
    assert.equal((await u.install()).status, 'idle');
    const check = u.check();
    assert.equal(u.state.status, 'checking');
    assert.equal(u.check(true), check);
    assert.equal(u.install(), check);
    assert.deepEqual(await check, { status: 'available' });
    clock += 599999;
    await u.check();
    assert.equal(calls.length, 1);
    clock++;
    await u.check();
    await u.check(true);
    assert.deepEqual(calls, Array(3).fill('/api/extensions/version'));
    const install = u.install();
    assert.equal(u.state.status, 'installing');
    assert.equal(u.install(), install);
    assert.equal(u.check(), install);
    assert.deepEqual(await install, { status: 'ready' });
    assert.equal((await u.install()).status, 'ready');
    assert.equal((await u.check(true)).status, 'ready');
    assert.deepEqual(calls.slice(3), ['/api/extensions/update']);
});

test('无仓库来源、已是最新、接口响应异常时均不发安装请求', async () => {
    for (const [response, status] of [
        [{ currentBranchName: '', currentCommitHash: '', isUpToDate: true, remoteUrl: '' }, 'unmanaged'],
        [{ ...source, isUpToDate: true }, 'current'],
        [{ ...source, isUpToDate: 'false' }, 'error'],
        [null, 'error'], [{ isUpToDate: false }, 'error'], [{ ...source, currentCommitHash: 'unknown' }, 'error'],
    ]) {
        let calls = 0;
        const u = updater(() => { calls++; return Response.json(response); });
        assert.equal((await u.check()).status, status);
        assert.equal((await u.install()).status, status);
        assert.equal(calls, 1);
    }
});

test('安装位置或范围发生变化时中止，不能借用另一份安装的检查结果', async () => {
    let current = target(), calls = 0;
    const u = updater(() => { calls++; return Response.json(source); }, { target: () => current });
    await u.check();
    current = { ...current, global: false };
    assert.equal((await u.install()).status, 'error');
    current = null;
    assert.equal((await u.check(true)).status, 'error');
    assert.equal(calls, 1);
});

test('安装返回未变化、缺少提交、权限错误、无效 JSON 时不刷新，也不展示凭据', async () => {
    for (const [response, status] of [
        [Response.json({ isUpToDate: true, shortCommitHash: '1234567' }), 'current'],
        [Response.json({ isUpToDate: false, shortCommitHash: '1234567' }), 'error'],
        [Response.json({ isUpToDate: false, shortCommitHash: 'unknown' }), 'error'],
        [Response.json({ ...success, error: source.remoteUrl }), 'error'],
        [new Response(source.remoteUrl, { status: 403 }), 'error'],
        [new Response('<html>private-token</html>'), 'error'],
    ]) {
        const u = updater(url => url.endsWith('/version') ? Response.json(source) : response);
        await u.check();
        assert.equal((await u.install()).status, status);
        assert.doesNotMatch(JSON.stringify(u.state), /private-token/);
    }
});

test('检查超时后可主动重试，缓存失败 30 秒，忽略迟到的响应', async () => {
    let release, clock = 0, count = 0, signal;
    const u = updater((_, options) => {
        if (++count > 1) return Response.json(source);
        signal = options.signal;
        return new Promise(resolve => { release = resolve; });
    }, { now: () => clock, checkTimeout: 20 });
    assert.match((await u.check()).message, /超时/);
    assert.ok(signal.aborted);
    clock = 29999;
    assert.equal((await u.check()).status, 'error');
    assert.equal((await u.check(true)).status, 'available');
    release(Response.json({ ...source, isUpToDate: true }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(u.state, { status: 'available' });
});

test('更新回包丢失后先核实版本，已安装时允许刷新，不再次拉取', async () => {
    let applied = false;
    const u = updater(url => {
        if (url.endsWith('/update')) {
            applied = true;
            return { ok: true, json: () => new Promise(() => {}) };
        }
        return Response.json(applied ? { ...source, isUpToDate: true, currentCommitHash: 'abcde77' } : source);
    }, { installTimeout: 20 });
    await u.check();
    assert.equal((await u.install()).status, 'error');
    assert.equal((await u.install()).status, 'error');
    assert.equal((await u.check(true)).status, 'ready');
});
