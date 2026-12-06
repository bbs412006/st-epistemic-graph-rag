// Host saves may be deferred. Keep the edited configuration in memory if
// acknowledgement is unavailable, rather than reverting a pending write.
let queue = Promise.resolve();
export function enqueueProviderSave(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
}
export async function confirmProviderSettingsSave({ save, subscribe, timeoutMs = 4000, retries = 1 }) {
    let confirmed = false;
    let wake;
    const unsubscribe = subscribe(() => { confirmed = true; wake?.(); });
    try {
        for (let attempt = 0; attempt <= retries; attempt++) {
            await save();
            if (confirmed) return;
            await new Promise(resolve => {
                const timer = setTimeout(() => { wake = undefined; resolve(); }, timeoutMs);
                wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
                if (confirmed) wake();
            });
            if (confirmed) return;
        }
        throw new Error('酒馆尚未确认持久化；新配置仍保留在内存，请勿刷新页面，稍后重试保存。');
    } finally {
        unsubscribe();
    }
}
