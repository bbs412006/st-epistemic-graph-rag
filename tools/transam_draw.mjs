/**
 * The draw is private to the preset. Never register a native ST tool,
 * modify ToolManager or touch chat history to carry an intermediate result.
 * These functions are embedded in the two Tavern Helper scripts.
 */
export function privateDecision({ context, allowed, enabled, getOwner, action, name, parameters, activeGate, settledGate }) {
    const tool = {type:'function', function:{
        name, parameters,
        description:'Randomly draw unresolved consequential NPC or player branches in one batch via decisions[]. Call alone before writing. Skip the tool if a sole credible action fits.',
    }};
    function canStart() {
        const owner = getOwner();
        return !!owner && !owner.inFlight && enabled() && context()?.chatCompletionSettings?.function_calling !== false;
    }
    function start(body) {
        if (!canStart()) return;
        const ctx = context(), owner = getOwner();
        // A different extension can restore an older tool definition. Keep one
        // copy on the first request and none on the continuation.
        const original = (Array.isArray(body.tools) ? body.tools : [])
            .filter(t => (t?.function?.name || t?.name) !== name);
        const id = ctx.getCurrentChatId?.() ?? ctx.chatId;
        const { chat, characterId } = ctx;
        const user = ctx.chat?.findLast(m => m.is_user && !m.is_system);
        const text = user?.mes, swipe = user?.swipe_id;
        const current = () => {
            const live = context();
            return owner === getOwner() && chat === live?.chat && characterId === live?.characterId
                && id === (live.getCurrentChatId?.() ?? live.chatId)
                && user === live.chat?.findLast(m => m.is_user && !m.is_system)
                && user?.mes === text && user?.swipe_id === swipe && allowed();
        };
        owner.inFlight = true;
        return {
            first: { ...body, tools:[...original,tool], tool_choice:'auto' },
            async follow(calls, signal) {
                const check = () => {
                    if (signal?.aborted || !current()) throw new DOMException('抽签已取消或聊天已改变', 'AbortError');
                };
                const requests = [], results = [], ids = new Set();
                for (const call of calls) {
                    check();
                    const arg = call.args;
                    let id = call.id || '';
                    if (!id || ids.has(id)) id = 'call_ta_' + Date.now().toString(36) + '_' + requests.length;
                    while (ids.has(id)) id += '_';
                    ids.add(id);
                    let parsed;
                    try { parsed = typeof arg === 'string' ? JSON.parse(arg) : arg; }
                    catch { parsed = null; }
                    const result = await action(parsed);
                    check();
                    const fn = { name, arguments: parsed ? (typeof arg === 'string' ? arg : JSON.stringify(arg)) : '{}' };
                    requests.push({ id, type:'function', function:fn, ...(call.signature ? {signature:call.signature} : {}) });
                    results.push({ role:'tool', tool_call_id:id, content:result });
                }
                const settle = text => text.replaceAll(activeGate, settledGate)
                    .replace(/<ta_rule_decision_tool\b[^>]*>[\s\S]*?<\/ta_rule_decision_tool>/g, settledGate);
                const messages = body.messages.map(m => {
                    if (m.role === 'tool') return m;
                    if (typeof m.content === 'string') return {...m, content:settle(m.content)};
                    if (Array.isArray(m.content)) return {...m, content:m.content.map(p =>
                        p?.type === 'text' && typeof p.text === 'string' ? {...p,text:settle(p.text)} : p)};
                    return m;
                });
                // Keep trailing preset instructions behind the complete call/result group.
                let i = messages.length;
                while (i && messages[i-1].role === 'system') i--;
                const assistant = {role:'assistant', content:null, tool_calls:requests};
                const settings = ctx.chatCompletionSettings;
                if (calls[0]?.reasoning && settings?.show_thoughts &&
                    ['openrouter','custom'].includes(settings.chat_completion_source) &&
                    ['active_chain','since_last_user'].includes(settings.tool_reasoning_mode)) {
                    assistant.reasoning = calls[0].reasoning;
                }
                messages.splice(i, 0, assistant, ...results);
                if (['makersuite','vertexai'].includes(body.chat_completion_source)) {
                    messages.push({role:'user',content:'[Continue story]'});
                }
                check();
                const next = { ...body, messages };
                if (original.length) next.tools = original;
                else { delete next.tools; delete next.tool_choice; }
                return next;
            },
        };
    }
    return {start, canStart};
}

// Inspect the decoded completion before SillyTavern receives a Response.
// The original response remains untouched for direct prose or unrelated tools.
export async function readPrivateDecision(response, signal) {
    if (!response?.ok || !response.body) return [];
    const slots = new Map();
    let prose = '', reasoning = '', closed = false, googleIndex = 0;
    const collect = (item, index, delta = false) => {
        const fn = item?.function || item?.functionCall || item;
        if (!fn) return;
        const key = item.index ?? index;
        const previous = slots.get(key) || { name:'', args:'', id:'' };
        const value = fn.arguments ?? fn.args ?? fn.input;
        if (typeof item.id === 'string' && item.id) previous.id = item.id;
        if (fn.name && fn.name !== previous.name) previous.name = (delta ? previous.name : '') + fn.name;
        if (typeof value === 'string') previous.args = (delta ? previous.args : '') + value;
        else if (value != null) previous.args = JSON.stringify(value);
        previous.signature ||= item.signature || item.thoughtSignature;
        slots.set(key, previous);
    };
    const feed = data => {
        const choice = data?.choices?.find(c => (c.index ?? 0) === 0);
        const cohere = data?.delta?.message;
        const message = choice?.delta || choice?.message || data?.message || cohere;
        if (message) {
            if (typeof message.content === 'string') prose += message.content;
            reasoning += message.reasoning_content || message.reasoning || '';
            const tools = message.tool_calls || (message.function_call ? [{function:message.function_call}] : []);
            const list = Array.isArray(tools) ? tools : [tools];
            list.forEach((t,i)=>collect(t, (cohere ? data.index || 0 : 0) + i, !!choice?.delta || !!cohere));
            for (const part of message.reasoning_details || []) {
                if (part?.id && part.type === 'reasoning.encrypted') {
                    for (const t of slots.values()) if (t.id === part.id) t.signature = part.data;
                }
            }
        }
        const parts = data?.responseContent?.parts || data?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) parts.forEach(p=>{ if (p?.functionCall) collect(p,googleIndex++); });
        if (Array.isArray(data?.content)) data.content.forEach((p,i)=>{ if (p?.type === 'tool_use') collect(p,i); });
        if (data?.content_block?.type === 'tool_use') {
            const {name,id} = data.content_block;
            collect({name,id},data.index);
        }
        if (data?.delta?.partial_json) collect({arguments:data.delta.partial_json},data.index,true);
        if (choice?.finish_reason || data?.type === 'message_stop') closed = true;
    };
    const branch = response.clone();
    const mime = branch.headers.get('content-type') || '';
    if (/event-stream/i.test(mime)) {
        const reader = branch.body.getReader(), decoder = new TextDecoder();
        let line = '', size = 0;
        try {
            while (!closed) {
                if (signal?.aborted) throw signal.reason;
                const {done,value} = await reader.read();
                size += value?.byteLength || 0;
                line += decoder.decode(value, {stream:!done});
                const lines = line.split(/\r?\n/);
                line = done ? '' : lines.pop();
                for (const part of lines) {
                    if (!part.startsWith('data:')) continue;
                    const raw = part.slice(5).trim();
                    if (raw === '[DONE]') { closed = true; break; }
                    if (!raw) continue;
                    let data;
                    try { data = JSON.parse(raw); } catch { continue; }
                    feed(data);
                }
                // Yield an ordinary story stream promptly, including its first chunk.
                if (!slots.size && (/<ta_(?:zh|plan|record)\b/i.test(prose) || prose.length > 1024)) return [];
                if (size > 8 * 1024 * 1024) throw Error('独立抽签响应超过 8 MiB');
                if (done) break;
            }
        } finally {
            void reader.cancel().catch(()=>{});
        }
    } else {
        let data;
        try { data = await branch.json(); }
        catch (error) { if (signal?.aborted) throw error; return []; }
        feed(data);
    }
    const calls = [...slots.values()].filter(t=>t.name === 'transam_decide');
    if (calls.length && reasoning) calls[0].reasoning = reasoning;
    return calls;
}

// Both transports use the same transaction. Neither exposes the intermediate
// model response to ST. The sender owns headers, cancellation and routing.
export async function runDecision(draw, signal, send, read, current) {
    const check = () => {
        if (signal?.aborted || !current()) throw new DOMException('抽签已取消或通信方式已改变', 'AbortError');
    };
    check();
    const response = await send(draw.first);
    const calls = await read(response, signal);
    if (!calls.length) return response;
    void response.body?.cancel().catch(()=>{});
    check();
    const next = await draw.follow(calls, signal);
    check();
    return send(next);
}

// ST emits SETTINGS_READY with the original object immediately before its
// JSON POST. Scope a single handoff to exactly that request, after the other
// event listeners have applied their changes. Never replace a guarded fetch.
export function externalDecision({host, external, story, run, read}) {
    let pending;
    function writable() {
        const desc = Object.getOwnPropertyDescriptor(host, 'fetch');
        return !!desc?.writable && typeof desc.value === 'function';
    }
    function cancel() { pending?.(); }
    function arm(data) {
        const bridge = host.__taPrivateDecision;
        if (!bridge?.canStart?.() || !Array.isArray(data?.messages) || data.dryRun || data.n > 1 ||
            !['normal','swipe','regenerate'].includes(data.type) ||
            (data.tool_choice != null && data.tool_choice !== 'auto') || !story(data)) return;
        const ext = external();
        if (!ext || !writable()) return;
        cancel();
        const previous = host.fetch;
        let timer;
        const release = () => {
            if (pending !== release) return;
            pending = null;
            clearTimeout(timer);
            if (bridge.cancelPending === release) delete bridge.cancelPending;
            if (writable() && host.fetch === once) host.fetch = previous;
            data = null;
        };
        const current = () => host.__taPrivateDecision === bridge && external() === ext && host.fetch === previous;
        function once(input, init) {
            const pass = () => previous.apply(this ?? host, arguments);
            if (pending !== release || typeof init?.body !== 'string' || init.method !== 'POST' ||
                input !== '/api/backends/chat-completions/generate') return pass();
            let body;
            try {
                if (JSON.stringify(data) !== init.body) return pass();
                body = JSON.parse(init.body);
            } catch { return pass(); }
            // Restore before invoking the outer plugin, including when it
            // sends its own requests, and never undo a newer wrapper.
            release();
            if (!current() || init.signal?.aborted || body.dryRun || body.n > 1 ||
                !['normal','swipe','regenerate'].includes(body.type) ||
                (body.tool_choice != null && body.tool_choice !== 'auto') || !story(body)) return pass();
            const draw = bridge.start(body);
            if (!draw) return pass();
            const send = payload => previous.call(this ?? host, input, {...init, body:JSON.stringify(payload)});
            return run(draw, init.signal, send, read, current);
        }
        pending = bridge.cancelPending = release;
        try {
            host.fetch = once;
            if (host.fetch !== once) return release();
            timer = setTimeout(release, 10000);
        } catch (error) {
            release();
            throw error;
        }
    }
    return {arm, cancel, writable};
}


// Compile the unmodified 1.5.0.4 preset and earlier Haro releases identically.
// Preserve the upstream validation, crypto sampler, per-turn limits and cache.
export function patchDrawScript(source) {
    if (source.includes('/* P33-safe-draw */')) return source;
    const block = '  /* haro private draw */';
    const start = source.indexOf(block);
    function slice(a, b) {
        const i = source.indexOf(a), j = source.indexOf(b, i + a.length);
        if (i < 0 || j < 0) throw Error('无法定位抽签脚本 ' + a + ' / ' + b);
        return source.slice(i,j);
    }
    const code = start >= 0 ? source.slice(0,start) : [
        slice('(() => {','  const isFormalStoryMsg =').replace('let active = null, turn = null;', 'let active = null;'),
        slice('  const hasPendingDecisionBridgeAfterLastUser =','  const hasStoryReplyAfterLastUser ='),
        slice('  const callName =','  const archiveDecisionInvocations ='),
        slice('  const runSingle =', '    return result;\n  };\n'),
        '    return result;\n  };\n',
        slice(source.includes('  const draw = async raw') ? '  const draw = async raw' : '  const action = async raw',
            '    return JSON.stringify(runSingle(raw));').replace('const draw = async raw','const action = async raw'),
        '    return JSON.stringify(runSingle(raw));\n  };\n',
        slice('  const listeners = [','      if (canProtect)').split("      if (canProtect &&")[0],
        slice('      if (canProtect) normalizeDecisionToolAdjacency(chat);','      if (settled && active)'),
        '    }),\n',
    ].join('');
    return code + `${block}
    eventOn(tavern_events.GENERATION_STARTED, (type, options, dryRun) => {
      if (dryRun) return;
      bridge.cancelPending?.();
      active = ['normal','swipe','regenerate'].includes(type || 'normal') && !options?.quiet_prompt
        ? { npcDraws:0, playerDraws:0, actionCalls:0, promptRounds:0, cache:new Map() } : null;
    }),
  ];
  for (const t of [tavern_events.GENERATION_STOPPED,tavern_events.GENERATION_ENDED,tavern_events.CHAT_CHANGED]) {
    if (t) listeners.push(eventOn(t, () => { bridge.cancelPending?.(); active = null; }));
  }
  const host = safeHostWindow();
  const bridge = (${privateDecision.toString()})({
    context, allowed, enabled:shouldRegister, getOwner:()=>active, action, name, parameters, activeGate, settledGate
  });
  host.__taPrivateDecision = bridge;
  const cleanup = () => {
    bridge.cancelPending?.();
    active = null;
    if (host.__taPrivateDecision === bridge) delete host.__taPrivateDecision;
    for (const listener of listeners) listener?.stop?.();
  };
  window.addEventListener?.('pagehide', cleanup, {once:true});
  return cleanup;
})();`;
}

export function patchDrawKernel(source) {
    const api = '            isTaCoreKernel: true,';
    if (!source.includes('isPrivateDrawActive:')) {
        if (source.split(api).length !== 2) throw Error('无法定位三红通信内核状态');
        source = source.replace(api, api + '\n            isPrivateDrawActive: () => runtime.installed && !runtime.disposed && !runtime.externalYielded,');
    }
    const marker = '    /* haro private decision transport */';
    const entry = '    async function handleGeneration(rawFetch, receiver, callArgs) {';
    const single = '    async function sendTransAmTurn(rawFetch, receiver, callArgs) {';
    const i = source.indexOf(marker);
    if (i >= 0) {
        const j = source.indexOf(single, i);
        if (j < 0) throw Error('独立抽签通信补丁不完整');
        source = source.slice(0,i) + entry + source.slice(j + single.length);
    }
    if (source.split(entry).length !== 2) throw Error('无法定位三红通信内核的请求入口');
    function insert(anchor, extra) {
        if (source.includes(extra)) return;
        if (source.split(anchor).length !== 2) throw Error('无法定位三红让权事件 ' + anchor);
        source = source.replace(anchor, () => anchor + extra);
    }
    insert(api, `
            privateDrawStatus: () => {
                if (runtime.disposed) return '内核未接管';
                if (currentDrawExternal()) return externalDraw.writable() ? '外置协同抽签' : '外置通道受限';
                return runtime.installed && !runtime.externalYielded ? '内核抽签' : '内核未接管';
            },`);
    // Outside the original format guard: its exclusions intentionally include
    // regular story requests containing Haro's inline knowledge.
    insert("console.warn('[' + SCRIPT_NAME + '] 让权期格式锚点注入失败', err); } catch (_) {}\n                        }", `
                        if (!runtime.disposed && runtime.externalYielded) {
                            try { externalDraw.arm(data); }
                            catch (error) { console.warn('[TRANS-AM] 外置协同抽签未启用', error); }
                        }`);
    return source.replace(entry, () => `${marker}
    ${readPrivateDecision.toString()}
    ${runDecision.toString()}
    function currentDrawExternal() {
        if (runtime.disposed || !runtime.externalYielded) return null;
        const state = detectExternalTwinTailCoexistence();
        return state.action === 'yield' ? state.external : null;
    }
    const externalDraw = (${externalDecision.toString()})({
        host:rootWindow(), external:currentDrawExternal, run:runDecision, read:readPrivateDecision,
        story:body => Array.isArray(body.messages)
            && body.messages.some(m => /<ta_rule_decision_tool\\b|Independent draw active \\(no fast pool\\)/i.test(getMsgText(m)))
            && !isTransAmGraphRagMemoryRequest(body) && !isTransAmBigSummaryRequest(body)
            && !isTransAmUtilityRequest(body) && !isExternalMvuSecondaryRequest(body)
            && isPrimaryStoryTurnRequest(body, readCurrentUserFloor())
    });
    runtime.uiStops.push(externalDraw.cancel);
${entry}
        const send = args => sendTransAmTurn(rawFetch, receiver, args);
        const url = resolveUrl(callArgs[0]);
        const bridge = hostWindows().map(w => { try { return w.__taPrivateDecision; } catch {} }).find(Boolean);
        if (!bridge || !isSameOriginUrl(url) || !/\\/api\\/backends\\/chat-completions\\/generate(?:[?#]|$)/.test(url)) return send(callArgs);
        const text = await requestText(callArgs);
        let body;
        try { body = JSON.parse(text); } catch { return send(callArgs); }
        if (!Array.isArray(body?.messages) || body.dryRun || !['normal','regenerate','swipe'].includes(body.type)
            || body.n > 1 || body.tool_choice === 'none' || isAcuInternalFetchArgs(callArgs)
            || isTransAmGraphRagMemoryRequest(body) || isTransAmBigSummaryRequest(body)
            || !isPrimaryStoryTurnRequest(body, readCurrentUserFloor())) return send(callArgs);
        const draw = bridge.start(body);
        if (!draw) return send(callArgs);
        const signal = callArgs[1]?.signal || callArgs[0]?.signal;
        return runDecision(draw, signal, payload => send(withBody(callArgs, JSON.stringify(payload))),
            readPrivateDecision, () => !runtime.disposed && !runtime.externalYielded);
    }

${single}`);
}
