// This self-contained function is embedded in the Tavern Helper console by the preset patcher.
// Only the readiness listener remains when the optional RUBY writing API is absent.
export function mountRubyWriting({host, doc, ctx, tabList, tabButtons, scrollBody, selectTab, activeTab,
    closePanel, scope, busy, skip, estimate, controls, summaryPhase = () => ''}) {
    const sections = [
        ['character', '人物动机'], ['relationship', '关系变化'],
        ['plot', '剧情推进'], ['threads', '伏笔与约定'],
    ];
    const events = ctx.eventTypes;
    const removers = [];
    let ui, currentApi, currentScope, preferences, saved, pending, analyzing, timer, turn, streamEnd, resume;
    /* P34-haro-workflow */
    let rubyStage;
    function finishRuby(status='skip') {
        rubyStage?.close(status);
        rubyStage=null;
    }
    let audit = '';
    let count = 0, seen = null, note = '', sent = '', generation = 0;
    const getContext = () => host.SillyTavern.getContext();
    const api = () => {
        const w = host.__rubyHaro__?.writing;
        return w?.version === 1 && typeof w.analyze === 'function' && typeof w.status === 'function' ? w : null;
    };
    // Do not advertise the preflight as an analysis. It must be free to
    // finish Haro's queued extraction, which would otherwise wait on itself.
    const analysisBusy = id => Boolean(analyzing && analyzing.chatId === id);
    /* P33-haro-safe-sequence */
    // Protocol 2 implementations may ignore abort(). Once this writing job
    // expires its read-only result is unusable, but the same provider must
    // never get a second request until its own promise has settled.
    const draining = new WeakMap();
    analysisBusy.expired = writer => draining.has(writer);
    function release(job) {
        if (analyzing !== job) return;
        analyzing = null;
        if (!ui && host.__taRubyAnalysisBusy === analysisBusy) delete host.__taRubyAnalysisBusy;
        try {
            host.dispatchEvent(new host.CustomEvent('transam:ruby-settled', { detail: { chatId: job.chatId } }));
        } catch { /* legacy hosts also poll */ }
    }
    function graphBusy() {
        const haro = host.__haroMemory__;
        try { return Boolean(haro?.isBusy?.() ?? haro?.status?.()?.busy ?? haro?.busy); }
        catch { return true; }
    }
    const storageKey = () => 'transam:ruby-writing:v2:' + currentScope;
    const load = () => {
        let p;
        try { p = JSON.parse(host.sessionStorage.getItem(storageKey())); } catch {}
        return {
            enabled: p?.enabled === true, every: [1, 3, 5].includes(p?.every) ? p.every : 0,
            branches: p?.branches !== false,
            budget: [400, 800, 1200].includes(p?.budget) ? p.budget : 800,
            historyBudget: [1000, 2000, 3000].includes(p?.historyBudget) ? p.historyBudget : 2000,
            plot: p?.plot === 'normal' ? 'normal' : 'soft',
            keys: sections.map(([key]) => key).filter(k => !Array.isArray(p?.keys) || p.keys.includes(k)),
        };
    };
    function cancel() {
        finishRuby();
        host.clearTimeout(timer);
        timer = null;
        resume = null;
        pending?.controller?.abort();
        if (pending && pending !== analyzing) host.clearTimeout(pending.watch);
        pending = null;
        generation++;
    }
    function clear(message = '') {
        cancel();
        streamEnd = null;
        saved = null;
        count = 0;
        audit = '';
        note = message;
        sent = '';
    }
    function bindChat() {
        const id = scope();
        if (currentScope === id) return;
        clear();
        turn = null;
        seen = null;
        currentScope = id;
        preferences = load();
    }
    function status() {
        let state;
        try { state = api()?.status(); }
        catch { return {error: 'RUBY 暂不可用，请检查插件设置。'}; }
        if (!currentScope || !state?.chatId || state.chatId !== getContext()?.getCurrentChatId?.()) {
            return {error: '请打开角色聊天'};
        }
        if (host.__haroMemory__?.enabled === false || !host.__haroMemory__?.stageWriting) {
            return {error: '未连接哈啰，已暂停协同写作。三红可单独使用。'};
        }
        if (api()?.protocol !== 2 || typeof host.__haroMemory__?.stageWriting !== 'function') {
            return {error: '当前联动接口不兼容，请检查 RUBY 和哈啰版本。'};
        }
        return state;
    }
    function checkSaved(state) {
        if (saved && (state.error || saved.chatId !== state.chatId || !saved.isCurrent())) {
            saved = null;
            sent = '';
            audit = '';
            note = '场景、来源或权限已变化，请重新分析。';
        }
    }
    function content() {
        if (!saved) return '';
        return sections.filter(([key]) => preferences.keys.includes(key) && saved.notes[key]).map(([key, title]) => {
            const proof = saved.support[key];
            return '【' + title + '】' + saved.notes[key] + '\n' +
                '　依据 ' + proof.floors.map(i => '#' + i).join('、') +
                ' · 模型自评 ' + Math.round(proof.confidence * 100) + '%';
        }).join('\n');
    }
    function refresh() {
        if (!ui) return;
        bindChat();
        const state = status();
        checkSaved(state);
        const { page, get } = ui;
        if (state.error) { audit = ''; sent = ''; }
        get('use').checked = preferences.enabled;
        get('every').value = String(preferences.every);
        get('branches').checked = preferences.branches;
        get('branches').disabled = !preferences.enabled || !preferences.every || !!state.manualOnly;
        get('budget').value = String(preferences.budget);
        get('history').value = String(preferences.historyBudget);
        get('strength').value = preferences.plot;
        const sources = saved ? [...new Set(preferences.keys.flatMap(k => saved.support[k]?.sources || []))] : [];
        // The protocol 2 wire format (including older RUBY) uses one-based
        // citation strings. Display actual zero-based Tavern message IDs.
        get('evidence').textContent = sources.map(s => s.replace(/^#(\d+) /, (_, n) => '#' + (Number(n) - 1) + ' ')).join('\n') || '暂无引用。';
        get('trace').textContent = audit || '开启协同并生成一次正文后，可在此查看用量、筛选原因与实际加入的写作参考。';
        get('every').disabled = !preferences.enabled || !!state.manualOnly;
        for (const [key] of sections) get(key).checked = preferences.keys.includes(key);
        const expired = draining.has(api());
        get('run').disabled = !!(state.error || pending || analyzing || state.running || expired);
        get('run').textContent = pending ? '分析中…' : '分析当前剧情';
        get('clear').disabled = !saved && !pending && !timer && !resume;
        const text = content();
        const ready = !state.error && preferences.enabled && text;
        page.dataset.ready = ready ? 'yes' : 'no';
        get('status').textContent = state.error || (pending && pending !== analyzing ? '正在核验图谱' :
            pending ? '正在读取公开剧情' : expired ? '上次分析已超时，等待 RUBY 结束请求' :
            state.running || analyzing ? 'RUBY 正忙' : ready ? '下一次生成可用' :
            preferences.enabled ? '等待可用的分析' : '仅预览');
        get('preview').textContent = text || (saved ? '勾选有内容的参考项即可预览。' : '点击「分析当前剧情」，在这里检查候选建议。');
        get('source').textContent = saved ? (Number.isInteger(saved.throughFloor) ? '分析至 #' + saved.throughFloor :
            '分析至第 ' + saved.through + ' 个 AI 回复') + ' · ' +
            (text ? '候选约 ' + estimate(text) + ' tokens' : '未选择可用参考') : '暂无分析';
        const pace = state.manualOnly ? 'RUBY 纯手动模式已开启。' :
            (preferences.every && preferences.enabled ? '已收到 ' + count + ' / ' + preferences.every + ' 条新回复。' : '');
        get('notice').textContent = [note, sent, pace, state.ignoreLatest ? '已忽略最新一层。' : ''].filter(Boolean).join(' ');
    }
    async function run(automatic, retry) {
        bindChat();
        const w = api();
        const state = status();
        if (!w || pending || analyzing || draining.has(w) || state.error || busy() || state.running || graphBusy() ||
            summaryPhase() === 'waiting' || (automatic && (state.manualOnly || summaryPhase() === 'failed'))) {
            note = state.error || '分析暂不可用，请稍后重试。';
            refresh();
            return;
        }
        if (!automatic) cancel();
        const { chat, chatMetadata } = getContext();
        const tail = chat.at(-1), text = tail?.mes, swipe = tail?.swipe_id ?? 0;
        const job = {generation, scope: currentScope, chatId: state.chatId, automatic, length: chat.length, tail,
            controller: typeof AbortController === 'function' ? new AbortController() : null };
        const current = () => pending === job && job.generation === generation && w === api() &&
            job.scope === scope() && getContext().chatMetadata === chatMetadata &&
            getContext().chat.length === job.length && getContext().chat.at(-1) === tail &&
            tail?.mes === text && (tail?.swipe_id ?? 0) === swipe;
        const watch = (ms, reason) => {
            host.clearTimeout(job.watch);
            job.deadline = Date.now() + ms;
            job.timeoutReason = reason;
            job.watch = host.setTimeout(() => {
                if (analyzing === job) draining.set(w, job);
                if (pending === job) clear(reason);
                release(job);
                refresh();
            }, ms);
        };
        // A suspended WebView can deliver a completed promise before the
        // overdue timer. Check elapsed time again before consuming a result.
        const accept = () => {
            if (!current()) return false;
            if (Date.now() < job.deadline) return true;
            clear(job.timeoutReason);
            return false;
        };
        pending = job;
        note = '';
        refresh();
        try {
            const bridge = host.__haroMemory__;
            if (typeof bridge?.prepareAnalysis === 'function') {
                watch(121000, '等待建图超时，已跳过本轮分析。');
                const ready = await bridge.prepareAnalysis(state.chatId);
                if (!accept()) return;
                const live = status();
                if (!ready || busy() || graphBusy() || live.error || live.running || live.chatId !== state.chatId ||
                    summaryPhase() === 'waiting' || (automatic && (live.manualOnly || summaryPhase() === 'failed'))) {
                    throw Error('当前剧情或图谱尚未就绪。');
                }
            }
            if (automatic) rubyStage?.start();
            analyzing = job;
            host.clearTimeout(job.watch);
            // Keep the slot reserved until settlement even for older writing
            // APIs that ignore cancellation. A late result can never restore it.
            Promise.resolve().then(() => {
                if (analyzing === job) watch(180000, 'RUBY 分析超时，已跳过本轮。');
            });
            const result = await w.analyze({automatic, protocol: 2, signal: job.controller?.signal});
            if (!accept()) return;
            if (busy() || graphBusy() || status().error || summaryPhase() === 'waiting') throw Error('剧情或图谱已变化。');
            if (!result.support || result.chatId !== state.chatId || !result.isCurrent()) throw Error('来源已变化，请重新分析。');
            saved = result;
            sent = '';
            count = 0;
            note = automatic ? '已自动更新。' : '分析完成。';
            if (result.rejected?.length) note += '已过滤 ' + result.rejected.length + ' 项无效建议。';
        } catch (error) {
            if (pending === job) {
                saved = null;
                sent = '';
                audit = '';
                if (automatic && error?.code === 'HARO_NO_CURRENT_ACTION') retry(error.message);
                else note = '本次分析未生效，已清空旧建议。' + String(error?.message || '').slice(0, 150);
            }
        } finally {
            host.clearTimeout(job.watch);
            if (draining.get(w) === job) draining.delete(w);
            release(job);
            if (pending === job) {
                pending = null;
            }
            refresh();
        }
    }
    function onChange() {
        const { get } = ui;
        const enabled = get('use').checked;
        const every = Number(get('every').value);
        const branches = get('branches').checked;
        if (enabled !== preferences.enabled || every !== preferences.every || branches !== preferences.branches) {
            if (pending?.automatic || timer || resume) cancel();
            count = 0;
        }
        preferences = {enabled, every, branches, budget: Number(get('budget').value),
            plot: get('strength').value, historyBudget: Number(get('history').value),
            keys: sections.map(([key]) => key).filter(key => get(key).checked)};
        try { if (currentScope) host.sessionStorage.setItem(storageKey(), JSON.stringify(preferences)); } catch {}
        refresh();
    }
    function onStart(type, options, dryRun) {
        if (dryRun || type === 'quiet' || options?.quiet_prompt) return;
        bindChat();
        const previous = turn;
        streamEnd = null;
        turn = null;
        if (!['normal', 'continue', 'regenerate', 'swipe'].includes(type || 'normal')) return;
        if (type === 'regenerate' || type === 'swipe') {
            // A swipe can reuse the previous reply object in place. Its old
            // suggestions must not guide the generation of the replacement.
            seen = null;
            clear('换页或重生成后待分析。');
            refresh();
        } else if (timer || resume || pending) cancel();
        const meta = getContext().chatMetadata;
        turn = {scope: currentScope, meta, type: type || 'normal', outputs: [],
            previousType: previous?.meta === meta ? previous?.origin || previous?.type : null};
    }
    function inject(data) {
        if (!turn || turn.scope !== scope() || turn.meta !== getContext().chatMetadata ||
            !preferences.enabled || busy() || !api() || api() !== currentApi || data?.dryRun ||
            (data?.type || 'normal') !== turn.type ||
            !Array.isArray(data?.messages) || skip(data)) return;
        const messages = data.messages;
        if (!messages.some(m => typeof m?.content === 'string' && /<ta_rule_(?:output_contract|core|character_continuity|haro_memory)\b/i.test(m.content)) ||
            messages.some(m => typeof m?.content === 'string' && m.content.includes('[TA_RUBY_WRITING]'))) return;
        const current = turn;
        current.matched = true;
        const chat = getContext().chat;
        current.inputLength = chat.length;
        current.inputTail = chat.at(-1);
        // ST re-enters Generate('normal') after the draw, even on a regeneration.
        if (current.previousType && messages.some(m => m?.role === 'assistant' &&
            m.tool_calls?.some?.(call => call?.function?.name === 'transam_decide'))) {
            current.origin = current.previousType;
        }
        const state = status();
        checkSaved(state);
        if (state.error) { refresh(); return; }
        const selected = saved;
        const settings = getContext().chatCompletionSettings;
        const context = Number(settings?.openai_max_context) - Number(settings?.openai_max_tokens || 0);
        const ok = host.__haroMemory__.stageWriting(data, {
            chatId: state.chatId,
            resolve() {
                if (current !== turn || current.meta !== getContext().chatMetadata || current.scope !== scope() ||
                    !preferences.enabled || !api() || currentApi !== api() || status().error) return null;
                checkSaved(status());
                const reasons = [], items = [];
                if (selected && selected === saved) {
                    for (const [key] of sections) {
                        if (!preferences.keys.includes(key) || !saved.notes[key]) continue;
                        items.push({ key, value: saved.notes[key], ...saved.support[key] });
                    }
                    if (saved.rejected.length) {
                        const rejected = sections.filter(([k]) => saved.rejected.includes(k)).map(([, label]) => label);
                        reasons.push('未通过证据、格式或自评校验 · ' + rejected.join('、'));
                    }
                } else reasons.push('无当前场景的有效分析，仅整理记忆');
                return { ...controls(), items, reasons, context, outputs: current.outputs, plot: preferences.plot,
                    budget: preferences.budget, historyBudget: preferences.historyBudget };
            },
            report(trace) {
                if (!ui || current !== turn || current.scope !== scope()) return;
                const { memory, boundaries, promises, history, writing, total, text, rule, reasons } = trace;
                audit = ['估算用量（tokens） · 全部消息约 ' + total,
                    '协同内容 ' + (memory + boundaries + promises + history + writing) + ' / ' + trace.sharedBudget,
                    '哈啰事实 ' + memory + ' · 人物与边界 ' + boundaries + ' · 约定 ' + promises,
                    '三红摘要 ' + history + ' · RUBY 参考 ' + writing + ' · 节省约 ' + trace.saved,
                    ...reasons, text ? rule + '\n' + text : '本次未加入 RUBY 文本。'].join('\n');
                sent = text ? '上次正文已使用参考。' : '上次正文未使用参考。';
                refresh();
            },
        });
        if (!ok) { sent = '本次未接入哈啰，已跳过协同。'; refresh(); }
    }
    function schedule(m, replacement) {
        const c = getContext();
        if (!m || m !== c.chat.at(-1) || m.is_user || m.is_system || m.extra?.ruby_agent ||
            !m.mes?.trim() || m.mes.trim() === '...' || !preferences.enabled || !preferences.every || seen === m) return;
        const state = status();
        if (state.manualOnly || (state.error && !state.waitingForGraph)) return;
        seen = m;
        if (replacement && !preferences.branches) {
            note = '换页或重生成后待手动分析。';
            refresh();
            return;
        }
        if (!replacement && ++count < preferences.every) { refresh(); return; }
        const epoch = generation, origin = currentScope, meta = c.chatMetadata, swipe = m.swipe_id ?? 0;
        const id = c.chat.length - 1, body = m.mes;
        if (host.__haroMemory__?.flowVersion===2) {
            finishRuby();
            rubyStage=host.__haroMemory__.beginLinkedStage?.('ruby',state.chatId,id);
        }
        const deadline = Date.now() + 300000;
        let attempts = 0, checks = 0;
        const current = () => epoch === generation && origin === scope() && api() === currentApi &&
            getContext().chatMetadata === meta && getContext().chat.length === id + 1 &&
            getContext().chat[id] === m && !m.is_system && !m.is_user && m.mes === body && (m.swipe_id ?? 0) === swipe;
        const retry = message => {
            if (!current()) return;
            note = message;
            if (++attempts <= 15) timer = host.setTimeout(wait, 1000);
            else note += ' 已跳过本轮自动分析。';
            refresh();
        };
        const wait = () => {
            timer = resume = null;
            if (!current()) {
                if (epoch===generation) finishRuby();
                return;
            }
            if (host.__haroMemory__?.canRunBackground?.()===false) {
                finishRuby();
                return;
            }
            const live = status();
            if (live.manualOnly || (live.error && !live.waitingForGraph)) {
                finishRuby();
                note = '权限或设置已变化，自动分析已取消。';
                refresh();
                return;
            }
            const phase = summaryPhase();
            if (phase === 'failed' || Date.now() >= deadline || ++checks > 300) {
                finishRuby();
                note = '前置任务未完成，已跳过本轮自动分析。';
                refresh();
                return;
            }
            if (draining.has(currentApi)) {
                finishRuby();
                note = '本轮因上次请求超时而跳过自动分析。RUBY 空闲后可手动分析。';
                refresh();
                return;
            }
            if (phase === 'waiting' || live.waitingForGraph || graphBusy() || busy() || live.running || pending || analyzing) {
                note = '等待建图和三红任务结束，再分析 #' + id + '。';
                resume = () => { host.clearTimeout(timer); resume = null; timer = host.setTimeout(wait, 0); };
                timer = host.setTimeout(wait, 1000);
                refresh();
                return;
            }
            const stage=rubyStage;
            void run(true, retry).finally(()=>{
                if (stage && stage===rubyStage && !timer && !resume) finishRuby(saved?'done':'skip');
            });
        };
        count = 0;
        note = replacement ? '换页或重生成后待分析，快速切换只分析最后一页。' : '等待分析 #' + id + '。';
        timer = host.setTimeout(wait, 2200);
        refresh();
    }
    function received(id, type) {
        const c = getContext();
        const m = c.chat[id];
        const current = turn || (streamEnd?.message === m && streamEnd.turn);
        if (!current?.matched || current.scope !== scope() || current.meta !== c.chatMetadata ||
            !['normal', 'regenerate', 'swipe'].includes(current.origin || current.type) ||
            (type && !['normal', 'regenerate', 'swipe'].includes(type))) return;
        streamEnd = null;
        schedule(m, (current.origin || current.type) !== 'normal' || type === 'regenerate' || type === 'swipe');
    }

    function mount() {
        const page = doc.createElement('div');
        page.className = 'ta-tabpage';
        page.id = 'ta-console-ruby-page';
        page.setAttribute('role','tabpanel');
        page.setAttribute('aria-labelledby','ta-console-ruby-tab');
        page.hidden = true;
        page.innerHTML = `
<style>
.ta-tabs.ta-with-ruby{grid-template-columns:repeat(5,minmax(0,1fr));gap:4px}
.ta-with-ruby .ta-tab-btn{font-size:12px;padding:6px 2px}
#ta-console-ruby-page{font-size:13px;line-height:1.6;overflow-wrap:anywhere}
#ta-console-ruby-page .ta-ruby-card{border:1px solid var(--ta-c-line);padding:13px;border-radius:12px;display:grid;gap:10px;min-width:0}
#ta-console-ruby-page .ta-ruby-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
#ta-console-ruby-page .ta-ruby-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
#ta-console-ruby-page label{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0}
#ta-console-ruby-page input{accent-color:var(--ta-c-accent);margin:0;width:16px;height:16px}
#ta-console-ruby-page select{box-sizing:border-box;width:100%;min-width:0;max-width:100%;font-size:13px}
#ta-console-ruby-page small{font-size:12px;color:var(--ta-c-text);opacity:.8}
#ta-console-ruby-page button{flex:1 1 auto;min-height:36px;font:600 13px/1.35 system-ui;cursor:pointer;padding:6px 8px;border:1px solid var(--ta-c-line);border-radius:8px;color:var(--ta-c-text);background:var(--ta-c-card)}
#ta-console-ruby-page button:disabled{opacity:.5;cursor:default}
#ta-console-ruby-page button:enabled:hover,#ta-console-ruby-page button:focus-visible{border-color:var(--ta-c-accent)}
#ta-console-ruby-page [data-rb="status"]{font-size:12px;color:var(--ta-c-accent)}
#ta-console-ruby-page[data-ready="yes"] [data-rb="status"]{color:var(--ta-c-ok)}
#ta-console-ruby-page [data-rb="preview"]{white-space:pre-wrap;line-height:1.85}
#ta-console-ruby-page [data-rb="run"]{background:var(--ta-c-accent-dim);color:var(--ta-c-accent);border-color:var(--ta-c-accent)}
@media(max-width:580px){.ta-tabs.ta-with-ruby{grid-template-columns:repeat(2,minmax(0,1fr))}.ta-with-ruby #ta-console-ruby-tab{grid-column:1/-1}}
</style>
<section class="ta-ruby-card">
  <div class="ta-ruby-row"><strong>RUBY 写作分析</strong><span role="status" data-rb="status"></span></div>
  <small>只分析哈啰核验的共同事实和公开约定。玩家代写和剧情节奏遵循三红设置。</small>
  <div class="ta-ruby-row"><button type="button" class="ta-btn" data-rb="run">分析当前剧情</button>
    <button type="button" class="ta-btn" data-ta-ruby-open data-rb="open">RUBY 设置</button>
    <button type="button" class="ta-btn" data-rb="clear">清空参考</button></div>
  <small>每次分析会调用一次 RUBY 选定的模型。生成正文时复用已有结果，无需等待。</small>
</section>
<section class="ta-ruby-card">
  <label><input type="checkbox" data-rb="use"><strong>三方协同 · 整理记忆并使用参考</strong></label>
  <div class="ta-ruby-grid">
  ${sections.map(([key, title]) => '<label><input type="checkbox" data-rb="' + key + '">' + title + '</label>').join('')}
  </div>
  <div class="ta-ruby-grid">
    <label>自动分析<select class="ta-input" data-rb="every">
      <option value="0">仅手动</option><option value="1">每 1 条回复</option><option value="3">每 3 条回复</option><option value="5">每 5 条回复</option>
    </select></label>
    <label>参考字数上限<select class="ta-input" data-rb="budget">
      <option value="400">400 字</option><option value="800">800 字</option><option value="1200">1200 字</option>
    </select></label>
  </div>
  <div class="ta-ruby-grid">
    <label>推进力度<select class="ta-input" data-rb="strength">
      <option value="soft">弱 · 仅顺势</option><option value="normal">正常 · 提供机会</option>
    </select></label>
    <label>旧摘要预算<select class="ta-input" data-rb="history">
      <option value="1000">1000 tokens</option><option value="2000">2000 tokens</option><option value="3000">3000 tokens</option>
    </select></label>
  </div>
  <label><input type="checkbox" data-rb="branches">自动分析时，换页或重生成后重算所选分支</label>
  <small>快速切换只分析最后一页，重算会额外调用一次 RUBY 模型。楼号与酒馆一致，从 #0 起。三红低速时不加入推进建议。选项按聊天保存在当前标签页，换聊天或刷新会清空分析。</small>
</section>
<section class="ta-ruby-card">
  <div class="ta-ruby-row"><strong>候选建议与依据</strong><small data-rb="source"></small></div>
  <div data-rb="preview"></div><small role="status" data-rb="notice"></small>
  <details><summary style="cursor:pointer">查看引用的共同记忆</summary>
  <div data-rb="evidence" style="white-space:pre-wrap"></div></details>
</section>
<section class="ta-ruby-card">
  <strong>上次正文 · 用量与取舍</strong>
  <div data-rb="trace" style="white-space:pre-wrap"></div>
  <small>按发送前消息估算，保留世界书原文。只展示协同加入的文本，不展示角色私密记忆。</small>
</section>`;
        const get = name => page.querySelector('[data-rb="' + name + '"]');
        const button = doc.createElement('button');
        button.type = 'button';
        button.id = 'ta-console-ruby-tab';
        button.className = 'ta-tab-btn';
        button.textContent = '💎 RUBY 分析';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', page.id);
        button.setAttribute('aria-selected', 'false');
        button.tabIndex = -1;
        button.onclick = () => selectTab('ruby');
        tabList.classList.add('ta-with-ruby');
        tabButtons.push({key: 'ruby', button});
        tabList.append(button);
        scrollBody.append(page);
        ui = {page, get, button};
        host.__taRubyAnalysisBusy = analysisBusy;
        page.addEventListener('change', onChange);
        get('open').onclick = () => { closePanel(); host.__rubyHaro__?.openSettings?.(); };
        get('run').onclick = () => void run(false);
        get('clear').onclick = () => { clear('已清空本轮参考。'); refresh(); };
        const listen = (type, fn) => {
            if (!type) return;
            const guarded = (...args) => { try { fn(...args); } catch { /* optional feature */ } };
            ctx.eventSource.on(type, guarded);
            removers.push(() => ctx.eventSource.removeListener(type, guarded));
        };
        listen(events.GENERATION_STARTED, onStart);
        listen(events.WORLD_INFO_ACTIVATED, entries => {
            if (turn && turn.scope === scope() && preferences.enabled && currentApi === api()) {
                turn.outputs = currentApi.activeOutputs(entries);
            }
        });
        listen(events.GENERATION_STOPPED, () => { turn = streamEnd = null; cancel(); refresh(); });
        listen(events.GENERATION_ENDED, () => {
            // Streaming in ST can emit ENDED before MESSAGE_RECEIVED. Accept only
            // the exact new tail of this request, and close injection immediately.
            const c = getContext();
            const message = c.chat.at(-1);
            const replaced = ['swipe', 'regenerate'].includes(turn?.origin || turn?.type);
            const appended = turn && c.chat.length === turn.inputLength + 1 && c.chat.at(-2) === turn.inputTail;
            const canSettleAtEnd = typeof host.__haroMemory__?.hasSettledReply === 'function';
            streamEnd = turn?.matched && (c.chatCompletionSettings?.stream_openai || canSettleAtEnd) && message !== seen &&
                (appended || (replaced && c.chat.length === turn.inputLength)) ? {turn, message} : null;
            turn = null;
            if (streamEnd && canSettleAtEnd && ['normal', 'swipe', 'regenerate'].includes(streamEnd.turn.origin || streamEnd.turn.type)) {
                schedule(message, replaced);
            }
        });
        listen(events.CHAT_COMPLETION_SETTINGS_READY, inject);
        listen(events.MESSAGE_RECEIVED, received);
        listen(events.CHAT_CHANGED, () => { currentScope = null; bindChat(); refresh(); });
        const invalidate = () => {
            seen = null;
            clear(saved || pending ? '聊天发生变化，请重新分析。' : '');
            refresh();
        };
        listen(events.MESSAGE_EDITED, invalidate);
        listen(events.MESSAGE_SWIPED, id => {
            invalidate();
            const c = getContext();
            // Selecting an existing branch need not produce MESSAGE_RECEIVED.
            // A newly generated branch will replace this timer on completion.
            if (Number(id) === c.chat.length - 1 && !turn) schedule(c.chat[id], true);
        });
        listen(events.MESSAGE_DELETED, length => {
            const c = getContext();
            // ST removes its empty tool placeholder before invoking the tool.
            // The request's original user message is still the entire chat tail.
            if (turn && turn.meta === c.chatMetadata && turn.inputTail?.is_user &&
                length === turn.inputLength && c.chat.length === length && c.chat.at(-1) === turn.inputTail) return;
            invalidate();
        });
        const removed = ({detail}) => {
            const c = getContext();
            if (!detail?.chatId || detail.chatId !== c?.getCurrentChatId?.()) return;
            // A fresh manual analysis can itself trigger Haro's preflight.
            // Do not cancel a request started on the already shortened chat.
            if (pending && pending.length === c.chat.length && pending.tail === c.chat.at(-1)) return;
            invalidate();
        };
        host.addEventListener('haro:floors-deleted', removed);
        removers.push(() => host.removeEventListener('haro:floors-deleted', removed));
    }
    function detach() {
        clear();
        if (!analyzing && host.__taRubyAnalysisBusy === analysisBusy) delete host.__taRubyAnalysisBusy;
        turn = null;
        currentScope = null;
        for (const off of removers.splice(0)) off();
        if (ui) {
            ui.button.remove();
            ui.page.remove();
            tabList.classList.remove('ta-with-ruby');
            const index = tabButtons.findIndex(t => t.key === 'ruby');
            if (index >= 0) tabButtons.splice(index, 1);
            ui = null;
        }
    }
    function sync() {
        try {
            if (api() !== currentApi) {
                detach();
                currentApi = api();
                if (currentApi) mount();
                else if (activeTab() === 'ruby') selectTab('quick');
            }
            if (ui) refresh();
        } catch { /* a missing extension must never interrupt TRANS-AM */ }
    }
    host.addEventListener('ruby:haro-status', sync);
    // RUBY also reports configuration changes. Avoid re-reading the graph on unrelated status ticks.
    let lastHaro;
    function haroChanged({detail}) {
        if (!currentApi) return;
        const key = JSON.stringify([detail?.chatId, detail?.enabled, detail?.analysisAccess, detail?.activeNpc,
            detail?.busy, detail?.factCount]);
        if (key !== lastHaro) {
            lastHaro = key;
            sync();
            if (resume && !detail?.busy) resume();
        }
    }
    host.addEventListener('haro:status', haroChanged);
    sync();
    return {
        available: () => Boolean(ui && api()),
        select(value) {
            if (ui) {
                ui.page.hidden = value !== 'ruby';
                if (!ui.page.hidden) sync();
            }
        },
        dispose() {
            host.removeEventListener('ruby:haro-status', sync);
            host.removeEventListener('haro:status', haroChanged);
            detach();
        },
    };
}

// Embedded alongside the stock 1.5.0.9 summary handlers. Neither host event
// awaits the other. Streaming and non-streaming hosts deliver them in opposite
// orders. The wait for Haro deliberately does not acquire bigSummaryBusy.
export function createHaroSummaryOrder() {
    let job;
    const live = turn => !quickDisposed && summaryEpoch === turn.epoch &&
        bigSummaryContext()?.chat === turn.chat && summaryChatScope() === turn.scope;
    const current = turn => {
        const m = turn.reply;
        return live(turn) && m && turn.chat.at(-1) === m && m.mes === turn.body &&
            (m.swipe_id ?? 0) === turn.swipe && !m.is_system && !m.is_user;
    };
    /* P34-haro-workflow */
    function reserve(turn) {
        if (host.__haroMemory__?.flowVersion!==2 || turn.flow) return;
        turn.flow=host.__haroMemory__.beginLinkedStage?.('summary',turn.chatId,turn.chat.length-1);
    }
    function received(id, type) {
        const turn = summaryTurn || job;
        if (!turn || !live(turn) || Number(id) !== turn.chat.length - 1 || type === 'quiet') return;
        const m = turn.chat.at(-1);
        if (!m || m.is_user || m.is_system || !m.mes?.trim() || m.mes.trim() === '...') return;
        reserve(turn);
        turn.received = m;
        turn.receivedSwipe = m.swipe_id ?? 0;
    }
    function phase() {
        if (summaryTurn && live(summaryTurn)) {
            summaryTurn.firstCheck ??= Date.now();
            return Date.now() - summaryTurn.firstCheck < 300000 ? 'waiting' : 'failed';
        }
        if (!job || !live(job) || (job.reply && !current(job))) return '';
        return job.phase;
    }
    function writingBusy() {
        const id = bigSummaryContext()?.getCurrentChatId?.();
        if (host.__taRubyAnalysisBusy?.(id)) return true;
        // A manual RUBY analysis can also have started outside this tab.
        // Observing it must not make Haro wait for its own preflight.
        try {
            /* P33-haro-safe-order */
            const writer = host.__rubyHaro__?.writing;
            const state = writer?.status?.();
            // Only a timed-out call owned by this bridge is safe to ignore.
            // Unrelated manual RUBY work still owns its normal lock.
            return Boolean(state?.chatId === id && state?.running && !host.__taRubyAnalysisBusy?.expired?.(writer));
        } catch { return false; }
    }
    function locked() {
        const haro = host.__haroMemory__;
        try {
            return Boolean(writingBusy() ||
                (haro?.enabled && (haro.isBusy?.() ?? haro.status?.()?.busy ?? haro.busy)));
        } catch { return true; }
    }
    function end() {
        void refreshSummaryProgress();
        const turn = summaryTurn;
        if (!turn || bigSummaryContext()?.chat?.at(-1)?.is_system) return;
        summaryTurn = null;
        job = turn;
        reserve(turn);
        turn.phase = 'waiting';
        const owns = () => typeof haroOwnsFollowups === 'function' && haroOwnsFollowups();
        const haroOnly = owns();
        const deadline = Date.now() + 120000;
        const afterReply = async () => {
            if (job !== turn || !live(turn) || host.__haroMemory__?.canRunBackground?.()===false) {
                turn.phase='failed';
                turn.flow?.close('failed');
                return;
            }
            summaryTimer = null;
            const last = turn.chat.at(-1);
            const haro = host.__haroMemory__;
            const linked = haro?.enabled && typeof haro.prepareAnalysis === 'function';
            const delivered = turn.received === last && turn.receivedSwipe === (last?.swipe_id ?? 0);
            // Haro 1.9 can process ENDED-only turns. Older builds require the
            // receipt listener, including when it follows the streaming end.
            const awaitingDelivery = linked && !delivered &&
                !haro.hasSettledReply?.(turn.chatId, turn.chat.length - 1);
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                turn.phase = 'failed';
                turn.flow?.close('failed');
                summaryStatus.textContent = '等待回复或建图超时，已跳过本轮自动总结。';
                return;
            }
            if (awaitingDelivery || continueHostBusy() || manualContinueState.active || quickBusy ||
                bigSummaryBusy || pendingWriteBusy || writingBusy()) {
                summaryTimer = host.setTimeout(() => void afterReply(), 400);
                return;
            }
            const changed = turn.chat.length > turn.length || last !== turn.lastRef ||
                last?.mes !== turn.lastMes || last?.swipe_id !== turn.lastSwipeId;
            if (!changed || last?.is_user !== false || last.is_system || !last.mes?.trim()) {
                turn.phase = 'failed';
                turn.flow?.close('failed');
                return;
            }
            turn.reply = last;
            turn.body = last.mes;
            turn.swipe = last.swipe_id ?? 0;
            // Expiry invalidates callbacks as well as releasing RUBY's wait.
            // A slow provider that ignores cancellation cannot restart the turn.
            const expire = (ms, reason) => host.setTimeout(() => {
                if (job !== turn || !live(turn) || turn.phase !== 'waiting') return;
                turn.phase = 'failed';
                turn.flow?.close('failed');
                summaryStatus.textContent = reason;
                if (activeSummaryIsAuto && bigSummaryBusy) triggerBigSummaryAbort(reason);
            }, ms);
            let watchdog;
            const ready = () => haroOnly === owns() && turn.phase === 'waiting' && current(turn) && !locked() &&
                !bigSummaryBusy && !pendingWriteBusy && !continueHostBusy() && !quickBusy && !manualContinueState.active;
            try {
                if (linked) {
                    watchdog = expire(remaining, '等待建图超时，已跳过本轮自动总结。');
                    const ok = await haro.prepareAnalysis(turn.chatId);
                    host.clearTimeout(watchdog);
                    if (!ok || Date.now() >= deadline) return;
                }
                if (!ready()) return;
                watchdog = expire(180000, '本轮自动总结超时，已跳过后续分析。');
                if (!haroOnly) {
                    const key = [turn.chatId, turn.chat.length, last.swipe_id ?? '', last.mes].join('|');
                    if (lastSyncedResolveKey !== key) {
                        await syncUnresolvedItems(turn.body, turn, last);
                        if (!ready()) return;
                        lastSyncedResolveKey = key;
                    }
                }
                const settings = readSummarySettings();
                if (settings.autoByChat[turn.scope] === true && bigSummaryTargets(turn.chat, settings.count).length >= settings.count) {
                    const floors=bigSummaryTargets(turn.chat,settings.count).slice(0,settings.count)
                        .map(row=>Number(row?.message_id ?? row));
                    if (haro?.flowVersion===2 && haro.canArchiveBatch?.(turn.chatId,floors)===false) {
                        summaryStatus.textContent='本批仍有待核实的楼层，先保留原文。';
                        return;
                    }
                    turn.flow?.start();
                    turn.didArchive=true;
                    await runBigSummary(settings.count, summaryCustomApi(settings), { singleBatch: true, auto: true });
                    if (bigSummaryAbort || haroOnly !== owns() || !current(turn) || turn.phase !== 'waiting') return;
                }
                turn.phase = 'done';
            } catch (err) {
                if (live(turn) && turn.phase === 'waiting') summaryFailure(err);
            } finally {
                host.clearTimeout(watchdog);
                if (turn.phase === 'waiting') turn.phase = 'failed';
                turn.flow?.close(turn.phase==='done' ? turn.didArchive?'done':'skip':'failed');
            }
        };
        summaryTimer = host.setTimeout(() => void afterReply(), 400);
    }
    return { phase, received, locked, end };
}

function stamp(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return text.length + ':' + (hash >>> 0);
}

// P30 already has an ordered scheduler. Only replace the shipped copy.
export function upgradeFollowupOrder(source) {
    const installed = source.match(/^const haroSummaryOrder = \((function createHaroSummaryOrder\(\) \{[\s\S]*?\n\})\)\(\);$/m)?.[1];
    if (!installed) return null;
    const current = createHaroSummaryOrder.toString().replaceAll('\r\n', '\n');
    if (installed === current) return source;
    const stock = source.includes('/* P31-haro-followups */') ? '6462:4097514916' : '6213:267077323';
    return [stock, '6731:4140560601'].includes(stamp(installed)) ? source.replace(installed, () => current) : null;
}

function upgradeSummaryOrder(source) {
    if (source.includes('/* P30-ordered-summary */')) return source;
    const start = source.match(/^function onSummaryTurnStart\([^\n]*\) \{[\s\S]*?\n\}/gm);
    const end = source.match(/^function onSummaryTurnEnd\(\) \{[\s\S]*?\n\}/gm);
    const listener = '  [ctx.eventTypes.GENERATION_ENDED, onSummaryTurnEnd],';
    const controls = 'busy: () => bigSummaryBusy || pendingWriteBusy || quickBusy,';
    if (start?.length !== 1 || end?.length !== 1 ||
        stamp(start[0]) !== '882:2701084789' || stamp(end[0]) !== '2004:1338674057' ||
        source.split(listener).length !== 2 || source.split(controls).length !== 2) return source;
    const upgraded = source
        .replace(start[0], () => start[0].replace('if (dryRun) return;', "if (dryRun || type === 'quiet' || options?.quiet_prompt) return;"))
        .replace(end[0], () => '/* P30-ordered-summary */\nconst haroSummaryOrder = (' +
            createHaroSummaryOrder.toString() + ')();\nfunction onSummaryTurnEnd() { haroSummaryOrder.end(); }')
        .replace(listener, '  [ctx.eventTypes.MESSAGE_RECEIVED, haroSummaryOrder.received],\n' + listener)
        .replace(controls, controls + ' summaryPhase: haroSummaryOrder.phase,');
    return upgraded.replace(/^async function (?:runBigSummary|runStageSummary|generateHandoverPreviewText|syncUnresolvedItems)\([^\n]*\) \{[\s\S]*?\n\}/gm,
        fn => {
            const signature = stamp(fn);
            if (signature === '2514:3397596031') {
                return fn.replace('if (summaryEpoch !== turn.epoch || !latestLast', [
                    "if (turn.phase === 'failed' || (turn.reply && (latestLast !== turn.reply ||",
                    "        latestLast?.mes !== turn.body || (latestLast?.swipe_id ?? 0) !== turn.swipe)) ||",
                    '        summaryEpoch !== turn.epoch || !latestLast'
                ].join('\n'));
            }
            if (!['5265:130313330', '6027:4227663600', '3816:2425988395'].includes(signature)) return fn;
            return fn.replace('if (bigSummaryBusy || pendingWriteBusy)', 'if (bigSummaryBusy || pendingWriteBusy || haroSummaryOrder.locked())');
        });
}

// Only migrate our shipped 1.5.0.9 functions. User-edited functions survive
// history upgrades. Match the unescaped LF source as UTF-16.
export function upgradeRubyWriting(raw) {
    const source = raw.replace(/\r\n/g, '\n');
    const begin = source.indexOf('/* P16-ruby-writing */');
    const start = source.indexOf('function mountRubyWriting(', begin);
    const end = source.indexOf('})({\n    host, doc, ctx,', start) + 1;
    if (begin < 0 || start <= begin || end <= start || end > source.indexOf('/* end P16-ruby-writing */', start) ||
        source.split('function mountRubyWriting(').length !== 2) return raw;
    const installed = source.slice(start, end);
    const replacement = mountRubyWriting.toString().replaceAll('\r\n', '\n');
    // Both the standalone updater and the preset migration need to replace
    // the pair atomically. P30 used a different order function from P31/32.
    if (['30281:687426897','31479:107976090'].includes(stamp(installed))) {
        if (source.split('function createHaroSummaryOrder(').length !== 2 ||
            source.split('summaryPhase: haroSummaryOrder.phase,').length !== 2 ||
            !source.includes('  rubyWriting = (function mountRubyWriting(')) return raw;
        const upgraded = upgradeFollowupOrder(source);
        if (!upgraded) return raw;
        const output = upgraded.replace(installed, () => replacement);
        return raw.includes('\r\n') ? output.replaceAll('\n', '\r\n') : output;
    }
    if (source.includes('/* P31-haro-followups */')) return raw;
    if (installed !== replacement && !['23255:814846269', '26503:3086970195'].includes(stamp(installed))) return raw;
    const output = upgradeSummaryOrder(source.slice(0, start) + replacement + source.slice(end));
    if (output === source) return raw;
    return raw.includes('\r\n') ? output.replaceAll('\n', '\r\n') : output;
}
