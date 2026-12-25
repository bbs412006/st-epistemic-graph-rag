import { embedTexts as requestEmbeddings, normalizeProviderConfig, resolveProviderApiFormat } from './provider_api.js';

function redactAuth(raw) {
    return String(raw || '未知错误')
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/(x-goog-api-key\s*[:=]\s*)\S+/gi, '$1[redacted]')
        .replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]');
}

export class EmbeddingService {
    constructor(options = {}) {
        this.getConfig = options.getConfig || (() => options.config || { mode: 'disabled' });
        this.cache = new Map();
        this.maxCacheSize = options.maxCacheSize || 600;
        this._lastWarnAt = 0;
        this._space = '';
        this.revision = 0;
        this.dimension = 0;
        this._shapeRevision = 0;
        this._retryAt = 0;
        this.rateRevision = 0;
        this._rateLimitPaceMs = 0;
        this._lastRequestAt = 0;
        this._cleanBatchesAfter429 = 0;
        this._sleep = typeof options.sleep === 'function' ? options.sleep : null;
        this._queries = new Map();
        this._latencies = [];
        this._foreground = new Set();
        this._requests = new Set();
        this.lastFailure = null;
    }

    get rateLimitPaceMs() { return this._rateLimitPaceMs; }

    async _paceWait(ms, signal) {
        if (ms <= 0) return;
        if (signal?.aborted) throw Object.assign(new Error('已停止向量请求'), { name: 'AbortError' });
        if (this._sleep) {
            await this._sleep(ms, signal);
            if (signal?.aborted) throw Object.assign(new Error('已停止向量请求'), { name: 'AbortError' });
            return;
        }
        await new Promise((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(timer);
                reject(Object.assign(new Error('已停止向量请求'), { name: 'AbortError' }));
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    // Also invalidate A → B → A saves while the first A request is in flight.
    // Neither the cache nor work already queued may cross that boundary.
    invalidateConfig() {
        this.revision++;
        this.dimension = 0;
        this._retryAt = 0;
        this._rateLimitPaceMs = 0;
        this._lastRequestAt = 0;
        this._cleanBatchesAfter429 = 0;
        this.lastFailure = null;
        this._queries.clear();
        this._latencies.length = 0;
        for (const job of this._foreground) job.cancel();
        this._foreground.clear();
        this.cache.clear();
        for (const controller of this._requests) controller.abort();
        this._requests.clear();
    }

    _observe(config) {
        const space = config?.mode === 'openai-compatible'
            ? JSON.stringify([config.mode, config.baseUrl, config.model,
                ...(resolveProviderApiFormat(config) === 'google' ? ['google'] : [])])
            : '';
        if (this._space !== space) {
            this._space = space;
            this.invalidateConfig();
        }
        return space;
    }

    get spaceId() {
        try {
            return this._observe(normalizeProviderConfig('vector', this.getConfig()));
        } catch {
            return this._observe(null);
        }
    }

    get enabled() {
        return Boolean(this.spaceId);
    }

    _cacheGet(key) {
        if (!this.cache.has(key)) return undefined;
        const val = this.cache.get(key);
        this.cache.delete(key);
        this.cache.set(key, val);
        return val;
    }

    _cacheSet(key, val) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.maxCacheSize) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(key, val);
    }

    _warnThrottled(err) {
        const now = Date.now();
        if (now - this._lastWarnAt < 60000) return;
        this._lastWarnAt = now;
        const msg = redactAuth(err?.message);
        console.warn('[EpistemicGraphRAG] 向量请求失败，已降级词频检索:', msg);
    }

    _formatError(error) {
        return new Error('向量请求失败：' + redactAuth(error?.message));
    }

    // Until there are three actual query samples, the user's ceiling is the
    // only estimate. Cache hits, connection tests and indexing are not samples.
    // A successful late response can improve the next turn, never the last.
    queryBudget(limit, mode = 'auto') {
        if (mode === 'fixed') return limit;
        if (mode === 'fast') return 0;
        const recent = this._latencies.slice(-12);
        if (recent.length < 3) return limit;
        if (recent.slice(-3).every(ms => ms > limit)) return Math.min(400,limit);
        const useful = recent.filter(ms => ms <= limit).sort((a,b)=>a-b);
        const p90 = useful[Math.ceil(useful.length * .9) - 1];
        // The slowest of 12 samples falls outside P90. Give a newly slower
        // connection room immediately, including recovery after a slow streak.
        const estimate = Math.max(p90, recent[recent.length - 1]);
        return Math.min(limit, Math.max(600, Math.ceil(estimate * 1.18 + 100)));
    }

    get foregroundBusy() { return this._foreground.size > 0; }

    // A full query is identified by the authorised view's final text and
    // connection revision. Share only the result, never a caller's deadline.
    // A late result can populate the cache but cannot edit a submitted turn.
    startQueries(texts, {scope = '', limit = 3000, cacheOnly = false} = {}) {
        const space = this.spaceId, revision = this.revision;
        const lanes = [], fresh = [];
        for (const text of texts) {
            const cached = this._cacheGet(space+'\0'+text);
            if (space && cached?.length && cached.length===this.dimension) {
                lanes.push({source:'cache', ready:cached});
                continue;
            }
            if (cacheOnly) { lanes.push({source:'local'}); continue; }
            const key = JSON.stringify([scope,space,text]);
            const inflight = this._queries.get(key);
            if (inflight) {
                lanes.push({source:'joined', promise:inflight.promise});
                continue;
            }
            if (!space || this._retryAt > Date.now()) {
                lanes.push({source:space?'rate_limit':'disabled'});
                continue;
            }
            let resolve;
            const promise = new Promise(done=>{ resolve=done; });
            const row = {text,key,promise,resolve};
            fresh.push(row);
            this._queries.set(key,row);
            lanes.push({source:'request',promise});
        }
        if (!fresh.length) return lanes;
        const controller = new AbortController();
        const started = Date.now();
        let release, timer, finished = false;
        const done = new Promise(resolve=>{release=resolve;});
        const finish = (rows, failure) => {
            if (finished) return;
            finished=true;
            clearTimeout(timer);
            this._foreground.delete(job);
            release();
            const elapsed=Math.max(0,Date.now()-started);
            const current=revision===this.revision && space===this.spaceId;
            if (current && (rows?.some(Boolean) || failure?.kind==='deadline')) {
                this._latencies.push(elapsed);
                if (this._latencies.length>12) this._latencies.shift();
            }
            fresh.forEach((row,i)=>{
                if (this._queries.get(row.key)===row) this._queries.delete(row.key);
                row.resolve({vector:current ? rows?.[i] || null : null, ms:elapsed,
                    failure:current ? failure : {kind:'changed'}});
            });
        };
        const job = {done, cancel:()=>{
            controller.abort();
            finish(null,{kind:'changed'});
        }};
        this._foreground.add(job);
        // Bound even a transport that ignores abort. Consumers may stop
        // waiting much earlier, with no extra retry or duplicate HTTP call.
        timer=setTimeout(()=>{
            controller.abort();
            finish(null,{kind:'deadline'});
        },limit+3000);
        timer.unref?.();
        const diagnostics={};
        this.embedTexts(fresh.map(r=>r.text),{signal:controller.signal,diagnostics})
            .then(rows=>finish(rows, diagnostics.failure),()=>finish(null,{kind:'network'}));
        return lanes;
    }

    // Never put foreground lookups behind a maintenance batch. A batch
    // already sent can finish. Defer the next one without polling.
    async yieldToQueries(signal) {
        while (this._foreground.size && !signal?.aborted) {
            let onAbort;
            const stop=new Promise(resolve=>{ onAbort=resolve; });
            signal?.addEventListener('abort',onAbort,{once:true});
            try { await Promise.race([stop,...Array.from(this._foreground,job=>job.done)]); }
            finally { signal?.removeEventListener('abort',onAbort); }
        }
    }

    async embedTexts(texts, { strict = false, batchSize = 16, signal, diagnostics, maintenance = false } = {}) {
        if (!Array.isArray(texts) || !texts.length) return [];
        const results = new Array(texts.length).fill(null);
        let config;
        try { config = normalizeProviderConfig('vector', this.getConfig()); }
        catch (error) { this._observe(null); if (strict) throw error; return results; }
        const space = this._observe(config);
        if (!space) {
            if (strict) throw new Error('向量 API 未启用');
            return results;
        }
        if (signal?.aborted) {
            if (strict) throw Object.assign(new Error('已停止向量请求'),{name:'AbortError'});
            return results;
        }
        const {revision, rateRevision, _shapeRevision:shape} = this;
        const pending = new Map();
        let cachedDimension = 0;
        for (let i = 0; i < texts.length; i++) {
            const raw = texts[i];
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const normalized = raw.trim();
            const cacheKey = space + '\0' + normalized;
            const cached = this._cacheGet(cacheKey);
            if (cached && cached.length === this.dimension) {
                cachedDimension = cached.length;
                results[i] = cached;
                continue;
            }
            if (!pending.has(normalized)) pending.set(normalized, []);
            pending.get(normalized).push(i);
        }
        const uniqueTexts = [...pending.keys()];
        if (!uniqueTexts.length) return results;
        const safeBatch = Math.max(1, batchSize | 0);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        signal?.addEventListener('abort', cancel, {once:true});
        this._requests.add(controller);
        const check = () => {
            if (this.spaceId !== space || revision !== this.revision || shape !== this._shapeRevision) {
                throw new Error('向量空间已切换，请重试');
            }
            if (controller.signal.aborted) throw Object.assign(new Error('已停止向量请求'),{name:'AbortError'});
            if (rateRevision !== this.rateRevision || this._retryAt > Date.now()) throw new Error('向量接口限流中，请稍后重试');
        };
        const request = async chunk => {
            if (maintenance && this.foregroundBusy) await this.yieldToQueries(controller.signal);
            check();
            if (this._rateLimitPaceMs > 0 && this._lastRequestAt > 0) {
                const gap = this._rateLimitPaceMs - (Date.now() - this._lastRequestAt);
                if (gap > 0) {
                    await this._paceWait(gap, controller.signal);
                    check();
                }
            }
            this._lastRequestAt = Date.now();
            const rows = await requestEmbeddings(config,chunk,undefined,controller.signal);
            check();
            if (this._rateLimitPaceMs > 0) {
                this._cleanBatchesAfter429++;
                if (this._cleanBatchesAfter429 >= 4) {
                    this._cleanBatchesAfter429 = 0;
                    this._rateLimitPaceMs = this._rateLimitPaceMs <= 600 ? 0 : Math.floor(this._rateLimitPaceMs / 2);
                }
            }
            return rows;
        };
        try {
            const received = [];
            for (let start = 0; start < uniqueTexts.length; start += safeBatch) {
                const chunk = uniqueTexts.slice(start, start + safeBatch);
                try {
                    received.push(...await request(chunk));
                } catch (err) {
                    // Only a provably incomplete batch or an input-size rejection
                    // warrants splitting. A 429, server error or bad index stops
                    // the whole operation, including retries and further chunks.
                    const sizeError = err?.status === 413 || ([400,422].includes(err?.status) && chunk.some(s=>s.length>4000));
                    if ((!sizeError && err?.code !== 'INCOMPLETE_EMBEDDINGS') ||
                        (chunk.length === 1 && !(sizeError && chunk[0].length > 4000))) throw err;
                    for (const item of chunk) {
                        received.push(...await request([sizeError ? item.slice(0,4000) : item]));
                    }
                }
                if (received.slice(start).some(v => v.length !== received[0].length)) {
                    throw new Error('同批向量维度不一致，已拒绝写入');
                }
            }
            check();
            const dimension = received[0].length;
            if (this.dimension && this.dimension !== dimension) {
                this._shapeRevision++;
                this.cache.clear();
            }
            this.dimension = dimension;
            if (cachedDimension && dimension !== cachedDimension) {
                throw new Error('向量维度已变化，请重新补齐向量');
            }
            for (const [i,item] of uniqueTexts.entries()) {
                this._cacheSet(space + '\0' + item, received[i]);
                for (const index of pending.get(item)) results[index] = received[i];
            }
            this.lastFailure = null;
            return results;
        } catch (err) {
            if (signal?.aborted || this.spaceId !== space || this.revision !== revision) {
                if (strict) throw Object.assign(new Error(signal?.aborted ? '已停止向量请求' : '向量空间已切换'),{name:'AbortError'});
                return results.fill(null);
            }
            if (err?.status === 429) {
                this.rateRevision++;
                if (err.retryAfterMs > 0) this._retryAt = Date.now() + err.retryAfterMs;
                this._rateLimitPaceMs = Math.min(5000, Math.max(1200, (this._rateLimitPaceMs || 600) * 2));
                this._cleanBatchesAfter429 = 0;
                this._lastRequestAt = Date.now();
            }
            const status = Number.isInteger(err?.status) ? err.status : 0;
            const timedOut = err?.code === 'TIMEOUT' || err?.code === 'TURN_TIMEOUT' || err?.name === 'TimeoutError' || /timeout|timed out|超时/i.test(String(err?.message || ''));
            const kind = status === 429
                ? 'rate_limit'
                : (status >= 400 ? 'http' : (timedOut ? 'deadline' : (String(err?.message || '').includes('维度') ? 'dimension' : 'network')));
            this.lastFailure = { at: Date.now(), status, kind };
            if (diagnostics) diagnostics.failure = this.lastFailure;
            if (strict) throw this._formatError(err);
            this._warnThrottled(err);
            return results.fill(null);
        } finally {
            signal?.removeEventListener('abort', cancel);
            this._requests.delete(controller);
        }
    }

    async embedText(text, { strict = false, signal } = {}) {
        if (typeof text !== 'string' || !text.trim()) {
            if (strict) throw new Error('无法为无文本内容创建向量');
            return null;
        }
        const vectors = await this.embedTexts([text], { strict, signal });
        return vectors[0];
    }

    async probeLegacySpace(samples, { medianThreshold = 0.985, minThreshold = 0.97, signal } = {}) {
        const probeSamples = Array.isArray(samples)
            ? samples.filter(s => typeof s?.text === 'string' && s.text.trim() && s.embedding?.length).slice(0, 3)
            : [];
        const spaceId = this.spaceId, revision = this.revision;
        if (!spaceId || !probeSamples.length) return { status: 'skipped' };
        let newVecs;
        try {
            newVecs = await this.embedTexts(probeSamples.map(s => s.text), { strict: true, signal });
        } catch (err) {
            return { status: 'error', error: err.message };
        }
        if (signal?.aborted || spaceId !== this.spaceId || revision !== this.revision) return {status:'skipped'};
        for (let i = 0; i < probeSamples.length; i++) {
            if (!newVecs[i] || newVecs[i].length !== probeSamples[i].embedding.length) {
                return { status: 'mismatch', reason: 'dim_mismatch' };
            }
        }
        const cosines = probeSamples.map((s, i) => this.cosineSimilarity(s.embedding, newVecs[i]));
        const sorted = [...cosines].sort((a, b) => a - b);
        const min = sorted[0];
        const mid = sorted.length % 2 === 1
            ? sorted[(sorted.length - 1) >> 1]
            : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
        if (mid >= medianThreshold && min >= minThreshold) {
            return { status: 'matched', spaceId, revision, dimension:newVecs[0].length, cosines };
        }
        return { status: 'mismatch', reason: 'cosine_low', cosines };
    }

    cosineSimilarity(vecA, vecB) {
        if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < vecA.length; i++) {
            dot += vecA[i] * vecB[i]; normA += vecA[i] * vecA[i]; normB += vecB[i] * vecB[i];
        }
        const denom = Math.sqrt(normA) * Math.sqrt(normB);
        return denom === 0 ? 0 : dot / denom;
    }
}
