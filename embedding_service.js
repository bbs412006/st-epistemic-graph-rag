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
    }

    get spaceId() {
        try {
            const config = normalizeProviderConfig('vector', this.getConfig());
            if (config.mode !== 'openai-compatible') return '';
            const format = resolveProviderApiFormat(config);
            return format === 'google'
                ? JSON.stringify([config.mode, config.baseUrl, config.model, 'google'])
                : JSON.stringify([config.mode, config.baseUrl, config.model]);
        } catch {
            return '';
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

    async embedTexts(texts, { strict = false, batchSize = 16 } = {}) {
        if (!Array.isArray(texts) || !texts.length) return [];
        const results = new Array(texts.length).fill(null);
        let config;
        try { config = normalizeProviderConfig('vector', this.getConfig()); }
        catch (error) { if (strict) throw error; return results; }
        if (config.mode !== 'openai-compatible') {
            if (strict) throw new Error('向量 API 未启用');
            return results;
        }
        const space = this.spaceId;
        const pending = new Map();
        for (let i = 0; i < texts.length; i++) {
            const raw = texts[i];
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const normalized = raw.trim();
            const cacheKey = space + '\0' + normalized;
            const cached = this._cacheGet(cacheKey);
            if (cached) {
                results[i] = cached;
                continue;
            }
            if (!pending.has(normalized)) pending.set(normalized, []);
            pending.get(normalized).push(i);
        }
        const uniqueTexts = [...pending.keys()];
        const safeBatch = Math.max(1, batchSize | 0);
        for (let start = 0; start < uniqueTexts.length; start += safeBatch) {
            const chunk = uniqueTexts.slice(start, start + safeBatch);
            try {
                const vectors = await requestEmbeddings(config, chunk);
                for (let j = 0; j < chunk.length; j++) {
                    const vec = vectors[j];
                    this._cacheSet(space + '\0' + chunk[j], vec);
                    for (const idx of pending.get(chunk[j])) results[idx] = vec;
                }
            } catch (err) {
                const isAuthErr = /HTTP\s+(401|403)\b/i.test(String(err?.message || ''));
                if (isAuthErr) {
                    if (strict) throw this._formatError(err);
                    this._warnThrottled(err);
                    continue;
                }
                for (const item of chunk) {
                    try {
                        const input = item.length > 4000 ? item.slice(0, 4000) : item;
                        const single = await requestEmbeddings(config, [input]);
                        const vec = single?.[0] || null;
                        if (vec) {
                            this._cacheSet(space + '\0' + item, vec);
                            for (const idx of pending.get(item)) results[idx] = vec;
                        }
                    } catch (itemErr) {
                        if (item.length > 4000) {
                            try {
                                const truncated = await requestEmbeddings(config, [item.slice(0, 4000)]);
                                const vec = truncated?.[0] || null;
                                if (vec) {
                                    this._cacheSet(space + '\0' + item, vec);
                                    for (const idx of pending.get(item)) results[idx] = vec;
                                    continue;
                                }
                            } catch { /* fall through */ }
                        }
                        if (strict) throw this._formatError(itemErr);
                        this._warnThrottled(itemErr);
                    }
                }
            }
        }
        return results;
    }

    async embedText(text, { strict = false } = {}) {
        if (typeof text !== 'string' || !text.trim()) {
            if (strict) throw new Error('无法为无文本内容创建向量');
            return null;
        }
        const vectors = await this.embedTexts([text], { strict });
        return vectors[0];
    }

    async probeLegacySpace(samples, { medianThreshold = 0.985, minThreshold = 0.97 } = {}) {
        const probeSamples = Array.isArray(samples)
            ? samples.filter(s => typeof s?.text === 'string' && s.text.trim() && s.embedding?.length).slice(0, 3)
            : [];
        if (!this.enabled || !probeSamples.length) return { status: 'skipped' };
        let newVecs;
        try {
            newVecs = await this.embedTexts(probeSamples.map(s => s.text), { strict: true });
        } catch (err) {
            return { status: 'error', error: err.message };
        }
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
            return { status: 'matched', spaceId: this.spaceId, cosines };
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
