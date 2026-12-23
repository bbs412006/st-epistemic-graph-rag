// Dependencies are checked before admission. Do not hold a graph write lock
// while waiting for an external stage or for a subsequent model request.
const priorities = {graph:0,profiles:1,judge:2,chapter:2,quality:2,vector:3};
export async function dispatchTurns(batch,onIdle) {
    let picked=0;
    while (batch.queue.length) {
        let index=0;
        // Let new extraction pass pending maintenance; reserve every fourth
        // opportunity for the oldest job to avoid starving a long-running chat.
        if (++picked % 4) {
            for (let i=1;i<batch.queue.length;i++) {
                if (batch.queue[i].priority<batch.queue[index].priority) index=i;
            }
        }
        const [entry]=batch.queue.splice(index,1);
        // A failing cleanup must not strand the queue or skip the idle signal.
        try {
            let value;
            try { value=await entry.run(); }
            finally { entry.release?.(); }
            entry.resolve(value);
        } catch (err) { entry.reject(err); }
    }
    onIdle(batch);
    batch.finish();
}
export function taskPriority(phase) { return priorities[phase] ?? 2; }

export function runOnce(registry,key,run) {
    if (registry.has(key)) return registry.get(key);
    const work=run().finally(()=>{ if (registry.get(key)===work) registry.delete(key); });
    registry.set(key,work);
    return work;
}
