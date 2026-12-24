// Lightweight typed event bus and snapshot contributor registry.
// Breaks storage -> task-recovery layer inversions and replaces ad-hoc hook
// callbacks with explicit pub/sub subscriptions.

export function createEventBus() {
    const listeners = new Map();
    return {
        on(event, handler) {
            if (!event || typeof handler !== 'function') return () => {};
            let set = listeners.get(event);
            if (!set) {
                set = new Set();
                listeners.set(event, set);
            }
            set.add(handler);
            return () => {
                set.delete(handler);
                if (!set.size) listeners.delete(event);
            };
        },
        once(event, handler) {
            if (!event || typeof handler !== 'function') return () => {};
            const off = this.on(event, (payload) => {
                off();
                handler(payload);
            });
            return off;
        },
        emit(event, payload) {
            const set = listeners.get(event);
            if (!set || !set.size) return 0;
            let count = 0;
            for (const fn of [...set]) {
                try {
                    fn(payload);
                    count++;
                } catch {
                    // Never allow one subscriber failure to break core pipelines.
                }
            }
            return count;
        },
        listenerCount(event) {
            return listeners.get(event)?.size || 0;
        },
        clear(event = '') {
            if (!event) listeners.clear();
            else listeners.delete(event);
        },
    };
}

export function createSnapshotRegistry() {
    const contributors = new Map();
    return {
        add(name, fn) {
            if (!name || typeof fn !== 'function') return () => {};
            contributors.set(String(name), fn);
            return () => {
                if (contributors.get(String(name)) === fn) contributors.delete(String(name));
            };
        },
        remove(name) {
            contributors.delete(String(name));
        },
        has(name) {
            return contributors.has(String(name));
        },
        size() {
            return contributors.size;
        },
        apply(context) {
            let applied = 0;
            for (const fn of contributors.values()) {
                fn(context);
                applied++;
            }
            return applied;
        },
        clear() {
            contributors.clear();
        },
    };
}
