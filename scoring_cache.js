// In-memory deduplication for independent precision and post-reply scoring
// caches. Keys contain only a digest of the scoring input after canonicalization.
const SENSITIVE_OR_THRESHOLD_KEYS = new Set([
    'apiKey', 'savedApiKey', 'vault', 'minScore', 'headers',
    'Authorization', 'authorization', 'x-goog-api-key', 'x-api-key'
]);

function canonicalizeForHash(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalizeForHash);
    const out = {};
    for (const key of Object.keys(value).sort()) {
        if (SENSITIVE_OR_THRESHOLD_KEYS.has(key)) continue;
        const v = value[key];
        if (v !== undefined) out[key] = canonicalizeForHash(v);
    }
    return out;
}

const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

function encodeUtf8Bytes(str) {
    if (typeof TextEncoder === 'function') {
        return new TextEncoder().encode(str);
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let cp = str.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
                i++;
            }
        }
        if (cp < 0x80) out.push(cp);
        else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return new Uint8Array(out);
}

function sha256HexSync(str) {
    const bytes = encodeUtf8Bytes(str);
    const bitLen = bytes.length * 8;
    const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let off = 0; off < paddedLen; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const x = w[i - 15], y = w[i - 2];
            const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
            const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

export async function stableDigestHex(payload) {
    const serialized = JSON.stringify(canonicalizeForHash(payload));
    return sha256HexSync(serialized);
}

export function makeAbortError(message = 'Aborted') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

/**
 * 内存 LRU 缓存 + 在途请求并发去重器
 * - 相同 key 的并发调用共享同一上游请求；
 * - 只有当所有等待方都 abort 时，才 abort 上游控制器；
 * - 失败/中止的结果绝不写入缓存。
 */
export function createDeduplicatedLruCache({ maxEntries = 16 } = {}) {
    const limit = Math.max(1, Number(maxEntries) || 16);
    const cache = new Map();    // key -> value
    const inFlight = new Map(); // key -> { waiters: Set<waiter>, upstreamController }

    function touchGet(key) {
        if (!cache.has(key)) return undefined;
        const val = cache.get(key);
        cache.delete(key);
        cache.set(key, val);
        return val;
    }

    function putLru(key, value) {
        if (cache.has(key)) cache.delete(key);
        cache.set(key, value);
        while (cache.size > limit) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
    }

    function clear(prefix = '') {
        for (const entry of [...inFlight.values()]) {
            if (prefix && !String(entry.key).startsWith(prefix)) continue;
            entry.invalidate();
        }
        if (!prefix) {
            cache.clear();
            return;
        }
        for (const k of [...cache.keys()]) {
            if (String(k).startsWith(prefix)) cache.delete(k);
        }
    }

    async function run(key, taskFn, { signal = null, forceRefresh = false } = {}) {
        if (signal?.aborted) throw makeAbortError();
        if (!forceRefresh && cache.has(key)) {
            return { value: touchGet(key), cached: true, deduped: false };
        }

        let entry = !forceRefresh ? inFlight.get(key) : null;
        const joinedExisting = Boolean(entry);
        let shouldStartUpstream = false;
        let settleAll = null;
        if (!entry) {
            const upstreamController = typeof AbortController === 'function' ? new AbortController() : null;
            entry = {
                waiters: new Set(),
                upstreamController,
                key, flightKey: forceRefresh ? Symbol() : key,
                settled: false
            };
            // Forced work also participates in invalidation, without replacing
            // the upstream shared by unrelated waiters for this key.
            inFlight.set(entry.flightKey, entry);
            entry.invalidate = () => {
                settleAll(false, new Error('Expired cache entry'));
                upstreamController?.abort();
            };
            shouldStartUpstream = true;
            settleAll = (ok, payload) => {
                if (entry.settled) return;
                entry.settled = true;
                inFlight.delete(entry.flightKey);
                if (ok) {
                    putLru(key, payload);
                }
                for (const w of [...entry.waiters]) {
                    w.cleanup();
                    if (ok) w.resolve({ value: payload, cached: false, deduped: w.deduped });
                    else w.reject(payload);
                }
                entry.waiters.clear();
            };
        }

        const waiterPromise = new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(makeAbortError());
                return;
            }
            const waiter = {
                resolve,
                reject,
                deduped: joinedExisting,
                cleanup: () => {}
            };
            if (signal && typeof signal.addEventListener === 'function') {
                const onAbort = () => {
                    waiter.cleanup();
                    entry.waiters.delete(waiter);
                    if (entry.waiters.size === 0 && !entry.settled) {
                        // Codex #14 修复：最后一个等待方取消时立即标为已结束，阻止忽略 abort 的上游任务晚到写入 LRU
                        entry.settled = true;
                        inFlight.delete(entry.flightKey);
                        try { entry.upstreamController?.abort(); } catch { /* ignore */ }
                    }
                    reject(makeAbortError());
                };
                signal.addEventListener('abort', onAbort, { once: true });
                waiter.cleanup = () => {
                    try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
                };
            }
            entry.waiters.add(waiter);
        });

        if (shouldStartUpstream && settleAll) {
            try {
                Promise.resolve(taskFn(entry.upstreamController?.signal || null)).then(
                    (res) => settleAll(true, res),
                    (err) => settleAll(false, err)
                );
            } catch (syncErr) {
                settleAll(false, syncErr);
            }
        }

        return waiterPromise;
    }

    return {
        run,
        clear,
        has: (k) => cache.has(k),
        size: () => cache.size,
        inFlightCount: () => inFlight.size
    };
}
