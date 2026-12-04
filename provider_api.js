const sessionKeys = new Map();

export function normalizeProviderConfig(kind, config = {}) {
    const modes = kind === 'summary' ? ['tavern', 'profile', 'openai-compatible'] : ['disabled', 'openai-compatible'];
    const mode = config.mode ?? modes[0];
    if (!modes.includes(mode)) throw new Error('请选择有效的 API 连接方式');
    const out = { mode };
    if (mode === 'profile') {
        out.profileId = String(config.profileId || '').trim();
        if (!out.profileId) throw new Error('请选择一个连接档');
    }
    if (mode === 'openai-compatible') {
        let url;
        try { url = new URL(String(config.baseUrl || '').trim()); } catch { throw new Error('API 地址无效'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('API 地址必须为无凭证、无查询参数的 HTTP(S) 地址');
        url.pathname = url.pathname.replace(/\/+$/, '');
        if (/\/(embeddings|chat\/completions)$/.test(url.pathname)) throw new Error('API 地址填写 base URL，请移除 /embeddings 或 /chat/completions');
        out.baseUrl = url.toString().replace(/\/$/, '');
        out.model = String(config.model || '').trim();
        if (!out.model) throw new Error('请填写模型名称');
    }
    if (config.rememberSession === true) out.rememberSession = true;
    if (kind === 'summary' && typeof config.customSystemPrefix === 'string' && config.customSystemPrefix.trim()) {
        out.customSystemPrefix = config.customSystemPrefix.trim();
    }
    return out;
}

export function detectTransAmKernel(env = globalThis) {
    try {
        if (env?.__taCoreKernel__) return true;
    } catch { /* ignore */ }
    try {
        if (env?.window?.__taCoreKernel__) return true;
    } catch { /* ignore */ }
    try {
        if (env?.window?.top?.__taCoreKernel__) return true;
    } catch { /* ignore cross-origin */ }
    return false;
}

export function buildBackfillSystemPrompt(
    baseRules,
    { mode = 'tavern', customSystemPrefix = '', useTransAmBridge = true, kernelDetected = detectTransAmKernel() } = {}
) {
    const parts = [];
    if (useTransAmBridge !== false && kernelDetected && (mode === 'tavern' || mode === 'profile')) {
        parts.push('[TRANS-AM BIG SUMMARY REQUEST]');
    }
    const prefix = typeof customSystemPrefix === 'string' ? customSystemPrefix.trim() : '';
    if (prefix) parts.push(prefix);
    parts.push(String(baseRules || ''));
    return parts.join('\n');
}

function keyId(kind, config) { const normalized = normalizeProviderConfig(kind, config); return kind + ':' + (normalized.baseUrl || ''); }
function sessionStorageKey(id) { return 'eg_session_key_' + id; }

function readSessionKey(id, config) {
    const mem = sessionKeys.get(id);
    if (mem) return mem;
    if (config?.rememberSession === true && typeof sessionStorage !== 'undefined') {
        try {
            const stored = sessionStorage.getItem(sessionStorageKey(id));
            if (typeof stored === 'string' && stored.trim()) {
                const trimmed = stored.trim();
                sessionKeys.set(id, trimmed);
                return trimmed;
            }
        } catch { /* ignore storage access errors */ }
    }
    return undefined;
}

export function setSessionApiKey(kind, config, key) {
    const id = keyId(kind, config);
    if (key === undefined) {
        if (typeof sessionStorage !== 'undefined') {
            try {
                if (config?.rememberSession === true) {
                    const mem = sessionKeys.get(id);
                    if (mem) sessionStorage.setItem(sessionStorageKey(id), mem);
                } else {
                    sessionStorage.removeItem(sessionStorageKey(id));
                }
            } catch { /* ignore */ }
        }
        return sessionKeys.has(id);
    }
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (!trimmed) {
        if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(sessionStorageKey(id)); } catch { /* ignore */ }
        }
        return sessionKeys.delete(id);
    }
    sessionKeys.set(id, trimmed);
    if (typeof sessionStorage !== 'undefined') {
        try {
            if (config?.rememberSession === true) sessionStorage.setItem(sessionStorageKey(id), trimmed);
            else sessionStorage.removeItem(sessionStorageKey(id));
        } catch { /* ignore */ }
    }
    return true;
}

function createAbortError(message = '操作已中止') {
    if (typeof DOMException === 'function') {
        return new DOMException(message, 'AbortError');
    }
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function hasExplicitResponseLength(responseLength) {
    return typeof responseLength === 'number' && Number.isFinite(responseLength) && responseLength > 0;
}

function setupAbortAndTimeout(signal, timeoutMs) {
    if (signal?.aborted) {
        throw createAbortError('已停止生成');
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const listeners = [];

    const onExternalAbort = () => {
        controller?.abort(signal.reason || createAbortError('已停止生成'));
    };
    if (signal && controller) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
        listeners.push(() => signal.removeEventListener('abort', onExternalAbort));
    }

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            controller?.abort(new Error('TIMEOUT'));
        }, timeoutMs);
    }

    return {
        signal: controller?.signal || signal,
        isTimedOut: () => timedOut,
        isAborted: () => Boolean(signal?.aborted),
        cleanup() {
            if (timer !== null) clearTimeout(timer);
            for (const off of listeners) off();
        },
    };
}

async function runWithAbortAndTimeout(fn, { signal, timeoutMs, timeoutMessage }) {
    const guard = setupAbortAndTimeout(signal, timeoutMs);
    const activeSignal = guard.signal;
    const rawPromise = Promise.resolve().then(() => fn(activeSignal));
    rawPromise.catch(() => {});

    if (!activeSignal) {
        try {
            return await rawPromise;
        } finally {
            guard.cleanup();
        }
    }

    let onAbort;
    const abortPromise = new Promise((_, reject) => {
        onAbort = () => {
            if (guard.isTimedOut()) reject(new Error(timeoutMessage));
            else reject(createAbortError('已停止生成'));
        };
        if (activeSignal.aborted) onAbort();
        else activeSignal.addEventListener('abort', onAbort, { once: true });
    });

    try {
        return await Promise.race([rawPromise, abortPromise]);
    } catch (error) {
        if (guard.isTimedOut()) throw new Error(timeoutMessage);
        if (guard.isAborted()) throw createAbortError('已停止生成');
        throw error;
    } finally {
        if (onAbort) activeSignal.removeEventListener('abort', onAbort);
        guard.cleanup();
    }
}

function extractTextFromParts(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map(part => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object') {
                if (typeof part.text === 'string') return part.text;
                if (typeof part.content === 'string') return part.content;
            }
            return '';
        })
        .join('');
}

function extractChoiceText(data) {
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    const text = (
        extractTextFromParts(msg?.content) ||
        (typeof choice?.text === 'string' ? choice.text : '') ||
        (typeof data?.content === 'string' ? data.content : '')
    ).trim();
    if (text) return text;
    const reasoning = (
        extractTextFromParts(msg?.reasoning_content) ||
        extractTextFromParts(msg?.reasoning) ||
        (typeof choice?.reasoning_content === 'string' ? choice.reasoning_content : '') ||
        (typeof choice?.reasoning === 'string' ? choice.reasoning : '')
    ).trim();
    if (reasoning) {
        throw new Error('模型仅返回思考过程，未输出正文 JSON（请检查模型输出上限或改用非思考模型）');
    }
    return '';
}

async function compatibleRequest(kind, config, payload, keyOverride, signal) {
    const id = keyId(kind, config);
    const key = keyOverride === undefined ? readSessionKey(id, config) : (typeof keyOverride === 'string' && keyOverride.trim() ? keyOverride.trim() : null);
    const prefix = new URL(config.baseUrl).pathname === '/' ? '/v1' : '';
    const url = config.baseUrl + prefix + (kind === 'summary' ? '/chat/completions' : '/embeddings');
    const response = await fetch(url, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        ...(signal ? { signal } : {}),
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
        body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error('API 请求失败 (HTTP ' + response.status + ')');
    try { return await response.json(); }
    catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
}

export async function generateSummary(config, { systemPrompt = '', prompt = '', responseLength = undefined, signal = undefined, timeoutMs = 300000 } = {}, ctx = {}, keyOverride) {
    const normalized = normalizeProviderConfig('summary', config);
    const hasExplicitLength = hasExplicitResponseLength(responseLength);
    const timeoutSec = Math.max(1, Math.round((Number(timeoutMs) || 300000) / 1000));

    if (normalized.mode === 'tavern') {
        if (typeof ctx.generateRaw !== 'function') throw new Error('当前上下文不支持酒馆原生生成');
        const rawOpts = { systemPrompt, prompt, trimNames: false };
        if (hasExplicitLength) rawOpts.responseLength = responseLength;
        const content = await runWithAbortAndTimeout(
            () => ctx.generateRaw(rawOpts),
            { signal, timeoutMs, timeoutMessage: `酒馆主接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或反代超时设置` }
        );
        if (typeof content !== 'string' || !content.trim()) {
            throw new Error('酒馆主接口返回为空（可能上游超时或思考链占满输出）');
        }
        return content;
    }

    if (normalized.mode === 'profile') {
        const service = ctx.ConnectionManagerRequestService;
        if (!service?.sendRequest || !normalized.profileId) throw new Error('当前酒馆未提供所选连接档请求服务');
        const maxTokens = hasExplicitLength ? responseLength : undefined;
        const result = await runWithAbortAndTimeout(
            effectiveSignal => service.sendRequest(
                normalized.profileId,
                [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
                maxTokens,
                { includePreset: false, includeInstruct: false, stream: false },
                effectiveSignal
            ),
            { signal, timeoutMs, timeoutMessage: `连接档请求等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度` }
        );
        const content = typeof result === 'string' ? result : result?.content;
        if (typeof content !== 'string' || !content.trim()) throw new Error('连接档未返回文本');
        return content;
    }

    const payload = {
        model: normalized.model,
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
        stream: false
    };
    if (hasExplicitLength) payload.max_tokens = responseLength;
    const data = await runWithAbortAndTimeout(
        effectiveSignal => compatibleRequest('summary', normalized, payload, keyOverride, effectiveSignal),
        { signal, timeoutMs, timeoutMessage: `自定义接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或接口地址` }
    );
    const text = extractChoiceText(data);
    if (typeof text !== 'string' || !text.trim()) throw new Error('API 未返回文本');
    return text;
}

export async function embedTexts(config, inputs, keyOverride) {
    const normalized = normalizeProviderConfig('vector', config);
    if (normalized.mode !== 'openai-compatible') return null;
    if (!Array.isArray(inputs) || !inputs.length) return [];
    const data = await compatibleRequest('vector', normalized, { model: normalized.model, input: inputs }, keyOverride);
    const rows = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)) : [];
    if (rows.length !== inputs.length) throw new Error('API 未返回有效向量');
    return rows.map(row => {
        const vector = row?.embedding;
        if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw new Error('API 未返回有效向量');
        return new Float32Array(vector);
    });
}

export async function embedText(config, text, keyOverride) {
    const vectors = await embedTexts(config, [text], keyOverride);
    return vectors ? vectors[0] : null;
}

export async function testProviderApi(kind, config, ctx = {}, keyOverride) {
    const normalized = normalizeProviderConfig(kind, config);
    if (kind === 'summary') await generateSummary(normalized, { systemPrompt: 'Return only the supplied token.', prompt: 'SYNTHETIC_LOCAL_TEST', responseLength: 32, timeoutMs: 30000 }, ctx, keyOverride);
    else {
        const vector = await embedText(normalized, 'SYNTHETIC_LOCAL_TEST', keyOverride);
        if (!vector) throw new Error('向量 API 未启用');
        return '连接成功（向量维数 ' + vector.length + '）';
    }
    return '连接成功';
}
