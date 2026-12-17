// Serialize provider changes. Some hosts defer settings writes, so wait for
// the saved value or the host acknowledgement before activating a change.
let queue = Promise.resolve();
export function enqueueProviderSave(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
}
export async function confirmProviderSettingsSave({ save, subscribe, verify, timeoutMs = 4000, retries = 1 }) {
    let confirmed = false;
    let wake;
    const unsubscribe = subscribe(() => { confirmed = true; wake?.(); });
    try {
        for (let attempt = 0; attempt <= retries; attempt++) {
            let result;
            try { result = await save(); }
            catch { throw new Error('酒馆保存接口配置失败，当前仍使用原配置。请检查连接后重试。'); }
            if (result === false || result?.ok === false) {
                throw new Error('酒馆拒绝保存接口配置，当前仍使用原配置。请检查权限后重试。');
            }
            if (verify ? await verify() : confirmed) return;
            await new Promise(resolve => {
                const timer = setTimeout(() => { wake = undefined; resolve(); }, timeoutMs);
                wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
                if (confirmed) wake();
            });
            if (verify ? await verify() : confirmed) return;
            confirmed = false;
        }
        throw new Error('酒馆尚未确认持久化。当前仍使用原配置，请核对后重试。');
    } finally {
        unsubscribe();
    }
}
