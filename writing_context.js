// Haro runtime · Speaker selection, scene visibility and query windows.
import { graph } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { normalizeGraphMarkup, GRAPH_BLOCKS_RE, HARO_MEMORY_MARKER, detectTransAmPresence, restoreTransAmLabels, stripPrivatePanels } from './transam_bridge.js';
import { NARRATIVE_STRIP_RE } from './story_filter.js';
import { outgoingText } from './outgoing_text.js';
import { rowData } from './floor_source.js';
import { clearGenerationPrompts, currentStoryFilter, getSettings, toast } from './runtime_config.js';
import { personaStamp } from './turn_source.js';
import { promptState } from './runtime_state.js';
import { generationStats, memoryLogStore } from './diagnostics.js';
import { refreshMemoryPanel } from './memory_panel.js';
import * as hostScript from '../../../../script.js';
import { clipQueryRow, queryFromWindow, querySegmentsFromWindow, visibleFullFloors } from './recall_pipeline.js';
import { getReadIndex } from './graph_read_index.js';

export function inferLatestSceneLocation(rawChat, maxFloor = Infinity, targetGraph = graph) {
    const g = targetGraph || graph;
    if (typeof getReadIndex === 'function') {
        return getReadIndex(g).getLatestLocation(maxFloor);
    }
    let bestFloor = -1;
    let bestLoc = '';
    for (const ev of g.events.values()) {
        if (!ev || ev.npcRepair || g.isEventSourceDeleted(ev)) continue;
        const fl = Number(ev.messageId);
        if (!Number.isFinite(fl) || fl > maxFloor) continue;
        const loc = typeof ev.location === 'string' ? ev.location.trim() : '';
        if (!loc) continue;
        if (fl >= bestFloor) {
            bestFloor = fl;
            bestLoc = loc;
        }
    }
    return bestLoc;
}

/* ---------------------------- 角色解析 ---------------------------- */
function collectUserNames(context = getContext(), rawChat = [], extraChat = null) {
    const userNames = new Set(['User', 'user', '玩家', '你']);
    if (context?.name1 && String(context.name1).trim()) {
        const rawU = String(context.name1).trim();
        userNames.add(rawU);
        userNames.add(graph.resolveNpcId(rawU));
    }
    for (const [id, npc] of graph?.npcs || []) {
        if (!npc?.isProtagonist && id !== graph?.activePersonaId) continue;
        if (id) userNames.add(id);
        if (npc?.name && String(npc.name).trim()) userNames.add(String(npc.name).trim());
        for (const alias of npc?.aliases || []) {
            if (typeof alias === 'string' && alias.trim()) userNames.add(alias.trim());
        }
    }
    const lists = extraChat && extraChat !== rawChat ? [rawChat, extraChat] : [rawChat];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const m of list) {
            if (m?.is_user && m?.name && String(m.name).trim()) {
                const rawU = String(m.name).trim();
                userNames.add(rawU);
                userNames.add(graph.resolveNpcId(rawU));
            }
        }
    }
    return userNames;
}

function isExcludedFollowNpc(id) {
    return !id || Boolean(graph?.findExcludedNpc?.(id)) || Boolean(graph?.isNpcArchived?.(id));
}

// Resolve the latest explicit user action, ignoring quoted dialogue or casual mentions.
function followAction(text, userNames) {
    const forms = new Map();
    function add(form, id) {
        if (!form) return;
        if (!forms.has(form)) forms.set(form, new Set());
        forms.get(form).add(id);
    }
    for (const name of userNames) add(name, '');
    for (const [id, npc] of graph.npcs) {
        if (isExcludedFollowNpc(id) || userNames.has(id)) continue;
        const uniqueAliases = typeof graph.getUniqueAliasesForNpc === 'function'
            ? graph.getUniqueAliasesForNpc(id)
            : (Array.isArray(npc?.aliases) ? npc.aliases : []);
        for (const name of [id, npc?.name, ...uniqueAliases]) {
            if (typeof name !== 'string' || !name.trim()) continue;
            const trimmed = name.trim();
            add(trimmed, id);
            if (/^[\p{Script=Han}]{3,5}$/u.test(trimmed)) {
                add(trimmed.slice(0, 2), id);
                add(trimmed.slice(-2), id);
            }
        }
    }
    const names = [...forms.keys()].sort((a, b) => b.length - a.length);
    if (!names.length) return null;
    const pattern = names.map(n => n.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
    const namePattern = new RegExp(pattern, 'gu');
    const addressed = new Set();
    let solo = false;
    let cutaway = false;
    // Quoted dialogue is not a second instruction to switch viewpoints.
    const routingText = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\r\n]*"/g, ' ').trim();
    const clauses = routingText.split(/[，。；！？\n]|然后|随后|接着/);
    const callback = /^(?:(?:之后|以后|后|即刻|随即|立刻|马上|当即|直接|顺手|就|便|她|他|我)\s*){0,6}(?:回拨(?:了)?(?:电话|过去|给?(?:他|她|对方)|$)|回电|拨回去|打回去|回了(?:电话|消息|短信)|回复(?:了)?(?:他|她|对方|消息|短信|一句|过去|$))/;
    for (const [index, clause] of clauses.entries()) {
        if (/(?:独自|独处|一个人(?:在|去|回|留|坐|走|看|写|整理|洗|睡)|自己整理|关灯休息|挂断(?:了)?(?:电话|通话)|结束(?:了)?通话|放下(?:了)?(?:手机|听筒))/.test(clause)) {
            solo = true;
            cutaway = false;
            addressed.clear();
        }
        if (/(?:没有|并未|不想|不再|没打算|不打算|不准备|不接|别给|不要|想起|回忆|如果|假如|要是|打算明天)/.test(clause)) continue;
        for (const match of clause.matchAll(namePattern)) {
            const ids = forms.get(match[0]);
            if (ids.size !== 1 || ids.has('')) continue;
            const left = clause.slice(0, match.index).trimEnd();
            const right = clause.slice(match.index + match[0].length).trimStart();
            if (/(?:提起|提到|谈起|谈到|说起|聊起|关于)[^，。]*$/.test(left)) continue;
            if (/^(?:的)?(?:事|名字|照片|传闻|绯闻|秘密|事迹|故事|往事)/.test(right)) continue;
            // A named incoming sender is the interlocutor only if the user calls/replies back.
            const incoming = /(?:收到(?:来自)?|接到|看到|看见|读到|看完)$/.test(left)
                ? right.match(/^(?:(?:发来|打来)?的)(?:未接来电|短信|消息|来电|电话|语音)(.*)$/) : null;
            const rest = incoming?.[1].trim();
            const returnsContact = incoming && (callback.test(rest)
                || !rest && callback.test((clauses[index + 1] || '').trimStart()));
            const isCutaway = /(?:切到|切换到|转到|转向|镜头转至)$/.test(left);
            const direct = returnsContact || isCutaway || /(?:告诉|询问|问问|追问|叫住|喊住|联系|回复|回应|回拨|致电|打电话给|发短信给|发消息给|打给|拨给|发给|递给|走向|走到|找到|敲开|去见|去找|约见|看向|拨通|拨打|接听|接起|问)$/.test(left)
                || /(?:给|向|对|跟|和|与|找|叫|朝|冲|对着|朝着|转身对)$/.test(left)
                    && /^(?:哥|姐|先生|小姐)?(?:补发|发|打|回|拨|说|道|讲|聊|通话|对话|互动|联系|交谈|商量|见面|开口|打招呼|笑|挥手|点头|问|确认|约|叮嘱|解释|提|：|:)/.test(right)
                || /等$/.test(left) && /^(?:回来|下班|回家|进门).{0,10}(?:说|聊|问|谈|提起|试探)/.test(right)
                || /(?:接起|接听|接通|接了)[^，。]{0,10}$/.test(left) && /^(?:打来|拨来)?的(?:电话|来电)/.test(right)
                || !left && /^(?:哥|姐)?[：:，,]/.test(routingText.slice(match[0].length)) && routingText.startsWith(match[0]);
            if (!direct) continue;
            solo = false;
            cutaway = isCutaway;
            addressed.add([...ids][0]);
        }
    }
    if (!addressed.size && !solo) return null;
    const result = [...addressed];
    result.cutaway = cutaway;
    return result;
}

function continuingListener(previous, input, floor, userNames) {
    // userMsgPresent describes the *previous* user floor. Never expand physical
    // presence or unmask its assistant reply on the strength of that field.
    const raw = restoreTransAmLabels(String(previous ? rowData(previous).text : ''));
    const story = (raw.match(/<ta_zh\b[^>]*>([\s\S]*?)<\/ta_zh>/i)?.[1] || raw.replace(/<(\w+)\b[^>]*>[\s\S]*?<\/\1>/g, '')).trim();
    const ends = /挂断|挂了电话|忙音|通话(?:记录|结束)|结束通话|放下听筒|切断通话/;
    if (ends.test(story.slice(-300).replace(/(?:还没|没有|并未|未)挂断/g, '通话中'))) return [];
    if (!/对着听筒|继续通话|继续对电话那头|接着对电话那头/.test(input)
        && !/通话中|还没挂断|通话还在继续|电话那[头端]|听筒[里中]/.test(story.slice(-120))) return [];
    const listeners = new Set();
    for (const ev of graph.events.values()) {
        if (ev.messageId !== floor || ev.backfill) continue;
        for (const name of ev.userMsgPresent || []) {
            const id = graph.resolveNpcId(name);
            if (graph.npcs.has(id) && !userNames.has(id) && !graph.isProtagonistId?.(id) && !isExcludedFollowNpc(id)) listeners.add(id);
        }
    }
    return listeners.size === 1 ? [...listeners] : [];
}

function resolveFollowState(context = getContext(), chatOverride = null, settings = getSettings()) {
    if (settings.speakerMode === 'scene') {
        return { activeNpc: '', resolvedNpc: '', isSceneMode: true, presentNpcs: [], mentionedNpcs: [] };
    }
    if (settings.speakerMode === 'manual' && settings.activeSpeaker) {
        const activeNpc = settings.activeSpeaker.trim();
        return {
            activeNpc,
            resolvedNpc: activeNpc ? graph.resolveNpcId(activeNpc) : '',
            isSceneMode: false,
            presentNpcs: [],
            mentionedNpcs: []
        };
    }

    const rawCardName = String(context?.name2 || context?.characters?.[context.characterId]?.name || '').trim();
    const resolvedCardName = rawCardName ? graph.resolveNpcId(rawCardName) : '';

    const hasStoryNpcs = Array.from(graph.npcs.values()).some(n => !n?.isProtagonist);
    if (context?.groupId || (!hasStoryNpcs && graph.facts.size === 0)) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [] };
    }

    const rawChat = Array.isArray(context?.chat) ? context.chat : [];
    const scanChat = Array.isArray(chatOverride) && chatOverride.length > 0 ? chatOverride : rawChat;
    const userNames = collectUserNames(context, rawChat, scanChat);
    const activeProtag = graph.activePersonaId && graph.npcs.has(graph.activePersonaId) && !isExcludedFollowNpc(graph.activePersonaId)
        ? graph.activePersonaId : '';

    const maxFloor = rawChat.length > 0
        ? rawChat.length - 1
        : Math.max(-1, ...graph.messagePresence.keys());
    let latestPresenceFloor = -1;
    const presentNpcs = [];
    for (let f = maxFloor; f >= 0; f--) {
        const pres = graph.messagePresence.get(f);
        if (pres?.size > 0) {
            latestPresenceFloor = f;
            const seen = new Set();
            for (const p of pres) {
                const resolved = graph.resolveNpcId(p);
                if (!resolved || seen.has(resolved)) continue;
                if (isExcludedFollowNpc(resolved) || !graph.npcs.has(resolved)) continue;
                seen.add(resolved);
                presentNpcs.push(resolved);
            }
            break;
        }
    }

    const tail = scanChat.findLast(m => m && !m.is_system);
    const latest = tail?.is_user ? tail : rawChat.findLast(m => m && !m.is_system);
    const input = latest?.is_user ? String(rowData(latest).text || '').trim() : '';
    const action = input ? followAction(input, userNames) : null;
    const select = (targetNpcs, mentionedNpcs = []) => {
        const unique = [...new Set(targetNpcs.filter(Boolean))];
        const activeNpc = unique.length === 1 ? unique[0] : '';
        return { activeNpc, resolvedNpc: activeNpc, isSceneMode: !activeNpc, targetNpcs: unique, presentNpcs, mentionedNpcs, userNames };
    };
    const withProtag = (targets, includeProtag = Boolean(activeProtag)) => {
        if (!includeProtag || !activeProtag || targets.includes(activeProtag)) return targets;
        return [activeProtag, ...targets];
    };
    const isWorldEnsembleCard = !resolvedCardName || !graph.npcs.has(resolvedCardName);
    const nonProtagPresent = presentNpcs.filter(id => !graph.isProtagonistId?.(id) && !userNames.has(id));
    const soloPresenceFloor = latestPresenceFloor >= 0 && !nonProtagPresent.length
        && [...graph.messagePresence.get(latestPresenceFloor)].every(p => {
            const id = graph.resolveNpcId(p);
            return userNames.has(p) || userNames.has(id) || Boolean(graph.isProtagonistId?.(id));
        });

    if (isWorldEnsembleCard) {
        // World/ensemble card: keep 2.0.1 resolveSceneNpcs for normal on-stage interactions,
        // while honoring explicit solo/hangup, remote off-stage callback, and ongoing phone listeners.
        if (action) {
            if (!action.length) return select(activeProtag ? [activeProtag] : []);
            if (action.every(id => !presentNpcs.includes(id))) {
                return select(action.cutaway ? action : withProtag(action, Boolean(activeProtag && presentNpcs.includes(activeProtag))), action);
            }
        } else if (soloPresenceFloor) {
            const lastAssistant = rawChat.findLastIndex(m => m && !m.is_system && !m.is_user);
            const listeners = lastAssistant === latestPresenceFloor
                ? continuingListener(rawChat[lastAssistant], input, latestPresenceFloor, userNames) : [];
            const protagHere = Boolean(activeProtag && presentNpcs.includes(activeProtag));
            return listeners.length
                ? select(withProtag(listeners, protagHere))
                : select(protagHere ? [activeProtag] : []);
        }
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: true, presentNpcs, mentionedNpcs: [], userNames };
    }

    if (action) {
        if (!action.length) return select(activeProtag ? [activeProtag] : []);
        return select(action.cutaway ? action : withProtag(action, Boolean(activeProtag && presentNpcs.includes(activeProtag))), action);
    }
    if (soloPresenceFloor) {
        const lastAssistant = rawChat.findLastIndex(m => m && !m.is_system && !m.is_user);
        const listeners = lastAssistant === latestPresenceFloor
            ? continuingListener(rawChat[lastAssistant], input, latestPresenceFloor, userNames) : [];
        const protagHere = Boolean(activeProtag && presentNpcs.includes(activeProtag));
        return listeners.length
            ? select(withProtag(listeners, protagHere))
            : select(protagHere ? [activeProtag] : []);
    }

    let cardEverPresent = false;
    for (const pres of graph.messagePresence.values()) {
        if (pres?.has(resolvedCardName)) {
            cardEverPresent = true;
            break;
        }
    }
    const cardSpokeInChat = rawChat.some(
        m => m && !m.is_user && !m.is_system && m.name && graph.resolveNpcId(String(m.name).trim()) === resolvedCardName
    );
    if (!cardEverPresent && !cardSpokeInChat) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs: [], mentionedNpcs: [], userNames };
    }

    if (!presentNpcs.length || presentNpcs.includes(resolvedCardName)) {
        return { activeNpc: rawCardName, resolvedNpc: resolvedCardName, isSceneMode: false, presentNpcs, mentionedNpcs: [], userNames };
    }
    return select(presentNpcs);
}

export function resolveActiveNpc(chatOverride = null) {
    return resolveFollowState(getContext(), chatOverride).activeNpc;
}

export function writingPerspective(ctx, s = getSettings(), chatOverride = null) {
    return resolveFollowState(ctx, chatOverride, s);
}

export function samePerspective(captured, ctx) {
    const current = writingPerspective(ctx);
    if (captured.personaStamp != null && captured.personaStamp !== personaStamp(ctx)) return false;
    return current.isSceneMode === captured.isSceneMode &&
        (current.isSceneMode || current.resolvedNpc === captured.activeNpc);
}

export const perspectiveChanged = '发言角色已改变，本轮已停止。请确认当前角色后重新生成。';
export function discardStalePrompt(data, ctx, epoch, reason = perspectiveChanged, captured = promptState.lastInterceptorSnapshot) {
    if (captured?.epoch === epoch && captured.recallLogId) {
        // stopGeneration can synchronously emit GENERATION_STOPPED. Commit
        // the specific reason first so the generic event cannot replace it.
        memoryLogStore?.recordOutgoing?.(captured.chatId, captured.recallLogId, {
            failed:true, stats:generationStats(captured.trace, 'haro', reason)
        });
    }
    // The old perspective may already be mixed into ST's messages. Removing
    // only our prompt slot (or throwing inside the event bus) cannot undo it.
    if (data.messages === ctx?.chat) data.messages = [];
    else data.messages.splice(0);
    promptState.storyPlans.delete(data);
    if (epoch !== promptState.generationEpoch) return;
    clearGenerationPrompts();
    promptState.pendingRecallContext = null;
    ctx?.stopGeneration?.();
    toast(reason, 'warning');
    refreshMemoryPanel();
}

const HOST_MACRO_RE = /\{\{[\s\S]*?\}\}|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/i;

// SillyTavern's getExtensionPrompt() trims each extension prompt and passes it
// through substituteParams(). Mirror that exact host transform before injecting
// and snapshotting so macros like {{user}} in stored profiles/facts never cause
// false-negative delivery verification or skip downstream prompt passes.
export function resolveHostExtensionPrompt(text, ctx) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return '';
    if (!HOST_MACRO_RE.test(trimmed)) return trimmed;
    const sub = typeof ctx?.substituteParams === 'function'
        ? ctx.substituteParams
        : (typeof hostScript?.substituteParams === 'function' ? hostScript.substituteParams : null);
    if (sub) {
        try {
            const expanded = sub(trimmed);
            if (typeof expanded === 'string' && expanded.trim()) return expanded.trim();
        } catch { /* keep trimmed */ }
    }
    return trimmed;
}

export function resolveHostMacroLine(line, ctx) {
    if (typeof line !== 'string' || !HOST_MACRO_RE.test(line)) return line;
    return resolveHostExtensionPrompt(line, ctx);
}

export function diagnoseUnverifiedMemory(data, systems, parts, ownMemory) {
    if (!ownMemory) return '';
    const hasMarker = text => text.includes(HARO_MEMORY_MARKER) || text.includes('<epistemic_long_term_memory');
    const dupCount = parts.reduce((max, part) => {
        if (!part) return max;
        let count = 0;
        for (const text of systems) {
            let idx = text.indexOf(part);
            while (idx >= 0) {
                count++;
                idx = text.indexOf(part, idx + part.length);
            }
        }
        return Math.max(max, count);
    }, 0);
    if (dupCount > 1) {
        return '未能核对原因：system 消息中检测到多份相同记忆块（未唯一匹配）';
    }
    if (systems.some(hasMarker)) {
        return '未能核对原因：system 消息中存在哈罗记忆块，但内容与注入原文不一致（可能被宏替换、正则或其它扩展改写）';
    }
    if (data.messages.some(m => m?.role !== 'system' && hasMarker(outgoingText(m)))) {
        return '未能核对原因：哈罗记忆块位于非 system 消息中（可能被预设或插件转换了角色）';
    }
    return '未能核对原因：最终请求中未找到哈罗记忆块（可能被上下文上限裁剪或其它插件移除）';
}

/* ---------------------------- 拦截器 ------------------------------ */
// A truncated reasoning prefix and a separate, complete reasoning block
// can otherwise consume the whole story between them. Recover only a
// complete, plain narrative. A private panel never opens a new story.
export function prepareWriterMarkup(text) {
    text = restoreTransAmLabels(normalizeGraphMarkup(text)).replace(/<((?:ta|tw)_(?:dice_settled|roll_pool))\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'');
    if (!/<(?:thinking|think|thought)\b/i.test(text)) return text;
    return text
        .replace(/<(thinking|think|thought)\b[^>]*>[^<]*?(<((?:ta|tw)_zh)\b[^>]*>[^<]+<\/\3\s*>\s*)(?=<\1\b[^>]*>[^<]*<\/\1\s*>)/gi, '$2')
        // Preserve explicitly quoted markup as an inert example. Never
        // treat code formatting as an escape for a private character panel.
        .replace(/(?:\x60{3}[^\x60]*\x60{3}|\x60[^\x60\r\n]*\x60)/g, sample =>
            sample.replace(/<(thinking|think|thought)>[^<]*<\/\1\s*>/gi, literal =>
                literal.replaceAll('<', '&lt;').replaceAll('>', '&gt;')));
}

export function narrativeText(message, continuing = false) {
    if (typeof message?.mes !== 'string' || message.is_user || message.is_system) return message?.mes;
    const text = stripPrivatePanels(prepareWriterMarkup(message.mes));
    if (!continuing) return text.replace(GRAPH_BLOCKS_RE, '').replace(NARRATIVE_STRIP_RE, '');
    // 三红续写护栏要区分未闭合、已闭合和尚未生成的建图块。
    return text.replace(NARRATIVE_STRIP_RE, (block, tag) =>
        /^(ta_graph_delta|graph_op)$/i.test(tag) ? block : '');
}

export function buildCleanQuery(chat,floors,npc,isSceneMode=false,storyFilter=null) {
    return queryFromWindow(chat,floors,npc,isSceneMode,storyFilter||currentStoryFilter(),isKnownAbsent);
}

export function buildQuerySegments(chat,floors,npc,isSceneMode=false,storyFilter=null) {
    return querySegmentsFromWindow(chat,floors,npc,isSceneMode,storyFilter||currentStoryFilter(),isKnownAbsent);
}

export function computeVisibleFullFloors(chat,floors,raw,cutoff,npc,scene,settings,target=graph,start=null) {
    return visibleFullFloors(chat,floors,raw,cutoff,npc,scene,settings,target,start);
}

function isKnownAbsent(npc, floor) {
    const present = graph.messagePresence.get(floor);
    return present?.size > 0 && !present.has(npc);
}

/**
 * Codex #3 修复：获取截至 maxFloor 时最新观测到的单一场景同场人员。
 * 一旦遇到最近一条有 messagePresence 记录的非系统楼层即停止，绝不跨越排除发言人的最新场景倒回旧场景，也不跨多楼拼凑或回退全名册。
 */
export function resolveLatestObservedPresence(rawChat, maxFloor = Infinity, view = graph) {
    if (!Array.isArray(rawChat) || !rawChat.length) return [];
    const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
    let checked = 0;
    for (let i = start; i >= 0 && checked < 2; i--) {
        if (rawChat[i]?.is_system) continue;
        checked++;
        const pres = view.messagePresence.get(i);
        if (pres?.size) {
            return [...pres].filter(p => view.npcs.has(p) && !view.isNpcArchived?.(p));
        }
    }
    return [];
}

export function resolveVisiblePresentNpcsForNpc(rawChat, resolvedNpc, maxFloor = Infinity, view = graph) {
    if (!resolvedNpc) return [];
    const latest = resolveLatestObservedPresence(rawChat, maxFloor, view);
    if (latest.includes(resolvedNpc)) return latest;
    return [resolvedNpc];
}

function findNameOccurrenceIndex(lowerText, needle, from = 0) {
    if (!needle) return -1;
    let index = lowerText.indexOf(needle, from);
    if (!/^[a-z0-9_-]+$/i.test(needle)) return index;
    while (index >= 0) {
        if (!/[a-z0-9_]/i.test(lowerText[index-1] || '') &&
            !/[a-z0-9_]/i.test(lowerText[index+needle.length] || '')) return index;
        index = lowerText.indexOf(needle,index+1);
    }
    return -1;
}

// Mentioning a name can make it a useful search term without inviting that
// person's private point of view. Observe actual presence independently.
function sceneMentionIntent(text, start, length) {
    const left = text.slice(Math.max(0, start - 24), start).trimEnd();
    const right = text.slice(start + length, start + length + 24).trimStart();
    if (/(?:别|不许|不要|不准|不用|没(?:有)?|并未|不想|不打算|禁止|如果|假如|要是|等到|回忆|听说|想起|提到|提起|说起|聊起|谈起|谈论|关于|有关|想念|打听|好奇|据说|转述|想知道)[^，。！？；\n]{0,8}$/.test(left)) return 'topic';
    if (/^(?:早就|已经|刚刚?|也|仍然?|现在|此时|暂时|还|并|又|已|却|正){0,3}(?:不在(?!乎|意)|离场|退场|离开|走了|走远|走出|出门了|未到|没来|缺席|远在|在外地|离去|不见踪影)/.test(right) ||
        /送走了?$/.test(left)) return 'absent';
    if (/^的(?!视角)/.test(right)) return 'topic';
    if (/(?:镜头|视角|场景|画面|切镜|切换|转场)(?:切换|切|转|移)?(?:到|回|至|向)?(?:了)?[：:\s]*$/.test(left) ||
        /^(?:的)?视角(?:[，。：:！!?？\s]|$)/.test(right) ||
        /(?:@|＠|呼叫|呼喊|叫住|喊住|喊道|叫来|请来|找来|唤来|找到了?|找|喊|问问|问|叫|转向|看向|望向|走向|拨通|打电话给|联系|向|对)(?:了|着)?[：:“「"\s]*$/.test(left) ||
        /^(?:突然|终于|刚好|这时|又|正|也|推门|从.{1,8})?(?:登场|出场|入场|出现|来到|走进|进来|进门|推门而入|回来了?|返回|现身|抵达|赶到|开口|答道|接通了)/.test(right) ||
        /(?:^|[。！？!?\n：“「"])$/.test(left) && /^(?:[!！]|[，,：:\s]*(?:你|您|请|快来|过来|来一下|听我)|[，,][^。！？]{1,14}[？?])/.test(right)) return 'active';
    return 'mention';
}

function extractMentionedNpcsFromText(text, targetGraph = graph, { presentNpcs = [], intents = null } = {}) {
    if (typeof text !== 'string' || !text.trim() || !targetGraph?.npcs?.size) return [];
    const lower = text.toLowerCase();
    const hits = new Map(); // npcId -> bestIdx
    const recordHit = (id, needle) => {
        let idx = findNameOccurrenceIndex(lower, needle);
        if (idx < 0) return;
        const prev = hits.get(id);
        if (prev === undefined || idx < prev) hits.set(id, idx);
        if (!intents) return;
        // A later explicit entrance can reverse an earlier departure.
        while (idx >= 0) {
            const kind = sceneMentionIntent(lower, idx, needle.length);
            const prior = intents.get(id);
            if (kind !== 'mention' && (!prior || idx >= prior.idx && kind !== 'topic')) intents.set(id, { kind, idx });
            idx = findNameOccurrenceIndex(lower, needle, idx + needle.length);
        }
    };

    // 第一轮：无歧义真名、规范 ID 与唯一专属别名（可跨场景点名，例如「去找阿灿」）
    for (const [id, npc] of targetGraph.npcs) {
        if (!id || targetGraph.findExcludedNpc?.(id) || targetGraph.isNpcArchived?.(id)) continue;
        const uniqueAliases = typeof targetGraph.getUniqueAliasesForNpc === 'function'
            ? targetGraph.getUniqueAliasesForNpc(id)
            : (Array.isArray(npc?.aliases) ? npc.aliases : []);
        const names = [id, npc?.name, ...uniqueAliases]
            .filter(n => typeof n === 'string' && n.trim().length >= 2);
        for (const rawName of new Set(names)) {
            recordHit(id, rawName.trim().toLowerCase());
        }
    }

    // 第二轮：泛称/共享歧义称呼（如「大叔」「老板」「老陈」）——绝不跨场景捞人！
    // 仅当当前在场名单 presentNpcs 中恰好唯独 1 位角色拥有该称呼时，才消歧为焦点角色。
    const presentSet = new Set(
        (Array.isArray(presentNpcs) ? presentNpcs : [])
            .map(p => targetGraph.resolveNpcId?.(p) || p)
            .filter(id => id && targetGraph.npcs.has(id) && !targetGraph.findExcludedNpc?.(id) && !targetGraph.isNpcArchived?.(id))
    );
    if (presentSet.size > 0 && typeof targetGraph.getContextualAliasesForNpc === 'function') {
        const ownersByAlias = new Map(); // lowerAlias -> Set<npcId>
        for (const pid of presentSet) {
            for (const ca of targetGraph.getContextualAliasesForNpc(pid)) {
                const key = ca.trim().toLowerCase();
                if (!key) continue;
                if (!ownersByAlias.has(key)) ownersByAlias.set(key, new Set());
                ownersByAlias.get(key).add(pid);
            }
        }
        for (const [aliasKey, owners] of ownersByAlias) {
            if (owners.size !== 1) continue; // 同场有 2+ 人共享该称呼时绝不瞎猜
            recordHit([...owners][0], aliasKey);
        }
    }

    return [...hits.entries()]
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([id]) => id);
}

function getLatestUserMessageText(rawChat, maxFloor = Infinity) {
    if (!Array.isArray(rawChat) || !rawChat.length) return '';
    const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
    let nonSysChecked = 0;
    for (let i = start; i >= 0 && nonSysChecked < 3; i--) {
        const m = rawChat[i];
        if (!m || m.is_system) continue;
        nonSysChecked++;
        if (typeof m.mes !== 'string' || !m.mes.trim()) continue;
        // A continuation must not replay an old command to cut to another scene.
        return m.is_user ? m.mes.trim() : '';
    }
    return '';
}

export function currentQueryTurn(rawChat, queryText, maxFloor) {
    const latest = getLatestUserMessageText(rawChat, maxFloor);
    if (!latest || !queryText) return '';
    if (queryText.endsWith(latest)) return latest;
    // Very long messages may be clipped by buildCleanQuery. Never re-introduce
    // text missing from the already filtered query.
    if (queryText.length !== 1500 || latest.length <= 1019) return '';
    // At most 480 characters of history were reserved before a clipped input.
    for (let i = queryText.indexOf('\n'); i >= 0 && i <= 480; i = queryText.indexOf('\n', i+1)) {
        const tail = queryText.slice(i+1);
        if (tail === clipQueryRow(latest, tail.length)) return tail;
    }
    return queryText === clipQueryRow(latest, 1500) ? queryText : '';
}

export function resolveSceneNpcs(rawChat, { maxFloor = Infinity, queryText = '', observedPresent = null, turnText, view = graph } = {}) {
    const present = Array.isArray(observedPresent)
        ? observedPresent.filter(p => view.npcs.has(p) && !view.findExcludedNpc?.(p) && !view.isNpcArchived?.(p))
        : resolveLatestObservedPresence(rawChat, maxFloor, view);
    const latestUserText = turnText ?? getLatestUserMessageText(rawChat, maxFloor);
    const intents = new Map();
    const mentions = extractMentionedNpcsFromText(latestUserText, view, { presentNpcs: present, intents });
    const intent = id => intents.get(id)?.kind;
    const userMentioned = mentions.filter(id => intent(id) === 'active' ||
        (!intent(id) && (present.includes(id) || !present.length && !view.messagePresence.size)));
    const contextual = mentions.length ? [] : extractMentionedNpcsFromText(queryText, view, {
        presentNpcs: present, intents: present.length ? null : intents
    });
    const queryMentioned = mentions.length ? userMentioned : contextual.filter(id => !intent(id) || intent(id) === 'active');

    const ordered = [];
    const addUnique = (id) => {
        if (!id || !view.npcs.has(id) || view.findExcludedNpc?.(id) || view.isNpcArchived?.(id) || intent(id) === 'absent' ||
            (!present.includes(id) && intent(id) === 'topic')) return;
        if (!ordered.includes(id) && ordered.length < 4) ordered.push(id);
    };

    // 1. 优先纳入本轮玩家明确点名的角色与当前场景真实在场人员；只要命中即止步，绝不向前几十楼捞已离场角色凑满 4 人
    for (const id of userMentioned) addUnique(id);
    for (const id of present) addUnique(id);

    // 2. 若当前 1-2 楼既无在场记录也无玩家点名，先看最近两楼查询文本点名，再最多有限回看最近 6 条非系统楼的首个在场快照
    if (!ordered.length) {
        for (const id of queryMentioned) addUnique(id);
    }
    if (!ordered.length && !present.length && Array.isArray(rawChat) && rawChat.length) {
        const start = Math.min(rawChat.length - 1, Number.isFinite(maxFloor) ? maxFloor : rawChat.length - 1);
        let checked = 0;
        for (let i = start; i >= 0 && checked < 6; i--) {
            if (rawChat[i]?.is_system) continue;
            checked++;
            const pres = view.messagePresence.get(i);
            if (pres?.size) {
                for (const p of pres) addUnique(p);
                break;
            }
        }
    }

    // 3. 兼容未记录 messagePresence 的纯导入图谱
    if (!ordered.length && !mentions.length && !contextual.length && !present.length) {
        for (const id of view.npcs.keys()) {
            addUnique(id);
            if (ordered.length >= 4) break;
        }
    }

    const focusNpcs = userMentioned.length
        ? userMentioned.filter(id => ordered.includes(id))
        : (queryMentioned.length ? queryMentioned.filter(id => ordered.includes(id)) : []);
    return { sceneNpcs: ordered, focusNpcs };
}

export function transamWindowCoordinated(ctx, settings = getSettings()) {
    if (settings.transamWindowOwner === 'haro') return false;
    return detectTransAmPresence(ctx, globalThis).live;
}
