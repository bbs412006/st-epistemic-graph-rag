// Only the host knows the installed remote, selected ref and Git credentials.
// Resolve the exact folder of this module. Some WebViews load it from a blob,
// in which case we can only use a matching entry in the host's registry.
export function installedExtension(types, defaultFolder, moduleUrl = import.meta.url) {
    let folder = defaultFolder;
    try {
        const url = new URL(moduleUrl);
        const match = url.pathname.match(/\/third-party\/([^/]+)\/[^/]+\.js$/);
        if (match) folder = decodeURIComponent(match[1]);
        else if (url.protocol !== 'blob:') return null;
    } catch { return null; }
    if (!folder || folder !== folder.trim() || /[\\/:*?"<>|\x00-\x1f]|\.$/.test(folder)) return null;
    const type = types?.['third-party/' + folder] ?? types?.[folder];
    if (type !== 'local' && type !== 'global') return null;
    return { extensionName: folder, global: type === 'global' };
}

const validHash = value => typeof value === 'string' && /^[\da-f]{7,64}$/i.test(value);
const sameCommit = (a, b) => a.startsWith(b) || b.startsWith(a);

function failureMessage(error, installing) {
    const action = installing ? '更新' : '检查更新';
    if (error?.name === 'AbortError') return action + '超时，请稍后点版本号重新检查。';
    if ([401, 403].includes(error?.status)) return '酒馆拒绝了请求，请检查扩展管理权限和仓库访问权限。';
    if (error?.status === 404) return '酒馆未找到此扩展或更新接口，请到扩展管理中检查。';
    const status = Number.isInteger(error?.status) ? '（HTTP ' + error.status + '）' : '';
    return action + '失败' + status + '，请检查网络和仓库访问权限，点版本号重试。';
}

export function createExtensionUpdater({
    target, headers, request = (...args) => fetch(...args), now = Date.now,
    checkTimeout = 20000, installTimeout = 120000,
}) {
    let state = { status: 'idle' };
    let nextCheck = 0, inFlight = null, checkedTarget = '', commit = '';

    async function run(installing) {
        const controller = new AbortController();
        let timeout;
        try {
            const destination = target();
            if (!destination) return { status: 'error', message: '无法确认哈罗的安装位置，请在酒馆扩展管理中检查更新。' };
            const body = JSON.stringify(destination);
            if (installing && checkedTarget !== body) {
                return { status: 'error', message: '安装位置已更改，请点版本号重新检查。' };
            }
            const endpoint = installing ? '/api/extensions/update' : '/api/extensions/version';
            // Tauri's JS bridge may ignore abort. Bound the wait including
            // body parsing, and never act on a late or malformed reply.
            const deadline = new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    controller.abort();
                    reject(controller.signal.reason);
                }, installing ? installTimeout : checkTimeout);
            });
            const response = await Promise.race([request(endpoint, {
                method: 'POST', headers: headers(), body, credentials: 'same-origin',
                redirect: 'error', cache: 'no-store', signal: controller.signal,
            }), deadline]);
            if (!response.ok) return { status: 'error', message: failureMessage(response, installing) };
            const result = await Promise.race([response.json(), deadline]);
            if (typeof result?.isUpToDate !== 'boolean' || result.error) throw Error();
            if (installing) {
                // Both ST and Tauri return whether it was current BEFORE the pull.
                if (!validHash(result.shortCommitHash)) throw Error();
                if (!sameCommit(commit, result.shortCommitHash)) return { status: 'ready' };
                if (!result.isUpToDate) throw Error();
                return { status: 'current' };
            }
            if (!result.currentCommitHash && result.remoteUrl === '' && !result.currentBranchName) {
                return { status: 'unmanaged' };
            }
            if (!validHash(result.currentCommitHash) || !result.remoteUrl || !result.currentBranchName) throw Error();
            // An update may have finished in the host after a connection loss.
            if (checkedTarget === body && !sameCommit(commit, result.currentCommitHash)) return { status: 'ready' };
            checkedTarget = body;
            commit = result.currentCommitHash;
            return { status: result.isUpToDate ? 'current' : 'available' };
        } catch (error) {
            // Host error bodies and remote URLs may contain private credentials.
            return { status: 'error', message: failureMessage(error, installing) };
        } finally {
            clearTimeout(timeout);
        }
    }

    function start(installing) {
        state = { status: installing ? 'installing' : 'checking' };
        inFlight = run(installing).then(result => {
            state = result;
            nextCheck = now() + (result.status === 'error' ? 30000 : 600000);
            inFlight = null;
            return state;
        });
        return inFlight;
    }

    return {
        get state() { return state; },
        check(force = false) {
            if (inFlight) return inFlight;
            if (state.status === 'ready' || (!force && now() < nextCheck)) return Promise.resolve(state);
            return start(false);
        },
        install() {
            if (inFlight) return inFlight;
            return state.status === 'available' ? start(true) : Promise.resolve(state);
        },
    };
}
