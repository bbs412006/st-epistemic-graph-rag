import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { auditMemory } from '../memory_audit.js';
import {
    isMechanismLoreEntry,
    collectCharacterLoreEntries,
    matchLoreEntriesForNpc,
    heuristicExtractProfileFromLore,
    parseLoreProfileResponse,
    buildSilentTurnExtractionMessages,
    parseSilentTurnDeltaResponse
} from '../lore_profile_sync.js';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

// =========================================================================
// 1. 动态角色固有档案（公开/私密分层、0 泄密、删楼/Swipe/截断回滚与合并）
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.ensureNpc('阳灿', '阳灿', ['阿灿']);
    g.ensureNpc('伦欣桐', '伦欣桐', []);

    // 世界书初始骨架允许写入 abilities，剧情更新不允许私自加 abilities
    const seedRes = g.updateNpcProfile('阳灿', {
        role: '县高中高二转学生',
        appearance: '左腕常年系红绳',
        status: '借住在老茶馆后院',
        publicTraits: '话少警觉',
        privateTraits: '暗中调查三年前失踪案的真实目击者'
    }, { floor: 0, source: 'lorebook', recordRevision: false, allowAbilities: true, addAbilities: ['辨音'], addAliases: ['小阳'], loreSeeded: true, loreEntryHash: 'h001' });
    assert.equal(seedRes.changed, true);
    assert.deepEqual(g.npcs.get('阳灿').abilities, ['辨音']);
    assert.ok(g.npcs.get('阳灿').aliases.includes('小阳'));

    // 第 10 楼剧情演化（记录修订），同时测试剧情来源绝不可私自加专长
    g.updateNpcProfile('阳灿', {
        appearance: '左腕红绳已摘，右肩缠绷带',
        status: '暂避县医院病房'
    }, { floor: 10, source: 'story', recordRevision: true, addAbilities: ['读心术'] });
    assert.equal(g.npcs.get('阳灿').abilities.includes('读心术'), false, 'story source must NOT silently add abilities');
    assert.equal(g.getNpcProfile('阳灿').appearance, '左腕红绳已摘，右肩缠绷带');
    assert.equal(g.getNpcProfile('阳灿').revisionCount, 1);

    // 第 20 楼再演化，测试 Swipe 分支保存与切换
    g.updateNpcProfile('阳灿', { role: '实习记者', status: '已搬回县城公寓' }, { floor: 20, source: 'story', recordRevision: true });
    assert.equal(g.getNpcProfile('阳灿').role, '实习记者');

    // 切到 Swipe 1（分支 0 快照保存，第 20 楼回滚）
    g.switchSwipeBranch(20, 0, 1);
    assert.equal(g.getNpcProfile('阳灿').role, '县高中高二转学生', 'switching to fresh swipe 1 must revert floor 20 profile mutation');
    assert.equal(g.getNpcProfile('阳灿').status, '暂避县医院病房');

    // 切回 Swipe 0（精确恢复第 20 楼属性）
    const restored = g.switchSwipeBranch(20, 1, 0);
    assert.equal(restored, true);
    assert.equal(g.getNpcProfile('阳灿').role, '实习记者', 'switching back to swipe 0 must restore floor 20 profile mutation');

    // 删楼前测试公开/私密双层防泄密注入
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 10, participants: ['阳灿', '伦欣桐'], timestamp: '第10楼' },
        facts: [{ id: 'f_shared', content: '两人在县医院走廊碰面。', entities: ['阳灿', '伦欣桐'], isSecret: false }],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_shared', sourceType: 'ACTOR', learnedAtMsg: 10 },
            { npcId: '伦欣桐', factId: 'f_shared', sourceType: 'ACTOR', learnedAtMsg: 10 }
        ]
    });

    const soloYang = g.buildEpistemicPrompt({ npcId: '阳灿', activeFacts: [], historicalFacts: [], maxPromptChars: 3200 });
    assert.ok(soloYang.includes('实习记者'), 'single-speaker prompt includes public role');
    assert.ok(soloYang.includes('暗中调查三年前失踪案的真实目击者'), 'single-speaker prompt includes own privateTraits');

    const soloLun = g.buildEpistemicPrompt({ npcId: '伦欣桐', activeFacts: [], historicalFacts: [], maxPromptChars: 3200 });
    assert.equal(soloLun.includes('暗中调查三年前失踪案'), false, 'other NPC single-speaker prompt must NEVER leak privateTraits');

    const scenePrompt = await g.buildSceneEpistemicPrompt(['阳灿', '伦欣桐'], 21, '医院', { presentNpcs: ['阳灿', '伦欣桐'] });
    assert.ok(scenePrompt.includes('实习记者'), 'scene prompt includes public profile traits');
    const privateBlockMatch = scenePrompt.match(/<private_memory of="阳灿">([\s\S]*?)<\/private_memory>/);
    assert.ok(privateBlockMatch && privateBlockMatch[1].includes('暗中调查三年前失踪案'), 'scene prompt puts privateTraits strictly inside owner private_memory');
    const sharedHead = scenePrompt.split('<private_memory')[0];
    assert.equal(sharedHead.includes('暗中调查三年前失踪案'), false, 'privateTraits must NEVER leak into shared scene header');

    // 序列化 / 反序列化往返
    const raw = g.serialize({ includeEmbeddings: false });
    const g2 = new LongTermEpistemicGraph();
    g2.deserialize(raw);
    assert.equal(g2.getNpcProfile('阳灿').role, '实习记者');
    assert.equal(g2.getNpcProfile('阳灿').revisionCount, 2);

    // 删楼平移 + 截断回滚
    g2.shiftFloorsAfterDelete(5);
    assert.equal(g2.getNpcProfile('阳灿').updatedAtMsg, 19, 'deleting floor 5 shifts floor-20 update to floor 19');
    g2.truncateFromFloor(10);
    assert.equal(g2.getNpcProfile('阳灿').role, '县高中高二转学生', 'truncateFromFloor(10) reverts shifted floor-19 mutation');
    assert.equal(g2.getNpcProfile('阳灿').appearance, '左腕红绳已摘，右肩缠绷带', 'floor-9 (shifted from 10) mutation remains intact');
    g2.rollbackFloor(9);
    assert.equal(g2.getNpcProfile('阳灿').appearance, '左腕常年系红绳', 'rollbackFloor(9) restores pre-story lorebook appearance');

    // 合并角色保留档案
    g2.ensureNpc('黑衣人');
    g2.updateNpcProfile('黑衣人', { privateTraits: '曾在码头盯梢' }, { source: 'manual' });
    g2.mergeNpcs('黑衣人', '伦欣桐');
    assert.equal(g2.getNpcProfile('伦欣桐').privateTraits, '曾在码头盯梢');
}

// =========================================================================
// 2. 遇人按需世界书匹配 + 机制条目过滤 + 双轨后台静默建图解析
// =========================================================================
{
    assert.equal(isMechanismLoreEntry({ comment: 'MVU变量状态栏', content: '[initvar] hp=100' }), true);
    assert.equal(isMechanismLoreEntry({ comment: '爱的思维链COT', content: '<thinking>步骤</thinking>' }), true);
    assert.equal(isMechanismLoreEntry({ comment: '事件｜#1-#10', content: '大总结内容', extra: { ta_big_summary_v1: { batch: 'b1' } } }), true);
    assert.equal(isMechanismLoreEntry({ comment: '阳灿人物设定', content: '身份：县高中转学生\n外貌：左腕系红绳\n专长：辨音' }), false);

    const mockCtx = {
        characterId: 0,
        characters: [{
            avatar: 'shenren.png',
            data: {
                extensions: { world: '沈仁县设定书' },
                character_book: {
                    entries: [{ uid: 99, comment: '内嵌路人甲', key: ['路人甲'], content: '身份：杂货铺老板' }]
                }
            }
        }],
        chatMetadata: { ta_big_summary_v1: { book: '三红动态大总结书' } },
        world_info: { charLore: [{ name: 'shenren.png', extraBooks: ['三红动态大总结书', '沈仁县副设定'] }] },
        async loadWorldInfo(name) {
            if (name === '三红动态大总结书') return { entries: { 0: { comment: '阳灿', key: ['阳灿'], content: '不该被当作设定书读取' } } };
            if (name === '沈仁县设定书') {
                return {
                    entries: {
                        0: { comment: 'MVU状态栏初始化', key: ['状态栏'], content: '[initvar] gold=0' },
                        1: { comment: '阳灿', key: ['阳灿', '阿灿'], content: '身份：县高中高二转学生\n外貌：左腕系红绳\n性格：话少警觉\n别名：小阳、大叔\n专长：辨音、速记\n秘密：私下调查失踪案' },
                        2: { comment: '未出场角色丙', key: ['角色丙'], content: '身份：远方神秘人' }
                    }
                };
            }
            if (name === '沈仁县副设定') {
                return { entries: { 0: { comment: '阳灿补充', key: ['阳灿'], content: '处境：借住在老茶馆后院' } } };
            }
            return null;
        }
    };

    const loreEntries = await collectCharacterLoreEntries(mockCtx);
    assert.equal(loreEntries.some(e => e.content.includes('不该被当作设定书读取')), false, 'must strictly exclude TRANS-AM dynamic summary worldbook');
    assert.equal(loreEntries.some(e => e.comment.includes('MVU')), false, 'must filter out mechanism entries');

    const matchYc = matchLoreEntriesForNpc(loreEntries, '阳灿', ['阿灿']);
    assert.equal(matchYc.matched.length, 2, 'must match only 阳灿 entries, ignoring un-encountered NPCs');
    assert.ok(matchYc.hash.length === 8);

    const heur = heuristicExtractProfileFromLore('阳灿', matchYc.combinedText);
    assert.equal(heur.role, '县高中高二转学生');
    assert.equal(heur.appearance, '左腕系红绳');
    assert.equal(heur.status, '', 'local no-LLM fallback omits stage-sensitive status to avoid future spoilers');
    assert.equal(heur.privateTraits, '', 'local no-LLM fallback omits stage-sensitive privateTraits');
    assert.ok(heur.aliases.includes('小阳') && !heur.aliases.includes('大叔'), 'generic title alias 大叔 must be filtered out');
    assert.ok(heur.abilities.includes('辨音'));

    const llmParsed = parseLoreProfileResponse('```json\n{"role":"转学生","appearance":"红绳","status":"茶馆","publicTraits":"警觉","privateTraits":"查案","aliases":["小阳","大叔"],"abilities":["辨音"]}\n```', '阳灿');
    assert.equal(llmParsed.status, '茶馆');
    assert.equal(llmParsed.privateTraits, '查案');
    assert.deepEqual(llmParsed.aliases, ['小阳']);
    assert.deepEqual(llmParsed.abilities, ['辨音']);

    const silentMsgs = buildSilentTurnExtractionMessages({ floor: 5, userText: '你手腕怎么受伤了？', assistantText: '阳灿低头看了一眼缠着绷带的右肩。', knownNpcs: ['阳灿'] });
    assert.equal(silentMsgs.length, 2);
    const silentDelta = parseSilentTurnDeltaResponse('{"present":["阳灿"],"facts":[{"id":"f1","content":"阳灿右肩缠着绷带。"}],"grants":[{"npcId":"阳灿","factId":"f1","sourceType":"ACTOR"}],"profilePatches":[{"npc":"阳灿","appearance":"右肩缠着绷带"}]}');
    assert.equal(silentDelta.profilePatches[0].npc, '阳灿');
}

// =========================================================================
// 3. 手动精修 CRUD 与可视化体检一键消解
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    const added = g.addManualFact({ content: '阳灿把铜钥匙藏在柜底。', messageId: 12, npcIds: ['阳灿'], sourceType: 'ACTOR', isSecret: true });
    assert.ok(g.facts.has(added.factId));
    assert.equal(g.facts.get(added.factId).isSecret, true);

    assert.equal(g.updateFact(added.factId, { content: '阳灿把铜钥匙藏在茶罐底。', isSecret: false }), true);
    assert.equal(g.facts.get(added.factId).content, '阳灿把铜钥匙藏在茶罐底。');
    assert.equal(g.facts.get(added.factId).isSecret, false);

    assert.equal(g.grantManualKnowledge('伦欣桐', added.factId, { sourceType: 'HEARSAY', distortedContent: '听说阳灿把玉佩藏在柜底。' }), true);
    assert.equal(g.knowledgeEdges.get('伦欣桐').get(added.factId).distortedContent, '听说阳灿把玉佩藏在柜底。');

    // 重复事实一键去重合并（保留两边的认知边）
    const dup = g.addManualFact({ content: '阳灿把铜钥匙藏在茶罐底。', messageId: 12, npcIds: ['张警官'], sourceType: 'WITNESS' });
    const audit1 = auditMemory(g);
    assert.equal(audit1.duplicates.length, 1);
    assert.equal(g.resolveAuditDuplicate(added.factId, dup.factId), true);
    assert.equal(g.facts.has(dup.factId), false);
    assert.equal(g.knowledgeEdges.get('张警官').has(added.factId), true, 'duplicate merge must migrate knowledge edge losslessly');

    // 跨楼层状态演进入库自动串链（不再误报冲突，同时保留知情时间差）
    await g.ingestEvent({
        event: { id: 'e_st1', messageId: 15, participants: ['阳灿'] },
        facts: [{ id: 'f_st1', content: '铜钥匙在阳灿手里', state: { entity: '铜钥匙', field: '持有者', value: '阳灿' } }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_st1', sourceType: 'ACTOR', learnedAtMsg: 15 }]
    });
    await g.ingestEvent({
        event: { id: 'e_st2', messageId: 18, participants: ['阳灿'] },
        facts: [{ id: 'f_st2', content: '铜钥匙交给了玩家', state: { entity: '铜钥匙', field: '持有者', value: '玩家' } }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_st2', sourceType: 'ACTOR', learnedAtMsg: 18 }]
    });
    assert.equal(g.facts.get('f_st1').supersededBy, 'f_st2', 'cross-floor state update must auto-chain supersession');
    assert.equal(auditMemory(g).conflicts.length, 0, 'cross-floor auto-chained state must not be reported as conflict');

    // 同楼层互斥状态冲突一键消解
    await g.ingestEvent({
        event: { id: 'e_cf1', messageId: 20, participants: ['阳灿'] },
        facts: [
            { id: 'f_cf1', content: '铜钥匙锁在抽屉里', state: { entity: '铜钥匙', field: '存放处', value: '抽屉' } },
            { id: 'f_cf2', content: '铜钥匙放在门垫下', state: { entity: '铜钥匙', field: '存放处', value: '门垫下' } }
        ],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_cf1', sourceType: 'ACTOR', learnedAtMsg: 20 },
            { npcId: '阳灿', factId: 'f_cf2', sourceType: 'ACTOR', learnedAtMsg: 20 }
        ]
    });
    const audit2 = auditMemory(g);
    assert.equal(audit2.conflicts.length, 1);
    assert.equal(g.resolveAuditConflict('f_cf2', 'f_cf1'), true);
    const audit3 = auditMemory(g);
    assert.equal(audit3.conflicts.length, 0, 'resolving same-floor conflict must link supersession chain and clear conflict');
}

// =========================================================================
// 4. Phase 1C 面板 UI 沙箱验证（档案编辑、内联改记忆、矩阵授知情、可视化体检）
// =========================================================================
{
    const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
    const decodeEntities = s => String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    class MiniEl {
        constructor(tag, attrs = {}) {
            this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.parentElement = null; this._text = '';
            this.listeners = new Map(); this.style = {}; this.hidden = false; this.disabled = false; this.checked = false; this.open = false; this.tabIndex = 0; this.isConnected = true;
            for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
            this.classList = {
                contains: c => this.className.split(/\s+/).filter(Boolean).includes(c),
                add: (...cs) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.add(c)); this.className = [...s].join(' '); },
                remove: (...cs) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cs.forEach(c => s.delete(c)); this.className = [...s].join(' '); },
                toggle: (c, f) => { const has = this.classList.contains(c); const on = f === undefined ? !has : Boolean(f); on ? this.classList.add(c) : this.classList.remove(c); return on; }
            };
            this.dataset = new Proxy({}, {
                get: (_, p) => this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
                set: (_, p, v) => { this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(v); return true; }
            });
        }
        get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = String(v); }
        get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = String(v); }
        get value() {
            if (this._value !== undefined) return this._value;
            if (this.tagName === 'TEXTAREA') return this.textContent;
            if (this.tagName === 'SELECT') { const o = this.querySelectorAll('option'); return (o.find(x => 'selected' in x.attrs) || o[0])?.value || ''; }
            return this.attrs.value || '';
        }
        set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
        get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
        set textContent(v) { this.children = []; this._text = String(v ?? ''); }
        set innerHTML(html) { this.children = []; this._text = ''; parseHtml(this, String(html || '')); }
        setAttribute(k, v) { this.attrs[k] = String(v ?? ''); if (k === 'hidden') this.hidden = true; if (k === 'open') this.open = true; if (k === 'disabled') this.disabled = true; if (k === 'checked') this.checked = true; if (k === 'value') this._value = String(v ?? ''); }
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
        focus() {} scrollIntoView() {}
        append(...n) { n.forEach(x => this.appendChild(x)); }
        appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
        remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
        matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchS(this, part)); }
        closest(sel) { let c = this; while (c) { if (c.matches(sel)) return c; c = c.parentElement; } return null; }
        querySelectorAll(sel) { const o = []; const w = n => { for (const c of n.children) if (c.tagName !== '#TEXT') { if (matchC(c, sel)) o.push(c); w(c); } }; w(this); return o; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        async dispatch(t, target = this) { const ev = { type: t, target, preventDefault() {} }; let c = target; while (c) { for (const fn of (c.listeners.get(t) || [])) await fn(ev); c = c.parentElement; } }
    }
    function matchS(el, p) {
        if (!el || el.tagName === '#TEXT') return false;
        const mT = p.match(/^([a-zA-Z0-9_-]+)/); if (mT && el.tagName !== mT[1].toUpperCase()) return false;
        for (const m of p.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
        for (const m of p.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
        for (const m of p.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) { if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; } else if (el.attrs[m[1]] !== m[2]) return false; }
        return true;
    }
    function matchC(el, sel) {
        return sel.split(',').map(s => s.trim()).filter(Boolean).some(ch => {
            const ps = ch.split(/\s+/).filter(Boolean); if (!matchS(el, ps[ps.length - 1])) return false;
            let c = el.parentElement; for (let i = ps.length - 2; i >= 0; i--) { while (c && !matchS(c, ps[i])) c = c.parentElement; if (!c) return false; c = c.parentElement; } return true;
        });
    }
    function parseHtml(root, html) {
        const st = [root];
        const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
        let m;
        while ((m = re.exec(html)) !== null) {
            const top = st[st.length - 1];
            if (m[0].startsWith('<!--')) continue;
            if (m[1]) { const ct = m[1].toUpperCase(); for (let i = st.length - 1; i > 0; i--) if (st[i].tagName === ct) { st.length = i; break; } continue; }
            if (m[2]) {
                const tag = m[2].toLowerCase(), attrs = {};
                for (const am of (m[3] || '').matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
                const el = new MiniEl(tag, attrs); top.appendChild(el); if (!VOID_TAGS.has(tag) && !m[4]) st.push(el);
            } else if (m[5]) { const t = new MiniEl('#TEXT'); t._text = decodeEntities(m[5]); top.appendChild(t); }
        }
    }

    const g = new LongTermEpistemicGraph();
    g.ensureNpc('阳灿');
    g.ensureNpc('伦欣桐');
    const added = g.addManualFact({ content: '茶馆后院交接钥匙', messageId: 10, npcIds: ['阳灿'], sourceType: 'ACTOR', isSecret: true });

    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    let lastPopup = null;
    const body = new MiniEl('body');
    body.appendChild(new MiniEl('div', { id: 'extensionsMenu' }));
    const sb = {
        HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL, POPUP_TYPE: { DISPLAY: 'display' },
        Popup: class { constructor(html, _t, _i, opts = {}) { this.dlg = new MiniEl('div', { class: 'popup' }); this.dlg.innerHTML = html; this.opts = opts; lastPopup = this; } show() { this.opts.onOpen?.(); } complete() { this.opts.onClose?.(); } completeCancelled() { this.opts.onClose?.(); } },
        document: { activeElement: null, body, getElementById: id => body.querySelector(`#${id}`), querySelector: sel => body.querySelector(sel), createElement: tag => new MiniEl(tag) },
        askConfirmation: async () => true, setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, globalThis: null
    };
    sb.globalThis = sb;
    vm.runInNewContext(panelSrc, sb, { filename: 'memory_panel.js' });

    const settings = { uiTheme: 'auto', realtimeBuildMode: 'hybrid', autoSeedProfileFromLore: true };
    const actions = {
        getState: () => ({
            hasChat: true, chatName: 'test', running: false, settings: { ...settings },
            summaryApi: { mode: 'tavern' }, vectorApi: { mode: 'disabled' }, profiles: [], providerProfiles: [],
            inspector: {
                chatId: 'c1', activeSpeaker: '阳灿', factCount: g.facts.size, coveredFloorCount: 10, pluginHiddenCount: 0,
                npcs: [...g.npcs.values()].map(n => ({ id: n.id, name: n.name, aliases: n.aliases || [], abilities: n.abilities || [] })),
                excludedNpcs: [], transam: { detected: false }
            }
        }),
        async saveConfig(p) { Object.assign(settings, p); },
        inspectNpc: id => {
            const edges = g.knowledgeEdges.get(id) || new Map();
            const items = [...edges.entries()].map(([fid, e]) => ({ factId: fid, shortId: g.facts.get(fid).shortId, messageId: g.facts.get(fid).messageId, content: g.facts.get(fid).content, distortedContent: e.distortedContent || null, isSecret: g.facts.get(fid).isSecret, sourceType: e.sourceType }));
            return { npcId: id, aliases: g.npcs.get(id)?.aliases || [], abilities: g.npcs.get(id)?.abilities || [], profile: g.getNpcProfile(id), items };
        },
        inspectMatrix: () => ({
            totalFacts: g.facts.size,
            npcs: [...g.npcs.values()].map(n => ({ id: n.id, name: n.name })),
            facts: [...g.facts.values()].map(f => ({
                factId: f.id, messageId: f.messageId, content: f.content, isSecret: f.isSecret,
                cells: Object.fromEntries([...g.npcs.keys()].map(nid => [nid, g.knowledgeEdges.get(nid)?.get(f.id) || null]))
            }))
        }),
        async saveNpcProfile(id, patch) { g.updateNpcProfile(id, patch, { source: 'manual', recordRevision: false }); return true; },
        async seedNpcProfileFromLore(id) {
            const result = g.updateNpcProfile(id, { role: '世界书转学生', appearance: '白色校服' }, { source: 'lorebook', loreSeeded: true });
            return { ok: true, matchedCount: 1, ...result };
        },
        async addManualFact(opts) { return g.addManualFact(opts); },
        async updateFact(fid, patch) { return g.updateFact(fid, patch); },
        async editFactAndNpcEdge(fid, nid, patch) { return g.editFactAndNpcEdge(fid, nid, patch); },
        async grantManualKnowledge(nid, fid, opts) { return g.grantManualKnowledge(nid, fid, opts); },
        auditMemory: () => auditMemory(g),
        async resolveAuditDuplicate(k, d) { return g.resolveAuditDuplicate(k, d); },
        async resolveAuditConflict(n, o) { return g.resolveAuditConflict(n, o); }
    };

    sb.mountMemoryWand(actions);
    sb.openMemoryCenter('memories');
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // 保存角色档案 + 世界书同步
    panel.querySelector('[data-profile-field="role"]').value = '实习记者';
    panel.querySelector('[data-profile-field="privateTraits"]').value = '隐秘卧底';
    await panel.dispatch('click', panel.querySelector('[data-action="saveNpcProfile"]'));
    assert.equal(g.getNpcProfile('阳灿').role, '实习记者');
    assert.equal(g.getNpcProfile('阳灿').privateTraits, '隐秘卧底');

    await panel.dispatch('click', panel.querySelector('[data-action="seedNpcProfileFromLore"]'));
    assert.equal(g.getNpcProfile('阳灿').role, '实习记者', '同步保留手工修改的身份');
    assert.equal(g.getNpcProfile('阳灿').privateTraits, '隐秘卧底');
    assert.equal(g.getNpcProfile('阳灿').appearance, '白色校服', '世界书仍能补齐空字段');

    // 内联编辑记忆正文 + 失真版本
    await panel.dispatch('click', panel.querySelector(`[data-action="editFact"][data-fact-id="${added.factId}"]`));
    const card = panel.querySelector(`[data-fact-card="${added.factId}"]`);
    card.querySelector('[data-edit-field="content"]').value = '茶馆后院交接青铜钥匙';
    card.querySelector('[data-edit-field="distortedContent"]').value = '以为是银钥匙';
    await panel.dispatch('click', card.querySelector('[data-action="saveEditFact"]'));
    assert.equal(g.facts.get(added.factId).content, '茶馆后院交接青铜钥匙');
    assert.equal(g.knowledgeEdges.get('阳灿').get(added.factId).distortedContent, '以为是银钥匙');

    // 手动补记一条记忆
    await panel.dispatch('click', panel.querySelector('[data-action="toggleAddFact"]'));
    const addBox = panel.querySelector('[data-wb="addFactDrawer"]');
    assert.equal(addBox.hidden, false);
    addBox.querySelector('[data-add-fact="content"]').value = '在车站捡到一枚徽章';
    await panel.dispatch('click', addBox.querySelector('[data-action="addManualFact"]'));
    assert.equal(g.facts.size, 2);

    // 矩阵页一键授予伦欣桐知情权
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="matrix"]'));
    await panel.dispatch('click', panel.querySelector(`[data-action="openMatrixGrant"][data-fact-id="${added.factId}"]`));
    const detail = panel.querySelector('[data-state="matrixDetail"]');
    detail.querySelector('[data-grant-field="npcId"]').value = '伦欣桐';
    detail.querySelector('[data-grant-field="sourceType"]').value = 'HEARSAY';
    detail.querySelector('[data-grant-field="distortedContent"]').value = '听说有人交接了盒子';
    await panel.dispatch('click', detail.querySelector('[data-action="matrixGrant"]'));
    assert.equal(g.knowledgeEdges.get('伦欣桐').get(added.factId).distortedContent, '听说有人交接了盒子');

    // 可视化体检中心渲染
    await panel.dispatch('click', panel.querySelector('[role="tab"][data-tab="settings"]'));
    await panel.dispatch('click', panel.querySelector('[data-action="auditMemory"]'));
    const auditVisual = panel.querySelector('[data-state="auditVisual"]');
    assert.equal(auditVisual.hidden, false);
    assert.ok(auditVisual.textContent.includes('总事实：2'));
}

console.log('[PASS] verify_v1_phase1: dynamic profiles (0-leak/rollback/swipe), encounter lore seeding, silent build parser & visual CRUD workbench all passed');
